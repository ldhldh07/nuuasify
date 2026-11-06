use regex::{Captures, Regex, RegexBuilder};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    sync::{Arc, Mutex, OnceLock},
};
use unicode_normalization::UnicodeNormalization;

pub(crate) fn default_rules() -> Value {
    json!([
        {"id":"gitlab-merge-request","name":"GitLab MR 티켓 언급","enabled":true,
         "pattern":r"^(?<actor>.+?) mentioned this issue in a merge request of (?<project>.+?)(?: on branch (?<branch>[^\r\n]+))?:\s*\n(?<title>[\s\S]+)$",
         "flags":"s","titleTemplate":"${actor}님이 MR에서 이 티켓을 언급했습니다","descriptionTemplate":"${title} / ${project}\n${branch}"},
        {"id":"gitlab-commit","name":"GitLab 커밋 티켓 언급","enabled":true,
         "pattern":r"^(?<actor>.+?) mentioned this issue in a commit of (?<project>.+?)(?: on branch (?<branch>[^\r\n]+))?:\s*\n(?<title>[\s\S]+)$",
         "flags":"s","titleTemplate":"${actor}님이 커밋에서 이 티켓을 언급했습니다","descriptionTemplate":"${title} / ${project}\n${branch}"}
    ])
}

pub(crate) fn upgrade_rules(value: &Value) -> Value {
    let defaults = default_rules();
    let Some(rules) = value.as_array() else {
        return value.clone();
    };
    Value::Array(
        rules
            .iter()
            .map(|rule| {
                let Some(current) = defaults
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|entry| entry["id"] == rule["id"])
                else {
                    return rule.clone();
                };
                let mut normalized = rule.clone();
                if let Some(title) = rule["titleTemplate"].as_str() {
                    normalized["titleTemplate"] =
                        json!(title.replacen("${actor} 님이", "${actor}님이", 1));
                }
                let mut legacy = current.clone();
                legacy["pattern"] = json!(current["pattern"].as_str().unwrap().replace(
                    r"(?: on branch (?<branch>[^\r\n]+))?",
                    r" on branch (?<branch>[^\r\n]+)"
                ));
                legacy["descriptionTemplate"] = json!("${title} / ${project} / ${branch}");
                if normalized == *current || normalized == legacy {
                    current.clone()
                } else {
                    rule.clone()
                }
            })
            .collect(),
    )
}

fn variables() -> &'static Regex {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    PATTERN.get_or_init(|| Regex::new(r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}").unwrap())
}
fn js_space(character: char) -> bool {
    character == '\u{feff}' || (character.is_whitespace() && character != '\u{85}')
}
fn length(value: &str) -> usize {
    value.encode_utf16().count()
}
fn limit(value: &str, maximum: usize) -> String {
    let mut units = 0;
    value
        .chars()
        .take_while(|character| {
            units += character.len_utf16();
            units <= maximum
        })
        .collect()
}
fn string<'a>(value: &'a Value, name: &str) -> &'a str {
    value[name].as_str().unwrap_or("")
}

struct CompiledRule {
    rule: Value,
    pattern: Regex,
}
// RE2 uses ASCII Perl classes even when surrounding text is Unicode.
fn re2_pattern(source: &str) -> String {
    let mut output = String::new();
    let mut input = source.chars().peekable();
    let mut class = false;
    let mut class_first = false;
    while let Some(character) = input.next() {
        if character != '\\' {
            match character {
                '[' if !class => {
                    class = true;
                    class_first = true;
                    output.push('[');
                }
                '[' if input.peek() == Some(&':') => {
                    // POSIX classes are the sole nested class syntax in RE2.
                    output.push('[');
                    for character in input.by_ref() {
                        output.push(character);
                        if character == ']' {
                            break;
                        }
                    }
                    class_first = false;
                }
                '[' => {
                    output.push_str(r"\[");
                    class_first = false;
                }
                ']' if class && class_first => {
                    output.push_str(r"\]");
                    class_first = false;
                }
                ']' => {
                    class = false;
                    output.push(']');
                }
                '^' if class && class_first => output.push('^'),
                '-' if class && class_first => {
                    output.push_str(r"\-");
                    class_first = false;
                }
                '&' | '~' if class => {
                    // Rust treats doubled symbols as set operators; RE2 uses literals.
                    output.push('\\');
                    output.push(character);
                    class_first = false;
                }
                _ => {
                    output.push(character);
                    class_first = false;
                }
            }
            continue;
        }
        let Some(escaped) = input.next() else {
            output.push('\\');
            break;
        };
        match escaped {
            '0'..='7' => {
                let mut digits = escaped.to_string();
                while digits.len() < 3 && input.peek().is_some_and(|c| ('0'..='7').contains(c)) {
                    digits.push(input.next().unwrap());
                }
                if escaped == '0' || digits.len() > 1 {
                    let code = u32::from_str_radix(&digits, 8).unwrap();
                    output.push_str(&format!(r"\x{{{code:x}}}"));
                } else {
                    // A single nonzero digit is an unsupported backreference in RE2.
                    output.push('\\');
                    output.push(escaped);
                }
            }
            'd' => output.push_str("[0-9]"),
            'D' => output.push_str("[^0-9]"),
            'w' => output.push_str("[A-Za-z0-9_]"),
            'W' => output.push_str("[^A-Za-z0-9_]"),
            's' => output.push_str(r"[\t\n\f\r ]"),
            'S' => output.push_str(r"[^\t\n\f\r ]"),
            'b' => output.push_str(r"(?-u:\b)"),
            'B' => output.push_str(r"(?-u:\B)"),
            'Q' => {
                let mut literal = String::new();
                while let Some(character) = input.next() {
                    if character == '\\' && input.peek() == Some(&'E') {
                        input.next();
                        break;
                    }
                    literal.push(character);
                }
                output.push_str(&regex::escape(&literal));
            }
            _ => {
                output.push('\\');
                output.push(escaped);
            }
        }
        class_first = false;
    }
    output
}
fn compile_rules(value: &Value) -> Result<Vec<CompiledRule>, String> {
    let inputs = value
        .as_array()
        .filter(|rules| rules.len() <= 20)
        .ok_or("댓글 규칙은 최대 20개까지 등록할 수 있어요.")?;
    let mut ids = HashSet::new();
    inputs.iter().enumerate().map(|(index, input)| {
        let ordinal = index + 1;
        if !input.is_object() { return Err(format!("{ordinal}번 규칙 형식을 확인해 주세요.")); }
        let fallback = |field: &str, default: Value| input.get(field).filter(|v| !v.is_null()).cloned().unwrap_or(default);
        let mut rule = json!({"id":fallback("id",json!(format!("rule-{ordinal}"))),
            "name":fallback("name",json!(format!("규칙 {ordinal}"))),"enabled":input["enabled"] != false,
            "pattern":input["pattern"],"flags":fallback("flags",json!("")),
            "titleTemplate":input["titleTemplate"],"descriptionTemplate":fallback("descriptionTemplate",json!(""))});
        for (field, maximum) in [("id",80),("name",80),("pattern",1000),("flags",3),("titleTemplate",1000),("descriptionTemplate",2000)] {
            if !rule[field].as_str().is_some_and(|text| length(text) <= maximum) {
                return Err(format!("{ordinal}번 규칙의 {field} 값을 확인해 주세요."));
            }
        }
        let id = string(&rule,"id");
        if id.is_empty() || !ids.insert(id.to_string()) || string(&rule,"name").trim_matches(js_space).is_empty()
            || string(&rule,"pattern").is_empty() || string(&rule,"titleTemplate").trim_matches(js_space).is_empty() {
            return Err(format!("{ordinal}번 규칙의 이름, ID, 패턴과 제목을 확인해 주세요."));
        }
        let name = string(&rule,"name").to_string();
        let flags = string(&rule,"flags");
        let mut unique = HashSet::new();
        if flags.chars().any(|flag| !['i','m','s'].contains(&flag) || !unique.insert(flag)) {
            return Err(format!("{name}: flags에는 i, m, s만 한 번씩 사용할 수 있어요."));
        }
        let pattern = RegexBuilder::new(&re2_pattern(string(&rule,"pattern")))
            .case_insensitive(flags.contains('i')).multi_line(flags.contains('m')).dot_matches_new_line(flags.contains('s'))
            .build().map_err(|error| format!("{name}: 패턴을 확인해 주세요. {error}"))?;
        if pattern.captures_len() > 25 { return Err(format!("{name}: 캡처 그룹은 최대 24개까지 사용할 수 있어요.")); }
        let captures: HashSet<&str> = pattern.capture_names().flatten().collect();
        if let Some(filter) = input.get("actorFilter") {
            let mode = string(filter,"mode");
            let names = filter["names"].as_array();
            if !["all","blocklist","allowlist"].contains(&mode) || !names.is_some_and(|names| names.len() <= 50 && names.iter().all(|name| name.as_str().is_some_and(|name| !name.trim_matches(js_space).is_empty() && length(name) <= 80))) {
                return Err(format!("{name}: actorFilter에는 mode와 최대 50개의 이름(각 80자 이내)을 지정해 주세요."));
            }
            if mode != "all" && !captures.contains("actor") { return Err(format!("{name}: 이름 필터에는 actor 캡처 그룹이 필요해요.")); }
            let mut seen = HashSet::new();
            let names: Vec<String> = names.unwrap().iter().map(|name| name.as_str().unwrap().trim_matches(js_space).nfc().collect::<String>()).filter(|name| seen.insert(name.clone())).collect();
            rule["actorFilter"] = json!({"mode":mode,"names":names});
        }
        for variable in variables().captures_iter(&format!("{}{}",string(&rule,"titleTemplate"),string(&rule,"descriptionTemplate"))) {
            if !["actor","issue"].contains(&&variable[1]) && !captures.contains(&variable[1]) {
                return Err(format!("{name}: {} 변수가 패턴에 없어요.",&variable[1]));
            }
        }
        Ok(CompiledRule { rule, pattern })
    }).collect()
}

pub(crate) fn validate_rules(value: &Value) -> Result<Value, String> {
    Ok(Value::Array(
        compile_rules(value)?
            .into_iter()
            .map(|entry| entry.rule)
            .collect(),
    ))
}
fn format_comment(text: &str, compiled: &[CompiledRule], context: &Value) -> Value {
    if length(text) > 4000 {
        return Value::Null;
    }
    static LINKS: OnceLock<Regex> = OnceLock::new();
    let normalized = text.replace("\r\n", "\n");
    let source = LINKS
        .get_or_init(|| Regex::new(r"[ \t]+\(https?://[^\s)]+\)").unwrap())
        .replace_all(&normalized, "");
    let source = source.trim_matches(js_space);
    for entry in compiled {
        let rule = &entry.rule;
        if rule["enabled"] == false {
            continue;
        }
        let Some(captures) = entry.pattern.captures(source) else {
            continue;
        };
        let expand = |template: &str| {
            variables()
                .replace_all(template, |variable: &Captures<'_>| {
                    let name = &variable[1];
                    if entry
                        .pattern
                        .capture_names()
                        .flatten()
                        .any(|capture| capture == name)
                    {
                        return captures
                            .name(name)
                            .map_or("", |matched| matched.as_str())
                            .to_string();
                    }
                    match name {
                        "actor" => string(context, "actorName"),
                        "issue" => string(context, "subjectTitle"),
                        _ => "",
                    }
                    .to_string()
                })
                .trim_matches(js_space)
                .to_string()
        };
        let title = limit(&expand(string(rule, "titleTemplate")), 240);
        let mut result = json!({"title":title,"description":limit(&expand(string(rule,"descriptionTemplate")),1200),"commentRuleId":rule["id"]});
        let mode = string(&rule["actorFilter"], "mode");
        let actor: String = captures
            .name("actor")
            .map_or("", |matched| matched.as_str())
            .trim_matches(js_space)
            .nfc()
            .collect();
        if mode == "blocklist" || mode == "allowlist" {
            let listed = rule["actorFilter"]["names"]
                .as_array()
                .is_some_and(|names| names.iter().any(|name| name.as_str() == Some(&actor)));
            if (mode == "blocklist" && listed) || (mode == "allowlist" && !listed) {
                result["hidden"] = json!(true);
                result["matchedActor"] = json!(actor);
                result["hiddenReason"] = json!(mode);
                return result;
            }
        }
        if !title.is_empty() {
            if !actor.is_empty() {
                result["commentRuleActor"] = json!(actor);
            }
            return result;
        }
    }
    Value::Null
}
pub(crate) fn preview(value: &Value, text: &str) -> Result<Value, String> {
    if length(text) > 4000 {
        return Err("예시 댓글은 4,000자 이내로 입력해 주세요.".into());
    }
    let mut result = format_comment(text, &compile_rules(value)?, &Value::Null);
    if let Some(fields) = result.as_object_mut() {
        fields.remove("commentRuleActor");
    }
    Ok(result)
}
struct CompiledRuleSet {
    source: Value,
    rules: Arc<Vec<CompiledRule>>,
}

// One service owns one successful configuration. Preview drafts stay independent,
// and each caller matches outside the lock against its requested immutable set.
#[derive(Default)]
pub(crate) struct RuleFormatter {
    current: Mutex<Option<CompiledRuleSet>>,
}
impl RuleFormatter {
    fn compiled_for(&self, source: &Value) -> Arc<Vec<CompiledRule>> {
        let mut current = self.current.lock().unwrap();
        if let Some(cached) = current.as_ref().filter(|cached| cached.source == *source) {
            return Arc::clone(&cached.rules);
        }
        let Ok(compiled) = compile_rules(source) else {
            // Invalid inputs keep the original passthrough policy and cannot
            // evict the valid configuration or retain an unbounded source key.
            return Arc::default();
        };
        let rules = Arc::new(compiled);
        *current = Some(CompiledRuleSet {
            source: source.clone(),
            rules: Arc::clone(&rules),
        });
        rules
    }
    pub(crate) fn format_items(&self, items: &[Value], source: &Value) -> Vec<Value> {
        let compiled = self.compiled_for(source);
        format_compiled_items(items, &compiled)
    }
}

fn format_compiled_items(items: &[Value], compiled: &[CompiledRule]) -> Vec<Value> {
    items
        .iter()
        .filter_map(|item| {
            if item["product"] != "jira" {
                return Some(item.clone());
            }
            let mut output = item.clone();
            output.as_object_mut().unwrap().remove("commentRuleActor");
            if string(item, "commentText").is_empty() {
                return Some(output);
            }
            let result = format_comment(string(item, "commentText"), compiled, item);
            if result["hidden"] == true {
                return None;
            }
            if let Some(fields) = result.as_object() {
                output.as_object_mut().unwrap().extend(fields.clone());
            }
            Some(output)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    fn format_items(items: &[Value], source: &Value) -> Vec<Value> {
        RuleFormatter::default().format_items(items, source)
    }

    #[test]
    fn matches_javascript_policy_oracle() {
        let fixture: Value =
            serde_json::from_str(include_str!("../tests/fixtures/notification-policy.json"))
                .unwrap();
        assert_eq!(default_rules(), fixture["defaultRules"]);
        for case in fixture["upgradeCases"].as_array().unwrap() {
            assert_eq!(upgrade_rules(&case["input"]), case["expected"]);
        }
        for case in fixture["validateCases"].as_array().unwrap() {
            assert_eq!(validate_rules(&case["input"]).unwrap(), case["expected"]);
        }
        for case in fixture["previewCases"].as_array().unwrap() {
            assert_eq!(
                preview(&case["rules"], case["text"].as_str().unwrap()).unwrap(),
                case["expected"]
            );
        }
        for case in fixture["formatCases"].as_array().unwrap() {
            let mut formatted = format_items(case["items"].as_array().unwrap(), &case["rules"]);
            // The legacy JavaScript oracle predates native correlation metadata.
            // Keep every original output field exact; test the additive body actor below.
            for item in &mut formatted {
                item.as_object_mut().unwrap().remove("commentRuleActor");
            }
            assert_eq!(json!(formatted), case["expected"]);
        }
    }
    #[test]
    fn runtime_metadata_uses_only_the_named_normalized_body_actor() {
        let input = json!({"product":"jira","commentText":" 가 mentioned this issue in a commit of Team / App:\nfix: sample","actorName":"Integration Bot","actorId":"bot"});
        let mut rules = default_rules();
        rules[1]["titleTemplate"] = json!("사용자 지정 제목");
        let formatted = format_items(std::slice::from_ref(&input), &rules);
        assert_eq!(formatted[0]["commentRuleActor"], "가");
        assert_eq!(formatted[0]["actorName"], input["actorName"]);
        assert_eq!(formatted[0]["actorId"], input["actorId"]);
        assert_eq!(formatted[0]["commentText"], input["commentText"]);
        assert_eq!(formatted[0]["title"], "사용자 지정 제목");
        rules[1]["pattern"] = json!(
            r"^.+? mentioned this issue in a commit of (?<project>.+?):\s*\n(?<title>[\s\S]+)$"
        );
        assert!(format_items(&formatted, &rules)[0]
            .get("commentRuleActor")
            .is_none());
        assert!(format_items(&formatted, &json!([]))[0]
            .get("commentRuleActor")
            .is_none());
        let mut missing_body = formatted[0].clone();
        missing_body.as_object_mut().unwrap().remove("commentText");
        assert!(format_items(&[missing_body], &rules)[0]
            .get("commentRuleActor")
            .is_none());
    }
    #[test]
    fn linked_and_branchless_comments_retain_body_actor_and_draft() {
        for kind in ["a commit", "a merge request"] {
            let text = format!("Writer (https://gitlab.example/user) mentioned this issue in {kind} (https://gitlab.example/commit/1) of Team / App (https://gitlab.example/app):\r\n\r\nDraft: fix(app): 합성");
            let result = preview(&default_rules(), &text).unwrap();
            assert!(result["title"].as_str().unwrap().starts_with("Writer님이"));
            assert_eq!(result["description"], "Draft: fix(app): 합성 / Team / App");
            let input =
                json!({"product":"jira","commentText":text,"actorName":"Bot","read":true,"id":"1"});
            assert_eq!(format_items(&[input], &default_rules())[0]["read"], true);
        }
    }
    #[test]
    fn actor_filters_are_nfc_exact_and_first_match_hiding_preserves_originals() {
        let mut rules = default_rules();
        rules[1]["actorFilter"] = json!({"mode":"blocklist","names":[" 가 ","가"]});
        let text = "가 mentioned this issue in a commit of Team / App:\nfix: sample";
        assert_eq!(
            validate_rules(&rules).unwrap()[1]["actorFilter"]["names"],
            json!(["가"])
        );
        assert_eq!(preview(&rules, text).unwrap()["hiddenReason"], "blocklist");
        let item = json!({"product":"jira","commentText":text});
        assert!(format_items(std::slice::from_ref(&item), &rules).is_empty());
        assert_eq!(
            format_items(std::slice::from_ref(&item), &json!([])),
            vec![item]
        );
    }
    #[test]
    fn formatter_observes_every_configuration_change_and_fresh_item_body() {
        let formatter = RuleFormatter::default();
        let item = json!({"product":"jira","commentText":"Alice mentioned this issue in a commit of Team / App:\nfix: original"});
        let items = std::slice::from_ref(&item);
        let original = default_rules();
        assert_eq!(
            formatter.format_items(items, &original)[0]["title"],
            "Alice님이 커밋에서 이 티켓을 언급했습니다"
        );
        let mut changed = original.clone();
        changed[1]["titleTemplate"] = json!("새 제목 ${actor}");
        assert_eq!(
            formatter.format_items(items, &changed)[0]["title"],
            "새 제목 Alice"
        );
        changed[1]["descriptionTemplate"] = json!("다른 설명 ${title}");
        assert_eq!(
            formatter.format_items(items, &changed)[0]["description"],
            "다른 설명 fix: original"
        );
        changed[1]["enabled"] = json!(false);
        assert_eq!(formatter.format_items(items, &changed), vec![item.clone()]);
        changed = original.clone();
        changed[1]["pattern"] = json!("^Bob$");
        changed[1]["titleTemplate"] = json!("Bob");
        changed[1]["descriptionTemplate"] = json!("");
        assert_eq!(formatter.format_items(items, &changed), vec![item.clone()]);
        changed = json!([{"pattern":"^alice", "flags":"i", "titleTemplate":"case matched"}]);
        assert_eq!(
            formatter.format_items(items, &changed)[0]["title"],
            "case matched"
        );
        changed[0]["flags"] = json!("");
        assert_eq!(formatter.format_items(items, &changed), vec![item.clone()]);
        changed = original.clone();
        changed[1]["actorFilter"] = json!({"mode":"blocklist", "names":["Alice"]});
        assert!(formatter.format_items(items, &changed).is_empty());
        changed[1]["actorFilter"]["names"] = json!(["Bob"]);
        assert_eq!(formatter.format_items(items, &changed).len(), 1);
        changed[1]["actorFilter"]["mode"] = json!("allowlist");
        assert!(formatter.format_items(items, &changed).is_empty());
        assert_eq!(
            formatter.format_items(items, &json!([])),
            vec![item.clone()]
        );
        assert_eq!(
            formatter.format_items(items, &original)[0]["title"],
            "Alice님이 커밋에서 이 티켓을 언급했습니다"
        );
        assert_eq!(
            formatter.format_items(items, &json!([{"pattern":"("}])),
            vec![item.clone()]
        );
        let mut updated = item.clone();
        updated["commentText"] =
            json!("Bob mentioned this issue in a commit of Team / App:\nfix: latest");
        let formatted = formatter.format_items(&[updated], &original);
        assert_eq!(
            formatted[0]["title"],
            "Bob님이 커밋에서 이 티켓을 언급했습니다"
        );
        assert_eq!(formatted[0]["description"], "fix: latest / Team / App");
        let mut reordered = json!([
            {"id":"first", "pattern":"(?<actor>.+) mentioned", "titleTemplate":"first"},
            {"id":"second", "pattern":"(?<actor>.+) mentioned", "titleTemplate":"second"}
        ]);
        assert_eq!(
            formatter.format_items(items, &reordered)[0]["title"],
            "first"
        );
        reordered.as_array_mut().unwrap().reverse();
        assert_eq!(
            formatter.format_items(items, &reordered)[0]["title"],
            "second"
        );
    }
    #[test]
    fn compiled_rules_reuse_one_configuration_per_owner_and_release_replaced_sets() {
        let formatter = RuleFormatter::default();
        let original = default_rules();
        let first = formatter.compiled_for(&original);
        let same = formatter.compiled_for(&original.clone());
        assert!(Arc::ptr_eq(&first, &same));
        let other_owner = RuleFormatter::default().compiled_for(&original);
        assert!(!Arc::ptr_eq(&first, &other_owner));
        assert!(formatter.compiled_for(&json!([{"pattern":"("}])).is_empty());
        assert!(Arc::ptr_eq(&first, &formatter.compiled_for(&original)));
        let replaced = Arc::downgrade(&first);
        drop(first);
        drop(same);
        let mut changed = original.clone();
        changed[1]["titleTemplate"] = json!("updated ${actor}");
        let updated = formatter.compiled_for(&changed);
        assert!(replaced.upgrade().is_none());
        assert!(Arc::ptr_eq(&updated, &formatter.compiled_for(&changed)));
        for index in 0..30 {
            changed[1]["titleTemplate"] = json!(format!("updated {index} ${{actor}}"));
            formatter.compiled_for(&changed);
        }
        let current = formatter.current.lock().unwrap();
        assert_eq!(current.as_ref().unwrap().source, changed);
        assert_eq!(current.as_ref().unwrap().rules.len(), 2);
    }

    #[test]
    fn simultaneous_configuration_changes_never_match_against_another_callers_rules() {
        let formatter = Arc::new(RuleFormatter::default());
        let threads: Vec<_> = (0..4).map(|index| {
            let formatter = Arc::clone(&formatter);
            std::thread::spawn(move || {
                let rules = json!([{"pattern":"^sample$","titleTemplate":format!("configuration {index}")}]);
                let item = json!({"product":"jira","commentText":"sample"});
                for _ in 0..30 {
                    let output = formatter.format_items(std::slice::from_ref(&item), &rules);
                    assert_eq!(output[0]["title"], rules[0]["titleTemplate"]);
                }
            })
        }).collect();
        for thread in threads {
            thread.join().unwrap();
        }
    }

    #[test]
    fn invalid_settings_fail_and_repeated_input_stays_bounded() {
        for patch in [
            json!({"pattern":"("}),
            json!({"flags":"ss"}),
            json!({"titleTemplate":"${missing}"}),
            json!({"actorFilter":{"mode":"blocklist","names":[""]}}),
        ] {
            let mut rules = default_rules();
            rules[0]
                .as_object_mut()
                .unwrap()
                .extend(patch.as_object().unwrap().clone());
            assert!(validate_rules(&rules).is_err());
        }
        let rule = json!([{"pattern":"^(a+)+$","titleTemplate":"match"}]);
        assert!(preview(&rule, &format!("{}!", "a".repeat(3900)))
            .unwrap()
            .is_null());
        assert!(preview(&rule, &"a".repeat(4001)).is_err());
    }
}
