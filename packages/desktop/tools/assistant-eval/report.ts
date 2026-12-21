/** The runner's table: Markdown for reading, JSON for comparing runs. */
import type { Outcome, TaskRun } from "./harness";

export interface RunInfo {
  /** ISO 8601. */
  date: string;
  /** "anthropic" or "openai-compatible", and "(scripted)" without a network. */
  provider: string;
  /** The host requests went to (never the key). */
  host: string;
  model: string;
  /** The effort level sent (--effort), when one was. */
  effort?: string;
  /** The app's commit, when known. */
  commit?: string;
}

export interface Report {
  info: RunInfo;
  summary: Record<Outcome, number> & { tasks: number; turns: number; inputTokens: number | null; outputTokens: number | null; ms: number };
  runs: TaskRun[];
}

export function summarize(info: RunInfo, runs: TaskRun[]): Report {
  const count = (o: Outcome) => runs.filter((r) => r.outcome === o).length;
  const played = runs.filter((r) => r.outcome !== "skipped");
  const sum = (key: "inputTokens" | "outputTokens") =>
    played.some((r) => r[key] !== null) ? played.reduce((a, r) => a + (r[key] ?? 0), 0) : null;
  return {
    info,
    summary: {
      tasks: runs.length,
      solved: count("solved"),
      wrong: count("wrong"),
      refused: count("refused"),
      error: count("error"),
      skipped: count("skipped"),
      turns: played.reduce((a, r) => a + r.turns, 0),
      inputTokens: sum("inputTokens"),
      outputTokens: sum("outputTokens"),
      ms: played.reduce((a, r) => a + r.ms, 0),
    },
    runs,
  };
}

const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
const tokens = (n: number | null) => (n === null ? "–" : String(n));
const seconds = (ms: number) => (ms / 1000).toFixed(1);

export function toMarkdown(report: Report): string {
  const { info, summary: s } = report;
  const played = s.tasks - s.skipped;
  const lines = [
    `# Assistant evaluation, ${info.date.slice(0, 10)}`,
    "",
    `Provider ${info.provider}, host ${info.host}, model ${info.model}${info.effort ? `, effort ${info.effort}` : ""}${info.commit ? `, app at ${info.commit}` : ""}.`,
    "",
    `Solved ${s.solved} of ${played} played (wrong ${s.wrong}, refused ${s.refused}, error ${s.error}; skipped ${s.skipped}). ` +
      `${s.turns} turns, ${tokens(s.inputTokens)} input and ${tokens(s.outputTokens)} output tokens, ${seconds(s.ms)} s.`,
    "",
    "| Task | Run | Outcome | Turns | Tool calls | Input tokens | Output tokens | Time (s) | Notes |",
    "|---|---|---|---|---|---|---|---|---|",
    ...report.runs.map((r) =>
      `| ${cell(r.task)} | ${r.run} | ${r.outcome} | ${r.turns} | ${r.toolCalls} | ${tokens(r.inputTokens)} | ${tokens(r.outputTokens)} | ${seconds(r.ms)} | ${cell(r.notes.join(" "))} |`,
    ),
    "",
  ];
  return lines.join("\n");
}

export function toJson(report: Report): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

/** A file name for a run: the date and the model, safe on every system. */
export function reportName(info: RunInfo): string {
  const stamp = info.date.replace(/[:.]/g, "-").replace(/Z$/, "");
  const model = info.model.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 60);
  return `${stamp}_${model}`;
}
