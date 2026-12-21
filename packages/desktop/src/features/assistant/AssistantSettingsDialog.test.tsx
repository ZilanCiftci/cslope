import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AssistantSettingsDialog, SESSION_KEY_NOTE } from "./AssistantSettingsDialog";
import { consentText } from "./consent";
import type { AssistantSettingsUpdate, AssistantSettingsView } from "./protocol";

const EMPTY: AssistantSettingsView = {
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

let settings: AssistantSettingsView;
const bridge = {
  assistantGetSettings: vi.fn(() => Promise.resolve(settings)),
  assistantSaveSettings: vi.fn((u: AssistantSettingsUpdate) =>
    Promise.resolve({ ok: true as const, settings: { ...settings, ...u, hasKey: settings.hasKey || !!u.key } }),
  ),
  assistantRemoveKey: vi.fn(() => Promise.resolve({ ...settings, hasKey: false })),
};

beforeEach(() => {
  settings = { ...EMPTY };
  Object.defineProperty(window, "cslope", { value: bridge, configurable: true, writable: true });
});
afterEach(() => {
  Reflect.deleteProperty(window, "cslope");
  vi.restoreAllMocks();
});

async function open() {
  const onClose = vi.fn();
  render(<AssistantSettingsDialog onClose={onClose} />);
  await screen.findByRole("group", { name: "Provider" });
  return onClose;
}

describe("AI assistant settings", () => {
  it("is marked experimental and starts with Anthropic, no key and no consent", async () => {
    await open();
    const dialog = screen.getByRole("dialog", { name: "AI assistant" });
    expect(dialog).toHaveTextContent("Experimental");
    expect(screen.getByRole("button", { name: "Anthropic" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("Requests go to api.anthropic.com.")).toBeInTheDocument();
    expect(screen.getByText("No key is set.")).toBeInTheDocument();
    expect(screen.getByText(consentText("api.anthropic.com"))).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: /Allow sending to api\.anthropic\.com/ })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: /Send the project information/ })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: /Send the sheet as an image/ })).not.toBeChecked();
  });

  it("saves an OpenAI-compatible server with the consent naming its host", async () => {
    const onClose = await open();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "OpenAI-compatible" }));
    await user.type(screen.getByLabelText("Base URL"), "http://localhost:11434/v1");
    await user.type(screen.getByLabelText("Model"), "fixture-model");
    expect(screen.getByText(consentText("localhost:11434"))).toBeInTheDocument();
    await user.click(screen.getByRole("checkbox", { name: /Allow sending to localhost:11434/ }));
    expect(screen.getByRole("checkbox", { name: /Basic tool set/ })).not.toBeChecked();
    await user.click(screen.getByRole("checkbox", { name: /Basic tool set/ }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(bridge.assistantSaveSettings).toHaveBeenCalledWith({
      provider: "openai-compatible",
      baseUrl: "http://localhost:11434/v1",
      model: "fixture-model",
      key: undefined,
      consentHost: "localhost:11434",
      sendProjectInfo: false,
      sendSheetImage: false,
      basicTools: true,
    });
  });

  it("says what is wrong with a base URL, and allows no consent without a host", async () => {
    await open();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "OpenAI-compatible" }));
    await user.type(screen.getByLabelText("Base URL"), "http://llm.example.com/v1");
    expect(
      screen.getByText("Use an https:// address; plain http:// is allowed only for a server on this computer (localhost)."),
    ).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: /Allow sending to the host above/ })).toBeDisabled();
  });

  it("never shows a key: only whether one is set; a new one is sent once and the field starts empty", async () => {
    settings = { ...EMPTY, provider: "anthropic", host: "api.anthropic.com", model: "m", hasKey: true, consentHost: "api.anthropic.com" };
    const onClose = await open();
    expect(screen.getByText("A key is set for api.anthropic.com.")).toBeInTheDocument();
    const field = screen.getByLabelText("New key");
    expect(field).toHaveAttribute("type", "password");
    expect(field).toHaveValue("");
    expect(screen.getByRole("checkbox", { name: /Allow sending to api\.anthropic\.com/ })).toBeChecked();
    const user = userEvent.setup();
    await user.type(field, "test-key-not-real");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(bridge.assistantSaveSettings.mock.calls[0][0]).toMatchObject({ key: "test-key-not-real", consentHost: "api.anthropic.com" });
  });

  it("removes the key after a confirmation naming the host", async () => {
    settings = { ...EMPTY, provider: "anthropic", host: "api.anthropic.com", model: "m", hasKey: true };
    await open();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    await userEvent.click(screen.getByRole("button", { name: "Remove key" }));
    expect(confirm).toHaveBeenCalledWith("Remove the key for api.anthropic.com?");
    expect(await screen.findByText("No key is set.")).toBeInTheDocument();
    expect(bridge.assistantRemoveKey).toHaveBeenCalled();
  });

  it("says in one sentence when the key is kept for the session only", async () => {
    settings = { ...EMPTY, keyStorage: "session" };
    await open();
    expect(screen.getByText(SESSION_KEY_NOTE)).toBeInTheDocument();
  });

  it("shows why the main process did not save, and stays open", async () => {
    bridge.assistantSaveSettings.mockResolvedValueOnce({ ok: false, error: "Enter the model name, as the provider names it.", settings: EMPTY } as never);
    const onClose = await open();
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Enter the model name, as the provider names it.");
    expect(onClose).not.toHaveBeenCalled();
  });
});
