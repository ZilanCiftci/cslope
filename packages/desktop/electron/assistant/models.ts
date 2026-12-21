/**
 * A provider's model list, fetched by the main process from the
 * provider's own host (through `hostGuardedFetch`: no other host, no
 * redirect), only once the user consented to that host. Read 2026-12-21:
 *
 * - The Anthropic API, "List Models" (platform.claude.com/docs/en/api/models/list):
 *   GET {base}/models?limit=… with x-api-key and anthropic-version; the
 *   answer is {data: ModelInfo[], has_more, last_id}, paged with after_id.
 *   Fields used: id, display_name, capabilities.effort ({supported, low,
 *   medium, high: {supported}}), capabilities.thinking.supported and
 *   max_tokens (the largest max_tokens the model takes).
 * - OpenAI-compatible endpoints, "List models"
 *   (developers.openai.com/api/reference/resources/models/methods/list):
 *   GET {base}/models with Authorization: Bearer <key> (left out without a
 *   key); the answer is {object: "list", data: [{id, object, created,
 *   owned_by}]}, not paged. Nothing in it says whether a model takes
 *   `reasoning_effort`, so no effort is offered for these models.
 *
 * A list that cannot be fetched or read gives an error sentence; the user
 * can still type a model's name.
 */
import type { AssistantEffort, AssistantProviderKind } from "../../src/features/assistant/protocol";
import { ANTHROPIC_VERSION } from "./anthropic";
import { isAbort, readBodyText, type FetchLike, type ProviderConfig } from "./provider";
import { EFFORTS, MAX_MODEL, type ListedModel } from "./settings";

/** The most models kept from one list (a hosted service can list hundreds). */
export const MAX_LISTED = 500;
/** The most pages asked of the Anthropic API (1000 models each). */
const MAX_PAGES = 5;
/** One page of a list of models, as text: far above a real one. */
const MAX_LIST_BYTES = 2_000_000;
/** A list that takes longer than this is given up. */
export const LIST_TIMEOUT_MS = 15_000;

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const validId = (v: unknown): v is string => typeof v === "string" && !!v.trim() && v.length <= MAX_MODEL && !CONTROL.test(v);
const supported = (v: unknown) => !!v && typeof v === "object" && (v as { supported?: unknown }).supported === true;

/** One entry of the Anthropic list, or null when it is not one. */
export function anthropicListedModel(raw: unknown): ListedModel | null {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  if (!validId(r.id)) return null;
  const caps = (r.capabilities && typeof r.capabilities === "object" ? r.capabilities : {}) as Record<string, unknown>;
  const effort = (caps.effort && typeof caps.effort === "object" ? caps.effort : {}) as Record<string, unknown>;
  const efforts: AssistantEffort[] = supported(effort) ? EFFORTS.filter((level) => supported(effort[level])) : [];
  const name = typeof r.display_name === "string" && r.display_name.trim() && r.display_name.length <= MAX_MODEL && !CONTROL.test(r.display_name)
    ? r.display_name.trim()
    : r.id;
  return {
    id: r.id,
    name,
    efforts,
    thinking: supported(caps.thinking),
    maxTokens: typeof r.max_tokens === "number" && Number.isInteger(r.max_tokens) && r.max_tokens > 0 ? r.max_tokens : null,
  };
}

/** One entry of an OpenAI-compatible list: only its id is used. */
export function chatListedModel(raw: unknown): ListedModel | null {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  if (!validId(r.id)) return null;
  return { id: r.id, name: r.id, efforts: [], thinking: false, maxTokens: null };
}

export type ModelListOutcome = { ok: true; models: ListedModel[] } | { ok: false; error: string };

const TYPE_IT = "Type the model's name instead.";

async function getJson(
  fetchFn: FetchLike,
  url: string,
  headers: Record<string, string>,
  host: string,
  signal: AbortSignal,
): Promise<{ error: string } | { json: unknown }> {
  let response: Response;
  try {
    response = await fetchFn(url, { method: "GET", headers: { accept: "application/json", ...headers }, signal });
  } catch (err) {
    if (isAbort(err, signal)) return { error: `${host} did not send its list of models in time. ${TYPE_IT}` };
    return { error: `Could not reach ${host}. Check the address and the network connection, or type the model's name.` };
  }
  if (response.status === 401 || response.status === 403) return { error: `${host} did not accept the key. Check the key.` };
  if (!response.ok) return { error: `${host} did not send a list of models (HTTP ${response.status}). ${TYPE_IT}` };
  try {
    const text = await readBodyText(response, MAX_LIST_BYTES);
    if (text === null) throw new Error("too long");
    const json: unknown = JSON.parse(text);
    return { json };
  } catch {
    return { error: `${host} sent a list of models cSlope could not read. ${TYPE_IT}` };
  }
}

/** Fetch the models of one provider (the caller passes fetch limited to its host). */
export async function fetchModelList(
  kind: AssistantProviderKind,
  config: ProviderConfig,
  fetchFn: FetchLike,
  signal: AbortSignal = AbortSignal.timeout(LIST_TIMEOUT_MS),
): Promise<ModelListOutcome> {
  const models: ListedModel[] = [];
  const seen = new Set<string>();
  const add = (m: ListedModel | null) => {
    if (m && !seen.has(m.id) && models.length < MAX_LISTED) {
      seen.add(m.id);
      models.push(m);
    }
  };
  const unreadable = { ok: false as const, error: `${config.host} sent a list of models cSlope could not read. ${TYPE_IT}` };
  if (kind === "anthropic") {
    let after: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const query = `limit=1000${after ? `&after_id=${encodeURIComponent(after)}` : ""}`;
      const got = await getJson(
        fetchFn,
        `${config.baseUrl}/models?${query}`,
        { "x-api-key": config.key ?? "", "anthropic-version": ANTHROPIC_VERSION },
        config.host,
        signal,
      );
      if ("error" in got) return { ok: false, error: got.error };
      const body = (got.json && typeof got.json === "object" ? got.json : {}) as { data?: unknown; has_more?: unknown; last_id?: unknown };
      if (!Array.isArray(body.data)) return unreadable;
      body.data.forEach((m) => add(anthropicListedModel(m)));
      if (body.has_more !== true || typeof body.last_id !== "string" || models.length >= MAX_LISTED) break;
      after = body.last_id;
    }
  } else {
    const got = await getJson(
      fetchFn,
      `${config.baseUrl}/models`,
      config.key ? { authorization: `Bearer ${config.key}` } : {},
      config.host,
      signal,
    );
    if ("error" in got) return { ok: false, error: got.error };
    const body = (got.json && typeof got.json === "object" ? got.json : {}) as { data?: unknown };
    if (!Array.isArray(body.data)) return unreadable;
    body.data.forEach((m) => add(chatListedModel(m)));
  }
  if (!models.length) return { ok: false, error: `${config.host} lists no models. ${TYPE_IT}` };
  return { ok: true, models };
}
