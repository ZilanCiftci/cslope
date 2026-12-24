import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AssistantPanel } from "./AssistantPanel";
import { useAssistantStore } from "./conversation";
import { INTERLEAVED_EVENTS, INTERLEAVED_MESSAGE } from "./interleaved-answer";
import type { AssistantSelection, AssistantSettingsView, AssistantThinking } from "./protocol";
import { answer, installScriptedBridge, READY_SETTINGS, removeScriptedBridge, type ScriptedAnswer } from "./scripted-bridge";
import { syntheticSlope } from "./tools/test-helpers";

/** Two providers: Anthropic with a model that takes effort, and a model server. */
const TWO: AssistantSettingsView = {
  ...READY_SETTINGS,
  providers: [
    {
      ...READY_SETTINGS.providers[0],
      models: [
        { id: "fixture-thinker", name: "Fixture thinker", efforts: ["low", "medium", "high"], effort: null },
        { id: "fixture-plain", name: "Fixture plain", efforts: [], effort: null },
      ],
    },
    {
      id: "p2",
      kind: "openai-compatible",
      name: "Model server",
      baseUrl: "http://localhost:11434/v1",
      host: "localhost:11434",
      hasKey: false,
      consentHost: "localhost:11434",
      models: [{ id: "local-a", name: "local-a", efforts: [], effort: null }],
    },
  ],
  model: "fixture-thinker",
};

/** What the main process does with a selection (settings.ts, select): the view of the new choice. */
function selected(s: AssistantSettingsView, sel: AssistantSelection): AssistantSettingsView {
  const providers = s.providers.map((p) =>
    p.id !== sel.providerId
      ? p
      : { ...p, models: p.models.map((m) => (m.id === sel.model && sel.effort !== undefined ? { ...m, effort: sel.effort } : m)) },
  );
  const p = providers.find((q) => q.id === sel.providerId)!;
  return { ...s, providers, activeProviderId: p.id, provider: p.kind, baseUrl: p.baseUrl, host: p.host, hasKey: p.hasKey, consentHost: p.consentHost, model: sel.model };
}

async function openPanel(script: ScriptedAnswer[], settings = TWO) {
  const scripted = installScriptedBridge(script, settings);
  scripted.bridge.assistantSelect.mockImplementation((sel: AssistantSelection) => {
    scripted.bridge.settings = selected(scripted.bridge.settings, sel);
    return Promise.resolve({ ok: true, settings: scripted.bridge.settings });
  });
  useAssistantStore.getState().setOpen(true);
  render(<AssistantPanel onCollapse={() => useAssistantStore.getState().setOpen(false)} />);
  await waitFor(() => expect(useAssistantStore.getState().settings).not.toBeNull());
  return scripted;
}

async function say(text: string) {
  const user = userEvent.setup();
  await user.type(screen.getByRole("textbox", { name: "Message to the assistant" }), text);
  await user.click(screen.getByRole("button", { name: "Send" }));
}
const turnEnded = () => waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument());

beforeEach(() => {
  syntheticSlope();
  useAssistantStore.getState().clear();
  useAssistantStore.setState({ open: false, settings: null });
});
afterEach(() => {
  useAssistantStore.getState().clear();
  removeScriptedBridge();
  vi.restoreAllMocks();
});

describe("the model selector", () => {
  it("shows the active model and its provider beside Send, and lists the ticked models by provider", async () => {
    await openPanel([]);
    const button = screen.getByRole("button", { name: /^Assistant model/ });
    // The name holds the text the button shows.
    expect(button).toHaveAccessibleName("Assistant model: Fixture thinker · Anthropic");
    expect(button).toHaveTextContent(/^Fixture thinker\s*· Anthropic$/);
    await userEvent.click(button);
    const menu = screen.getByRole("menu", { name: "Assistant model" });
    expect(within(within(menu).getByRole("group", { name: "Anthropic" })).getAllByRole("menuitemradio").map((i) => i.textContent)).toEqual([
      "Fixture thinker",
      "Fixture plain",
    ]);
    expect(within(menu).getByRole("group", { name: "Model server" })).toHaveTextContent("local-a");
    expect(within(menu).getByRole("menuitemradio", { name: "Fixture thinker" })).toHaveAttribute("aria-checked", "true");
    expect(within(menu).getByRole("menuitem", { name: "Manage models" })).toBeInTheDocument();
  });

  it("offers effort only for a model that takes it, and remembers the pick", async () => {
    const { bridge } = await openPanel([]);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /^Assistant model/ }));
    const effort = within(screen.getByRole("menu", { name: "Assistant model" })).getByRole("group", { name: "Effort" });
    expect(within(effort).getAllByRole("menuitemradio").map((i) => i.textContent)).toEqual(["Default", "Low", "Medium", "High"]);
    await user.click(within(effort).getByRole("menuitemradio", { name: "High" }));
    expect(bridge.assistantSelect).toHaveBeenCalledWith({ providerId: "p1", model: "fixture-thinker", effort: "high" });
    await waitFor(() => expect(screen.getByRole("button", { name: /^Assistant model/ })).toHaveTextContent("High"));
    expect(screen.getByRole("button", { name: /^Assistant model/ })).toHaveAccessibleName("Assistant model: Fixture thinker · Anthropic · High");
    await user.click(screen.getByRole("button", { name: /^Assistant model/ }));
    await user.click(screen.getByRole("menuitemradio", { name: "Fixture plain" }));
    await waitFor(() => expect(screen.getByRole("button", { name: /^Assistant model/ })).toHaveTextContent("Fixture plain"));
    await user.click(screen.getByRole("button", { name: /^Assistant model/ }));
    expect(within(screen.getByRole("menu", { name: "Assistant model" })).queryByRole("group", { name: "Effort" })).toBeNull();
  });

  it("switches model mid-conversation and keeps the conversation", async () => {
    const { bridge, requests } = await openPanel([answer("First answer."), answer("Second answer.")]);
    await say("Hello");
    await turnEnded();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /^Assistant model/ }));
    await user.click(screen.getByRole("menuitemradio", { name: "local-a" }));
    await waitFor(() => expect(screen.getByText("Sends to localhost:11434")).toBeInTheDocument());
    expect(bridge.assistantSelect).toHaveBeenCalledWith({ providerId: "p2", model: "local-a" });
    expect(screen.getByText("First answer.")).toBeInTheDocument();
    await say("And now?");
    await turnEnded();
    expect(requests[1].messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
  });

  it("cannot change the model while an answer runs", async () => {
    await openPanel([{ events: [{ type: "text", text: "Thinking it over" }], hang: true }]);
    await say("Hello");
    await waitFor(() => expect(screen.getByRole("button", { name: /^Assistant model/ })).toBeDisabled());
    await userEvent.click(screen.getByRole("button", { name: "Stop" }));
    await turnEnded();
    expect(screen.getByRole("button", { name: /^Assistant model/ })).toBeEnabled();
  });

  it("asks to choose a model when none is chosen", async () => {
    await openPanel([], { ...TWO, model: "" });
    const button = screen.getByRole("button", { name: "Assistant model: Choose a model" });
    expect(button).toHaveTextContent(/^Choose a model$/);
  });

  it("opens the settings from Manage models", async () => {
    await openPanel([]);
    await userEvent.click(screen.getByRole("button", { name: /^Assistant model/ }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Manage models" }));
    expect(await screen.findByRole("dialog", { name: "Assistant settings" })).toBeInTheDocument();
  });
});

describe("thinking blocks", () => {
  const block: AssistantThinking = { type: "thinking", thinking: "", signature: "fixture-signature" };

  it("go back with the tool results of their turn, and not with a later turn", async () => {
    const { requests } = await openPanel([
      { events: [{ type: "thinking", block }, { type: "tool_call", call: { id: "c1", name: "get_model", input: {} } }, { type: "stop", reason: "tool_calls" }] },
      answer("It has one material."),
      answer("Fine."),
    ]);
    await say("What is in the model?");
    await turnEnded();
    await say("Thanks");
    await turnEnded();
    expect(requests[1].messages[1]).toMatchObject({ role: "assistant", thinking: [block] });
    expect(requests[2].messages[1]).not.toHaveProperty("thinking");
  });

  it("go back in the order they came among the text and the tool calls (issue #267)", async () => {
    const { requests } = await openPanel([{ events: INTERLEAVED_EVENTS }, answer("F is 1.32."), answer("Fine.")]);
    await say("What is F?");
    await turnEnded();
    await say("Thanks");
    await turnEnded();
    expect(requests[1].messages[1]).toEqual(INTERLEAVED_MESSAGE);
    expect(requests[1].messages[2]).toMatchObject({ role: "tool", results: INTERLEAVED_MESSAGE.toolCalls.map((c) => ({ id: c.id })) });
    // A later turn: without the thinking, the text and the calls where they were.
    expect(requests[2].messages[1]).toEqual({
      role: "assistant",
      text: INTERLEAVED_MESSAGE.text,
      toolCalls: INTERLEAVED_MESSAGE.toolCalls,
      order: ["call", { text: INTERLEAVED_MESSAGE.text.length }, "call"],
    });
  });

  it("are never sent with the basic tool set, whose system prompt changes with each request", async () => {
    const { requests } = await openPanel(
      [
        { events: [{ type: "thinking", block }, { type: "tool_call", call: { id: "c1", name: "describe_model", input: {} } }, { type: "stop", reason: "tool_calls" }] },
        answer("Done."),
      ],
      { ...TWO, basicTools: true },
    );
    await say("Describe it");
    await turnEnded();
    expect(requests[1].messages[1]).not.toHaveProperty("thinking");
  });
});
