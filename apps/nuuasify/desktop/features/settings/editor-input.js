/** Read native form values at the UI boundary; the controller receives plain draft data. */
export function readCommentRuleDraft(root) {
  const panel = root.querySelector("#commentRulePanel");
  if (!panel) return null;
  const rules = [...panel.querySelectorAll("[data-comment-rule]")].map(fieldset => {
    const field = name => fieldset.querySelector(`[data-rule-field="${name}"]`);
    const names = field("names").value.split(/\r?\n/).map(name => name.trim()).filter(Boolean);
    const mode = field("mode").value;
    return { id: field("id").value, name: field("name").value, enabled: field("enabled").checked,
      pattern: field("pattern").value, flags: field("flags").value.trim(),
      titleTemplate: field("titleTemplate").value, descriptionTemplate: field("descriptionTemplate").value,
      ...(mode !== "all" || names.length ? { actorFilter: { mode, names } } : {}),
    };
  });
  return { rulesText: JSON.stringify(rules), sampleText: panel.querySelector("#commentRulesSample").value,
    openSections: [...panel.querySelectorAll("details[open]")].map(section => section.id), focusRuleId: null };
}
