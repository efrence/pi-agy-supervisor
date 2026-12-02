# Pi Extension

## Role

`packages/pi-extension` is the supervisor interface. It does not run worker work and does not keep an independent copy of state. It creates a singleton `WorkerManager` and exposes the use cases as Pi tools.

Main file:

```text
packages/pi-extension/src/index.ts
```

## Loading

Local development:

```bash
pi -e ./packages/pi-extension/src/index.ts
```

Pi-managed local install:

```bash
pi install ./packages/pi-extension -l
```

Run `pnpm build` before loading it. `pi-extension` consumes the published `@pi-agy-fusion/core` API from `dist`.

## Exposed tools

### `worker_spawn`

Enqueues a worker and returns immediately.

Main parameters:

| Field                                | Type                        | Description                                                                                                               |
| ------------------------------------ | --------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `prompt`                             | string, required            | initial worker instruction                                                                                                |
| `title`                              | string                      | human-readable label                                                                                                      |
| `taskId`                             | string                      | business identity; generated if omitted                                                                                   |
| `parentTaskId`                       | string                      | delegation relationship                                                                                                   |
| `cwd`                                | string                      | initial cwd; defaults to Pi's cwd. With `existing` it is the final workspace; with `git-worktree` it is the repo fallback |
| `repoRoot`                           | string                      | explicit repo for the worktree                                                                                            |
| `workspacePolicy`                    | `git-worktree` / `existing` | default `git-worktree`                                                                                                    |
| `baseRef`                            | string                      | default `HEAD`                                                                                                            |
| `model`                              | string                      | exact selector visible in ACP config options; if omitted, `agy`'s default is used                                         |
| `command`                            | string                      | Antigravity executable; default `agy`                                                                                     |
| `settings`                           | object                      | isolated, non-secret settings                                                                                             |
| `geminiDir`                          | string                      | existing, already prepared Gemini dir                                                                                     |
| `geminiBaseUrl`                      | string                      | Gemini-compatible root endpoint for this worker                                                                           |
| `upstreamProvider` / `upstreamModel` | string                      | non-operational, non-secret metadata                                                                                      |

Initial result: ids, state, and a summary. It does not wait for the task to finish.

`settings` keys that look secret (`apiKey`, `token`, `password`, `credential`, and similar) are rejected. Credentials must come from the process environment. Concurrency is not a per-worker parameter: set it with `PI_AGY_MAX_CONCURRENT_WORKERS` before starting Pi.

### `worker_list`

Returns a compact roster:

- id;
- state;
- title;
- workspace path/branch;
- ACP session, if one exists;
- count of open requests.

It does not include the transcript or the full result.

### `worker_status`

Returns the current persisted/materialized state and relevant metadata. Use it before answering requests or reading results.

### `worker_result`

Returns the terminal result if one exists. If it does not, it returns the current state and any relevant error or requests. It does not block until completion.

### `worker_activity`

Returns local journal events for a worker.

Parameters:

- `worker_id`;
- `limit` default 20, maximum 100;
- `since_sequence` explicit cursor.

Warning: a tool return enters the supervisor model's context. Use small limits, and request ranges only when you need to diagnose.

### `worker_steer`

Sends an additional prompt to an active session. It does not immediately interrupt tools, and it does not rewrite the original prompt.

### `worker_cancel`

Cancels a queued or active worker. It does not delete the workspace or the journal.

### `worker_respond`

Answers open requests.

To select a permission option:

```json
{
  "worker_id": "wrk-...",
  "request_id": "req-...",
  "permission_option_id": "allow-once"
}
```

To cancel a permission request:

```json
{
  "worker_id": "wrk-...",
  "request_id": "req-...",
  "cancel_permission": true
}
```

To accept an elicitation with form content:

```json
{
  "worker_id": "wrk-...",
  "request_id": "req-...",
  "elicitation_action": "accept",
  "elicitation_content": {
    "answer": "..."
  }
}
```

`elicitation_action: "decline"` or `"cancel"` may also be used.

The server validates the current runtime and the option id.

## `/agy-workers` command

Shows a compact roster without injecting detailed events into context. It is meant for quick human inspection.

## Notifications

The extension emits minimal notifications for actionable events:

- completion/failure/cancellation;
- disconnection;
- open permission/elicitation;
- suspected inactivity.

It does not send every text chunk or every tool update to the model.

## Context isolation

Deliberate design:

```text
evento ACP → journal/UI local
                 ↘ no entra automáticamente al contexto

supervisor explícito → worker_activity → contexto
```

This keeps a small-context supervisor from drowning in worker transcripts and outputs. If a summarizer is added, it must be an explicit policy with deterministic prompts and truncation — not an accidental leak of full stdout.

## Inactivity monitor

Every 30 seconds the extension checks activity and flags a suspicion when more than 5 minutes pass with no recorded activity. It does not call `fail` or `cancel` automatically because:

- some tools emit no updates while they run;
- a model may take time to respond;
- operational false positives are not acceptable.

## Tool errors

Errors returned to Pi are compact strings or structures. They do not expose full stack traces to the model unless those traces are needed for diagnosis and are bounded.

## Relationship to Pi providers

The Pi supervisor may use Anthropic, OpenRouter, Gemini, or any other provider Pi supports. That choice does not determine the worker runtime. There is no magical API-key sync between the two.

## Open decisions for a rich UI

Not implemented yet:

- per-worker diff viewer;
- tool-call tree;
- native Pi interactive permission prompt;
- reattach/resume;
- visual journal pagination;
- filtering by event type.

These pieces can be built on the same journal and `WorkerManager` without changing the domain.
