/**
 * The assistant's settings and keys, kept by the main process in the user
 * data folder (never in a project file):
 *
 * - assistant-settings.json: the providers (kind, name, base URL and the
 *   ticked models, with what each model's list entry said about effort),
 *   the active model, the hosts the user consented to, the two "what is
 *   sent" switches, and whether the basic tool set is used;
 * - assistant-keys.bin: each provider's key, encrypted by the operating
 *   system's key store (Electron's safeStorage), together with the host it
 *   was given for. A key is used for its provider and that host only, and
 *   removed when the provider's host changes or the provider is removed.
 *
 * Settings of the one-provider form (before issue #240: `provider`,
 * `baseUrl`, `model`, `consentHost` and assistant-key.bin) open as the
 * first provider, with its key; the old key file is removed the first
 * time the keys are written. Values that are not valid are dropped
 * without an error.
 *
 * Without a key store (safeStorage unavailable, or on Linux its plain-text
 * fallback "basic_text") the keys are kept in this process's memory for
 * the session only, as decided (DECISIONS.md, 2026-12-21). The page never
 * gets a key: `view()` says only whether one is set.
 */
import fs from "node:fs";
import path from "node:path";
import type {
  AssistantEffort,
  AssistantModelView,
  AssistantProviderKind,
  AssistantProviderView,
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

/** A ticked model, with what the provider's model list said about it. */
export interface StoredModel {
  id: string;
  name: string;
  /** The effort levels the model takes (from the list; [] when unknown). */
  efforts: AssistantEffort[];
  /** The list says the model thinks (Anthropic: capabilities.thinking): room for it in max_tokens. */
  thinking: boolean;
  /** The largest max_tokens the model takes, from the list (null: unknown). */
  maxTokens: number | null;
  /** The level the user chose (null: the model's default, nothing sent). */
  effort: AssistantEffort | null;
}

interface StoredProvider {
  id: string;
  kind: AssistantProviderKind;
  name: string;
  baseUrl: string;
  models: StoredModel[];
}

interface StoredSettings {
  version: 2;
  providers: StoredProvider[];
  active: { providerId: string; model: string } | null;
  consentHosts: string[];
  sendProjectInfo: boolean;
  sendSheetImage: boolean;
  basicTools: boolean;
}

const DEFAULTS: StoredSettings = {
  version: 2,
  providers: [],
  active: null,
  consentHosts: [],
  sendProjectInfo: false,
  sendSheetImage: false,
  basicTools: false,
};

export const SETTINGS_FILE = "assistant-settings.json";
/** Every provider's key, encrypted (issue #240). */
export const KEYS_FILE = "assistant-keys.bin";
/** The one key of the one-provider settings; read once, removed when the keys are next written. */
export const LEGACY_KEY_FILE = "assistant-key.bin";
/** The id given to the provider read from one-provider settings. */
export const LEGACY_PROVIDER_ID = "p1";

const PROVIDERS: readonly AssistantProviderKind[] = ["anthropic", "openai-compatible"];
const isProvider = (v: unknown): v is AssistantProviderKind => PROVIDERS.includes(v as AssistantProviderKind);
export const EFFORTS: readonly AssistantEffort[] = ["low", "medium", "high"];
const isEffort = (v: unknown): v is AssistantEffort => EFFORTS.includes(v as AssistantEffort);
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const MAX_URL = 2048;
export const MAX_MODEL = 200;
const MAX_NAME = 80;
const MAX_KEY = 1000;
const MAX_PROVIDERS = 20;
const MAX_MODELS = 100;
const PROVIDER_ID = /^[a-z0-9]{1,16}$/;

/** The longest answer asked for, in tokens, without thinking (the Anthropic API requires a limit). */
export const DEFAULT_MAX_TOKENS = 8192;
/**
 * The limit for a model that thinks: thinking counts toward max_tokens, so
 * it needs room for both (the provider's guidance; capped by the model's
 * own limit from its list entry).
 */
export const THINKING_MAX_TOKENS = 32000;

export const defaultProviderName = (kind: AssistantProviderKind) => (kind === "anthropic" ? "Anthropic" : "OpenAI-compatible");

const str = (v: unknown, max: number) => (typeof v === "string" && v.length <= max && !CONTROL.test(v) ? v : "");

function normalizeModel(raw: unknown): StoredModel | null {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const id = str(r.id, MAX_MODEL).trim();
  if (!id) return null;
  const efforts = Array.isArray(r.efforts) ? EFFORTS.filter((e) => (r.efforts as unknown[]).includes(e)) : [];
  return {
    id,
    name: str(r.name, MAX_MODEL).trim() || id,
    efforts,
    thinking: r.thinking === true,
    maxTokens: typeof r.maxTokens === "number" && Number.isInteger(r.maxTokens) && r.maxTokens > 0 ? r.maxTokens : null,
    effort: isEffort(r.effort) && efforts.includes(r.effort) ? r.effort : null,
  };
}

function uniqueBy<T>(items: T[], key: (t: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((t) => (seen.has(key(t)) ? false : (seen.add(key(t)), true)));
}

/** A model typed by hand (or from one-provider settings): nothing known about it. */
const plainModel = (id: string): StoredModel => ({ id, name: id, efforts: [], thinking: false, maxTokens: null, effort: null });

/** Read the stored settings, dropping any value that is not valid; the one-provider form becomes the first provider. */
export function normalizeSettings(raw: unknown): StoredSettings {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const switches = {
    sendProjectInfo: r.sendProjectInfo === true,
    sendSheetImage: r.sendSheetImage === true,
    basicTools: r.basicTools === true,
  };
  if (!Array.isArray(r.providers)) {
    // The one-provider settings of phase 3 (issue #227).
    if (!isProvider(r.provider)) return { ...DEFAULTS, ...switches };
    const baseUrl = r.provider === "anthropic" ? "" : str(r.baseUrl, MAX_URL);
    const model = str(r.model, MAX_MODEL).trim();
    const provider: StoredProvider = {
      id: LEGACY_PROVIDER_ID,
      kind: r.provider,
      name: defaultProviderName(r.provider),
      baseUrl,
      models: model ? [plainModel(model)] : [],
    };
    const consent = typeof r.consentHost === "string" && r.consentHost && !CONTROL.test(r.consentHost) ? [r.consentHost] : [];
    return {
      ...DEFAULTS,
      ...switches,
      providers: [provider],
      active: model ? { providerId: provider.id, model } : null,
      consentHosts: consent,
    };
  }
  const providers = uniqueBy(
    r.providers
      .map((p): StoredProvider | null => {
        const q = (p && typeof p === "object" ? p : {}) as Record<string, unknown>;
        if (!isProvider(q.kind) || typeof q.id !== "string" || !PROVIDER_ID.test(q.id)) return null;
        const models = Array.isArray(q.models)
          ? uniqueBy(q.models.map(normalizeModel).filter((m): m is StoredModel => !!m), (m) => m.id).slice(0, MAX_MODELS)
          : [];
        return {
          id: q.id,
          kind: q.kind,
          name: str(q.name, MAX_NAME).trim() || defaultProviderName(q.kind),
          baseUrl: q.kind === "anthropic" ? "" : str(q.baseUrl, MAX_URL),
          models,
        };
      })
      .filter((p): p is StoredProvider => !!p),
    (p) => p.id,
  ).slice(0, MAX_PROVIDERS);
  const a = (r.active && typeof r.active === "object" ? r.active : {}) as Record<string, unknown>;
  const activeProvider = providers.find((p) => p.id === a.providerId);
  const active =
    activeProvider && typeof a.model === "string" && activeProvider.models.some((m) => m.id === a.model)
      ? { providerId: activeProvider.id, model: a.model }
      : null;
  const consentHosts = Array.isArray(r.consentHosts)
    ? uniqueBy(r.consentHosts.filter((h): h is string => typeof h === "string" && !!h && h.length <= MAX_URL && !CONTROL.test(h)), (h) => h)
    : [];
  return { version: 2, providers, active, consentHosts, ...switches };
}

/** A provider's host, or null when its base URL is not valid. */
function hostOf(p: { kind: AssistantProviderKind; baseUrl: string }): string | null {
  const endpoint = resolveEndpoint(p.kind, p.baseUrl);
  return endpoint.ok ? endpoint.host : null;
}

/** The first ticked model, the fallback when the active one is gone. */
function firstModel(providers: StoredProvider[]): StoredSettings["active"] {
  const p = providers.find((q) => q.models.length > 0);
  return p ? { providerId: p.id, model: p.models[0].id } : null;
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

/** What the model list said about a model, kept for the session (see `rememberModels`). */
export type ListedModel = Omit<StoredModel, "effort">;

type KeyMap = Record<string, { host: string; key: string }>;

const SAVE_FAILED = "The settings could not be saved: the app's settings folder cannot be written.";

export class AssistantSettingsStore {
  /** The keys while there is no key store: in memory, for this session only. */
  private sessionKeys: KeyMap | null = null;
  /** The last model list fetched for each provider (its host with it), for this session. */
  private listed = new Map<string, { host: string; models: Map<string, ListedModel> }>();

  constructor(
    /** The user data folder (asked when needed: Electron knows it once the app is ready). */
    private readonly dir: () => string,
    private readonly safeStorage: () => SafeStorageLike,
    private readonly platform: NodeJS.Platform = process.platform,
    /** A new provider's id (random by default; fixed in tests). */
    private readonly newId: () => string = () => `p${Math.random().toString(36).slice(2, 10)}`,
  ) {}

  private file(name: string) {
    return path.join(this.dir(), name);
  }

  private load(): StoredSettings {
    try {
      return normalizeSettings(JSON.parse(fs.readFileSync(this.file(SETTINGS_FILE), "utf8")));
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

  private readKeys(): KeyMap {
    if (this.sessionKeys) return this.sessionKeys;
    if (this.keyStorage() !== "encrypted") return {};
    const decrypt = (name: string): unknown => {
      try {
        return JSON.parse(this.safeStorage().decryptString(fs.readFileSync(this.file(name)))) as unknown;
      } catch {
        return undefined;
      }
    };
    const valid = (v: unknown): v is { host: string; key: string } => {
      const e = (v ?? {}) as { host?: unknown; key?: unknown };
      return typeof e.host === "string" && !!e.host && typeof e.key === "string" && !!e.key;
    };
    if (fs.existsSync(this.file(KEYS_FILE))) {
      const stored = decrypt(KEYS_FILE);
      const out: KeyMap = {};
      if (stored && typeof stored === "object") {
        for (const [id, entry] of Object.entries(stored as Record<string, unknown>)) {
          if (PROVIDER_ID.test(id) && valid(entry)) out[id] = { host: entry.host, key: entry.key };
        }
      }
      return out;
    }
    // The one-provider key file: the key of the provider read from the one-provider settings.
    const legacy = decrypt(LEGACY_KEY_FILE);
    return valid(legacy) ? { [LEGACY_PROVIDER_ID]: { host: legacy.host, key: legacy.key } } : {};
  }

  private writeKeys(keys: KeyMap) {
    if (this.keyStorage() === "encrypted") {
      fs.mkdirSync(this.dir(), { recursive: true });
      if (Object.keys(keys).length) {
        // Written beside the file and moved into place: a crash or a full disk
        // mid-write leaves the keys already saved, and the file never exists
        // with wider permissions.
        const tmp = `${this.file(KEYS_FILE)}.tmp`;
        fs.writeFileSync(tmp, this.safeStorage().encryptString(JSON.stringify(keys)), { mode: 0o600 });
        fs.renameSync(tmp, this.file(KEYS_FILE));
      } else this.remove(KEYS_FILE);
      this.remove(LEGACY_KEY_FILE);
      this.sessionKeys = null;
    } else {
      // The key store cannot be read now (a locked or missing keyring at this
      // launch): the encrypted file of an earlier launch is left as it is, for
      // the launch that can read it again.
      this.sessionKeys = keys;
    }
  }

  private remove(name: string) {
    try {
      fs.rmSync(this.file(name), { force: true });
    } catch {
      // Nothing to remove, or the folder is gone.
    }
  }

  /** The key of provider `id` for `host`, or null (a key is never used for another host). */
  private key(id: string, host: string | null, keys = this.readKeys()): string | null {
    const entry = keys[id];
    return host && entry && entry.host === host ? entry.key : null;
  }

  private providerView(p: StoredProvider, s: StoredSettings, keys: KeyMap): AssistantProviderView {
    const host = hostOf(p);
    return {
      id: p.id,
      kind: p.kind,
      name: p.name,
      baseUrl: p.baseUrl,
      host,
      hasKey: this.key(p.id, host, keys) !== null,
      consentHost: host && s.consentHosts.includes(host) ? host : null,
      models: p.models.map((m): AssistantModelView => ({ id: m.id, name: m.name, efforts: [...m.efforts], effort: m.effort })),
    };
  }

  /** The settings as the page may see them (no key). */
  view(): AssistantSettingsView {
    const s = this.load();
    const keys = this.readKeys();
    const providers = s.providers.map((p) => this.providerView(p, s, keys));
    // The active choice; without one, the first provider (to say where requests would go).
    const active = providers.find((p) => p.id === s.active?.providerId) ?? providers[0] ?? null;
    return {
      providers,
      activeProviderId: active?.id ?? null,
      provider: active?.kind ?? null,
      baseUrl: active?.baseUrl ?? "",
      model: s.active && active?.id === s.active.providerId ? s.active.model : "",
      host: active?.host ?? null,
      hasKey: active?.hasKey ?? false,
      keyStorage: this.keyStorage(),
      consentHost: active?.consentHost ?? null,
      sendProjectInfo: s.sendProjectInfo,
      sendSheetImage: s.sendSheetImage,
      basicTools: s.basicTools,
    };
  }

  /** Save what the settings screen sends (untrusted: checked here). */
  save(raw: unknown): AssistantSettingsResult {
    const fail = (error: string): AssistantSettingsResult => ({ ok: false, error, settings: this.view() });
    const u = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    if (!Array.isArray(u.providers)) return fail("The settings were not valid, so nothing was saved.");
    if (u.providers.length > MAX_PROVIDERS) return fail(`Set up at most ${MAX_PROVIDERS} providers.`);
    const before = this.load();
    const keysBefore = this.readKeys();
    const keys: KeyMap = {};
    const providers: StoredProvider[] = [];
    for (const [i, rawProvider] of u.providers.entries()) {
      const q = (rawProvider && typeof rawProvider === "object" ? rawProvider : {}) as Record<string, unknown>;
      const label = `Provider ${i + 1}`;
      if (!isProvider(q.kind)) return fail(`${label}: choose a provider.`);
      const old = typeof q.id === "string" ? before.providers.find((p) => p.id === q.id) : undefined;
      const name = typeof q.name === "string" ? q.name.trim() : "";
      if (name.length > MAX_NAME || CONTROL.test(name)) return fail(`${label}: the name is too long or has invalid characters.`);
      const baseUrl = q.kind === "anthropic" ? "" : typeof q.baseUrl === "string" ? q.baseUrl.trim() : "";
      if (baseUrl.length > MAX_URL || CONTROL.test(baseUrl)) return fail(`${label}: the base URL is too long or has invalid characters.`);
      const endpoint = resolveEndpoint(q.kind, baseUrl);
      if (!endpoint.ok) return fail(`${name || label}: ${endpoint.error}`);
      const key = typeof q.key === "string" ? q.key.trim() : "";
      if (key && (key.length > MAX_KEY || /\s/.test(key) || CONTROL.test(key))) {
        return fail(`${name || label}: the key cannot contain spaces or line breaks; paste it again.`);
      }
      const ids = Array.isArray(q.models) ? q.models : [];
      if (ids.length > MAX_MODELS) return fail(`${name || label}: tick at most ${MAX_MODELS} models.`);
      const id = old?.id ?? this.freshId(providers, before);
      const listed = this.listed.get(id);
      const models: StoredModel[] = [];
      for (const rawId of ids) {
        const modelId = typeof rawId === "string" ? rawId.trim() : "";
        if (!modelId || modelId.length > MAX_MODEL || CONTROL.test(modelId)) {
          return fail(`${name || label}: a model name is empty, too long or has invalid characters.`);
        }
        if (models.some((m) => m.id === modelId)) continue;
        // What is known about the model: from this session's list of the same host, else as stored before.
        const fromList = listed && listed.host === endpoint.host ? listed.models.get(modelId) : undefined;
        const kept = old && hostOf(old) === endpoint.host ? old.models.find((m) => m.id === modelId) : undefined;
        const info: ListedModel = fromList ?? kept ?? plainModel(modelId);
        const effort = kept?.effort && info.efforts.includes(kept.effort) ? kept.effort : null;
        models.push({ ...info, effort });
      }
      providers.push({ id, kind: q.kind, name: name || defaultProviderName(q.kind), baseUrl, models });
      // A key stays with its provider and host: a new host drops it.
      if (key) keys[id] = { host: endpoint.host, key };
      else {
        const kept = this.key(id, endpoint.host, keysBefore);
        if (old && kept) keys[id] = { host: endpoint.host, key: kept };
      }
    }
    const hosts = new Set(providers.map((p) => hostOf(p)).filter((h): h is string => !!h));
    const consentHosts = Array.isArray(u.consentHosts)
      ? uniqueBy(u.consentHosts.filter((h): h is string => typeof h === "string" && hosts.has(h)), (h) => h)
      : [];
    const activeProvider = providers.find((p) => p.id === before.active?.providerId);
    const active =
      before.active && activeProvider?.models.some((m) => m.id === before.active!.model) ? before.active : firstModel(providers);
    // A folder that cannot be written or a key store that refuses: an answer, not a rejected call.
    try {
      this.writeKeys(keys);
      this.write({
        version: 2,
        providers,
        active,
        consentHosts,
        sendProjectInfo: u.sendProjectInfo === true,
        sendSheetImage: u.sendSheetImage === true,
        basicTools: u.basicTools === true,
      });
    } catch {
      try {
        this.writeKeys(keysBefore);
      } catch {
        // The same fault: the settings on the disk are the ones from before.
      }
      return fail(SAVE_FAILED);
    }
    return { ok: true, settings: this.view() };
  }

  private freshId(taken: StoredProvider[], before: StoredSettings): string {
    for (;;) {
      const id = this.newId();
      if (PROVIDER_ID.test(id) && !taken.some((p) => p.id === id) && !before.providers.some((p) => p.id === id)) return id;
    }
  }

  /** Remove the key of one provider. */
  removeKey(providerId: unknown): AssistantSettingsView {
    const keys = { ...this.readKeys() };
    if (typeof providerId === "string" && keys[providerId]) {
      delete keys[providerId];
      try {
        this.writeKeys(keys);
      } catch {
        // The folder cannot be written: the view shows the key as still there.
      }
    }
    return this.view();
  }

  /** Pick the active model (one of the ticked ones) and, optionally, its effort. */
  select(raw: unknown): AssistantSettingsResult {
    const fail = (error: string): AssistantSettingsResult => ({ ok: false, error, settings: this.view() });
    const u = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const s = this.load();
    const provider = s.providers.find((p) => p.id === u.providerId);
    const model = provider?.models.find((m) => m.id === u.model);
    if (!provider || !model) return fail("That model is not in the list. Tick it in File › AI assistant.");
    if (u.effort !== undefined) {
      if (u.effort !== null && !(isEffort(u.effort) && model.efforts.includes(u.effort))) {
        return fail(`${model.name} does not take that effort level.`);
      }
      model.effort = u.effort;
    }
    try {
      this.write({ ...s, active: { providerId: provider.id, model: model.id } });
    } catch {
      return fail(SAVE_FAILED);
    }
    return { ok: true, settings: this.view() };
  }

  /** What a model-list request needs: a saved provider, a consent for its host and, for Anthropic, its key. */
  listConfig(providerId: unknown): { ok: true; kind: AssistantProviderKind; config: ProviderConfig } | { ok: false; error: string } {
    const s = this.load();
    const p = s.providers.find((q) => q.id === providerId);
    if (!p) return { ok: false, error: "Save the provider first." };
    const endpoint = resolveEndpoint(p.kind, p.baseUrl);
    if (!endpoint.ok) return { ok: false, error: endpoint.error };
    if (!s.consentHosts.includes(endpoint.host)) return { ok: false, error: `Allow sending to ${endpoint.host} first.` };
    const key = this.key(p.id, endpoint.host);
    if (p.kind === "anthropic" && !key) return { ok: false, error: `Enter a key for ${endpoint.host} first.` };
    return { ok: true, kind: p.kind, config: { baseUrl: endpoint.baseUrl, host: endpoint.host, model: "", key } };
  }

  /** Keep a fetched list for this session: saving ticks takes each model's capabilities from it. */
  rememberModels(providerId: string, host: string, models: ListedModel[]) {
    this.listed.set(providerId, { host, models: new Map(models.map((m) => [m.id, m])) });
  }

  /** What a request needs, or why there may be none: a provider, a model, a consent naming its host, and a key where one is needed. */
  requestConfig(): RequestConfig {
    const s = this.load();
    if (!s.providers.length) return { ok: false, error: "Set up a provider in the AI assistant settings first." };
    const p = s.providers.find((q) => q.id === s.active?.providerId);
    const model = p?.models.find((m) => m.id === s.active?.model);
    if (!p || !model) return { ok: false, error: "Tick a model in the AI assistant settings first." };
    const endpoint = resolveEndpoint(p.kind, p.baseUrl);
    if (!endpoint.ok) return { ok: false, error: endpoint.error };
    if (!s.consentHosts.includes(endpoint.host)) {
      return { ok: false, error: `Allow sending to ${endpoint.host} in the AI assistant settings first.` };
    }
    const key = this.key(p.id, endpoint.host);
    if (p.kind === "anthropic" && !key) {
      return { ok: false, error: `Enter a key for ${endpoint.host} in the AI assistant settings first.` };
    }
    const effort = model.effort && model.efforts.includes(model.effort) ? model.effort : undefined;
    const maxTokens = model.thinking ? Math.min(model.maxTokens ?? THINKING_MAX_TOKENS, THINKING_MAX_TOKENS) : Math.min(model.maxTokens ?? DEFAULT_MAX_TOKENS, DEFAULT_MAX_TOKENS);
    return {
      ok: true,
      provider: p.kind,
      config: { baseUrl: endpoint.baseUrl, host: endpoint.host, model: model.id, key, ...(effort ? { effort } : {}), maxTokens },
      sendSheetImage: s.sendSheetImage,
    };
  }
}
