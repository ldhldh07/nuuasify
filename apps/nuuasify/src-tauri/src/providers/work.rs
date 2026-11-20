use super::*;
use regex::Regex;
use std::sync::OnceLock;

fn key_regex() -> &'static Regex {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    PATTERN.get_or_init(|| Regex::new(r"^[A-Z][A-Z0-9_]*-[0-9]+$").unwrap())
}
pub(super) fn issue_keys(value: &str) -> Vec<String> {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    unique(
        PATTERN
            .get_or_init(|| Regex::new(r"(?-u:\b)[A-Z][A-Z0-9_]*-[0-9]+(?-u:\b)").unwrap())
            .find_iter(&value.chars().take(50000).collect::<String>().to_uppercase())
            .map(|m| m.as_str().into()),
    )
}
fn origins(context: &Value) -> Vec<String> {
    array(&context["gitlabOrigins"])
        .iter()
        .filter_map(Value::as_str)
        .map(str::to_string)
        .collect()
}
fn fallback(value: &Value, default: &str) -> String {
    let v = string(value);
    if v.is_empty() {
        default.into()
    } else {
        v
    }
}
fn limited(value: &str, max: usize) -> String {
    value.chars().take(max).collect()
}

pub(super) fn mr_reference(value: &str, origins: &[String]) -> Option<Value> {
    let url = url::Url::parse(value).ok()?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || !origins.contains(&url.origin().ascii_serialization())
    {
        return None;
    }
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    let pattern =
        PATTERN.get_or_init(|| Regex::new(r"^/(.+)/-/merge_requests/([0-9]+)/?$").unwrap());
    let captures = pattern.captures(url.path())?;
    let iid = captures[2].parse::<u64>().ok()?;
    if iid == 0 || iid > 9_007_199_254_740_991 {
        return None;
    }
    let mut parts = Vec::new();
    for segment in captures[1].split('/') {
        let decoded = percent_decode(segment)?;
        if decoded.is_empty()
            || decoded == "."
            || decoded == ".."
            || decoded
                .chars()
                .any(|c| c.is_whitespace() || "\\/?#".contains(c))
        {
            return None;
        }
        parts.push(decoded);
    }
    Some(
        json!({"url":format!("{}/{}/-/merge_requests/{}",url.origin().ascii_serialization(),parts.iter().map(|p|encoded(p)).collect::<Vec<_>>().join("/"),&captures[2]),"project":parts.join("/"),"iid":iid}),
    )
}
fn percent_decode(value: &str) -> Option<String> {
    let b = value.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            if i + 2 >= b.len() {
                return None;
            }
            let a = (b[i + 1] as char).to_digit(16)?;
            let c = (b[i + 2] as char).to_digit(16)?;
            out.push((a * 16 + c) as u8);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}
fn walk(body: &Value, mut visit: impl FnMut(&Value)) {
    let mut stack = vec![body];
    for _ in 0..10000 {
        let Some(node) = stack.pop() else {
            break;
        };
        if !node.is_object() {
            continue;
        }
        visit(node);
        for key in ["content", "marks"] {
            stack.extend(array(&node[key]));
        }
    }
}
pub(super) fn mr_links(body: &Value, origins: &[String]) -> Vec<Value> {
    let mut result = Vec::new();
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    let regex = PATTERN.get_or_init(|| Regex::new(r#"https://[^\s<>"\x00-\x1f]+"#).unwrap());
    walk(body, |node| {
        let mut values = vec![
            text(&node["attrs"], "href").to_string(),
            text(&node["attrs"], "url").to_string(),
        ];
        values.extend(
            regex
                .find_iter(&limited(text(node, "text"), 50000))
                .map(|m| {
                    m.as_str()
                        .trim_end_matches([')', ']', '}', ',', '.', ';'])
                        .to_string()
                }),
        );
        for value in values {
            if let Some(link) = mr_reference(&value, origins) {
                if let Some(index) = result.iter().position(|v: &Value| v["url"] == link["url"]) {
                    result[index] = link;
                } else if result.len() < 30 {
                    result.push(link);
                }
            }
        }
    });
    result
}
pub(super) fn document_links(body: &Value) -> Vec<Value> {
    let mut result = Vec::new();
    walk(body, |node| {
        let raw = if !text(&node["attrs"], "href").is_empty() {
            text(&node["attrs"], "href")
        } else {
            text(&node["attrs"], "url")
        };
        let valid = safe_url(raw);
        if let Ok(url) = url::Url::parse(&valid) {
            let host = url.host_str().unwrap_or("").to_ascii_lowercase();
            let kind = if host == "figma.com" || host.ends_with(".figma.com") {
                Some("design")
            } else if (host == "atlassian.net" || host.ends_with(".atlassian.net"))
                && url.path().starts_with("/wiki")
            {
                Some("document")
            } else {
                None
            };
            if let Some(kind) = kind {
                if result.len() < 8 && !result.iter().any(|v: &Value| v["url"] == valid) {
                    result.push(json!({"kind":kind,"url":valid}));
                }
            }
        }
    });
    result
}

fn references(p: &Providers, a: &Value) -> Result<Value, ProviderError> {
    let cloud = text(a, "siteCloudId");
    if let Some((at, v)) = p.references.lock().unwrap().get(cloud) {
        if now().saturating_sub(*at) < 3600000 {
            return Ok(v.clone());
        }
    }
    let result = match p.jira(
        a,
        &format!("/ex/jira/{}/rest/api/3/field", encoded(cloud)),
        15000,
    ) {
        Ok(v) => v,
        Err(e) if e.restricted() => return Ok(json!({"ids":[],"known":false})),
        Err(e) => return Err(e),
    };
    let rows = result
        .as_array()
        .ok_or_else(|| ProviderError::new("Jira 관계 필드를 확인하지 못했어요."))?;
    static FIELD_PATTERN: OnceLock<Regex> = OnceLock::new();
    static DEPLOYMENT_PATTERN: OnceLock<Regex> = OnceLock::new();
    let field_re = FIELD_PATTERN.get_or_init(|| Regex::new(r"^customfield_[0-9]+$").unwrap());
    let deployment_re = DEPLOYMENT_PATTERN.get_or_init(|| Regex::new(r"^배포\s*상태$").unwrap());
    let ids: Vec<Value> = rows
        .iter()
        .filter(|f| {
            text(f, "name").contains("참조")
                && field_re.is_match(text(f, "id"))
                && (f["schema"]["type"] == "user"
                    || (f["schema"]["type"] == "array" && f["schema"]["items"] == "user"))
        })
        .map(|f| f["id"].clone())
        .collect();
    let deployment: Vec<_> = rows
        .iter()
        .filter(|f| deployment_re.is_match(text(f, "name")) && field_re.is_match(text(f, "id")))
        .collect();
    let value = json!({"ids":ids,"deploymentId":if deployment.len()==1{deployment[0]["id"].clone()}else{Value::Null},"known":true});
    p.references
        .lock()
        .unwrap()
        .insert(cloud.into(), (now(), value.clone()));
    Ok(value)
}
fn fields(reference: &Value) -> String {
    let mut result = [
        "summary",
        "parent",
        "subtasks",
        "issuetype",
        "status",
        "assignee",
        "reporter",
        "watches",
        "priority",
        "updated",
        "description",
    ]
    .into_iter()
    .map(str::to_string)
    .collect::<Vec<_>>();
    result.extend(array(&reference["ids"]).iter().map(string));
    if !reference["deploymentId"].is_null() {
        result.push(string(&reference["deploymentId"]));
    }
    result.join(",")
}
fn issue(row: &Value, a: &Value, reference: &Value, origins: &[String]) -> Value {
    let f = &row["fields"];
    let key = text(row, "key");
    let user = text(a, "userId");
    let parent_key = text(&f["parent"], "key");
    let parent = if key_regex().is_match(parent_key) && parent_key != key {
        json!({"key":parent_key,"title":limited(&fallback(&f["parent"]["fields"]["summary"],parent_key),1000),"url":safe_url(&format!("https://{}/browse/{parent_key}",text(a,"siteHostname")))})
    } else {
        Value::Null
    };
    let referenced = !user.is_empty()
        && array(&reference["ids"]).iter().any(|id| {
            let v = &f[string(id)];
            if v.is_array() {
                array(v).iter().any(|u| text(u, "accountId") == user)
            } else {
                text(v, "accountId") == user
            }
        });
    let deployment = f[string(&reference["deploymentId"])]["value"]
        .as_str()
        .map(|s| limited(s, 200));
    let links = mr_links(&f["description"], origins)
        .into_iter()
        .map(|mut l| {
            l["source"] = json!("description");
            l
        })
        .collect::<Vec<_>>();
    json!({"id":string(&row["id"]),"key":key,"accountId":a["id"],"title":fallback(&f["summary"],key),"status":fallback(&f["status"]["name"],"상태 미확인"),"statusCategory":fallback(&f["status"]["statusCategory"]["key"],"unknown"),"assignee":fallback(&f["assignee"]["displayName"],"담당자 없음"),"assignedToMe":!user.is_empty()&&text(&f["assignee"],"accountId")==user,"reportedByMe":!user.is_empty()&&text(&f["reporter"],"accountId")==user,"referencedByMe":referenced,"watching":f["watches"]["isWatching"]==true,"referenceKnown":reference["known"]==true,"priority":fallback(&f["priority"]["name"],""),"updatedAt":fallback(&f["updated"],""),"url":safe_url(&format!("https://{}/browse/{key}",text(a,"siteHostname"))),"deploymentStatus":deployment,"parent":parent,"hasChildren":!array(&f["subtasks"]).is_empty()||f["issuetype"]["hierarchyLevel"].as_i64().unwrap_or(0)>0,"links":document_links(&f["description"]),"mergeRequestLinks":links})
}
fn add_comment_links(issue: &mut Value, body: &Value, origins: &[String], url: &str, cap: usize) {
    let links = issue["mergeRequestLinks"].as_array_mut().unwrap();
    for mut link in mr_links(body, origins) {
        if let Some(existing) = links.iter_mut().find(|l| l["url"] == link["url"]) {
            if existing["commentUrl"].is_null() {
                existing["source"] = json!("comment");
                existing["commentUrl"] = json!(url);
            }
        } else if links.len() < cap {
            link["source"] = json!("comment");
            link["commentUrl"] = json!(url);
            links.push(link);
        }
    }
}
fn children(p: &Providers, a: &Value, issues: &mut [Value]) -> Result<(), ProviderError> {
    let keys: Vec<String> = issues
        .iter()
        .filter(|i| i["hasChildren"] == true)
        .map(|i| text(i, "key").to_string())
        .filter(|k| model::valid_issue_key(k))
        .collect();
    if keys.is_empty() {
        return Ok(());
    }
    let load = || -> Result<(Vec<(String, Value)>, bool), ProviderError> {
        let mut entries: Vec<(String, Value)> = Vec::new();
        let mut cursor = String::new();
        let mut truncated = false;
        for page in 0..2 {
            let mut params = vec![
                (
                    "jql",
                    format!("parent IN ({}) ORDER BY key ASC", keys.join(",")),
                ),
                ("maxResults", "100".into()),
                ("fields", "summary,parent,status,assignee".into()),
            ];
            if !cursor.is_empty() {
                params.push(("nextPageToken", cursor.clone()));
            }
            let result = p.jira(
                a,
                &format!(
                    "/ex/jira/{}/rest/api/3/search/jql?{}",
                    encoded(text(a, "siteCloudId")),
                    query(&params)
                ),
                15000,
            )?;
            let rows = result["issues"]
                .as_array()
                .ok_or_else(|| ProviderError::new("하위 티켓 응답을 확인하지 못했어요."))?;
            for row in rows.iter().take(100) {
                let parent = text(&row["fields"]["parent"], "key");
                if model::valid_issue_key(text(row, "key"))
                    && keys.iter().any(|k| k == parent)
                    && text(row, "key") != parent
                {
                    let entry = (
                        parent.to_string(),
                        model::child_summary(row, text(a, "siteHostname")),
                    );
                    if let Some(index) = entries.iter().position(|(_, e)| e["key"] == row["key"]) {
                        entries[index] = entry;
                    } else {
                        entries.push(entry);
                    }
                }
            }
            let next = text(&result, "nextPageToken");
            if result["isLast"] != false && next.is_empty() {
                truncated = rows.len() > 100;
                break;
            }
            if next.is_empty() || next == cursor {
                return Err(ProviderError::new(
                    "하위 티켓 다음 페이지를 확인하지 못했어요.",
                ));
            }
            cursor = next.into();
            if page == 1 {
                truncated = true;
            }
        }
        Ok((entries, truncated))
    };
    match load() {
        Ok((entries, truncated)) => {
            for i in issues {
                if keys.iter().any(|k| k == text(i, "key")) {
                    i["children"] = json!({"items":entries.iter().filter(|(parent,_)|parent==text(i,"key")).map(|(_,v)|v).collect::<Vec<_>>(),"truncated":truncated,"unavailable":false});
                }
            }
        }
        Err(e) if e.transient() && e.status.is_some() => return Err(e),
        Err(_) => {
            for i in issues {
                if keys.iter().any(|k| k == text(i, "key")) {
                    i["children"] = json!({"items":[],"truncated":false,"unavailable":true});
                }
            }
        }
    }
    Ok(())
}

pub(super) fn work(
    p: &Providers,
    a: &Value,
    keys: &[String],
    context: &Value,
) -> Result<Value, ProviderError> {
    if text(a, "provider") == "atlassian" {
        jira_work(p, a, keys, context)
    } else {
        gitlab_work(p, a, keys, context)
    }
}
fn jira_work(
    providers: &Providers,
    account: &Value,
    keys: &[String],
    context: &Value,
) -> Result<Value, ProviderError> {
    let reference = references(providers, account)?;
    let keys = unique(keys.iter().filter(|k| key_regex().is_match(k)).cloned())
        .into_iter()
        .take(40)
        .collect::<Vec<_>>();
    let jql = format!(
        "(assignee = currentUser() AND statusCategory != Done){} ORDER BY updated DESC",
        if keys.is_empty() {
            String::new()
        } else {
            format!(" OR key IN ({})", keys.join(","))
        }
    );
    let mut issues: Vec<Value> = Vec::new();
    let mut cursor = String::new();
    let mut truncated = false;
    let origins = origins(context);
    for page in 0..2 {
        let mut params = vec![
            ("jql", jql.clone()),
            ("maxResults", "100".into()),
            ("fields", fields(&reference)),
        ];
        if !cursor.is_empty() {
            params.push(("nextPageToken", cursor.clone()));
        }
        let result = providers.jira(
            account,
            &format!(
                "/ex/jira/{}/rest/api/3/search/jql?{}",
                encoded(text(account, "siteCloudId")),
                query(&params)
            ),
            15000,
        )?;
        let rows = result["issues"]
            .as_array()
            .ok_or_else(|| ProviderError::new("Jira 업무 응답 형식이 예상과 달라요."))?;
        for row in rows {
            if !key_regex().is_match(text(row, "key")) {
                continue;
            }
            let normalized = issue(row, account, &reference, &origins);
            if let Some(index) = issues.iter().position(|i| i["key"] == row["key"]) {
                issues[index] = normalized;
            } else {
                issues.push(normalized);
            }
        }
        let next = text(&result, "nextPageToken");
        if result["isLast"] != false && next.is_empty() {
            break;
        }
        if next.is_empty() || next == cursor {
            return Err(ProviderError::new(
                "Jira 업무 페이지를 이어서 읽지 못했어요.",
            ));
        }
        cursor = next.into();
        if page == 1 {
            truncated = true;
        }
    }
    let mut comments_limited = false;
    let mut comments_unavailable = false;
    if !origins.is_empty() {
        let mut indices = (0..issues.len()).collect::<Vec<_>>();
        indices.sort_by_key(|i| issues[*i]["assignedToMe"] != true);
        comments_limited = indices.len() > 20;
        for i in indices.into_iter().take(20) {
            let fetch = || -> Result<(Vec<Value>, bool), ProviderError> {
                let mut comments = Vec::new();
                let mut start = 0;
                let mut limited = false;
                for page in 0..2 {
                    let result = providers.jira(
                        account,
                        &format!(
                            "/ex/jira/{}/rest/api/3/issue/{}/comment?{}",
                            encoded(text(account, "siteCloudId")),
                            encoded(text(&issues[i], "key")),
                            query(&[
                                ("startAt", start.to_string()),
                                ("maxResults", "100".into()),
                                ("orderBy", "-created".into())
                            ])
                        ),
                        15000,
                    )?;
                    let rows = result["comments"].as_array().ok_or_else(|| {
                        ProviderError::new("Jira 댓글 응답 형식이 예상과 달라요.")
                    })?;
                    comments.extend(rows.iter().cloned());
                    start += rows.len();
                    if result["total"]
                        .as_u64()
                        .is_some_and(|total| start as u64 >= total)
                        || rows.is_empty()
                    {
                        break;
                    }
                    if page == 1 {
                        limited = true;
                    }
                }
                Ok((comments, limited))
            };
            match fetch() {
                Ok((comments, limited)) => {
                    comments_limited |= limited;
                    for comment in comments {
                        let url = format!(
                            "{}?focusedCommentId={}",
                            text(&issues[i], "url"),
                            encoded(&string(&comment["id"]))
                        );
                        add_comment_links(
                            &mut issues[i],
                            &comment["body"],
                            &origins,
                            &url,
                            usize::MAX,
                        );
                    }
                }
                Err(e) if e.restricted() => comments_unavailable = true,
                Err(e) => return Err(e),
            }
        }
    }
    children(providers, account, &mut issues)?;
    Ok(
        json!({"issues":issues,"mergeRequests":[],"truncated":truncated,"commentsLimited":comments_limited,"commentsUnavailable":comments_unavailable}),
    )
}

fn gitlab_work(
    p: &Providers,
    a: &Value,
    keys: &[String],
    context: &Value,
) -> Result<Value, ProviderError> {
    let user = text(a, "userId");
    if user.is_empty() {
        return Err(ProviderError::new(
            "GitLab 계정 정보를 갱신한 뒤 다시 확인해 주세요.",
        ));
    }
    let origin = url::Url::parse(text(a, "baseUrl"))
        .map_err(|_| ProviderError::new("GitLab 서버 주소를 확인해 주세요."))?
        .origin()
        .ascii_serialization();
    let origins = vec![origin];
    let mut rows: Vec<Value> = Vec::new();
    let mut truncated = false;
    let put = |rows: &mut Vec<Value>, row: Value| {
        if let Some(i) = rows.iter().position(|r| r["id"] == row["id"]) {
            rows[i] = row;
        } else {
            rows.push(row);
        }
    };
    for reviewer in if context["onlyLinked"] == true {
        vec![false]
    } else {
        vec![false, true]
    } {
        for page in 1..=2 {
            let mut params = vec![
                ("scope", "all".into()),
                ("state", "opened".into()),
                ("order_by", "updated_at".into()),
                ("sort", "desc".into()),
                ("per_page", "100".into()),
                ("page", page.to_string()),
            ];
            if reviewer {
                params.push(("reviewer_id", user.into()));
            }
            let result = p.get(a, &format!("/api/v4/merge_requests?{}", query(&params)))?;
            let result = result
                .as_array()
                .ok_or_else(|| ProviderError::new("GitLab 업무 응답 형식이 예상과 달라요."))?;
            for row in result {
                put(&mut rows, row.clone());
            }
            if result.len() < 100 {
                break;
            }
            if page == 2 {
                truncated = true;
            }
        }
    }
    let valid = unique(keys.iter().filter(|k| key_regex().is_match(k)).cloned());
    for key in valid.iter().take(20) {
        let params = query(&[
            ("scope", "all".into()),
            ("state", "all".into()),
            ("search", key.clone()),
            ("in", "title,description".into()),
            ("per_page", "100".into()),
            ("order_by", "updated_at".into()),
            ("sort", "desc".into()),
        ]);
        let result = p.get(a, &format!("/api/v4/merge_requests?{params}"))?;
        let result = result
            .as_array()
            .ok_or_else(|| ProviderError::new("GitLab 티켓 검색 응답 형식이 예상과 달라요."))?;
        for row in result {
            if issue_keys(&format!(
                "{}\n{}",
                text(row, "title"),
                text(row, "description")
            ))
            .contains(key)
            {
                put(&mut rows, row.clone());
            }
        }
        truncated |= result.len() == 100;
    }
    truncated |= valid.len() > 20;
    let mut explicit: Vec<(String, Vec<Value>)> = Vec::new();
    for reference in array(&context["references"]) {
        if mr_reference(text(reference, "url"), &origins).is_some() {
            let url = text(reference, "url");
            if let Some(entry) = explicit.iter_mut().find(|(u, _)| u == url) {
                entry.1.push(reference.clone());
            } else {
                explicit.push((url.into(), vec![reference.clone()]));
            }
        }
    }
    let mut direct = 0;
    let mut detailed = HashSet::new();
    let mut links_unavailable = false;
    for (url, _) in &explicit {
        if rows
            .iter()
            .any(|r| mr_reference(text(r, "web_url"), &origins).is_some_and(|v| v["url"] == *url))
        {
            continue;
        }
        direct += 1;
        if direct > 20 {
            truncated = true;
            continue;
        }
        let reference = mr_reference(url, &origins).unwrap();
        match p.get(
            a,
            &format!(
                "/api/v4/projects/{}/merge_requests/{}",
                encoded(text(&reference, "project")),
                reference["iid"]
            ),
        ) {
            Ok(row) => {
                detailed.insert(string(&row["id"]));
                put(&mut rows, row);
            }
            Err(e) if matches!(e.status, Some(403 | 404)) => links_unavailable = true,
            Err(e) => return Err(e),
        }
    }
    let mut details = detailed.len();
    let mut detail_limited = false;
    let mut result = Vec::new();
    for mut row in rows {
        let linked = issue_keys(&format!(
            "{}\n{}\n{}",
            text(&row, "title"),
            text(&row, "source_branch"),
            text(&row, "description")
        ));
        let reviewer = array(&row["reviewers"])
            .iter()
            .any(|u| string(&u["id"]) == user);
        let authored = string(&row["author"]["id"]) == user;
        let canonical = mr_reference(text(&row, "web_url"), &origins);
        let linked_issues = explicit
            .iter()
            .find(|(u, _)| canonical.as_ref().is_some_and(|v| v["url"] == *u))
            .map(|(_, v)| v.iter().map(|r| r["issueUrl"].clone()).collect::<Vec<_>>())
            .unwrap_or_default();
        if linked_issues.is_empty()
            && !linked.iter().any(|k| keys.contains(k))
            && (context["onlyLinked"] == true || (!reviewer && !authored))
        {
            continue;
        }
        let endpoint = format!(
            "/api/v4/projects/{}/merge_requests/{}",
            encoded(&string(&row["project_id"])),
            encoded(&string(&row["iid"]))
        );
        let mut review = if reviewer {
            json!("unknown")
        } else {
            Value::Null
        };
        if detailed.contains(&string(&row["id"])) || details < 20 {
            if !detailed.contains(&string(&row["id"])) {
                details += 1;
                let detail = p.get(a, &endpoint)?;
                if let (Some(row), Some(detail)) = (row.as_object_mut(), detail.as_object()) {
                    row.extend(detail.clone());
                }
            }
            if reviewer
                && row["draft"] != true
                && !matches!(text(&row, "state"), "merged" | "closed")
            {
                match p.get(a, &format!("{endpoint}/reviewers")) {
                    Ok(reviewers) => {
                        review = json!(array(&reviewers)
                            .iter()
                            .find(|e| string(&e["user"]["id"]) == user)
                            .map(|e| fallback(&e["state"], "unknown"))
                            .unwrap_or_else(|| "unknown".into()));
                    }
                    Err(e) if matches!(e.status, Some(403 | 404)) => {}
                    Err(e) => return Err(e),
                }
            }
        } else {
            detail_limited = true;
        }
        let merge_user = if row["merge_user"].is_null() {
            &row["merged_by"]
        } else {
            &row["merge_user"]
        };
        result.push(json!({"id":string(&row["id"]),"iid":row["iid"],"projectId":row["project_id"],"accountId":a["id"],"title":fallback(&row["title"],&format!("MR !{}",string(&row["iid"]))),"project":text(&row["references"],"full").split('!').next().filter(|s|!s.is_empty()).unwrap_or("GitLab"),"url":safe_url(text(&row,"web_url")),"updatedAt":fallback(&row["updated_at"],""),"linkedKeys":linked,"linkedIssues":linked_issues,"primaryKeys":issue_keys(&format!("{}\n{}",text(&row,"title"),text(&row,"source_branch"))),"createdAt":fallback(&row["created_at"],""),"mergedAt":fallback(&row["merged_at"],""),"closedAt":fallback(&row["closed_at"],""),"authorName":fallback(&row["author"]["name"],""),"mergedByName":fallback(&merge_user["name"],""),"closedByName":fallback(&row["closed_by"]["name"],""),"state":fallback(&row["state"],"unknown"),"metadataKnown":true,"draft":row["draft"]==true||row["work_in_progress"]==true,"authoredByMe":authored,"reviewerAssigned":reviewer,"headSha":fallback(&row["sha"],text(&row["diff_refs"],"head_sha")),"reviewState":review,"pipelineStatus":if text(&row["head_pipeline"],"status").is_empty(){&row["pipeline"]["status"]}else{&row["head_pipeline"]["status"]},"pipelineUrl":safe_url(if text(&row["head_pipeline"],"web_url").is_empty(){text(&row["pipeline"],"web_url")}else{text(&row["head_pipeline"],"web_url")})}));
    }
    Ok(
        json!({"issues":[],"mergeRequests":result,"truncated":truncated,"detailLimited":detail_limited,"linksUnavailable":links_unavailable}),
    )
}

pub(super) fn context(
    p: &Providers,
    a: &Value,
    key: &str,
    context: &Value,
) -> Result<Value, ProviderError> {
    if text(a, "provider") != "atlassian" || !model::valid_issue_key(key) {
        return Err(ProviderError::new("올바른 Jira 계정과 티켓 키가 필요해요."));
    }
    let reference = references(p, a)?;
    let root = format!(
        "/ex/jira/{}/rest/api/3/issue/{}",
        encoded(text(a, "siteCloudId")),
        encoded(key)
    );
    let row = p.jira(
        a,
        &format!("{root}?{}", query(&[("fields", fields(&reference))])),
        15000,
    )?;
    if row["key"] != key || !row["fields"].is_object() {
        return Err(ProviderError::new(
            "요청한 Jira 티켓의 응답을 확인하지 못했어요.",
        ));
    }
    let origins = origins(context);
    let mut issue = issue(&row, a, &reference, &origins);
    let description = model::document_text(&row["fields"]["description"], 20000);
    let mut links = array(&issue["links"]).to_vec();
    let mut comments = json!({"items":[],"total":null,"truncated":false,"unavailable":false});
    match p.jira(
        a,
        &format!(
            "{root}/comment?{}",
            query(&[("maxResults", "50".into()), ("orderBy", "-created".into())])
        ),
        15000,
    ) {
        Ok(result) => {
            let rows = result["comments"]
                .as_array()
                .ok_or_else(|| ProviderError::new("Jira 댓글 응답 형식이 예상과 달라요."))?;
            let mut items = Vec::new();
            for row in rows.iter().take(50) {
                let id = string(&row["id"]);
                let url = format!("{}?focusedCommentId={}", text(&issue, "url"), encoded(&id));
                for link in document_links(&row["body"]) {
                    if links.len() < 16 && !links.iter().any(|l| l["url"] == link["url"]) {
                        links.push(link);
                    }
                }
                add_comment_links(&mut issue, &row["body"], &origins, &url, 100);
                let mut item = json!({"id":id,"url":url,"authorName":fallback(&row["author"]["displayName"],""),"createdAt":fallback(&row["created"],""),"updatedAt":fallback(&row["updated"],"")});
                item.as_object_mut().unwrap().extend(
                    model::document_text(&row["body"], 4000)
                        .as_object()
                        .unwrap()
                        .clone(),
                );
                items.push(item);
            }
            let total = result["total"].as_u64().unwrap_or(rows.len() as u64);
            comments = json!({"items":items,"total":total,"truncated":total>rows.len().min(50) as u64||rows.len()>50,"unavailable":false});
        }
        Err(e) if e.restricted() => {
            comments["unavailable"] = json!(true);
            comments["error"] = json!(e.message);
        }
        Err(e) => return Err(e),
    }
    let read_changes = || -> Result<Value, ProviderError> {
        let read = |start: u64| {
            p.jira(
                a,
                &format!(
                    "{root}/changelog?{}",
                    query(&[("startAt", start.to_string()), ("maxResults", "100".into())])
                ),
                15000,
            )
        };
        let mut result = read(0u64)?;
        if !result["values"].is_array() || result["total"].as_u64().is_none() {
            return Err(ProviderError::new(
                "Jira 상태 이력 응답 형식이 예상과 달라요.",
            ));
        }
        let size = result["maxResults"].as_u64().unwrap_or(100).clamp(1, 100);
        let start = result["total"].as_u64().unwrap().saturating_sub(size);
        if start > 0 {
            result = read(start)?;
        }
        let rows = result["values"]
            .as_array()
            .ok_or_else(|| ProviderError::new("Jira 상태 이력 응답 형식이 예상과 달라요."))?;
        let total = result["total"]
            .as_u64()
            .ok_or_else(|| ProviderError::new("Jira 상태 이력 응답 형식이 예상과 달라요."))?;
        let mut items = Vec::new();
        for history in rows.iter().take(100) {
            for (index, item) in array(&history["items"])
                .iter()
                .take(100)
                .filter(|v| v["fieldId"] == "status" || v["field"] == "status")
                .enumerate()
            {
                items.push(json!({"id":format!("{}:{index}",string(&history["id"])),"timestamp":fallback(&history["created"],""),"authorName":fallback(&history["author"]["displayName"],""),"from":limited(text(item,"fromString"),1000),"to":limited(text(item,"toString"),1000)}));
            }
        }
        Ok(
            json!({"items":items,"total":total,"truncated":start>0||result["isLast"]==false||total>rows.len() as u64||rows.len()>100,"unavailable":false}),
        )
    };
    let changes = match read_changes() {
        Ok(v) => v,
        Err(e) => {
            let mut v = json!({"items":[],"total":null,"truncated":false,"unavailable":true,"error":e.message});
            if e.status.is_some_and(|s| s == 429 || s >= 500) {
                v["retryAfterMs"] = json!(e.retry_after_ms.unwrap_or(0).max(60000));
            }
            v
        }
    };
    issue["links"] = json!(links);
    let mut issues = vec![issue];
    children(p, a, &mut issues)?;
    Ok(
        json!({"issue":issues.remove(0),"description":description,"comments":comments,"changes":changes}),
    )
}

#[cfg(test)]
mod tests {
    use super::super::tests::{gitlab, jira, provider};
    use super::*;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };
    #[test]
    fn work_key_validation_reuses_one_compiled_pattern() {
        let first = key_regex();
        for _ in 0..100 {
            assert!(std::ptr::eq(first, key_regex()));
            assert!(key_regex().is_match("DEMO-123"));
            assert!(!key_regex().is_match("DEMO-１２３"));
        }
    }
    fn params(path: &str) -> HashMap<String, String> {
        url::Url::parse(&format!("https://example.invalid{path}"))
            .unwrap()
            .query_pairs()
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect()
    }
    fn mr() -> Value {
        json!({"id":1,"iid":7,"project_id":9,"title":"[DEMO-42] Task","source_branch":"feature/DEMO-42","web_url":"https://git.example.com/team/app/-/merge_requests/7","reviewers":[{"id":10,"state":"active"}],"author":{"id":20,"name":"Author"},"state":"opened","created_at":"2026-10-20T10:00:00Z"})
    }
    #[test]
    fn jira_scoped_paging_constrains_keys_and_preserves_public_roles_and_parent() {
        let count = Arc::new(AtomicUsize::new(0));
        let capture = count.clone();
        let p = provider(move |_, path, _, _, base, _| {
            assert_eq!(base, Some(API));
            if path.ends_with("/field") {
                return Ok(
                    json!([{"id":"customfield_123","name":"cc.참조자","schema":{"type":"array","items":"user"}},{"id":"customfield_456","name":"참조문서","schema":{"type":"string"}}]),
                );
            }
            let n = capture.fetch_add(1, Ordering::SeqCst) + 1;
            let q = params(path);
            assert!(!q["jql"].contains("injection"));
            assert_eq!(q["jql"].matches("DEMO-42").count(), 1);
            assert!(q["fields"].contains("parent"));
            assert!(q["fields"].contains("customfield_123"));
            assert!(!q["fields"].contains("customfield_456"));
            if n == 2 {
                assert_eq!(q["nextPageToken"], "next");
            }
            Ok(
                json!({"issues":[{"id":n,"key":format!("DEMO-{n}"),"fields":{"summary":"Task","parent":if n==1{json!({"key":"DEMO-10","self":"https://evil.invalid","fields":{"summary":"Parent","token":"parent-private"}})}else{json!({"key":"DEMO-2"})},"assignee":{"accountId":"me"},"reporter":{"accountId":if n==2{"me"}else{"other"}},"customfield_123":if n==1{json!([{"accountId":"me"}])}else{Value::Null},"watches":{"isWatching":n==2}}}],"isLast":n==2,"nextPageToken":if n==1{json!("next")}else{Value::Null}}),
            )
        });
        let out = p
            .work(
                &jira(),
                &[
                    "DEMO-42".into(),
                    "DEMO-42".into(),
                    "injection) OR text ~ secret".into(),
                ],
                &json!({}),
            )
            .unwrap();
        assert_eq!(count.load(Ordering::SeqCst), 2);
        let rows = array(&out["issues"]);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["assignedToMe"], true);
        assert_eq!(rows[0]["referencedByMe"], true);
        assert_eq!(rows[0]["reportedByMe"], false);
        assert_eq!(rows[1]["reportedByMe"], true);
        assert_eq!(rows[1]["watching"], true);
        assert_eq!(rows[1]["parent"], Value::Null);
        assert_eq!(
            rows[0]["parent"],
            json!({"key":"DEMO-10","title":"Parent","url":"https://team.atlassian.net/browse/DEMO-10"})
        );
        assert!(!out.to_string().contains("parent-private"));
        assert!(!out.to_string().contains("synthetic-secret"));
    }
    #[test]
    fn restricted_reference_discovery_does_not_hide_other_roles() {
        let p = provider(|_, path, _, _, _, _| {
            if path.ends_with("/field") {
                Err(http_error(403, "application/json", None))
            } else {
                Ok(
                    json!({"issues":[{"key":"DEMO-1","fields":{"reporter":{"accountId":"me"}}}],"isLast":true}),
                )
            }
        });
        let out = p.work(&jira(), &[], &json!({})).unwrap();
        assert_eq!(out["issues"][0]["referenceKnown"], false);
        assert_eq!(out["issues"][0]["reportedByMe"], true);
    }
    #[test]
    fn links_reject_credentials_lookalike_hosts_and_encoded_project_separators() {
        let links = document_links(
            &json!({"content":[{"attrs":{"url":"javascript:alert(1)"}},{"attrs":{"url":"https://figma.com.evil.invalid/a"}},{"attrs":{"url":"https://user:pass@figma.com/a"}},{"attrs":{"url":"https://www.figma.com/design/a"}},{"attrs":{"url":"https://team.atlassian.net/wiki/a"}}]}),
        );
        assert_eq!(
            links.iter().map(|v| text(v, "kind")).collect::<Vec<_>>(),
            ["document", "design"]
        );
        assert_eq!(
            issue_keys("[demo-12] feature/DEMO-123 xDEMO-2 DEMO-12"),
            ["DEMO-12", "DEMO-123", "XDEMO-2"]
        );
        let allowed = vec!["https://git.example.com".into()];
        for raw in [
            "https://evil.invalid/g/p/-/merge_requests/1",
            "https://x:secret@git.example.com/g/p/-/merge_requests/1",
            "https://git.example.com/g%2Fp/-/merge_requests/1",
            "https://git.example.com/g/p/-/merge_requests/0",
            "https://git.example.com/g/p/-/merge_requests/9007199254740992",
        ] {
            assert!(mr_reference(raw, &allowed).is_none(), "{raw}");
        }
        assert_eq!(
            mr_reference(
                "https://git.example.com/g/p/-/merge_requests/7?view=all#note",
                &allowed
            )
            .unwrap()["url"],
            "https://git.example.com/g/p/-/merge_requests/7"
        );
    }
    #[test]
    fn reviewer_account_state_is_not_review_state_and_review_filter_supplements_global() {
        let paths = Arc::new(Mutex::new(Vec::new()));
        let capture = paths.clone();
        let p = provider(move |_, path, _, _, _, _| {
            capture.lock().unwrap().push(path.to_string());
            if path.ends_with("/reviewers") {
                Ok(json!([{"user":{"id":10},"state":"reviewed"}]))
            } else if path.ends_with("/7") {
                let mut row = mr();
                row["head_pipeline"] =
                    json!({"status":"success","web_url":"https://git.example.com/pipeline/1"});
                Ok(row)
            } else {
                Ok(json!([mr()]))
            }
        });
        let result = p.work(&gitlab(), &["DEMO-42".into()], &json!({})).unwrap();
        let rows = array(&result["mergeRequests"]);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["reviewState"], "reviewed");
        assert_eq!(rows[0]["pipelineStatus"], "success");
        assert_eq!(rows[0]["authorName"], "Author");
        assert_eq!(rows[0]["mergedAt"], "");
        assert_eq!(rows[0]["linkedKeys"], json!(["DEMO-42"]));
        assert!(paths
            .lock()
            .unwrap()
            .iter()
            .any(|s| s.contains("reviewer_id=10")));
    }
    #[test]
    fn unsupported_reviews_are_unknown_but_throttling_is_not_swallowed() {
        for status in [404, 429] {
            let p = provider(move |_, path, _, _, _, _| {
                if path.ends_with("/reviewers") {
                    Err(http_error(status, "application/json", Some(45000)))
                } else if path.ends_with("/7") {
                    Ok(mr())
                } else {
                    Ok(json!([mr()]))
                }
            });
            let result = p.work(&gitlab(), &[], &json!({}));
            if status == 404 {
                assert_eq!(
                    result.unwrap()["mergeRequests"][0]["reviewState"],
                    "unknown"
                );
            } else {
                assert_eq!(result.unwrap_err().retry_after_ms, Some(45000));
            }
        }
    }
    #[test]
    fn jira_comment_paging_is_newest_first_connected_only_and_permission_partial() {
        let p = provider(|_, path, _, _, _, _| {
            if path.ends_with("/field") {
                return Ok(json!([]));
            }
            if path.contains("/search/jql?") {
                return Ok(
                    json!({"issues":[{"key":"DEMO-1","fields":{}},{"key":"DEMO-2","fields":{}}]}),
                );
            }
            if path.contains("DEMO-2/comment") {
                return Err(http_error(403, "application/json", None));
            }
            let q = params(path);
            assert_eq!(q["orderBy"], "-created");
            let second = q["startAt"] == "1";
            Ok(
                json!({"total":2,"comments":[{"id":if second{"22"}else{"21"},"body":{"content":[{"text":if second{"No link"}else{"https://git.example.com/group/web/-/merge_requests/8 https://evil.invalid/g/p/-/merge_requests/1"}}]}}]}),
            )
        });
        let result = p
            .work(
                &jira(),
                &[],
                &json!({"gitlabOrigins":["https://git.example.com"]}),
            )
            .unwrap();
        assert_eq!(result["commentsUnavailable"], true);
        assert_eq!(result["commentsLimited"], false);
        assert_eq!(array(&result["issues"][0]["mergeRequestLinks"]).len(), 1);
        assert_eq!(
            result["issues"][0]["mergeRequestLinks"][0]["source"],
            "comment"
        );
        assert_eq!(
            result["issues"][0]["mergeRequestLinks"][0]["commentUrl"],
            "https://team.atlassian.net/browse/DEMO-1?focusedCommentId=21"
        );
    }
    #[test]
    fn historical_exact_keys_and_explicit_links_resolve_without_other_origins() {
        let paths = Arc::new(Mutex::new(Vec::new()));
        let capture = paths.clone();
        let p = provider(move |_, path, _, _, base, _| {
            assert_eq!(base, None);
            capture.lock().unwrap().push(path.to_string());
            let row = json!({"id":1,"iid":7,"project_id":9,"title":"Unrelated title","web_url":"https://git.example.com/team/web/-/merge_requests/7","state":"merged","reviewers":[{"id":10}]});
            let historical = json!({"id":2,"iid":8,"project_id":9,"title":"DEMO-1 historical fix","web_url":"https://git.example.com/team/web/-/merge_requests/8","state":"closed"});
            if path.contains("search=") {
                Ok(json!([historical,{"id":3,"iid":9,"project_id":9,"title":"DEMO-12 mismatch"}]))
            } else if path.contains("/projects/") {
                if path.ends_with("/7") {
                    Ok(row)
                } else {
                    Ok(historical)
                }
            } else {
                Ok(json!([]))
            }
        });
        let result=p.work(&gitlab(),&["DEMO-1".into()],&json!({"references":[{"url":"https://git.example.com/team/web/-/merge_requests/7","issueUrl":"https://team.atlassian.net/browse/DEMO-1"},{"url":"https://evil.invalid/team/web/-/merge_requests/7","issueUrl":"https://team.atlassian.net/browse/DEMO-1"}]})).unwrap();
        let rows = array(&result["mergeRequests"]);
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().any(|r| r["iid"] == 7
            && r["linkedIssues"] == json!(["https://team.atlassian.net/browse/DEMO-1"])));
        let paths = paths.lock().unwrap();
        assert!(paths.iter().any(|p| p.contains("team%2Fweb")));
        assert!(!paths
            .iter()
            .any(|p| p.ends_with("/reviewers") || p.contains("evil.invalid")));
    }
    #[test]
    fn full_context_is_bounded_and_omits_nested_private_author_data() {
        let p = provider(|_, path, _, _, base, _| {
            assert_eq!(base, Some(API));
            if path.ends_with("/field") {
                return Ok(json!([]));
            }
            if path.contains("/comment?") {
                let q = params(path);
                assert_eq!(q["maxResults"], "50");
                assert_eq!(q["orderBy"], "-created");
                return Ok(
                    json!({"total":70,"comments":[{"id":"9","author":{"displayName":"Test","token":"nested-private"},"body":{"content":[{"text":"Comment https://git.example.com/team/web/-/merge_requests/7"}]}}]}),
                );
            }
            if path.contains("/changelog?") {
                return Ok(json!({"total":0,"values":[]}));
            }
            Ok(
                json!({"key":"DEMO-42","fields":{"summary":"Outside list","parent":{"key":"DEMO-10","fields":{"summary":"Parent"}},"description":{"content":[{"text":"x".repeat(25000)},{"attrs":{"url":"https://www.figma.com/design/synthetic"}}]}}}),
            )
        });
        let full = p
            .context(
                &jira(),
                "DEMO-42",
                &json!({"gitlabOrigins":["https://git.example.com"]}),
            )
            .unwrap();
        assert_eq!(text(&full["description"], "text").chars().count(), 20000);
        assert_eq!(full["description"]["truncated"], true);
        assert_eq!(full["comments"]["truncated"], true);
        assert_eq!(full["comments"]["items"][0]["authorName"], "Test");
        assert_eq!(full["issue"]["parent"]["key"], "DEMO-10");
        assert_eq!(full["issue"]["mergeRequestLinks"][0]["iid"], 7);
        assert_eq!(full["issue"]["links"][0]["kind"], "design");
        assert!(!full.to_string().contains("nested-private"));
        assert!(p.context(&jira(), "DEMO-1/../../", &json!({})).is_err());
    }
    #[test]
    fn latest_changelog_window_only_exposes_status_and_optional_throttle_keeps_comments() {
        for status in [200, 403, 429] {
            let calls = Arc::new(Mutex::new(Vec::new()));
            let capture = calls.clone();
            let p = provider(move |_, path, _, _, _, _| {
                if path.ends_with("/field") {
                    return Ok(json!([]));
                }
                if path.contains("/comment?") {
                    return Ok(
                        json!({"total":1,"comments":[{"id":"1","body":"Comment survives"}]}),
                    );
                }
                if path.contains("/changelog?") {
                    if status != 200 {
                        return Err(http_error(status, "application/json", Some(90000)));
                    }
                    let q = params(path);
                    capture.lock().unwrap().push(q["startAt"].clone());
                    let newest = q["startAt"] == "220";
                    return Ok(
                        json!({"total":250,"maxResults":30,"isLast":newest,"values":[{"id":if newest{"latest"}else{"old"},"created":"2026-10-20T10:00:00Z","author":{"displayName":"Person","token":"private"},"items":[{"fieldId":"status","fromString":"Open","toString":"Done"},{"fieldId":"summary","toString":"Not a status"}]}]}),
                    );
                }
                Ok(json!({"key":"DEMO-1","fields":{}}))
            });
            let full = p.context(&jira(), "DEMO-1", &json!({})).unwrap();
            assert_eq!(full["comments"]["items"][0]["text"], "Comment survives");
            if status == 200 {
                assert_eq!(*calls.lock().unwrap(), vec!["0", "220"]);
                assert_eq!(full["changes"]["items"].as_array().unwrap().len(), 1);
                assert_eq!(full["changes"]["items"][0]["id"], "latest:0");
                assert_eq!(full["changes"]["items"][0]["to"], "Done");
                assert_eq!(full["changes"]["truncated"], true);
                assert!(!full.to_string().contains("private"));
            } else {
                assert_eq!(full["changes"]["unavailable"], true);
                if status == 429 {
                    assert_eq!(full["changes"]["retryAfterMs"], 90000);
                }
            }
        }
    }
    #[test]
    fn children_are_separate_public_summaries_and_deployment_field_is_shared_with_context() {
        let p = provider(|_, path, _, _, _, _| {
            if path.ends_with("/field") {
                return Ok(
                    json!([{"id":"customfield_987","name":"배포상태","schema":{"type":"option"}}]),
                );
            }
            if path.contains("/comment?") {
                return Ok(json!({"comments":[],"total":0}));
            }
            if path.contains("/changelog?") {
                return Ok(json!({"values":[],"total":0}));
            }
            let q = params(path);
            assert!(q["fields"].contains("parent"));
            if q.get("jql").is_some_and(|v| v.starts_with("parent IN")) {
                return Ok(
                    json!({"isLast":true,"issues":[{"key":"DEMO-2","fields":{"parent":{"key":"DEMO-1"},"summary":"Child","assignee":{"displayName":"Other","token":"private"}}},{"key":"DEMO-3","fields":{"parent":{"key":"OTHER-1"}}}]}),
                );
            }
            assert!(q["fields"].contains("customfield_987"));
            let row = json!({"key":"DEMO-1","fields":{"summary":"Parent","subtasks":[{"key":"DEMO-2"}],"customfield_987":{"value":"Dev 배포"}}});
            if path.contains("/search/jql?") {
                Ok(json!({"isLast":true,"issues":[row]}))
            } else {
                Ok(row)
            }
        });
        let list = p.work(&jira(), &[], &json!({})).unwrap();
        assert_eq!(array(&list["issues"]).len(), 1);
        let full = p.context(&jira(), "DEMO-1", &json!({})).unwrap();
        for row in [&list["issues"][0], &full["issue"]] {
            assert_eq!(row["deploymentStatus"], "Dev 배포");
            assert_eq!(array(&row["children"]["items"]).len(), 1);
            assert_eq!(row["children"]["items"][0]["key"], "DEMO-2");
            assert!(!row.to_string().contains("private"));
        }
    }
    #[test]
    fn gitlab_details_are_capped_twenty_and_pipeline_fallback_uses_each_field() {
        let details = Arc::new(AtomicUsize::new(0));
        let capture = details.clone();
        let p = provider(move |_, path, _, _, _, _| {
            if path.starts_with("/api/v4/merge_requests?") {
                return Ok(json!((1..=21).map(|i|json!({"id":i,"iid":i,"project_id":9,"title":format!("DEMO-{i}"),"author":{"id":10},"head_pipeline":{},"pipeline":{"status":"success","web_url":"https://git.example.com/pipeline/1"}})).collect::<Vec<_>>()));
            }
            capture.fetch_add(1, Ordering::SeqCst);
            Ok(json!({}))
        });
        let out = p.work(&gitlab(), &[], &json!({})).unwrap();
        assert_eq!(capture_count(&details), 20);
        assert_eq!(array(&out["mergeRequests"]).len(), 21);
        assert_eq!(out["detailLimited"], true);
        assert_eq!(out["mergeRequests"][0]["pipelineStatus"], "success");
        assert_eq!(
            out["mergeRequests"][0]["pipelineUrl"],
            "https://git.example.com/pipeline/1"
        );
    }
    fn capture_count(count: &AtomicUsize) -> usize {
        count.load(Ordering::SeqCst)
    }
    #[test]
    fn jira_comment_reads_are_capped_and_throttling_propagates() {
        for throttle in [false, true] {
            let comments = Arc::new(AtomicUsize::new(0));
            let capture = comments.clone();
            let p = provider(move |_, path, _, _, _, _| {
                if path.ends_with("/field") {
                    return Ok(json!([]));
                }
                if path.contains("/search/jql?") {
                    return Ok(
                        json!({"isLast":true,"issues":(1..=21).map(|i|json!({"key":format!("DEMO-{i}"),"fields":{}})).collect::<Vec<_>>()}),
                    );
                }
                capture.fetch_add(1, Ordering::SeqCst);
                if throttle {
                    Err(http_error(429, "application/json", Some(45000)))
                } else {
                    Ok(json!({"total":1000,"comments":[{"id":"1","body":{}}]}))
                }
            });
            let out = p.work(
                &jira(),
                &[],
                &json!({"gitlabOrigins":["https://git.example.com"]}),
            );
            if throttle {
                assert_eq!(out.unwrap_err().retry_after_ms, Some(45000));
                assert_eq!(comments.load(Ordering::SeqCst), 1);
            } else {
                assert_eq!(out.unwrap()["commentsLimited"], true);
                assert_eq!(comments.load(Ordering::SeqCst), 40);
            }
        }
    }
    #[test]
    fn child_permissions_are_partial_but_throttling_propagates() {
        for status in [403, 429] {
            let p = provider(move |_, path, _, _, _, _| {
                if path.ends_with("/field") {
                    return Ok(json!([]));
                }
                if params(path)
                    .get("jql")
                    .is_some_and(|s| s.starts_with("parent IN"))
                {
                    return Err(http_error(status, "application/json", Some(45000)));
                }
                Ok(
                    json!({"isLast":true,"issues":[{"key":"DEMO-1","fields":{"issuetype":{"hierarchyLevel":1}}}]}),
                )
            });
            let out = p.work(&jira(), &[], &json!({}));
            if status == 403 {
                assert_eq!(out.unwrap()["issues"][0]["children"]["unavailable"], true);
            } else {
                assert_eq!(out.unwrap_err().status, Some(429));
            }
        }
    }
    #[test]
    fn canonical_project_encoding_and_ascii_key_boundaries_match_javascript_contract() {
        assert_eq!(encoded("~!'()* 한/"), "~!'()*%20%ED%95%9C%2F");
        let allowed = vec!["https://git.example.com".into()];
        assert_eq!(
            mr_reference(
                "https://git.example.com/team/~app/-/merge_requests/7",
                &allowed
            )
            .unwrap()["url"],
            "https://git.example.com/team/~app/-/merge_requests/7"
        );
        assert_eq!(
            issue_keys("업무DEMO-1 일본語DEMO-2 DEMO-１２"),
            vec!["DEMO-1", "DEMO-2"]
        );
        assert!(!key_regex().is_match("DEMO-１２"));
    }
}
