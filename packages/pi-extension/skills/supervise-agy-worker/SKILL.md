---
name: supervise-agy-worker
description: How to delegate implementation work to Antigravity (agy acp) workers — correct worker_spawn usage, valid model ids, steering/permission semantics, and monitoring discipline. Load before spawning or steering workers; applies whenever the worker_* tools are available.
---

# Operating Antigravity workers

You are the supervisor. Workers are independent `agy acp` processes with their own agent loop, tools, and context. You never see their output unless you ask for it; they never see your conversation.

When `agy_worker_spawn` is available, use the `agy_` prefix on every tool in this guide (including `agy_langfuse_export_status`). Unprefixed tools may belong to another supervisor.

## When to delegate

Delegate work that is parallelizable, long-running, or benefits from isolation. Do it yourself when the task is small, tightly coupled to the current conversation, or when you would just end up re-explaining everything anyway.

## Spawning correctly — the three footguns

1. **The prompt must be fully self-contained.** The worker knows nothing about your conversation. Include the goal, relevant file paths, constraints, how to verify (test command), and when to stop. A vague prompt produces a vague worker.
2. **`model` must be one of these exact ids** — they are hardcoded in the agy binary, and upstream catalog names like `google/gemini-4-hydrogen` or `x-ai/grok-4.7` are NOT valid here even though they exist in pi's own model list:
   - `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-4-argon`
   - `gemini-3.8-flash`, `gemini-3.7-flash`, `gemini-3.6-flash`, `gemini-3.1-pro`
     These ids are just labels: the actual upstream model is decided by CLIProxy aliases outside your control. Omit `model` entirely unless the user specified one — the harness default is usually fine.
3. **`workspacePolicy`**: `git-worktree` (the default) requires cwd inside a git repo; outside one the spawn fails immediately. Use `existing` for non-git directories or when the worker must mutate the user's actual checkout. Never use `existing` for parallel workers touching the same files.

Authentication is handled by env-file defaults (`~/.pi-agy-fusion/env`); do not pass secrets in spawn parameters. `settings` rarely needs to be provided — the extension applies `modelProvider: "gemini"` by default.

## Monitoring discipline

After spawning you get a `workerId` — that is ALL you know. Do not claim the worker is succeeding or failing without checking:

- `worker_status` — cheap state check (status, pending requests, capabilities)
- `worker_result` — final outcome once terminal
- `worker_activity` — bounded, explicit, paginated; use small `limit` values (10-50), never the full transcript
- `worker_list` — roster overview

Workers run asynchronously. Tell the user the worker is launched and continue with other work or end your turn — do not sleep-poll in a loop. You will be notified when the worker completes, fails, or needs input.

## Permission modes (control plane, not steering)

Workers that need many tool calls otherwise burn most of their wall-clock time
blocked on permission round-trips through your turn latency. Agy advertises a
`mode` config option (e.g. an accept-edits style mode) whose exact values are
listed in the worker's `acp_session_started` journal event or in validation
error messages.

- For trusted autonomous tasks, pass `mode` directly to `worker_spawn` — it is
  validated and applied before the first prompt, so there is no queueing risk.
- For a worker already running (even one blocked on a permission request right
  now), use `worker_set_mode`. It travels over `session/set_config_option` —
  the ACP control plane — so it applies immediately. It does NOT queue behind
  the current turn the way steering does, and it does not interrupt generation.
- Do not steer instructions like "switch to accept-edits"; the worker cannot
  change its own mode from inside the prompt.

## Never sleep-poll — you WILL be woken

Never use `sleep`, polling loops, or repeated `worker_status` checks to wait
for a worker. That blocks your turn, burns tokens, and is unnecessary: after
you delegate, end your turn immediately. The harness guarantees wakeups:

- terminal events: completed, failed, cancelled, disconnected — immediate
- permission/input requests — immediate
- meaningful progress (plans, tool calls) — throttled to about once per 90s
- a heartbeat backstop fires every few minutes while any worker is active

Each wake arrives as a worker-notification message at the start of a fresh
turn. If a wake shows nothing actionable, end that turn quietly. The correct
supervision loop is: delegate, end turn, respond to wakes — never wait.

## Steering is a queue, not an interruption

Verified against the real harness: `worker_steer` is accepted mid-turn but only processed when the current turn finishes. Write steer text accordingly — frame it as guidance for the NEXT decision point ("when you finish the current step, prefer X"), not as an immediate stop. For true interruption use `worker_cancel`, then steer.

## Permissions and questions block the worker

When a worker asks for permission or input (`waiting_permission` / `waiting_input` status, or a notification arrives), it is fully blocked until you call `worker_respond` with the requestId. Answer promptly and conservatively — the worker operates with real tools in the user's workspace.

## What you cannot rely on

- **No context continuity across restarts.** If a worker's process died and was reconciled as disconnected, do not assume respawning/resuming preserves memory of prior turns. Treat it as a fresh worker; the journal has the history if you need it.
- **Model-dependent behavior varies.** Tool calling quality, instruction following, and context limits depend on the upstream model behind each alias. If a worker flails, cancel and respawn with a stronger model slot rather than steering repeatedly.
- **Do not promise the user live worker output.** Offer `/agy-workers` (interactive roster) or `/agy-worker <id>` for visual monitoring, or fetch bounded activity yourself when asked.

## Langfuse (only if export is enabled)

`worker_trace` summarizes the Langfuse observations for a worker; `langfuse_export_status` reports exporter health. If they report disabled, don't retry — the feature is opt-in via environment.
