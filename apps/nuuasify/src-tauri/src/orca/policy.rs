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
        route.title_prefix = route.title_prefix.trim().to_owned();
        if !valid_host(&route.host)
            || !valid_ticket_key(&format!("{}-1", route.project))
            || uuid::Uuid::parse_str(&route.repo_id).is_err()
            || route.title_prefix.chars().count() > 128
            || route.title_prefix.chars().any(char::is_control)
            || !seen.insert((
                route.host.clone(),
                route.project.clone(),
                route.title_prefix.to_lowercase(),
            ))
        {
            return Err("Jira 호스트, 프로젝트와 제목 접두어를 중복 없이 저장소에 연결해 주세요. 접두어는 제어 문자 없이 128자 이내로 입력하세요.".into());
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
                let linked_work = if kind == "assignment" {
                    linked_work_merge_requests(row, work, accounts)
                } else {
                    vec![]
                };
                if kind == "assignment" {
                    if account["provider"] != "atlassian"
                        || !crate::workboard::assigned_implementation_pending(row)
                        || (!linked_work.is_empty()
                            && linked_work.iter().all(|mr| mr["state"] == "merged"))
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
                    repository_remotes: linked_work
                        .iter()
                        .filter_map(|mr| merge_request_remote(mr))
                        .collect::<std::collections::BTreeSet<_>>()
                        .into_iter()
                        .collect(),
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
        let routes: Vec<_> = config
            .jira_routes
            .iter()
            .filter(|r| r.host == candidate.host && r.project == candidate.project)
            .collect();
        let title = candidate.title.trim().to_lowercase();
        let explicit = routes
            .iter()
            .filter(|r| {
                !r.title_prefix.is_empty() && title.starts_with(&r.title_prefix.to_lowercase())
            })
            .max_by_key(|r| r.title_prefix.chars().count());
        if let Some(route) = explicit {
            repositories
                .iter()
                .filter(|r| r.id == route.repo_id)
                .collect()
        } else if candidate.repository_remotes.len() == 1 {
            repositories
                .iter()
                .filter(|r| r.remote == candidate.repository_remotes[0])
                .collect()
        } else if candidate.repository_remotes.len() > 1 {
            return Err(
                "연결된 작업 MR이 여러 저장소에 있어요. 티켓 제목 규칙으로 저장소를 지정해 주세요."
                    .into(),
            );
        } else {
            let route = routes.iter().find(|r| r.title_prefix.is_empty())
                .ok_or("이 티켓에 연결할 저장소를 확인하지 못했어요. Jira 프로젝트와 제목 규칙을 설정해 주세요.")?;
            repositories
                .iter()
                .filter(|r| r.id == route.repo_id)
                .collect()
        }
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

fn merge_request_remote(mr: &Value) -> Option<String> {
    let url = url::Url::parse(text(mr, "url")).ok()?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
    {
        return None;
    }
    let (project, number) = url
        .path()
        .trim_start_matches('/')
        .split_once("/-/merge_requests/")?;
    let iid = number.parse::<u64>().ok()?;
    if project.is_empty()
        || project
            .split('/')
            .any(|p| p.is_empty() || p == "." || p == "..")
        || iid == 0
        || mr["iid"].as_u64() != Some(iid)
    {
        return None;
    }
    Some(format!("{}/{project}", url.host_str()?))
}

fn linked_work_merge_requests<'a>(
    issue: &Value,
    work: &'a Value,
    accounts: &Value,
) -> Vec<&'a Value> {
    let known: Vec<_> = work["accounts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|group| {
            group["loading"] != true
                && group["truncated"] != true
                && group["linksUnavailable"] != true
                && group["error"].as_str().is_none()
                && group["lastSyncAt"].as_u64().is_some()
        })
        .flat_map(|group| {
            let account = accounts
                .as_array()
                .into_iter()
                .flatten()
                .find(|a| a["id"] == group["accountId"] && a["provider"] == "gitlab");
            group["mergeRequests"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(move |mr| {
                    let Some(account) = account else {
                        return false;
                    };
                    mr["accountId"] == account["id"]
                        && merge_request_remote(mr).is_some_and(|remote| {
                            url::Url::parse(text(account, "baseUrl"))
                                .ok()
                                .and_then(|u| u.host_str().map(str::to_owned))
                                .is_some_and(|host| remote.starts_with(&format!("{host}/")))
                        })
                })
        })
        .collect();
    // Jira may expose a new MR link before the next GitLab snapshot includes it.
    // A known subset cannot prove a unique repository or fully merged work.
    if issue["mergeRequestLinks"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|link| !known.iter().any(|mr| mr["url"] == link["url"]))
    {
        return vec![];
    }
    known
        .into_iter()
        .filter(|mr| {
            let same_issue = issue["mergeRequestLinks"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|link| link["url"] == mr["url"])
                || mr["linkedIssues"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|url| url == &issue["url"]);
            same_issue
                && mr["primaryKeys"]
                    .as_array()
                    .is_some_and(|keys| keys.iter().any(|key| key == &issue["key"]))
                && mr["state"] != "closed"
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn fixture() -> (Value, Value, Config) {
        (
            json!({"online":true,"accounts":[{"accountId":"a","lastSyncAt":1,"issues":[{"accountId":"a","key":"QA-1","title":"synthetic","url":"https://jira.example.test/browse/QA-1","assignedToMe":true,"statusCategory":"new"}]}]}),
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
                title_prefix: String::new(),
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

    fn route(prefix: &str, id: &str) -> Value {
        json!({"host":"jira.example.test","project":"QA","repoId":id,"titlePrefix":prefix})
    }
    fn repository_fixture(id: &str, remote: &str) -> Repository {
        Repository {
            id: id.into(),
            name: "Synthetic".into(),
            path: "/tmp/synthetic".into(),
            remote: remote.into(),
            remote_name: "origin".into(),
        }
    }
    #[test]
    fn legacy_routes_decode_and_validate_prefixes() {
        let old = json!({"enabled":true,"reviewAction":"prepare","assignmentAction":"prepare","agent":"codex","jiraRoutes":[{"host":"jira.example.test","project":"QA","repoId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"}]});
        let config: Config = serde_json::from_value(old).unwrap();
        assert_eq!(
            serde_json::to_value(&config).unwrap()["jiraRoutes"][0]["titlePrefix"],
            ""
        );
        let mut input = serde_json::to_value(config).unwrap();
        input["jiraRoutes"] = json!([
            route("", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"),
            route(" [VIP] ", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")
        ]);
        let normalized = validate_config(serde_json::from_value(input.clone()).unwrap()).unwrap();
        assert_eq!(
            serde_json::to_value(normalized).unwrap()["jiraRoutes"][1]["titlePrefix"],
            "[VIP]"
        );
        input["jiraRoutes"]
            .as_array_mut()
            .unwrap()
            .push(route("[vip]", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"));
        assert!(validate_config(serde_json::from_value(input.clone()).unwrap()).is_err());
        input["jiraRoutes"] = json!([route(
            &"x".repeat(129),
            "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
        )]);
        assert!(validate_config(serde_json::from_value(input).unwrap()).is_err());
    }
    #[test]
    fn routing_prefixes_and_inference_are_unambiguous() {
        let (w, a, mut config) = fixture();
        let mut candidate = candidates(&w, &a, &config).remove(0);
        let default = repository_fixture(
            "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            "git.example.test/team/default",
        );
        let frontend = repository_fixture(
            "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            "git.example.test/team/frontend",
        );
        let repos = vec![default.clone(), frontend.clone()];
        config.jira_routes = serde_json::from_value(json!([
            route("", &default.id),
            route("[VIP", &default.id),
            route("[VIP Admin]", &frontend.id)
        ]))
        .unwrap();
        candidate.title = "  [vip admin] synthetic".into();
        assert_eq!(
            repository(&candidate, &config, &repos).unwrap().id,
            frontend.id
        );
        candidate.title = "ordinary".into();
        candidate.repository_remotes = vec![frontend.remote.clone()];
        assert_eq!(
            repository(&candidate, &config, &repos).unwrap().id,
            frontend.id
        );
        candidate.repository_remotes.push(default.remote.clone());
        assert!(repository(&candidate, &config, &repos).is_err());
        candidate.title = "[VIP Admin] synthetic".into();
        assert_eq!(
            repository(&candidate, &config, &repos).unwrap().id,
            frontend.id
        );
        candidate.title = "ordinary".into();
        candidate.repository_remotes.clear();
        assert_eq!(
            repository(&candidate, &config, &repos).unwrap().id,
            default.id
        );
        candidate
            .repository_remotes
            .push("git.example.test/team/unregistered".into());
        assert!(repository(&candidate, &config, &repos).is_err());
        config.jira_routes.clear();
        candidate.repository_remotes = vec![frontend.remote.clone()];
        assert_eq!(
            repository(&candidate, &config, &repos).unwrap().id,
            frontend.id
        );
    }
    #[test]
    fn assignment_implementation_scope_and_primary_links() {
        let (mut w, mut a, c) = fixture();
        for category in ["done", "unknown", ""] {
            w["accounts"][0]["issues"][0]["statusCategory"] = json!(category);
            assert!(candidates(&w, &a, &c).is_empty());
        }
        w["accounts"][0]["issues"][0]["statusCategory"] = json!("indeterminate");
        for status in ["Ready for Release", "ready_for_merge"] {
            w["accounts"][0]["issues"][0]["status"] = json!(status);
            assert!(candidates(&w, &a, &c).is_empty());
        }
        w["accounts"][0]["issues"][0]["status"] = json!("In Progress");
        w["accounts"][0]["issues"][0]["deploymentStatus"] = json!("Dev 배포");
        assert!(candidates(&w, &a, &c).is_empty());
        w["accounts"][0]["issues"][0]["deploymentStatus"] = json!("");
        let url = "https://git.example.test/team/app/-/merge_requests/7";
        w["accounts"][0]["issues"][0]["mergeRequestLinks"] = json!([{"url":url}]);
        w["accounts"].as_array_mut().unwrap().push(json!({"accountId":"g","lastSyncAt":2,"mergeRequests":[{"accountId":"g","url":url,"iid":7,"state":"opened","primaryKeys":["QA-1"]}]}));
        a.as_array_mut()
            .unwrap()
            .push(json!({"id":"g","provider":"gitlab","baseUrl":"https://git.example.test"}));
        assert_eq!(
            candidates(&w, &a, &c)[0].repository_remotes,
            vec!["git.example.test/team/app"]
        );
        w["accounts"][1]["mergeRequests"][0]["state"] = json!("merged");
        assert!(candidates(&w, &a, &c).is_empty());
        let second_url = "https://git.example.test/team/other/-/merge_requests/8";
        w["accounts"][0]["issues"][0]["mergeRequestLinks"]
            .as_array_mut()
            .unwrap()
            .push(json!({"url":second_url}));
        assert!(candidates(&w, &a, &c)[0].repository_remotes.is_empty());
        w["accounts"][1]["mergeRequests"].as_array_mut().unwrap().push(json!({"accountId":"g","url":second_url,"iid":8,"state":"unknown","primaryKeys":["QA-1"]}));
        assert_eq!(candidates(&w, &a, &c)[0].repository_remotes.len(), 2);
        w["accounts"][1]["mergeRequests"]
            .as_array_mut()
            .unwrap()
            .pop();
        w["accounts"][0]["issues"][0]["mergeRequestLinks"]
            .as_array_mut()
            .unwrap()
            .pop();
        // Partial GitLab data cannot suppress an independent Jira assignment.
        w["accounts"][1]["truncated"] = json!(true);
        assert!(candidates(&w, &a, &c)[0].repository_remotes.is_empty());
        w["accounts"][1]["truncated"] = json!(false);
        w["accounts"][1]["linksUnavailable"] = json!(true);
        assert!(candidates(&w, &a, &c)[0].repository_remotes.is_empty());
        w["accounts"][1]["linksUnavailable"] = json!(false);
        w["accounts"][1]["mergeRequests"][0]["state"] = json!("opened");
        w["accounts"][1]["mergeRequests"][0]
            .as_object_mut()
            .unwrap()
            .remove("primaryKeys");
        w["accounts"][1]["mergeRequests"][0]["linkedKeys"] = json!(["QA-1"]);
        assert!(candidates(&w, &a, &c)[0].repository_remotes.is_empty());
        w["accounts"][1]["mergeRequests"][0]["primaryKeys"] = json!(["QA-99"]);
        assert!(candidates(&w, &a, &c)[0].repository_remotes.is_empty());
        w["accounts"][1]["mergeRequests"][0]["primaryKeys"] = json!(["QA-1"]);
        w["accounts"][1]["mergeRequests"][0]["url"] =
            json!("https://other.test/team/app/-/merge_requests/7");
        assert!(candidates(&w, &a, &c)[0].repository_remotes.is_empty());
    }
}
