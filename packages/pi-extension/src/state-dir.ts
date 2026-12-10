import os from "node:os";
import path from "node:path";

/**
 * Standalone Agy supervisor state directory. New and independent from the
 * history at `.pi-agy-fusion/`, which may contain journals and live sessions
 * belonging to a different supervisor. This extension never reads, reconciles,
 * relabels, overwrites or controls those records.
 *
 * The legacy directory keeps one role: the opt-in `env` credential file, which
 * is configuration rather than journal state and stays where operators already
 * put it.
 */
export const STATE_DIR_NAME = ".pi-agy-supervisor";
export const LEGACY_ENV_DIR_NAME = ".pi-agy-fusion";

export const STATE_DIR_ENV = "PI_AGY_STATE_DIR";
export const LEGACY_ENV_FILE_ENV = "PI_AGY_ENV_FILE";

/** Project-local standalone state directory (journals, snapshots, exporter
 * checkpoints, per-worker Gemini dirs). */
export function resolveStateDir(cwd: string): string {
  const override = process.env[STATE_DIR_ENV];
  return path.resolve(override && override.trim() ? override : path.join(cwd, STATE_DIR_NAME));
}

/** Legacy machine-global dotenv file. Read-only configuration source. */
export function legacyEnvFile(homedir: string = os.homedir()): string {
  const override = process.env[LEGACY_ENV_FILE_ENV];
  return override && override.trim()
    ? path.resolve(override)
    : path.join(homedir, LEGACY_ENV_DIR_NAME, "env");
}
