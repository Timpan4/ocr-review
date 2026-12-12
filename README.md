# ocr-review

A reusable GitHub Actions workflow, `review-app.yml`, that reviews pull
requests with [OpenCodeReview](https://github.com/alibaba/open-code-review)
(OCR) on the `wall-e-review` self-hosted runners. The runners, their limits,
and the ChatGPT session they use are managed in the private `wall-e-infra`
repository.

The repository stays public because the workflow reads `settings.json` with
the calling repository's token, which cannot read another private repository.
It contains no secrets.

## How it runs

`review-app.yml` reviews pull requests in any `Timpan4` repository where the
reviewer GitHub App is installed, with nothing added to that repository:

1. The App's `pull_request` webhook goes to
   [`Timpan4/ocr-dispatch`](https://github.com/Timpan4/ocr-dispatch) at
   `https://ocr.timpan.dev/hooks/github`.
2. ocr-dispatch dispatches `ocr-dispatch.yml` in `wall-e-infra` with the
   repository, pull request number, and head SHA.
3. That workflow calls `review-app.yml@v1` on the `wall-e-infra` runner set,
   passing the App's client ID and private key as secrets.
4. `review-app.yml` mints an App token for the one repository, with Contents
   read and Pull requests write. It reads the pull request again and skips it
   when it is closed, a draft, from a fork, a Kargo promotion, or no longer at
   the dispatched head.
5. It installs OCR, loads the settings, reviews the diff, and posts as the
   App.

The App posts as `<app-slug>[bot]`, and an installation token cannot read its
own login, so the post step reports that login to the poster. Without it,
`incremental` would match only `github-actions[bot]` comments and repeat the
App's own findings on every push. The poster also always counts
`github-actions[bot]` comments, so findings that the retired `review.yml`
posted on an open pull request are not repeated.

A fork pull request never runs here: no workflow runs in the reviewed
repository, the receiver drops fork pull requests, and the workflow checks the
head repository again before checking out any code.

## Review focus

The workflow sends `OCR_REVIEW_FOCUS` to OCR as `--background` on every
review. Ask for one finding per independent fix. Trace the trigger through
real callers and guards. For changed contracts, check assertions outside
the diff too. Report a failing assertion, a specific wrong result that
passes, or the event order that makes a test flaky. Skip speculative
edge cases and requests for more coverage alone. File selection stays
the same, including tests.

## Verifying findings

Before posting, a fresh `ocr scan` checks the files with candidate findings.
It uses the configured model and ChatGPT sign-in. There is no second provider.
The scan looks for evidence against each claim in callers, guards, alternate
paths and tests. It also checks up to six commit subjects per file for
intent. This is a model judgment, so it can still miss a bug or confirm a
bad claim.

- Only the original review can propose findings. The scan returns a private
  KEEP or DROP decision per candidate. Each decision must match the candidate
  ID, path and line range, and quote the corresponding checked-out code.
  This checks the location. The model still has to interpret the code.
- A rejected finding appears in neither the PR summary nor an inline
  thread. The summary shows a count when space permits. The original
  findings and the verification scan remain in separate OCR sessions.
- Critical findings always stay eligible for posting. Low-priority
  session-only suggestions bypass verification. Set `noFilter` to
  `true` to bypass both filters and the verification scan.
- Missing, conflicting or invalid decisions withhold the affected
  noncritical findings. The summary warns about incomplete verification,
  the job fails and the checkpoint stays put. The next run retries that range.
  Paths that cannot be passed literally to the scan, such as filenames
  containing commas, can trigger this warning.

The scan runs only when there are candidates to check. It uses up to two
concurrent tasks and has a four-minute process timeout. When a token
budget is set, the scan gets only what remains after the original review.
This extra work counts against the same ChatGPT plan.

## Posting

The workflow posts with OCR's own `post-review-comments.js`. The summary
shows coverage, including files missed by a partial or failed review. Expand
**Review info** for individual paths. The dispatch job still fails on
provider errors, even when it publishes useful findings.

- `OCR_INLINE_LIMIT` allows five new threads per run after overlap removal.
  Critical findings come first and can exceed the limit. Within a severity
  level, bugs come first. The summary keeps the other findings with paths
  and line ranges, including on partial reviews.
- In the same file and category, identical suggested edits share a thread.
  Without a suggested edit, the text must match. The highest severity wins
  and the comment lists the other affected lines. Independent implementations
  in different files keep separate findings. On a retry of the same head,
  the poster reads the extra ranges from the App's original thread and
  skips them too. On a new head, only GitHub's tracked anchor counts.
- `incremental`: a single-line finding is skipped when an earlier single-line
  comment sits on the same line. A multi-line finding is skipped when its
  intersection over union with an earlier multi-line comment's range is
  strictly greater than 0.6: the lines both ranges cover, divided by the lines
  either range covers. A single-line finding inside an earlier range still
  posts.
  Resolved threads count, so a later push does not raise a finding again after
  the author fixed or dismissed it. A comment on lines that only shifted keeps
  matching. A comment whose lines a later push changed becomes outdated
  (GitHub sets its `line` to null) and no longer matches, so a finding on
  rewritten code can repeat. Earlier comments count when they come from the
  App's login or from `github-actions[bot]`, so review comments from another
  Actions workflow on the same lines suppress findings too.
- `OCR_SESSION_ONLY_LOW` keeps low-severity test, style, maintainability,
  documentation and performance suggestions in the saved OCR session.
  When space permits, the summary reports how many were left out. Set
  `noFilter` to `true` to publish them again. This also disables OCR's
  fact-checking filter. The review focus still applies.
- `routeSeverityBelow: 'low'`: the threshold is inclusive. Remaining
  low-severity findings go to the summary. Medium and higher findings remain eligible
  for inline comments, including findings about tests.
- `routeCategories: 'performance'`: noncritical performance findings go to the summary
  comment instead of inline threads. In a measured sample of 30 KubeCove pull
  requests, none of 10 inline performance findings led to a change, and none
  came with a measurement.

## Review range

Each push reviews only the commits since the last head that a complete review
covered, using OCR's own cross-push checkpoints. On 2026-11-18, OCR ran 107
reviews for 18 pull requests, and a push changed between 13% and 89% of a
pull request's files, so most of each full review repeated earlier work.

After a review with terminal state `complete` and every visible finding posted, the
poster records the reviewed head as a checkpoint in a hidden marker in the
summary comment. The next run reviews `<checkpoint>..<new head>`. It reviews
the whole pull request instead when any of these hold:

- No summary comment from the App, or no readable marker in it.
- The base branch or the merge-base changed, for example after merging the
  base branch into the pull request branch.
- The checkpoint is not an ancestor of the new head, after a rebase or a
  force-push.
- The fingerprint changed: any `settings.json` value, `OCR_VERSION`,
  `OCR_EXTRA_HEADERS`, `OCR_REVIEW_FOCUS`, `OCR_VERIFY_FOCUS`,
  `OCR_INLINE_LIMIT`, `OCR_SESSION_ONLY_LOW`,
  `OCR_ROUTE_CATEGORIES`, `OCR_ROUTE_SEVERITY_BELOW` or the repository's
  `.opencodereview/rule.json`.
- The range could not be resolved, for example because the comments could
  not be listed or git failed.

A partial or failed review keeps the old checkpoint, so the next run covers
its range again. A run on the head the checkpoint already covers runs no
review and leaves the summary as it is. The job log's notice names the range
and the reason, such as `checkpoint ok` or `config_changed`.

The poster rewrites the summary comment on every run. A narrowed run keeps the
findings that only the previous summary held, such as routed performance
findings, in a collapsed "earlier reviews" section, until the next full review
starts the summary over.

Reopening a pull request or marking a draft ready for review does not force a
full review: the dispatch carries no event type, so a reopen on a covered head
reviews nothing and a draft marked ready reviews the commits since its last
checkpoint. To force a full review, delete the summary comment.

## Settings

`settings.json` on `main` holds the settings shared by every repository. The
workflow reads it from `main` at the start of each review, so a change applies
to the next review without a release. The settings page at
https://ocr.timpan.dev/settings edits it and commits to `main`; editing it by
hand works the same way.

The workflow caps concurrent OCR subtasks at two per review to reduce
bursts across jobs sharing the plan. This can increase wall time on large
diffs. Check the session's provider errors and the 60-minute job limit
when tuning `OCR_CONCURRENCY`.

| Key | Meaning | Current setting |
| --- | --- | --- |
| `model` | ChatGPT model for the `chatgpt` provider. | `gpt-6.3-astra` |
| `effort` | `ocr review --effort` sets the number of review rounds per file group. Low, medium and high allow 1, 2 or 3 rounds. A round after the first runs only when the previous one found something. `""` uses OCR's default, `medium`. | `low` |
| `reasoning` | The model's reasoning effort, sent as `reasoning.effort` through `providers.chatgpt.extra_body`. Choose `low`, `medium` or `high`. `""` leaves the choice to the model. | `low` |
| `noFilter` | Skip OCR's built-in filter, verification and the low-priority filter. Thread limits still apply. | `false` |
| `exclude` | `--exclude`: gitignore-style patterns to skip, merged with each repository's `rule.json` excludes. | `[]` |
| `include` | Gitignore-style patterns to review even when OCR would skip them for their extension or a built-in path such as a nested `**/vendor/**`, for example `**/*.md`. Provider directories at the repository root, such as `vendor/`, `node_modules/` and `target/`, stay excluded. Written as `include` in `~/.opencodereview/rule.json` on the runner. Same pattern rules as `exclude`. `exclude` still wins over `include`. | `[]` |
| `maxTokensBudget` | `--max-tokens-budget`: token budget per review, checked before each LLM round. It is a soft limit: a group already over it gets one final round, and groups in flight finish. `0` sets no budget. | `0` |
| `timeoutMinutes` | `--timeout`: time limit in minutes for each review group, multiplied by the template's review rounds. It does not limit the whole review. `0` sets no limit; the job still stops at 60 minutes. At most `60`, the job timeout. | `15` (OCR's default) |

The workflow rejects unknown keys, missing keys and invalid values and fails
the job, so a bad edit cannot silently fall back to defaults. The exceptions
are `include` and `reasoning`: a file without them reads as `[]` and `""`, so
the workflow could ship before `settings.json` gained the keys. `--timeout` is always passed,
because OCR treats a missing flag as 15 minutes. The other flags are passed
only for non-default values.

OCR has no flag for `include`, so the workflow writes the patterns to
`~/.opencodereview/rule.json`, OCR's global rule layer, when the list is not
empty. A repository's own `.opencodereview/rule.json` replaces that layer
completely when it sets a non-empty `include` or `exclude`, even when it sets
only `exclude` or different `include` patterns. Such a repository must repeat
the shared `include` patterns in its own file to keep them. A repository file
with neither list, such as `{}`, leaves the global layer in effect.

## Testing

Run `bun test tests` to exercise verification and posting against stubbed
scan results and an in-memory pull request. The tests download the same poster as the workflow and check its
SHA-256 before loading it. Set `OCR_TEST_POSTER` to a local copy to run
offline. The same checksum applies.

The pinned poster has no public hook between overlap removal and summary
creation. The posting step adapts a temporary copy of the verified script
at fixed locations. Only workflow code enters those replacements. The
original stays intact for checkpoint lookup. On upgrades, the tests must
exercise the new poster because changed or ambiguous anchors fail the job.

## Releases

wall-e-infra's `ocr-dispatch.yml` follows the `v1` tag. To release a change,
tag it `v1.x.y` and move `v1` to the same commit. A new `settings.json` key
needs the workflow release first, because the released workflow rejects keys
it does not know; then the settings page release, which validates the same
keys; then the value in `settings.json`.

When upgrading OCR, change `OCR_VERSION`, `OCR_SHA256` (the release's
`opencodereview-linux-amd64` digest) and `OCR_POSTER_SHA256` (the
`scripts/github-actions/post-review-comments.js` digest at that tag) together.
