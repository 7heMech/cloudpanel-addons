// Root's opt-in to installing urgent patch releases without an administrator
// pressing Install update. See docs/decisions/releases.md.
import { failAction } from "./action";
import { withFileLockSync } from "./file-lock";
import { addonStateDir, LOCK_DIR } from "./paths";
import { readState, writeState } from "./root-state";
import type { SavedAnswer } from "./update-check";

export const URGENT_UPDATES_FILE = `${addonStateDir("manager")}/urgent-updates.json`;
const URGENT_UPDATES_LOCK = `${LOCK_DIR}/urgent-updates.lock`;

/** The one automatic install of `version`, which is never tried again. */
export interface UrgentAttempt {
  version: string;
  from: string;
  at: string;
  jobId: string | null;
  /** Why the job could not be started; a job's own failure is in its record. */
  error: string | null;
}

export interface UrgentUpdatesState {
  enabled: boolean;
  attempt: UrgentAttempt | null;
  /** Every release an automatic install was started for, so none is tried twice. */
  tried: string[];
}

export interface UrgentUpdatesPaths {
  file?: string;
  uid?: number;
}

const STABLE_RE = /^([0-9]+)\.([0-9]+)\.([0-9]+)$/;
const str = (value: unknown) => typeof value === "string" && value ? value : null;

function paths(options: UrgentUpdatesPaths) {
  const file = options.file ?? URGENT_UPDATES_FILE;
  return { file, lockFile: file === URGENT_UPDATES_FILE ? URGENT_UPDATES_LOCK : `${file}.lock`, uid: options.uid ?? 0 };
}

export function readUrgentUpdates(options: UrgentUpdatesPaths = {}): UrgentUpdatesState {
  const { file, uid } = paths(options);
  const raw = readState<unknown>(file, uid, () => ({}));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) failAction(`state is not an object: ${file}`);
  const record = raw as Record<string, unknown>;
  const attempt = record.attempt as Record<string, unknown> | null | undefined;
  const version = str(attempt?.version);
  const tried = Array.isArray(record.tried) ? record.tried.filter((entry): entry is string => typeof entry === "string" && STABLE_RE.test(entry)) : [];
  return {
    enabled: record.enabled === true,
    tried,
    attempt: version && STABLE_RE.test(version) ? {
      version,
      from: str(attempt!.from) ?? "",
      at: str(attempt!.at) ?? "",
      jobId: str(attempt!.jobId),
      error: str(attempt!.error),
    } : null,
  };
}

function change(options: UrgentUpdatesPaths, edit: (state: UrgentUpdatesState) => UrgentUpdatesState): UrgentUpdatesState {
  const { file, lockFile, uid } = paths(options);
  return withFileLockSync(lockFile, 15, "another change to automatic urgent updates is still running", () => {
    const next = edit(readUrgentUpdates(options));
    writeState(file, next, uid);
    return next;
  });
}

export function saveUrgentUpdates(enabled: boolean, options: UrgentUpdatesPaths = {}): UrgentUpdatesState {
  return change(options, (state) => ({ ...state, enabled }));
}

export function recordUrgentAttempt(attempt: UrgentAttempt, options: UrgentUpdatesPaths = {}): UrgentUpdatesState {
  return change(options, (state) => ({ ...state, attempt, tried: [...state.tried.filter((version) => version !== attempt.version), attempt.version].slice(-50) }));
}

/**
 * The release to install by itself: only a Worker answer for the running
 * version that marks the update urgent, and only a stable patch of the running
 * stable release's line, such as 2.2.0 to 2.2.1.
 */
export function urgentTarget(saved: SavedAnswer, running: string): string | null {
  const current = STABLE_RE.exec(running.replace(/^v/, ""));
  const candidate = saved.patch ?? saved.latest;
  const latest = candidate ? STABLE_RE.exec(candidate) : null;
  if (!current || !latest || saved.source !== "worker" || !saved.update || !saved.urgent) return null;
  if (saved.version !== current[0]) return null;
  const [major, minor, patch] = [1, 2, 3].map((at) => Number(latest[at]) - Number(current[at]));
  if (major !== 0 || minor !== 0 || patch! <= 0) return null;
  return latest[0];
}
