# How to use pi-agy-fusion (Antigravity workers)

A practical guide for day-to-day use. For architecture and design, see [`architecture.md`](architecture.md); for verified capabilities, see [`capability-matrix.md`](capability-matrix.md).

## Installation and loading

Install the extension with pi's installer:

```bash
cd ~/Dev/pi-agy-fusion
pnpm build                                # required: core is consumed from dist
pi install ./packages/pi-extension -l     # project-local (this repo only)
pi install ./packages/pi-extension        # global (all projects)
```

Requirements for it to load:

- The extension's `package.json` declares `"pi": { "extensions": ["./src/index.ts"] }` — without that field, pi does not know which file to load and the extension is silently ignored.
- A project-local install (`.pi/settings.json`) loads **only inside the repo** and requires you to approve project trust the first time.
- `/reload` reloads extensions in auto-discovered locations after you edit the code.

Quick check that it is loaded — inside pi:

```
> qué tools worker_* tienes disponibles?
```

It should list `worker_spawn`, `worker_list`, `worker_status`, `worker_result`, `worker_activity`, `worker_steer`, `worker_cancel`, `worker_respond`, `worker_trace`.

## The two layers of use

### 1. Natural language (the primary way)

You **do not** call the tools yourself. The supervisor model uses them when you ask for work that can be delegated:

```
> implement the users table migration in a worker while I review the PR
> how is the worker doing?
> dale steer: usa transacciones en vez de queries sueltas
> cancel the migration worker
```

The supervisor decides when to use `worker_spawn`, `worker_status`, `worker_steer`, `worker_cancel`, and `worker_result`. Workers run in **independent** `agy acp` processes — they do not block the conversation with pi, and they survive supervisor restarts (via the journal).

### 2. Slash commands (direct visual inspection and control)

| Command                  | What it does                                             |
| ------------------------ | -------------------------------------------------------- |
| `/agy-workers`           | Interactive overlay with the live roster of every worker |
| `/agy-worker <workerId>` | Opens the activity viewer directly for one worker        |

These two are always available. When this is the only supervisor plugin loaded, two short aliases are also registered: `/workers` and `/worker <workerId>`. They behave exactly like the names above. If another supervisor plugin is installed, it owns the short aliases and this extension keeps only `/agy-workers` and `/agy-worker` — see [Coexisting with other supervisors](#coexisting-with-other-supervisors).

There is also a **persistent widget below the editor** with a compact roster summary (state, recent activity, elapsed) — visible without opening anything.

## Coexisting with other supervisors

More than one supervisor plugin can run in the same pi session (for example, one that drives Antigravity workers and another that drives a different harness). They stay fully independent — separate state directories, separate journals, separate classes of workers — and cooperate only through two generic contracts:

- **Tool names.** Alone, this extension exposes `worker_spawn`, `worker_status`, `langfuse_export_status`, and the rest unprefixed. When another supervisor is present, the same tools are exposed as `agy_worker_spawn`, `agy_worker_status`, `agy_langfuse_export_status`, etc. The prefix guarantees no name collision regardless of plugin load order. Notifications and tool output always reference the names actually registered for this session.
- **Roster contract `pi:worker-roster:collect:v1`.** This extension answers that event with a live worker source (list / subscribe / open), so a combined `/workers` roster hosted by either plugin includes Antigravity workers and opens each in its own viewer. `/agy-workers` and `/agy-worker` remain the permanent, backend-specific entry points.
- **State stays separate.** This supervisor keeps its journal, snapshots, exporter checkpoints, and worktrees under `.pi-agy-supervisor/` (the Gemini directories that `agy` uses for isolation are also created there). The legacy `.pi-agy-fusion/` directory is never read, migrated, reconciled, relabeled, or written by this extension, because it may hold records and live sessions belonging to a different supervisor. The existing global and project env files are exceptions, and only as read-only configuration for worker credentials.

## Roster keys (`/agy-workers`)

| Key                    | Action                                  |
| ---------------------- | --------------------------------------- |
| `↑`/`↓` or `k`/`j`     | Move between workers                    |
| `Enter`                | Open the viewer for the selected worker |
| `q` / `Esc` / `Ctrl+C` | Close                                   |

Closing the viewer returns to the roster; closing the roster exits entirely.

## Worker viewer keys

| Key                                  | Action                                                                        |
| ------------------------------------ | ----------------------------------------------------------------------------- |
| `Enter` or `s`                       | Open the steering composer; `Enter` sends the guidance                        |
| `x`                                  | Cancel the worker                                                             |
| `p`                                  | Answer or open the pending request (permission or question)                   |
| `j`/`k`, arrows, `PageUp`/`PageDown` | Scroll (scrolling up freezes auto-follow; returning to the bottom resumes it) |
| `g` / `G` (or `Home`/`End`)          | Jump to the start / the end                                                   |
| `Enter` on a request option          | Approve or choose that option                                                 |
| `d` on a request                     | Decline or cancel the request                                                 |
| `q` / `Esc`                          | Close the viewer                                                              |

## A complete typical flow

1. Open `pi` inside the working project.
2. Ask in natural language: `> spawn a worker that writes tests for src/foo.ts`.
3. The widget below the editor starts updating: state `running`, latest activity.
4. If the worker asks for permission (for example, to write a file) or asks a question, the supervisor gets a notification and the worker is marked in the roster. With `/agy-workers` → `Enter` → `p`, the action UI opens; approve with `Enter` on the option, or decline with `d`.
5. To redirect the work without waiting for the supervisor, open the steering composer with `s` in the viewer.
6. When the worker finishes, the supervisor receives the completion notification and uses `worker_result` to fold the result into the conversation.

## Caveats verified against the real harness

- **Steering is a queue, not an interrupt.** A steer is accepted mid-turn but processed only when the current turn ends; it does not cut the generation in progress (verified: the worker finished its count to the end before handling the steer).
- **Cross-process resume does not reliably restore context.** After an agy process restart, do not assume the worker remembers the previous turn. The local journal under `.pi-agy-supervisor/` is the source of truth for reconstructing state. (Historical journals from another supervisor may live under `.pi-agy-fusion/`; this extension leaves them untouched.)
- **Permissions and elicitation do flow end to end** with a real model (verified against the free upstream).
- **The worker model** is chosen from the 8 fixed ids that `agy acp` accepts (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-4-argon`, `gemini-3.x-flash`, `gemini-3.1-pro`). Actual routing is decided by CLIProxyAPI aliases — see [`configuration.md`](configuration.md). Today `gemini-4-neon` → `baidu/ernie-5.5-flash-preview:free` (cost $0).

## Supervisor skill

The package includes the `supervise-agy-worker` skill (`skills/supervise-agy-worker/SKILL.md`), which pi loads automatically with the extension. It teaches the supervisor model the operational knowledge that does not fit in tool descriptions: the 8 valid model ids (and why upstream names do not work), self-contained prompts, monitoring discipline without polling, steering's queue semantics, and the obligation to answer permissions promptly. If the supervisor misuses the tools (invalid models, missing settings), check first that the skill is loaded.

## Worker credentials (env file)

`agy` processes inherit pi's environment. So you do not have to export `GEMINI_API_KEY` in every shell, the extension reads dotenv-style env files and applies them as defaults to **every** worker:

| File                           | Scope                   |
| ------------------------------ | ----------------------- |
| `~/.pi-agy-fusion/env`         | Machine-global defaults |
| `<project>/.pi-agy-fusion/env` | Per-project overrides   |

Format is `KEY=VALUE`, one pair per line, `#` for comments. Typical example with CLIProxy:

```
GEMINI_API_KEY=<access-key-de-cliproxy>
GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:8317
```

Rules:

- **chmod 600, never commit** — the project `.pi-agy-fusion/` directory is already gitignored.
- File values only fill gaps: a variable already present in pi's environment (exported in the shell) **wins** over the file.
- Values are never journaled — the journal records key names only.
- Without these credentials, the worker fails at spawn with `Authentication required` (verified).

## Langfuse (optional)

Export is disabled by default. To enable it, export these before opening pi:

```bash
export PI_AGY_LANGFUSE_ENABLED=true
export LANGFUSE_PUBLIC_KEY=pk-lf-...
export LANGFUSE_SECRET_KEY=sk-lf-...
export LANGFUSE_BASE_URL=https://cloud.langfuse.com   # opcional si es cloud
export PI_AGY_LANGFUSE_EXPORT_PAYLOADS=true           # opcional: incluir prompts/contenido redactado
```

With export enabled:

- The supervisor can use `worker_trace` (summarize observations from the worker trace via API v2) and `langfuse_export_status` (exporter health: queue, drops, failures).
- Transport is OTLP/HTTP (`/api/public/otel/v1/traces`); the v3 ingestion API was removed from Langfuse Cloud on 2026-11-16 — see [`langfuse-roadmap.md`](langfuse-roadmap.md).
- Export never blocks or interferes with workers: a bounded queue with drop-oldest, exponential backoff, and checkpoints in `.pi-agy-fusion/langfuse-checkpoints.json`.

## Quick troubleshooting

| Symptom                                        | Likely cause                                                                                                                                                              |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/agy-workers` does not appear in autocomplete | The extension is not installed for this directory (project-local vs global), the `pi` field is missing from package.json, or the project has not been approved as trusted |
| worker_* tools missing                         | Same as above; verify with `> qué tools worker_* tienes?`                                                                                                                 |
| Worker does not start / model error            | The model id is not one of agy's 8 fixed ids, or the alias does not route in CLIProxy — see [`troubleshooting.md`](troubleshooting.md)                                    |
| `worker_trace` says "export disabled"          | `PI_AGY_LANGFUSE_ENABLED=true` or the keys are missing from pi's environment                                                                                              |
