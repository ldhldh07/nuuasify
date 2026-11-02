import { serializeCommentRuleDraft } from "./editor-model.js";

export function createPreferencesController({ api, store, notify }) {
  const editor = () => store.getState().commentRuleEditor;
  const updateEditor = patch => store.update(state => ({ commentRuleEditor: { ...state.commentRuleEditor, ...patch } }));
  const savedRules = () => store.getState().live.settings.notificationRules ?? [];
  const currentDraft = () => serializeCommentRuleDraft(editor(), savedRules());
  const pinnedRules = () => editor().rules ?? savedRules();
  async function runRuleAction(action) {
    if (editor().busy) return;
    updateEditor({ rules: pinnedRules(), busy: true, error: "", message: "" });
    try { await action(); }
    catch (cause) { updateEditor({ error: cause.message }); }
    finally { updateEditor({ busy: false }); }
  }
  function editRules(transform) {
    if (editor().busy) return null;
    try {
      const previousEdits = editor().fieldEdits;
      const draft = currentDraft();
      const changed = transform(draft.rules);
      if (!changed) return null;
      const fieldEdits = Object.fromEntries(changed.order.flatMap((sourceIndex, index) => previousEdits?.[sourceIndex] ? [[index, previousEdits[sourceIndex]]] : []));
      updateEditor({ sampleText: draft.sampleText, fieldEdits, rules: changed.rules, revision: editor().revision + 1,
        focusRuleId: changed.rules[changed.index]?.id, openSections: [], previewed: false, error: "", message: "변경한 내용은 아직 저장하지 않았어요." });
      return changed.index;
    } catch (cause) { updateEditor({ error: cause.message }); return null; }
  }
  return {
    changeCommentRuleField(index, field, value) {
      if (editor().busy || !Number.isInteger(index) || index < 0 || !["id", "name", "enabled", "pattern", "flags", "titleTemplate", "descriptionTemplate", "mode", "names"].includes(field)) return;
      updateEditor({ rules: pinnedRules(), focusRuleId: null,
        fieldEdits: { ...editor().fieldEdits, [index]: { ...editor().fieldEdits?.[index], [field]: value } } });
    },
    changeCommentRuleSample(sampleText) {
      if (!editor().busy) updateEditor({ sampleText });
    },
    changeCommentRuleDisclosure(id, open) {
      const sections = new Set(editor().openSections);
      if (open) sections.add(id); else sections.delete(id);
      if (open === editor().openSections?.includes(id) && !editor().focusRuleId) return;
      updateEditor({ openSections: [...sections], focusRuleId: null });
    },
    addCommentRule() {
      return editRules(rules => {
        if (rules.length >= 20) throw new Error("규칙은 최대 20개까지 추가할 수 있어요.");
        let number = 1;
        while (rules.some(rule => rule.id === `rule-${number}`)) number++;
        return { index: rules.length, order: [...rules.keys(), null], rules: [...rules, { id: `rule-${number}`, name: "새 규칙", enabled: false,
          pattern: "(?<actor>.+)", flags: "s", titleTemplate: "${actor}", descriptionTemplate: "" }] };
      });
    },
    removeCommentRule(index) {
      return editRules(rules => Number.isInteger(index) && index >= 0 && index < rules.length
        ? { rules: rules.toSpliced(index, 1), order: [...rules.keys()].toSpliced(index, 1), index: Math.max(0, Math.min(index, rules.length - 2)) } : null);
    },
    moveCommentRule(index, direction) {
      return editRules(rules => {
        const next = index + direction;
        return Number.isInteger(index) && [-1, 1].includes(direction) && index >= 0 && index < rules.length && next >= 0 && next < rules.length
          ? { rules: rules.toSpliced(index, 1).toSpliced(next, 0, rules[index]), order: [...rules.keys()].toSpliced(index, 1).toSpliced(next, 0, index), index: next } : null;
      });
    },
    toggleCommentRuleEditor() {
      if (editor().busy) return;
      updateEditor({ rules: pinnedRules(), isOpen: !editor().isOpen });
    },
    previewCommentRules() {
      return runRuleAction(async () => {
        const draft = currentDraft();
        const { result } = await api.previewCommentRules({ rules: draft.rules, text: draft.sampleText });
        updateEditor({ preview: result, previewed: true });
      });
    },
    saveCommentRules() {
      return runRuleAction(async () => {
        const snapshot = await api.updateSettings({ notificationRules: currentDraft().rules });
        store.applyServerSnapshot(snapshot);
        updateEditor({ rules: snapshot.settings.notificationRules, fieldEdits: {}, revision: editor().revision + 1, message: "규칙을 저장했어요.", previewed: false });
      });
    },
    loadDefaultCommentRules() {
      return runRuleAction(async () => {
        const { rules } = await api.previewCommentRules({ text: "" });
        updateEditor({ rules, fieldEdits: {}, revision: editor().revision + 1, previewed: false, focusRuleId: null, openSections: [], message: "기본 규칙을 불러왔어요. 저장하면 적용됩니다." });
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
