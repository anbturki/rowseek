import type { SearchSettingsDocument } from "../constants";

/** How far one sync call may go: its batches, its time, the halvings it may make to find a row that fails alone, and whether a read its time limit stopped may be halved too (each half costs up to one `statementTimeoutMs`). */
export interface SyncPlan {
  readonly maxBatches: number;
  readonly deadlineMs: number;
  readonly splitSteps: number;
  readonly narrowsStatementLimits: boolean;
}

const MS_PER_SECOND = 1_000;
/** A call ends within half its lease, so no other call takes its rows while it still works on them. */
const LEASE_SHARE = 2;

function withinLease(settings: SearchSettingsDocument, ms: number): number {
  const half = (settings.syncLeaseSeconds * MS_PER_SECOND) / LEASE_SHARE;
  return Math.min(ms, half);
}

/** A background sync call: `syncBatchesPerCall` batches, `syncCallDeadlineMs`, `syncSplitStepsPerCall` halvings. */
export function backgroundSyncPlanOf(
  settings: SearchSettingsDocument,
): SyncPlan {
  return {
    maxBatches: settings.syncBatchesPerCall,
    deadlineMs: withinLease(settings, settings.syncCallDeadlineMs),
    splitSteps: settings.syncSplitStepsPerCall,
    narrowsStatementLimits: true,
  };
}

/** A query's catch-up: `queryCatchUpBatches` batches within `queryCatchUpDeadlineMs` and up to `queryCatchUpSplitSteps` halvings, never of a read its time limit stopped, so a failing batch holds a query up by its deadline at most. */
export function catchUpSyncPlanOf(settings: SearchSettingsDocument): SyncPlan {
  return {
    maxBatches: settings.queryCatchUpBatches,
    deadlineMs: withinLease(settings, settings.queryCatchUpDeadlineMs),
    splitSteps: settings.queryCatchUpSplitSteps,
    narrowsStatementLimits: false,
  };
}
