# Pi Supervisor, Antigravity Workers, and Langfuse

## Implementation plan

**Status:** Proposed architecture; integration and capability validation required.

**Goal:** Run the main supervising agent in Pi, delegate implementation work to ephemeral workers running in the official Antigravity harness through ACP, display their activity inside Pi, and retain searchable traces in Langfuse.

This document specifies a system to build. Proposed tools, types, events, and module names below are application interfaces, not claims that existing packages already implement them.

## 1. Outcomes

The completed system should let the user and supervisor:

- Start several independently identifiable Antigravity workers from a Pi session.
- Observe worker messages, tool activity, diffs, questions, and permission requests exposed by ACP.
- Inspect detailed worker activity in Pi without automatically inserting that activity into the supervisor's model context.
- Send steering instructions while a worker is running, when supported by the installed Antigravity version.
- Cancel a turn, retain its conversation when supported, and continue it later with clearly documented semantics.
- Receive concise notifications when a worker completes, fails, requests input, or appears inactive.
- Query detailed historical activity through the official Langfuse CLI or a focused Pi tool.
- Recover task identity and recorded activity after a Pi restart.

## 2. Design decisions

| Area | Decision |
| --- | --- |
| Supervisor runtime | Pi hosts the main agent and its normal extension ecosystem. |
| Worker runtime | The official Antigravity CLI executes worker tasks through `agy acp`. |
| Protocol ownership | Use the official ACP server and a compatible ACP client library. Do not implement a replacement Antigravity server. |
| Pi integration | Build one orchestration extension with separate ACP, state, UI, notification, and telemetry modules. Reuse an existing client where its behavior fits. |
| Worker identity | Initially map each worker to one independently addressable ACP session. |
| Current state | Maintain a local registry and event journal as the operational source of truth. |
| Live display | Render directly from local worker state and ACP events. |
| Historical traces | Export observable worker activity to Langfuse asynchronously. |
| Detailed queries | Use the official `@langfuse/cli`, the Langfuse API, or a narrow wrapper tool. |
| Main-agent tracing | Optionally use the official experimental `@langfuse/pi-observability-plugin` for the Pi supervisor. |
| Terminal layout | Start with the Pi TUI. Additional viewers or tmux layouts are later enhancements. |

Keep Antigravity responsible for its agent loop, tools, authentication, and execution settings. A package that merely exposes Antigravity as a model provider is not automatically a suitable worker-delegation backend.

## 3. Architecture

```mermaid
flowchart TD
    S["Supervisor in Pi"] <-->|"Worker tools and concise notifications"| O["Pi orchestration extension"]
    O <-->|"ACP"| A["Official agy worker sessions"]
    O <-->|"State and journal"| R["Local worker registry"]
    R -->|"Live activity"| U["Worker UI inside Pi"]
    O -->|"Asynchronous trace export"| L["Langfuse"]
    S <-->|"Explicit detail queries"| Q["Langfuse CLI or query tool"]
    Q <-->|"API"| L
```

The ACP connection has one owner: the extension's client/manager. UI components, telemetry exporters, and supervisor tools consume its normalized events. They do not independently read the server's stdio stream.

The optional official Pi observability plugin records the supervisor separately. Establish an explicit correlation convention between supervisor activity and exported worker activity; automatic trace parenting across independent plugins must be verified rather than assumed.

## 4. Compatibility gate before implementation

Record the exact Pi, Antigravity CLI, ACP SDK, Langfuse server, and Langfuse SDK versions used for the prototype.

Validate these behaviors with a small real worker session:

1. `agy acp` starts and initializes using an authentic client identity.
2. Authentication works through the official supported flow.
3. The required model is actually offered to this client and account.
4. Messages, tool updates, diffs, permission requests, and questions arrive as expected.
5. Two worker sessions can be distinguished and controlled independently. Measure actual concurrency; use separate server processes if necessary.
6. A prompt sent during a running turn performs the documented steering behavior.
7. Cancellation has a known effect on tools, pending questions, and permission requests.
8. Loading or resuming a session works as expected, including whether history is replayed.
9. Behavior after a turn finishes is understood, including background activity if supported.

**Model availability is a release gate.** Google's documentation distinguishes Gemini availability in arbitrary ACP clients from third-party model availability in named supported clients. Do not assume that a Pi client can access every model visible in the official Antigravity interfaces, and do not impersonate another client to obtain access.

**Pause is not a promised capability.** Steering, cancelling a turn, resuming a conversation, and freezing execution are different operations. Only expose controls that the tested runtime actually supports. If exact suspend/resume is required and unavailable, record that requirement as unmet.

**Exit criterion:** A versioned capability matrix identifies each operation as supported, unsupported, or unverified, with short evidence from the prototype.

## 5. Extension modules

| Module | Responsibility |
| --- | --- |
| `acp-client` | Own transport, initialization, session operations, streamed updates, permissions, questions, steering, and cancellation. |
| `worker-manager` | Map tasks to sessions, enforce concurrency limits, manage lifecycle, and route commands. |
| `worker-store` | Maintain current state, append journal events, and restore recorded activity. |
| `supervisor-tools` | Expose compact worker commands and bounded detail queries to the Pi agent. |
| `notifications` | Deliver important worker events to the supervisor without flooding its context. |
| `worker-ui` | Render the roster, activity viewer, pending requests, and supported controls. |
| `langfuse-exporter` | Convert observable activity to traces and export independently of worker execution. |
| `trace-query` | Retrieve selected historical observations through the API or official CLI. |

Prefer clear module boundaries inside one extension before introducing additional processes or plugins.

## 6. Worker state and persistence

Maintain at least these fields per worker:

| Field | Purpose |
| --- | --- |
| `workerId`, `taskId`, `parentTaskId` | Stable application identity and task relationships. |
| `piSessionId`, `acpSessionId` | Correlate the supervisor and the external conversation. |
| `traceId`, `workerObservationId` | Locate historical telemetry and parent observations. |
| `label`, `task`, `workspace` | Describe the assignment and execution directory. |
| `status`, `lastActivityAt` | Present current lifecycle state and activity freshness. |
| `pendingRequests` | Track permission or question requests and their resolution. |
| `eventSequence` | Order recorded events and support replay without duplication. |
| `result`, `error`, `artifacts` | Retain the outcome and references to produced work. |
| `capabilities` | Record which controls are available for this worker. |

Use explicit lifecycle states such as `queued`, `starting`, `running`, `waiting_permission`, `waiting_input`, `completed`, `failed`, `cancelled`, and `disconnected`. Keep telemetry export health separate from execution state.

Persist an append-only event journal plus a recoverable snapshot. JSONL and JSON are sufficient for the first prototype; move to SQLite only if query or concurrency requirements justify it.

After a restart, show recorded activity immediately, but mark live execution as unknown or disconnected until reconciled with the runtime. Restoring a journal does not restore an ACP connection or a pending protocol request. Revalidate pending requests before allowing a response.

Ephemeral workers should have a controlled cleanup policy: retain their outcome, session identifiers, and journal before closing sessions or releasing runtime resources. Distinguish completing an assignment from destroying its conversation.

## 7. Supervisor-facing tools and notifications

Proposed tool surface:

| Tool | Behavior |
| --- | --- |
| `worker_spawn` | Start or enqueue a task; return a worker ID promptly. |
| `worker_list` | Return compact states, current activity, and pending-input flags. |
| `worker_status` | Inspect one worker without returning its entire transcript. |
| `worker_result` | Return the final outcome and artifact references. |
| `worker_activity` | Retrieve bounded recent local events, with cursor and size limits. |
| `worker_steer` | Send an additional instruction using tested ACP steering behavior. |
| `worker_cancel` | Cancel the current turn with explicit documented semantics. |
| `worker_continue` | Continue an existing conversation if supported. |
| `worker_respond` | Resolve a specific pending request when the configured policy permits it. |
| `worker_trace_query` | Retrieve selected historical tool activity from Langfuse. |

Notifications should cover completion, failure, questions, permission requests, and prolonged inactivity. Include the worker ID, a short description, the relevant request ID, and an actionable next step.

Implement delivery both while the supervisor is idle and while it is already taking a turn. Use Pi's supported message scheduling mechanisms, deduplicate notices, and prevent unrelated events from starting concurrent supervisor turns.

Distinguish observed facts from inference. A pending ACP permission request is a confirmed wait; a lack of updates is only suspected inactivity. Do not automatically label a quiet worker as failed or stuck.

The UI can receive all recorded events while the supervisor receives only selected notices. Any detail returned by a tool or CLI command does enter the supervisor's context; enforce pagination, filtering, and output limits.

## 8. Permissions and interactive questions

Keep a pending request open until it is answered or invalidated by the runtime. Store its worker identity, request identity, available choices, relevant action details, and lifecycle state.

Define a configurable decision policy:

- Requests that require human input appear in the worker UI.
- Requests within explicitly delegated authority may be routed to the supervisor.
- Existing Antigravity permission rules remain in force.
- Expired, cancelled, or already answered requests cannot be answered again.

A permission notification must travel directly through the local event path. Do not wait for a Langfuse export or query to make it visible.

## 9. Pi interface

Use `tintinweb/pi-subagents` as a reference for the roster, activity widget, conversation viewer, and steering composer. Its MIT license permits adaptation subject to the license terms. Inspect dependencies before reusing components; its runtime and transcript assumptions may be specific to Pi workers.

Build the initial UI in this order:

1. Compact worker roster with label, state, latest activity, and elapsed time.
2. Read-only activity viewer that updates while the worker runs.
3. Permission and question detail view.
4. Steering composer and tested lifecycle controls.
5. Links or IDs for opening historical Langfuse traces.

Preserve scroll position when the user reads older activity. Limit redraw frequency during rapid streaming. Bound in-memory transcript size and load older entries from the journal.

Display unavailable fields as unavailable. Do not invent token counts, costs, hidden reasoning, or internal subagent relationships that ACP does not expose.

Treat each top-level ACP session as the controllable worker in the MVP. Visibility into subagents created internally by Antigravity requires separate validation; do not assume each is independently addressable from Pi.

## 10. Langfuse integration

Instrument worker activity at the ACP boundary, independently of the official Pi supervisor plugin.

Suggested observation structure:

- A task or delegation root.
- A worker observation linked to that task.
- Child observations for exposed tool calls, including input, output, status, and duration where available.
- Events or observations for steering, questions, permission waits, errors, and outcomes.

Carry stable task and worker identifiers in metadata. Preserve parent relationships where the installed SDKs and plugins support them; otherwise retain explicit correlation metadata and links.

Export short completed operations incrementally. Do not rely on a single long-running span to provide live activity. Langfuse is an asynchronous historical store, so the local registry and journal remain necessary for immediate state and recent details.

Use a bounded export queue with retry and backoff. Track export lag and failures separately. A Langfuse outage must not stop workers, hide permissions, or block steering. Preserve events locally for later export and make replay idempotent.

Avoid double-counting activity: the supervisor's delegation tool call and the worker's internal tool calls are distinct observations. Check how the official plugin and custom exporter represent them.

Use the official npm CLI package `@langfuse/cli` for historical queries. Filter by task, worker, trace, session, time range, and tool type as appropriate to the deployed API. Verify exact command flags against the installed CLI version. MCP or direct API queries are optional alternatives, not additional required services.

## 11. Workspaces and configuration

Pass the intended working directory explicitly when creating a worker. For concurrent workers modifying the same repository, choose either separate Git worktrees or a scheduling policy that prevents overlapping edits. Record the chosen workspace with each task.

Keep configuration limited to the first release's needs:

- Antigravity executable, supported arguments, authentication setup, model, and session options.
- Maximum worker concurrency and inactivity thresholds.
- Workspace allocation and cleanup policy.
- Permission routing policy.
- Local journal location and retention.
- Langfuse endpoint, project credentials, export settings, and payload filtering.
- UI preferences and notification verbosity.

Keep credentials out of journals and traces. Decide explicitly which tool payloads and file contents to retain. Use the official Antigravity harness and supported authentication flow rather than extracting subscription credentials or replacing it with a raw inference relay.

## 12. Implementation phases

| Phase | Work | Acceptance criterion |
| --- | --- | --- |
| 0. Capability spike | Pin versions; inspect candidate Pi ACP plugins; exercise one and then two real worker sessions. | Required models and operations are verified; unsupported requirements are documented. |
| 1. Delegation core | Implement ACP ownership, worker manager, state journal, and basic supervisor tools. | Pi starts independent workers and retrieves their outcomes with correct identity. |
| 2. Operational control | Implement request routing, notifications, steering, cancellation, and reconnection handling. | A pending request is visible and actionable without consulting Langfuse; each command reaches the correct session. |
| 3. Live Pi viewer | Add roster, transcript viewer, request UI, and controls. | The user can inspect two active workers without injecting their transcripts into the supervisor context. |
| 4. Historical tracing | Export worker observations; optionally enable the official Pi plugin; configure CLI queries. | A completed task is searchable with correct tool relationships and supervisor correlation. |
| 5. Recovery and resilience | Exercise restart, runtime disconnection, export outage, cleanup, and concurrent workspace behavior. | Recorded activity survives and failures do not silently orphan tasks or resolve stale requests. |

Start with one worker and a tiny read-only task. Add concurrency after identity and request routing are correct. Add Langfuse after the local control path and live UI work reliably.

## 13. Validation scenarios

| Scenario | Expected evidence |
| --- | --- |
| Successful delegation | Correct worker ID, streamed activity, final result, and saved outcome. |
| Permission required | Confirmed waiting state, visible request, one response, and continued execution. |
| Worker asks a question | Visible question and correctly routed answer. |
| Mid-turn steering | Instruction reaches the intended worker; subsequent behavior reflects supported steering semantics. |
| Cancel and continue | Turn cancellation is distinguishable from conversation deletion; continuation is tested explicitly. |
| Two workers | Separate transcripts, controls, outcomes, and trace correlations. |
| Quiet or long-running tool | Inactivity is flagged as a suspicion without falsely declaring failure. |
| Pi restart or ACP disconnect | Journal restores; live state is reconciled or marked disconnected; stale requests cannot be answered. |
| Langfuse unavailable | Workers, UI, permissions, and control continue; export backlog is visible and recoverable. |
| Context isolation | Rendering events alone does not append them to model history; explicit queries return bounded detail. |
| Trace replay | Re-export does not duplicate logical observations. |
| Missing telemetry fields | UI and traces accurately show unavailable values. |

Use controlled ACP event fixtures for deterministic state and UI checks, plus real-harness smoke runs for protocol behavior. A simulated server can support testing, but it does not replace compatibility validation against official `agy acp`.

## 14. MVP boundaries and later extensions

The MVP includes a Pi supervisor, independently managed Antigravity worker sessions, a local journal, actionable requests, live Pi views, and searchable Langfuse traces.

Defer a custom browser dashboard, tmux control mode, a second Pi viewer, a standalone daemon, multiple harness backends, and a generalized plugin marketplace until the first workflow is validated.

A standalone manager becomes useful only if workers must survive Pi exiting. A second viewer would connect to that manager through a separate IPC/API interface rather than attaching another reader to the existing ACP stdio stream.

## 15. Completion checklist

- [ ] Required account models are available to the actual ACP client.
- [ ] Workers execute in the official Antigravity harness.
- [ ] Each worker maps to an identifiable, independently controllable session.
- [ ] Permissions and questions are actionable while work is running.
- [ ] Steering and cancellation semantics are verified and labeled accurately.
- [ ] The supervisor receives important asynchronous events without transcript flooding.
- [ ] The user can inspect live worker activity inside Pi.
- [ ] Recent activity remains queryable locally before trace ingestion completes.
- [ ] Journals and task outcomes survive restart.
- [ ] Langfuse contains correlated worker and tool observations.
- [ ] Historical detail can be queried with bounded output.
- [ ] Telemetry failures do not interrupt the control path.
- [ ] Concurrent repository edits follow a defined workspace policy.
- [ ] Ephemeral worker cleanup preserves outcomes and session references.

## 16. References

These sources informed the design. Recheck their behavior against the versions selected during Phase 0.

- [Antigravity ACP: clients, streamed activity, permissions, sessions, steering, and model availability](https://antigravity.google/docs/ide/extensions/acp)
- [Pi extension API](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md)
- [tintinweb/pi-subagents: UI and orchestration reference](https://github.com/tintinweb/pi-subagents)
- [Official Pi observability integration for Langfuse](https://langfuse.com/integrations/developer-tools/pi-agent)
- [Langfuse OpenTelemetry integration](https://langfuse.com/integrations/native/opentelemetry)
- [Langfuse public API](https://langfuse.com/docs/api-and-data-platform/features/public-api)
- [Official Langfuse CLI](https://langfuse.com/docs/api-and-data-platform/features/cli)
- [Langfuse SDK reference, including asynchronous ingestion behavior](https://python.reference.langfuse.com/langfuse)
- [OpenTelemetry trace data model](https://opentelemetry.io/docs/specs/otel/trace/data-model/)
