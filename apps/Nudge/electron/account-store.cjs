"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const DEFAULT_SETTINGS = Object.freeze({
  keepWindowOnBlur: false,
  markAsReadOnOpen: true,
  showUnreadCount: true,
  desktopNotifications: false,
  unreadOnly: true,
});

class AccountStore {
  constructor(directory, encryption) {
    this.directory = directory;
    this.file = path.join(directory, "accounts.json");
    this.encryption = encryption;
    this.data = fs.existsSync(this.file)
      ? JSON.parse(fs.readFileSync(this.file, "utf8"))
      : { accounts: [], settings: { ...DEFAULT_SETTINGS } };
    this.data.settings = { ...DEFAULT_SETTINGS, ...this.data.settings };
  }

  accounts() {
    return this.data.accounts.map(({ encryptedToken, ...account }) => ({
      ...account,
    }));
  }

  credentials(id) {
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
    if (!this.encryption.isEncryptionAvailable())
      throw new Error("이 기기의 안전한 토큰 저장소를 사용할 수 없어요.");
    if (
      this.data.accounts.some(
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
      encryptedToken: this.encryption
        .encryptString(input.token)
        .toString("base64"),
    };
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
    const account = this.data.accounts.find((entry) => entry.id === id);
    if (account) {
      Object.assign(account, profile);
      this.save();
    }
  }

  settings() {
    return { ...this.data.settings };
  }

  updateSettings(patch) {
    const previous = this.data.settings;
    const settings = { ...previous };
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      if (typeof patch[key] === "boolean") settings[key] = patch[key];
    }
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
