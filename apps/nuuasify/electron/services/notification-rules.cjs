"use strict";

const { RE2JS } = require("re2js");
const { createHash } = require("node:crypto");

const DEFAULT_RULES = Object.freeze([
  { id: "gitlab-merge-request", name: "GitLab MR 티켓 언급", enabled: true,
    pattern: "^(?<actor>.+?) mentioned this issue in a merge request of (?<project>.+?)(?: on branch (?<branch>[^\\r\\n]+))?:\\s*\\n(?<title>[\\s\\S]+)$",
    flags: "s", titleTemplate: "${actor}님이 MR에서 이 티켓을 언급했습니다", descriptionTemplate: "${title} / ${project}\n${branch}" },
  { id: "gitlab-commit", name: "GitLab 커밋 티켓 언급", enabled: true,
    pattern: "^(?<actor>.+?) mentioned this issue in a commit of (?<project>.+?)(?: on branch (?<branch>[^\\r\\n]+))?:\\s*\\n(?<title>[\\s\\S]+)$",
    flags: "s", titleTemplate: "${actor}님이 커밋에서 이 티켓을 언급했습니다", descriptionTemplate: "${title} / ${project}\n${branch}" },
].map(rule => Object.freeze(rule)));

const defaultNotificationRules = () => DEFAULT_RULES.map(rule => ({ ...rule }));

function upgradeDefaultNotificationRules(rules) {
  return rules.map(rule => {
    const current = DEFAULT_RULES.find(entry => entry.id === rule.id);
    if (!current) return rule;
    const legacy = { ...current, pattern: current.pattern.replace("(?: on branch (?<branch>[^\\r\\n]+))?", " on branch (?<branch>[^\\r\\n]+)"),
      descriptionTemplate: "${title} / ${project} / ${branch}" };
    const normalized = { ...rule, titleTemplate: rule.titleTemplate?.replace("${actor} 님이", "${actor}님이") };
    return [current, legacy].some(previous => Object.keys(normalized).length === Object.keys(previous).length
      && Object.entries(previous).every(([key, value]) => normalized[key] === value)) ? { ...current } : rule;
  });
}
const variables = template => [...template.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map(match => match[1]);

function compileRules(value = defaultNotificationRules()) {
  if (!Array.isArray(value) || value.length > 20) throw new Error("댓글 규칙은 최대 20개까지 등록할 수 있어요.");
  const ids = new Set();
  return value.map((input, index) => {
    if (!input || typeof input !== "object") throw new Error(`${index + 1}번 규칙 형식을 확인해 주세요.`);
    const rule = { id: input.id ?? `rule-${index + 1}`, name: input.name ?? `규칙 ${index + 1}`,
      enabled: input.enabled !== false, pattern: input.pattern, flags: input.flags ?? "",
      titleTemplate: input.titleTemplate, descriptionTemplate: input.descriptionTemplate ?? "" };
    for (const [field, max] of [["id", 80], ["name", 80], ["pattern", 1000], ["flags", 3], ["titleTemplate", 1000], ["descriptionTemplate", 2000]]) {
      if (typeof rule[field] !== "string" || rule[field].length > max) throw new Error(`${index + 1}번 규칙의 ${field} 값을 확인해 주세요.`);
    }
    if (!rule.id || ids.has(rule.id) || !rule.name.trim() || !rule.pattern || !rule.titleTemplate.trim()) throw new Error(`${index + 1}번 규칙의 이름, ID, 패턴과 제목을 확인해 주세요.`);
    ids.add(rule.id);
    if (!/^[ims]*$/.test(rule.flags) || new Set(rule.flags).size !== rule.flags.length) throw new Error(`${rule.name}: flags에는 i, m, s만 한 번씩 사용할 수 있어요.`);
    const flags = [...rule.flags].reduce((mask, flag) => mask | ({ i: RE2JS.CASE_INSENSITIVE, m: RE2JS.MULTILINE, s: RE2JS.DOTALL })[flag], 0);
    let pattern;
    try { pattern = RE2JS.compile(rule.pattern, flags); }
    catch (cause) { throw new Error(`${rule.name}: 패턴을 확인해 주세요. ${cause.message}`); }
    if (pattern.groupCount() > 24) throw new Error(`${rule.name}: 캡처 그룹은 최대 24개까지 사용할 수 있어요.`);
    const names = pattern.namedGroups();
    if (input.actorFilter !== undefined) {
      const filter = input.actorFilter;
      if (!filter || !["all", "blocklist", "allowlist"].includes(filter.mode) || !Array.isArray(filter.names) || filter.names.length > 50
        || filter.names.some(name => typeof name !== "string" || !name.trim() || name.length > 80))
        throw new Error(`${rule.name}: actorFilter에는 mode와 최대 50개의 이름(각 80자 이내)을 지정해 주세요.`);
      if (filter.mode !== "all" && !Object.hasOwn(names, "actor")) throw new Error(`${rule.name}: 이름 필터에는 actor 캡처 그룹이 필요해요.`);
      rule.actorFilter = { mode: filter.mode, names: [...new Set(filter.names.map(name => name.trim().normalize("NFC")))] };
    }
    for (const variable of variables(rule.titleTemplate + rule.descriptionTemplate)) {
      if (!["actor", "issue"].includes(variable) && !Object.hasOwn(names, variable)) throw new Error(`${rule.name}: ${variable} 변수가 패턴에 없어요.`);
    }
    return { rule, pattern };
  });
}

function validateNotificationRules(value) {
  return compileRules(value).map(({ rule }) => ({ ...rule }));
}

function formatComment(text, compiled, context = {}) {
  if (typeof text !== "string" || text.length > 4000) return null;
  const source = text.replace(/\r\n/g, "\n").replace(/[ \t]+\(https?:\/\/[^\s)]+\)/g, "").trim();
  for (const { rule, pattern } of compiled) {
    if (!rule.enabled) continue;
    const matcher = pattern.matcher(source);
    if (!matcher.find()) continue;
    const groups = { actor: context.actorName || "", issue: context.subjectTitle || "", ...matcher.getNamedGroups() };
    const expand = template => template.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => Object.hasOwn(groups, name) ? String(groups[name] ?? "") : "").trim();
    const title = expand(rule.titleTemplate).slice(0, 240);
    const result = { title, description: expand(rule.descriptionTemplate).slice(0, 1200), commentRuleId: rule.id };
    const filter = rule.actorFilter;
    const actor = String(matcher.getNamedGroups().actor ?? "").trim().normalize("NFC");
    if (filter && filter.mode !== "all") {
      const listed = filter.names.includes(actor);
      if (filter.mode === "blocklist" ? listed : !listed)
        return { ...result, hidden: true, matchedActor: actor, hiddenReason: filter.mode };
    }
    if (!title) continue;
    return result;
  }
  return null;
}

function previewNotificationRules(rules, text) {
  if (typeof text !== "string" || text.length > 4000) throw new Error("예시 댓글은 4,000자 이내로 입력해 주세요.");
  return formatComment(text, compileRules(rules));
}

function createNotificationFormatter() {
  let signature = null, compiled = [];
  const results = new Map();
  return (items, rules) => {
    if (!items.some(item => item.product === "jira" && item.commentText)) return items;
    const next = JSON.stringify(rules);
    if (signature !== next) {
      signature = next;
      results.clear();
      try { compiled = compileRules(rules); } catch { compiled = []; }
    }
    return items.flatMap(item => {
      if (item.product !== "jira" || !item.commentText) return [item];
      const key = createHash("sha256").update(JSON.stringify([item.accountId, item.id, item.commentText, item.actorName, item.subjectTitle])).digest("hex");
      let result = results.get(key);
      if (result === undefined) result = formatComment(item.commentText, compiled, item);
      results.delete(key);
      if (results.size >= 256) results.delete(results.keys().next().value);
      results.set(key, result);
      return result?.hidden ? [] : [result ? { ...item, ...result } : item];
    });
  };
}

module.exports = { defaultNotificationRules, upgradeDefaultNotificationRules, validateNotificationRules, previewNotificationRules, createNotificationFormatter };
