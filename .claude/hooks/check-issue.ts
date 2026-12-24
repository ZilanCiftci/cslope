/**
 * PreToolUse hook for writing a GitHub issue: an issue created (or a body
 * replaced) by Claude must have the sections of "Issues written by Claude"
 * in .claude/workflow.md. Exit code 2 blocks the call and the message goes
 * back to Claude, which completes the issue and tries again.
 *
 * Two ways of writing an issue are checked:
 * - `gh api … repos/<owner>/<repo>/issues[/<n>]` in a Bash command, with
 *   the issue in a JSON file (`--input file.json`: title, labels, body).
 *   A body given any other way (-f body=…, -F body=@file, --input -)
 *   cannot be read here and is refused: use --input with a file.
 * - the GitHub MCP tool `issue_write`.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

type Issue = { method?: string; body?: string; labels?: string[]; title?: string };
type Input = { tool_name?: string; cwd?: string; tool_input?: Issue & { command?: string } };

/** The issue a `gh api` command writes, null when it writes none, or a refusal. */
export function issueOfCommand(command: string, cwd: string, read: (path: string) => string = (p) => readFileSync(p, "utf8")): Issue | null | { refuse: string } {
  // One command at a time: the part of the line that calls gh api on an issue.
  for (const part of command.split(/&&|\|\||;|\n|\|/)) {
    const words = part.match(/"[^"]*"|'[^']*'|\S+/g)?.map((w) => w.replace(/^(["'])(.*)\1$/, "$2")) ?? [];
    const gh = words.indexOf("gh");
    if (gh < 0 || words[gh + 1] !== "api") continue;
    const args = words.slice(gh + 2);
    const target = args.map((w) => /^\/?repos\/[^/]+\/[^/]+\/issues(?:\/(\d+))?\/?$/.exec(w)).find(Boolean);
    if (!target) continue;
    const value = (...names: string[]) => {
      const at = args.findIndex((w) => names.includes(w) || names.some((n) => n.startsWith("--") && w.startsWith(`${n}=`)));
      if (at < 0) return undefined;
      return names.includes(args[at]) ? args[at + 1] : args[at].slice(args[at].indexOf("=") + 1);
    };
    const fields = args.filter((w, i) => ["-f", "-F", "--field", "--raw-field"].includes(args[i - 1] ?? "")).map((w) => w.split("=")[0]);
    const input = value("--input");
    const verb = (value("-X", "--method") ?? (input !== undefined || fields.length ? "POST" : "GET")).toUpperCase();
    const number = target[1];
    if (verb === "GET" || verb === "DELETE") continue;
    const method = number ? "update" : "create";
    if (fields.includes("body") || (method === "create" && input === undefined)) {
      return { refuse: "Write the issue as a JSON file (title, labels, body) and pass it with --input <file>, so that its sections can be checked." };
    }
    if (input === undefined) continue; // an update of other fields (state, labels)
    if (input === "-") return { refuse: "Pass the issue with --input <file>, not on standard input, so that its sections can be checked." };
    let doc: Issue;
    try {
      doc = JSON.parse(read(resolve(cwd, input))) as Issue;
    } catch {
      return { refuse: `The issue's file ${input} could not be read as JSON.` };
    }
    return { method, body: doc.body, labels: doc.labels, title: doc.title };
  }
  return null;
}

/** What the issue lacks, empty when it meets the bar. */
export function missingParts(t: Issue): string[] {
  // Only a new issue, or an update that replaces the body.
  if (t.method !== "create" && !(t.method === "update" && typeof t.body === "string")) return [];
  const body = t.body ?? "";
  const labels = (t.labels ?? []).map((l) => l.toLowerCase());
  const has = (heading: string) => new RegExp(`^##\\s+${heading}\\b`, "im").test(body);
  const isBug = labels.some((l) => l === "bug" || l === "wrong-result" || l === "import-export");
  const looks = labels.includes("ui");

  const missing: string[] = [];
  for (const h of ["Summary", "Plan", "Done when", "Related"]) if (!has(h)) missing.push(`## ${h}`);
  if (isBug) for (const h of ["Steps to reproduce", "Observed", "Cause"]) if (!has(h)) missing.push(`## ${h}`);
  if (has("Done when") && !/^\s*- \[ \]/m.test(body.split(/^##\s+Done when/im)[1] ?? "")) missing.push("a checklist (- [ ] …) under ## Done when");
  if ((isBug || looks) && !/!\[[^\]]*\]\(https?:\/\//.test(body) && !/```/.test(body)) missing.push("evidence: a screenshot (![…](https://raw.githubusercontent.com/ZilanCiftci/cslope/issue-assets/…)) or output in a code block");
  if (labels.length === 0 && t.method === "create") missing.push("labels: one type label and a size (see .github/labels.json)");

  return missing;
}

if (import.meta.main) {
  const raw = await new Response(Bun.stdin.stream()).text();
  let input: Input = {};
  try {
    input = JSON.parse(raw);
  } catch {
    process.exit(0);
  }
  let issue: Issue | null = input.tool_input ?? {};
  if (input.tool_name === "Bash") {
    const found = issueOfCommand(input.tool_input?.command ?? "", input.cwd ?? process.cwd());
    if (found && "refuse" in found) {
      console.error(found.refuse);
      process.exit(2);
    }
    issue = found;
  }
  const missing = issue ? missingParts(issue) : [];
  if (missing.length > 0) {
    console.error(
      `This issue does not meet "Issues written by Claude" (.claude/workflow.md); use the issue skill. Missing: ${missing.join("; ")}.`,
    );
    process.exit(2);
  }
  process.exit(0);
}
