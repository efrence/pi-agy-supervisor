# Validation and Testing

## Strategy

Evidence comes from three layers:

1. **Deterministic tests**: verify worker-manager decisions against an in-process ACP simulator;
2. **Local infrastructure tests**: verify the journal and git worktrees;
3. **Real probes**: verify what the installed `agy acp` and the configured endpoint actually support.

The simulator is not treated as proof of real harness behavior. It exists to test our control plane against ACP events.

## Primary commands

```bash
pnpm install
pnpm check
pnpm test
pnpm build
pnpm ready
```

Breakdown:

| Command                                                       | What it validates                      |
| ------------------------------------------------------------- | -------------------------------------- |
| `pnpm check`                                                  | format, lint, and Vite+ typecheck      |
| `pnpm test`                                                   | Vitest across every package            |
| `pnpm build`                                                  | core, extension, and probe builds      |
| `pnpm ready`                                                  | check + test + build                   |
| `pnpm probe:mock`                                             | capability probe against the simulator |
| `uv run python/journal_verify.py tests/fixtures/events.jsonl` | fixture journal integrity              |

## Current deterministic coverage

### Worker manager

Covers:

- spawn → initialize → session/new → prompt → completion;
- textual result;
- open permission request and resolution;
- elicitation/question routing;
- cancellation via `session/cancel`;
- steering as an additional prompt;
- reconciliation after restart;
- invalidation of stale requests;
- model application via `session/set_config_option`;
- concurrency/queue with two independent workers;
- per-worker isolated settings;
- explicit `--gemini-dir` and rejection of secret-looking settings;
- git worktree as the default workspace;
- clean shutdown with no late writes.

### Worker store

Covers:

- append/replay;
- snapshot;
- monotonic ordering;
- invalid lines;
- forward compatibility for unknown events;
- request invalidation.

### Git worktree

Covers:

- worktree creation;
- derived branch/path;
- collision rejection without deleting or reusing.

## Capability probe

Mock:

```bash
pnpm probe:mock
```

Conceptual real run:

```bash
GEMINI_API_KEY=<key> \
GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:8317 \
pnpm --filter @pi-agy-fusion/capability-probe exec tsx src/cli.ts probe \
  --mode real \
  --gemini-dir /absolute/path/to/isolated-gemini-dir
```

Never put real keys in documented commands, committed scripts, or fixtures. Export variables in your shell, or use a secure local mechanism.

## Interpreting results

A capability must be marked:

- `supported` only with direct evidence;
- `unsupported` if the server or model rejects it reproducibly;
- `unverified` if it has not been exercised;
- `manager-covered` or equivalent if the simulator validates our behavior but the real harness has not been checked.

Do not turn manager tests into claims about Antigravity.

## Format and Markdown checks

`vp check` also processes Markdown. If it fails on formatting, run:

```bash
pnpm exec vp check --fix
```

and review the diff before accepting large changes.

## Known flakiness and prevention

A cleanup race occurred when workers were still starting as the test finished. It was fixed by waiting for in-flight startups inside `shutdown()` before closing the store and listeners.

If `ENOTEMPTY` appears on temp dirs:

1. do not raise timeouts blindly;
2. look for late writes;
3. ensure `shutdown` waits for startups and closes the journal before cleanup.

## Minimum manual validation before commit

```bash
pnpm ready
uv run python/journal_verify.py tests/fixtures/events.jsonl
pnpm probe:mock
```

If real integration changed, add a real probe against the installed version and update [`capability-matrix.md`](capability-matrix.md).

## What is not yet automated

- real multi-worker probe;
- real permissions with a controlled tool;
- real elicitation;
- real steering of a long turn;
- resume/load after process exit;
- comparison by upstream model;
- Langfuse exporter, once it exists.

## Phase 3–4 validation (2026-12-02)

### Real harness with a low-cost model

A scenario-probe suite was run against real `agy acp` using the alias `gemini-4-neon` → `baidu/ernie-5.5-flash-preview:free` on CLIProxyAPI (OpenRouter, $0 cost). Results and evidence are in `docs/capability-matrix.md`. In short: permissions and elicitation verified end to end, steering with documented queue semantics, cross-process resume accepted but without reliable context continuity, and same-process and two-process concurrency verified.

### Langfuse Cloud end to end

Real validation against Langfuse Cloud v4.92.0 using the user's keys (never written to the journal or the repo):

1. A synthetic worker was registered in a temporary store and a full lifecycle was journaled (register → start → tool_call → tool_call_update → steer → completed).
2. The OTLP exporter sent 3 spans; stats `sent=3, failed=0, queued=0`.
3. `GET /api/public/v2/observations?traceId=<sha256-hex>` returned exactly those 3 observations: root SPAN `pi-agy-fusion validation worker`, tool SPAN `write_file validation`, and EVENT `steer`, with the correct parent/child hierarchy.

Critical platform finding: the v3 ingestion API and v3 trace endpoints were removed from Langfuse Cloud on 2026-11-16. The OTLP design and v2 query documented in `docs/langfuse-roadmap.md` are the only supported path.

### Deterministic exporter tests

`packages/core/src/infrastructure/langfuse/exporter.test.ts` (10 tests): full lifecycle mapping to OTLP spans, no emission of in-progress spans, closing hung tools when the worker ends, exclusion of message chunks, retry with backoff without advancing checkpoints, bounded queue with drop-oldest, post-restart replay with checkpoint suppression (caught a real checkpoint-parsing bug during development), total isolation of network failures, and payload redaction with truncation and sensitive keys.

### Resilience (phase 5)

Existing coverage verified in the suite:

- restart/reconciliation: live workers whose runtime died are marked `disconnected`; stale pending requests are invalidated by `runtimeId` (worker-manager.test.ts);
- export outage: a down network does not affect control flow; exponential backoff; later recovery without loss inside the bounded queue (exporter tests);
- crash mid-flush: residual duplicates are possible only between a successful POST and the checkpoint write — a microsecond window, documented as at-least-once;
- concurrent workspaces: git worktree tests and collision rejection;
- journal integrity: `uv run python/journal_verify.py` on events.jsonl.

Honest remaining exercise: `kill -9` a real agy process mid-turn with export active, and verify that reconcile marks it disconnected and the root span exports with status ERROR. The individual mechanisms are tested; the integrated exercise remains recommended manual validation before heavy use.
