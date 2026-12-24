/**
 * Runs the assistant's evaluation (README.md): checks the settings, then
 * starts eval.run.ts in the app's test environment with them in its
 * environment. From packages/desktop:
 *
 *   CSLOPE_EVAL_KEY=… bun tools/assistant-eval/run.ts --provider anthropic --model <name>
 *   bun tools/assistant-eval/run.ts --provider openai-compatible --base-url http://localhost:8080/v1 --model <name>
 *   bun tools/assistant-eval/run.ts --scripted
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { flagsToEnv, readConfig } from "./config";

const desktop = fileURLToPath(new URL("../..", import.meta.url));

let flags: Record<string, string>;
try {
  flags = flagsToEnv(process.argv.slice(2));
  // Checked here, before anything starts: nothing is sent without a provider given now.
  readConfig({ ...process.env, ...flags });
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(2);
}

const result = spawnSync("npx", ["vitest", "run", "--config", "tools/assistant-eval/vitest.config.ts"], {
  cwd: desktop,
  stdio: "inherit",
  env: { ...process.env, ...flags },
  shell: process.platform === "win32",
});
if (result.error) console.error(`The tests could not be started: ${result.error.message}`);
process.exit(result.status ?? 1);
