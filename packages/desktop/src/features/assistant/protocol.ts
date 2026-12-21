/**
 * The AI assistant's shared protocol: what the page and the main process
 * exchange about tools, messages, the stream of an answer and the
 * settings. The page builds the tools and runs them (phase 2); the main
 * process turns these types into a provider's wire format and back
 * (electron/assistant). electron/ imports this file's types (type-only
 * imports, erased in the build), so the two sides cannot drift apart.
 *
 * Types only: no code, so the main process never loads page code.
 */

/** A JSON Schema object describing a tool's input (`type: "object"` at the top). */
export interface JsonSchemaObject {
  type: "object";
  properties?: Record<string, unknown>;
  required?: string[];
  [keyword: string]: unknown;
}

/** A tool the model may call. */
export interface AssistantTool {
  /** Letters, digits, "_" and "-", at most 64 characters (what both providers accept). */
  name: string;
  description: string;
  inputSchema: JsonSchemaObject;
  /**
   * Ask the server to hold the call's input to the schema (OpenAI-compatible
   * endpoints: the function's `strict`); servers that do not support it
   * ignore it. Only on schemas written for it: every property required
   * (optional ones nullable) and no other properties.
   */
  strict?: boolean;
}

/** An image sent with a tool result: the sheet (get_sheet_image), a PNG. */
export interface AssistantImage {
  mediaType: "image/png";
  /** The image's bytes, base64. */
  data: string;
}

/** A tool call from the model, complete (its input parsed from the stream). */
export interface AssistantToolCall {
  /** The provider's id of the call; the result names it. */
  id: string;
  name: string;
  input: unknown;
}

/** The result of a tool call, back to the model. */
export interface AssistantToolResult {
  /** The id of the call it answers. */
  id: string;
  content: string;
  /** The call failed or was invalid; `content` says why. */
  isError?: boolean;
  /**
   * Images that go with the result: only from get_sheet_image, which is
   * offered only when the user turned on sending the sheet as an image
   * (the main process refuses a request with an image otherwise).
   */
  images?: AssistantImage[];
}

/** One message of the conversation. */
export type AssistantMessage =
  | { role: "user"; text: string }
  | { role: "assistant"; text: string; toolCalls: AssistantToolCall[] }
  | { role: "tool"; results: AssistantToolResult[] };

/** What the page asks the main process to send. */
export interface AssistantStreamRequest {
  /** Instructions for the model (the provider's system prompt); optional. */
  system?: string;
  messages: AssistantMessage[];
  tools: AssistantTool[];
}

/**
 * Why an answer stopped: it is complete ("end"), it waits for the results
 * of its tool calls ("tool_calls"), it reached the length limit
 * ("max_tokens"), the user cancelled it ("cancelled"), or another reason
 * the provider gave ("other").
 */
export type AssistantStopReason = "end" | "tool_calls" | "max_tokens" | "cancelled" | "other";

/**
 * The stream of an answer, as the page receives it. It ends with exactly
 * one "stop" or "error" event.
 */
export type AssistantStreamEvent =
  | { type: "text"; text: string }
  | { type: "tool_call"; call: AssistantToolCall }
  | { type: "stop"; reason: AssistantStopReason }
  /** One sentence for the user saying what went wrong and what to do. */
  | { type: "error"; message: string };

/** The providers: the Anthropic Messages API, or an OpenAI-compatible chat completions endpoint. */
export type AssistantProviderKind = "anthropic" | "openai-compatible";

/**
 * The settings as the page sees them. Never the key: only whether one is
 * set, and where it is kept.
 */
export interface AssistantSettingsView {
  /** null: no provider set up yet. */
  provider: AssistantProviderKind | null;
  /** The OpenAI-compatible endpoint's base URL ("" for Anthropic or none). */
  baseUrl: string;
  model: string;
  /** The host requests go to (with its port when it has one); null without a provider. */
  host: string | null;
  hasKey: boolean;
  /**
   * Where a key is kept: "encrypted" (by the operating system's key store,
   * in a file in the user data folder) or "session" (no key store: in
   * memory until the app closes).
   */
  keyStorage: "encrypted" | "session";
  /** The host the user consented to send to (null: none); requests need it to equal `host`. */
  consentHost: string | null;
  /** Send the project information (title, client, names). Off by default. */
  sendProjectInfo: boolean;
  /** Send the sheet as an image. Off by default. */
  sendSheetImage: boolean;
  /**
   * The basic tool set, for small models (on a model server on this
   * computer): six tools with short descriptions and the model described
   * in a few lines, instead of every tool with its full schema. Off by default.
   */
  basicTools: boolean;
}

/** What the settings screen saves. */
export interface AssistantSettingsUpdate {
  provider: AssistantProviderKind;
  baseUrl: string;
  model: string;
  /** A new key to keep (replacing any); undefined or "": keep the key as it is. */
  key?: string;
  /**
   * The host named in the consent the user gave, or null to withdraw it.
   * Recorded only when it is the host these settings send to.
   */
  consentHost: string | null;
  sendProjectInfo: boolean;
  sendSheetImage: boolean;
  basicTools: boolean;
}

/** The main process's answer to a save: the settings now, or why they were not saved. */
export type AssistantSettingsResult =
  | { ok: true; settings: AssistantSettingsView }
  | { ok: false; error: string; settings: AssistantSettingsView };
