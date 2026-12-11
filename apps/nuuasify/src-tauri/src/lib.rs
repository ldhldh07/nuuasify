//! Host-independent service library linked into the shipping SwiftUI/AppKit host.
//! The optional Tauri host remains available as a migration reference.
#![allow(dead_code)]
mod account_store;
mod cli;
mod context_presenter;
mod control;
mod ffi;
mod jira_status;
mod mcp;
mod native_service;
mod notification_activity;
mod notification_banners;
mod notification_groups;
mod notification_model;
mod orca;
mod providers;
mod rules;
mod runtime;
mod service_models;
mod storage;
mod workboard;

// Environment-selected profiles belong to the legacy Tauri test runner, whose
// binary retains its directory + script double gate. Native callers must pass
// an explicit isolated profile through core_open instead of changing global env.
pub(crate) fn test_directory() -> Result<std::path::PathBuf, String> {
    Err("명시적인 테스트 프로필을 지정해 주세요.".into())
}
