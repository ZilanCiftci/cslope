/**
 * Where the assistant's requests go: the provider's base URL and its host,
 * the host the consent names. Shared by the settings screen (to name the
 * host in the consent before the settings are saved) and the main process
 * (which decides where requests go; electron/assistant imports this file).
 */
import type { AssistantProviderKind } from "./protocol";

/** The Anthropic API's base URL; its host is fixed. */
export const ANTHROPIC_BASE_URL = "https://api.anthropic.com/v1";

export type EndpointResult =
  | { ok: true; /** without a trailing "/" */ baseUrl: string; host: string }
  | { ok: false; error: string };

/** Hosts on this computer, the only ones that may be reached over plain http. */
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function resolveEndpoint(provider: AssistantProviderKind, baseUrl: string): EndpointResult {
  if (provider === "anthropic") return { ok: true, baseUrl: ANTHROPIC_BASE_URL, host: new URL(ANTHROPIC_BASE_URL).host };
  const text = baseUrl.trim();
  if (!text) return { ok: false, error: "Enter the base URL of the endpoint, for example http://localhost:11434/v1." };
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, error: "The base URL is not a valid address. Enter it with https:// or http://." };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return { ok: false, error: "The base URL must start with https:// or http://." };
  }
  if (url.protocol === "http:" && !LOOPBACK.has(url.hostname)) {
    return { ok: false, error: "Use an https:// address; plain http:// is allowed only for a server on this computer (localhost)." };
  }
  if (url.username || url.password) {
    return { ok: false, error: "Leave the user name and password out of the base URL; enter a key instead." };
  }
  if (url.search || url.hash) return { ok: false, error: "Remove the query or fragment (? or #) from the base URL." };
  return { ok: true, baseUrl: `${url.origin}${url.pathname}`.replace(/\/+$/, ""), host: url.host };
}
