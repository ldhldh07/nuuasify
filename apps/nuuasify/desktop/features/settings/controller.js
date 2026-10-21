export function createPreferencesController({ api, store, notify }) {
  return {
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
