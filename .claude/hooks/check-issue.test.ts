/**
 * The issue hook: which commands it reads as writing an issue, and what it
 * finds missing. Run with `bun test ./.claude/hooks/check-issue.test.ts`.
 */
import { describe, expect, it } from "bun:test";
import { issueOfCommand, missingParts } from "./check-issue";

const GOOD = {
  title: "T",
  labels: ["enhancement", "size: small"],
  body: "## Summary\nx\n## Plan\n1. y\n## Done when\n- [ ] z\n## Related\n-",
};
const BAD = { title: "T", labels: ["bug"], body: "## Summary\nx" };
const files: Record<string, string> = { "/repo/good.json": JSON.stringify(GOOD), "/repo/bad.json": JSON.stringify(BAD), "/repo/text.md": "## Summary" };
const read = (path: string) => {
  if (!(path in files)) throw new Error("no such file");
  return files[path];
};
const of = (command: string) => issueOfCommand(command, "/repo", read);
const API = "gh api -X POST repos/owner/name/issues";

describe("which commands write an issue", () => {
  it("reads a new issue from the JSON file of --input", () => {
    expect(of(`${API} --input good.json`)).toEqual({ method: "create", ...GOOD });
    expect(of(`cd x && ${API} --input=/repo/bad.json --jq .number`)).toEqual({ method: "create", ...BAD });
    expect(of(`gh api repos/owner/name/issues --input good.json`)).toMatchObject({ method: "create" });
  });

  it("reads an update that replaces the body, and passes an update of other fields", () => {
    expect(of("gh api -X PATCH repos/owner/name/issues/12 --input bad.json")).toEqual({ method: "update", ...BAD });
    expect(of("gh api -X PATCH repos/owner/name/issues/12 -f state=closed -f state_reason=not_planned")).toBeNull();
  });

  it("refuses a body it cannot read", () => {
    expect(of(`${API} -f title=T -f body='hello there'`)).toHaveProperty("refuse");
    expect(of(`${API} -f title=T -F body=@text.md`)).toHaveProperty("refuse");
    expect(of(`${API} --input -`)).toHaveProperty("refuse");
    expect(of(`${API} --input missing.json`)).toHaveProperty("refuse");
    expect(of(`${API} --input text.md`)).toHaveProperty("refuse");
    expect(of("gh api --method PATCH repos/owner/name/issues/12 --raw-field body=x")).toHaveProperty("refuse");
  });

  it("leaves every other command alone", () => {
    for (const command of [
      "ls -la && git status",
      "gh api repos/owner/name/issues/230 --jq .body",
      "gh api 'repos/owner/name/issues?state=open' --jq length",
      "gh api -X POST repos/owner/name/issues/12/comments -f body=hi",
      "gh api -X DELETE repos/owner/name/issues/12/labels/needs-decision",
      "gh api -X POST repos/owner/name/pulls -f title=T -F body=@text.md",
    ]) {
      expect(of(command)).toBeNull();
    }
  });
});

describe("what an issue lacks", () => {
  it("passes an issue with the sections, a checklist and labels", () => {
    expect(missingParts({ method: "create", ...GOOD })).toEqual([]);
  });

  it("names the missing sections, the evidence of a bug and the labels", () => {
    const missing = missingParts({ method: "create", ...BAD });
    expect(missing).toEqual(expect.arrayContaining(["## Plan", "## Done when", "## Related", "## Steps to reproduce", "## Observed", "## Cause"]));
    expect(missing.some((m) => m.startsWith("evidence"))).toBe(true);
    expect(missingParts({ method: "create", body: GOOD.body, labels: [] })).toEqual(["labels: one type label and a size (see .github/labels.json)"]);
    expect(missingParts({ method: "create", ...GOOD, body: GOOD.body.replace("- [ ] z", "z") })).toEqual(["a checklist (- [ ] …) under ## Done when"]);
  });

  it("checks an update only when it replaces the body", () => {
    expect(missingParts({ method: "update" })).toEqual([]);
    expect(missingParts({ method: "update", body: "## Summary" }).length).toBeGreaterThan(0);
  });
});
