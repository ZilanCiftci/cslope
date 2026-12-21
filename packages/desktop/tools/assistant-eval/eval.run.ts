/**
 * The evaluation run itself, inside the app's test environment (jsdom and
 * the engine, as the renderer tests have them), so that the conversation,
 * the tools and the store run as in the app. Started by run.ts with the
 * settings in environment variables; never part of the test suite (the
 * file name does not end in .test.ts, and the suite's config does not list it).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, it } from "vitest";
import { installEngineWorker } from "../../src/features/assistant/tools/engine-worker";
import { readConfig } from "./config";
import { referenceFetch, runTasks, scriptedEndpoint } from "./harness";
import { reportName, summarize, toJson, toMarkdown } from "./report";
import { TASKS } from "./tasks";

function commit(): string | undefined {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return undefined;
  }
}

// The analysis runs in this process, one thread (jsdom has no Web Workers).
let engine: ReturnType<typeof installEngineWorker>;
beforeAll(() => {
  engine = installEngineWorker();
});
afterAll(() => engine.restore());

it("plays the assistant's evaluation tasks", async () => {
  const config = readConfig(process.env);
  const unknown = config.only.filter((id) => !TASKS.some((t) => t.id === id));
  if (unknown.length > 0) throw new Error(`No task ${unknown.join(", ")}. The tasks are ${TASKS.map((t) => t.id).join(", ")}.`);
  const tasks = config.only.length ? TASKS.filter((t) => config.only.includes(t.id)) : TASKS;
  const endpoint = config.endpoint ?? scriptedEndpoint(config.scriptedProvider);
  const network = (url: string, init: RequestInit) => fetch(url, init);

  const runs = await runTasks(tasks, {
    endpoint,
    askForUsage: config.askForUsage,
    repeat: config.repeat,
    fetchFor: (task) => (config.endpoint ? network : referenceFetch(config.scriptedProvider, task)),
    onRun: (r) => console.log(`${r.task} #${r.run}: ${r.outcome} (${r.turns} turns, ${(r.ms / 1000).toFixed(1)} s)${r.notes.length ? ` - ${r.notes.join(" ")}` : ""}`),
  });

  const report = summarize(
    {
      date: new Date().toISOString(),
      provider: config.endpoint ? endpoint.provider : `${endpoint.provider} (scripted)`,
      host: endpoint.config.host,
      model: endpoint.config.model,
      ...(endpoint.config.effort ? { effort: endpoint.config.effort } : {}),
      commit: commit(),
    },
    runs,
  );
  const out = resolve(config.out);
  mkdirSync(out, { recursive: true });
  const name = reportName(report.info);
  writeFileSync(join(out, `${name}.md`), toMarkdown(report));
  writeFileSync(join(out, `${name}.json`), toJson(report));
  console.log(`\n${toMarkdown(report)}\nWritten to ${join(out, name)}.md and .json`);
}, 24 * 60 * 60 * 1000);
