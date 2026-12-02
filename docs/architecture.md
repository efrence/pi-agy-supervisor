# Architecture

## Overview

```mermaid
flowchart TD
    User["User"] <-->|"Pi TUI"| Pi["Pi supervisor"]
    Pi <-->|"worker_* tools"| Ext["pi-extension"]
    Ext <-->|"use cases"| App["WorkerManager\napplication service"]
    App <-->|"state and events"| Store["WorkerStore\njournal + snapshot"]
    App <-->|"workspace"| Git["GitWorktreeManager"]
    App <-->|"ACP stable v1"| Acp["AcpWorkerClient"]
    Acp <-->|"stdio ndjson"| Agy["agy acp\nofficial Antigravity"]
    Agy -->|"Gemini-compatible API"| Endpoint["Gemini API / CLIProxy / other endpoint"]
```

Pi never connects directly to the worker's stdio. Connection ownership is unique: `WorkerManager` through `AcpWorkerClient`.

## Spawn flow

1. `worker_spawn` validates arguments in Pi.
2. `WorkerManager.spawnWorker` records the Worker in the journal with state `queued`.
3. The queue assigns a slot according to `maxConcurrentWorkers`.
4. The workspace is prepared:
   - `existing`: use the explicit cwd;
   - `git-worktree`: create a deterministic branch/worktree.
5. Isolated settings are prepared if they were provided.
6. `agy acp` is started.
7. `initialize` validates the protocol and capabilities.
8. `session/new` creates the session with an absolute cwd.
9. If `model` was requested, it is applied via `session/set_config_option` only if the value is advertised.
10. `session/prompt` sends the initial task.
11. ACP updates are converted into `acp_update` journal events.
12. The terminal stop reason is translated to completed/cancelled/failed.

## Permission/elicitation flow

```mermaid
sequenceDiagram
    participant Agy as agy acp
    participant Acp as AcpWorkerClient
    participant Mgr as WorkerManager
    participant Store as WorkerStore
    participant Pi as Pi supervisor

    Agy->>Acp: session/request_permission or elicitation/create
    Acp->>Mgr: handler
    Mgr->>Store: acp_request_opened
    Store-->>Pi: local event / compact notification
    Mgr-->>Agy: request remains open
    Pi->>Mgr: worker_respond(workerId,requestId,...)
    Mgr->>Store: acp_request_closed
    Mgr-->>Agy: ACP response
```

Invariant: if the runtime dies before responding, the request is invalidated. A request from an old `runtimeId` is never answered after restart.

## State ownership

| Data                                 | Authoritative source                         |
| ------------------------------------ | -------------------------------------------- |
| current operational state            | journal materialization in `WorkerStore`     |
| actual execution of this Pi process  | in-memory runtime in `WorkerManager`         |
| recoverable local history            | `events.jsonl`                               |
| quick lookup after restart           | `snapshot.json` + journal replay             |
| future Langfuse history              | external system, never live control          |

After restarting Pi, the combination is deliberately conservative: we can show what was recorded, but we do not know whether an external process kept running. That is why persisted active state becomes `disconnected` until a validated reattach/resume mechanism exists.

## Supervisor context

There are two different channels:

1. **UI/local:** can receive many events and render them at no context cost.
2. **supervisor model:** receives compact notifications or explicit tool results.

`worker_activity` returns raw/semi-raw events and therefore does enter context. It has a maximum `limit` of 100 and a `since_sequence` cursor. The caller must use small limits.

## Concurrency

`maxConcurrentWorkers` controls how many runtimes are started. The rest remain `queued`. The counter uses in-memory runtimes, not only persisted states, to avoid starting too many processes during transitions.

Cancelling a worker still in the queue marks it cancelled without launching a process. Active cancellation uses `session/cancel`.

## Expected failures

| Failure                      | Behavior                                                       |
| ---------------------------- | -------------------------------------------------------------- |
| `agy` does not exist         | worker `failed` with startup/initialize error                  |
| incorrect auth               | `session/new` fails and worker `failed`                        |
| ACP process dies             | active worker `disconnected`, requests invalidated             |
| response to stale request    | explicit error                                                 |
| worktree path/branch exists  | failure without deleting or reusing                            |
| partially corrupt journal    | invalid lines counted/omitted, snapshot remains recoverable    |
| supervisor restart           | journal visible, runtime unknown `disconnected`                |

## Configuration separation

There are three levels that must not be mixed:

1. **Pi supervisor:** Pi's provider/model.
2. **Antigravity worker:** official `agy` auth/settings/endpoint.
3. **Upstream metadata:** non-operational labels to explain which backend may sit behind an endpoint.

## Extensibility design

The system is prepared to add Langfuse without touching worker control:

- `WorkerStore` already emits ordered events;
- `WorkerManager` does not depend on telemetry;
- events have stable ids per worker and sequence;
- `upstream` metadata is already separated from launch operational config.

The integration must consume the journal/queue asynchronously and idempotently.
