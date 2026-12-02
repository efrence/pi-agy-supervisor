# Security

## Risk surface

An Antigravity worker can run tools inside its workspace. Treat the system as semi-autonomous execution of code and instructions, not as plain text generation.

Primary risks:

- files changed outside the workspace when the cwd or permissions are wrong;
- dangerous commands run through shell tools;
- malicious prompts or poisoned repositories;
- secrets copied into prompts, tool outputs, or the journal;
- automatic replies to permission requests without review;
- confusion between the Pi supervisor and the Antigravity worker.

## Secrets

### Do not persist secrets

Do not write values of these types into prompts, settings, the journal, tests, fixtures, or docs:

- a real `GEMINI_API_KEY` or CLIProxy access key;
- OpenRouter API keys;
- OAuth tokens;
- Application Default Credentials;
- cookies or session tokens.

The code records only non-secret metadata such as `hasGeminiApiKey` and `envKeys`.

### Rotation

If a key appears in a transcript, a shared terminal, an issue, or a commit, rotate it. Later redaction does not remove copies that have already been distributed.

## Isolated settings

The per-worker settings file uses mode `0600`. Even so, it should not contain secrets if that can be avoided. Credentials should live in the environment or in the official auth system.

## Workspace isolation

Use `git-worktree` by default. It is not a strong security sandbox, but it reduces collisions and accidental changes to your main checkout.

Limitations:

- shell tools can leave the cwd if the command does so;
- a git worktree shares the repo’s object database;
- it is not a container, chroot, or seccomp;
- harness permissions are part of the control, not an absolute barrier.

## Permission requests

`worker_respond` is a high-impact action. Before you approve:

1. read `worker_status` to see the summary and options;
2. use `worker_activity` with a small limit if you need context;
3. approve the least-privileged option available;
4. avoid `always` unless trust is explicit.

Do not implement global auto-approval until an audited policy engine exists.

## Prompt injection

Workers can read repository files that contain malicious instructions. The supervisor should:

- frame tasks with concrete objectives;
- constrain expected paths and operations;
- review diffs before merge;
- not copy secrets into prompts;
- not assume worker output is factual or safe.

## Journal

`events.jsonl` is local and is not committed, but it can contain:

- prompts;
- paths;
- tool summaries;
- partial outputs;
- sensitive data introduced by users or the repo.

Do not share the raw journal without review and redaction.

## Redaction in probes

Probes are designed to redact sensitive values. Even so, do not send the full output of probes or tests to external services without reviewing it.

## Processes

Each worker starts a separate `agy acp` process. Supervisor death invalidates requests and marks workers disconnected, but it does not promise to kill processes that have already escaped client ownership.

Shutdown calls `close()` on known clients. Do not assume this is resource enforcement or a kill of external forks.

## Future Langfuse integration

When export is added:

- never send secrets;
- redact prompts and tool outputs according to policy;
- sample and truncate payloads;
- send asynchronously;
- telemetry failure must not affect workers;
- document data retention and residency.

## Practical recommendations

- Run Pi from the correct repo, not from `$HOME`.
- Use worktrees for any worker that modifies code.
- Do not set `/` or `$HOME` as a worker’s `cwd`.
- Review permissions before approving.
- Rotate exposed keys.
- Keep `.pi-agy-fusion/` out of git.
