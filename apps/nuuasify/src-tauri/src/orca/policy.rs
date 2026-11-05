use super::model::{Action, Candidate, Config, Repository};
use crate::service_models::valid_ticket_key;
use serde_json::Value;
use std::collections::HashSet;

pub fn validate_config(mut config: Config) -> Result<Config, String> {
    if !["codex", "claude"].contains(&config.agent.as_str()) || config.jira_routes.len() > 50 {
        return Err("에이전트와 저장소 연결 설정을 확인해 주세요.".into());
    }
    let mut seen = HashSet::new();
    for route in &mut config.jira_routes {
        route.host = route.host.trim().to_lowercase();
        route.project = route.project.trim().to_uppercase();
        if !valid_host(&route.host)
            || !valid_ticket_key(&format!("{}-1", route.project))
            || uuid::Uuid::parse_str(&route.repo_id).is_err()
            || !seen.insert((route.host.clone(), route.project.clone()))
        {
            return Err("Jira 호스트와 프로젝트를 중복 없이 저장소에 연결해 주세요.".into());
        }
    }
    Ok(config)
}
fn valid_host(host: &str) -> bool {
    !host.is_empty()
        && host.len() <= 253
        && host
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'.' || c == b'-')
        && url::Url::parse(&format!("https://{host}"))
            .ok()
            .and_then(|u| u.host_str().map(str::to_owned))
            .as_deref()
            == Some(host)
}
pub fn action<'a>(config: &'a Config, candidate: &Candidate) -> &'a Action {
    if candidate.kind == "review" {
        &config.review_action
    } else {
        &config.assignment_action
    }
}
pub fn candidates(work: &Value, accounts: &Value, config: &Config) -> Vec<Candidate> {
    if !config.enabled || work["online"] != true {
        return vec![];
    }
    let mut result = vec![];
    for group in work["accounts"].as_array().into_iter().flatten() {
        if group["error"].as_str().is_some()
            || group["loading"] == true
            || group["truncated"] == true
            || group["lastSyncAt"].as_u64().is_none()
        {
            continue;
        }
        let id = text(group, "accountId");
        let Some(account) = accounts
            .as_array()
            .into_iter()
            .flatten()
            .find(|a| a["id"] == id)
        else {
            continue;
        };
        for (field, kind, enabled) in [
            (
                "issues",
                "assignment",
                config.assignment_action != Action::Off,
            ),
            (
                "mergeRequests",
                "review",
                config.review_action != Action::Off,
            ),
        ] {
            if !enabled {
                continue;
            }
            for row in group[field].as_array().into_iter().flatten() {
                if kind == "assignment" {
                    if account["provider"] != "atlassian"
                        || row["assignedToMe"] != true
                        || row["statusCategory"] == "done"
                    {
                        continue;
                    }
                } else if account["provider"] != "gitlab"
                    || row["reviewerAssigned"] != true
                    || row["authoredByMe"] == true
                    || row["draft"] == true
                    || row["state"] != "opened"
                    || matches!(text(row, "reviewState"), "approved" | "reviewed")
                {
                    continue;
                }
                if text(row, "accountId") != id {
                    continue;
                }
                if text(row, "url").len() > 2048 {
                    continue;
                }
                let Ok(mut url) = url::Url::parse(text(row, "url")) else {
                    continue;
                };
                if url.scheme() != "https"
                    || !url.username().is_empty()
                    || url.password().is_some()
                    || url.port().is_some()
                {
                    continue;
                }
                let Some(host) = url.host_str().map(str::to_owned) else {
                    continue;
                };
                let account_host = if kind == "assignment" {
                    text(account, "siteHostname").to_owned()
                } else {
                    url::Url::parse(text(account, "baseUrl"))
                        .ok()
                        .and_then(|u| u.host_str().map(str::to_owned))
                        .unwrap_or_default()
                };
                if !host.eq_ignore_ascii_case(&account_host) {
                    continue;
                }
                let (project, iid) = if kind == "assignment" {
                    let key = text(row, "key");
                    if !valid_ticket_key(key)
                        || url.path().trim_end_matches('/') != format!("/browse/{key}")
                    {
                        continue;
                    }
                    (key.split('-').next().unwrap_or("").to_owned(), 0)
                } else {
                    let Some((project, number)) = url
                        .path()
                        .trim_start_matches('/')
                        .split_once("/-/merge_requests/")
                    else {
                        continue;
                    };
                    let Some(iid) = number
                        .parse::<u64>()
                        .ok()
                        .filter(|n| *n > 0 && *n <= 9_000_000_000_000_000)
                    else {
                        continue;
                    };
                    if project.is_empty()
                        || project
                            .split('/')
                            .any(|p| p.is_empty() || p == "." || p == "..")
                        || row["iid"].as_u64() != Some(iid)
                    {
                        continue;
                    }
                    (project.to_owned(), iid)
                };
                url.set_query(None);
                url.set_fragment(None);
                let reference = url.to_string();
                result.push(Candidate {
                    key: format!("{id}:{kind}:{reference}"),
                    kind: kind.into(),
                    account_id: id.into(),
                    reference,
                    title: text(row, "title").chars().take(512).collect(),
                    host,
                    project,
                    iid,
                    head_sha: text(row, "headSha").to_owned(),
                });
            }
        }
    }
    result
}
pub fn repository<'a>(
    candidate: &Candidate,
    config: &Config,
    repositories: &'a [Repository],
) -> Result<&'a Repository, String> {
    let matches: Vec<_> = if candidate.kind == "assignment" {
        let route = config
            .jira_routes
            .iter()
            .find(|r| r.host == candidate.host && r.project == candidate.project)
            .ok_or("이 Jira 프로젝트에 연결할 저장소를 설정해 주세요.")?;
        repositories
            .iter()
            .filter(|r| r.id == route.repo_id)
            .collect()
    } else {
        let remote = format!("{}/{}", candidate.host, candidate.project);
        repositories.iter().filter(|r| r.remote == remote).collect()
    };
    if matches.len() != 1 {
        return Err(
            "Orca에서 대상 저장소를 하나로 확인할 수 없어요. 저장소 등록과 연결을 확인해 주세요."
                .into(),
        );
    }
    Ok(matches[0])
}
fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or("")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn fixture() -> (Value, Value, Config) {
        (
            json!({"online":true,"accounts":[{"accountId":"a","lastSyncAt":1,"issues":[{"accountId":"a","key":"QA-1","title":"synthetic","url":"https://jira.example.test/browse/QA-1","assignedToMe":true}]}]}),
            json!([{"id":"a","provider":"atlassian","siteHostname":"jira.example.test"}]),
            Config {
                enabled: true,
                ..Config::default()
            },
        )
    }
    #[test]
    fn config_defaults_and_validation() {
        assert!(!Config::default().enabled);
        assert!(validate_config(Config::default()).is_ok());
        let c = Config {
            agent: "sh -c".into(),
            ..Config::default()
        };
        assert!(validate_config(c).is_err());
        let c = Config {
            jira_routes: vec![super::super::model::JiraRoute {
                host: "https://evil.test".into(),
                project: "QA".into(),
                repo_id: uuid::Uuid::new_v4().to_string(),
            }],
            ..Config::default()
        };
        assert!(validate_config(c).is_err());
    }
    #[test]
    fn authoritative_assignment_and_exact_route_only() {
        let (mut w, a, c) = fixture();
        let rows = candidates(&w, &a, &c);
        assert_eq!(rows.len(), 1);
        assert!(repository(&rows[0], &c, &[]).is_err());
        w["accounts"][0]["issues"][0]["assignedToMe"] = json!(false);
        assert!(candidates(&w, &a, &c).is_empty());
        w["accounts"][0]["issues"][0]["assignedToMe"] = json!(true);
        w["accounts"][0]["issues"][0]["url"] = json!("https://other.test/browse/QA-1");
        assert!(candidates(&w, &a, &c).is_empty());
    }
    #[test]
    fn review_requires_reviewer_open_non_draft_and_exact_host() {
        let a = json!([{"id":"g","provider":"gitlab","baseUrl":"https://git.example.test"}]);
        let mut w = json!({"online":true,"accounts":[{"accountId":"g","lastSyncAt":2,"mergeRequests":[{"accountId":"g","iid":7,"url":"https://git.example.test/team/app/-/merge_requests/7","reviewerAssigned":true,"state":"opened","headSha":"abc"}]}]});
        let c = Config {
            enabled: true,
            ..Config::default()
        };
        assert_eq!(candidates(&w, &a, &c).len(), 1);
        w["accounts"][0]["mergeRequests"][0]["draft"] = json!(true);
        assert!(candidates(&w, &a, &c).is_empty());
        w["accounts"][0]["mergeRequests"][0]["draft"] = json!(false);
        w["accounts"][0]["mergeRequests"][0]["reviewerAssigned"] = json!(false);
        assert!(candidates(&w, &a, &c).is_empty());
        w["accounts"][0]["mergeRequests"][0]["reviewerAssigned"] = json!(true);
        w["accounts"][0]["mergeRequests"][0]["reviewState"] = json!("approved");
        assert!(candidates(&w, &a, &c).is_empty());
    }
}
