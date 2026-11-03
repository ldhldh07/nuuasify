//! GraphQL rejection metadata is useful only after every server-controlled value is bounded.
use serde_json::{json, Map, Value};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::PathBuf,
    sync::Mutex,
};

const MAX_LOG_BYTES: u64 = 64 * 1024;
const SCHEMA_FIELDS: &[&str] = &[
    "notifications",
    "markNotificationsByIdsAsRead",
    "markNotificationsByIdsAsUnread",
    "notificationFeed",
    "pageInfo",
    "hasNextPage",
    "endCursor",
    "nodes",
    "headNotification",
    "notificationId",
    "timestamp",
    "readState",
    "category",
    "content",
    "type",
    "message",
    "url",
    "entity",
    "title",
    "path",
    "actor",
    "displayName",
    "ari",
    "me",
    "user",
    "accountId",
    "name",
    "picture",
    "tenantContexts",
    "cloudId",
    "hostName",
];
const ERROR_IDENTIFIERS: &[&str] = &[
    "UNAUTHENTICATED",
    "UNAUTHORIZED",
    "FORBIDDEN",
    "BAD_USER_INPUT",
    "BAD_REQUEST",
    "GRAPHQL_PARSE_FAILED",
    "GRAPHQL_VALIDATION_FAILED",
    "INTERNAL_SERVER_ERROR",
    "NOT_FOUND",
    "RATE_LIMITED",
    "TOO_MANY_REQUESTS",
    "SERVICE_UNAVAILABLE",
    "TIMEOUT",
    "ValidationError",
    "DataFetchingException",
    "InvalidSyntax",
    "UnauthorizedException",
    "ForbiddenException",
    "AuthenticationError",
    "AuthorizationError",
    "PermissionDenied",
    "PERMISSION_DENIED",
];

pub(super) fn graphql_diagnostic(query: &str, errors: &[Value]) -> Value {
    let operation = query
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .filter(|part| !part.is_empty())
        .nth(1)
        .filter(|name| {
            matches!(
                *name,
                "NuuasifySite" | "NuuasifyMe" | "NuuasifyNotifications" | "NuuasifyRead"
            )
        })
        .unwrap_or("unknown");
    let errors: Vec<Value> = errors
        .iter()
        .take(3)
        .map(|error| {
            let mut fields = Map::new();
            if let Some(path) = error["path"].as_array() {
                fields.insert(
                    "path".into(),
                    Value::Array(
                        path.iter()
                            .take(16)
                            .map(|part| match part {
                                Value::String(field) if SCHEMA_FIELDS.contains(&field.as_str()) => {
                                    part.clone()
                                }
                                Value::Number(index) if index.is_u64() => part.clone(),
                                _ => json!("[redacted]"),
                            })
                            .collect(),
                    ),
                );
            }
            let extensions = &error["extensions"];
            if let Some(status) = extensions["statusCode"]
                .as_u64()
                .or_else(|| {
                    extensions["statusCode"]
                        .as_str()
                        .and_then(|status| status.parse::<u64>().ok())
                })
                .filter(|status| (100..=599).contains(status))
            {
                fields.insert("statusCode".into(), json!(status));
            }
            for key in ["errorType", "classification", "code"] {
                if !extensions[key].is_null() {
                    let identifier = extensions[key]
                        .as_str()
                        .filter(|value| ERROR_IDENTIFIERS.contains(value))
                        .unwrap_or("[redacted]");
                    fields.insert(key.into(), json!(identifier));
                }
            }
            Value::Object(fields)
        })
        .collect();
    json!({"event":"atlassian-graphql-error", "operation":operation, "errors":errors})
}

pub(super) struct ProviderDiagnostics {
    pub(super) directory: PathBuf,
    pub(super) writer: Mutex<()>,
}
impl ProviderDiagnostics {
    pub(super) fn record(&self, value: &Value) {
        if self.write(value).is_err() {
            eprintln!("nuuasify: provider diagnostic unavailable");
        }
    }

    pub(super) fn write(&self, value: &Value) -> std::io::Result<()> {
        let _writer = self.writer.lock().unwrap();
        fs::create_dir_all(&self.directory)?;
        let mut value = value.clone();
        value["timeMs"] = json!(super::now());
        let line = format!("{value}\n");
        let path = self.directory.join("provider-diagnostics.log");
        if fs::metadata(&path)
            .is_ok_and(|metadata| metadata.len() + line.len() as u64 > MAX_LOG_BYTES)
        {
            let previous = self.directory.join("provider-diagnostics.previous.log");
            match fs::remove_file(&previous) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
            fs::rename(&path, previous)?;
        }
        let mut options = OpenOptions::new();
        options.create(true).append(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
        }
        let mut file = options.open(path)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        file.write_all(line.as_bytes())
    }
}
