# Workspaces

## Policies

`worker_spawn` supports two policies:

| Policy         | Use                                        |
| -------------- | ------------------------------------------ |
| `git-worktree` | default; isolate changes in a new worktree |
| `existing`     | use an existing, explicit cwd              |

## Git worktree

Each worker gets a deterministic path and branch:

```text
~/.pi-agy-fusion/worktrees/<sha256(repoRoot)[:16]>/<workerId>
pi-agy/<workerId>
```

Details:

- base ref defaults to `HEAD`;
- `git worktree add -b <branch> <path> <baseRef>`;
- the default branch prefix is `pi-agy`;
- unsafe characters in `workerId` are normalized for the path and branch;
- the root can be overridden programmatically with `GitWorktreeManager({ worktreeRoot })` in tests and integrations.

## Collisions

If the path or branch already exists, creation fails. The system does not:

- delete the worktree;
- reuse another task's workspace;
- check out on top of existing changes;
- silently rename to something ambiguous.

The operator or supervisor must resolve the collision by generating another worker.

## Existing workspace

The `existing` policy uses `cwd`; if omitted, it is Pi's cwd. It is useful when:

- the repository is not git;
- an external sandbox or control already exists;
- you want to exercise a fixture;
- the operator accepts the risk of direct modification.

The manager resolves paths to absolute form before `session/new`.

## What is never cleaned up automatically

The following are never deleted automatically:

- worktree;
- branch;
- working files;
- journal;
- isolated `geminiDir`.

This can accumulate artifacts. That is intentional: cleanup is a destructive operation and must require explicit confirmation or a separate policy.

## Relationship to the ACP cwd

The `cwd` sent to `session/new` is the worker's workspace. Antigravity tools operate from there. Practical safety therefore depends on:

- using worktrees for real repositories;
- reviewing permission requests;
- not pointing `cwd` at sensitive directories;
- not launching workers with prompts that ask them to modify anything outside the workspace.

## Isolated settings

Antigravity settings do not belong in the code workspace. They are placed under:

```text
.pi-agy-fusion/gemini/<workerId>/
```

That directory is not the worker's cwd; it is passed only as `--gemini-dir`.

## Edge cases

| Case                                    | Behavior                                    |
| --------------------------------------- | ------------------------------------------- |
| repo with no commits / invalid base ref | spawn/start fails before creating a runtime |
| path already exists                     | fails without deleting                      |
| branch already exists                   | fails without reusing                       |
| relative cwd                            | resolved to an absolute path                |
| worker cancelled before startup         | may not have created a worktree             |
| runtime disconnected                    | worktree is kept for inspection             |

## Operational recommendation

For real implementation work, use `git-worktree`. After reviewing the result, decide manually whether to:

- merge or cherry-pick;
- keep the branch;
- remove the worktree with explicit git commands.

Cleanup automation can be added later, but it must be a separate operation with retention policies and confirmation.
