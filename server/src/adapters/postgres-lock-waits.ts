import type { SearchSql } from "./postgres-search-database";
import { sqlStateOf } from "./postgres-text";

/** PostgreSQL 18 Appendix A: a lock not had within `lock_timeout`. */
export const LOCK_NOT_AVAILABLE = "55P03";

/** Shorter than the default `deadlock_timeout`, so this server gives way before Postgres picks a writer to cancel. */
const LOCK_WAIT = "200ms";
const PAUSE_MS = 300;

/** Everyone who comes after a waiting lock waits behind it, so this transaction waits only briefly for each. */
export async function limitLockWaits(sql: SearchSql): Promise<void> {
  await sql.query("select pg_catalog.set_config('lock_timeout', $1, true)", [
    LOCK_WAIT,
  ]);
}

/** Runs `attempt`, a transaction under `limitLockWaits`, again until it had its locks or `waitMs` passed. */
export async function untilLocked<T>(
  waitMs: number,
  attempt: () => Promise<T>,
): Promise<T> {
  const giveUpAt = performance.now() + waitMs;
  for (;;) {
    try {
      return await attempt();
    } catch (error) {
      const isLocked = sqlStateOf(error) === LOCK_NOT_AVAILABLE;
      if (!isLocked || performance.now() > giveUpAt) throw error;
      await Bun.sleep(PAUSE_MS);
    }
  }
}
