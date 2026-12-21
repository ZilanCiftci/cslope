/**
 * File › AI assistant: the experimental assistant's provider, base URL,
 * model and key, what is sent, and the consent that names the host. The
 * main process keeps all of it (electron/assistant); the page sees whether
 * a key is set, never the key.
 */
import { useEffect, useId, useState, type ReactNode } from "react";
import { ModalFrame } from "../../components/ui/ModalFrame";
import { ExperimentalBadge } from "../../components/ui/ExperimentalBadge";
import { consentText } from "./consent";
import { resolveEndpoint } from "./endpoint";
import { getAssistantSettings, removeAssistantKey, saveAssistantSettings } from "./client";
import type { AssistantProviderKind, AssistantSettingsView } from "./protocol";

const EXPERIMENTAL_NOTE =
  "The assistant is experimental: check every change it makes to the model, and its answers, before you rely on them.";

/** The decided sentence for a system without a key store (DECISIONS.md, 2026-12-21). */
export const SESSION_KEY_NOTE = "This system has no key store, so the key is kept only until cSlope closes.";

const PROVIDERS: { kind: AssistantProviderKind; label: string; title: string }[] = [
  { kind: "anthropic", label: "Anthropic", title: "The Anthropic API, with a key of your own" },
  {
    kind: "openai-compatible",
    label: "OpenAI-compatible",
    title: "An endpoint that speaks the OpenAI chat completions format, at a base URL you give; also a model server on this computer",
  },
];

interface Draft {
  provider: AssistantProviderKind;
  baseUrl: string;
  model: string;
  key: string;
  consent: boolean;
  sendProjectInfo: boolean;
  sendSheetImage: boolean;
  basicTools: boolean;
}

function draftFrom(s: AssistantSettingsView): Draft {
  return {
    provider: s.provider ?? "anthropic",
    baseUrl: s.baseUrl,
    model: s.model,
    key: "",
    consent: !!s.host && s.consentHost === s.host,
    sendProjectInfo: s.sendProjectInfo,
    sendSheetImage: s.sendSheetImage,
    basicTools: s.basicTools,
  };
}

function Heading({ children }: { children: ReactNode }) {
  return (
    <h4 className="text-[10px] font-bold uppercase tracking-[0.08em] mb-1" style={{ color: "var(--color-vsc-text-muted)" }}>
      {children}
    </h4>
  );
}

function Hint({ children }: { children: ReactNode }) {
  return (
    <p className="text-[10px] mt-1" style={{ color: "var(--color-vsc-text-muted)" }}>
      {children}
    </p>
  );
}

function Check({ label, hint, checked, disabled, onChange }: {
  label: string;
  hint?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className={`flex items-start gap-2 py-0.5 ${disabled ? "opacity-60" : "cursor-pointer"}`}>
      <input type="checkbox" className="mt-[2px]" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span className="flex flex-col">
        <span>{label}</span>
        {hint && <span className="text-[11px]" style={{ color: "var(--color-vsc-text-muted)" }}>{hint}</span>}
      </span>
    </label>
  );
}

export function AssistantSettingsDialog({ onClose }: { onClose: () => void }) {
  const [saved, setSaved] = useState<AssistantSettingsView | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ids = useId();

  useEffect(() => {
    let live = true;
    getAssistantSettings()
      .then((s) => {
        if (!live) return;
        setSaved(s);
        setDraft(draftFrom(s));
      })
      .catch((err: unknown) => live && setError(`Unable to read the assistant settings: ${err instanceof Error ? err.message : String(err)}`));
    return () => {
      live = false;
    };
  }, []);

  const set = (patch: Partial<Draft>) => setDraft((d) => (d ? { ...d, ...patch } : d));
  const endpoint = draft ? resolveEndpoint(draft.provider, draft.baseUrl) : null;
  const host = endpoint?.ok ? endpoint.host : null;
  const hostChanges = !!saved?.host && host !== saved.host;
  // A consent counts for the host it names: on another host the box shows
  // whether that host has the recorded consent (unchecked for a new one).
  const changeEndpoint = (provider: AssistantProviderKind, baseUrl: string) => {
    const next = resolveEndpoint(provider, baseUrl);
    const nextHost = next.ok ? next.host : null;
    set({
      provider,
      baseUrl,
      ...(nextHost === host ? {} : { consent: !!nextHost && nextHost === saved?.consentHost }),
    });
  };
  const setProvider = (provider: AssistantProviderKind) => draft && changeEndpoint(provider, draft.baseUrl);
  const setBaseUrl = (baseUrl: string) => draft && changeEndpoint(draft.provider, baseUrl);

  const save = async () => {
    if (!draft) return;
    setBusy(true);
    setError(null);
    try {
      const result = await saveAssistantSettings({
        provider: draft.provider,
        baseUrl: draft.provider === "anthropic" ? "" : draft.baseUrl,
        model: draft.model,
        key: draft.key || undefined,
        consentHost: draft.consent ? host : null,
        sendProjectInfo: draft.sendProjectInfo,
        sendSheetImage: draft.sendSheetImage,
        basicTools: draft.basicTools,
      });
      if (result.ok) {
        onClose();
        return;
      }
      setSaved(result.settings);
      setError(result.error);
    } catch (err) {
      setError(`Unable to save the assistant settings: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const removeKey = async () => {
    if (!saved?.host || !window.confirm(`Remove the key for ${saved.host}?`)) return;
    try {
      setSaved(await removeAssistantKey());
    } catch (err) {
      setError(`Unable to remove the key: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const keyIsSet = !!saved?.hasKey && !hostChanges;

  return (
    <ModalFrame
      title="AI assistant"
      description={
        <>
          Connects the assistant to a provider you choose; the key stays on this computer.
          <ExperimentalBadge title={EXPERIMENTAL_NOTE} />
        </>
      }
      onClose={onClose}
      closeDisabled={busy}
      widthClassName="w-[600px]"
      status={
        error ? (
          <span role="alert" style={{ color: "var(--color-vsc-error)" }}>
            {error}
          </span>
        ) : undefined
      }
      buttons={
        <>
          <button type="button" onClick={onClose} disabled={busy} className="btn">
            Cancel
          </button>
          <button type="button" onClick={() => void save()} disabled={busy || !draft} className="btn btn-primary">
            {busy ? "Saving" : "Save"}
          </button>
        </>
      }
    >
      {!draft ? (
        <p style={{ color: "var(--color-vsc-text-muted)" }}>{error ? "" : "Reading the settings."}</p>
      ) : (
        <div className="flex flex-col gap-3">
          <section aria-label="Provider">
            <Heading>Provider</Heading>
            <div role="group" aria-label="Provider" className="flex gap-1">
              {PROVIDERS.map((p) => (
                <button
                  key={p.kind}
                  type="button"
                  className="btn"
                  title={p.title}
                  aria-pressed={draft.provider === p.kind}
                  onClick={() => setProvider(p.kind)}
                >
                  {p.label}
                </button>
              ))}
            </div>
            <div className="grid grid-cols-2 gap-x-3 gap-y-2 mt-2">
              {draft.provider === "openai-compatible" ? (
                <div className="col-span-2">
                  <label htmlFor={`${ids}-url`} className="block text-[11px] mb-1" style={{ color: "var(--color-vsc-text-muted)" }}>
                    Base URL
                  </label>
                  <input
                    id={`${ids}-url`}
                    type="url"
                    className="w-full"
                    value={draft.baseUrl}
                    placeholder="http://localhost:11434/v1"
                    spellCheck={false}
                    onChange={(e) => setBaseUrl(e.target.value)}
                  />
                  <Hint>
                    {endpoint && !endpoint.ok && draft.baseUrl.trim()
                      ? endpoint.error
                      : "The address before /chat/completions: an https:// service, or http://localhost for a model server on this computer."}
                  </Hint>
                </div>
              ) : (
                <p className="col-span-2 text-[11px]" style={{ color: "var(--color-vsc-text-muted)" }}>
                  Requests go to {host}.
                </p>
              )}
              <div className="col-span-2">
                <label htmlFor={`${ids}-model`} className="block text-[11px] mb-1" style={{ color: "var(--color-vsc-text-muted)" }}>
                  Model
                </label>
                <input
                  id={`${ids}-model`}
                  type="text"
                  className="w-full"
                  value={draft.model}
                  spellCheck={false}
                  onChange={(e) => set({ model: e.target.value })}
                />
                <Hint>The model's name as the provider gives it.</Hint>
              </div>
              <div className="col-span-2">
                <Check
                  label="Basic tool set"
                  hint="Six tools and a short description of the model, for small models on a model server on this computer"
                  checked={draft.basicTools}
                  onChange={(basicTools) => set({ basicTools })}
                />
              </div>
            </div>
          </section>

          <section aria-label="Key">
            <Heading>Key</Heading>
            <div className="flex items-center gap-2 text-[11px]">
              <span role="status">
                {keyIsSet ? `A key is set for ${saved?.host}.` : "No key is set."}
                {hostChanges && saved?.hasKey ? ` The key for ${saved.host} is removed when you save another host.` : ""}
              </span>
              {keyIsSet && (
                <button
                  type="button"
                  onClick={() => void removeKey()}
                  className="cursor-pointer hover:underline"
                  style={{ color: "var(--color-vsc-link)" }}
                >
                  Remove key
                </button>
              )}
            </div>
            <label htmlFor={`${ids}-key`} className="block text-[11px] mt-2 mb-1" style={{ color: "var(--color-vsc-text-muted)" }}>
              {keyIsSet ? "New key" : "Key"}
            </label>
            <input
              id={`${ids}-key`}
              type="password"
              className="w-full"
              value={draft.key}
              autoComplete="off"
              spellCheck={false}
              placeholder={keyIsSet ? "Paste a key to replace the one that is set" : "Paste the key"}
              onChange={(e) => set({ key: e.target.value })}
            />
            <Hint>
              {saved?.keyStorage === "session"
                ? SESSION_KEY_NOTE
                : "Encrypted by the operating system and kept on this computer; cSlope never shows it again."}
              {draft.provider === "openai-compatible" ? " A model server on this computer may need no key." : ""}
            </Hint>
          </section>

          <section aria-label="What is sent">
            <Heading>What is sent</Heading>
            <p className="mb-2">{consentText(host ?? "the host above")}</p>
            <Check
              label="Send the project information"
              hint="Title, client, project number and the other names in Model properties"
              checked={draft.sendProjectInfo}
              onChange={(sendProjectInfo) => set({ sendProjectInfo })}
            />
            <Check
              label="Send the sheet as an image"
              hint="Only for a model that takes images; not with the basic tool set"
              checked={draft.sendSheetImage}
              onChange={(sendSheetImage) => set({ sendSheetImage })}
            />
            <div className="mt-2">
              <Check
                label={host ? `Allow sending to ${host}` : "Allow sending to the host above"}
                hint="Asked again whenever the host changes."
                checked={draft.consent && !!host}
                disabled={!host}
                onChange={(consent) => set({ consent })}
              />
            </div>
          </section>
        </div>
      )}
    </ModalFrame>
  );
}
