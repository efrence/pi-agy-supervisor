# Domain-Driven Design

This project applies Domain-Driven Design (DDD) pragmatically. The goal is not ceremonial layering. It is to protect three invariants:

1. worker control is a domain and application decision, not a protocol decision;
2. ACP, git, processes, and files are replaceable infrastructure details;
3. Pi is a supervisor interface, not the owner of worker state.

## Ubiquitous language

| Term              | Meaning in this project                                                                                                 |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Supervisor        | The primary agent run by Pi. It delegates and observes, but does not run the worker loop.                               |
| Worker            | An independent unit of work, identified by `workerId`, usually bound to an ACP session.                                 |
| ACP session       | A protocol session created with `session/new` inside an `agy acp` process.                                              |
| Runtime           | The live ACP process or client that currently controls a session. It does not automatically survive Pi.                 |
| Pending request   | An open permission request or elicitation, identified by `requestId` and bound to a `runtimeId`.                        |
| Steering          | Sending an additional prompt to an active session. It does not promise a pause or immediate interruption.               |
| Cancellation      | `session/cancel` of the current turn. It does not delete the conversation or the workspace.                             |
| Journal           | An append-only record of operational events, used as the local source of truth.                                         |
| Reconciliation    | The post-startup or post-restart process that marks unknown execution as `disconnected` and invalidates stale requests. |
| Workspace         | The directory a worker operates in: an existing directory or a git worktree.                                            |
| Capability        | An operation that may be supported, unsupported, or unverified for the real runtime.                                    |
| Upstream metadata | Non-operational, non-secret information about the final provider and model, useful for telemetry.                       |

## Bounded contexts

### Worker Orchestration

Code:

```text
packages/core/src/domain/worker
packages/core/src/application
```

Responsibilities:

- define the `WorkerRecord` aggregate;
- represent lifecycle, capabilities, requests, outcome, and workspace as business concepts;
- coordinate use cases: spawn, steer, cancel, respond, reconcile, list, and read activity.

Not responsible for:

- JSON-RPC serialization;
- process spawning;
- the Pi UI;
- Langfuse export.

### ACP Infrastructure

Code:

```text
packages/core/src/infrastructure/acp
```

Responsibilities:

- start and stop `agy acp` processes;
- translate application-service calls into stable ACP v1;
- receive notifications and client requests;
- provide an in-process simulator for deterministic tests.

Not responsible for:

- deciding whether a worker should be cancelled;
- deciding permission policy;
- persisting state.

### Persistence Infrastructure

Code:

```text
packages/core/src/infrastructure/persistence
```

Responsibilities:

- append-only JSONL;
- recoverable snapshots;
- ordered replay;
- reducing events to current state;
- structural validation of events.

Not responsible for:

- knowing whether a request is still live in the runtime;
- deciding whether a model is compatible;
- exporting telemetry.

### Workspace Infrastructure

Code:

```text
packages/core/src/infrastructure/workspace
```

Responsibilities:

- create isolated git worktrees;
- validate base refs;
- fail on collisions instead of deleting or reusing them.

Not responsible for:

- cleaning up worktrees;
- making commits or pushes;
- deciding whether two tasks collide semantically beyond path and branch.

### Supervisor Interface

Code:

```text
packages/pi-extension/src
```

Responsibilities:

- expose use cases as Pi tools;
- emit compact notifications;
- keep detailed activity out of context unless explicitly requested;
- provide the `/agy-workers` command.

### Capability Validation

Code:

```text
packages/capability-probe/src
```

Responsibilities:

- measure capabilities of the mock and of real `agy acp`;
- produce redacted evidence;
- prevent the architecture from assuming unverified capabilities.

## Aggregates

### Worker aggregate

`WorkerRecord` is the root of the Worker aggregate. It contains or references:

- identity: `workerId`, `taskId`, `parentTaskId`, `piSessionId`, `acpSessionId`;
- assignment: `prompt`, `title`, `workspace`, `launch`;
- lifecycle: `status`, timestamps, `eventSequence`, `runtimeId`;
- interaction: `pendingRequests`, `capabilities`;
- outcome: `result`, `error`, `artifacts`;
- non-secret extensibility: `metadata`.

Invariants:

- `workerId` is never reused;
- `eventSequence` is monotonic per worker;
- only `open` requests from the current runtime can be resolved;
- a terminal worker does not become active again through replay;
- an active worker with no runtime after reconciliation becomes `disconnected`;
- launch metadata contains no secret values.

### Worker Event journal

`WorkerEvent` records are not a separate mutable aggregate. They are the append-only history that materializes the aggregate. The correct write path is:

1. build the event with the next sequence for that worker;
2. append JSONL;
3. apply the in-memory reducer;
4. publish to listeners;
5. snapshot as a recovery optimization.

## Repository and application service

`WorkerStore` is the repository and persistence adapter. It does not expose SQL or files to the domain. It exposes meaningful operations:

- `registerWorker`
- `setStatus`
- `patchWorker`
- `openRequest`
- `closeRequest`
- `appendAcpUpdate`
- `recordEvent`
- `markDisconnected`

`WorkerManager` is the application service. It coordinates:

- queue and concurrency;
- workspace allocation;
- settings isolation;
- the ACP process;
- incoming requests;
- supervisor commands;
- reconciliation.

## Allowed dependencies

```text
domain ───────────────┐
                      │
application ──────────┤ uses domain interfaces and contracts
                      │
infrastructure ───────┘ implements technical details and is coordinated by application

pi-extension ── uses the public core API
capability-probe ── uses the public core API
```

Practical rules:

- `domain` does not import `@agentclientprotocol/sdk`;
- `application` may know ACP protocol operations and types because controlling sessions is its use case, but it must not handle stdio or construct transports;
- `domain` does not import the ACP SDK; the `application` layer may use protocol types as use-case contracts, but only `infrastructure/acp` creates SDK connections and transports;
- only `infrastructure/persistence` writes `events.jsonl` and `snapshot.json`;
- `pi-extension` never reads the journal directly.

## Anti-overengineering policy

DDD here does not mean:

- empty interfaces for every class;
- dependency-injection frameworks;
- distributed event sourcing;
- sagas or an external message bus;
- a separate file for every value object.

It does mean:

- names from the business language;
- clear ownership of invariants;
- replaceable, testable infrastructure;
- application tests that do not require a real process;
- documentation of unverified capabilities.

## Expected future extensions

### Langfuse Telemetry context

This should enter as a separate bounded context:

```text
packages/core/src/application/telemetry-exporter.ts   # use case/queue, if needed
packages/core/src/infrastructure/langfuse/            # SDK/CLI/API adapter
```

Invariant: a telemetry failure never changes `WorkerStatus` and never blocks permission, steering, or cancel.

### Worker UI context

Pi’s rich viewer may grow inside `pi-extension` or split into `packages/worker-ui`, but it remains an interface, not a source of truth.
