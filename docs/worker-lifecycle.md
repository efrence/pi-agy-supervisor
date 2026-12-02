# Worker lifecycle

## States

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> starting
    starting --> running
    running --> waiting_permission
    running --> waiting_input
    waiting_permission --> running
    waiting_input --> running
    queued --> cancelled
    running --> completed
    running --> failed
    running --> cancelled
    waiting_permission --> cancelled
    waiting_input --> cancelled
    queued --> disconnected
    starting --> disconnected
    running --> disconnected
    waiting_permission --> disconnected
    waiting_input --> disconnected
```

`disconnected` does not necessarily mean the worker died. It means this supervisor no longer has a live runtime it can use to verify the worker's state.

## Identity

Every worker has:

- `workerId`: a stable local identity;
- `taskId`: the business or delegation unit;
- `piSessionId`: an optional supervisor session;
- `acpSessionId`: the protocol session, when one exists;
- `runtimeId`: the concrete live process or client instance.

`runtimeId` is essential for requests: a `requestId` can be answered only if it belongs to the current runtime.

## Spawn

`worker_spawn` does two separate things:

1. records the worker in the journal as `queued` and returns immediately;
2. lets the queue start it when a slot is free.

That keeps the supervisor from blocking on process or model startup.

## Running

The `running` state means the runtime is alive and no request is open. It does not mean the model is producing tokens at that moment; it may be running a silent tool.

## Waiting states

### `waiting_permission`

This state is entered when ACP calls the client with a permission request. The following are stored:

- `requestId`;
- `workerId`;
- `runtimeId`;
- `acpSessionId`;
- summary;
- offered options;
- bounded request details.

The request stays open until:

- supervisor or human policy answers it;
- it is cancelled;
- the runtime exits and invalidates it.

### `waiting_input`

This state is entered for elicitation or a question. The response uses the protocol actions (`accept`, `decline`, `cancel`) and, optionally, form content.

## Respond

`worker_respond` checks that:

- the worker exists;
- the request exists;
- the request is still `open`;
- the request belongs to the current live runtime;
- the permission option is one of the options that were offered.

Expected errors:

- request not found;
- request already closed;
- stale runtime;
- invalid option.

## Steering

`worker_steer` sends another `session/prompt` to the same active session.

It does not change the original prompt, and it is not a substitute for cancellation. It may coexist with the current turn, depending on ACP and harness semantics. A successful send is recorded as `worker_steered`; if the request fails, `worker_steer_failed`.

## Cancellation

`worker_cancel` has two behaviors:

- queued: removes the worker from the queue and marks it `cancelled`;
- active: sends `session/cancel` and records `worker_cancel_sent`.

The terminal state is confirmed when the prompt returns `stopReason=cancelled`, or when the runtime exits in a consistent way.

## Completion

`completed` is used only for `stopReason=end_turn`. The result includes the text of observed chunks, bounded in memory. Fields such as cost or tokens are not invented when ACP does not expose them.

## Failure

`failed` covers startup, auth, or prompt failure, or a stop reason that is not an expected terminal outcome. When present, the error includes a bounded message, code, and stack.

## Disconnected and restart

Before a restored journal is used, `reconcile()` walks active workers and:

- invalidates open requests;
- marks them `disconnected`;
- records `worker_reconciled`.

That prevents answers to old requests that may belong to a dead or unknown process.

## Inactivity

The extension emits `inactivity_suspected` when an active worker has had no activity past a threshold. This is an operational suspicion, not a domain state.

Reason: a legitimate tool can run for minutes without emitting updates.

## Cleanup

Closing the runtime releases the process and client. It does not delete:

- the journal;
- the worktree;
- produced files;
- the git branch;
- session identifiers.

Destroying ACP conversations (`session/delete` / `close`) is left to a later, validated policy.
