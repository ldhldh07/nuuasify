//! Normalized service contracts. Provider-specific issue/comment bodies stay opaque JSON.
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;

#[derive(Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationFeed {
    pub items: Vec<Value>,
    #[serde(default)]
    pub continuation: Value,
    #[serde(default)]
    pub truncated: bool,
    #[serde(default)]
    pub figma_file_issues: BTreeMap<String, FigmaFileIssue>,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum FigmaFileIssue {
    Forbidden,
    NotFound,
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountWork {
    pub issues: Vec<Value>,
    pub merge_requests: Vec<Value>,
    #[serde(default)]
    pub last_sync_at: Option<u64>,
    #[serde(default)]
    pub error: Option<String>,
    // Provider completeness flags and future normalized fields survive cache round trips.
    #[serde(flatten)]
    pub metadata: Map<String, Value>,
}

#[derive(Serialize)]
pub struct WorkSnapshot {
    pub loaded: bool,
    pub online: bool,
    pub accounts: Vec<AccountWork>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct TicketKey(String);
impl TicketKey {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

#[derive(Debug, PartialEq)]
pub enum ContextFreshness {
    Cached,
    Refresh,
}

#[derive(Debug)]
pub struct TicketContextRequest {
    pub key: TicketKey,
    pub site: Option<String>,
    pub account_id: Option<String>,
    pub freshness: ContextFreshness,
}
impl TryFrom<&Value> for TicketContextRequest {
    type Error = String;

    fn try_from(input: &Value) -> Result<Self, Self::Error> {
        if !input.is_object() {
            return Err("잘못된 티켓 요청이에요.".into());
        }
        let key = input["key"].as_str().unwrap_or("").to_uppercase();
        if !valid_ticket_key(&key) {
            return Err("올바른 티켓 키를 지정해 주세요.".into());
        }
        let site = match input.get("site").filter(|value| !value.is_null()) {
            None => None,
            Some(value) => Some(
                value
                    .as_str()
                    .filter(|site| {
                        !site.is_empty()
                            && site.len() <= 253
                            && site.bytes().all(|byte| {
                                byte.is_ascii_alphanumeric() || byte == b'.' || byte == b'-'
                            })
                    })
                    .ok_or("site에는 Jira 호스트 이름을 지정해 주세요.")?
                    .to_lowercase(),
            ),
        };
        let account_id = match input.get("accountId").filter(|value| !value.is_null()) {
            None => None,
            Some(value) => Some(
                value
                    .as_str()
                    .filter(|id| !id.is_empty() && id.len() <= 200)
                    .ok_or("account는 context --full에서 지정해 주세요.")?
                    .to_owned(),
            ),
        };
        let freshness = match input.get("refresh").filter(|value| !value.is_null()) {
            None | Some(Value::Bool(false)) => ContextFreshness::Cached,
            Some(Value::Bool(true)) => ContextFreshness::Refresh,
            Some(_) => return Err("refresh는 boolean이어야 해요.".into()),
        };
        Ok(Self {
            key: TicketKey(key),
            site,
            account_id,
            freshness,
        })
    }
}

pub fn valid_ticket_key(key: &str) -> bool {
    let Some((project, number)) = key.rsplit_once('-') else {
        return false;
    };
    !project.is_empty()
        && project.len() <= 50
        && project.as_bytes()[0].is_ascii_uppercase()
        && project
            .bytes()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == b'_')
        && !number.is_empty()
        && number.len() <= 15
        && number.bytes().all(|c| c.is_ascii_digit())
}
