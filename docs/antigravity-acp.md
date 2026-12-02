# Antigravity and ACP

## Integration principle

Workers run on the official Antigravity harness:

```text
agy acp
```

We do not reimplement:

- the agent loop;
- filesystem, shell, or edit tools;
- the permission engine;
- authentication;
- session persistence;
- model invocation;
- the internal streaming and tool-call protocol.

This project is a stable ACP v1 client, built on `@agentclientprotocol/sdk`.

## Verified versions

| Component                  | Version                         |
| -------------------------- | ------------------------------- |
| `agy`                      | 1.5.22                          |
| ACP protocol               | stable v1 (`protocolVersion=1`) |
| `@agentclientprotocol/sdk` | 2.12.0                          |
| `pi`                       | 1.7.0                           |

The capabilities actually observed are documented in [`capability-matrix.md`](capability-matrix.md).

## Protocol cycle in use

1. spawn `agy acp` with stdio pipes;
2. NDJSON stream from the SDK;
3. `initialize` with client identity and capabilities;
4. `session/new` with an absolute `cwd`;
5. optionally `session/set_config_option` for the model;
6. `session/prompt`;
7. receive `session/update`;
8. respond to client-initiated permission and elicitation requests;
9. `session/cancel` when requested;
10. shut down the client process when the turn ends.

## Advertised client capabilities

The client currently advertises:

- elicitation form support;
- session notices;
- plan support;
- no server-side fs;
- no server-side terminal;
- no terminal auth.

Antigravity therefore keeps tool execution. The client only receives updates and issues protocol control requests.

## Session config options

A live probe observed three config options:

| id              | category      | examples                                                                                             |
| --------------- | ------------- | ---------------------------------------------------------------------------------------------------- |
| `model`         | model         | `gemini-3.1-pro`, `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-4-argon`, flashes |
| `thought_level` | thought_level | `low`, `high`                                                                                        |
| `mode`          | mode          | `default`, `accept-edits`, `plan`                                                                    |

When the caller requests a model, `WorkerManager`:

1. looks up the option with `category=model` or `id=model`;
2. checks that the value is among the advertised values;
3. calls `session/set_config_option`;
4. fails the worker if the requested value cannot be applied.

It does not try to force custom values the harness does not advertise.

## Authentication

`agy acp` requires a supported auth mode before `session/new`. Methods advertised by the real server include:

- `oauth-personal`;
- `oauth-business`;
- `gemini-api-key`;
- `agent-platform`.

The manager neither selects nor persists credentials. It uses the environment and settings you provide.

### Gemini API key / compatible endpoint

For direct Gemini API mode:

```bash
GEMINI_API_KEY=<key>
GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:8317
```

and settings:

```json
{
  "modelProvider": "gemini"
}
```

Verified observations:

- `GOOGLE_GEMINI_BASE_URL` must be the root, without `/v1beta`;
- `GEMINI_API_KEY` alone is not enough;
- `agy acp` does not accept a root `--settings` flag;
- `agy acp --gemini-dir <dir>` does allow isolated settings.

## Isolated settings per worker

`worker_spawn` accepts:

```json
{
  "settings": {
    "modelProvider": "gemini"
  }
}
```

The manager creates:

```text
.pi-agy-fusion/gemini/<workerId>/antigravity-cli/settings.json
```

with mode `0600` and runs:

```text
agy acp --gemini-dir .pi-agy-fusion/gemini/<workerId>
```

This avoids mutating:

```text
~/.gemini/antigravity-cli/settings.json
```

If you already have a correctly configured directory, pass `geminiDir` instead of `settings`.

## CLIProxy/OpenRouter

CLIProxyAPI can expose a Gemini-compatible surface. On the machine used for validation:

```text
http://127.0.0.1:8317
```

served Gemini routes, and a simple ACP prompt completed successfully using the local access key as `GEMINI_API_KEY`.

Important nuance:

- this uses a documented `agy` feature — a Gemini-compatible endpoint;
- Gemini→OpenAI/OpenRouter translation depends on CLIProxy;
- it is not an official Google guarantee;
- tool-calling behavior varies by upstream model;
- `customModelsConfig` is not correctly exposed in ACP as an operational selector in the version that was probed;
- CLIProxy aliases are the practical workaround when you need to force an exact upstream.

`upstreamProvider` and `upstreamModel` on `worker_spawn` are non-secret metadata. They do not change routing or auth.

## Steering

ACP allows an additional `session/prompt` on the same session. The manager implements that as steering.

We do not claim that it is:

- a pause;
- an immediate tool interrupt;
- a rewind;
- an edit of the original prompt;
- a guarantee that the model will comply before the turn ends.

Actual semantics depend on the harness and model, and still need validation on a long turn.

## Cancellation

`session/cancel` cancels the current turn. In the live probe it ended with:

```text
stopReason=cancelled
```

Cancellation does not imply:

- deleting the workspace;
- deleting the journal;
- destroying the conversation;
- closing a persistent session;
- reverting changes tools have already made.

## Resume/load/list/close

`session/list` is supported in the live probe within the same process.

`session/resume`, `session/load`, and `session/close` are not yet exposed as a reliable flow, because these points are still unvalidated:

- whether they persist after the process exits;
- whether they require the same server process;
- what history they return;
- what happens to pending requests and tools;
- how they correlate with the local journal.

## Protocol errors

The client applies cooperative timeouts using ACP cancellation signals. A timeout must not be read automatically as a permanently failed worker; it is mapped by case:

- initialize or session new: normally worker failed;
- prompt ended with an exception: worker failed, unless cancellation was explicit;
- connection closed unexpectedly: disconnected.

## What must not be assumed

- that every model visible in Antigravity Desktop is available to every ACP client;
- that an exposed model selector is the real upstream;
- that silence means failure;
- that a session can be resumed after a restart without validation;
- that tool updates contain tokens, costs, or hidden reasoning.
