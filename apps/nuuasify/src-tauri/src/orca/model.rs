use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    Off,
    #[default]
    Prepare,
    Agent,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct JiraRoute {
    pub host: String,
    pub project: String,
    pub repo_id: String,
    #[serde(default)]
    pub title_prefix: String,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Config {
    pub enabled: bool,
    pub review_action: Action,
    pub assignment_action: Action,
    pub agent: String,
    pub jira_routes: Vec<JiraRoute>,
}
impl Default for Config {
    fn default() -> Self {
        Self {
            enabled: false,
            review_action: Action::Prepare,
            assignment_action: Action::Prepare,
            agent: "codex".into(),
            jira_routes: vec![],
        }
    }
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Repository {
    pub id: String,
    pub name: String,
    pub path: String,
    pub remote: String,
    #[serde(default)]
    pub remote_name: String,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub key: String,
    pub kind: String,
    pub account_id: String,
    pub reference: String,
    pub title: String,
    pub host: String,
    pub project: String,
    #[serde(default)]
    pub iid: u64,
    #[serde(default)]
    pub head_sha: String,
    #[serde(default)]
    pub repository_remotes: Vec<String>,
}
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    pub worktree_id: String,
    pub worktree_path: String,
    pub agent_handle: String,
    pub prompt_outcome: String,
    pub reused: bool,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub id: String,
    #[serde(flatten)]
    pub candidate: Candidate,
    pub status: String,
    pub message: String,
    pub action: Action,
    pub repo_id: String,
    #[serde(default)]
    pub report_received: bool,
    #[serde(flatten)]
    pub receipt: Receipt,
}
#[derive(Debug)]
pub struct ClientError {
    pub message: String,
    pub uncertain: bool,
}
pub trait OrcaClient: Send + Sync {
    fn cancel(&self) {}
    fn repositories(&self) -> Result<Vec<Repository>, String>;
    fn execute(
        &self,
        job: &Job,
        repository: &Repository,
        agent: &str,
        permit: &(dyn Fn() -> bool + Sync),
    ) -> Result<Receipt, ClientError>;
}
