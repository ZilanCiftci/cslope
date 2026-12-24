import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useAppStore } from "../../store/app-store";
import { performRedo, performUndo } from "../../store/selectors";
import { AssistantPanel } from "./AssistantPanel";
import { MAX_CALLS_PER_ROUND, MAX_COPIES_PER_TURN, MAX_ROUNDS, useAssistantStore, withLatestImageOnly } from "./conversation";
import { TOOL_NAME, type AssistantMessage, type AssistantToolCall } from "./protocol";
import { answer, installScriptedBridge, READY_SETTINGS, removeScriptedBridge, type ScriptedAnswer } from "./scripted-bridge";
import { modelSnapshot, pastSteps, store, syntheticSlope } from "./tools/test-helpers";
import { AssistantTurn, UNDONE_DURING_TURN } from "./tools/turn";

let n = 0;
const call = (name: string, input: unknown = {}): AssistantToolCall => ({ id: `toolu_${++n}`, name, input });

const material = () => store().materials[0];
const setCohesion = (c: number) => call("edit_material", { action: "update", id: material().id, model: { cohesion: c } });

async function openPanel(script: ScriptedAnswer[], settings = READY_SETTINGS) {
  const scripted = installScriptedBridge(script, settings);
  useAssistantStore.getState().setOpen(true);
  render(<AssistantPanel onCollapse={() => useAssistantStore.getState().setOpen(false)} />);
  await waitFor(() => expect(useAssistantStore.getState().settings).not.toBeNull());
  return scripted;
}

async function say(text: string) {
  const user = userEvent.setup();
  await user.type(screen.getByRole("textbox", { name: "Message to the assistant" }), text);
  await user.click(screen.getByRole("button", { name: "Send" }));
  return user;
}

const turnEnded = () => waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument());
const log = () => screen.getByRole("log", { name: "Conversation" });

beforeEach(() => {
  syntheticSlope();
  useAssistantStore.getState().clear();
  useAssistantStore.setState({ open: false, settings: null });
});
afterEach(() => {
  useAssistantStore.getState().clear();
  removeScriptedBridge();
});

describe("the Assistant panel", () => {
  it("is marked experimental and names the host it sends to", async () => {
    await openPanel([]);
    expect(screen.getByText("Experimental")).toBeInTheDocument();
    expect(screen.getByText("Sends to api.anthropic.com")).toBeInTheDocument();
  });

  it("sends nothing until a provider is set up, and points to the settings", async () => {
    const { bridge, requests } = await openPanel([answer("Hi")], { ...READY_SETTINGS, provider: null, host: null, consentHost: null, hasKey: false });
    expect(within(log()).getByText("Set up a provider in File › Assistant settings to use the assistant.")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Message to the assistant" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    await useAssistantStore.getState().send("Hello");
    expect(bridge.assistantStream).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
    expect(screen.getByRole("button", { name: "Open Assistant settings" })).toBeInTheDocument();
  });

  it("sends nothing without the consent for the host", async () => {
    const { bridge } = await openPanel([answer("Hi")], { ...READY_SETTINGS, consentHost: null });
    expect(within(log()).getByText("Allow sending to api.anthropic.com in File › Assistant settings first.")).toBeInTheDocument();
    await useAssistantStore.getState().send("Hello");
    expect(bridge.assistantStream).not.toHaveBeenCalled();
  });

  it("changes a material on request, lists the change, and Undo restores it", async () => {
    const before = modelSnapshot();
    const name = material().name;
    const { requests } = await openPanel([
      answer("I'll raise the cohesion.", [call("get_model"), setCohesion(12)]),
      answer("The cohesion is now 12 kPa."),
    ]);
    await say("Raise the cohesion to 12 kPa");
    await turnEnded();

    expect(material().model).toMatchObject({ cohesion: 12 });
    expect(pastSteps()).toBe(1);
    expect(within(log()).getByText("Raise the cohesion to 12 kPa")).toBeInTheDocument();
    expect(within(log()).getByText("I'll raise the cohesion.")).toBeInTheDocument();
    expect(within(log()).getByText("The cohesion is now 12 kPa.")).toBeInTheDocument();
    const changes = screen.getByRole("region", { name: "Changes" });
    expect(within(changes).getByRole("listitem")).toHaveTextContent(new RegExp(`${name}.*12`));

    // The provider got the message, the tools and then the results of both calls.
    expect(requests).toHaveLength(2);
    expect(requests[0].messages).toEqual([{ role: "user", text: "Raise the cohesion to 12 kPa" }]);
    expect(requests[0].tools.map((t) => t.name)).toContain("edit_material");
    expect(requests[0].system).toMatch(/only when the user asks/);
    const results = requests[1].messages.at(-1);
    expect(results).toMatchObject({ role: "tool", results: [{ id: expect.any(String) }, { id: expect.any(String) }] });

    await userEvent.setup().click(within(changes).getByRole("button", { name: "Undo" }));
    expect(modelSnapshot()).toBe(before);
    expect(within(changes).getByText("Undone.")).toBeInTheDocument();
  });

  it("joins the rounds of one turn into one undo step, and Undo works only on the latest turn", async () => {
    const before = modelSnapshot();
    await openPanel([
      answer("", [setCohesion(11)]),
      answer("", [call("set_analysis_options", { slices: 40 })]),
      answer("Done."),
      answer("", [setCohesion(15)]),
      answer("Done again."),
    ]);
    await say("First");
    await turnEnded();
    expect(pastSteps()).toBe(1);
    const afterFirst = modelSnapshot();
    await say("Second");
    await turnEnded();
    expect(pastSteps()).toBe(2);

    const [first, second] = screen.getAllByRole("region", { name: "Changes" });
    expect(within(first).getAllByRole("listitem")).toHaveLength(2);
    const firstUndo = within(first).getByRole("button", { name: "Undo" });
    expect(firstUndo).toHaveAttribute("aria-disabled", "true");
    const user = userEvent.setup();
    await user.click(firstUndo);
    expect(material().model).toMatchObject({ cohesion: 15 });

    await user.click(within(second).getByRole("button", { name: "Undo" }));
    expect(modelSnapshot()).toBe(afterFirst);
    await waitFor(() => expect(within(first).getByRole("button", { name: "Undo" })).toHaveAttribute("aria-disabled", "false"));
    await user.click(within(first).getByRole("button", { name: "Undo" }));
    expect(modelSnapshot()).toBe(before);
  });

  it("tells the model in the next message that the user undid a turn", async () => {
    const { requests } = await openPanel([answer("", [setCohesion(13)]), answer("Done."), answer("Fine.")]);
    await say("Change it");
    await turnEnded();
    await userEvent.setup().click(screen.getByRole("button", { name: "Undo" }));
    await say("Thanks");
    await turnEnded();
    expect(requests.at(-1)!.messages.at(-1)).toMatchObject({ role: "user", text: expect.stringMatching(/undid these changes[\s\S]*Thanks$/) });
  });

  it("marks a turn undone, and tells the model, when the user undid it with Undo on the toolbar", async () => {
    const { requests } = await openPanel([answer("", [setCohesion(13)]), answer("Done."), answer("Fine.")]);
    const before = modelSnapshot();
    await say("Change it");
    await turnEnded();
    expect(modelSnapshot()).not.toBe(before);
    act(() => performUndo());
    expect(modelSnapshot()).toBe(before);
    expect(await screen.findByText("Undone.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
    await say("Thanks");
    await turnEnded();
    expect(requests.at(-1)!.messages.at(-1)).toMatchObject({ role: "user", text: expect.stringMatching(/undid these changes[\s\S]*Thanks$/) });
  });

  describe("Redo of an undone turn", () => {
    it("shows the list as made again, offers Undo again, and sends no note that it was undone", async () => {
      const { requests } = await openPanel([answer("", [setCohesion(13)]), answer("Done."), answer("Fine.")]);
      const before = modelSnapshot();
      await say("Change it");
      await turnEnded();
      const after = modelSnapshot();
      const changes = screen.getByRole("region", { name: "Changes" });
      const user = userEvent.setup();
      await user.click(within(changes).getByRole("button", { name: "Undo" }));
      expect(within(changes).getByText("Undone.")).toBeInTheDocument();

      act(() => performRedo());
      expect(modelSnapshot()).toBe(after);
      await waitFor(() => expect(within(changes).queryByText("Undone.")).toBeNull());
      expect(within(changes).getByRole("button", { name: "Undo" })).toHaveAttribute("aria-disabled", "false");

      await say("Thanks");
      await turnEnded();
      expect(requests.at(-1)!.messages.at(-1)).toEqual({ role: "user", text: "Thanks" });

      // Undo takes the turn back again.
      await user.click(within(changes).getByRole("button", { name: "Undo" }));
      expect(modelSnapshot()).toBe(before);
      expect(within(changes).getByText("Undone.")).toBeInTheDocument();
      expect(within(changes).queryByRole("button", { name: "Undo" })).toBeNull();
    });

    it("works the same after Undo on the toolbar, time after time", async () => {
      await openPanel([answer("", [setCohesion(13)]), answer("Done.")]);
      const before = modelSnapshot();
      await say("Change it");
      await turnEnded();
      const after = modelSnapshot();
      for (let i = 0; i < 2; i++) {
        act(() => performUndo());
        expect(modelSnapshot()).toBe(before);
        expect(await screen.findByText("Undone.")).toBeInTheDocument();
        act(() => performRedo());
        expect(modelSnapshot()).toBe(after);
        await waitFor(() => expect(screen.queryByText("Undone.")).toBeNull());
        expect(screen.getByRole("button", { name: "Undo" })).toHaveAttribute("aria-disabled", "false");
      }
    });

    it("tells the model that the changes are back when it was already told they were undone", async () => {
      const { requests } = await openPanel([answer("", [setCohesion(13)]), answer("Done."), answer("Fine."), answer("Good.")]);
      await say("Change it");
      await turnEnded();
      act(() => performUndo());
      await say("Thanks");
      await turnEnded();
      expect(requests.at(-1)!.messages.at(-1)).toMatchObject({ role: "user", text: expect.stringMatching(/undid these changes[\s\S]*Thanks$/) });
      act(() => performRedo());
      await say("And now");
      await turnEnded();
      const last = requests.at(-1)!.messages.at(-1) as { text: string };
      expect(last.text).toMatch(/brought these changes of an earlier answer back with Redo[\s\S]*And now$/);
      expect(last.text).not.toMatch(/undid/);
    });

    it("does not take a new edit after the undo for the turn's changes", async () => {
      await openPanel([answer("", [setCohesion(13)]), answer("Done.")]);
      await say("Change it");
      await turnEnded();
      act(() => performUndo());
      expect(await screen.findByText("Undone.")).toBeInTheDocument();
      act(() => store().setOptions({ iterations: 1234 }));
      expect(screen.getByText("Undone.")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    });
  });

  describe("an undo while the answer is still being written", () => {
    const askToUnlock = () => call("unlock", { objects: [{ kind: "exterior_boundary" }], reason: "To move the crest." });
    function lockExterior() {
      store().setObjectLocked({ type: "exterior" }, true);
      useAppStore.temporal.getState().clear();
    }

    it("marks the changes it took back in the list, and Undo takes back the later ones", async () => {
      lockExterior();
      const before = modelSnapshot();
      const cohesion = (material().model as unknown as { cohesion: number }).cohesion;
      const { requests } = await openPanel([
        answer("", [setCohesion(13)]),
        answer("", [askToUnlock()]),
        answer("", [call("set_analysis_options", { slices: 40 })]),
        answer("Done."),
        answer("Fine."),
      ]);
      await say("Change it");
      const yes = await screen.findByRole("button", { name: "Unlock" });
      expect(material().model).toMatchObject({ cohesion: 13 });
      act(() => performUndo());
      expect(modelSnapshot()).toBe(before);
      await userEvent.setup().click(yes);
      await turnEnded();

      const changes = screen.getByRole("region", { name: "Changes" });
      const items = within(changes).getAllByRole("listitem").map((i) => i.textContent);
      expect(items).toEqual([expect.stringMatching(/cohesion from .* to 13/), UNDONE_DURING_TURN, "Unlocked Exterior boundary.", "Changed the analysis option Slices from 30 to 40."]);
      expect(UNDONE_DURING_TURN).toBe("You undid the changes above during this answer.");
      expect(within(changes).queryByText("Undone.")).toBeNull();
      expect(material().model).toMatchObject({ cohesion });
      expect(pastSteps()).toBe(1);

      const undo = within(changes).getByRole("button", { name: "Undo" });
      expect(undo).toHaveAttribute("aria-disabled", "false");
      await userEvent.setup().click(undo);
      expect(modelSnapshot()).toBe(before);

      await say("Thanks");
      await turnEnded();
      const last = requests.at(-1)!.messages.at(-1) as { text: string };
      expect(last.text).toMatch(/While the last answer was written, the user undid these of its changes with Undo: .*cohesion from .* to 13/);
    });

    it("shows the list as undone when the turn changed nothing more, and Redo brings it back", async () => {
      lockExterior();
      const before = modelSnapshot();
      const { requests } = await openPanel([answer("", [setCohesion(13)]), answer("", [askToUnlock()]), answer("Done."), answer("Fine.")]);
      await say("Change it");
      const no = await screen.findByRole("button", { name: "Keep locked" });
      const after = modelSnapshot();
      act(() => performUndo());
      await userEvent.setup().click(no);
      await turnEnded();
      expect(modelSnapshot()).toBe(before);
      const changes = screen.getByRole("region", { name: "Changes" });
      expect(within(changes).getAllByRole("listitem")).toHaveLength(1);
      expect(within(changes).getByText("Undone.")).toBeInTheDocument();
      expect(within(changes).queryByRole("button", { name: "Undo" })).toBeNull();

      act(() => performRedo());
      expect(modelSnapshot()).toBe(after);
      await waitFor(() => expect(within(changes).queryByText("Undone.")).toBeNull());
      expect(within(changes).getByRole("button", { name: "Undo" })).toHaveAttribute("aria-disabled", "false");
      await say("Thanks");
      await turnEnded();
      expect(requests.at(-1)!.messages.at(-1)).toEqual({ role: "user", text: "Thanks" });
    });
  });

  it("does not offer Undo for a turn the user edited in the middle of, and says why", async () => {
    const askToUnlock = call("unlock", { objects: [{ kind: "exterior_boundary" }], reason: "To move the crest." });
    store().setObjectLocked({ type: "exterior" }, true);
    useAppStore.temporal.getState().clear();
    await openPanel([answer("", [setCohesion(13)]), answer("", [askToUnlock]), answer("", [setCohesion(14)]), answer("Done.")]);
    await say("Change it");
    const yes = await screen.findByRole("button", { name: "Unlock" });
    act(() => useAppStore.getState().setOptions({ iterations: 1234 }));
    await userEvent.setup().click(yes);
    await turnEnded();
    const undo = screen.getByRole("button", { name: "Undo" });
    expect(undo).toHaveAttribute("aria-disabled", "true");
    expect(undo).toHaveAttribute("title", expect.stringMatching(/You edited the model during this answer/));
  });

  it("shows the provider's error and ends the turn", async () => {
    await openPanel([{ events: [{ type: "error", message: "api.anthropic.com did not accept the key. Check the key in the assistant settings." }] }]);
    await say("Hello");
    await turnEnded();
    expect(screen.getByRole("alert")).toHaveTextContent("did not accept the key");
  });

  it("runs no tool call of an answer cut off at the provider's length limit, and says so", async () => {
    const before = modelSnapshot();
    const cut = setCohesion(30);
    const { requests } = await openPanel([{ events: [{ type: "tool_call", call: cut }, { type: "stop", reason: "max_tokens" }] }, answer("Hello again.")]);
    await say("Raise the cohesion");
    await turnEnded();
    expect(modelSnapshot()).toBe(before);
    expect(pastSteps()).toBe(0);
    expect(screen.queryByRole("region", { name: "Changes" })).toBeNull();
    expect(within(log()).getByRole("alert")).toHaveTextContent(/^The answer reached the provider's length limit and was cut off\. Ask for the rest, or ask in smaller steps\.$/);
    expect(requests).toHaveLength(1);
    // The call is not kept either: without a result, the provider would refuse every later request.
    await say("Hi");
    await turnEnded();
    expect(within(log()).getByText("Hello again.")).toBeInTheDocument();
    expect(requests).toHaveLength(2);
    expect(requests[1].messages.filter((m) => m.role === "assistant" && m.toolCalls.length > 0)).toEqual([]);
    expect(JSON.stringify(requests[1].messages)).not.toContain(cut.id);
    expect(modelSnapshot()).toBe(before);
  });

  it("stops a model that keeps calling tools after the most rounds of a turn", async () => {
    const { requests, remaining } = await openPanel(Array.from({ length: MAX_ROUNDS + 2 }, () => answer("", [call("get_model")])));
    await say("Read the model");
    await turnEnded();
    expect(requests).toHaveLength(MAX_ROUNDS);
    expect(remaining()).toBe(2);
    expect(within(log()).getByRole("alert")).toHaveTextContent(/^The assistant kept calling tools, so the turn was stopped\. Ask again in smaller steps\.$/);
    expect(useAssistantStore.getState().running).toBe(false);
    expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  });

  describe("a failure in the middle of a turn", () => {
    /** The ids of the calls the messages keep, and of the results they hold. */
    const idsIn = (messages: AssistantMessage[]) => ({
      calls: messages.flatMap((m) => (m.role === "assistant" ? m.toolCalls.map((c) => c.id) : [])),
      results: messages.flatMap((m) => (m.role === "tool" ? m.results.map((r) => r.id) : [])),
    });

    it("ends the turn when the second request cannot be sent, and the conversation goes on", async () => {
      const first = call("get_model");
      const { bridge, requests } = await openPanel([answer("", [first]), answer("Hello again.")]);
      const stream = bridge.assistantStream.getMockImplementation()!;
      bridge.assistantStream.mockImplementationOnce(stream).mockImplementationOnce(() => {
        throw new Error("The connection to the main process was lost.");
      });
      await say("Read the model");
      await turnEnded();
      expect(within(log()).getByRole("alert")).toHaveTextContent(/^The assistant stopped unexpectedly: The connection to the main process was lost\. Send the message again\.$/);
      expect(useAssistantStore.getState().running).toBe(false);
      expect(requests).toHaveLength(1);

      await say("Hi");
      await turnEnded();
      expect(within(log()).getByText("Hello again.")).toBeInTheDocument();
      const sent = idsIn(requests.at(-1)!.messages);
      expect(sent.calls).toEqual([first.id]);
      expect(sent.results).toEqual([first.id]);
    });

    it("answers the calls it kept when the turn fails before their results, so that the next request is accepted", async () => {
      const calls = [call("get_model"), setCohesion(14)];
      const { requests } = await openPanel([answer("", calls), answer("Hello again.")]);
      const failing = vi.spyOn(AssistantTurn.prototype, "runAsync").mockRejectedValueOnce(new Error("The tools could not be run."));
      try {
        await say("Read the model");
        await turnEnded();
      } finally {
        failing.mockRestore();
      }
      expect(within(log()).getByRole("alert")).toHaveTextContent(/^The assistant stopped unexpectedly: The tools could not be run\. Send the message again\.$/);
      expect(useAssistantStore.getState().running).toBe(false);

      await say("Hi");
      await turnEnded();
      const messages = requests.at(-1)!.messages;
      expect(idsIn(messages)).toEqual({ calls: calls.map((c) => c.id), results: calls.map((c) => c.id) });
      const results = messages.find((m) => m.role === "tool") as Extract<AssistantMessage, { role: "tool" }>;
      for (const r of results.results) expect(r).toMatchObject({ isError: true, content: "The call was not completed: the app stopped the turn." });
    });
  });

  it("keeps the message in the box when the settings no longer allow sending it", async () => {
    const { bridge, requests } = await openPanel([answer("Hi")]);
    const user = userEvent.setup();
    await user.type(screen.getByRole("textbox", { name: "Message to the assistant" }), "Lower the water table");
    // The consent was taken back in the settings since the panel read them.
    bridge.settings = { ...READY_SETTINGS, consentHost: null };
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(await within(log()).findByText("Allow sending to api.anthropic.com in File › Assistant settings first.")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Message to the assistant" })).toHaveValue("Lower the water table"));
    expect(within(log()).queryByText("Lower the water table")).toBeNull();
    expect(requests).toEqual([]);
    expect(useAssistantStore.getState().running).toBe(false);
  });

  describe("Stop", () => {
    it("cancels a streaming answer and leaves the model as before the turn", async () => {
      const before = modelSnapshot();
      const { bridge } = await openPanel([{ events: [{ type: "text", text: "Let me think" }, { type: "tool_call", call: setCohesion(20) }], hang: true }]);
      await say("Change the clay");
      await waitFor(() => expect(within(log()).getByText("Let me think")).toBeInTheDocument());
      await userEvent.setup().click(screen.getByRole("button", { name: "Stop" }));
      await turnEnded();
      expect(bridge.assistantCancel).toHaveBeenCalled();
      expect(within(log()).getByText("Stopped.")).toBeInTheDocument();
      expect(modelSnapshot()).toBe(before);
      expect(pastSteps()).toBe(0);
      expect(screen.queryByRole("region", { name: "Changes" })).toBeNull();
    });

    it("keeps the whole tool calls made before it, as one undo step", async () => {
      await openPanel([answer("", [setCohesion(21)]), { events: [{ type: "text", text: "Now the" }], hang: true }]);
      await say("Change it and more");
      await waitFor(() => expect(within(log()).getByText("Now the")).toBeInTheDocument());
      await userEvent.setup().click(screen.getByRole("button", { name: "Stop" }));
      await turnEnded();
      expect(material().model).toMatchObject({ cohesion: 21 });
      expect(pastSteps()).toBe(1);
      expect(within(screen.getByRole("region", { name: "Changes" })).getByRole("button", { name: "Undo" })).toBeInTheDocument();
    });
  });

  describe("locks", () => {
    function lockExterior() {
      store().setObjectLocked({ type: "exterior" }, true);
      // The lock is where the test starts, not a step to undo.
      useAppStore.temporal.getState().clear();
    }
    const move = () => call("edit_exterior_boundary", { action: "move", index: 2, point: [21, 10] });
    const unlock = () => call("unlock", { objects: [{ kind: "exterior_boundary" }], reason: "To move the crest." });

    it("leaves a locked object alone and unlocks it only after the user approves", async () => {
      lockExterior();
      const before = modelSnapshot();
      const { requests } = await openPanel([
        answer("", [move(), unlock()]),
        answer("", [move()]),
        answer("Moved."),
      ]);
      await say("Move the crest to x 21");
      const question = await screen.findByRole("region", { name: "Unlock Exterior boundary?" });
      expect(within(question).getByText("The assistant says: To move the crest.")).toBeInTheDocument();
      // Nothing moved yet: the edit was refused and the unlock waits.
      expect(store().coordinates[2]).toEqual([20, 10]);
      expect(store().locks.exterior).toBe(true);
      expect(requests).toHaveLength(1);

      await userEvent.setup().click(within(question).getByRole("button", { name: "Unlock" }));
      // The button that held the focus is gone with the answer: the focus goes to the message box.
      await waitFor(() => expect(screen.getByRole("textbox", { name: "Message to the assistant" })).toHaveFocus());
      await turnEnded();
      expect(within(question).getByText("Unlocked.")).toBeInTheDocument();
      expect(store().coordinates[2]).toEqual([21, 10]);
      expect(pastSteps()).toBe(1);
      const results = requests[1].messages.at(-1);
      expect(results).toMatchObject({ role: "tool" });
      expect(JSON.stringify(results)).toMatch(/locked, so this change was not made/);

      await userEvent.setup().click(within(screen.getByRole("region", { name: "Changes" })).getByRole("button", { name: "Undo" }));
      expect(modelSnapshot()).toBe(before);
    });

    it("keeps the object locked when the user declines, and tells the model", async () => {
      lockExterior();
      const before = modelSnapshot();
      const { requests } = await openPanel([answer("", [unlock()]), answer("I left it as it is.")]);
      await say("Move the crest");
      const question = await screen.findByRole("region", { name: "Unlock Exterior boundary?" });
      await userEvent.setup().click(within(question).getByRole("button", { name: "Keep locked" }));
      await turnEnded();
      expect(within(question).getByText("Kept locked.")).toBeInTheDocument();
      expect(screen.getByRole("textbox", { name: "Message to the assistant" })).toHaveFocus();
      expect(modelSnapshot()).toBe(before);
      expect(pastSteps()).toBe(0);
      expect(JSON.stringify(requests[1].messages.at(-1))).toMatch(/The user declined/);
      expect(screen.queryByRole("region", { name: "Changes" })).toBeNull();
    });

    it("leaves the focus where the user put it when a question is answered", async () => {
      lockExterior();
      await openPanel([answer("", [unlock()]), answer("I left it as it is.")]);
      await say("Move the crest");
      await screen.findByRole("region", { name: "Unlock Exterior boundary?" });
      const settings = screen.getByRole("button", { name: "Assistant settings" });
      settings.focus();
      act(() => useAssistantStore.getState().stop());
      await turnEnded();
      expect(screen.getByText("Kept locked.")).toBeInTheDocument();
      expect(settings).toHaveFocus();
    });

    it("declines a waiting unlock when the user stops the turn", async () => {
      lockExterior();
      const before = modelSnapshot();
      const { requests } = await openPanel([answer("", [unlock()])]);
      await say("Move the crest");
      await screen.findByRole("region", { name: "Unlock Exterior boundary?" });
      await userEvent.setup().click(screen.getByRole("button", { name: "Stop" }));
      await turnEnded();
      expect(screen.getByText("Kept locked.")).toBeInTheDocument();
      expect(modelSnapshot()).toBe(before);
      expect(requests).toHaveLength(1);
    });
  });

  it("forgets the conversation when another model becomes active", async () => {
    await openPanel([answer("Hello.")]);
    await say("Hi");
    await turnEnded();
    expect(within(log()).getByText("Hello.")).toBeInTheDocument();
    store().addModel("Model B");
    await waitFor(() => expect(within(log()).queryByText("Hello.")).toBeNull());
    expect(useAssistantStore.getState().entries).toEqual([]);
  });

  it("forgets the conversation when a project is opened whose model has the same id", async () => {
    await openPanel([answer("Hello.")]);
    await say("Hi");
    await turnEnded();
    const id = store().activeModelId;
    // Every project starts from the same starter model, so its id says nothing.
    store().loadProject({ models: structuredClone(store().models), activeModelId: id });
    expect(store().activeModelId).toBe(id);
    await waitFor(() => expect(within(log()).queryByText("Hello.")).toBeNull());
    expect(useAssistantStore.getState().entries).toEqual([]);
  });

  it("ends a turn that waits for the user when a project is opened: its yes cannot change the opened project", async () => {
    store().setObjectLocked({ type: "exterior" }, true);
    useAppStore.temporal.getState().clear();
    const { requests } = await openPanel([answer("", [call("unlock", { objects: [{ kind: "exterior_boundary" }], reason: "To move the crest." })])]);
    await say("Move the crest");
    await screen.findByRole("region", { name: "Unlock Exterior boundary?" });
    store().loadProject({ models: structuredClone(store().models), activeModelId: store().activeModelId });
    await waitFor(() => expect(screen.queryByRole("region", { name: "Unlock Exterior boundary?" })).toBeNull());
    expect(useAssistantStore.getState().running).toBe(false);
    expect(store().locks.exterior).toBe(true);
    expect(pastSteps()).toBe(0);
    expect(requests).toHaveLength(1);
  });

  it("runs nothing of an answer whose tool calls share an id, and says so", async () => {
    store().setObjectLocked({ type: "exterior" }, true);
    useAppStore.temporal.getState().clear();
    const before = modelSnapshot();
    const shared = "toolu_shared";
    const { requests } = await openPanel([
      answer("", [
        { id: shared, name: "set_analysis_options", input: { slices: 45 } },
        { id: shared, name: "unlock", input: { objects: [{ kind: "exterior_boundary" }], reason: "x" } },
      ]),
    ]);
    await say("Move the crest");
    await turnEnded();
    expect(within(log()).getByRole("alert")).toHaveTextContent(/could not be used.*Nothing was run\. Ask again, or choose another model\.$/);
    expect(screen.queryByRole("region", { name: "Unlock Exterior boundary?" })).toBeNull();
    expect(modelSnapshot()).toBe(before);
    expect(requests).toHaveLength(1);
    // The answer was not kept: the next message is sent without its calls.
    removeScriptedBridge();
    const next = installScriptedBridge([answer("Hello.")], READY_SETTINGS);
    await say("Hi");
    await turnEnded();
    expect(JSON.stringify(next.requests[0].messages)).not.toContain(shared);
  });

  it("goes on after a tool name the providers do not accept, sending it back in an accepted form", async () => {
    const { requests } = await openPanel([
      answer("", [{ id: "toolu_odd", name: "functions.get model", input: {} }]),
      answer("", [call("get_model")]),
      answer("Read it."),
    ]);
    await say("Read the model");
    await turnEnded();
    expect(within(log()).getByText("Read it.")).toBeInTheDocument();
    const names = requests.flatMap((r) => r.messages.flatMap((m) => (m.role === "assistant" ? m.toolCalls.map((c) => c.name) : [])));
    expect(names).toContain("functions_get_model");
    for (const name of names) expect(name).toMatch(TOOL_NAME);
    // The model was told there is no such tool.
    expect(JSON.stringify(requests[1].messages.at(-1))).toMatch(/functions_get_model/);
    expect(requests[1].messages.at(-1)).toMatchObject({ role: "tool", results: [{ id: "toolu_odd", isError: true }] });
  });

  it.each([
    [false, "keeps the project information back"],
    [true, "sends the project information with the model"],
  ])("with Send the project information %s, %s", async (sendProjectInfo) => {
    store().setProjectInfo({ title: "Road embankment", client: "A synthetic client" });
    const { requests } = await openPanel([answer("", [call("get_model")]), answer("Read it.")], { ...READY_SETTINGS, sendProjectInfo });
    await say("Read the model");
    await turnEnded();
    const sent = JSON.stringify(requests);
    expect(sent.includes("Road embankment")).toBe(sendProjectInfo);
    expect(sent.includes("A synthetic client")).toBe(sendProjectInfo);
  });

  describe("the limits of one answer", () => {
    const toolResultsOf = (m: AssistantMessage | undefined) => (m?.role === "tool" ? m.results : []);

    it("runs nothing of a round with more tool calls than the most of one round, and tells the model", async () => {
      const before = modelSnapshot();
      const many = Array.from({ length: MAX_CALLS_PER_ROUND + 1 }, (_, i) => setCohesion(20 + i));
      const { requests } = await openPanel([answer("", many), answer("Too many, sorry.")]);
      await say("Raise the cohesion");
      await turnEnded();
      expect(modelSnapshot()).toBe(before);
      expect(pastSteps()).toBe(0);
      expect(screen.queryByRole("region", { name: "Changes" })).toBeNull();
      expect(requests).toHaveLength(2);
      const results = toolResultsOf(requests[1].messages.at(-1));
      expect(results.map((r) => r.id)).toEqual(many.map((c) => c.id));
      for (const r of results) {
        expect(r).toEqual({ id: r.id, content: "Not run: an answer may call at most 64 tools at a time. Call fewer.", isError: true });
      }
      expect(within(log()).getByText("Too many, sorry.")).toBeInTheDocument();
    });

    it("runs a round with exactly the most tool calls", async () => {
      const most = Array.from({ length: MAX_CALLS_PER_ROUND }, (_, i) => setCohesion(20 + i));
      await openPanel([answer("", most), answer("Done.")]);
      await say("Raise the cohesion");
      await turnEnded();
      expect(material().model).toMatchObject({ cohesion: 20 + MAX_CALLS_PER_ROUND - 1 });
    });

    it("copies the model at most three times in one answer, and tells the model", async () => {
      const copy = () => call("duplicate_model");
      const rounds = Array.from({ length: MAX_COPIES_PER_TURN }, () => answer("", [copy()]));
      // The fourth copy comes with an edit: nothing of that round runs.
      const over = [setCohesion(31), copy()];
      const { requests } = await openPanel([...rounds, answer("", over), answer("Three copies made.")]);
      const before = modelSnapshot();
      await say("Keep copies");
      await turnEnded();
      expect(MAX_COPIES_PER_TURN).toBe(3);
      expect(store().models).toHaveLength(1 + MAX_COPIES_PER_TURN);
      expect(modelSnapshot()).toBe(before);
      expect(requests).toHaveLength(MAX_COPIES_PER_TURN + 2);
      const results = toolResultsOf(requests.at(-1)!.messages.at(-1));
      expect(results).toEqual(over.map((c) => ({ id: c.id, content: "Not run: one answer may copy the model at most 3 times.", isError: true })));
    });

    it("refuses a single round that copies the model more than three times", async () => {
      const copies = Array.from({ length: MAX_COPIES_PER_TURN + 1 }, () => call("duplicate_model"));
      const { requests } = await openPanel([answer("", copies), answer("No copies.")]);
      await say("Keep copies");
      await turnEnded();
      expect(store().models).toHaveLength(1);
      expect(toolResultsOf(requests[1].messages.at(-1)).map((r) => r.content)).toEqual(
        copies.map(() => "Not run: one answer may copy the model at most 3 times."),
      );
    });
  });

  describe("New conversation", () => {
    it("waits for the running answer: its change list would be lost", async () => {
      await openPanel([answer("", [setCohesion(22)]), { events: [{ type: "text", text: "Working on it" }], hang: true }]);
      await say("Raise the cohesion");
      await waitFor(() => expect(within(log()).getByText("Working on it")).toBeInTheDocument());
      const fresh = screen.getByRole("button", { name: "New conversation" });
      expect(fresh).toBeDisabled();
      expect(fresh).toHaveAttribute("title", "Wait until the answer is complete, or stop it, before starting a new conversation");
      await userEvent.setup().click(screen.getByRole("button", { name: "Stop" }));
      await turnEnded();
      expect(fresh).toBeEnabled();
      expect(fresh).toHaveAttribute("title", "Start a new conversation (the changes stay in the model)");
      expect(screen.getByRole("region", { name: "Changes" })).toBeInTheDocument();
      await userEvent.setup().click(fresh);
      expect(screen.queryByRole("region", { name: "Changes" })).toBeNull();
    });
  });

  it("says when the assistant ended its answer without a word", async () => {
    await openPanel([{ events: [{ type: "stop", reason: "end" }] }]);
    await say("Hi");
    await turnEnded();
    expect(within(log()).getByText("The assistant gave no answer.")).toBeInTheDocument();
  });
});

describe("the sheet images of a conversation", () => {
  const image = { mediaType: "image/png" as const, data: "iVBORw0KGgo=" };
  const messages: AssistantMessage[] = [
    { role: "user", text: "Show it" },
    { role: "assistant", text: "", toolCalls: [{ id: "a", name: "get_sheet_image", input: {} }] },
    { role: "tool", results: [{ id: "a", content: "The sheet.", images: [image] }] },
    { role: "assistant", text: "", toolCalls: [{ id: "b", name: "get_model", input: {} }, { id: "c", name: "get_sheet_image", input: {} }] },
    { role: "tool", results: [{ id: "b", content: "{}" }, { id: "c", content: "The sheet.", images: [image] }] },
  ];
  const images = (all: AssistantMessage[]) => all.flatMap((m) => (m.role === "tool" ? m.results.map((r) => r.images?.length ?? 0) : []));

  it("sends only the latest image again", () => {
    const sent = withLatestImageOnly(messages, true);
    expect(images(sent)).toEqual([0, 0, 1]);
    expect(sent[2]).toMatchObject({ role: "tool", results: [{ id: "a", content: "The sheet. (The image is no longer attached.)" }] });
    // The conversation itself is left as it was.
    expect(images(messages)).toEqual([1, 0, 1]);
  });

  it("sends none once sending the sheet as an image is off, so that the conversation goes on", () => {
    expect(images(withLatestImageOnly(messages, false))).toEqual([0, 0, 0]);
  });
});

