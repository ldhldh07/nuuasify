"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { defaultNotificationRules, validateNotificationRules } = require("../services/notification-rules.cjs");

const DEFAULT_SETTINGS = Object.freeze({
  keepWindowOnBlur: false,
  markAsReadOnOpen: true,
  showUnreadCount: true,
  desktopNotifications: false,
  unreadOnly: true,
  hideOwnActivity: true,
  notificationRules: defaultNotificationRules(),
});

class AccountStore {
  constructor(directory, encryption) {
    this.directory = directory;
    this.file = path.join(directory, "accounts.json");
    this.encryption = encryption;
    this.sessionAccounts = new Map();
    this.data = fs.existsSync(this.file)
      ? JSON.parse(fs.readFileSync(this.file, "utf8"))
      : { accounts: [], settings: { ...DEFAULT_SETTINGS } };
    this.data.settings = { ...DEFAULT_SETTINGS, ...this.data.settings };
    const defaults = defaultNotificationRules();
    this.data.settings.notificationRules = this.data.settings.notificationRules.map(rule => {
      const current = defaults.find(entry => entry.id === rule.id);
      const previous = current && { ...current, titleTemplate: current.titleTemplate.replace("${actor}님이", "${actor} 님이") };
      return previous && Object.entries(previous).every(([key, value]) => rule[key] === value)
        ? { ...rule, titleTemplate: current.titleTemplate } : rule;
    });
  }

  accounts() {
    return [
      ...this.data.accounts.map(({ encryptedToken, ...account }) => ({ ...account, storage: "keychain" })),
      ...[...this.sessionAccounts.values()].map(({ token, ...account }) => ({ ...account, storage: "session" })),
    ];
  }

  credentials(id) {
    const session = this.sessionAccounts.get(id);
    if (session) return { ...session };
    const account = this.data.accounts.find((entry) => entry.id === id);
    if (!account) throw new Error("계정을 찾을 수 없어요.");
    return {
      ...account,
      token: this.encryption.decryptString(
        Buffer.from(account.encryptedToken, "base64"),
      ),
    };
  }

  add(input, profile) {
    const storage = input.storage ?? "keychain";
    if (!["keychain", "session"].includes(storage)) throw new Error("토큰 저장 방식을 선택해 주세요.");
    if (storage === "keychain" && !this.encryption.isEncryptionAvailable())
      throw new Error("안전한 저장소를 사용할 수 없어요. ‘종료할 때까지 사용’을 선택할 수 있어요.");
    if (
      this.accounts().some(
        (account) =>
          account.provider === input.provider &&
          account.baseUrl === input.baseUrl &&
          account.userId === profile.userId,
      )
    ) {
      throw new Error("이미 연결한 계정이에요.");
    }
    const account = {
      id: randomUUID(),
      provider: input.provider,
      baseUrl: input.baseUrl,
      username: input.username,
      ...profile,
    };
    if (storage === "session") {
      this.sessionAccounts.set(account.id, { ...account, token: input.token });
      return account.id;
    }
    account.encryptedToken = this.encryption
        .encryptString(input.token)
        .toString("base64");
    this.data.accounts.push(account);
    try {
      this.save();
    } catch (error) {
      this.data.accounts.pop();
      throw error;
    }
    return account.id;
  }

  remove(id) {
    if (this.sessionAccounts.delete(id)) return;
    const previous = this.data.accounts;
    this.data.accounts = previous.filter((account) => account.id !== id);
    try {
      this.save();
    } catch (error) {
      this.data.accounts = previous;
      throw error;
    }
  }

  updateProfile(id, profile) {
    const session = this.sessionAccounts.get(id);
    if (session) { Object.assign(session, profile); return; }
    const account = this.data.accounts.find((entry) => entry.id === id);
    if (account) {
      Object.assign(account, profile);
      this.save();
    }
  }

  settings() {
    return { ...this.data.settings, notificationRules: this.data.settings.notificationRules.map(rule => ({ ...rule })) };
  }

  updateSettings(patch) {
    const previous = this.data.settings;
    const settings = { ...previous };
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      if (typeof patch[key] === "boolean") settings[key] = patch[key];
    }
    if (Object.hasOwn(patch, "notificationRules")) settings.notificationRules = validateNotificationRules(patch.notificationRules);
    this.data.settings = settings;
    try {
      this.save();
    } catch (error) {
      this.data.settings = previous;
      throw error;
    }
    return this.settings();
  }

  save() {
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const temporary = `${this.file}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(this.data), { mode: 0o600 });
    fs.renameSync(temporary, this.file);
  }
}

module.exports = { AccountStore, DEFAULT_SETTINGS };
