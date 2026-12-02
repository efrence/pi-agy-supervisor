# Configuration

## Separate layers

### 1. Pi supervisor

Pi uses its own provider and model configuration. Setting that up is a requirement separate from the workers.

### 2. Antigravity runtime

`agy acp` uses Antigravity's official auth and settings system. The supervisor neither implements nor replaces that authentication.

### 3. Optional upstream metadata

`upstreamProvider` and `upstreamModel` record which backend may sit behind the endpoint. They do not change execution.

## `WorkerManager` configuration

Current defaults:

```json
{
  "command": "agy",
  "model": null,
  "maxConcurrentWorkers": 4,
  "workspacePolicy": "git-worktree"
}
```

`model: null` means no selector is forced: `agy` uses its own default and configuration. If you pass `model`, it must match a value advertised by `session/new`.

The extension allows per-worker overrides for `command`, `model`, `geminiDir`, `geminiBaseUrl`, `settings`, and workspace. Extension concurrency is set before Pi starts:

```bash
PI_AGY_MAX_CONCURRENT_WORKERS=2 pi -e ./packages/pi-extension/src/index.ts
```

If the variable is missing or is not a positive integer, the `WorkerManager` default (4) is used.

## Gemini-compatible endpoint

Relevant variables:

```bash
GEMINI_API_KEY=<key>
GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:8317
```

Verified rules:

- do not append `/v1beta`;
- the local key may be a CLIProxy access key;
- `GEMINI_API_KEY` also requires `modelProvider: "gemini"` in settings;
- do not write the key into `settings`, the journal, prompts, or the repo.

## Per-worker settings

Example:

```json
{
  "settings": {
    "modelProvider": "gemini"
  }
}
```

The manager writes them to:

```text
.pi-agy-fusion/gemini/<workerId>/antigravity-cli/settings.json
```

and runs:

```text
agy acp --gemini-dir .pi-agy-fusion/gemini/<workerId>
```

The file is created with mode `0600`. The manager rejects keys that look like secrets at any level of the object (`apiKey`, `token`, `password`, `credential`, and so on).

If you already have a validated directory:

```json
{
  "geminiDir": "/absolute/path/to/gemini-dir"
}
```

## Recommended CLIProxy/OpenRouter setup

CLIProxy must expose upstream models on its Gemini-compatible surface. When you need to pin the exact upstream, create aliases from names Antigravity actually selects to the upstream model.

Conceptual example, redacted:

```yaml
openai-compatibility:
  - name: openrouter
    base-url: https://openrouter.ai/api/v1
    keys:
      - api-key: <openrouter-key>
    models:
      - name: x-ai/grok-4.7
        alias: gemini-3.1-pro
```

Adjust the visible names to the exact values your version of `agy acp` advertises.

Then:

```bash
export GEMINI_API_KEY=<cliproxy-access-key>
export GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:8317
```

You can also pass `geminiBaseUrl` per worker if you do not want to rely on the inherited environment. In `worker_spawn`:

```json
{
  "settings": {
    "modelProvider": "gemini"
  },
  "model": "gemini-3.1-pro",
  "geminiBaseUrl": "http://127.0.0.1:8317",
  "upstreamProvider": "openrouter",
  "upstreamModel": "x-ai/grok-4.7"
}
```

## Variables forwarded to the process

The process inherits Pi's environment, but launch metadata records only non-secret names and facts. It does not serialize values.

Relevant:

- `GEMINI_API_KEY`;
- `GOOGLE_GEMINI_BASE_URL`;
- `PI_AGY_MAX_CONCURRENT_WORKERS` (read by the Pi extension, not by `agy`);
- standard system and proxy variables;
- ADC credentials if the environment exposes them.

## Concurrency

`maxConcurrentWorkers` limits started runtimes. In Pi it is set with `PI_AGY_MAX_CONCURRENT_WORKERS`; programmatically it is a `WorkerManager` constructor option. Tune it against:

- upstream limits;
- CPU and memory;
- large repos;
- cancellation and steering reliability;
- how many permission prompts still need a human.

A high value can degrade human supervision even when the workers technically start.

## Dynamic config options

We do not keep a hardcoded list as the source of truth. The harness advertises config options in `session/new`; the manager uses that response. This avoids drift when `agy` changes.

### Verified caveat: `alias` replaces, it does not add

In CLIProxyAPI, an entry with `alias` stops responding under its real `name`: the alias **replaces** the public name in both the catalog and routing. If the same upstream is used by agy workers (via the alias) and by pi or other clients (via the real name), **duplicate the entry**:

```yaml
- name: "particle-ai/particle-1"
  alias: "gemini-4-neon" # seen by agy workers
- name: "particle-ai/particle-1" # seen by pi and other clients
```

Also: hot-reload does not fire if you edit the real file when the process was started from the Homebrew symlink (`/opt/homebrew/etc/cliproxyapi.conf`); applying changes may require `brew services restart cliproxyapi` (verified 2026-12-02).
