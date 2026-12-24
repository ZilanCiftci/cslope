/**
 * File › Assistant settings: the experimental assistant's providers (several,
 * each with its own key), the models of each that appear in the panel's
 * selector, what is sent, and the consent that names a host. The main
 * process keeps all of it (electron/assistant); the page sees whether a
 * key is set, never the key. A provider's model list is fetched by the
 * main process from that provider's host, once the user allowed sending
 * there; when it cannot be fetched, a model's name can be typed.
 */
import { useEffect, useId, useState, type ReactNode } from "react";
import { ModalFrame } from "../../components/ui/ModalFrame";
import { ExperimentalBadge } from "../../components/ui/ExperimentalBadge";
import { RecordTable } from "../../components/ui/RecordTable";
import { consentText } from "./consent";
import { EXPERIMENTAL_NOTE } from "./consent";
import { assistantTransport, useAssistantStore } from "./conversation";
import { resolveEndpoint } from "./endpoint";
import type { AssistantProviderKind, AssistantSettingsUpdate, AssistantSettingsView } from "./protocol";

/** The decided sentence for a system without a key store (DECISIONS.md, 2026-12-21). */
export const SESSION_KEY_NOTE = "This system has no key store, so the key is kept only until cSlope closes.";

const KIND_LABEL: Record<AssistantProviderKind, string> = { anthropic: "Anthropic", "openai-compatible": "OpenAI-compatible" };
const KIND_TITLE: Record<AssistantProviderKind, string> = {
  anthropic: "The Anthropic API, with a key of your own",
  "openai-compatible":
    "An endpoint that speaks the OpenAI chat completions format, at a base URL you give; also a model server on this computer",
};

interface ListedOption {
  id: string;
  name: string;
}

interface DraftProvider {
  /** React's key for the row (a provider added here has no id yet). */
  rowKey: string;
  id: string | null;
  kind: AssistantProviderKind;
  name: string;
  baseUrl: string;
  /** A key typed here, not saved yet. */
  key: string;
  /** The ticked models' ids, in order. */
  models: string[];
  /** Display names known for models (from the settings and the fetched list). */
  names: Record<string, string>;
  /** The fetched list (null: not fetched in this dialog). */
  listed: ListedOption[] | null;
  listError: string | null;
  /** The model name being typed. */
  typed: string;
}

interface Draft {
  providers: DraftProvider[];
  consentHosts: string[];
  sendProjectInfo: boolean;
  sendSheetImage: boolean;
  basicTools: boolean;
}

let rowCounter = 0;

function draftFrom(s: AssistantSettingsView): Draft {
  return {
    providers: s.providers.map((p) => ({
      rowKey: `r${++rowCounter}`,
      id: p.id,
      kind: p.kind,
      name: p.name,
      baseUrl: p.baseUrl,
      key: "",
      models: p.models.map((m) => m.id),
      names: Object.fromEntries(p.models.map((m) => [m.id, m.name])),
      listed: null,
      listError: null,
      typed: "",
    })),
    consentHosts: [...new Set(s.providers.map((p) => p.consentHost).filter((h): h is string => !!h))],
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

function Hint({ children, alert }: { children: ReactNode; alert?: boolean }) {
  return (
    <p
      className="text-[10px] mt-1"
      role={alert ? "alert" : undefined}
      style={{ color: alert ? "var(--color-vsc-error)" : "var(--color-vsc-text-muted)" }}
    >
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
  // The name is the label alone; the hint is the box's description.
  const id = useId();
  return (
    <div className={`flex items-start gap-2 py-0.5 ${disabled ? "opacity-60" : ""}`}>
      <input
        id={id}
        type="checkbox"
        className="mt-[2px]"
        checked={checked}
        disabled={disabled}
        aria-describedby={hint ? `${id}-hint` : undefined}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="flex flex-col">
        <label htmlFor={id} className={disabled ? undefined : "cursor-pointer"}>
          {label}
        </label>
        {hint && (
          <span id={`${id}-hint`} className="text-[11px]" style={{ color: "var(--color-vsc-text-muted)" }}>
            {hint}
          </span>
        )}
      </span>
    </div>
  );
}

const LABEL_CLASS = "block text-[11px] mb-1";
const MUTED = { color: "var(--color-vsc-text-muted)" } as const;

export function AssistantSettingsDialog({ onClose }: { onClose: () => void }) {
  const [saved, setSaved] = useState<AssistantSettingsView | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [selected, setSelected] = useState(0);
  const [busy, setBusy] = useState(false);
  const [fetching, setFetching] = useState(false);
  /** Fetching a list saved the settings first, and removing a key takes effect at once: there is nothing left to cancel, only to close. */
  const [savedByFetch, setSavedByFetch] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ids = useId();

  useEffect(() => {
    let live = true;
    assistantTransport()
      .getSettings()
      .then((s) => {
        if (!live) return;
        setSaved(s);
        setDraft(draftFrom(s));
        setSelected(Math.max(0, s.providers.findIndex((p) => p.id === s.activeProviderId)));
      })
      .catch((err: unknown) => live && setError(`Unable to read the assistant settings: ${err instanceof Error ? err.message : String(err)}`));
    return () => {
      live = false;
    };
  }, []);

  const set = (patch: Partial<Draft>) => setDraft((d) => (d ? { ...d, ...patch } : d));
  const setProvider = (index: number, patch: Partial<DraftProvider>) =>
    setDraft((d) => (d ? { ...d, providers: d.providers.map((p, i) => (i === index ? { ...p, ...patch } : p)) } : d));

  const current = draft?.providers[selected] ?? null;
  const endpoint = current ? resolveEndpoint(current.kind, current.baseUrl) : null;
  const host = endpoint?.ok ? endpoint.host : null;
  const savedProvider = current?.id ? saved?.providers.find((p) => p.id === current.id) : undefined;
  const hostChanges = !!savedProvider?.host && host !== savedProvider.host;
  const keyIsSet = !!savedProvider?.hasKey && !hostChanges;
  const consented = !!host && !!draft?.consentHosts.includes(host);

  const update = (d: Draft): AssistantSettingsUpdate => ({
    providers: d.providers.map((p) => ({
      id: p.id,
      kind: p.kind,
      name: p.name,
      baseUrl: p.kind === "anthropic" ? "" : p.baseUrl,
      key: p.key || undefined,
      models: p.models,
    })),
    consentHosts: d.consentHosts,
    sendProjectInfo: d.sendProjectInfo,
    sendSheetImage: d.sendSheetImage,
    basicTools: d.basicTools,
  });

  /** Save the draft; the saved providers' ids go back into it (a new one gets its id here). */
  const persist = async (): Promise<AssistantSettingsView | null> => {
    if (!draft) return null;
    // A turn keeps the model, provider and tool set it began with.
    if (useAssistantStore.getState().running) {
      setError("Wait until the assistant's answer is complete, then save.");
      return null;
    }
    setError(null);
    // The rows can change while the save and a fetch are under way: a row is found again by its key.
    const sentKeys = draft.providers.map((p) => p.rowKey);
    try {
      const result = await assistantTransport().saveSettings(update(draft));
      setSaved(result.settings);
      if (!result.ok) {
        setError(result.error);
        return null;
      }
      setDraft((d) =>
        d
          ? {
              ...d,
              providers: d.providers.map((p) => {
                const sent = sentKeys.indexOf(p.rowKey);
                return sent < 0 ? p : { ...p, id: result.settings.providers[sent]?.id ?? p.id, key: "" };
              }),
            }
          : d,
      );
      return result.settings;
    } catch (err) {
      setError(`Unable to save the assistant settings: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  };

  const save = async () => {
    setBusy(true);
    const ok = await persist();
    setBusy(false);
    if (ok) onClose();
  };

  /** Save, then fetch the selected provider's models from its host. */
  const fetchModels = async () => {
    if (!current) return;
    const index = selected;
    const rowKey = current.rowKey;
    const patchRow = (change: Partial<typeof current>) =>
      setDraft((d) => (d ? { ...d, providers: d.providers.map((p) => (p.rowKey === rowKey ? { ...p, ...change } : p)) } : d));
    setFetching(true);
    patchRow({ listError: null });
    const settings = await persist();
    if (settings) setSavedByFetch(true);
    const id = settings?.providers[index]?.id;
    if (!id) {
      setFetching(false);
      return;
    }
    try {
      const result = await assistantTransport().fetchModels(id);
      if (result.ok) {
        setDraft((d) => {
          if (!d) return d;
          return {
            ...d,
            providers: d.providers.map((p) =>
              p.rowKey === rowKey
                ? {
                    ...p,
                    listed: result.models.map((m) => ({ id: m.id, name: m.name })),
                    names: { ...p.names, ...Object.fromEntries(result.models.map((m) => [m.id, m.name])) },
                    listError: null,
                  }
                : p,
            ),
          };
        });
      } else patchRow({ listError: result.error });
    } catch (err) {
      patchRow({ listError: `Unable to fetch the models: ${err instanceof Error ? err.message : String(err)}` });
    } finally {
      setFetching(false);
    }
  };

  const removeKey = async () => {
    if (!savedProvider?.host) return;
    // A running turn's next request would be sent without the key.
    if (useAssistantStore.getState().running) {
      setError("Wait until the assistant's answer is complete, then remove the key.");
      return;
    }
    if (!window.confirm(`Remove the key for ${savedProvider.host}?`)) return;
    setError(null);
    try {
      setSaved(await assistantTransport().removeKey(savedProvider.id));
      // The key is removed now, whatever is done with the rest: the button no longer offers to cancel.
      setSavedByFetch(true);
    } catch (err) {
      setError(`Unable to remove the key: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const addProvider = (kind: AssistantProviderKind) => {
    if (!draft) return;
    const p: DraftProvider = {
      rowKey: `r${++rowCounter}`,
      id: null,
      kind,
      name: KIND_LABEL[kind],
      baseUrl: "",
      key: "",
      models: [],
      names: {},
      listed: null,
      listError: null,
      typed: "",
    };
    set({ providers: [...draft.providers, p] });
    setSelected(draft.providers.length);
  };

  const removeProvider = (index: number) => {
    if (!draft) return;
    set({ providers: draft.providers.filter((_, i) => i !== index) });
    setSelected((s) => Math.max(0, s > index ? s - 1 : Math.min(s, draft.providers.length - 2)));
  };

  const toggleModel = (id: string, on: boolean) => {
    if (!current) return;
    const models = on ? (current.models.includes(id) ? current.models : [...current.models, id]) : current.models.filter((m) => m !== id);
    setProvider(selected, { models });
  };

  const addTyped = () => {
    if (!current) return;
    const id = current.typed.trim();
    if (!id) return;
    setProvider(selected, { typed: "", models: current.models.includes(id) ? current.models : [...current.models, id] });
  };

  const setConsent = (on: boolean) => {
    if (!draft || !host) return;
    set({ consentHosts: on ? [...new Set([...draft.consentHosts, host])] : draft.consentHosts.filter((h) => h !== host) });
  };

  // The models shown: the ticked ones not in the fetched list first, then the list.
  const options: ListedOption[] = current
    ? [
        ...current.models.filter((m) => !current.listed?.some((l) => l.id === m)).map((m) => ({ id: m, name: current.names[m] ?? m })),
        ...(current.listed ?? []),
      ]
    : [];
  const canFetch = !!current && !!host && consented && (current.kind !== "anthropic" || keyIsSet || !!current.key.trim());
  const fetchHint = !host
    ? "Enter a valid base URL first."
    : !consented
      ? `Allow sending to ${host} first.`
      : current?.kind === "anthropic" && !keyIsSet && !current.key.trim()
        ? "Enter the key first."
        : `Saves these settings, then asks ${host} for its models`;

  return (
    <ModalFrame
      title="Assistant settings"
      description={
        <>
          Connects the assistant to providers you choose; each key stays on this computer.{" "}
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
            {savedByFetch ? "Close" : "Cancel"}
          </button>
          <button type="button" onClick={() => void save()} disabled={busy || fetching || !draft} className="btn btn-primary">
            {busy ? "Saving" : "Save"}
          </button>
        </>
      }
    >
      {!draft ? (
        <p style={MUTED}>{error ? "" : "Reading the settings."}</p>
      ) : (
        <div className="flex flex-col gap-3">
          <section aria-label="Providers">
            <Heading>Providers</Heading>
            <RecordTable
              mode="records"
              label="Providers"
              rows={draft.providers}
              getRowKey={(p) => p.rowKey}
              selectedRowIndex={current ? selected : null}
              onRowClick={(_p, i) => setSelected(i)}
              emptyText="No providers. Add one to use the assistant."
              columns={[
                { header: "Name", renderCell: (p) => p.name || KIND_LABEL[p.kind] },
                { header: "Kind", widthClassName: "w-36", renderCell: (p) => KIND_LABEL[p.kind] },
                {
                  header: "Models",
                  widthClassName: "w-16",
                  align: "right",
                  renderCell: (p) => <span className="tabular-nums">{p.models.length}</span>,
                },
              ]}
              onRemove={(_p, i) => removeProvider(i)}
              removeLabel={(p) => `Remove ${p.name || KIND_LABEL[p.kind]}`}
              addActions={(["anthropic", "openai-compatible"] as const).map((kind) => ({
                label: `+ Add ${KIND_LABEL[kind]}`,
                title: KIND_TITLE[kind],
                onClick: () => addProvider(kind),
              }))}
            />
          </section>

          {current && (
            <section aria-label={`Provider ${current.name || KIND_LABEL[current.kind]}`} className="flex flex-col gap-2">
              <Heading>{current.name.trim() || KIND_LABEL[current.kind]}</Heading>
              <div className="grid grid-cols-2 gap-x-3 gap-y-2">
                <div className={current.kind === "openai-compatible" ? "" : "col-span-2"}>
                  <label htmlFor={`${ids}-name`} className={LABEL_CLASS} style={MUTED}>
                    Name
                  </label>
                  <input
                    id={`${ids}-name`}
                    type="text"
                    className="w-full"
                    value={current.name}
                    spellCheck={false}
                    onChange={(e) => setProvider(selected, { name: e.target.value })}
                  />
                </div>
                {current.kind === "openai-compatible" ? (
                  <div>
                    <label htmlFor={`${ids}-url`} className={LABEL_CLASS} style={MUTED}>
                      Base URL
                    </label>
                    <input
                      id={`${ids}-url`}
                      type="url"
                      className="w-full"
                      value={current.baseUrl}
                      placeholder="http://localhost:11434/v1"
                      spellCheck={false}
                      onChange={(e) => setProvider(selected, { baseUrl: e.target.value })}
                    />
                  </div>
                ) : null}
                <div className="col-span-2">
                  {current.kind === "openai-compatible" ? (
                    endpoint && !endpoint.ok && current.baseUrl.trim() ? (
                      <Hint alert>{endpoint.error}</Hint>
                    ) : (
                      <Hint>The address before /chat/completions: an https:// service, or http://localhost for a model server on this computer.</Hint>
                    )
                  ) : (
                    <p className="text-[11px]" style={MUTED}>
                      Requests go to {host}.
                    </p>
                  )}
                </div>
              </div>

              <div>
                <div className="flex items-center gap-2 text-[11px]">
                  <span role="status">
                    {keyIsSet ? `A key is set for ${savedProvider?.host}.` : "No key is set."}
                    {hostChanges && savedProvider?.hasKey ? ` The key for ${savedProvider.host} is removed when you save another host.` : ""}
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
                <label htmlFor={`${ids}-key`} className={`${LABEL_CLASS} mt-2`} style={MUTED}>
                  {keyIsSet ? "New key" : "Key"}
                </label>
                <input
                  id={`${ids}-key`}
                  type="password"
                  className="w-full"
                  value={current.key}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={keyIsSet ? "Paste a key to replace the one that is set" : "Paste the key"}
                  onChange={(e) => setProvider(selected, { key: e.target.value })}
                />
                <Hint>
                  {saved?.keyStorage === "session"
                    ? SESSION_KEY_NOTE
                    : "Encrypted by the operating system and kept on this computer; cSlope never shows it again."}
                  {current.kind === "openai-compatible" ? " A model server on this computer may need no key." : ""}
                </Hint>
              </div>

              {/* The consent names a host, so it sits with the provider whose host it is; none to allow until the host is valid. */}
              {host && (
                <Check
                  label={`Allow sending to ${host}`}
                  hint="Asked once for each host; again whenever a provider's host changes."
                  checked={consented}
                  onChange={setConsent}
                />
              )}

              <div role="group" aria-label="Models">
                <div className="flex items-center gap-2 mb-1">
                  <span className="text-[11px] flex-1" style={MUTED}>
                    Models in the assistant's selector
                  </span>
                  <button
                    type="button"
                    className="btn"
                    disabled={!canFetch || fetching || busy}
                    title={fetchHint}
                    onClick={() => void fetchModels()}
                  >
                    {fetching ? "Fetching" : current.listed ? "Refresh" : "Fetch models"}
                  </button>
                </div>
                <div
                  role="list"
                  aria-label="Models of the provider"
                  className="rounded-xs overflow-y-auto px-2 py-1"
                  style={{ border: "1px solid var(--color-vsc-border)", maxHeight: 168 }}
                >
                  {options.length === 0 ? (
                    <p className="text-[11px] py-0.5" style={MUTED}>
                      No models. Fetch the list, or type a model's name below.
                    </p>
                  ) : (
                    options.map((m) => (
                      <div role="listitem" key={m.id}>
                        <label className="flex items-center gap-2 min-h-[22px] cursor-pointer">
                          <input
                            type="checkbox"
                            checked={current.models.includes(m.id)}
                            onChange={(e) => toggleModel(m.id, e.target.checked)}
                          />
                          <span className="truncate">{m.name}</span>
                          {m.name !== m.id && (
                            <span className="text-[10px] truncate" style={MUTED}>
                              {m.id}
                            </span>
                          )}
                        </label>
                      </div>
                    ))
                  )}
                </div>
                {current.listError && <Hint alert>{current.listError}</Hint>}
                <div className="flex items-center gap-2 mt-2">
                  <input
                    type="text"
                    aria-label="Model name"
                    className="flex-1"
                    value={current.typed}
                    spellCheck={false}
                    placeholder="Or type a model's name, as the provider gives it"
                    onChange={(e) => setProvider(selected, { typed: e.target.value })}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        addTyped();
                      }
                    }}
                  />
                  <button type="button" className="btn" disabled={!current.typed.trim()} onClick={addTyped}>
                    Add model
                  </button>
                </div>
              </div>
            </section>
          )}

          <section aria-label="What is sent">
            <Heading>What is sent</Heading>
            <p className="mb-2">{consentText(host ?? "the provider's host")}</p>
            <Check
              label="Send the project information"
              hint="Title, client, project number and the other names in Model properties; not with the basic tool set"
              checked={draft.sendProjectInfo}
              onChange={(sendProjectInfo) => set({ sendProjectInfo })}
            />
            <Check
              label="Send the sheet as an image"
              hint="Only for a model that takes images; not with the basic tool set"
              checked={draft.sendSheetImage}
              onChange={(sendSheetImage) => set({ sendSheetImage })}
            />
          </section>

          <section aria-label="Tool set">
            <Heading>Tool set</Heading>
            <Check
              label="Basic tool set"
              hint="Six tools and a short description of the model, for small models on a model server on this computer"
              checked={draft.basicTools}
              onChange={(basicTools) => set({ basicTools })}
            />
          </section>
        </div>
      )}
    </ModalFrame>
  );
}
