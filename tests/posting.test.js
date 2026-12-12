import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const workflow = Bun.YAML.parse(await Bun.file(new URL("../.github/workflows/review-app.yml", import.meta.url)).text());
const { OCR_VERSION, OCR_POSTER_SHA256 } = workflow.env;
const url = `https://raw.githubusercontent.com/alibaba/open-code-review/${OCR_VERSION}/scripts/github-actions/post-review-comments.js`;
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

export async function publish({ manifest, comments, previous, carry, exitCode, runId = 1, noFilter = false, noop = false }) {
  const temp = mkdtempSync(join(tmpdir(), "ocr-post-"));
  const inline = [];
  let summary = previous;
  const save = async ({ body }) => {
    summary = { id: 1, body, user: { login: app + "[bot]", type: "Bot" }, html_url: "https://example.org/1" };
    return { data: summary };
  };
  const empty = async () => ({ data: [] });
  const github = { rest: {
    issues: { listComments: async () => ({ data: summary ? [summary] : [] }), createComment: save, updateComment: save },
    pulls: {
      listReviewComments: empty, listReviews: empty, listFiles: empty,
      createReview: async params => {
        inline.push(...params.comments);
        return { data: { id: 2 }, headers: {} };
      },
    },
  }};
  const env = {
    ...workflow.env, OCR_NO_FILTER: String(noFilter), RUNNER_TEMP: temp, REPO_NAME: "example", OCR_PR_NUMBER: "1",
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
      { info() {}, setOutput() {}, warning: console.warn }, { env }, require);
    return { inline, summary };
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
