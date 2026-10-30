export function createPreferencesController({ api, store, notify }) {
  const editor = () => store.getState().commentRuleEditor;
  const updateEditor = patch => store.update(state => ({ commentRuleEditor: { ...state.commentRuleEditor, ...patch } }));
  const captureCommentRuleDraft = input => { if (input) updateEditor(input); };
  async function runRuleAction(input, action) {
    if (editor().busy) return;
    updateEditor({ ...input, busy: true, error: "", message: "" });
    try { await action(); }
    catch (cause) { updateEditor({ error: cause.message }); }
    finally { updateEditor({ busy: false }); }
  }
  function editRules(input, transform) {
    if (editor().busy) return null;
    try {
      const changed = transform(JSON.parse(input.rulesText));
      if (!changed) return null;
      updateEditor({ ...input, rulesText: JSON.stringify(changed.rules, null, 2), revision: editor().revision + 1,
        focusRuleId: changed.rules[changed.index]?.id, openSections: [], previewed: false, error: "", message: "변경한 내용은 아직 저장하지 않았어요." });
      return changed.index;
    } catch (cause) { updateEditor({ error: cause.message }); return null; }
  }
  return {
    captureCommentRuleDraft,
    addCommentRule(input) {
      return editRules(input, rules => {
        if (rules.length >= 20) throw new Error("규칙은 최대 20개까지 추가할 수 있어요.");
        let number = 1;
        while (rules.some(rule => rule.id === `rule-${number}`)) number++;
        return { index: rules.length, rules: [...rules, { id: `rule-${number}`, name: "새 규칙", enabled: false,
          pattern: "(?<actor>.+)", flags: "s", titleTemplate: "${actor}", descriptionTemplate: "" }] };
      });
    },
    removeCommentRule(index, input) {
      return editRules(input, rules => Number.isInteger(index) && index >= 0 && index < rules.length
        ? { rules: rules.toSpliced(index, 1), index: Math.max(0, Math.min(index, rules.length - 2)) } : null);
    },
    moveCommentRule(index, direction, input) {
      return editRules(input, rules => {
        const next = index + direction;
        return Number.isInteger(index) && [-1, 1].includes(direction) && index >= 0 && index < rules.length && next >= 0 && next < rules.length
          ? { rules: rules.toSpliced(index, 1).toSpliced(next, 0, rules[index]), index: next } : null;
      });
    },
    toggleCommentRuleEditor(input) {
      if (editor().busy) return;
      captureCommentRuleDraft(input);
      updateEditor({ isOpen: !editor().isOpen });
    },
    previewCommentRules(input) {
      return runRuleAction(input, async () => {
        const { result } = await api.previewCommentRules({ rules: JSON.parse(editor().rulesText), text: editor().sampleText });
        updateEditor({ preview: result, previewed: true });
      });
    },
    saveCommentRules(input) {
      return runRuleAction(input, async () => {
        const snapshot = await api.updateSettings({ notificationRules: JSON.parse(editor().rulesText) });
        store.applyServerSnapshot(snapshot);
        updateEditor({ rulesText: JSON.stringify(snapshot.settings.notificationRules, null, 2), revision: editor().revision + 1, message: "규칙을 저장했어요.", previewed: false });
      });
    },
    loadDefaultCommentRules(input) {
      return runRuleAction(input, async () => {
        const { rules } = await api.previewCommentRules({ text: "" });
        updateEditor({ rulesText: JSON.stringify(rules, null, 2), revision: editor().revision + 1, previewed: false, focusRuleId: null, openSections: [], message: "기본 규칙을 불러왔어요. 저장하면 적용됩니다." });
      });
    },
    async changeSetting(key, checked) {
      try {
        if (key === "openAtLogin") {
          const openAtLogin = await api.setLaunchAtLogin(checked);
          store.update(state => ({ live: { ...state.live, openAtLogin } }));
        } else store.applyServerSnapshot(await api.updateSettings({ [key]: checked }));
        if (key === "desktopNotifications" && checked) {
          const permission = await api.ensureNotificationPermission();
          if (permission.openedSettings) notify("macOS 설정에서 nuuasify 알림을 허용해 주세요.");
          else if (permission.status === "unknown") notify("macOS 알림 허용 상태를 확인하지 못했어요. 필요하면 아래 설정 버튼을 눌러 주세요.");
        }
      } catch (cause) { notify(cause.message); }
      finally { store.update({}); }
    },
    async sendTestNotification() {
      try { await api.testNotification(); notify("테스트 알림을 요청했어요. 화면 오른쪽 위나 알림 센터를 확인해 주세요."); }
      catch (cause) { notify(cause.message); }
    },
    async openNotificationSettings() {
      try { await api.openNotificationSettings(); } catch (cause) { notify(cause.message); }
    },
    async installCli() {
      if (store.getState().cliInstallation.busy) return;
      store.update({ cliInstallation: { busy: true, path: "", error: "" } });
      try {
        const installation = await api.installCli();
        store.update({ cliInstallation: { busy: false, path: installation.path, error: "" } });
      } catch (cause) {
        store.update({ cliInstallation: { busy: false, path: "", error: cause.message } });
      }
    },
  };
}
