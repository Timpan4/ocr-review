import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const workflow = Bun.YAML.parse(await Bun.file(new URL("../.github/workflows/review-app.yml", import.meta.url)).text());
const { OCR_REPO = "alibaba/open-code-review", OCR_VERSION, OCR_POSTER_SHA256 } = workflow.env;
const url = `https://raw.githubusercontent.com/${OCR_REPO}/${OCR_VERSION}/scripts/github-actions/post-review-comments.js`;
const bytes = process.env.OCR_TEST_POSTER
  ? await Bun.file(process.env.OCR_TEST_POSTER).arrayBuffer()
  : await (await fetch(url)).arrayBuffer();
if (createHash("sha256").update(Buffer.from(bytes)).digest("hex") !== OCR_POSTER_SHA256) {
  throw new Error("Poster checksum mismatch");
}

// Run the workflow's own github-script step against an in-memory PR.
const script = workflow.jobs.review.steps.find(step => step.name === "Post review comments").with.script;
const AsyncFunction = (async () => {}).constructor;
const post = new AsyncFunction("github", "context", "core", "process", "require", script);
const head = "a".repeat(40);
const base = "b".repeat(40);
const app = "test-reviewer";
const item = { path: "changed.ts" };
const finding = (severity, line, category = "bug") => ({
  ...item, category, severity, start_line: line, content: `Finding ${line}`,
});

export async function publish({ manifest, comments, previous, carry, exitCode, runId = 1, noFilter = false, noop = false, history = [], verdicts = comments?.map(() => 'KEEP') }) {
  const temp = mkdtempSync(join(tmpdir(), "ocr-post-"));
  const inline = [];
  const failures = [];
  let summary = previous;
  const save = async ({ body }) => {
    summary = { id: 1, body, user: { login: app + "[bot]", type: "Bot" }, html_url: "https://example.org/1" };
    return { data: summary };
  };
  const empty = async () => ({ data: [] });
  const github = { rest: {
    issues: { listComments: async () => ({ data: summary ? [summary] : [] }), createComment: save, updateComment: save },
    pulls: {
      listReviewComments: async () => ({ data: history }), listReviews: empty, listFiles: empty,
      createReview: async params => {
        inline.push(...params.comments);
        return { data: { id: 2 }, headers: {} };
      },
    },
  }};
  const env = {
    ...workflow.env, OCR_NO_FILTER: String(noFilter), RUNNER_TEMP: temp, REPO_NAME: "example", OCR_PR_NUMBER: "1",
    OCR_VERDICTS: JSON.stringify(verdicts),
    APP_SLUG: app, HEAD_SHA: manifest.input.resolved_head, BASE_REF: "main",
    MERGE_BASE: base, CHECKPOINT_FINGERPRINT: "1234567890abcdef",
    OCR_EXIT_CODE: String(exitCode), CHECKPOINT_CARRY: carry || "",
    RANGE_REASON: noop ? "same_head_noop" : "",
    RANGE_MODE: previous ? "checkpoint" : "full", RANGE_FROM: previous ? head : "",
  };
  try {
    writeFileSync(join(temp, "post-review-comments.js"), Buffer.from(bytes));
    if (!noop) writeFileSync(join(temp, "ocr-result.json"), JSON.stringify({ manifest, comments }));
    await post(github, { runId, eventName: "workflow_dispatch", payload: {} },
      { info() {}, setOutput() {}, setFailed: message => failures.push(message), warning: console.warn }, { env }, require);
    return { inline, summary, failures };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

const complete = {
  input: { resolved_head: head, resolved_base: base }, terminal_state: "complete",
  coverage: { selected: [item], completed: [item], failed: [], reused: [], waived: [] },
};
const partial = {
  input: { resolved_head: "c".repeat(40), resolved_base: head }, terminal_state: "partial",
  coverage: { ...complete.coverage, selected: [item, { path: "missed.ts" }],
    failed: [{ path: "missed.ts", classification: "provider" }] },
};

test("keeps actionable threads inline and carries summary findings without stale coverage", async () => {
  const first = await publish({ manifest: complete, exitCode: 0, comments: [
    finding("low", 1), finding("medium", 2, "test"), finding("high", 3), finding("medium", 4, "performance"),
  ] });
  expect(first.inline.map(c => c.line)).toEqual([2, 3]);
  const carry = first.summary.body.match(/<!-- ocr-checkpoint:v1 [^>]+-->/)?.[0];
  expect(carry).toBeTruthy();
  const next = await publish({ manifest: partial, exitCode: 1, previous: first.summary,
    carry, comments: [finding("medium", 5)], runId: 2 });
  expect(next.inline.map(c => c.line)).toEqual([5]);
  expect(next.summary.body).toContain("Partial review: 1 of 2 selected files covered");
  expect(next.summary.body).toContain("missed.ts");
  expect(next.summary.body).toContain("Finding 1");
  expect(next.summary.body).toContain("Finding 4");
  expect(next.summary.body).toContain(carry);
  expect(next.summary.body.match(/ocr-checkpoint:v1/g)).toHaveLength(1);
  expect(next.summary.body.match(/<summary>Review info/g)).toHaveLength(1);
});

test("incomplete coverage cannot look clean or create the first checkpoint", async () => {
  const { summary } = await publish({ manifest: partial, comments: [], exitCode: 1 });
  expect(summary.body).toContain("Not reviewed: 1 file (provider)");
  expect(summary.body).not.toContain("ocr-checkpoint:");
  expect(summary.body).not.toContain("Looks good");
});

test("a provider outage reports zero coverage without advancing the checkpoint", async () => {
  const failed = {
    ...partial, terminal_state: "failed",
    coverage: { ...partial.coverage, selected: partial.coverage.failed, completed: [] },
  };
  const { summary, inline } = await publish({ manifest: failed, comments: [], exitCode: 1 });
  expect(summary?.body).toContain("Failed review: 0 of 1 selected files covered");
  expect(summary.body).toContain("Not reviewed: 1 file (provider)");
  expect(summary.body).not.toContain("ocr-checkpoint:");
  expect(inline).toHaveLength(0);
});

test("keeps minor suggestions in the session and preserves defects and unknown categories", async () => {
  const comments = ["style", "maintainability", "test", "documentation", "performance"]
    .map((category, i) => finding("low", i + 1, category));
  const { summary, inline } = await publish({ manifest: complete, exitCode: 0, comments: [
    ...comments, finding("low", 6), finding("low", 7, "other"), finding("medium", 8, "test"),
  ] });
  expect(inline.map(c => c.line)).toEqual([8]);
  for (const comment of comments) expect(summary.body).not.toContain(comment.content);
  expect(summary.body).toContain("Finding 6");
  expect(summary.body).toContain("Finding 7");
  expect(summary.body).toContain("5 low-priority suggestions");
  expect(summary.body).toContain("ocr-checkpoint:v1");
  const same = await publish({ manifest: complete, previous: summary, exitCode: 0, noop: true });
  expect(same.summary).toBe(summary);
  expect(same.inline).toEqual([]);
});

test("a partial run with only suggestions still reports coverage and respects noFilter", async () => {
  const input = { manifest: partial, exitCode: 1, comments: [finding("low", 1, "test")] };
  const { summary } = await publish(input);
  expect(summary.body).toContain("Partial review: 1 of 2 selected files covered");
  expect(summary.body).toContain("1 low-priority suggestion");
  expect(summary.body).not.toContain("Finding 1");
  expect(summary.body).not.toContain("ocr-checkpoint:");
  const unfiltered = await publish({ ...input, noFilter: true });
  expect(unfiltered.summary.body).toContain("Finding 1");
  expect(unfiltered.summary.body).not.toContain("low-priority suggestion");
});

test("fills five slots after history and overlap, then summarizes overflow with its location", async () => {
  const { inline, summary } = await publish({
    manifest: complete, exitCode: 0,
    history: [{ ...item, line: 2, side: "RIGHT", user: { login: app + "[bot]" } }],
    comments: [
      finding("medium", 1, "test"), finding("high", 2), finding("medium", 3),
      finding("medium", 4), finding("medium", 5), finding("high", 6),
      finding("critical", 7), finding("medium", 6), finding("medium", 8, "performance"),
      { ...finding("medium", 9, "test"), end_line: 12 },
    ],
  });
  expect(inline.map(c => c.line)).toEqual([3, 4, 5, 6, 7]);
  expect(summary.body).toContain("Finding 1");
  expect(summary.body).toContain("Finding 8");
  expect(summary.body).toContain("Finding 9");
  expect(summary.body).toContain("(L9-L12)");
  expect(summary.body).not.toContain("Finding 2");
  expect(summary.body).toContain("ocr-checkpoint:v1");
  const carry = summary.body.match(/<!-- ocr-checkpoint:v1 [^>]+-->/)[0];
  const next = await publish({ manifest: partial, exitCode: 1, previous: summary, carry, comments: [], runId: 2 });
  expect(next.summary.body).toContain("Finding 9");
  expect(next.summary.body).toContain(carry);
});

test("critical findings bypass the cap and category routing, even on partial runs", async () => {
  const comments = Array.from({ length: 6 }, (_, i) => finding("critical", i + 1, i ? "bug" : "performance"));
  const { inline, summary } = await publish({
    manifest: partial, comments: [finding("high", 7), ...comments], exitCode: 1,
  });
  expect(inline.map(c => c.line)).toEqual([1, 2, 3, 4, 5, 6]);
  expect(summary.body).toContain("Finding 7");
  expect(summary.body).not.toContain("ocr-checkpoint:");
});

test("combines repeated reports of the same fix without merging independent implementations", async () => {
  const issue = { ...finding("medium", 13), content: "The draft is lost on navigation.", existing_code: "discard()", suggestion_code: "guard()" };
  const { inline } = await publish({ manifest: complete, exitCode: 0, comments: [
    issue,
    { ...issue, start_line: 20, severity: "high", content: "Discarding during navigation loses unsaved edits." },
    { ...issue, start_line: 31, path: "other.ts" },
    { ...issue, start_line: 45, content: "Another cause.", suggestion_code: "waitForSave()" },
  ] });
  expect(inline.map(c => c.line)).toEqual([20, 45, 31]);
  expect(inline[0].body).toContain("L13");
  expect(inline[0].body).toContain("bug · high");
});

test("groups identical prose and preserves separate fixes when no code suggestion is supplied", async () => {
  const first = { ...finding("medium", 11), content: "Navigation drops the current draft." };
  const { inline, summary } = await publish({ manifest: complete, exitCode: 0, comments: [
    first, { ...first, start_line: 20, end_line: 21 }, { ...first, start_line: 40, content: "Undo drops the current draft." },
  ] });
  expect(inline.map(c => c.line)).toEqual([11, 40]);
  expect(inline[0].body).toContain("L20-L21");
  expect(summary.body).toContain("2 findings.");
});

test("a partial retry remembers grouped ranges only for the same head and reviewer", async () => {
  const fix = { ...finding("medium", 13), existing_code: "discard()", suggestion_code: "guard()" };
  const range = { ...fix, start_line: 25, end_line: 28 };
  const anchor = { ...fix, start_line: 20, severity: "high", content: "Navigation loses edits." };
  const comments = [fix, anchor, range];
  const first = await publish({ manifest: partial, exitCode: 1, comments });
  expect(first.inline.map(c => c.line)).toEqual([20]);
  const saved = { ...first.inline[0], user: { login: app + "[bot]" } };
  const retry = await publish({ manifest: partial, exitCode: 1, comments, history: [saved], runId: 2 });
  expect(retry.inline).toEqual([]);
  expect(retry.summary.body).not.toContain("ocr-checkpoint:");
  const remaining = await publish({
    manifest: { ...complete, input: partial.input }, exitCode: 0,
    comments: [range, finding("medium", 42)], history: [saved], runId: 3,
  });
  expect(remaining.inline.map(c => c.line)).toEqual([42]);
  expect(remaining.summary.body).toContain("ocr-checkpoint:");
  const changed = await publish({ manifest: complete, exitCode: 0, comments: [fix], history: [saved], runId: 4 });
  expect(changed.inline.map(c => c.line)).toEqual([13]);
  const other = await publish({ manifest: partial, exitCode: 1, comments: [fix],
    history: [{ ...saved, user: { login: "github-actions[bot]" } }], runId: 5 });
  expect(other.inline.map(c => c.line)).toEqual([13]);
});

test("rejected claims never reach inline threads or the summary and consume no slots", async () => {
  const comments = [
    finding("high", 1), finding("medium", 2, "test"), finding("low", 3), finding("medium", 4, "performance"),
    ...[5, 6, 7, 8, 9].map(n => finding("medium", n)),
  ];
  const verdicts = comments.map((_, i) => i < 4 ? "DROP" : "KEEP");
  const { inline, summary, failures } = await publish({ manifest: complete, comments, verdicts, exitCode: 0 });
  expect(inline.map(c => c.line)).toEqual([5, 6, 7, 8, 9]);
  for (const c of comments.slice(0, 4)) expect(summary.body).not.toContain(c.content);
  expect(summary.body).toContain("4 findings rejected");
  expect(summary.body).toContain("ocr-checkpoint:v1");
  expect(failures).toEqual([]);
});

test("incomplete verification flags the review, preserves critical findings and keeps the old checkpoint", async () => {
  const first = await publish({ manifest: complete, exitCode: 0, comments: [] });
  const carry = first.summary.body.match(/<!-- ocr-checkpoint:v1 [^>]+-->/)[0];
  const comments = [finding("medium", 12), finding("critical", 24)];
  const result = await publish({
    previous: first.summary, carry, comments, runId: 2, exitCode: 0,
    manifest: { ...complete, input: partial.input }, verdicts: [null, "DROP"],
  });
  expect(result.inline.map(c => c.line)).toEqual([24]);
  expect(result.summary.body).not.toContain("Finding 12");
  expect(result.summary.body).toContain("Verification incomplete");
  expect(result.summary.body).toContain(carry);
  expect(result.failures).toHaveLength(1);
});

test("noFilter bypasses verification", async () => {
  const { inline, failures } = await publish({ manifest: complete, comments: [finding("medium", 12)],
    verdicts: ["DROP"], noFilter: true, exitCode: 0 });
  expect(inline.map(c => c.line)).toEqual([12]);
  expect(failures).toEqual([]);
});

test("an entirely rejected report advances its checkpoint without publishing the claim", async () => {
  const { summary, inline, failures } = await publish({
    manifest: complete, comments: [finding("medium", 100)], verdicts: ["DROP"], exitCode: 0,
  });
  expect(inline).toEqual([]);
  expect(failures).toEqual([]);
  expect(summary.body).not.toContain("Finding 100");
  expect(summary.body).toContain("1 finding rejected");
  expect(summary.body).toContain("ocr-checkpoint:v1");
});

test("a missing verdict report withholds noncritical findings and does not report a clean result", async () => {
  const { summary, inline, failures } = await publish({
    manifest: complete, comments: [finding("medium", 28)], verdicts: [], exitCode: 0,
  });
  expect(inline).toEqual([]);
  expect(failures).toHaveLength(1);
  expect(summary.body).not.toContain("Finding 28");
  expect(summary.body).toContain("Verification incomplete");
  expect(summary.body).not.toContain("ocr-checkpoint:");
  expect(summary.body).not.toContain("Looks good");
});
