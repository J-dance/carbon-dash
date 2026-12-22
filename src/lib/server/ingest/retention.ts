import { lt, sql } from 'drizzle-orm'
import { nationalIntensity, readings } from '../db/schema'
import type { Database } from './ingest'

/**
 * How many days of data the app keeps. One number for three jobs, so they always agree: the
 * backfill loads this many days, lazy refresh never reaches back further than this to fill a
 * gap, and `pruneOldData` deletes anything older. If they differed, data could be fetched only
 * to be deleted at the next refresh.
 */
export const RETENTION_DAYS = 90

/**
 * Delete readings and national periods older than RETENTION_DAYS, so the database stays the
 * same size instead of growing for as long as the app runs. `regions` and `refresh_state` are
 * left alone.
 *
 * The cutoff uses the database's clock (`now()`), like the refresh claim, so every Worker
 * instance agrees on it. Both tables have an index that starts with `period_from`, so Postgres
 * finds the old rows without reading the whole table. The two deletes do not need a
 * transaction: each stands on its own, and running either again is harmless.
 */
export async function pruneOldData(db: Database): Promise<void> {
	const cutoff = sql`now() - make_interval(days => ${RETENTION_DAYS})`
	await db.delete(readings).where(lt(readings.periodFrom, cutoff))
	await db.delete(nationalIntensity).where(lt(nationalIntensity.periodFrom, cutoff))
}
