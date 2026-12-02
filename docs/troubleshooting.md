# Troubleshooting

## `Authentication required` on `session/new`

Symptom:

```text
ACP error -32000: Authentication required
```

Common causes:

1. no valid OAuth login;
2. `GEMINI_API_KEY` is missing or not visible to the process;
3. `modelProvider: "gemini"` is missing from settings.

Actions:

- confirm the variable exists in the shell that starts Pi;
- pass `settings: { "modelProvider": "gemini" }` to `worker_spawn`;
- do not assume an OpenRouter key is a Gemini API key; for CLIProxy it must be the proxy's local access key;
- confirm that `GOOGLE_GEMINI_BASE_URL` points to the endpoint root.

## Incorrect `/v1beta` endpoint

Incorrect:

```bash
GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:8317/v1beta
```

Correct:

```bash
GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:8317
```

`agy` appends the path segment internally.

## `agy` not found

Check:

```bash
agy --version
which agy
```

If Pi is running from a GUI/IDE environment with a different PATH, start it from the shell where `agy` is available, or pass an absolute `command` in spawn/configuration when that is exposed.

## Model rejected

If `model` fails:

- check `worker_status` or the journal for config options;
- use exactly a value advertised by `session/new`;
- do not treat `customModelsConfig` as an ACP selector;
- for CLIProxy, map the upstream alias to the visible name.

## Worker stuck in `queued`

Causes:

- `PI_AGY_MAX_CONCURRENT_WORKERS` is exhausted;
- earlier workers have not finished;
- the manager has not yet processed the queue.

Actions:

- `worker_list`;
- cancel workers you no longer need;
- look for orphaned `agy` processes;
- raise concurrency only if supervision and the upstream can support it.

## Worker stays `running` with no text

Do not mark it failed automatically. It may be running a silent tool. Use:

1. `worker_status`;
2. `worker_activity` with a small `limit`;
3. inactivity notifications;
4. local processes (`ps`) if you suspect a dead runtime.

## Request cannot be answered

Expected errors:

- already closed;
- runtime stale;
- worker disconnected;
- invalid option.

After a restart or disconnect, answering old requests is not allowed. This is deliberate: a response could apply to an unknown execution.

## Worktree collision

If spawn/start fails because the path or branch already exists:

- inspect the existing worktree;
- decide whether it belongs to another task;
- do not delete it automatically;
- create a new worker, or clean up manually only after you have confirmed it is safe.

## Corrupt journal

Symptoms: invalid lines counted on load.

Actions:

```bash
uv run python/journal_verify.py .pi-agy-fusion/events.jsonl
```

The system can skip corrupt lines, but repeated corruption points to concurrent writes, a crash during append, or a manual edit. Keep a copy before attempting a repair.

## `ENOENT`/`ENOTEMPTY` in tests

If this is intermittent during temp-dir cleanup:

- check for late writes to the journal;
- verify `shutdown()`;
- do not hide it with retries alone;
- rerun the test several times to confirm.

## Extension does not see core changes

`pi-extension` consumes `@pi-agy-fusion/core` from `dist`. After editing core:

```bash
pnpm build
```

then restart or reload Pi.

## Markdown formatting issues

`vp check` processes Markdown. If it fails:

```bash
pnpm exec vp check --fix
```

Then review the diff and confirm that only formatting changed.

## Sensitive data in the terminal or transcript

If a key appeared in output or in the conversation:

1. do not copy it again;
2. rotate the key if the transcript can leave your machine;
3. check shell history, config, and the journal;
4. update any accidental file before committing.

## When to ask for more evidence

Before changing architecture because of a failure, capture:

- the `agy` version;
- advertised auth methods;
- `session/new` config options;
- the exact ACP stop reason or error;
- the relevant journal, redacted;
- the endpoint base URL, with no secrets;
- the expected upstream metadata.
