/**
 * The runner's settings, from command-line flags or environment
 * variables, given at run time and never stored. Nothing is sent without
 * a provider, a model and either a key (Anthropic) or an explicit base URL
 * (an OpenAI-compatible endpoint); `--scripted` plays the tasks' reference
 * solutions instead, with no network at all.
 *
 *   --provider anthropic | openai-compatible   CSLOPE_EVAL_PROVIDER
 *   --base-url <url>                           CSLOPE_EVAL_BASE_URL   (OpenAI-compatible only)
 *   --model <name>                             CSLOPE_EVAL_MODEL
 *   --key-env <VARIABLE>                       the variable that holds the key (default CSLOPE_EVAL_KEY)
 *   --only <id,id,...>                         CSLOPE_EVAL_ONLY
 *   --repeat <n>                               CSLOPE_EVAL_REPEAT     (runs of each task, default 1)
 *   --out <folder>                             CSLOPE_EVAL_OUT        (default tools/assistant-eval/results)
 *   --no-usage                                 CSLOPE_EVAL_NO_USAGE=1 (do not ask an OpenAI-compatible endpoint for token counts)
 *   --basic-tools                              CSLOPE_EVAL_BASIC_TOOLS=1 (the basic tool set for small models)
 *   --effort low | medium | high               CSLOPE_EVAL_EFFORT     (sent as the provider's effort setting; see below)
 *   --scripted                                 CSLOPE_EVAL_SCRIPTED=1
 *
 * The key is read from an environment variable only, so that it does not
 * end up in the shell's history or the process list.
 *
 * `--effort` is sent as given, as the app sends the level picked in the
 * panel: `output_config.effort` to the Anthropic API (with room for
 * thinking in max_tokens) and `reasoning_effort` to an OpenAI-compatible
 * endpoint. Give it only for a model that takes it; the provider refuses
 * the request otherwise.
 */
import { resolveEndpoint } from "../../src/features/assistant/endpoint";
import type { AssistantEffort, AssistantProviderKind } from "../../src/features/assistant/protocol";
import { THINKING_MAX_TOKENS } from "../../electron/assistant/settings";
import type { EvalEndpoint } from "./providers";

export interface RunnerConfig {
  /** null: the scripted provider (no network). */
  endpoint: EvalEndpoint | null;
  /** The scripted provider's wire format. */
  scriptedProvider: AssistantProviderKind;
  only: string[];
  repeat: number;
  out: string;
  askForUsage: boolean;
}

export const DEFAULT_OUT = "tools/assistant-eval/results";
export const DEFAULT_KEY_ENV = "CSLOPE_EVAL_KEY";

/** The flags as the environment variables they stand for (what run.ts hands to the test process). */
export function flagsToEnv(argv: readonly string[]): Record<string, string> {
  const env: Record<string, string> = {};
  const valued: Record<string, string> = {
    "--provider": "CSLOPE_EVAL_PROVIDER",
    "--base-url": "CSLOPE_EVAL_BASE_URL",
    "--model": "CSLOPE_EVAL_MODEL",
    "--key-env": "CSLOPE_EVAL_KEY_ENV",
    "--only": "CSLOPE_EVAL_ONLY",
    "--repeat": "CSLOPE_EVAL_REPEAT",
    "--out": "CSLOPE_EVAL_OUT",
    "--effort": "CSLOPE_EVAL_EFFORT",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [flag, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    if (flag === "--scripted") env.CSLOPE_EVAL_SCRIPTED = "1";
    else if (flag === "--no-usage") env.CSLOPE_EVAL_NO_USAGE = "1";
    else if (flag === "--basic-tools") env.CSLOPE_EVAL_BASIC_TOOLS = "1";
    else if (flag === "--key") throw new Error("Give the key in an environment variable (CSLOPE_EVAL_KEY, or the one --key-env names), not on the command line.");
    else if (valued[flag]) {
      const value = inline ?? argv[++i];
      if (value === undefined || value.startsWith("--")) throw new Error(`${flag} needs a value.`);
      env[valued[flag]] = value;
    } else throw new Error(`Unknown argument ${arg}. See tools/assistant-eval/README.md.`);
  }
  return env;
}

/** The runner's settings from the environment, or an error saying what is missing. */
export function readConfig(env: Record<string, string | undefined>): RunnerConfig {
  const repeat = env.CSLOPE_EVAL_REPEAT ? Number(env.CSLOPE_EVAL_REPEAT) : 1;
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > 20) throw new Error("--repeat must be a whole number from 1 to 20.");
  const common = {
    only: (env.CSLOPE_EVAL_ONLY ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    repeat,
    out: env.CSLOPE_EVAL_OUT || DEFAULT_OUT,
    askForUsage: env.CSLOPE_EVAL_NO_USAGE !== "1",
  };
  const effortText = env.CSLOPE_EVAL_EFFORT?.trim();
  if (effortText && effortText !== "low" && effortText !== "medium" && effortText !== "high") {
    throw new Error('--effort must be "low", "medium" or "high".');
  }
  const effort = (effortText || undefined) as AssistantEffort | undefined;
  const provider = env.CSLOPE_EVAL_PROVIDER;
  if (provider !== undefined && provider !== "anthropic" && provider !== "openai-compatible") {
    throw new Error('--provider must be "anthropic" or "openai-compatible".');
  }
  if (env.CSLOPE_EVAL_SCRIPTED === "1") {
    return { ...common, endpoint: null, scriptedProvider: provider ?? "anthropic" };
  }
  if (!provider) throw new Error("Give --provider (anthropic or openai-compatible), or --scripted to run without a network.");
  const model = env.CSLOPE_EVAL_MODEL?.trim();
  if (!model) throw new Error("Give --model, the model's name as the provider gives it.");
  const keyEnv = env.CSLOPE_EVAL_KEY_ENV || DEFAULT_KEY_ENV;
  const key = env[keyEnv]?.trim() || null;
  if (provider === "anthropic" && !key) throw new Error(`Set the key in the environment variable ${keyEnv}; nothing is sent without it.`);
  if (provider === "openai-compatible" && !env.CSLOPE_EVAL_BASE_URL?.trim()) {
    throw new Error("Give --base-url, the endpoint's address before /chat/completions (http://localhost:<port>/v1 for a server on this computer).");
  }
  // The app's own rule: https, plain http only on this computer.
  const resolved = resolveEndpoint(provider, env.CSLOPE_EVAL_BASE_URL ?? "");
  if (!resolved.ok) throw new Error(resolved.error);
  return {
    ...common,
    endpoint: {
      provider,
      config: {
        baseUrl: resolved.baseUrl,
        host: resolved.host,
        model,
        key,
        ...(effort ? { effort, ...(provider === "anthropic" ? { maxTokens: THINKING_MAX_TOKENS } : {}) } : {}),
      },
      basicTools: env.CSLOPE_EVAL_BASIC_TOOLS === "1",
    },
    scriptedProvider: provider,
  };
}
