use serde_json::Value;
use tauri::image::Image;

const ICONS: [&[u8]; 12] = [
    include_bytes!("../../assets/trayTemplate.png"),
    include_bytes!("../../assets/tray-badges/1.png"),
    include_bytes!("../../assets/tray-badges/2.png"),
    include_bytes!("../../assets/tray-badges/3.png"),
    include_bytes!("../../assets/tray-badges/4.png"),
    include_bytes!("../../assets/tray-badges/5.png"),
    include_bytes!("../../assets/tray-badges/6.png"),
    include_bytes!("../../assets/tray-badges/7.png"),
    include_bytes!("../../assets/tray-badges/8.png"),
    include_bytes!("../../assets/tray-badges/9.png"),
    include_bytes!("../../assets/tray-badges/9plus.png"),
    include_bytes!("../../assets/tray-badges/dot.png"),
];

fn icon_index(unread_count: usize, show_count: bool) -> usize {
    match (unread_count, show_count) {
        (0, _) => 0,
        (_, false) => 11,
        (count, true) => count.min(10),
    }
}

fn tooltip(unread_count: usize, online: bool, errors: bool, has_accounts: bool) -> String {
    let status = if !online {
        "오프라인".into()
    } else if errors {
        "연결 확인 필요".into()
    } else if has_accounts {
        format!("{unread_count}개 읽지 않음")
    } else {
        "계정을 연결해 주세요".into()
    };
    format!("nuuasify, {status}")
}

pub(crate) fn icon(unread_count: usize, show_count: bool) -> tauri::Result<Image<'static>> {
    // tray-icon's macOS backend uses an 18pt height. These original 48x36 PNGs
    // therefore retain Electron's 2x representation size of 24x18pt.
    Image::from_bytes(ICONS[icon_index(unread_count, show_count)])
}

pub(crate) fn update(app: &tauri::AppHandle, snapshot: &Value) {
    let count = snapshot["notifications"].as_array().map_or(0, |items| {
        items.iter().filter(|item| item["read"] != true).count()
    });
    let accounts = snapshot["accounts"].as_array();
    let errors = accounts.is_some_and(|items| {
        items.iter().any(|item| {
            item["error"]
                .as_str()
                .is_some_and(|error| !error.is_empty())
        })
    });
    if let Some(tray) = app.tray_by_id("main") {
        if let Ok(image) = icon(count, snapshot["settings"]["showUnreadCount"] == true) {
            // Setting both together prevents a template render from stripping
            // the badge's red color between native image updates.
            let _ = tray.set_icon_with_as_template(Some(image), false);
        }
        let _ = tray.set_title(Some(if errors { "!" } else { "" }));
        let _ = tray.set_tooltip(Some(tooltip(
            count,
            snapshot["online"] == true,
            errors,
            accounts.is_some_and(|items| !items.is_empty()),
        )));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unread_badges_preserve_zero_number_overflow_and_hidden_count_states() {
        assert_eq!(icon_index(0, true), 0);
        assert_eq!(icon_index(0, false), 0);
        assert_eq!(icon_index(1, true), 1);
        assert_eq!(icon_index(9, true), 9);
        assert_eq!(icon_index(10, true), 10);
        assert_eq!(icon_index(usize::MAX, true), 10);
        assert_eq!(icon_index(1, false), 11);
        assert_eq!(icon_index(usize::MAX, false), 11);
        for bytes in ICONS {
            let image = Image::from_bytes(bytes).unwrap();
            assert_eq!((image.width(), image.height()), (48, 36));
        }
    }

    #[test]
    fn tooltip_prioritizes_offline_then_errors_and_keeps_the_full_unread_count() {
        assert_eq!(tooltip(12, false, true, true), "nuuasify, 오프라인");
        assert_eq!(tooltip(12, true, true, true), "nuuasify, 연결 확인 필요");
        assert_eq!(tooltip(12, true, false, true), "nuuasify, 12개 읽지 않음");
        assert_eq!(tooltip(0, true, false, true), "nuuasify, 0개 읽지 않음");
        assert_eq!(
            tooltip(0, true, false, false),
            "nuuasify, 계정을 연결해 주세요"
        );
    }
}
