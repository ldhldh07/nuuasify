import { createRequestGate } from "../../shared/request-gate.js";
import { inboxModePatch } from "../../shared/state.js";

export function createAccountDialog({ document, api, store, notify }) {
  const $ = selector => document.querySelector(selector);
  const submissions = createRequestGate();
  const disposers = [];
  function listen(selector, event, listener) {
    const element = $(selector);
    element.addEventListener(event, listener);
    disposers.push(() => element.removeEventListener(event, listener));
  }
  function updateStorageHint() {
    $("#storageHint").textContent = $("#storageInput").value === "session"
      ? "토큰을 파일이나 키체인에 저장하지 않습니다. 앱을 완전히 종료하면 연결이 해제되며, 다시 실행할 때 입력해야 합니다."
      : "이 앱의 암호화 키를 macOS 키체인에 보관합니다.";
  }
  function open() {
    if (!api) return notify("계정 연결은 nuuasify 데스크톱 앱에서 할 수 있어요.");
    $("#accountError").hidden = true;
    $("#accountDialog").showModal();
    api.setDialogOpen(true);
  }
  function closeDialog() {
    $("#accountDialog").close();
    $("#tokenInput").value = "";
    $("#storageInput").value = "keychain";
    updateStorageHint();
    api?.setDialogOpen(false);
  }
  function close() { if (!submissions.isPending("connect")) closeDialog(); }
  async function handleSubmit(event) {
    event.preventDefault();
    if (submissions.isPending("connect")) return;
    return submissions.run("connect", async () => {
      const credentials = Object.fromEntries(new FormData(event.target));
      $("#connectButton").disabled = true;
      $("#connectButton").textContent = "계정 확인 중…";
      $("#accountError").hidden = true;
      try {
        const snapshot = await api.addAccount(credentials);
        store.applyServerSnapshot(snapshot);
        store.update(state => ({ ...inboxModePatch(state, true, { reset: true }),
          demo: null, view: "inbox", products: [], query: "" }));
        closeDialog();
        notify(snapshot.accounts.some(account => account.error) ? "계정을 저장했어요. 연결 상태를 확인해 주세요." : "계정을 연결했어요.");
      } catch (cause) {
        $("#accountError").textContent = cause.message;
        $("#accountError").hidden = false;
      } finally {
        credentials.token = "";
        $("#tokenInput").value = "";
        $("#connectButton").disabled = false;
        $("#connectButton").textContent = "연결하기";
      }
    });
  }
  listen("#closeDialogButton", "click", close);
  listen("#cancelDialogButton", "click", close);
  listen("#accountDialog", "cancel", event => { event.preventDefault(); close(); });
  listen("#storageInput", "change", updateStorageHint);
  listen("#accountForm", "submit", handleSubmit);
  listen("#providerInput", "change", event => {
    const isAtlassian = event.target.value === "atlassian";
    $("#serverField").hidden = isAtlassian;
    $("#serverInput").required = !isAtlassian;
    $("#emailField").hidden = !isAtlassian;
    $("#emailInput").required = isAtlassian;
    $("#tokenHint").textContent = isAtlassian ? "Atlassian 계정의 API 토큰을 입력해 주세요." : "GitLab API 접근 권한이 있는 개인 액세스 토큰을 입력해 주세요.";
  });
  listen("#tokenHelpButton", "click", async () => {
    try {
      const url = $("#providerInput").value === "atlassian"
        ? "https://id.atlassian.com/manage-profile/security/api-tokens"
        : new URL("/-/user_settings/personal_access_tokens", $("#serverInput").value).href;
      await api.openExternal(url);
    } catch (cause) { notify(cause.message); }
  });
  return {
    open, close,
    async remove(id) {
      if (!document.defaultView.confirm("이 계정의 연결을 해제할까요? 저장된 토큰도 삭제됩니다.")) return;
      try { store.applyServerSnapshot(await api.removeAccount(id)); } catch (cause) { notify(cause.message); }
    },
    dispose() { for (const dispose of disposers) dispose(); $("#tokenInput").value = ""; },
  };
}
