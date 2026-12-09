use super::{actor_name, comment_preview, comment_timestamp, text, thread_url};
use serde_json::{json, Value};
use std::{collections::HashMap, sync::OnceLock};
use url::form_urlencoded::byte_serialize;

pub(super) fn relevant_reactions<'a>(
    comments: &'a [Value],
    file_key: &'a str,
    account_id: &'a str,
    user_id: &'a str,
    oldest: u64,
) -> impl Iterator<Item = Value> + 'a {
    comments
        .iter()
        .filter(move |comment| text(&comment["user"], "id") == user_id)
        .flat_map(move |comment| {
            comment["reactions"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(move |reaction| {
                    reaction_notification(comment, reaction, file_key, account_id, user_id, oldest)
                })
        })
}

fn reaction_notification(
    comment: &Value,
    reaction: &Value,
    file_key: &str,
    account_id: &str,
    user_id: &str,
    oldest: u64,
) -> Option<Value> {
    let comment_id = text(comment, "id");
    let actor_id = text(&reaction["user"], "id");
    let created = comment_timestamp(reaction)?;
    let shortcode = text(reaction, "emoji").trim();
    if comment_id.is_empty()
        || actor_id.is_empty()
        || actor_id == user_id
        || created < oldest
        || shortcode.is_empty()
        || shortcode.len() > 120
    {
        return None;
    }
    let parent = text(comment, "parent_id");
    let (thread_id, target) = if parent.is_empty() {
        (comment_id, "댓글")
    } else {
        (parent, "답글")
    };
    let actor = actor_name(&reaction["user"]);
    let emoji = reaction_emoji(shortcode);
    let encode = |value: &str| byte_serialize(value.as_bytes()).collect::<String>();
    let id = format!(
        "figma-reaction:{file_key}:{}:{}:{created}:{}",
        encode(comment_id),
        encode(actor_id),
        encode(shortcode)
    );
    Some(json!({
        "id": id,
        "accountId": account_id,
        "product": "figma",
        "actorId": actor_id,
        "actorName": actor,
        "eventType": "reaction",
        "title": format!("{actor}님이 내 Figma {target}에 {emoji} 반응을 남겼습니다"),
        "description": comment_preview(comment),
        "timestamp": reaction["created_at"],
        "url": thread_url(file_key, thread_id)?.as_str(),
        "read": false
    }))
}

fn reaction_emoji(shortcode: &str) -> &str {
    static EMOJIS: OnceLock<HashMap<String, Vec<String>>> = OnceLock::new();
    let Some(code) = shortcode
        .strip_prefix(':')
        .and_then(|value| value.strip_suffix(':'))
    else {
        return shortcode;
    };
    let (name, skin) = match code.split_once("::skin-tone-") {
        Some((name, tone)) => {
            let Some(index) = tone
                .parse::<usize>()
                .ok()
                .filter(|tone| (2..=6).contains(tone))
            else {
                return shortcode;
            };
            (name, index - 1)
        }
        None => (code, 0),
    };
    EMOJIS
        .get_or_init(|| {
            serde_json::from_str(include_str!("emoji-shortcodes.json"))
                .expect("bundled Emoji Mart shortcode lookup")
        })
        .get(name)
        .and_then(|skins| skins.get(skin))
        .map_or(shortcode, String::as_str)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_shortcodes_aliases_and_skin_tones() {
        for (raw, rendered) in [
            (":heart:", "❤️"),
            (":+1::skin-tone-2:", "👍🏻"),
            (":satisfied:", "😆"),
            (":skin-tone-7:", ":skin-tone-7:"),
            (":future_reaction:", ":future_reaction:"),
            ("🎉", "🎉"),
        ] {
            assert_eq!(reaction_emoji(raw), rendered);
        }
    }
}
