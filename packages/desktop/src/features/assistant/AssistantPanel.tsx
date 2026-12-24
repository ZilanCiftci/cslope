/**
 * The Assistant panel (issue #228): a side panel at the right of the main
 * window, closed when the app starts, in both modes. The user writes, the
 * answer streams in, a call that needs the user's approval (an unlock) is
 * asked in the conversation, and after a turn that changed the model its
 * changes are listed with an Undo link (one undo step per turn). After a
 * run of the analysis, its F is shown from the app's result (never from the
 * model's text). Nothing is
 * sent until a provider is set up and the user allowed sending to its host
 * (File › Assistant settings). Desktop app only.
 */
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useStore } from "zustand";
import { MessageSquarePlus, Settings } from "lucide-react";
import { PanelHeaderRow } from "../../components/SidePanelChrome";
import { ExperimentalBadge } from "../../components/ui/ExperimentalBadge";
import { SECTION_HEADING_TEXT } from "../../components/ui/Section";
import { useAppStore } from "../../store/app-store";
import { fosStatusColor } from "../../utils/fos-color";
import { AssistantSettingsDialog } from "./AssistantSettingsDialog";
import { EXPERIMENTAL_NOTE } from "./consent";
import { ModelSelector } from "./ModelSelector";
import { readiness, useAssistantStore, type ConversationEntry } from "./conversation";

export const ASSISTANT_EXPERIMENTAL_NOTE = EXPERIMENTAL_NOTE;

const MUTED = { color: "var(--color-vsc-text-muted)" } as const;
const ICON_BUTTON =
  "flex items-center justify-center w-6 h-6 shrink-0 rounded-sm hover:bg-(--color-vsc-list-hover) disabled:opacity-50 disabled:hover:bg-transparent";

function ChangeList({ entry }: { entry: Extract<ConversationEntry, { kind: "changes" }> }) {
  // Undo is possible while this turn's step is the latest one.
  useStore(useAppStore.temporal, (s) => s.pastStates[s.pastStates.length - 1]);
  const canUndo = useAssistantStore((s) => s.canUndo);
  const undoTurn = useAssistantStore((s) => s.undoTurn);
  const undoable = canUndo(entry.id);
  return (
    <section
      aria-label="Changes"
      className="rounded px-2 py-1.5"
      style={{ border: "1px solid var(--color-vsc-border)", background: "var(--color-vsc-surface-tint)" }}
    >
      <h4 className={`${SECTION_HEADING_TEXT} mb-1`} style={MUTED}>
        Changes
      </h4>
      <ul className="text-[11px] list-disc pl-4 space-y-0.5" style={entry.undone ? MUTED : undefined}>
        {entry.changes.map((c, i) => (
          <li key={i}>{c}</li>
        ))}
      </ul>
      {entry.hasStep && (
        <div className="mt-1 text-[11px]">
          {entry.undone ? (
            <span role="status" style={MUTED}>
              Undone.
            </span>
          ) : (
            <button
              type="button"
              className={undoable ? "cursor-pointer hover:underline" : "cursor-default"}
              style={{ color: undoable ? "var(--color-vsc-link)" : "var(--color-vsc-text-muted)" }}
              aria-disabled={!undoable}
              title={
                undoable
                  ? "Undo every change of this answer (one undo step)"
                  : entry.severalSteps
                    ? "You edited the model during this answer, so its changes are more than one undo step: take them back with Undo on the toolbar (Ctrl+Z)."
                    : "Later changes come first: take them back with Undo on the toolbar (Ctrl+Z), or undo this one there."
              }
              onClick={() => undoable && undoTurn(entry.id)}
            >
              Undo
            </button>
          )}
        </div>
      )}
    </section>
  );
}

/**
 * The outcome of a run, from the app's result: F as the status bar shows
 * it, or that the run failed (the banner over the canvas has the whole
 * sentence, docs/design-rules.md).
 */
function ResultLine({ entry }: { entry: Extract<ConversationEntry, { kind: "result" }> }) {
  const d = entry.display;
  if (d.kind === "analysis-error") {
    return (
      <p role="alert" style={{ color: "var(--color-vsc-error)" }}>
        Analysis failed.
      </p>
    );
  }
  return (
    <section
      aria-label="Result"
      className="rounded px-2 py-1.5"
      style={{ border: "1px solid var(--color-vsc-border)", background: "var(--color-vsc-surface-tint)" }}
      title="From the result of the analysis in cSlope, not from the assistant's text"
    >
      <h4 className={`${SECTION_HEADING_TEXT} mb-1`} style={MUTED}>
        Result
      </h4>
      <p>
        {d.designValues ? "Over-design factor (design values)" : "Min F"}{" "}
        <strong className="tabular-nums" style={{ color: fosStatusColor(d.fos, d.designValues) }}>
          {d.fos.toFixed(3)}
        </strong>
        <span style={MUTED}> · {d.method}</span>
      </p>
    </section>
  );
}

function Confirmation({ entry, onAnswered }: { entry: Extract<ConversationEntry, { kind: "confirm" }>; onAnswered: () => void }) {
  const answer = useAssistantStore((s) => s.answer);
  // The buttons leave with the answer: the focus they held would fall to the page.
  const answered = entry.answer !== null;
  const wasAnswered = useRef(answered);
  useEffect(() => {
    if (answered && !wasAnswered.current) onAnswered();
    wasAnswered.current = answered;
  }, [answered, onAnswered]);
  const unlock = entry.tool === "unlock";
  const exportPdf = entry.tool === "export_pdf";
  const yes = unlock ? "Unlock" : exportPdf ? "Export" : "Allow";
  const no = unlock ? "Keep locked" : exportPdf ? "Cancel" : "Decline";
  return (
    <section
      aria-label={entry.question}
      className="rounded px-2 py-1.5"
      style={{ border: "1px solid var(--color-vsc-border)", background: "var(--color-vsc-surface-tint)" }}
    >
      <p>{entry.question}</p>
      {entry.reason && (
        <p className="text-[11px] mt-0.5" style={MUTED}>
          The assistant says: {entry.reason}
        </p>
      )}
      {entry.answer === null ? (
        <div className="flex justify-end gap-2 mt-2">
          <button type="button" className="btn" onClick={() => answer(entry.callId, false)}>
            {no}
          </button>
          <button type="button" className="btn btn-primary" onClick={() => answer(entry.callId, true)}>
            {yes}
          </button>
        </div>
      ) : (
        <p role="status" className="text-[11px] mt-1" style={MUTED}>
          {entry.answer === "approved"
            ? unlock
              ? "Unlocked."
              : exportPdf
                ? "Export approved."
                : "Allowed."
            : unlock
              ? "Kept locked."
              : exportPdf
                ? "Canceled."
                : "Declined."}
        </p>
      )}
    </section>
  );
}

function Entry({ entry, onAnswered }: { entry: ConversationEntry; onAnswered: () => void }) {
  switch (entry.kind) {
    case "user":
      return (
        <div className="rounded px-2 py-1.5 whitespace-pre-wrap break-words" style={{ background: "var(--color-vsc-surface-tint-strong)" }}>
          <span className="sr-only">You: </span>
          {entry.text}
        </div>
      );
    case "assistant":
      return (
        <div className="whitespace-pre-wrap break-words">
          <span className="sr-only">Assistant: </span>
          {entry.text}
        </div>
      );
    case "confirm":
      return <Confirmation entry={entry} onAnswered={onAnswered} />;
    case "changes":
      return <ChangeList entry={entry} />;
    case "result":
      return <ResultLine entry={entry} />;
    case "notice":
      return entry.tone === "error" ? (
        <p role="alert" style={{ color: "var(--color-vsc-error)" }}>
          {entry.text}
        </p>
      ) : (
        <p className="text-[11px]" style={MUTED}>
          {entry.text}
        </p>
      );
  }
}

export function AssistantPanel({ onCollapse }: { onCollapse: () => void }) {
  const settings = useAssistantStore((s) => s.settings);
  const entries = useAssistantStore((s) => s.entries);
  const running = useAssistantStore((s) => s.running);
  const send = useAssistantStore((s) => s.send);
  const stop = useAssistantStore((s) => s.stop);
  const clear = useAssistantStore((s) => s.clear);
  const refreshSettings = useAssistantStore((s) => s.refreshSettings);
  const selectModel = useAssistantStore((s) => s.selectModel);
  const [draft, setDraft] = useState("");
  const [selectError, setSelectError] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const logRef = useRef<HTMLDivElement>(null);
  const messageRef = useRef<HTMLTextAreaElement>(null);
  // A question answered: its buttons are gone, so the focus they held goes to the message box (not when the user moved it elsewhere).
  const focusMessage = useCallback(() => {
    if (document.activeElement === document.body) messageRef.current?.focus();
  }, []);
  const ready = readiness(settings);
  const waitingForUser = entries.some((e) => e.kind === "confirm" && e.answer === null);

  useEffect(() => {
    const log = logRef.current;
    if (log) log.scrollTop = log.scrollHeight;
  }, [entries]);

  const submit = () => {
    if (!ready.ok || running || !draft.trim()) return;
    const text = draft;
    setDraft("");
    // Not taken (the settings read again no longer allow sending): the message stays in the box, under the reason.
    void send(text).then((sent) => {
      if (!sent) setDraft((now) => now || text);
    });
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };

  return (
    <div className="h-full flex flex-col text-[12px]" style={{ background: "var(--color-vsc-sidebar)", color: "var(--color-vsc-text)" }}>
      <PanelHeaderRow side="right" label="Assistant" onCollapse={onCollapse}>
        <div className="px-3 py-1.5 flex items-center">
          Assistant
          <span className="normal-case tracking-normal font-normal">
            <ExperimentalBadge title={ASSISTANT_EXPERIMENTAL_NOTE} />
          </span>
        </div>
      </PanelHeaderRow>
      <div className="flex items-center gap-1 pl-3 pr-1 py-0.5" style={{ borderBottom: "1px solid var(--color-vsc-border)" }}>
        <span className="flex-1 min-w-0 truncate text-[10px]" style={MUTED} title={settings?.model ? `Model: ${settings.model}` : undefined}>
          {ready.ok ? `Sends to ${ready.host}` : settings?.host ? `Not sending to ${settings.host}` : "No provider"}
        </span>
        <button
          type="button"
          className={ICON_BUTTON}
          style={MUTED}
          aria-label="New conversation"
          title={
            running
              ? "Wait until the answer is complete, or stop it, before starting a new conversation"
              : "Start a new conversation (the changes stay in the model)"
          }
          // (while an answer runs its change list, with its Undo, would be lost)
          disabled={entries.length === 0 || running}
          onClick={() => clear()}
        >
          <MessageSquarePlus size={13} strokeWidth={1.75} aria-hidden="true" />
        </button>
        <button
          type="button"
          className={ICON_BUTTON}
          style={MUTED}
          aria-label="Assistant settings"
          title="Providers, models, keys and what is sent (File › Assistant settings)"
          onClick={() => setSettingsOpen(true)}
        >
          <Settings size={13} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </div>

      <div ref={logRef} role="log" aria-label="Conversation" className="flex-1 min-h-0 overflow-y-auto p-3 flex flex-col gap-2">
        {!ready.ok ? (
          <div>
            <p style={MUTED}>{ready.reason}</p>
            {settings && (
              <button
                type="button"
                className="mt-1 cursor-pointer hover:underline"
                style={{ color: "var(--color-vsc-link)" }}
                onClick={() => setSettingsOpen(true)}
              >
                Open Assistant settings
              </button>
            )}
          </div>
        ) : entries.length === 0 ? (
          <p style={MUTED}>Ask for a change to the active model, for example: lower the water table by 1 m and run the analysis.</p>
        ) : null}
        {entries.map((e) => (
          <Entry key={e.id} entry={e} onAnswered={focusMessage} />
        ))}
        {running && !waitingForUser && (
          <p role="status" className="text-[11px]" style={MUTED}>
            Answering
          </p>
        )}
      </div>

      <div className="p-3 flex flex-col gap-2" style={{ borderTop: "1px solid var(--color-vsc-border)" }}>
        <textarea
          ref={messageRef}
          aria-label="Message to the assistant"
          rows={3}
          className="w-full resize-none"
          value={draft}
          disabled={!ready.ok}
          placeholder={ready.ok ? "Write a message (Enter sends, Shift+Enter starts a new line)" : undefined}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKeyDown}
        />
        {selectError && (
          <p role="alert" className="text-[11px]" style={{ color: "var(--color-vsc-error)" }}>
            {selectError}
          </p>
        )}
        <div className="flex items-center justify-end gap-2">
          {settings && settings.providers.length > 0 && (
            <div className="flex-1 min-w-0 flex">
              <ModelSelector
                settings={settings}
                disabled={running}
                onSelect={(providerId, model, effort) => {
                  setSelectError(null);
                  void selectModel(providerId, model, effort).then(setSelectError);
                }}
                onManage={() => setSettingsOpen(true)}
              />
            </div>
          )}
          {running ? (
            <button type="button" className="btn" onClick={stop} title="Stop the answer; the changes made so far stay, as one undo step">
              Stop
            </button>
          ) : (
            <button type="button" className="btn btn-primary" disabled={!ready.ok || !draft.trim()} onClick={submit}>
              Send
            </button>
          )}
        </div>
      </div>

      {settingsOpen && (
        <AssistantSettingsDialog
          onClose={() => {
            setSettingsOpen(false);
            void refreshSettings();
          }}
        />
      )}
    </div>
  );
}
