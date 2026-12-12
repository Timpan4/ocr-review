import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const workflow = Bun.YAML.parse(await Bun.file(new URL("../.github/workflows/review-app.yml", import.meta.url)).text());
const step = workflow.jobs.review.steps.find(s => s.id === "verify");
const verify = new (async () => {}).constructor("core", "process", "require", step.with.script);
const file = "src/[id].ts";
const head = "b".repeat(40);
const issue = { path: file, start_line: 2, end_line: 2, severity: "medium", category: "bug", content: "Opening the picker loses the draft." };
const verdict = { path: file, start_line: 2, end_line: 2, existing_code: "openPicker()", content: "[KEEP 1] close() discards the draft before showing the picker." };

async function check(comments, scan, budget = 0) {
  const temp = mkdtempSync(join(tmpdir(), "ocr-check-"));
  const root = join(temp, "repo");
  const env = {
    ...workflow.env, RUNNER_TEMP: temp, GITHUB_WORKSPACE: root, HEAD_SHA: head,
    TOKEN_BUDGET: String(budget), HOME: temp, PATH: "/bin",
  };
  let call, decisions;
  function execFileSync(binary, args, options) {
    if (binary === "git") return "Keep saved presets read-only";
    const rules = JSON.parse(readFileSync(args[args.indexOf("--rule") + 1], "utf8")).rules;
    call = { binary, args, options, rules };
    if (scan instanceof Error) throw scan;
    return JSON.stringify({ status: "success", comments: scan });
  }
  try {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, file), "close()\nopenPicker()\n");
    writeFileSync(join(temp, "ocr-result.json"), JSON.stringify({
      comments, summary: { total_tokens: 300 },
      manifest: { input: { resolved_head: head, resolved_base: "a".repeat(40) }, coverage: { selected: [{ path: file }] } },
    }));
    await verify({
      setOutput(key, value) { if (key === "verdicts") decisions = JSON.parse(value); },
      warning() {},
    }, { env }, name => name === "child_process" ? { execFileSync } : require(name));
    return { call, decisions };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

test("scans only candidate files, uses remaining budget and matches verdicts by id", async () => {
  const { call, decisions } = await check([issue, { ...issue, content: "Maybe cache this callback." }], [
    { ...verdict, content: "[DROP 2] No measurable cost." }, verdict,
  ], 500);
  expect(call.binary).toBe("ocr");
  expect(call.args[0]).toBe("scan");
  expect(call.args[call.args.indexOf("--path") + 1]).toBe(file);
  expect(call.args[call.args.indexOf("--max-tokens-budget") + 1]).toBe("200");
  expect(call.rules).toHaveLength(1);
  expect(call.rules[0].path).toBe("src/\\[id\\].ts");
  expect(call.rules[0].rule).toContain(issue.content);
  expect(call.rules[0].rule).toContain("Keep saved presets read-only");
  expect(call.args.join(" ")).not.toContain(issue.content);
  expect(decisions).toEqual(["KEEP", "DROP"]);
});

test("wrong path, contradictory verdicts, missing id, wrong line and invented quotes cannot approve a claim", async () => {
  for (const scan of [
    [{ ...verdict, path: "other.ts" }],
    [verdict, { ...verdict, content: "[DROP 1] Contradiction." }],
    [{ ...verdict, content: "KEEP" }],
    [{ ...verdict, start_line: 1, end_line: 1, existing_code: "close()" }],
    [{ ...verdict, existing_code: "saveDraft()" }],
    [{ ...verdict, content: "[KEEP 2] Unknown." }],
    [],
  ]) expect((await check([issue], scan)).decisions).toEqual([null]);
});

test("no extra calls for empty, exempt, out-of-scope or exhausted reviews", async () => {
  expect((await check([], [])).call).toBeUndefined();
  expect((await check([
    { ...issue, severity: "critical" }, { ...issue, severity: "low", category: "style" },
    { ...issue, path: "../outside" },
  ], [])).call).toBeUndefined();
  expect((await check([issue], [], 300)).call).toBeUndefined();
  expect((await check([issue], new Error("offline"))).decisions).toBeUndefined();
});
