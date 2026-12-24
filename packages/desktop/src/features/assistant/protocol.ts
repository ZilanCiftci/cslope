/**
 * The AI assistant's shared protocol: what the page and the main process
 * exchange about tools, messages, the stream of an answer and the
 * settings. The page builds the tools and runs them (phase 2); the main
 * process turns these types into a provider's wire format and back
 * (electron/assistant). electron/ imports this file's types and its two
 * limits (`TOOL_NAME`, `MAX_CALL_ID`), so the two sides cannot drift apart.
 *
 * Types and those two constants only: the file imports nothing, so the
 * main process never loads page code.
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
/** A tool's name as the providers accept it; the main process refuses a request with any other. */
export const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;
/** The longest id of a tool call the main process accepts. */
export const MAX_CALL_ID = 256;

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

/**
 * A block of the model's thinking, as the Anthropic API returns it: its
 * text (often empty: the API leaves it out by default) and its signature,
 * or a redacted block. Opaque to the app: it is shown nowhere and is sent
 * back unchanged with the tool results of the same turn, as the API
 * requires; the chat completions format has no place for it.
 */
export type AssistantThinking =
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "redacted_thinking"; data: string };

/**
 * The order in which the blocks of an assistant message came (issue #267):
 * "thinking" is the next block of `thinking`, "call" the next of
 * `toolCalls`, and {text: n} the next n characters of `text` (one text
 * block; text split by a thinking block or a call is two entries). It
 * names every block and every character exactly once.
 */
export type AssistantBlockOrder = ("thinking" | "call" | { text: number })[];

/** One message of the conversation. */
export type AssistantMessage =
  | { role: "user"; text: string }
  | {
      role: "assistant";
      text: string;
      toolCalls: AssistantToolCall[];
      thinking?: AssistantThinking[];
      /**
       * Set when the blocks came in another order than thinking, text,
       * calls: the Anthropic API wants them back as it sent them. Without
       * it, that order is the one written.
       */
      order?: AssistantBlockOrder;
    }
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
 * The stream of an answer, as the page receives it, in the order of the
 * answer's blocks (the page keeps that order, `AssistantBlockOrder`). It
 * ends with exactly one "stop" or "error" event.
 */
export type AssistantStreamEvent =
  | { type: "text"; text: string }
  | { type: "tool_call"; call: AssistantToolCall }
  /** A complete thinking block (Anthropic only), to be sent back with the turn's tool results. */
  | { type: "thinking"; block: AssistantThinking }
  | { type: "stop"; reason: AssistantStopReason }
  /** One sentence for the user saying what went wrong and what to do. */
  | { type: "error"; message: string };

/** The providers: the Anthropic Messages API, or an OpenAI-compatible chat completions endpoint. */
export type AssistantProviderKind = "anthropic" | "openai-compatible";

/** The effort levels offered in the panel (the API's own names). */
export type AssistantEffort = "low" | "medium" | "high";

/** A model the user ticked, as the page sees it. */
export interface AssistantModelView {
  /** The model's name as the provider gives it (what requests name). */
  id: string;
  /** The provider's display name for it, or the id. */
  name: string;
  /**
   * The effort levels the model takes, from the provider's model list
   * ([]: none known, so no effort is sent and the selector shows none).
   */
  efforts: AssistantEffort[];
  /** The level chosen for this model (null: the model's own default, nothing sent). */
  effort: AssistantEffort | null;
}

/** A provider set up in File › Assistant settings, as the page sees it (never its key). */
export interface AssistantProviderView {
  /** Given by the main process; stable while the provider exists. */
  id: string;
  kind: AssistantProviderKind;
  /** The name shown in the selector and the settings. */
  name: string;
  /** The OpenAI-compatible endpoint's base URL ("" for Anthropic). */
  baseUrl: string;
  /** The host its requests go to (null: the base URL is not valid). */
  host: string | null;
  hasKey: boolean;
  /** Its host when the user consented to sending there, else null. */
  consentHost: string | null;
  /** The ticked models, in the order shown in the selector. */
  models: AssistantModelView[];
}

/**
 * The settings as the page sees them. Never a key: only whether one is
 * set, and where keys are kept. The fields from `provider` to
 * `consentHost` describe the active choice (the model picked in the
 * panel's selector), so that the panel can say where requests go.
 */
export interface AssistantSettingsView {
  providers: AssistantProviderView[];
  /** The provider of the active model (null: none chosen). */
  activeProviderId: string | null;
  /** null: no provider set up yet. */
  provider: AssistantProviderKind | null;
  /** The OpenAI-compatible endpoint's base URL ("" for Anthropic or none). */
  baseUrl: string;
  /** The active model's id ("" when none is ticked). */
  model: string;
  /** The host requests go to (with its port when it has one); null without a provider. */
  host: string | null;
  hasKey: boolean;
  /**
   * Where keys are kept: "encrypted" (by the operating system's key store,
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

/** One provider as the settings screen saves it. */
export interface AssistantProviderUpdate {
  /** The provider's id, or null for one added in this edit (the main process gives it one). */
  id: string | null;
  kind: AssistantProviderKind;
  name: string;
  baseUrl: string;
  /** A new key to keep (replacing any); undefined or "": keep the key as it is. */
  key?: string;
  /** The ticked models' ids, in order. */
  models: string[];
}

/**
 * What the settings screen saves: the whole list of providers (one left
 * out is removed, with its key), the hosts the user consented to, and the
 * switches.
 */
export interface AssistantSettingsUpdate {
  providers: AssistantProviderUpdate[];
  /**
   * The hosts named in a consent the user gave (one per host, whichever
   * provider it was given for). Only hosts of the saved providers are kept.
   */
  consentHosts: string[];
  sendProjectInfo: boolean;
  sendSheetImage: boolean;
  basicTools: boolean;
}

/** The model picked in the panel, and its effort (undefined: keep the effort remembered for it). */
export interface AssistantSelection {
  providerId: string;
  model: string;
  effort?: AssistantEffort | null;
}

/** The models a provider offers, fetched by the main process from its own host. */
export type AssistantModelListResult =
  | { ok: true; models: { id: string; name: string; efforts: AssistantEffort[] }[] }
  | { ok: false; error: string };

/** The main process's answer to a save: the settings now, or why they were not saved. */
export type AssistantSettingsResult =
  | { ok: true; settings: AssistantSettingsView }
  | { ok: false; error: string; settings: AssistantSettingsView };
