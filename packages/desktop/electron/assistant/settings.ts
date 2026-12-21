/**
 * The assistant's settings and key, kept by the main process in the user
 * data folder (never in a project file):
 *
 * - assistant-settings.json: the provider, base URL, model, the host the
 *   user consented to, the two "what is sent" switches, and whether the
 *   basic tool set is used (for small models);
 * - assistant-key.bin: the key, encrypted by the operating system's key
 *   store (Electron's safeStorage), together with the host it was given
 *   for. It is used for that host only, and removed when the host changes.
 *
 * Without a key store (safeStorage unavailable, or on Linux its plain-text
 * fallback "basic_text") the key is kept in this process's memory for the
 * session only, as decided (DECISIONS.md, 2026-12-21). The page never gets
 * the key: `view()` says only whether one is set.
 */
import fs from "node:fs";
import path from "node:path";
import type {
  AssistantProviderKind,
  AssistantSettingsResult,
  AssistantSettingsView,
} from "../../src/features/assistant/protocol";
import { resolveEndpoint } from "../../src/features/assistant/endpoint";
import type { ProviderConfig } from "./provider";

/** The part of Electron's safeStorage used here. */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
  getSelectedStorageBackend?(): string;
}

interface StoredSettings {
  provider: AssistantProviderKind | null;
  baseUrl: string;
  model: string;
  consentHost: string | null;
  sendProjectInfo: boolean;
  sendSheetImage: boolean;
  basicTools: boolean;
}

const DEFAULTS: StoredSettings = {
  provider: null,
  baseUrl: "",
  model: "",
  consentHost: null,
  sendProjectInfo: false,
  sendSheetImage: false,
  basicTools: false,
};

export const SETTINGS_FILE = "assistant-settings.json";
export const KEY_FILE = "assistant-key.bin";

const PROVIDERS: readonly AssistantProviderKind[] = ["anthropic", "openai-compatible"];
const isProvider = (v: unknown): v is AssistantProviderKind => PROVIDERS.includes(v as AssistantProviderKind);
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const MAX_URL = 2048;
const MAX_MODEL = 200;
const MAX_KEY = 1000;

/** Read the stored settings, dropping any value that is not valid. */
function normalize(raw: unknown): StoredSettings {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const str = (v: unknown, max: number) => (typeof v === "string" && v.length <= max && !CONTROL.test(v) ? v : "");
  return {
    provider: isProvider(r.provider) ? r.provider : null,
    baseUrl: str(r.baseUrl, MAX_URL),
    model: str(r.model, MAX_MODEL),
    consentHost: typeof r.consentHost === "string" && r.consentHost ? r.consentHost : null,
    sendProjectInfo: r.sendProjectInfo === true,
    sendSheetImage: r.sendSheetImage === true,
    basicTools: r.basicTools === true,
  };
}

export type RequestConfig =
  | {
      ok: true;
      provider: AssistantProviderKind;
      config: ProviderConfig;
      /** The user turned on sending the sheet as an image: only then may a request carry one. */
      sendSheetImage: boolean;
    }
  | { ok: false; error: string };

export class AssistantSettingsStore {
  /** The key while there is no key store: in memory, for this session only. */
  private sessionKey: { host: string; key: string } | null = null;

  constructor(
    /** The user data folder (asked when needed: Electron knows it once the app is ready). */
    private readonly dir: () => string,
    private readonly safeStorage: () => SafeStorageLike,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  private file(name: string) {
    return path.join(this.dir(), name);
  }

  private load(): StoredSettings {
    try {
      return normalize(JSON.parse(fs.readFileSync(this.file(SETTINGS_FILE), "utf8")));
    } catch {
      return { ...DEFAULTS };
    }
  }

  private write(settings: StoredSettings) {
    fs.mkdirSync(this.dir(), { recursive: true });
    const target = this.file(SETTINGS_FILE);
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(settings, null, 2), "utf8");
    fs.renameSync(tmp, target);
  }

  /** "encrypted" when the operating system has a key store, else "session". */
  keyStorage(): "encrypted" | "session" {
    try {
      const safe = this.safeStorage();
      if (!safe.isEncryptionAvailable()) return "session";
      // Linux without a secret service: safeStorage falls back to a fixed password, which protects nothing.
      if (this.platform === "linux" && safe.getSelectedStorageBackend?.() === "basic_text") return "session";
      return "encrypted";
    } catch {
      return "session";
    }
  }

  /** The key for `host`, or null. */
  private key(host: string | null): string | null {
    if (!host) return null;
    if (this.sessionKey) return this.sessionKey.host === host ? this.sessionKey.key : null;
    if (this.keyStorage() !== "encrypted") return null;
    try {
      const stored = JSON.parse(this.safeStorage().decryptString(fs.readFileSync(this.file(KEY_FILE)))) as unknown;
      const { host: keyHost, key } = (stored ?? {}) as { host?: unknown; key?: unknown };
      return keyHost === host && typeof key === "string" && key ? key : null;
    } catch {
      return null;
    }
  }

  private setKey(host: string, key: string) {
    if (this.keyStorage() === "encrypted") {
      fs.mkdirSync(this.dir(), { recursive: true });
      fs.writeFileSync(this.file(KEY_FILE), this.safeStorage().encryptString(JSON.stringify({ host, key })), { mode: 0o600 });
      this.sessionKey = null;
    } else {
      this.deleteKeyFile();
      this.sessionKey = { host, key };
    }
  }

  private deleteKeyFile() {
    try {
      fs.rmSync(this.file(KEY_FILE), { force: true });
    } catch {
      // Nothing to remove, or the folder is gone.
    }
  }

  private hostOf(s: StoredSettings): string | null {
    if (!s.provider) return null;
    const endpoint = resolveEndpoint(s.provider, s.baseUrl);
    return endpoint.ok ? endpoint.host : null;
  }

  /** The settings as the page may see them (no key). */
  view(): AssistantSettingsView {
    const s = this.load();
    const host = this.hostOf(s);
    return {
      provider: s.provider,
      baseUrl: s.baseUrl,
      model: s.model,
      host,
      hasKey: this.key(host) !== null,
      keyStorage: this.keyStorage(),
      consentHost: s.consentHost,
      sendProjectInfo: s.sendProjectInfo,
      sendSheetImage: s.sendSheetImage,
      basicTools: s.basicTools,
    };
  }

  /** Save what the settings screen sends (untrusted: checked here). */
  save(raw: unknown): AssistantSettingsResult {
    const fail = (error: string): AssistantSettingsResult => ({ ok: false, error, settings: this.view() });
    const u = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    if (!isProvider(u.provider)) return fail("Choose a provider.");
    const baseUrl = u.provider === "anthropic" ? "" : typeof u.baseUrl === "string" ? u.baseUrl.trim() : "";
    if (baseUrl.length > MAX_URL || CONTROL.test(baseUrl)) return fail("The base URL is too long or has invalid characters.");
    const endpoint = resolveEndpoint(u.provider, baseUrl);
    if (!endpoint.ok) return fail(endpoint.error);
    const model = typeof u.model === "string" ? u.model.trim() : "";
    if (!model) return fail("Enter the model name, as the provider names it.");
    if (model.length > MAX_MODEL || CONTROL.test(model)) return fail("The model name is too long or has invalid characters.");
    const key = typeof u.key === "string" ? u.key.trim() : "";
    if (key && (key.length > MAX_KEY || /\s/.test(key) || CONTROL.test(key))) {
      return fail("The key cannot contain spaces or line breaks; paste it again.");
    }

    const before = this.load();
    const hostChanged = this.hostOf(before) !== endpoint.host;
    if (hostChanged) this.removeKey();
    if (key) this.setKey(endpoint.host, key);
    this.write({
      provider: u.provider,
      baseUrl,
      model,
      // A consent counts only for the host it named; a new host needs a new one.
      consentHost: typeof u.consentHost === "string" && u.consentHost === endpoint.host ? endpoint.host : null,
      sendProjectInfo: u.sendProjectInfo === true,
      sendSheetImage: u.sendSheetImage === true,
      basicTools: u.basicTools === true,
    });
    return { ok: true, settings: this.view() };
  }

  removeKey(): AssistantSettingsView {
    this.sessionKey = null;
    this.deleteKeyFile();
    return this.view();
  }

  /** What a request needs, or why there may be none: a provider, a consent naming its host, and a key where one is needed. */
  requestConfig(): RequestConfig {
    const s = this.load();
    if (!s.provider) return { ok: false, error: "Set up a provider in the AI assistant settings first." };
    const endpoint = resolveEndpoint(s.provider, s.baseUrl);
    if (!endpoint.ok) return { ok: false, error: endpoint.error };
    if (!s.model) return { ok: false, error: "Enter the model name in the AI assistant settings first." };
    if (s.consentHost !== endpoint.host) {
      return { ok: false, error: `Allow sending to ${endpoint.host} in the AI assistant settings first.` };
    }
    const key = this.key(endpoint.host);
    if (s.provider === "anthropic" && !key) {
      return { ok: false, error: `Enter a key for ${endpoint.host} in the AI assistant settings first.` };
    }
    return {
      ok: true,
      provider: s.provider,
      config: { baseUrl: endpoint.baseUrl, host: endpoint.host, model: s.model, key },
      sendSheetImage: s.sendSheetImage,
    };
  }
}
