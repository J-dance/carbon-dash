import { eq, sql } from 'drizzle-orm'
import { refreshState } from '../db/schema'
import type { Database } from './ingest'

// At most one refresh attempt a minute, across every Worker instance.
const REFRESH_COOLDOWN_SECONDS = 60
// refresh_state only ever has this one row.
const REFRESH_STATE_ID = 1

/**
 * Try to become the one visitor who refreshes. True if this caller won, false if another
 * refresh was claimed less than a minute ago.
 *
 * One statement, so no two callers can both win. The first time, the INSERT creates the row
 * and wins. After that the row exists, so ON CONFLICT turns the INSERT into an UPDATE, and the
 * update only happens if the last claim is over a minute old. When several visitors run this at
 * once, Postgres locks the row for the first one; the others wait, then re-check the condition
 * against the claim the first one just made, find it fresh, and update nothing. RETURNING gives
 * a row only to a caller whose INSERT or UPDATE happened. `now()` is the database's clock, so
 * every Worker instance measures the minute the same way.
 */
export async function claimRefresh(db: Database): Promise<boolean> {
	const claimed = await db
		.insert(refreshState)
		.values({ id: REFRESH_STATE_ID, claimedAt: sql`now()` })
		.onConflictDoUpdate({
			target: refreshState.id,
			set: { claimedAt: sql`now()` },
			setWhere: sql`${refreshState.claimedAt} < now() - make_interval(secs => ${REFRESH_COOLDOWN_SECONDS})`
		})
		.returning({ id: refreshState.id })
	return claimed.length > 0
}

/**
 * Restart the cooldown from now, when a refresh ends. Counting only from the claim would let a
 * slow attempt be claimed again the moment it fails.
 */
export async function restartCooldown(db: Database): Promise<void> {
	await db
		.update(refreshState)
		.set({ claimedAt: sql`now()` })
		.where(eq(refreshState.id, REFRESH_STATE_ID))
}
