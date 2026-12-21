import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useAppStore } from "../../store/app-store";
import { AssistantPanel } from "./AssistantPanel";
import { useAssistantStore } from "./conversation";
import type { AssistantToolCall } from "./protocol";
import { answer, installScriptedBridge, READY_SETTINGS, removeScriptedBridge, type ScriptedAnswer } from "./scripted-bridge";
import { modelSnapshot, pastSteps, store, syntheticSlope } from "./tools/test-helpers";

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
    expect(within(log()).getByText("Set up a provider in File › AI assistant to use the assistant.")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Message to the assistant" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    await useAssistantStore.getState().send("Hello");
    expect(bridge.assistantStream).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
    expect(screen.getByRole("button", { name: "Open the AI assistant settings" })).toBeInTheDocument();
  });

  it("sends nothing without the consent for the host", async () => {
    const { bridge } = await openPanel([answer("Hi")], { ...READY_SETTINGS, consentHost: null });
    expect(within(log()).getByText("Allow sending to api.anthropic.com in File › AI assistant first.")).toBeInTheDocument();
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

  it("shows the provider's error and ends the turn", async () => {
    await openPanel([{ events: [{ type: "error", message: "api.anthropic.com did not accept the key. Check the key in the AI assistant settings." }] }]);
    await say("Hello");
    await turnEnded();
    expect(screen.getByRole("alert")).toHaveTextContent("did not accept the key");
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
      expect(within(question).getByText("To move the crest.")).toBeInTheDocument();
      // Nothing moved yet: the edit was refused and the unlock waits.
      expect(store().coordinates[2]).toEqual([20, 10]);
      expect(store().locks.exterior).toBe(true);
      expect(requests).toHaveLength(1);

      await userEvent.setup().click(within(question).getByRole("button", { name: "Unlock" }));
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
      expect(modelSnapshot()).toBe(before);
      expect(pastSteps()).toBe(0);
      expect(JSON.stringify(requests[1].messages.at(-1))).toMatch(/The user declined/);
      expect(screen.queryByRole("region", { name: "Changes" })).toBeNull();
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
});

