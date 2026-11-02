export const SAMPLE_COMMENT = "작성자 mentioned this issue in a merge request of Team / App on branch fix/example:\nDraft: fix(app): 예시 오류를 수정한다";

/** Raw native field values stay intact until the user previews or saves the rules. */
export function commentRuleFields(rule, index, editor) {
  return { id: rule.id, name: rule.name, enabled: rule.enabled !== false,
    pattern: rule.pattern, flags: rule.flags ?? "", titleTemplate: rule.titleTemplate,
    descriptionTemplate: rule.descriptionTemplate ?? "", mode: rule.actorFilter?.mode ?? "all",
    names: rule.actorFilter?.names.join("\n") ?? "", ...editor.fieldEdits?.[index] };
}

export function serializeCommentRuleDraft(editor, savedRules) {
  const rules = (editor.rules ?? savedRules).map((rule, index) => {
    const fields = commentRuleFields(rule, index, editor);
    const names = fields.names.split(/\r?\n/).map(name => name.trim()).filter(Boolean);
    return { id: fields.id, name: fields.name, enabled: fields.enabled,
      pattern: fields.pattern, flags: fields.flags.trim(), titleTemplate: fields.titleTemplate,
      descriptionTemplate: fields.descriptionTemplate,
      ...(fields.mode !== "all" || names.length ? { actorFilter: { mode: fields.mode, names } } : {}),
    };
  });
  return { rules, sampleText: editor.sampleText ?? SAMPLE_COMMENT };
}
