import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AssistantSettingsDialog, SESSION_KEY_NOTE } from "./AssistantSettingsDialog";
import { consentText } from "./consent";
import { useAssistantStore } from "./conversation";
import type { AssistantProviderView, AssistantSettingsUpdate, AssistantSettingsView } from "./protocol";

const EMPTY: AssistantSettingsView = {
  providers: [],
  activeProviderId: null,
  provider: null,
  baseUrl: "",
  model: "",
  host: null,
  hasKey: false,
  keyStorage: "encrypted",
  consentHost: null,
  sendProjectInfo: false,
  sendSheetImage: false,
  basicTools: false,
};

const ANTHROPIC: AssistantProviderView = {
  id: "p1",
  kind: "anthropic",
  name: "Anthropic",
  baseUrl: "",
  host: "api.anthropic.com",
  hasKey: true,
  consentHost: "api.anthropic.com",
  models: [{ id: "fixture-model", name: "Fixture model", efforts: [], effort: null }],
};

const LOCAL: AssistantProviderView = {
  id: "p2",
  kind: "openai-compatible",
  name: "Model server",
  baseUrl: "http://localhost:11434/v1",
  host: "localhost:11434",
  hasKey: false,
  consentHost: null,
  models: [],
};

/** What the main process answers to a save: the update's providers, with ids for new ones. */
function savedFrom(u: AssistantSettingsUpdate): AssistantSettingsView {
  const providers = u.providers.map((p, i): AssistantProviderView => {
    const host = p.kind === "anthropic" ? "api.anthropic.com" : new URL(p.baseUrl).host;
    const before = settings.providers.find((q) => q.id === p.id);
    return {
      id: p.id ?? `new${i}`,
      kind: p.kind,
      name: p.name,
      baseUrl: p.baseUrl,
      host,
      hasKey: !!p.key || !!before?.hasKey,
      consentHost: u.consentHosts.includes(host) ? host : null,
      models: p.models.map((id) => ({ id, name: id, efforts: [], effort: null })),
    };
  });
  return { ...settings, providers };
}

let settings: AssistantSettingsView;
const bridge = {
  assistantGetSettings: vi.fn(() => Promise.resolve(settings)),
  assistantSaveSettings: vi.fn((u: AssistantSettingsUpdate) => {
    settings = savedFrom(u);
    return Promise.resolve({ ok: true as const, settings });
  }),
  assistantRemoveKey: vi.fn((id: string) =>
    Promise.resolve({ ...settings, providers: settings.providers.map((p) => (p.id === id ? { ...p, hasKey: false } : p)) }),
  ),
  assistantFetchModels: vi.fn(() =>
    Promise.resolve({
      ok: true as const,
      models: [
        { id: "local-a", name: "local-a", efforts: [] },
        { id: "local-b", name: "local-b", efforts: [] },
      ],
    }),
  ),
};

beforeEach(() => {
  settings = { ...EMPTY };
  Object.defineProperty(window, "cslope", { value: bridge, configurable: true, writable: true });
});
afterEach(() => {
  Reflect.deleteProperty(window, "cslope");
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

async function open() {
  const onClose = vi.fn();
  render(<AssistantSettingsDialog onClose={onClose} />);
  await screen.findByRole("grid", { name: "Providers" });
  return onClose;
}

/**
 * The dialog's button with this text. The frame's own close button (an ×)
 * is named "Close" too, by its label: it has no text.
 */
const textButton = (text: string) =>
  within(screen.getByRole("dialog", { name: "Assistant settings" }))
    .getAllByRole("button", { name: text })
    .find((b) => b.textContent === text);

const lastSave = () => bridge.assistantSaveSettings.mock.calls.at(-1)![0];

describe("Assistant settings", () => {
  it("is marked experimental and starts with no provider, nothing consented and nothing extra sent", async () => {
    await open();
    const dialog = screen.getByRole("dialog", { name: "Assistant settings" });
    expect(dialog).toHaveTextContent("Experimental");
    // The description reads as two things, not "computer.Experimental".
    expect(dialog).toHaveAccessibleDescription(/stays on this computer\. Experimental$/);
    expect(screen.getByText("No providers. Add one to use the assistant.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "+ Add Anthropic" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "+ Add OpenAI-compatible" })).toBeInTheDocument();
    // No host yet: the text names no "host above", and there is nothing to allow.
    expect(screen.getByText(consentText("the provider's host"))).toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: /Allow sending/ })).toBeNull();
    // A check box is named by its label alone; the hint is its description.
    const info = screen.getByRole("checkbox", { name: "Send the project information" });
    expect(info).not.toBeChecked();
    expect(info).toHaveAccessibleDescription("Title, client, project number and the other names in Model properties; not with the basic tool set");
    expect(screen.getByRole("checkbox", { name: "Send the sheet as an image" })).not.toBeChecked();
  });

  it("adds an Anthropic provider: its host, the decided consent text, no key", async () => {
    await open();
    await userEvent.click(screen.getByRole("button", { name: "+ Add Anthropic" }));
    expect(screen.getByText("Requests go to api.anthropic.com.")).toBeInTheDocument();
    expect(screen.getByText("No key is set.")).toBeInTheDocument();
    expect(screen.getByText(consentText("api.anthropic.com"))).toBeInTheDocument();
    // The consent sits with the provider whose host it names, under the key and above its models.
    const section = screen.getByRole("region", { name: "Provider Anthropic" });
    const allow = within(section).getByRole("checkbox", { name: "Allow sending to api.anthropic.com" });
    expect(allow).not.toBeChecked();
    expect(screen.getByLabelText("Key").compareDocumentPosition(allow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(allow.compareDocumentPosition(within(section).getByRole("group", { name: "Models" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "What is sent" })).queryByRole("checkbox", { name: /Allow sending/ })).toBeNull();
  });

  it("heads the provider's section with its name, the kind when it has none", async () => {
    await open();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "+ Add OpenAI-compatible" }));
    expect(screen.getByRole("heading", { name: "OpenAI-compatible" })).toBeInTheDocument();
    await user.clear(screen.getByLabelText("Name"));
    await user.type(screen.getByLabelText("Name"), "Office server");
    expect(screen.getByRole("heading", { name: "Office server" })).toBeInTheDocument();
    await user.clear(screen.getByLabelText("Name"));
    expect(screen.getByRole("heading", { name: "OpenAI-compatible" })).toBeInTheDocument();
  });

  it("saves an OpenAI-compatible server with a typed model and the consent naming its host", async () => {
    const onClose = await open();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "+ Add OpenAI-compatible" }));
    await user.clear(screen.getByLabelText("Name"));
    await user.type(screen.getByLabelText("Name"), "Model server");
    await user.type(screen.getByLabelText("Base URL"), "http://localhost:11434/v1");
    await user.type(screen.getByRole("textbox", { name: "Model name" }), "fixture-model{Enter}");
    expect(screen.getByRole("checkbox", { name: "fixture-model" })).toBeChecked();
    expect(screen.getByText(consentText("localhost:11434"))).toBeInTheDocument();
    await user.click(screen.getByRole("checkbox", { name: /Allow sending to localhost:11434/ }));
    await user.click(screen.getByRole("checkbox", { name: /Basic tool set/ }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(lastSave()).toEqual({
      providers: [{ id: null, kind: "openai-compatible", name: "Model server", baseUrl: "http://localhost:11434/v1", key: undefined, models: ["fixture-model"] }],
      consentHosts: ["localhost:11434"],
      sendProjectInfo: false,
      sendSheetImage: false,
      basicTools: true,
    });
  });

  it("keeps two providers, each with its own key, and asks the consent once per host", async () => {
    settings = { ...EMPTY, providers: [ANTHROPIC, LOCAL], activeProviderId: "p1" };
    const onClose = await open();
    const user = userEvent.setup();
    const table = screen.getByRole("grid", { name: "Providers" });
    expect(within(table).getAllByRole("row").map((r) => r.textContent)).toEqual(
      expect.arrayContaining([expect.stringContaining("Anthropic"), expect.stringContaining("Model server")]),
    );
    expect(screen.getByRole("checkbox", { name: /Allow sending to api\.anthropic\.com/ })).toBeChecked();
    await user.click(within(table).getByText("Model server"));
    expect(screen.getByLabelText("Base URL")).toHaveValue("http://localhost:11434/v1");
    expect(screen.getByRole("checkbox", { name: /Allow sending to localhost:11434/ })).not.toBeChecked();
    await user.type(screen.getByLabelText("Key"), "second-test-key");
    await user.click(screen.getByRole("checkbox", { name: /Allow sending to localhost:11434/ }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(lastSave().providers.map((p) => [p.id, p.key])).toEqual([
      ["p1", undefined],
      ["p2", "second-test-key"],
    ]);
    expect(lastSave().consentHosts).toEqual(["api.anthropic.com", "localhost:11434"]);
  });

  it("removes a provider from the list (and with it, on Save, its key)", async () => {
    settings = { ...EMPTY, providers: [ANTHROPIC, LOCAL], activeProviderId: "p1" };
    const onClose = await open();
    await userEvent.click(screen.getByRole("button", { name: "Remove Anthropic" }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(lastSave().providers.map((p) => p.id)).toEqual(["p2"]);
  });

  it("fetches the models after saving, and ticks the ones the user picks", async () => {
    settings = { ...EMPTY, providers: [{ ...LOCAL, consentHost: "localhost:11434" }], activeProviderId: "p2" };
    const onClose = await open();
    const user = userEvent.setup();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Fetch models" }));
    expect(await screen.findByRole("checkbox", { name: "local-a" })).not.toBeChecked();
    expect(bridge.assistantSaveSettings).toHaveBeenCalledTimes(1);
    // The settings are saved now: the button no longer offers to cancel them.
    expect(textButton("Close")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
    expect(bridge.assistantFetchModels).toHaveBeenCalledWith("p2");
    await user.click(screen.getByRole("checkbox", { name: "local-b" }));
    expect(screen.getByRole("button", { name: "Refresh" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(lastSave().providers[0].models).toEqual(["local-b"]);
  });

  it("fetches nothing before the host is allowed, and says why a list could not be fetched", async () => {
    settings = { ...EMPTY, providers: [LOCAL], activeProviderId: "p2" };
    await open();
    const fetchButton = screen.getByRole("button", { name: "Fetch models" });
    expect(fetchButton).toBeDisabled();
    expect(fetchButton).toHaveAttribute("title", "Allow sending to localhost:11434 first.");
    bridge.assistantFetchModels.mockResolvedValueOnce({ ok: false, error: "localhost:11434 lists no models. Type the model's name instead." } as never);
    await userEvent.click(screen.getByRole("checkbox", { name: /Allow sending to localhost:11434/ }));
    await userEvent.click(fetchButton);
    expect(await screen.findByRole("alert")).toHaveTextContent("localhost:11434 lists no models. Type the model's name instead.");
    expect(screen.getByRole("textbox", { name: "Model name" })).toBeInTheDocument();
  });

  it("says what is wrong with a base URL, and allows no consent without a host", async () => {
    await open();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "+ Add OpenAI-compatible" }));
    await user.type(screen.getByLabelText("Base URL"), "http://llm.example.com/v1");
    // An error, not a hint: red and announced.
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Use an https:// address; plain http:// is allowed only for a server on this computer (localhost).",
    );
    expect(screen.queryByRole("checkbox", { name: /Allow sending/ })).toBeNull();
  });

  it("never shows a key: only whether one is set; a new one is sent once and the field starts empty", async () => {
    settings = { ...EMPTY, providers: [ANTHROPIC], activeProviderId: "p1" };
    const onClose = await open();
    expect(screen.getByText("A key is set for api.anthropic.com.")).toBeInTheDocument();
    const field = screen.getByLabelText("New key");
    expect(field).toHaveAttribute("type", "password");
    expect(field).toHaveValue("");
    const user = userEvent.setup();
    await user.type(field, "test-key-not-real");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(lastSave().providers[0]).toMatchObject({ id: "p1", key: "test-key-not-real" });
  });

  it("removes a provider's key after a confirmation naming the host", async () => {
    settings = { ...EMPTY, providers: [ANTHROPIC], activeProviderId: "p1" };
    await open();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    await userEvent.click(screen.getByRole("button", { name: "Remove key" }));
    expect(confirm).toHaveBeenCalledWith("Remove the key for api.anthropic.com?");
    expect(await screen.findByText("No key is set.")).toBeInTheDocument();
    expect(bridge.assistantRemoveKey).toHaveBeenCalledWith("p1");
  });

  it("offers Close, not Cancel, once a key was removed: that took effect at once", async () => {
    settings = { ...EMPTY, providers: [ANTHROPIC], activeProviderId: "p1" };
    await open();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Remove key" }));
    expect(await screen.findByText("No key is set.")).toBeInTheDocument();
    expect(textButton("Close")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
  });

  it("removes no key while an answer runs, and asks nothing", async () => {
    settings = { ...EMPTY, providers: [ANTHROPIC], activeProviderId: "p1" };
    await open();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    useAssistantStore.setState({ running: true });
    try {
      await userEvent.click(screen.getByRole("button", { name: "Remove key" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("Wait until the assistant's answer is complete, then remove the key.");
      expect(confirm).not.toHaveBeenCalled();
      expect(bridge.assistantRemoveKey).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    } finally {
      useAssistantStore.setState({ running: false });
    }
  });

  it("says in one sentence when the key is kept for the session only", async () => {
    settings = { ...EMPTY, providers: [ANTHROPIC], activeProviderId: "p1", keyStorage: "session" };
    await open();
    expect(screen.getByText(SESSION_KEY_NOTE)).toBeInTheDocument();
  });

  it("shows why the main process did not save, and stays open", async () => {
    bridge.assistantSaveSettings.mockResolvedValueOnce({ ok: false, error: "Provider 1: choose a provider.", settings: EMPTY } as never);
    const onClose = await open();
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Provider 1: choose a provider.");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("saves nothing while an answer runs: a turn keeps the model and tool set it began with", async () => {
    const onClose = await open();
    useAssistantStore.setState({ running: true });
    try {
      await userEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("Wait until the assistant's answer is complete, then save.");
      expect(bridge.assistantSaveSettings).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      useAssistantStore.setState({ running: false });
    }
  });
});
