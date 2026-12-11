use base64::{engine::general_purpose::STANDARD, Engine};
use chrono::{DateTime, Utc};
use reqwest::{blocking::Client, Method};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fmt,
    io::Read,
    sync::Mutex,
    time::Duration,
};

mod diagnostics;
pub(crate) mod figma;
mod work;
use crate::notification_model as model;
use diagnostics::{graphql_diagnostic, ProviderDiagnostics};

const COMPANY: &str = "nuuainc.atlassian.net";
const API: &str = "https://api.atlassian.com";
const BODY_LIMIT: u64 = 16 * 1024 * 1024;
const COMMENT_CACHE_LIMIT: usize = 256;
const SITE_QUERY: &str = "query NuuasifySite { tenantContexts(hostNames: [\"nuuainc.atlassian.net\"]) { cloudId hostName } }";
const ME_QUERY: &str = "query NuuasifyMe { me { user { accountId name picture } } tenantContexts(hostNames: [\"nuuainc.atlassian.net\"]) { cloudId hostName } }";
const FEED_QUERY: &str = "query NuuasifyNotifications($first: Int, $after: String, $site: String, $filter: InfluentsNotificationFilter) { notifications { notificationFeed(flat: true, first: $first, after: $after, collabContextRoutingAri: $site, filter: $filter) { pageInfo { hasNextPage endCursor } nodes { headNotification { notificationId timestamp readState category entityModel { cloudId objectId } content { type message url entity { title url } path { title url } actions { url } actor { displayName ari } } } } } } }";

#[derive(Clone, Debug)]
pub struct ProviderError {
    pub message: String,
    pub status: Option<u16>,
    pub retry_after_ms: Option<u64>,
}
impl fmt::Display for ProviderError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for ProviderError {}
impl ProviderError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            status: None,
            retry_after_ms: None,
        }
    }
    fn transient(&self) -> bool {
        self.status.is_none_or(|s| s == 429 || s >= 500)
    }
    fn restricted(&self) -> bool {
        matches!(self.status, Some(401 | 403 | 404))
    }
}

pub(super) fn string(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        _ => String::new(),
    }
}
pub(super) fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or("")
}
pub(super) fn array(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or(&[])
}
pub(super) fn now() -> u64 {
    Utc::now().timestamp_millis().max(0) as u64
}
pub(super) fn encoded(value: &str) -> String {
    let mut result = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            result.push(byte as char);
        } else {
            use std::fmt::Write;
            write!(result, "%{byte:02X}").expect("writing to a String cannot fail");
        }
    }
    result
}
pub(super) fn query(values: &[(&str, String)]) -> String {
    url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(values.iter().map(|(k, v)| (*k, v)))
        .finish()
}
pub(super) fn unique(values: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut seen = HashSet::new();
    values
        .into_iter()
        .filter(|v| seen.insert(v.clone()))
        .collect()
}
pub(super) fn safe_url(value: &str) -> String {
    url::Url::parse(value)
        .ok()
        .filter(|u| u.scheme() == "https" && u.username().is_empty() && u.password().is_none())
        .map(|u| u.to_string())
        .unwrap_or_default()
}

pub fn retry_after_milliseconds(value: &str, at: u64) -> Option<u64> {
    let value = value.trim();
    if value.is_empty() {
        return None;
    }
    if value.chars().all(|c| c.is_ascii_digit() || c == '.') {
        if let Ok(seconds) = value.parse::<f64>() {
            if seconds.is_finite() && seconds >= 0.0 {
                return Some((seconds * 1000.0).min(u64::MAX as f64) as u64);
            }
        }
    }
    DateTime::parse_from_rfc2822(value)
        .or_else(|_| DateTime::parse_from_rfc3339(value))
        .ok()
        .map(|t| (t.timestamp_millis() as i128 - at as i128).max(0) as u64)
}

#[derive(Clone)]
struct CacheEntry {
    fetched_at_ms: u64,
    expires_at_ms: u64,
    ids: HashSet<String>,
    value: Value,
}
struct DetailCache {
    capacity: usize,
    entries: HashMap<String, CacheEntry>,
    order: VecDeque<String>,
    backoffs: HashMap<String, u64>,
}

pub(crate) struct CommentDetailPass {
    pub urgent_ids: HashSet<String>,
    pub urgent_slots: usize,
    pub max_requests: usize,
}
impl Default for CommentDetailPass {
    fn default() -> Self {
        Self {
            urgent_ids: HashSet::new(),
            urgent_slots: 1,
            max_requests: 8,
        }
    }
}
#[derive(Default)]
pub(crate) struct CommentSchedule {
    pub attempted: usize,
    pub eligible_remaining: bool,
    pub next_eligible_at: Option<u64>,
}
pub(crate) struct CommentDetails {
    pub items: Vec<Value>,
    pub schedule: CommentSchedule,
}
struct CommentLease<'a> {
    owners: &'a Mutex<HashSet<String>>,
    account_id: String,
}
impl Drop for CommentLease<'_> {
    fn drop(&mut self) {
        self.owners.lock().unwrap().remove(&self.account_id);
    }
}
impl DetailCache {
    fn new(capacity: usize) -> Self {
        Self {
            capacity,
            entries: HashMap::new(),
            order: VecDeque::new(),
            backoffs: HashMap::new(),
        }
    }
    fn put(&mut self, key: String, value: CacheEntry) {
        self.order.retain(|k| k != &key);
        self.entries.insert(key.clone(), value);
        self.order.push_back(key);
        while self.order.len() > self.capacity {
            if let Some(k) = self.order.pop_front() {
                self.entries.remove(&k);
            }
        }
    }
}

#[cfg(test)]
type TestTransport = std::sync::Arc<
    dyn Fn(
            &Value,
            &str,
            Method,
            Option<Value>,
            Option<&str>,
            u64,
        ) -> Result<ProviderResponse, ProviderError>
        + Send
        + Sync,
>;
#[derive(Debug)]
struct ProviderResponse {
    value: Value,
    retry_after_ms: Option<u64>,
}
pub struct Providers {
    client: Client,
    fixture_endpoint: Option<String>,
    comments: Mutex<DetailCache>,
    comment_cursors: Mutex<VecDeque<(String, String)>>,
    comment_owners: Mutex<HashSet<String>>,
    histories: Mutex<DetailCache>,
    references: Mutex<HashMap<String, (u64, Value)>>,
    diagnostics: Option<ProviderDiagnostics>,
    #[cfg(test)]
    transport: Option<TestTransport>,
    #[cfg(test)]
    test_clock: Option<std::sync::Arc<dyn Fn() -> u64 + Send + Sync>>,
}
fn graphql_error(errors: &[Value]) -> ProviderError {
    let status_code = |error: &Value| {
        error["extensions"]["statusCode"].as_u64().or_else(|| {
            error["extensions"]["statusCode"]
                .as_str()
                .and_then(|value| value.parse::<u64>().ok())
        })
    };
    let has_status =
        |matches_status: fn(u64) -> bool| errors.iter().filter_map(status_code).any(matches_status);
    let has_code = |codes: &[&str]| {
        errors.iter().any(|error| {
            ["code", "errorType", "classification"].iter().any(|key| {
                error["extensions"][key]
                    .as_str()
                    .is_some_and(|code| codes.contains(&code))
            })
        })
    };
    if has_status(|status| matches!(status, 401 | 403))
        || has_code(&[
            "UNAUTHENTICATED",
            "UNAUTHORIZED",
            "FORBIDDEN",
            "UnauthorizedException",
            "ForbiddenException",
            "AuthenticationError",
            "AuthorizationError",
            "PermissionDenied",
            "PERMISSION_DENIED",
        ])
    {
        return ProviderError::new(
            "Atlassian 요청이 거부됐어요. 이메일, 토큰 범위와 계정 권한을 확인해 주세요.",
        );
    }
    if has_status(|status| status == 429) || has_code(&["RATE_LIMITED", "TOO_MANY_REQUESTS"]) {
        return http_error(429, "application/json", None);
    }
    if has_status(|status| (500..=599).contains(&status))
        || has_code(&["INTERNAL_SERVER_ERROR", "SERVICE_UNAVAILABLE", "TIMEOUT"])
    {
        let status = errors
            .iter()
            .filter_map(status_code)
            .find(|status| (400..=499).contains(status))
            .or_else(|| {
                errors
                    .iter()
                    .filter_map(status_code)
                    .find(|status| (500..=599).contains(status))
            });
        let status = status.unwrap_or_else(|| {
            if has_code(&["SERVICE_UNAVAILABLE"]) {
                503
            } else if has_code(&["TIMEOUT"]) {
                504
            } else {
                500
            }
        });
        let mut error = ProviderError::new(
            "Atlassian 서비스에 일시적인 오류가 발생했어요. 잠시 후 다시 시도해 주세요.",
        );
        error.status = Some(status as u16);
        return error;
    }
    ProviderError::new(
        "Atlassian 요청을 처리하지 못했어요. 다시 시도하고, 계속되면 연결 도움말을 확인해 주세요.",
    )
}

impl Providers {
    pub fn new() -> Result<Self, String> {
        // Credentials must never follow a redirect, including redirects to another origin.
        let client = Client::builder()
            .timeout(Duration::from_secs(15))
            .connect_timeout(Duration::from_secs(15))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| "HTTP 클라이언트를 준비하지 못했어요.".to_string())?;
        Ok(Self {
            client,
            fixture_endpoint: None,
            comments: Mutex::new(DetailCache::new(COMMENT_CACHE_LIMIT)),
            comment_cursors: Mutex::default(),
            comment_owners: Mutex::default(),
            histories: Mutex::new(DetailCache::new(100)),
            references: Mutex::default(),
            diagnostics: None,
            #[cfg(test)]
            transport: None,
            #[cfg(test)]
            test_clock: None,
        })
    }
    pub(crate) fn with_diagnostics(mut self, directory: std::path::PathBuf) -> Self {
        self.diagnostics = Some(ProviderDiagnostics {
            directory,
            writer: Mutex::new(()),
        });
        self
    }
    fn current_time(&self) -> u64 {
        #[cfg(test)]
        if let Some(clock) = &self.test_clock {
            return clock();
        }
        now()
    }
    pub fn with_test_transport(endpoint: &str) -> Result<Self, String> {
        let url = url::Url::parse(endpoint).map_err(|_| "테스트 서버 주소를 확인해 주세요.")?;
        if url.scheme() != "http"
            || !matches!(url.host_str(), Some("127.0.0.1" | "[::1]" | "::1"))
            || !url.username().is_empty()
            || url.password().is_some()
            || url.fragment().is_some()
        {
            return Err("테스트 서버는 로컬 주소만 사용할 수 있어요.".into());
        }
        let mut providers = Self::new()?;
        providers.fixture_endpoint = Some(url.to_string());
        Ok(providers)
    }
    fn fixture(
        &self,
        method: &str,
        account: &Value,
        mut args: Value,
    ) -> Option<Result<Value, ProviderError>> {
        let endpoint = self.fixture_endpoint.as_ref()?;
        let mut account = account.clone();
        if let Some(object) = account.as_object_mut() {
            object.remove("token");
            object.remove("encryptedToken");
        }
        args["method"] = json!(method);
        args["account"] = account;
        Some((|| {
            let response = self
                .client
                .post(endpoint)
                .json(&args)
                .send()
                .map_err(|_| ProviderError::new("테스트 서버에 연결하지 못했어요."))?;
            let value = decode_response(response)?;
            if value["ok"] == true {
                Ok(value["value"].clone())
            } else {
                Err(ProviderError {
                    message: text(&value["error"], "message").to_string(),
                    status: value["error"]["status"]
                        .as_u64()
                        .and_then(|s| u16::try_from(s).ok()),
                    retry_after_ms: value["error"]["retryAfterMs"].as_u64(),
                })
            }
        })())
    }
    fn request(
        &self,
        account: &Value,
        path: &str,
        method: Method,
        body: Option<Value>,
        base: Option<&str>,
        timeout: u64,
    ) -> Result<Value, ProviderError> {
        self.request_with_metadata(account, path, method, body, base, timeout)
            .map(|response| response.value)
    }
    fn request_with_metadata(
        &self,
        account: &Value,
        path: &str,
        method: Method,
        body: Option<Value>,
        base: Option<&str>,
        timeout: u64,
    ) -> Result<ProviderResponse, ProviderError> {
        #[cfg(test)]
        if let Some(fetch) = &self.transport {
            return fetch(account, path, method, body, base, timeout);
        }
        let network = || {
            ProviderError::new("서버에 연결하지 못했어요. 인터넷 또는 VPN 연결을 확인해 주세요.")
        };
        let base = base.unwrap_or_else(|| text(account, "baseUrl"));
        let url = url::Url::parse(base)
            .and_then(|u| u.join(path))
            .map_err(|_| network())?;
        if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
            return Err(network());
        }
        let (auth_header, authorization) = match text(account, "provider") {
            "atlassian" => (
                "Authorization",
                format!(
                    "Basic {}",
                    STANDARD.encode(format!(
                        "{}:{}",
                        text(account, "username"),
                        text(account, "token")
                    ))
                ),
            ),
            "figma" => {
                if url.origin() != figma::api_origin().origin() {
                    return Err(network());
                }
                ("X-Figma-Token", text(account, "token").to_owned())
            }
            _ => (
                "Authorization",
                format!("Bearer {}", text(account, "token")),
            ),
        };
        let mut authorization =
            reqwest::header::HeaderValue::from_str(&authorization).map_err(|_| network())?;
        authorization.set_sensitive(true);
        let mut request = self
            .client
            .request(method, url)
            .header(auth_header, authorization)
            .header("Accept", "application/json")
            .header("Content-Type", "application/json")
            .timeout(Duration::from_millis(timeout));
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request.send().map_err(|_| network())?;
        decode_response_with_metadata(response, self.current_time())
    }
}

fn decode_response(response: reqwest::blocking::Response) -> Result<Value, ProviderError> {
    decode_response_with_metadata(response, now()).map(|response| response.value)
}
fn decode_response_with_metadata(
    response: reqwest::blocking::Response,
    received_at: u64,
) -> Result<ProviderResponse, ProviderError> {
    let status = response.status().as_u16();
    if (300..400).contains(&status) {
        return Err(ProviderError::new(
            "서버에 연결하지 못했어요. 인터넷 또는 VPN 연결을 확인해 주세요.",
        ));
    }
    let retry = response
        .headers()
        .get("retry-after")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| retry_after_milliseconds(v, received_at));
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    if status >= 400 {
        return Err(http_error(status, &content_type, retry));
    }
    if status == 204 {
        return Ok(ProviderResponse {
            value: Value::Null,
            retry_after_ms: retry,
        });
    }
    if response.content_length().is_some_and(|n| n > BODY_LIMIT) {
        return Err(ProviderError::new("서버 응답이 너무 커서 읽을 수 없어요."));
    }
    let mut bytes = Vec::new();
    response
        .take(BODY_LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| ProviderError::new("서버 응답을 읽을 수 없어요."))?;
    if bytes.len() as u64 > BODY_LIMIT {
        return Err(ProviderError::new("서버 응답이 너무 커서 읽을 수 없어요."));
    }
    let value = serde_json::from_slice(&bytes)
        .map_err(|_| ProviderError::new("서버 응답을 읽을 수 없어요."))?;
    Ok(ProviderResponse {
        value,
        retry_after_ms: retry,
    })
}
impl Providers {
    fn get(&self, account: &Value, path: &str) -> Result<Value, ProviderError> {
        self.request(account, path, Method::GET, None, None, 15000)
    }
    fn jira(&self, account: &Value, path: &str, timeout: u64) -> Result<Value, ProviderError> {
        self.request(account, path, Method::GET, None, Some(API), timeout)
    }
    fn graphql(
        &self,
        account: &Value,
        query: &str,
        variables: Value,
    ) -> Result<Value, ProviderError> {
        let response = self.request_with_metadata(
            account,
            "/gateway/api/graphql",
            Method::POST,
            Some(json!({"query":query,"variables":variables})),
            None,
            15000,
        )?;
        let value = response.value;
        if !array(&value["errors"]).is_empty() {
            if let Some(diagnostics) = &self.diagnostics {
                diagnostics.record(&graphql_diagnostic(query, array(&value["errors"])));
            }
            let mut error = graphql_error(array(&value["errors"]));
            error.retry_after_ms = response.retry_after_ms;
            return Err(error);
        }
        if value["data"].is_null() {
            return Err(ProviderError::new("Atlassian 응답 형식이 예상과 달라요."));
        }
        Ok(value["data"].clone())
    }
    fn site(&self, account: &Value) -> Result<String, ProviderError> {
        if !text(account, "siteCloudId").is_empty() {
            return Ok(text(account, "siteCloudId").into());
        }
        company_site(&self.graphql(account, SITE_QUERY, Value::Null)?)
    }
    fn work_account(&self, account: &Value) -> Result<Value, ProviderError> {
        let mut a = account.clone();
        if text(account, "provider") == "atlassian" {
            a["siteCloudId"] = json!(self.site(account)?);
            if text(account, "siteHostname").is_empty() {
                a["siteHostname"] = json!(COMPANY);
            }
        }
        Ok(a)
    }
    pub fn profile(&self, account: &Value) -> Result<Value, ProviderError> {
        if let Some(result) = self.fixture("profile", account, json!({})) {
            return result;
        }
        if text(account, "provider") == "figma" {
            return self.figma_profile(account);
        }
        if text(account, "provider") == "atlassian" {
            let data = self.graphql(account, ME_QUERY, Value::Null)?;
            let user = &data["me"]["user"];
            if text(user, "accountId").is_empty() {
                return Err(ProviderError::new(
                    "Atlassian 계정 정보를 확인하지 못했어요.",
                ));
            }
            return Ok(
                json!({"userId":user["accountId"],"name":if text(user,"name").is_empty(){&account["username"]}else{&user["name"]},"siteCloudId":company_site(&data)?,"siteHostname":COMPANY}),
            );
        }
        let user = self.get(account, "/api/v4/user")?;
        if string(&user["id"]).is_empty() {
            return Err(ProviderError::new("GitLab 계정 정보를 확인하지 못했어요."));
        }
        Ok(
            json!({"userId":string(&user["id"]),"name":if text(&user,"name").is_empty(){&user["username"]}else{&user["name"]}}),
        )
    }
    pub(crate) fn verify_account_token(&self, account: &Value) -> Result<(), ProviderError> {
        let profile = self.profile(account)?;
        let user_id = text(&profile, "userId");
        if user_id.is_empty() || user_id != text(account, "userId") {
            return Err(ProviderError::new(
                "연결된 계정에서 발급한 토큰을 입력해 주세요.",
            ));
        }
        if text(account, "provider") == "figma" {
            return self.verify_figma_comment_access(account);
        }
        let site = text(account, "siteCloudId");
        if text(account, "provider") == "atlassian"
            && !site.is_empty()
            && site != text(&profile, "siteCloudId")
        {
            return Err(ProviderError::new(
                "연결된 Atlassian 사이트에 접근할 수 있는 토큰을 입력해 주세요.",
            ));
        }
        self.unread_notifications(account, &Value::Null).map(|_| ())
    }
    pub fn mark_read(
        &self,
        account: &Value,
        ids: &[Value],
        read: bool,
    ) -> Result<(), ProviderError> {
        if text(account, "provider") == "figma" {
            return Ok(());
        }
        if let Some(result) = self.fixture("markRead", account, json!({"ids":ids,"read":read})) {
            return result.map(|_| ());
        }
        if text(account, "provider") == "atlassian" {
            let mutation = if read {
                "markNotificationsByIdsAsRead"
            } else {
                "markNotificationsByIdsAsUnread"
            };
            self.graphql(account,&format!("mutation NuuasifyRead($ids: [String!]!, $site: String) {{ notifications {{ {mutation}(ids: $ids, collabContextRoutingAri: $site) }} }}"),json!({"ids":ids,"site":format!("ari:cloud:platform::site/{}",self.site(account)?)}))?;
        } else {
            if !read {
                return Err(ProviderError::new(
                    "GitLab 할 일을 되돌리는 기능은 지원하지 않아요.",
                ));
            }
            for id in ids {
                self.request(
                    account,
                    &format!("/api/v4/todos/{}/mark_as_done", encoded(&string(id))),
                    Method::POST,
                    None,
                    None,
                    15000,
                )?;
            }
        }
        Ok(())
    }
    pub fn notifications(&self, account: &Value, options: &Value) -> Result<Value, ProviderError> {
        if let Some(result) = self.fixture("notifications", account, json!({"options":options})) {
            return result;
        }
        self.notification_page(account, options, false)
    }
    pub fn unread_notifications(
        &self,
        account: &Value,
        continuation: &Value,
    ) -> Result<Value, ProviderError> {
        if let Some(result) = self.fixture(
            "unreadNotifications",
            account,
            json!({"continuation":continuation}),
        ) {
            return result;
        }
        self.notification_page(
            account,
            &json!({"continuation":continuation,"includeCommentDetails":false}),
            true,
        )
    }
    fn notification_page(
        &self,
        account: &Value,
        options: &Value,
        unread_only: bool,
    ) -> Result<Value, ProviderError> {
        if text(account, "provider") == "figma" {
            return self.figma_notifications(account, options["figmaAllComments"] == true);
        }
        let continuation = options.get("continuation").filter(|v| !v.is_null());
        let mut items = Vec::new();
        let mut next = Value::Null;
        if text(account, "provider") == "atlassian" {
            let cloud_id = self.site(account)?;
            let site = format!("ari:cloud:platform::site/{cloud_id}");
            let hostname = account["siteHostname"]
                .as_str()
                .filter(|hostname| !hostname.is_empty())
                .unwrap_or(COMPANY);
            let mut after = continuation
                .and_then(|c| c.get("after"))
                .cloned()
                .unwrap_or(Value::Null);
            let pages = if continuation.is_some() || unread_only {
                1
            } else {
                10
            };
            for page in 0..pages {
                let data = self.graphql(
                    account,
                    FEED_QUERY,
                    json!({"first":100,"after":after,"site":site,"filter":if unread_only { json!({"readStateFilter":"unread"}) } else { Value::Null }}),
                )?;
                let feed = &data["notifications"]["notificationFeed"];
                let nodes = feed["nodes"].as_array().ok_or_else(|| {
                    ProviderError::new("Atlassian 알림 응답 형식이 예상과 달라요.")
                })?;
                items.extend(nodes.iter().filter_map(|n| {
                    model::normalize_atlassian(
                        text(account, "id"),
                        &n["headNotification"],
                        hostname,
                        &cloud_id,
                    )
                }));
                if feed["pageInfo"]["hasNextPage"] != true {
                    break;
                }
                let cursor = feed["pageInfo"]["endCursor"].clone();
                if cursor.as_str().is_none_or(str::is_empty) || cursor == after {
                    return Err(ProviderError::new(
                        "Atlassian 알림 페이지를 이어서 읽지 못했어요.",
                    ));
                }
                after = cursor;
                if page == pages - 1 {
                    next = json!({"after":after});
                }
            }
        } else {
            let mut cursors = serde_json::Map::new();
            for state in ["pending", "done"] {
                if unread_only && state == "done" {
                    continue;
                }
                let first = if let Some(c) = continuation {
                    c[state].as_u64().unwrap_or(0)
                } else {
                    1
                };
                if first == 0 {
                    continue;
                }
                let last = if continuation.is_some() || unread_only {
                    first
                } else {
                    5
                };
                for page in first..=last {
                    let rows = self.get(
                        account,
                        &format!("/api/v4/todos?state={state}&per_page=100&page={page}"),
                    )?;
                    let rows = rows.as_array().ok_or_else(|| {
                        ProviderError::new("GitLab 알림 응답 형식이 예상과 달라요.")
                    })?;
                    items.extend(
                        rows.iter()
                            .map(|r| model::normalize_gitlab(text(account, "id"), r)),
                    );
                    if rows.len() < 100 {
                        break;
                    }
                    if page == last {
                        let following = page.checked_add(1).ok_or_else(|| {
                            ProviderError::new("GitLab 알림 페이지를 이어서 읽지 못했어요.")
                        })?;
                        cursors.insert(state.into(), json!(following));
                    }
                }
            }
            if !cursors.is_empty() {
                next = Value::Object(cursors);
            }
        }
        let mut positions = HashMap::new();
        let mut dedup = Vec::new();
        for item in items {
            let id = string(&item["id"]);
            if let Some(index) = positions.get(&id) {
                dedup[*index] = item;
            } else {
                positions.insert(id, dedup.len());
                dedup.push(item);
            }
        }
        if text(account, "provider") == "atlassian" {
            dedup = self.enrich_histories(account, dedup)?;
            if options["includeCommentDetails"] != false {
                dedup = self.enrich_notification_comments(account, dedup)?;
            }
        }
        Ok(json!({"items":dedup,"truncated":!next.is_null(),"continuation":next}))
    }
    pub fn work(
        &self,
        account: &Value,
        keys: &[String],
        context: &Value,
    ) -> Result<Value, ProviderError> {
        if let Some(result) = self.fixture("work", account, json!({"keys":keys,"context":context}))
        {
            return result;
        }
        work::work(self, &self.work_account(account)?, keys, context)
    }
    pub fn context(
        &self,
        account: &Value,
        key: &str,
        context: &Value,
    ) -> Result<Value, ProviderError> {
        if let Some(result) = self.fixture("context", account, json!({"key":key,"context":context}))
        {
            return result;
        }
        work::context(self, &self.work_account(account)?, key, context)
    }
    pub fn forget_comment_schedule(&self, account_id: &str) {
        self.comment_cursors
            .lock()
            .unwrap()
            .retain(|(id, _)| id != account_id);
    }
    pub fn retry_failed_comments(&self, account_id: &str) {
        let prefix = format!("{account_id}:");
        let mut cache = self.comments.lock().unwrap();
        let removed: HashSet<_> = cache
            .entries
            .iter()
            .filter(|(key, entry)| key.starts_with(&prefix) && entry.value["unavailable"] == true)
            .map(|(key, _)| key.clone())
            .collect();
        cache.entries.retain(|key, _| !removed.contains(key));
        cache.order.retain(|key| !removed.contains(key));
        // Account throttling is independent of negative-cache reuse. A manual
        // retry must still respect the server's Retry-After/backoff deadline.
    }
    fn advance_comment_cursor(&self, account_id: &str, key: &str) {
        let mut cursors = self.comment_cursors.lock().unwrap();
        cursors.retain(|(id, _)| id != account_id);
        cursors.push_back((account_id.into(), key.into()));
        if cursors.len() > COMMENT_CACHE_LIMIT {
            cursors.pop_front();
        }
    }
    pub fn enrich_notification_comments(
        &self,
        account: &Value,
        items: Vec<Value>,
    ) -> Result<Vec<Value>, ProviderError> {
        self.stream_comment_details(
            account,
            items,
            &CommentDetailPass::default(),
            &mut |_| {},
            &|| true,
        )
        .map(|result| result.items)
    }
    pub(crate) fn stream_comment_details(
        &self,
        account: &Value,
        mut items: Vec<Value>,
        pass: &CommentDetailPass,
        resolved: &mut dyn FnMut(&[Value]),
        active: &dyn Fn() -> bool,
    ) -> Result<CommentDetails, ProviderError> {
        let account_id = text(account, "id");
        if !self
            .comment_owners
            .lock()
            .unwrap()
            .insert(account_id.into())
        {
            return Ok(CommentDetails {
                items,
                schedule: CommentSchedule::default(),
            });
        }
        let _lease = CommentLease {
            owners: &self.comment_owners,
            account_id: account_id.into(),
        };
        if !active() {
            return Ok(CommentDetails {
                items,
                schedule: CommentSchedule::default(),
            });
        }
        if let Some(result) = self.fixture(
            "enrichNotificationComments",
            account,
            json!({"items":items}),
        ) {
            items = result.and_then(|v| {
                v.as_array()
                    .cloned()
                    .ok_or_else(|| ProviderError::new("테스트 댓글 응답을 확인하지 못했어요."))
            })?;
            if active() {
                resolved(&items);
            }
            let schedule = self.comment_schedule(account, &items, 0);
            return Ok(CommentDetails { items, schedule });
        }
        if text(account, "siteCloudId").is_empty() || text(account, "siteHostname").is_empty() {
            return Ok(CommentDetails {
                items,
                schedule: CommentSchedule::default(),
            });
        }
        let mut groups: Vec<(String, String, String, Vec<usize>)> = Vec::new();
        for (i, item) in items.iter().enumerate() {
            if let Some((issue, comment)) =
                model::comment_reference(item, text(account, "siteHostname"))
            {
                let key = format!(
                    "{}:{}:{issue}:{comment}",
                    text(account, "id"),
                    text(account, "siteCloudId")
                );
                if let Some(group) = groups.iter_mut().find(|g| g.0 == key) {
                    group.3.push(i);
                } else {
                    groups.push((key, issue, comment, vec![i]));
                }
            }
        }
        let start = self
            .comment_cursors
            .lock()
            .unwrap()
            .iter()
            .find(|(id, _)| id == account_id)
            .and_then(|(_, after)| groups.iter().position(|group| &group.0 == after))
            .map_or(0, |index| index + 1);
        let uncached_groups = {
            let at = self.current_time();
            let cache = self.comments.lock().unwrap();
            groups
                .iter()
                .enumerate()
                .filter(|(_, (key, _, _, indices))| {
                    !cache.entries.get(key).is_some_and(|entry| {
                        at < entry.expires_at_ms
                            && indices
                                .iter()
                                .all(|i| entry.ids.contains(&string(&items[*i]["id"])))
                    })
                })
                .map(|(index, _)| index)
                .collect::<HashSet<_>>()
        };
        let has_pending_unread = |index: usize| {
            groups[index].3.iter().any(|i| {
                items[*i]["read"] != true
                    && (!items[*i]["commentText"].is_string()
                        || items[*i]["commentTextUnavailable"] == true)
            })
        };
        let priority_groups = (0..groups.len())
            .filter(|index| uncached_groups.contains(index))
            .filter(|index| {
                if pass.urgent_ids.is_empty() {
                    has_pending_unread(*index)
                } else {
                    groups[*index]
                        .3
                        .iter()
                        .any(|i| pass.urgent_ids.contains(&string(&items[*i]["id"])))
                }
            })
            .take(pass.urgent_slots.min(7))
            .collect::<Vec<_>>();
        let rotating_groups = (start..groups.len())
            .chain(0..start)
            .filter(|index| !priority_groups.contains(index))
            .collect::<Vec<_>>();
        let pending_priority = rotating_groups
            .iter()
            .copied()
            .filter(|index| uncached_groups.contains(index) && has_pending_unread(*index))
            .take(7_usize.saturating_sub(priority_groups.len()))
            .collect::<Vec<_>>();
        // Resolve unread bodies before revalidating settled history. Reserve a
        // rotating request so new arrivals and permanent misses cannot starve it.
        let order = priority_groups
            .iter()
            .copied()
            .chain(pending_priority.iter().copied())
            .chain(
                rotating_groups
                    .into_iter()
                    .filter(|index| !pending_priority.contains(index)),
            );
        let mut fetched = 0;
        for index in order {
            if !active() {
                break;
            }
            let (key, issue, comment, indices) = groups[index].clone();
            let at = self.current_time();
            let ids: HashSet<String> = indices.iter().map(|i| string(&items[*i]["id"])).collect();
            let (cached, blocked) = {
                let cache = self.comments.lock().unwrap();
                (
                    cache
                        .entries
                        .get(&key)
                        .filter(|e| at < e.expires_at_ms && ids.is_subset(&e.ids))
                        .cloned(),
                    cache
                        .backoffs
                        .get(text(account, "id"))
                        .is_some_and(|until| *until > at),
                )
            };
            let entry = if let Some(cached) = cached {
                Some(cached)
            } else {
                if blocked || fetched >= pass.max_requests.min(8) {
                    continue;
                }
                fetched += 1;
                if !priority_groups.contains(&index) {
                    self.advance_comment_cursor(account_id, &key);
                }
                let endpoint = format!(
                    "/ex/jira/{}/rest/api/3/issue/{issue}/comment/{comment}",
                    encoded(text(account, "siteCloudId"))
                );
                let response = self.jira(account, &endpoint, 3000).and_then(|result| {
                    if string(&result["id"]) != comment || result["body"].is_null() {
                        Err(ProviderError::new("댓글 응답 형식을 확인하지 못했어요."))
                    } else {
                        Ok(result)
                    }
                });
                match response {
                    Ok(result) => {
                        let at = self.current_time();
                        Some(CacheEntry {
                            fetched_at_ms: at,
                            expires_at_ms: at + 15 * 60000,
                            ids,
                            value: model::document_text(&result["body"], 4000),
                        })
                    }
                    Err(error) => {
                        let at = self.current_time();
                        if let Some(delay) = error.retry_after_ms {
                            self.comments
                                .lock()
                                .unwrap()
                                .backoffs
                                .insert(text(account, "id").into(), at.saturating_add(delay));
                        }
                        if error.transient() {
                            self.comments.lock().unwrap().backoffs.insert(
                                text(account, "id").into(),
                                at.saturating_add(error.retry_after_ms.unwrap_or(0).max(60000)),
                            );
                        }
                        // Revalidation failures must not hide a known valid body.
                        // Denied access still clears it; unresolved attempts need
                        // observable failure state rather than endless loading.
                        let carried_body = indices.iter().all(|i| {
                            items[*i]["commentText"].is_string()
                                && items[*i]["commentTextUnavailable"] != true
                        });
                        if !error.restricted() && carried_body {
                            None
                        } else {
                            Some(CacheEntry {
                                fetched_at_ms: at,
                                expires_at_ms: at.saturating_add(if error.restricted() {
                                    2 * 60000
                                } else {
                                    error.retry_after_ms.unwrap_or(0).max(60000)
                                }),
                                ids,
                                value: json!({"text":"","unavailable":true,"status":error.status}),
                            })
                        }
                    }
                }
            };
            if let Some(entry) = entry {
                self.comments.lock().unwrap().put(key, entry.clone());
                if entry.value["text"].is_string() {
                    for i in &indices {
                        if entry.value["unavailable"] == true
                            && !matches!(entry.value["status"].as_u64(), Some(401 | 403 | 404))
                            && items[*i]["commentText"].is_string()
                            && items[*i]["commentTextUnavailable"] != true
                        {
                            continue;
                        }
                        items[*i]["commentText"] = entry.value["text"].clone();
                        items[*i]["commentTextTruncated"] = json!(entry.value["truncated"] == true);
                        items[*i]["commentTextUnavailable"] =
                            json!(entry.value["unavailable"] == true);
                        items[*i]["commentTextUnavailableStatus"] = entry.value["status"].clone();
                    }
                    if active() {
                        resolved(
                            &indices
                                .iter()
                                .map(|i| items[*i].clone())
                                .collect::<Vec<_>>(),
                        );
                    }
                }
            }
        }
        let schedule = self.comment_schedule(account, &items, fetched);
        Ok(CommentDetails { items, schedule })
    }
    pub(crate) fn comment_schedule(
        &self,
        account: &Value,
        items: &[Value],
        attempted: usize,
    ) -> CommentSchedule {
        let now = self.current_time();
        let cache = self.comments.lock().unwrap();
        let blocked_until = cache
            .backoffs
            .get(text(account, "id"))
            .copied()
            .unwrap_or(0);
        let mut schedule = CommentSchedule {
            attempted,
            ..Default::default()
        };
        for item in items.iter().filter(|item| {
            !item["commentText"].is_string() || item["commentTextUnavailable"] == true
        }) {
            let Some((issue, comment)) =
                model::comment_reference(item, text(account, "siteHostname"))
            else {
                continue;
            };
            let key = format!(
                "{}:{}:{issue}:{comment}",
                text(account, "id"),
                text(account, "siteCloudId")
            );
            let deadline = cache
                .entries
                .get(&key)
                .filter(|entry| entry.ids.contains(&string(&item["id"])))
                .map_or(blocked_until, |entry| {
                    blocked_until.max(entry.expires_at_ms)
                });
            if deadline <= now {
                schedule.eligible_remaining = true;
            } else {
                schedule.next_eligible_at = Some(
                    schedule
                        .next_eligible_at
                        .map_or(deadline, |old| old.min(deadline)),
                );
            }
        }
        if schedule.eligible_remaining {
            schedule.next_eligible_at = None;
        }
        schedule
    }
    fn enrich_histories(
        &self,
        account: &Value,
        mut items: Vec<Value>,
    ) -> Result<Vec<Value>, ProviderError> {
        if text(account, "siteCloudId").is_empty() || text(account, "siteHostname").is_empty() {
            return Ok(items);
        }
        let at = self.current_time();
        if self
            .histories
            .lock()
            .unwrap()
            .backoffs
            .get(text(account, "id"))
            .is_some_and(|until| *until > at)
        {
            return Ok(items);
        }
        let mut groups: Vec<(String, Vec<usize>)> = Vec::new();
        for (i, item) in items.iter().enumerate() {
            if let Some(key) = model::update_issue_key(item, text(account, "siteHostname")) {
                if let Some(group) = groups.iter_mut().find(|g| g.0 == key) {
                    group.1.push(i);
                } else {
                    groups.push((key, vec![i]));
                }
            }
        }
        let mut fetched = 0;
        for (issue, indices) in groups {
            let at = self.current_time();
            let key = format!(
                "{}:{}:{issue}",
                text(account, "id"),
                text(account, "siteCloudId")
            );
            let ids: HashSet<String> = indices.iter().map(|i| string(&items[*i]["id"])).collect();
            let latest = indices
                .iter()
                .filter_map(|i| model::timestamp(&items[*i]["timestamp"]))
                .map(|d| d.max(0) as u64)
                .max()
                .unwrap_or(0);
            let cached = self
                .histories
                .lock()
                .unwrap()
                .entries
                .get(&key)
                .filter(|c| {
                    at < c.expires_at_ms && latest <= c.fetched_at_ms && ids.is_subset(&c.ids)
                })
                .cloned();
            let entry = if let Some(cached) = cached {
                cached
            } else {
                if fetched >= 8 {
                    continue;
                }
                fetched += 1;
                let root = format!(
                    "/ex/jira/{}/rest/api/3/issue/{issue}/changelog",
                    encoded(text(account, "siteCloudId"))
                );
                let read = || -> Result<Option<Vec<Value>>, ProviderError> {
                    let mut result =
                        self.jira(account, &format!("{root}?startAt=0&maxResults=100"), 3000)?;
                    let Some(total) = result["total"].as_u64() else {
                        return Ok(None);
                    };
                    if !result["values"].is_array() {
                        return Ok(None);
                    }
                    let size = result["maxResults"].as_u64().unwrap_or(100).clamp(1, 100);
                    if total > size {
                        result = self.jira(
                            account,
                            &format!("{root}?startAt={}&maxResults=100", total - size),
                            3000,
                        )?;
                    }
                    Ok(result["values"]
                        .as_array()
                        .map(|v| model::normalize_histories(v)))
                };
                let values = match read() {
                    Ok(Some(values)) => values,
                    Ok(None) => continue,
                    Err(error) => {
                        let at = self.current_time();
                        let mut cache = self.histories.lock().unwrap();
                        if error.transient() {
                            cache.backoffs.insert(
                                text(account, "id").into(),
                                at.saturating_add(error.retry_after_ms.unwrap_or(0).max(60000)),
                            );
                            break;
                        }
                        if error.restricted() {
                            cache.put(
                                key.clone(),
                                CacheEntry {
                                    fetched_at_ms: at,
                                    expires_at_ms: at + 2 * 60000,
                                    ids,
                                    value: json!([]),
                                },
                            );
                        }
                        continue;
                    }
                };
                let usable = values.iter().any(|h| {
                    model::timestamp(&h["created"]).is_some()
                        && !text(&h["author"], "displayName").is_empty()
                        && array(&h["items"])
                            .iter()
                            .any(|i| !text(i, "field").is_empty())
                });
                let at = self.current_time();
                CacheEntry {
                    fetched_at_ms: at,
                    expires_at_ms: at + if usable { 15 * 60000 } else { 2 * 60000 },
                    ids,
                    value: json!(values),
                }
            };
            self.histories.lock().unwrap().put(key, entry.clone());
            for i in indices {
                items[i] = model::describe_update(&items[i], array(&entry.value));
            }
        }
        Ok(items)
    }
}
fn company_site(data: &Value) -> Result<String, ProviderError> {
    array(&data["tenantContexts"])
        .iter()
        .find(|s| {
            !text(s, "cloudId").is_empty()
                && (text(s, "hostName").is_empty() || text(s, "hostName") == COMPANY)
        })
        .map(|s| text(s, "cloudId").into())
        .ok_or_else(|| {
            ProviderError::new(
                "누아 Atlassian 사이트에 접근할 수 없어요. 회사 계정과 권한을 확인해 주세요.",
            )
        })
}
fn http_error(status: u16, content_type: &str, retry: Option<u64>) -> ProviderError {
    let message=match status {429=>"서버가 요청을 제한했어요. 잠시 기다린 뒤 자동으로 다시 확인합니다.".into(),500.. =>format!("서버가 잠시 응답하지 못했어요. 자동으로 다시 확인합니다. (HTTP {status})"),401=>"인증에 실패했어요. 토큰이 만료되었거나 올바르지 않은지 확인해 주세요. (HTTP 401)".into(),403 if regex::Regex::new(r"(?i)\bjson\b").unwrap().is_match(content_type)=>"요청 권한이 없어요. 계정 권한과 토큰 범위를 확인해 주세요. (HTTP 403)".into(),403=>"서버가 접근을 거부했어요. 공유 오피스, 게스트 Wi-Fi에서는 사내 서비스가 차단될 수 있어요. 회사 Wi-Fi 또는 VPN에 연결했는지 확인해 주세요. (HTTP 403)".into(),_=>format!("서버가 요청을 처리하지 못했어요. (HTTP {status})")};
    ProviderError {
        message,
        status: Some(status),
        retry_after_ms: retry,
    }
}

#[cfg(test)]
mod comment_recovery_tests;
#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::{
        io::{Read, Write},
        net::TcpListener,
        sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        },
    };
    pub(crate) fn provider(
        fetch: impl Fn(
                &Value,
                &str,
                Method,
                Option<Value>,
                Option<&str>,
                u64,
            ) -> Result<Value, ProviderError>
            + Send
            + Sync
            + 'static,
    ) -> Providers {
        let mut p = Providers::new().unwrap();
        p.transport = Some(Arc::new(
            move |account, path, method, body, base, timeout| {
                fetch(account, path, method, body, base, timeout).map(|value| ProviderResponse {
                    value,
                    retry_after_ms: None,
                })
            },
        ));
        p
    }
    pub(super) fn jira() -> Value {
        json!({"id":"a","provider":"atlassian","baseUrl":"https://home.atlassian.com","username":"synthetic@example.com","token":"synthetic-secret","siteCloudId":"cloud","siteHostname":"team.atlassian.net","userId":"me"})
    }
    pub(super) fn gitlab() -> Value {
        json!({"id":"g","provider":"gitlab","baseUrl":"https://git.example.com","token":"synthetic-secret","userId":"10"})
    }
    pub(crate) fn response_provider(
        fetch: impl Fn(
                &Value,
                &str,
                Method,
                Option<Value>,
                Option<&str>,
                u64,
            ) -> Result<reqwest::blocking::Response, ProviderError>
            + Send
            + Sync
            + 'static,
    ) -> Providers {
        let mut p = Providers::new().unwrap();
        p.transport = Some(Arc::new(
            move |account, path, method, body, base, timeout| {
                decode_response_with_metadata(
                    fetch(account, path, method, body, base, timeout)?,
                    now(),
                )
            },
        ));
        p
    }
    pub(crate) fn http_response(
        status: &str,
        headers: &str,
        body: &str,
    ) -> reqwest::blocking::Response {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let response = format!(
            "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: {}\r\n{headers}\r\n{body}",
            body.len()
        );
        let server = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut data = [0; 8192];
            let _ = socket.read(&mut data);
            socket.write_all(response.as_bytes()).unwrap();
        });
        let response = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap()
            .get(format!("http://{address}/"))
            .send()
            .unwrap();
        server.join().unwrap();
        response
    }
    #[test]
    fn successful_response_metadata_keeps_retry_after_dates_without_reclassifying_rest_json() {
        let received_at = 784_111_777_000;
        let value = json!({"errors":[{"extensions":{"statusCode":500}}],"restValue":"synthetic"});
        let response = decode_response_with_metadata(
            http_response(
                "200 OK",
                "Retry-After: Sun, 06 Nov 1994 08:51:07 GMT\r\n",
                &value.to_string(),
            ),
            received_at,
        )
        .unwrap();
        assert_eq!(response.value, value);
        assert_eq!(response.retry_after_ms, Some(90_000));
        let p = response_provider(move |_, _, _, _, _, _| {
            Ok(http_response(
                "200 OK",
                "Retry-After: 90\r\n",
                &value.to_string(),
            ))
        });
        let body = p.get(&gitlab(), "/api/v4/todos").unwrap();
        assert_eq!(body["restValue"], "synthetic");
        assert_eq!(body["errors"][0]["extensions"]["statusCode"], 500);
    }

    #[test]
    fn graphql_retry_after_metadata_preserves_error_diagnostics_and_rate_limits() {
        let directory = std::env::temp_dir().join(format!(
            "nuuasify-header-diagnostic-{}",
            uuid::Uuid::new_v4()
        ));
        let p = response_provider(|_, _, _, _, _, _| Ok(http_response("200 OK", "Retry-After: 90\r\n", &json!({
            "errors":[{"message":"private-header-token","path":["notifications","markNotificationsByIdsAsRead"],"extensions":{"statusCode":429,"code":"RATE_LIMITED"}}]
        }).to_string()))).with_diagnostics(directory.clone());
        let error = p
            .mark_read(&jira(), &[json!("private-id")], true)
            .unwrap_err();
        assert_eq!(error.status, Some(429));
        assert_eq!(error.retry_after_ms, Some(90_000));
        let diagnostic =
            std::fs::read_to_string(directory.join("provider-diagnostics.log")).unwrap();
        assert!(diagnostic.contains("NuuasifyRead"));
        assert!(diagnostic.contains("RATE_LIMITED"));
        assert!(!diagnostic.contains("private"));
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn errors_classify_json_and_wifi_denials_and_never_include_response_secrets() {
        let json_error = decode_response(http_response(
            "403 Forbidden",
            "Content-Type: application/problem+json\r\n",
            "synthetic-secret",
        ))
        .unwrap_err();
        assert!(json_error.message.contains("토큰 범위"));
        assert_eq!(json_error.status, Some(403));
        let html_error = decode_response(http_response(
            "403 Forbidden",
            "Content-Type: text/html\r\n",
            "synthetic-secret",
        ))
        .unwrap_err();
        assert!(html_error.message.contains("공유 오피스"));
        assert!(!html_error.message.contains("synthetic-secret"));
        for (status, retry) in [
            ("429 Too Many Requests", Some(45000)),
            ("503 Unavailable", Some(45000)),
        ] {
            let error =
                decode_response(http_response(status, "Retry-After: 45\r\n", "secret-token"))
                    .unwrap_err();
            assert_eq!(error.retry_after_ms, retry);
            assert!(!error.to_string().contains("secret-token"));
        }
        assert!(decode_response(http_response(
            "302 Found",
            "Location: https://evil.invalid\r\n",
            ""
        ))
        .unwrap_err()
        .message
        .contains("인터넷 또는 VPN"));
        assert!(
            decode_response(http_response("200 OK", "", "not-json secret-token"))
                .unwrap_err()
                .message
                .contains("응답")
        );
        assert_eq!(
            decode_response(http_response("204 No Content", "", "")).unwrap(),
            Value::Null
        );
    }
    #[test]
    fn body_size_and_retry_dates_have_explicit_bounds() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let thread = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut request = [0; 4096];
            let _ = socket.read(&mut request);
            write!(
                socket,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                BODY_LIMIT + 1
            )
            .unwrap();
        });
        let response = Client::new()
            .get(format!("http://{address}"))
            .send()
            .unwrap();
        assert!(decode_response(response)
            .unwrap_err()
            .message
            .contains("너무 커"));
        thread.join().unwrap();
        assert_eq!(retry_after_milliseconds("1.25", 0), Some(1250));
        assert_eq!(
            retry_after_milliseconds("Sun, 06 Nov 1994 08:49:37 GMT", 0),
            Some(784111777000)
        );
        assert_eq!(
            retry_after_milliseconds("Sun, 06 Nov 1994 08:49:37 GMT", u64::MAX),
            Some(0)
        );
        assert_eq!(retry_after_milliseconds("Infinity", 0), None);
    }
    #[test]
    fn production_requests_refuse_non_https_and_credential_urls() {
        let p = Providers::new().unwrap();
        for base in [
            "http://127.0.0.1:1",
            "https://user:secret@example.com",
            "file:///tmp/a",
        ] {
            let error = p
                .profile(&json!({"provider":"gitlab","baseUrl":base,"token":"secret"}))
                .unwrap_err();
            assert!(!error.to_string().contains("secret"));
        }
    }
    #[test]
    fn atlassian_profile_graphql_and_mark_read_preserve_routing() {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let capture = calls.clone();
        let p = provider(move |_, path, method, body, base, timeout| {
            assert_eq!(path, "/gateway/api/graphql");
            assert_eq!(method, Method::POST);
            assert_eq!(base, None);
            assert_eq!(timeout, 15000);
            let body = body.unwrap();
            capture.lock().unwrap().push(body.clone());
            if text(&body, "query").contains("NuuasifyMe") {
                Ok(
                    json!({"data":{"me":{"user":{"accountId":"me","name":"Test"}},"tenantContexts":[{"cloudId":"cloud","hostName":COMPANY}]}}),
                )
            } else {
                Ok(json!({"data":{"notifications":{}}}))
            }
        });
        let result = p.profile(&jira()).unwrap();
        assert_eq!(result["userId"], "me");
        p.mark_read(&jira(), &[json!("id")], false).unwrap();
        let calls = calls.lock().unwrap();
        assert_eq!(
            calls[1]["variables"]["site"],
            "ari:cloud:platform::site/cloud"
        );
        assert!(text(&calls[1], "query").contains("markNotificationsByIdsAsUnread"));
    }
    #[test]
    fn graphql_transient_errors_preserve_retry_status_without_private_text() {
        for (extensions, expected_status) in [
            (json!({"statusCode":500}), Some(500)),
            (json!({"statusCode":"502"}), Some(502)),
            (json!({"statusCode":503}), Some(503)),
            (json!({"statusCode":504}), Some(504)),
            (json!({"statusCode":501}), Some(501)),
            (json!({"code":"INTERNAL_SERVER_ERROR"}), Some(500)),
            (json!({"code":"SERVICE_UNAVAILABLE"}), Some(503)),
            (json!({"code":"TIMEOUT"}), Some(504)),
            (
                json!({"statusCode":400,"code":"INTERNAL_SERVER_ERROR"}),
                Some(400),
            ),
            (json!({"statusCode":500,"code":"FORBIDDEN"}), None),
            (json!({"statusCode":500,"code":"RATE_LIMITED"}), Some(429)),
        ] {
            let metadata = extensions.clone();
            let p = provider(move |_, _, _, _, _, _| {
                Ok(json!({"errors":[{
                    "message":"private-server-token", "extensions":metadata
                }]}))
            });
            let error = p
                .mark_read(&jira(), &[json!("synthetic-id")], true)
                .unwrap_err();
            assert_eq!(error.status, expected_status, "{extensions}");
            assert!(!error.message.contains("private"));
        }
    }

    #[test]
    fn graphql_server_failure_does_not_blame_credentials() {
        let p = provider(|_, _, _, _, _, _| {
            Ok(json!({"errors":[{
                "message":"private-server-message",
                "extensions":{"statusCode":500,"code":"INTERNAL_SERVER_ERROR","classification":"DataFetchingException"}
            }]}))
        });
        let error = p.mark_read(&jira(), &[json!("id")], true).unwrap_err();
        assert!(error.message.contains("일시적인 오류"));
        assert!(!error.message.contains("토큰"));
        assert!(!error.message.contains("private"));
    }
    #[test]
    fn graphql_error_guidance_uses_metadata_not_server_message() {
        for (extensions, expected) in [
            (json!({"statusCode":"503"}), "일시적인 오류"),
            (json!({"code":"TIMEOUT"}), "일시적인 오류"),
            (json!({"statusCode":401}), "토큰 범위"),
            (json!({"code":"FORBIDDEN"}), "토큰 범위"),
            (json!({"statusCode":429}), "요청을 제한"),
            (json!({"code":"RATE_LIMITED"}), "요청을 제한"),
            (json!({}), "처리하지 못했어요"),
        ] {
            let error = graphql_error(&[
                json!({"extensions":extensions,"message":"UNAUTHORIZED private text"}),
            ]);
            assert!(error.message.contains(expected));
            assert!(!error.message.contains("private"));
        }
    }
    #[test]
    fn graphql_diagnostics_preserve_safe_fields_and_redact_server_text() {
        let directory = std::env::temp_dir().join(format!(
            "nuuasify-provider-diagnostic-{}",
            uuid::Uuid::new_v4()
        ));
        let p = provider(|_, _, _, _, _, _| Ok(json!({"errors":[{
            "message":"private-message-token",
            "path":["notifications", "markNotificationsByIdsAsRead"],
            "extensions":{"statusCode":403,"errorType":"UNAUTHORIZED","classification":"DataFetchingException","code":"FORBIDDEN","body":"private-response-body"}
        }]}))).with_diagnostics(directory.clone());
        let error = p
            .mark_read(&jira(), &[json!("private-notification-id")], true)
            .unwrap_err();
        assert_eq!(
            error.message,
            "Atlassian 요청이 거부됐어요. 이메일, 토큰 범위와 계정 권한을 확인해 주세요."
        );
        let written = std::fs::read_to_string(directory.join("provider-diagnostics.log")).unwrap();
        let entry: Value = serde_json::from_str(written.trim()).unwrap();
        assert_eq!(entry["event"], "atlassian-graphql-error");
        assert_eq!(entry["operation"], "NuuasifyRead");
        assert_eq!(
            entry["errors"][0],
            json!({"path":["notifications","markNotificationsByIdsAsRead"],"statusCode":403,"errorType":"UNAUTHORIZED","classification":"DataFetchingException","code":"FORBIDDEN"})
        );
        for secret in [
            "private-",
            "synthetic-secret",
            "synthetic@example.com",
            "team.atlassian.net",
        ] {
            assert!(!written.contains(secret));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(directory.join("provider-diagnostics.log"))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }
        std::fs::remove_dir_all(directory).unwrap();
    }
    #[test]
    fn graphql_diagnostics_bound_and_allowlist_every_server_field() {
        let errors = vec![
            json!({"message":"private-message", "path":["notifications", 2, "private_path", {"token":"private-object"}], "extensions":{
                "statusCode":"private-status", "errorType":"private_type", "classification":{"token":"private-classification"}, "code":"PRIVATE_TOKEN"
            }});
            8
        ];
        let diagnostic = graphql_diagnostic("query PrivateOperation { notifications }", &errors);
        let encoded = diagnostic.to_string();
        assert!(!encoded.to_ascii_lowercase().contains("private"));
        assert_eq!(diagnostic["operation"], "unknown");
        assert_eq!(diagnostic["errors"].as_array().unwrap().len(), 3);
        assert_eq!(
            diagnostic["errors"][0]["path"],
            json!(["notifications", 2, "[redacted]", "[redacted]"])
        );
        let long = vec![json!("notifications"); 1000];
        let diagnostic = graphql_diagnostic(ME_QUERY, &[json!({"path":long})]);
        assert_eq!(
            diagnostic["errors"][0]["path"].as_array().unwrap().len(),
            16
        );
    }
    #[test]
    fn graphql_diagnostic_write_failure_does_not_replace_provider_error() {
        let path = std::env::temp_dir().join(format!(
            "nuuasify-provider-diagnostic-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::write(&path, b"not a directory").unwrap();
        let p = provider(|_, _, _, _, _, _| Ok(json!({"errors":[{"message":"private-token"}]})))
            .with_diagnostics(path.clone());
        let error = p.profile(&jira()).unwrap_err();
        assert_eq!(
            error.message,
            "Atlassian 요청을 처리하지 못했어요. 다시 시도하고, 계속되면 연결 도움말을 확인해 주세요."
        );
        assert!(error.status.is_none());
        std::fs::remove_file(path).unwrap();
    }
    #[test]
    fn graphql_diagnostic_rotation_bounds_log_storage() {
        let directory = std::env::temp_dir().join(format!(
            "nuuasify-provider-diagnostic-{}",
            uuid::Uuid::new_v4()
        ));
        let writer = ProviderDiagnostics {
            directory: directory.clone(),
            writer: Mutex::new(()),
        };
        let value = graphql_diagnostic(ME_QUERY, &[json!({"extensions":{"code":"FORBIDDEN"}})]);
        for _ in 0..700 {
            writer.write(&value).unwrap();
        }
        for name in [
            "provider-diagnostics.log",
            "provider-diagnostics.previous.log",
        ] {
            assert!(std::fs::metadata(directory.join(name)).unwrap().len() <= 64 * 1024);
        }
        assert_eq!(std::fs::read_dir(&directory).unwrap().count(), 2);
        std::fs::remove_dir_all(directory).unwrap();
    }
    #[test]
    fn graphql_error_bodies_and_missing_company_tenant_are_redacted() {
        let p = provider(|_, _, _, _, _, _| Ok(json!({"errors":[{"message":"private-token"}]})));
        assert!(!p
            .profile(&jira())
            .unwrap_err()
            .to_string()
            .contains("private-token"));
        let p = provider(|_, _, _, _, _, _| {
            Ok(
                json!({"data":{"me":{"user":{"accountId":"me"}},"tenantContexts":[{"cloudId":"other","hostName":"evil.invalid"}]}}),
            )
        });
        assert!(p
            .profile(&jira())
            .unwrap_err()
            .message
            .contains("누아 Atlassian"));
    }
    #[test]
    fn feed_paging_has_bounded_initial_window_and_resumable_continuation() {
        let calls = Arc::new(AtomicUsize::new(0));
        let capture = calls.clone();
        let p = provider(move |_, _, _, body, _, _| {
            let n = capture.fetch_add(1, Ordering::SeqCst);
            let body = body.unwrap();
            if n > 0 {
                assert_eq!(body["variables"]["after"], format!("cursor-{n}"));
            }
            Ok(
                json!({"data":{"notifications":{"notificationFeed":{"nodes":[{"headNotification":{"notificationId":format!("n{n}"),"content":{}}}],"pageInfo":{"hasNextPage":true,"endCursor":format!("cursor-{}",n+1)}}}}}),
            )
        });
        let result = p
            .notifications(&jira(), &json!({"includeCommentDetails":false}))
            .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 10);
        assert_eq!(result["continuation"], json!({"after":"cursor-10"}));
        let older = p
            .notifications(
                &jira(),
                &json!({"continuation":result["continuation"],"includeCommentDetails":false}),
            )
            .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 11);
        assert_eq!(older["items"].as_array().unwrap().len(), 1);
    }
    #[test]
    fn invalid_feed_cursor_and_gitlab_pending_done_paging_are_not_silent() {
        let p = provider(|_, _, _, _, _, _| {
            Ok(
                json!({"data":{"notifications":{"notificationFeed":{"nodes":[],"pageInfo":{"hasNextPage":true}}}}}),
            )
        });
        assert!(p
            .notifications(&jira(), &json!({}))
            .unwrap_err()
            .message
            .contains("페이지"));
        let calls = Arc::new(AtomicUsize::new(0));
        let capture = calls.clone();
        let p = provider(move |_, path, _, _, _, _| {
            capture.fetch_add(1, Ordering::SeqCst);
            let url = url::Url::parse(&format!("https://x{path}")).unwrap();
            let pairs = url.query_pairs().collect::<HashMap<_, _>>();
            if pairs["page"] == "6" {
                Ok(json!([]))
            } else {
                Ok(json!((0..100)
                    .map(|i| json!({"id":format!("{}-{}-{i}",pairs["state"],pairs["page"])}))
                    .collect::<Vec<_>>()))
            }
        });
        let first = p.notifications(&gitlab(), &json!({})).unwrap();
        assert_eq!(first["continuation"], json!({"pending":6,"done":6}));
        assert_eq!(first["items"].as_array().unwrap().len(), 1000);
        let second = p
            .notifications(&gitlab(), &json!({"continuation":first["continuation"]}))
            .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 12);
        assert_eq!(second["continuation"], Value::Null);
    }
    #[test]
    fn gitlab_mark_done_escapes_identifiers_and_rejects_unread() {
        let p = provider(|_, path, method, _, _, _| {
            assert_eq!(path, "/api/v4/todos/a%2Fb/mark_as_done");
            assert_eq!(method, Method::POST);
            Ok(Value::Null)
        });
        p.mark_read(&gitlab(), &[json!("a/b")], true).unwrap();
        assert!(p.mark_read(&gitlab(), &[], false).is_err());
    }
    #[test]
    fn comment_details_use_eight_requests_three_seconds_and_notification_identity_cache() {
        let calls = Arc::new(AtomicUsize::new(0));
        let capture = calls.clone();
        let p = provider(move |_, path, _, _, base, timeout| {
            capture.fetch_add(1, Ordering::SeqCst);
            assert_eq!(base, Some(API));
            assert_eq!(timeout, 3000);
            Ok(
                json!({"id":path.rsplit('/').next().unwrap(),"body":{"content":[{"text":"Original comment"}]}}),
            )
        });
        let items=(1..=10).map(|i|json!({"id":format!("n{i}"),"product":"jira","url":format!("https://team.atlassian.net/browse/DEMO-1?focusedCommentId={i}")})).collect::<Vec<_>>();
        let first = p
            .enrich_notification_comments(&jira(), items.clone())
            .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 8);
        assert_eq!(
            first
                .iter()
                .filter(|i| i["commentText"].is_string())
                .count(),
            8
        );
        p.enrich_notification_comments(&jira(), items).unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 10);
        let changed = vec![
            json!({"id":"new-notification","product":"jira","url":"https://team.atlassian.net/browse/DEMO-1?focusedCommentId=1"}),
        ];
        p.enrich_notification_comments(&jira(), changed).unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 11);
    }
    #[test]
    fn comment_backlog_reaches_all_five_hundred_items_across_cache_expiry() {
        use std::sync::atomic::AtomicU64;
        let clock = Arc::new(AtomicU64::new(1000));
        let calls = Arc::new(Mutex::new(Vec::new()));
        let captured = calls.clone();
        let mut p = provider(move |_, path, _, _, base, timeout| {
            assert_eq!(base, Some(API));
            assert_eq!(timeout, 3000);
            let id = path.rsplit('/').next().unwrap().to_string();
            captured.lock().unwrap().push(id.clone());
            Ok(json!({"id":id,"body":"Fetched comment"}))
        });
        let now = clock.clone();
        p.test_clock = Some(Arc::new(move || now.load(Ordering::SeqCst)));
        let items = (1..=500).map(|i|json!({"id":format!("n{i}"),"product":"jira","url":format!("https://team.atlassian.net/browse/DEMO-1?focusedCommentId={i}")})).collect::<Vec<_>>();
        for poll in 0..100 {
            let before = calls.lock().unwrap().len();
            p.enrich_notification_comments(&jira(), items.clone())
                .unwrap();
            assert!(calls.lock().unwrap().len() - before <= 8);
            assert!(p.comments.lock().unwrap().entries.len() <= 256);
            if poll == 71 {
                let seen: HashSet<String> = calls.lock().unwrap().iter().cloned().collect();
                assert_eq!(
                    seen.len(),
                    500,
                    "The stable backlog finishes within 72 polls"
                );
            }
            clock.fetch_add(30_000, Ordering::SeqCst);
        }
        let seen: HashSet<String> = calls.lock().unwrap().iter().cloned().collect();
        assert_eq!(
            seen.len(),
            500,
            "Expired or evicted recent comments must not starve older comments"
        );
        let mut with_new = items;
        with_new.insert(0, json!({"id":"new","product":"jira","url":"https://team.atlassian.net/browse/DEMO-1?focusedCommentId=501"}));
        let before = calls.lock().unwrap().len();
        p.enrich_notification_comments(&jira(), with_new).unwrap();
        assert_eq!(
            calls.lock().unwrap()[before],
            "501",
            "A new recent comment keeps the first request slot"
        );
    }
    #[test]
    fn new_comments_and_permanent_failures_do_not_starve_the_existing_backlog() {
        use std::sync::atomic::AtomicU64;
        let clock = Arc::new(AtomicU64::new(1000));
        let calls = Arc::new(Mutex::new(Vec::new()));
        let captured = calls.clone();
        let mut p = provider(move |_, path, _, _, _, timeout| {
            assert_eq!(timeout, 3000);
            let id = path.rsplit('/').next().unwrap().parse::<u64>().unwrap();
            captured.lock().unwrap().push(id);
            if id <= 8 {
                return Err(http_error(400, "application/json", None));
            }
            Ok(json!({"id":id.to_string(),"body":"Fetched comment"}))
        });
        let now = clock.clone();
        p.test_clock = Some(Arc::new(move || now.load(Ordering::SeqCst)));
        let comment = |i| json!({"id":format!("n{i}"),"product":"jira","url":format!("https://team.atlassian.net/browse/DEMO-1?focusedCommentId={i}")});
        let existing = (1..=500).map(comment).collect::<Vec<_>>();
        for poll in 0..72 {
            let recent = 1000 + poll;
            let mut batch = existing.clone();
            batch.insert(0, comment(recent));
            let before = calls.lock().unwrap().len();
            p.enrich_notification_comments(&jira(), batch).unwrap();
            let calls = calls.lock().unwrap();
            assert_eq!(calls[before], recent);
            assert!(calls.len() - before <= 8);
            clock.fetch_add(30_000, Ordering::SeqCst);
        }
        let seen: HashSet<u64> = calls
            .lock()
            .unwrap()
            .iter()
            .copied()
            .filter(|id| *id <= 500)
            .collect();
        assert_eq!(seen.len(), 500);
    }
    #[test]
    fn comment_cursors_are_account_scoped_bounded_and_removable() {
        use std::sync::atomic::AtomicU64;
        let clock = Arc::new(AtomicU64::new(1000));
        let calls = Arc::new(Mutex::new(Vec::new()));
        let captured = calls.clone();
        let mut p = provider(move |account, path, _, _, _, _| {
            let id = path.rsplit('/').next().unwrap().to_string();
            captured
                .lock()
                .unwrap()
                .push((text(account, "id").to_string(), id.clone()));
            Ok(json!({"id":id,"body":"Fetched comment"}))
        });
        let now = clock.clone();
        p.test_clock = Some(Arc::new(move || now.load(Ordering::SeqCst)));
        let comment = |i| json!({"id":format!("n{i}"),"product":"jira","url":format!("https://team.atlassian.net/browse/DEMO-1?focusedCommentId={i}")});
        let items = (1..=24).map(comment).collect::<Vec<_>>();
        let a = jira();
        let mut b = a.clone();
        b["id"] = json!("b");
        p.enrich_notification_comments(&a, items.clone()).unwrap();
        p.enrich_notification_comments(&b, items.clone()).unwrap();
        clock.fetch_add(900_000, Ordering::SeqCst);
        for account in [&a, &b] {
            let before = calls.lock().unwrap().len();
            p.enrich_notification_comments(account, items.clone())
                .unwrap();
            let calls = calls.lock().unwrap();
            assert_eq!(calls[before].1, "1");
            assert_eq!(
                calls[before + 1].1,
                "9",
                "Each account resumes after its own cursor"
            );
        }
        // Dropping a cursor anchor restarts safely without changing the request cap.
        let after_anchor_removal = items.into_iter().filter(|i| i["id"] != "n15").collect();
        let before = calls.lock().unwrap().len();
        p.enrich_notification_comments(&a, after_anchor_removal)
            .unwrap();
        assert!(calls.lock().unwrap().len() - before <= 8);
        for index in 0..300 {
            let mut account = a.clone();
            account["id"] = json!(format!("account{index}"));
            p.enrich_notification_comments(&account, vec![comment(1), comment(2)])
                .unwrap();
        }
        assert_eq!(p.comment_cursors.lock().unwrap().len(), COMMENT_CACHE_LIMIT);
        p.forget_comment_schedule("account299");
        let cursors = p.comment_cursors.lock().unwrap();
        assert_eq!(cursors.len(), COMMENT_CACHE_LIMIT - 1);
        assert!(!cursors.iter().any(|(id, _)| id == "account299"));
        assert!(cursors.iter().any(|(id, _)| id == "account298"));
    }
    #[test]
    fn empty_or_restricted_comment_details_explicitly_clear_previous_text() {
        for status in [200, 403, 404] {
            let calls = Arc::new(AtomicUsize::new(0));
            let captured = calls.clone();
            let p = provider(move |_, path, _, _, _, _| {
                let id = path.rsplit('/').next().unwrap();
                if captured.fetch_add(1, Ordering::SeqCst) == 0 {
                    return Ok(json!({"id":id,"body":"Original comment"}));
                }
                if status != 200 {
                    return Err(http_error(status, "application/json", None));
                }
                Ok(json!({"id":id,"body":{"content":[]}}))
            });
            let mut item = json!({"id":"original","product":"jira","url":"https://team.atlassian.net/browse/DEMO-1?focusedCommentId=1"});
            let original = p
                .enrich_notification_comments(&jira(), vec![item.clone()])
                .unwrap();
            assert_eq!(original[0]["commentText"], "Original comment");
            assert_eq!(original[0]["commentTextUnavailable"], false);
            item["id"] = json!("edited");
            item["commentText"] = json!("Original comment");
            item["commentTextUnavailable"] = json!(true);
            let changed = p.enrich_notification_comments(&jira(), vec![item]).unwrap();
            assert_eq!(changed[0]["commentText"], "", "status {status}");
            assert_eq!(
                changed[0]["commentTextUnavailable"],
                status != 200,
                "status {status}"
            );
        }
    }
    #[test]
    fn restricted_comment_metadata_waits_for_negative_cache_expiry_and_clears_after_success() {
        use std::sync::atomic::AtomicU64;
        for status in [403, 404] {
            let calls = Arc::new(AtomicUsize::new(0));
            let captured = calls.clone();
            let mut p = provider(move |_, path, _, _, _, _| {
                if captured.fetch_add(1, Ordering::SeqCst) == 0 {
                    return Err(http_error(status, "application/json", None));
                }
                Ok(json!({"id":path.rsplit('/').next().unwrap(),"body":"Fetched comment"}))
            });
            let clock = Arc::new(AtomicU64::new(1000));
            let now = clock.clone();
            p.test_clock = Some(Arc::new(move || now.load(Ordering::SeqCst)));
            let item = json!({"id":"one","product":"jira","url":"https://team.atlassian.net/browse/DEMO-1?focusedCommentId=1"});
            let unavailable = p.enrich_notification_comments(&jira(), vec![item]).unwrap();
            assert_eq!(unavailable[0]["commentTextUnavailable"], true);
            clock.store(120_999, Ordering::SeqCst);
            let cached = p
                .enrich_notification_comments(&jira(), unavailable)
                .unwrap();
            assert_eq!(cached[0]["commentTextUnavailable"], true);
            assert_eq!(calls.load(Ordering::SeqCst), 1);
            clock.store(121_000, Ordering::SeqCst);
            let resolved = p.enrich_notification_comments(&jira(), cached).unwrap();
            assert_eq!(calls.load(Ordering::SeqCst), 2);
            assert_eq!(resolved[0]["commentText"], "Fetched comment");
            assert_eq!(resolved[0]["commentTextUnavailable"], false);
        }
    }
    #[test]
    fn detail_schedule_respects_throttle_and_negative_cache_deadlines_without_early_requests() {
        use std::sync::atomic::AtomicU64;
        for (status, delay) in [(429, 90_000), (403, 120_000), (404, 120_000)] {
            let count = Arc::new(AtomicUsize::new(0));
            let captured = count.clone();
            let mut p = provider(move |_, _, _, _, _, _| {
                if captured.fetch_add(1, Ordering::SeqCst) == 0 {
                    return Err(http_error(status, "application/json", Some(90_000)));
                }
                Ok(json!({"id":"1","body":""}))
            });
            let clock = Arc::new(AtomicU64::new(1000));
            let now = clock.clone();
            p.test_clock = Some(Arc::new(move || now.load(Ordering::SeqCst)));
            let items = vec![
                json!({"id":"one","product":"jira","url":"https://team.atlassian.net/browse/DEMO-1?focusedCommentId=1"}),
            ];
            let first = p
                .stream_comment_details(
                    &jira(),
                    items,
                    &CommentDetailPass::default(),
                    &mut |_| {},
                    &|| true,
                )
                .unwrap();
            assert_eq!(first.schedule.attempted, 1);
            assert!(!first.schedule.eligible_remaining);
            assert_eq!(first.schedule.next_eligible_at, Some(1000 + delay));
            clock.store(999 + delay, Ordering::SeqCst);
            let second = p
                .stream_comment_details(
                    &jira(),
                    first.items,
                    &CommentDetailPass::default(),
                    &mut |_| {},
                    &|| true,
                )
                .unwrap();
            assert_eq!(second.schedule.attempted, 0);
            assert!(!second.schedule.eligible_remaining);
            assert_eq!(count.load(Ordering::SeqCst), 1);
            clock.store(1000 + delay, Ordering::SeqCst);
            let resumed = p
                .stream_comment_details(
                    &jira(),
                    second.items,
                    &CommentDetailPass::default(),
                    &mut |_| {},
                    &|| true,
                )
                .unwrap();
            assert_eq!(resumed.schedule.attempted, 1);
            assert_eq!(count.load(Ordering::SeqCst), 2);
            assert_eq!(resumed.items[0]["commentTextUnavailable"], false);
        }
    }
    #[test]
    fn urgent_followup_keeps_a_rotating_fair_slot_and_cancellation_stops_after_first_result() {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let captured = calls.clone();
        let p = provider(move |_, path, _, _, _, _| {
            let id = path.rsplit('/').next().unwrap().to_owned();
            captured.lock().unwrap().push(id.clone());
            Ok(json!({"id":id,"body":"Resolved"}))
        });
        let items = (1..=20).map(|id| json!({"id":id.to_string(),"product":"jira","url":format!("https://team.atlassian.net/browse/DEMO-1?focusedCommentId={id}")})).collect::<Vec<_>>();
        p.advance_comment_cursor("a", "a:cloud:DEMO-1:9");
        let pass = CommentDetailPass {
            urgent_ids: (1..=8).map(|id| id.to_string()).collect(),
            urgent_slots: 7,
            max_requests: 8,
        };
        let batch = p
            .stream_comment_details(&jira(), items.clone(), &pass, &mut |_| {}, &|| true)
            .unwrap();
        assert_eq!(batch.schedule.attempted, 8);
        assert_eq!(
            *calls.lock().unwrap(),
            ["1", "2", "3", "4", "5", "6", "7", "10"]
        );
        assert!(batch.schedule.eligible_remaining);
        calls.lock().unwrap().clear();
        let active = std::sync::atomic::AtomicBool::new(true);
        let mut resolved = |_: &[Value]| active.store(false, Ordering::SeqCst);
        p.stream_comment_details(&jira(), items, &pass, &mut resolved, &|| {
            active.load(Ordering::SeqCst)
        })
        .unwrap();
        assert!(
            calls.lock().unwrap().len() <= 1,
            "No HTTP after the first callback cancels the owner"
        );
    }
    #[test]
    fn comment_cache_bounds_entries_and_retains_recently_used_details() {
        let calls = Arc::new(AtomicUsize::new(0));
        let capture = calls.clone();
        let p = provider(move |_, path, _, _, _, _| {
            capture.fetch_add(1, Ordering::SeqCst);
            Ok(json!({"id":path.rsplit('/').next().unwrap(),"body":"Fetched comment"}))
        });
        let item = |index| json!({"id":format!("n{index}"),"product":"jira","url":format!("https://team.atlassian.net/browse/DEMO-1?focusedCommentId={index}")});
        for start in (1..=256).step_by(8) {
            let items = (start..start + 8).map(item).collect();
            let enriched = p.enrich_notification_comments(&jira(), items).unwrap();
            assert!(enriched
                .iter()
                .all(|entry| entry["commentText"] == "Fetched comment"));
        }
        assert_eq!(calls.load(Ordering::SeqCst), 256);
        let enriched = p
            .enrich_notification_comments(&jira(), vec![item(1)])
            .unwrap();
        assert_eq!(enriched[0]["commentText"], "Fetched comment");
        assert_eq!(calls.load(Ordering::SeqCst), 256);
        p.enrich_notification_comments(&jira(), vec![item(257)])
            .unwrap();
        assert_eq!(p.comments.lock().unwrap().entries.len(), 256);
        p.enrich_notification_comments(&jira(), vec![item(1)])
            .unwrap();
        assert_eq!(
            calls.load(Ordering::SeqCst),
            257,
            "Recently used comment must stay cached"
        );
        let oldest = p
            .enrich_notification_comments(&jira(), vec![item(2)])
            .unwrap();
        assert_eq!(oldest[0]["commentText"], "Fetched comment");
        assert_eq!(
            calls.load(Ordering::SeqCst),
            258,
            "Least recently used comment must be fetched again"
        );
        assert_eq!(p.comments.lock().unwrap().entries.len(), 256);
    }
    #[test]
    fn optional_comment_throttle_stops_further_calls_and_preserves_feed() {
        use std::sync::atomic::AtomicU64;
        let clock = Arc::new(AtomicU64::new(1000));
        let calls = Arc::new(AtomicUsize::new(0));
        let capture = calls.clone();
        let mut p = provider(move |_, path, _, _, _, _| {
            if capture.fetch_add(1, Ordering::SeqCst) == 0 {
                return Err(http_error(429, "application/json", Some(90_000)));
            }
            Ok(json!({"id":path.rsplit('/').next().unwrap(),"body":"Fetched comment"}))
        });
        let now = clock.clone();
        p.test_clock = Some(Arc::new(move || now.load(Ordering::SeqCst)));
        let items=(1..=3).map(|i|json!({"id":i,"product":"jira","url":format!("https://team.atlassian.net/browse/DEMO-1?focusedCommentId={i}")})).collect::<Vec<_>>();
        let failed = p
            .enrich_notification_comments(&jira(), items.clone())
            .unwrap();
        assert_eq!(failed[0]["id"], items[0]["id"]);
        assert_eq!(failed[0]["commentTextUnavailable"], true);
        assert_eq!(failed[0]["commentTextUnavailableStatus"], 429);
        assert_eq!(
            &failed[1..],
            &items[1..],
            "unattempted comments stay pending"
        );
        clock.store(90_999, Ordering::SeqCst);
        assert_eq!(
            p.enrich_notification_comments(&jira(), failed.clone())
                .unwrap(),
            failed
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        clock.store(91_000, Ordering::SeqCst);
        let resumed = p.enrich_notification_comments(&jira(), items).unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 4);
        assert!(resumed
            .iter()
            .all(|item| item["commentText"] == "Fetched comment"));
    }
    #[test]
    fn test_transport_rejects_non_loopback_and_removes_credentials() {
        for url in [
            "http://localhost:1",
            "https://127.0.0.1",
            "http://user@127.0.0.1",
            "http://192.168.1.1",
        ] {
            assert!(Providers::with_test_transport(url).is_err());
        }
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut data = Vec::new();
            let mut chunk = [0; 4096];
            loop {
                let count = socket.read(&mut chunk).unwrap();
                data.extend_from_slice(&chunk[..count]);
                if let Some(split) = data.windows(4).position(|w| w == b"\r\n\r\n") {
                    let headers = String::from_utf8_lossy(&data[..split]);
                    let size = headers
                        .lines()
                        .find_map(|line| {
                            line.to_ascii_lowercase()
                                .strip_prefix("content-length:")
                                .map(|s| s.trim().parse::<usize>().unwrap())
                        })
                        .unwrap();
                    if data.len() >= split + 4 + size {
                        let request: Value =
                            serde_json::from_slice(&data[split + 4..split + 4 + size]).unwrap();
                        assert_eq!(request["method"], "profile");
                        assert!(request["account"].get("token").is_none());
                        break;
                    }
                }
            }
            let body = r#"{"ok":true,"value":{"userId":"fixture"}}"#;
            write!(
                socket,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
        });
        let p = Providers::with_test_transport(&format!("http://{address}/provider")).unwrap();
        assert_eq!(p.profile(&gitlab()).unwrap()["userId"], "fixture");
        server.join().unwrap();
    }
    fn update(id: &str, key: &str) -> Value {
        json!({"id":id,"product":"jira","title":"Writer님이 업무 항목을 업데이트했습니다","actorName":"Writer","description":"Original","url":format!("https://team.atlassian.net/browse/{key}"),"timestamp":"2026-10-30T01:49:24.373Z"})
    }
    fn history() -> Value {
        json!({"created":"2026-10-30T10:49:24.135+0900","author":{"displayName":"Writer"},"items":[{"field":"QA상태","fromString":null,"toString":"Sandbox 확인완료"}]})
    }
    #[test]
    fn history_reads_latest_page_with_three_second_budget_and_caches_event_identity() {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let capture = calls.clone();
        let p = provider(move |_, path, _, _, base, timeout| {
            assert_eq!(base, Some(API));
            assert_eq!(timeout, 3000);
            capture.lock().unwrap().push(path.to_string());
            if path.contains("startAt=0&") {
                Ok(json!({"total":250,"values":[{}]}))
            } else {
                Ok(json!({"total":250,"values":[history()]}))
            }
        });
        let item = update("n1", "DEMO-1");
        let first = p.enrich_histories(&jira(), vec![item.clone()]).unwrap();
        assert!(text(&first[0], "title").contains("QA상태"));
        assert_eq!(calls.lock().unwrap().len(), 2);
        assert!(calls.lock().unwrap()[1].contains("startAt=150&"));
        p.enrich_histories(&jira(), vec![item.clone()]).unwrap();
        assert_eq!(calls.lock().unwrap().len(), 2);
        let mut late = item.clone();
        late["id"] = json!("late");
        p.enrich_histories(&jira(), vec![item.clone(), late])
            .unwrap();
        assert_eq!(calls.lock().unwrap().len(), 4);
        let mut other = jira();
        other["id"] = json!("other");
        p.enrich_histories(&other, vec![item]).unwrap();
        assert_eq!(calls.lock().unwrap().len(), 6);
    }
    #[test]
    fn optional_history_failures_preserve_feed_and_transient_failures_stop_further_queries() {
        for status in [None, Some(403), Some(429), Some(503)] {
            let calls = Arc::new(AtomicUsize::new(0));
            let capture = calls.clone();
            let p = provider(move |_, _, _, _, _, _| {
                capture.fetch_add(1, Ordering::SeqCst);
                Err(ProviderError {
                    message: "Unavailable".into(),
                    status,
                    retry_after_ms: Some(u64::MAX),
                })
            });
            let items = vec![update("1", "DEMO-1"), update("2", "DEMO-2")];
            assert_eq!(p.enrich_histories(&jira(), items.clone()).unwrap(), items);
            assert_eq!(p.enrich_histories(&jira(), items.clone()).unwrap(), items);
            assert_eq!(
                calls.load(Ordering::SeqCst),
                if status == Some(403) { 2 } else { 1 }
            );
        }
    }
    #[test]
    fn history_lru_is_bounded_and_expiry_and_new_notification_force_refresh() {
        let calls = Arc::new(AtomicUsize::new(0));
        let capture = calls.clone();
        let p = provider(move |_, _, _, _, _, _| {
            capture.fetch_add(1, Ordering::SeqCst);
            Ok(json!({"total":1,"values":[history()]}))
        });
        for i in 0..100 {
            p.enrich_histories(&jira(), vec![update(&i.to_string(), &format!("DEMO-{i}"))])
                .unwrap();
        }
        assert_eq!(calls.load(Ordering::SeqCst), 100);
        p.enrich_histories(&jira(), vec![update("0", "DEMO-0")])
            .unwrap();
        p.enrich_histories(&jira(), vec![update("100", "DEMO-100")])
            .unwrap();
        p.enrich_histories(&jira(), vec![update("0", "DEMO-0")])
            .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 101);
        p.enrich_histories(&jira(), vec![update("1", "DEMO-1")])
            .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 102);
        let mut cache = p.histories.lock().unwrap();
        assert_eq!(cache.entries.len(), 100);
        cache
            .entries
            .get_mut("a:cloud:DEMO-0")
            .unwrap()
            .expires_at_ms = 0;
        drop(cache);
        p.enrich_histories(&jira(), vec![update("0", "DEMO-0")])
            .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 103);
    }
    #[test]
    fn history_enrichment_budget_is_eight_tickets_and_empty_cache_expires() {
        let calls = Arc::new(AtomicUsize::new(0));
        let capture = calls.clone();
        let p = provider(move |_, _, _, _, _, _| {
            capture.fetch_add(1, Ordering::SeqCst);
            Ok(json!({"total":0,"values":[]}))
        });
        let items = (0..20)
            .map(|i| update(&i.to_string(), &format!("DEMO-{i}")))
            .collect::<Vec<_>>();
        p.enrich_histories(&jira(), items.clone()).unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 8);
        p.enrich_histories(&jira(), items).unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 16);
        let mut cache = p.histories.lock().unwrap();
        let entry = cache.entries.get_mut("a:cloud:DEMO-0").unwrap();
        assert_eq!(entry.expires_at_ms - entry.fetched_at_ms, 120000);
        entry.expires_at_ms = 0;
        drop(cache);
        p.enrich_histories(&jira(), vec![update("0", "DEMO-0")])
            .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 17);
    }
    #[test]
    fn overflowing_gitlab_continuation_is_a_recoverable_error() {
        let p = provider(|_, _, _, _, _, _| {
            Ok(json!((0..100).map(|i| json!({"id":i})).collect::<Vec<_>>()))
        });
        let error = p
            .notifications(&gitlab(), &json!({"continuation":{"pending":u64::MAX}}))
            .unwrap_err();
        assert!(error.message.contains("페이지"));
    }
    #[test]
    fn enrichment_retry_after_and_cache_ttl_begin_when_response_finishes() {
        use std::sync::atomic::AtomicU64;
        for history_detail in [false, true] {
            for status in [200, 403, 429] {
                let clock = Arc::new(AtomicU64::new(1000));
                let advanced = clock.clone();
                let mut p = provider(move |_, path, _, _, _, _| {
                    advanced.store(11000, Ordering::SeqCst);
                    if status != 200 {
                        return Err(http_error(status, "application/json", Some(90000)));
                    }
                    if path.contains("/changelog") {
                        Ok(json!({"total":1,"values":[history()]}))
                    } else {
                        Ok(json!({"id":"1","body":"Comment"}))
                    }
                });
                let read_clock = clock.clone();
                p.test_clock = Some(Arc::new(move || read_clock.load(Ordering::SeqCst)));
                if history_detail {
                    p.enrich_histories(&jira(), vec![update("n1", "DEMO-1")])
                        .unwrap();
                } else {
                    p.enrich_notification_comments(&jira(),vec![json!({"id":"n1","product":"jira","url":"https://team.atlassian.net/browse/DEMO-1?focusedCommentId=1"})]).unwrap();
                }
                let cache = if history_detail {
                    p.histories.lock().unwrap()
                } else {
                    p.comments.lock().unwrap()
                };
                if status == 429 {
                    assert_eq!(cache.backoffs["a"], 101000);
                } else {
                    let entry = cache.entries.values().next().unwrap();
                    assert_eq!(entry.fetched_at_ms, 11000);
                    assert_eq!(
                        entry.expires_at_ms,
                        11000 + if status == 200 { 900000 } else { 120000 }
                    );
                }
            }
        }
    }
}

#[cfg(test)]
mod unread_tests;
