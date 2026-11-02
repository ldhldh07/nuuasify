use tauri_plugin_autostart::ManagerExt;

const CHANGE_ERROR: &str = "자동 실행 설정을 바꾸지 못했어요.";
const QUERY_ERROR: &str = "자동 실행 설정을 확인하지 못했어요.";
const APPROVAL_REQUIRED: &str = "macOS 로그인 항목 설정에서 nuuasify 실행을 허용해 주세요.";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum MainStatus {
    Unsupported,
    NotRegistered,
    Enabled,
    RequiresApproval,
    NotFound,
}

impl MainStatus {
    fn from_native(value: i32) -> Result<Self, String> {
        match value {
            -2 => Ok(Self::Unsupported),
            0 => Ok(Self::NotRegistered),
            1 => Ok(Self::Enabled),
            2 => Ok(Self::RequiresApproval),
            3 => Ok(Self::NotFound),
            _ => Err(QUERY_ERROR.into()),
        }
    }
}

trait LoginItems {
    fn main_status(&self) -> Result<MainStatus, String>;
    fn agent_enabled(&self) -> Result<bool, String>;
    fn set_main(&self, enabled: bool) -> Result<(), String>;
    fn set_agent(&self, enabled: bool) -> Result<(), String>;
}

fn read_enabled(items: &impl LoginItems) -> Result<bool, String> {
    let main = items.main_status()?;
    let agent = items.agent_enabled()?;
    Ok(main == MainStatus::Enabled || agent)
}

fn change_enabled(items: &impl LoginItems, enabled: bool) -> Result<bool, String> {
    let main = items.main_status()?;
    let agent = items.agent_enabled()?;
    if enabled {
        // Preserve either existing registration instead of silently replacing it.
        if main == MainStatus::Enabled || agent {
            return Ok(true);
        }
        match main {
            MainStatus::Unsupported => items.set_agent(true)?,
            MainStatus::RequiresApproval => return Err(APPROVAL_REQUIRED.into()),
            _ => items.set_main(true)?,
        }
    } else {
        if matches!(main, MainStatus::Enabled | MainStatus::RequiresApproval) {
            items.set_main(false)?;
        }
        if agent {
            items.set_agent(false)?;
        }
    }
    let actual = read_enabled(items)?;
    if enabled && !actual && items.main_status()? == MainStatus::RequiresApproval {
        return Err(APPROVAL_REQUIRED.into());
    }
    if actual != enabled {
        return Err(CHANGE_ERROR.into());
    }
    Ok(actual)
}

struct SystemItems<'a>(&'a tauri::AppHandle);

impl LoginItems for SystemItems<'_> {
    fn main_status(&self) -> Result<MainStatus, String> {
        #[cfg(target_os = "macos")]
        {
            unsafe extern "C" {
                fn nuuasify_login_status() -> i32;
            }
            MainStatus::from_native(unsafe { nuuasify_login_status() })
        }
        #[cfg(not(target_os = "macos"))]
        {
            Ok(MainStatus::Unsupported)
        }
    }

    fn agent_enabled(&self) -> Result<bool, String> {
        self.0
            .autolaunch()
            .is_enabled()
            .map_err(|_| QUERY_ERROR.into())
    }

    fn set_main(&self, enabled: bool) -> Result<(), String> {
        #[cfg(target_os = "macos")]
        {
            unsafe extern "C" {
                fn nuuasify_set_login_enabled(enabled: bool) -> i32;
            }
            MainStatus::from_native(unsafe { nuuasify_set_login_enabled(enabled) })
                .map(|_| ())
                .map_err(|_| CHANGE_ERROR.into())
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = enabled;
            Err(CHANGE_ERROR.into())
        }
    }

    fn set_agent(&self, enabled: bool) -> Result<(), String> {
        let manager = self.0.autolaunch();
        let result = if enabled {
            manager.enable()
        } else {
            manager.disable()
        };
        result.map_err(|_| CHANGE_ERROR.into())
    }
}

pub(crate) fn enabled(app: &tauri::AppHandle) -> Result<bool, String> {
    if std::env::var_os("NUUASIFY_TEST_USER_DATA").is_some() {
        return Ok(false);
    }
    read_enabled(&SystemItems(app))
}

// Only the user's explicit settings/menu action calls this function.
pub(crate) fn set_enabled(app: &tauri::AppHandle, enabled: bool) -> Result<bool, String> {
    if std::env::var_os("NUUASIFY_TEST_USER_DATA").is_some() {
        return Ok(false);
    }
    change_enabled(&SystemItems(app), enabled)
}

pub(crate) fn was_opened_at_login() -> bool {
    #[cfg(target_os = "macos")]
    {
        unsafe extern "C" {
            fn nuuasify_was_opened_at_login() -> bool;
        }
        unsafe { nuuasify_was_opened_at_login() }
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};

    struct FakeItems {
        main: Cell<MainStatus>,
        agent: Cell<bool>,
        changes: RefCell<Vec<(&'static str, bool)>>,
        fail_change: bool,
    }

    impl FakeItems {
        fn new(main: MainStatus, agent: bool) -> Self {
            Self {
                main: Cell::new(main),
                agent: Cell::new(agent),
                changes: RefCell::default(),
                fail_change: false,
            }
        }
    }

    impl LoginItems for FakeItems {
        fn main_status(&self) -> Result<MainStatus, String> {
            Ok(self.main.get())
        }
        fn agent_enabled(&self) -> Result<bool, String> {
            Ok(self.agent.get())
        }
        fn set_main(&self, enabled: bool) -> Result<(), String> {
            self.changes.borrow_mut().push(("main", enabled));
            if self.fail_change {
                return Err(CHANGE_ERROR.into());
            }
            self.main.set(if enabled {
                MainStatus::Enabled
            } else {
                MainStatus::NotRegistered
            });
            Ok(())
        }
        fn set_agent(&self, enabled: bool) -> Result<(), String> {
            self.changes.borrow_mut().push(("agent", enabled));
            self.agent.set(enabled);
            Ok(())
        }
    }

    #[test]
    fn querying_electron_registration_never_migrates_or_changes_it() {
        for main in [MainStatus::Enabled, MainStatus::RequiresApproval] {
            let items = FakeItems::new(main, false);
            assert_eq!(read_enabled(&items).unwrap(), main == MainStatus::Enabled);
            assert!(items.changes.borrow().is_empty());
            assert_eq!(items.main.get(), main);
        }
    }

    #[test]
    fn enabling_preserves_either_existing_registration_without_duplicates() {
        for (main, agent) in [
            (MainStatus::Enabled, false),
            (MainStatus::NotRegistered, true),
        ] {
            let items = FakeItems::new(main, agent);
            assert!(change_enabled(&items, true).unwrap());
            assert!(items.changes.borrow().is_empty());
        }
    }

    #[test]
    fn explicit_disable_removes_both_owned_registrations() {
        let items = FakeItems::new(MainStatus::Enabled, true);
        assert!(!change_enabled(&items, false).unwrap());
        assert_eq!(*items.changes.borrow(), [("main", false), ("agent", false)]);
    }

    #[test]
    fn macos12_uses_agent_and_modern_macos_uses_same_service_as_electron() {
        for (main, expected) in [
            (MainStatus::Unsupported, "agent"),
            (MainStatus::NotRegistered, "main"),
        ] {
            let items = FakeItems::new(main, false);
            assert!(change_enabled(&items, true).unwrap());
            assert_eq!(*items.changes.borrow(), [(expected, true)]);
        }
    }

    #[test]
    fn os_approval_is_preserved_until_user_explicitly_disables() {
        let items = FakeItems::new(MainStatus::RequiresApproval, false);
        assert_eq!(change_enabled(&items, true).unwrap_err(), APPROVAL_REQUIRED);
        assert!(items.changes.borrow().is_empty());
        assert!(!change_enabled(&items, false).unwrap());
        assert_eq!(*items.changes.borrow(), [("main", false)]);
    }

    #[test]
    fn failed_system_change_is_an_error_and_does_not_claim_disabled() {
        let mut items = FakeItems::new(MainStatus::Enabled, false);
        items.fail_change = true;
        assert!(change_enabled(&items, false).is_err());
        assert!(read_enabled(&items).unwrap());
        assert!(MainStatus::from_native(-1).is_err());
    }
}
