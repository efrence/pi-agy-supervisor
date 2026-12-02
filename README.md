# pi-agy-fusion

A supervisor in [Pi](https://github.com/earendil-works/pi) that delegates implementation work to independent workers running on the official Antigravity harness through `agy acp` and the Agent Client Protocol (ACP).

Phases 0–4 are implemented: the operational foundation (stable identity, ACP session control, recoverable journal, actionable permissions and questions, steering, cancellation, isolated workspaces), a live UI inside Pi (roster, activity viewer, steering composer), and OTLP export to Langfuse validated against real cloud. The capability matrix records probe evidence against the real harness.

> Status: validated with the real harness and end-to-end Langfuse export against cloud. Model- and harness-dependent behavior has recorded evidence in [`docs/capability-matrix.md`](docs/capability-matrix.md) — read it before assuming steering or resume semantics.

## Architectural principles

1. **Pi is the supervisor.** The primary model lives in Pi and receives only compact notifications or details it explicitly requests.
2. **Antigravity remains the worker runtime.** We do not reimplement its agent loop, tools, permissions, or authentication.
3. **The local journal is the operational source of truth.** Langfuse is history and telemetry, never the live control path.
4. **Detailed activity never enters the supervisor context automatically.** `worker_activity` is explicit, paginated, and bounded.
5. **Stale requests are not answered.** After restart or disconnect they are invalidated and marked disconnected.
6. **No hidden mutation of the user environment.** Antigravity settings can be materialized per worker with an isolated `--gemini-dir`.
7. **No automatic workspace deletion.** Worktrees are created deterministically; collisions fail instead of being reused or removed.

## Domain-Driven Design organization

The monorepo uses a light, explicit DDD architecture:

```text
packages/
  core/
    src/
      domain/
        worker/              # ubiquitous language and Worker aggregate state
      application/
        worker-manager.ts    # use cases: spawn, steer, cancel, respond, reconcile
      infrastructure/
        acp/                 # ACP adapter + agy process + protocol simulator
        persistence/         # WorkerStore, JSONL journal and snapshots
        workspace/           # git-worktree adapter
        langfuse/            # OTLP exporter: bounded queue, backoff, checkpoints, redaction
      shared/                # small shared kernel: ids, time, errors, safe JSON
  pi-extension/
    src/index.ts             # supervisor interface: Pi tools, commands, and notifications
    src/ui/                  # roster widget/overlay, worker viewer, content builder
  capability-probe/
    src/                     # real/mock capability validation interface
python/                      # standalone journal validation utilities
tests/fixtures/              # protocol/journal fixtures
```

### Bounded contexts

| Context                                                        | Responsibility                                                        | Does not                                                                  |
| -------------------------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Worker Orchestration (`core/domain` + `core/application`)      | identity, lifecycle, control decisions, and worker coordination       | speak JSON-RPC directly outside the adapter, or render UI                 |
| ACP Infrastructure (`core/infrastructure/acp`)                 | transport, process ownership, and protocol translation                | decide worker policy                                                      |
| Persistence Infrastructure (`core/infrastructure/persistence`) | journal, replay, snapshots, ordering                                  | interpret business semantics beyond persisted state                       |
| Workspace Infrastructure (`core/infrastructure/workspace`)     | git-worktree allocation                                               | clean up or reuse worktrees automatically                                 |
| Supervisor Interface (`pi-extension`)                          | expose use cases to Pi and notify concisely                          | run worker tools or relay the full transcript by default                  |
| Capability Validation (`capability-probe`)                     | measure real and mock capabilities and produce evidence               | alter operational control of workers                                      |
| Journal Utilities (`python`)                                   | simple external validation of the JSONL format                        | be the runtime source of truth                                            |

Details in [`docs/domain-driven-design.md`](docs/domain-driven-design.md) and [`docs/architecture.md`](docs/architecture.md).

## Requirements

- Node.js `>=22.19.0` (validated with 22.23.5)
- pnpm 10.x
- uv/Python for optional utilities
- Pi 1.7.x
- Antigravity CLI `agy` 1.5.x
- git for worktrees

Verify:

```bash
node --version
pnpm --version
pi --version
agy --version
```

## Install and validate

```bash
pnpm install
pnpm ready
```

`pnpm ready` runs:

1. `vp check` — format, lint, and typecheck;
2. tests for every package;
3. builds for every package.

Individual commands:

```bash
pnpm check
pnpm test
pnpm build
pnpm probe:mock
uv run python/journal_verify.py tests/fixtures/events.jsonl
```

## Load the extension in Pi

From the repo root, after `pnpm build`:

```bash
pi install ./packages/pi-extension -l    # project-local (this repo, requires trust approval)
pi install ./packages/pi-extension       # global (all projects)
```

Operational notes:

- The extension `package.json` declares `"pi": { "extensions": ["./src/index.ts"] }`; without that field, pi silently ignores the package.
- The repo `.pi/settings.json` is already wired — open pi inside the repo, approve trust, and the extension loads on its own.
- `/reload` reloads the extension after code edits.
- Quick check inside pi: `> what worker_* tools do you have available?` should list nine.

Pi needs its own provider configured for the supervisor (independent of worker auth). To use CLIProxyAPI as the supervisor provider — direct Anthropic protocol on `:8317`, with no intermediate daemon — see [`docs/configuration.md`](docs/configuration.md).

## Basic supervisor usage

Tools exposed to the Pi model:

| Tool                     | Purpose                                                    |
| ------------------------ | ---------------------------------------------------------- |
| `worker_spawn`           | create or enqueue a worker and return `workerId` quickly  |
| `worker_list`            | compact roster without transcripts                         |
| `worker_status`          | state, capabilities, and open requests                     |
| `worker_result`          | final result, or state if still active                     |
| `worker_activity`        | bounded local events; enters context only when requested   |
| `worker_steer`           | send an additional instruction to the ACP session          |
| `worker_cancel`          | cancel the current turn                                    |
| `worker_respond`         | answer an open permission or elicitation                   |
| `worker_trace`           | bounded summary of the worker Langfuse trace (API v2)      |
| `langfuse_export_status` | exporter health: queue, drops, failures, checkpoints       |

Conceptual `worker_spawn` call:

```json
{
  "prompt": "Implement the requested function and run the relevant tests.",
  "title": "implementar parser",
  "repoRoot": ".",
  "workspacePolicy": "git-worktree",
  "settings": {
    "modelProvider": "gemini"
  },
  "upstreamProvider": "openrouter",
  "upstreamModel": "x-ai/grok-4.7"
}
```

`upstreamProvider` and `upstreamModel` are non-secret metadata for observability and capabilities; they do not change routing. Actual routing is determined by the Gemini-compatible endpoint and the external or proxy configuration.

## Live UI inside Pi

| Command                  | What it does                              |
| ------------------------ | ----------------------------------------- |
| `/agy-workers`           | interactive overlay with the live roster  |
| `/agy-worker <workerId>` | opens a worker's activity viewer          |

A persistent widget under the editor shows the roster summary. In the viewer: steering composer (`s`), cancellation (`x`), permission and question actions (`p`, `Enter` approves, `d` declines), scroll with freeze (`j`/`k`, `g`/`G`). Full key and flow guide in [`docs/how-to-use-agy-workers.md`](docs/how-to-use-agy-workers.md).

## Authentication and endpoints

The architecture does not invent a special proxy mode. It uses official `agy` behavior:

- Google/Gemini Enterprise login;
- Gemini API key;
- Gemini-compatible endpoint via `GOOGLE_GEMINI_BASE_URL`;
- Application Default Credentials when the environment is configured.

For CLIProxyAPI/OpenRouter there are two paths (the first does not require exports in every shell):

**Env file (recommended)** — the extension reads dotenv files and applies them as defaults for every worker:

```
# ~/.pi-agy-fusion/env  (chmod 600, nunca commitear)
GEMINI_API_KEY=<access-key-local-de-cliproxy>
GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:8317
```

Also `<project>/.pi-agy-fusion/env` as a per-project override. Variables already exported in the shell win over the file; values are never journaled.

**Shell exports (alternative)**:

```bash
export GEMINI_API_KEY="<access-key-local-de-cliproxy>"
export GOOGLE_GEMINI_BASE_URL="http://127.0.0.1:8317"
```

Do not append `/v1beta` to the base URL.

`GEMINI_API_KEY` alone is not enough for `agy acp`: Antigravity also needs `modelProvider: "gemini"` in settings. Instead of editing `~/.gemini`, pass `settings` to the worker; the manager writes an isolated copy with `0600` permissions and runs `agy acp --gemini-dir <dir>`.

Details in [`docs/configuration.md`](docs/configuration.md) and [`docs/antigravity-acp.md`](docs/antigravity-acp.md).

## Worker models: fixed ids and aliases

`agy acp` accepts only 8 fixed ids via `session/set_config_option` (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-4-argon`, `gemini-3.8/3.7/3.6-flash`, `gemini-3.1-pro`) — they are hardcoded in the Antigravity binary and cannot be extended. They are labels only: the real model behind each one is decided by the corresponding alias in CLIProxyAPI. The supervisor selects the label per worker with the `model` parameter of `worker_spawn`.

Verified caveat: in CLIProxyAPI, `alias` **replaces** the entry's public name — an upstream used both by workers (alias) and by direct clients (real name) needs duplicate entries. Details in [`docs/configuration.md`](docs/configuration.md).

## Documentation

| Document                                                           | Topic                                                      |
| ------------------------------------------------------------------ | ---------------------------------------------------------- |
| [`docs/domain-driven-design.md`](docs/domain-driven-design.md)     | bounded contexts, aggregates, layers, and ubiquitous language |
| [`docs/architecture.md`](docs/architecture.md)                     | overall architecture and control/data flow                 |
| [`docs/antigravity-acp.md`](docs/antigravity-acp.md)               | ACP, lifecycle, auth, models, and limitations              |
| [`docs/worker-lifecycle.md`](docs/worker-lifecycle.md)             | states, steering, cancellation, permissions, and questions |
| [`docs/persistence-recovery.md`](docs/persistence-recovery.md)     | JSONL journal, snapshots, replay, and reconciliation       |
| [`docs/pi-extension.md`](docs/pi-extension.md)                     | tools, notifications, context isolation, and use in Pi     |
| [`docs/how-to-use-agy-workers.md`](docs/how-to-use-agy-workers.md) | daily practical guide: commands, keys, flow, caveats       |
| [`docs/workspaces.md`](docs/workspaces.md)                         | directory policy and git worktrees                         |
| [`docs/configuration.md`](docs/configuration.md)                   | supported configuration and CLIProxy/OpenRouter examples   |
| [`docs/security.md`](docs/security.md)                             | secrets, redaction, permissions, workspaces, and risks     |
| [`docs/capability-matrix.md`](docs/capability-matrix.md)           | supported and unverified capabilities, with evidence       |
| [`docs/validation.md`](docs/validation.md)                         | commands, test strategy, and probes                        |
| [`docs/troubleshooting.md`](docs/troubleshooting.md)               | diagnosis of common errors                                 |
| [`docs/langfuse-roadmap.md`](docs/langfuse-roadmap.md)             | Langfuse integration design (implemented via OTLP)         |

## Current limitations

Verified against the real harness (evidence in [`docs/capability-matrix.md`](docs/capability-matrix.md)):

- permissions and elicitation flow end-to-end with a real model;
- steering is accepted mid-turn but with **queue semantics** — it does not interrupt generation in progress;
- multi-worker concurrency, same-process and cross-process.

Unverified, or with negative evidence:

- **context continuity after cross-process `session/resume`** — resume is accepted, but in probes the worker did not recall the original turn's content; treat it as a fresh session until there is new evidence;
- complex tool calling, large contexts, and differences by upstream model — depends on the model routed by each alias;
- the overlay UI compiles and has content tests, but exercise it in a real TUI session before relying on it.

## Repository status

Langfuse is implemented as asynchronous telemetry (phase 4) and **never** participates in operational control: the local journal remains the source of truth. Export is OTLP/HTTP (`/api/public/otel/v1/traces`) because Langfuse Cloud retired the v3 ingestion API on 2026-11-16; validated end-to-end against real cloud. Disabled by default — activation in [`docs/how-to-use-agy-workers.md`](docs/how-to-use-agy-workers.md#langfuse-opcional).
