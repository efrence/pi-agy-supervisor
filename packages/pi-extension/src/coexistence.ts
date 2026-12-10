/**
 * Coexistence with other Pi supervisors.
 *
 * Several supervisor plugins may run inside the same Pi session. They stay
 * independent (each keeps its own state directory and worker manager) and
 * cooperate only through two generic, harness-agnostic contracts:
 *
 *  - Tool names: when another supervisor is present, this extension prefixes
 *    its tools with `agy_` (`agy_worker_spawn`, `agy_langfuse_export_status`,
 *    ...) so plugin load order can never cause a name collision. Alone, the
 *    names stay unprefixed (`worker_spawn`, `langfuse_export_status`).
 *  - Roster contract: `/workers` emits `pi:worker-roster:collect:v1` and peers
 *    answer synchronously with `{ list, subscribe, open }`.
 *
 * Presence detection deliberately looks only at *declarations*, never at
 * foreign harness or vendor names: any other `<something>-workers` command
 * means a peer supervisor is loaded. This is robust to load order because
 * every supervisor declares its own `*-workers` command statically at load,
 * before any `session_start` handler runs.
 */

export const COLLECT_CHANNEL = "pi:worker-roster:collect:v1";

/** This extension's permanent, backend-specific commands. */
export const AGY_WORKERS_COMMAND = "agy-workers";
export const AGY_WORKER_COMMAND = "agy-worker";

/** Generic aliases claimed only when no plugin already provides them. */
export const GENERIC_WORKERS_COMMAND = "workers";
export const GENERIC_WORKER_COMMAND = "worker";

/** Tool-name prefix applied when another supervisor is present. */
export type ToolPrefix = "" | "agy_";

export interface CommandLike {
  name: string;
}

export interface ToolLike {
  name: string;
}

/** Pi suffixes duplicate command names with `:N`; compare the declared base. */
export function baseCommandName(name: string): string {
  const index = name.indexOf(":");
  return index === -1 ? name : name.slice(0, index);
}

export function declaredCommandBaseNames(commands: readonly CommandLike[]): Set<string> {
  return new Set(commands.map((command) => baseCommandName(command.name)));
}

/**
 * A peer supervisor is present when a `*-workers` command other than our own
 * permanent `agy-workers` is declared. This covers every supervisor that
 * follows the one-command-per-backend convention without naming any harness.
 *
 * The tool fallback catches a peer that registers tools statically at load
 * (before this extension's `session_start`), where the command signal alone
 * would already suffice in practice.
 */
export function detectPeerSupervisor(
  commands: readonly CommandLike[],
  tools: readonly ToolLike[] = [],
): boolean {
  for (const command of commands) {
    const base = baseCommandName(command.name);
    if (base !== AGY_WORKERS_COMMAND && base.endsWith("-workers")) return true;
  }
  return tools.some((tool) => tool.name === "worker_spawn");
}

/** Unprefixed alone; `agy_`-prefixed in coinstallation so no name can collide. */
export function resolveToolPrefix(peerPresent: boolean): ToolPrefix {
  return peerPresent ? "agy_" : "";
}

/** Map an unprefixed tool name to the name registered for this session. */
export function registeredToolName(prefix: ToolPrefix, base: string): string {
  return `${prefix}${base}`;
}

/**
 * Standalone aliases are claimed only when no plugin already declares them,
 * even as a suffixed `workers:N` variant.
 */
export function shouldClaimAlias(commandBaseNames: ReadonlySet<string>, alias: string): boolean {
  return !commandBaseNames.has(alias);
}
