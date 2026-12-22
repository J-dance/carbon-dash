import { max } from 'drizzle-orm'
import { nationalIntensity } from '../db/schema'
import type { DateRange } from './chunks'
import { ingestRange, type Database, type IngestOptions } from './ingest'
import { claimRefresh, restartCooldown } from './refreshClaim'
import { pruneOldData, RETENTION_DAYS } from './retention'

// The API only serves a period once it has ended, so the newest period it can have started
// 30 to 60 minutes ago. Anything older than 60 means a whole period is missing.
const STALE_AFTER_MS = 60 * 60 * 1000 // 60 minutes
// A normal refresh re-fetches the last 6 hours, because `actual` values arrive after a period
// ends. Kept short because Cloudflare's free plan allows 10 ms of CPU per request, and parsing
// the regional JSON is most of the work a refresh does.
const REFRESH_WINDOW_MS = 6 * 60 * 60 * 1000 // 6 hours
// The most one refresh fetches, for the same reason. A longer gap is filled one day per refresh.
const MAX_REFRESH_SPAN_MS = 24 * 60 * 60 * 1000 // 1 day
// How far back a refresh reaches to fill a gap: the same as the backfill (see retention.ts).
// Older data needs the backfill script (see docs/notes.md, Backfill).
const MAX_CATCH_UP_MS = RETENTION_DAYS * 24 * 60 * 60 * 1000
// The visitor who wins the claim waits for the whole refresh, so the API gets a short timeout
// and one attempt. A visitor arriving after the cooldown is the retry.
const REFRESH_INGEST_OPTIONS: IngestOptions = { timeoutMs: 5_000, maxAttempts: 1 }

/**
 * What the stored data looks like right now. It describes the data, not what happened to get
 * it there, so it does not say whether a refresh ran, failed or was skipped.
 */
export interface StoredState {
	/** The start of the newest stored period. Null when nothing is stored at all. */
	newestPeriod: Date | null
	/** True when the data is still old, so the page should say how old it is. */
	isStale: boolean
}

async function newestStoredPeriod(db: Database): Promise<Date | null> {
	// An aggregate always returns one row, and its value is null when the table is empty.
	const rows = await db.select({ newest: max(nationalIntensity.periodFrom) }).from(nationalIntensity)
	return rows[0].newest
}

/**
 * Whether stored data is old enough to refresh. A period only shows up in the API after it
 * has ended, so the newest one available started 30 to 60 minutes ago. A start older than 60
 * minutes means a whole period is missing. A 30-minute limit would be wrong, because it would
 * always be exceeded: even the newest available period started more than 30 minutes ago.
 * Takes `now` as a parameter, instead of reading the clock, so a test can pass fixed dates.
 */
export function isStale(newestPeriod: Date | null, now: Date): boolean {
	return newestPeriod === null || now.getTime() - newestPeriod.getTime() > STALE_AFTER_MS
}

async function readStoredState(db: Database): Promise<StoredState> {
	const newestPeriod = await newestStoredPeriod(db)
	return { newestPeriod, isStale: isStale(newestPeriod, new Date()) }
}

/**
 * The time range a refresh should fetch. Normally the last 6 hours, because `actual` values
 * arrive after a period ends. If the newest stored period is older than that (nobody visited
 * for a while), it starts there instead, so the gap is filled and not left as a hole behind
 * fresh-looking data. Never longer than one day, so a long gap is filled a day per refresh, and
 * never further back than MAX_CATCH_UP_MS.
 */
export function refreshRange(newestPeriod: Date | null, now: Date): DateRange {
	const windowStart = now.getTime() - REFRESH_WINDOW_MS
	const gapStart = newestPeriod?.getTime() ?? windowStart
	const earliest = now.getTime() - MAX_CATCH_UP_MS

	const from = Math.max(Math.min(windowStart, gapStart), earliest)
	const to = Math.min(from + MAX_REFRESH_SPAN_MS, now.getTime())
	return { from: new Date(from), to: new Date(to) }
}

/**
 * Refresh the stored data if the newest stored period is more than 60 minutes old, filling
 * any gap since the last visit a day at a time (see `refreshRange`). Only one visitor a minute
 * refreshes, whichever Worker instance they reach (see refreshClaim.ts): they wait for it, and
 * everyone else gets the stored data straight away. After a successful fetch, data older than
 * RETENTION_DAYS is deleted (see retention.ts). A failed refresh is logged and the stored data
 * is used, so this only throws if the database itself fails.
 */
export async function refreshIfStale(db: Database): Promise<StoredState> {
	const stored = await readStoredState(db)
	if (!stored.isStale) return stored
	if (!(await claimRefresh(db))) return stored

	try {
		await ingestRange(db, refreshRange(stored.newestPeriod, new Date()), REFRESH_INGEST_OPTIONS)
		// Pruning here needs no scheduled job: data only grows when someone visits, so pruning on
		// visits keeps the database at about RETENTION_DAYS. Only after a successful fetch, because
		// without new data there is nothing to balance out. A failed prune is logged below like a
		// failed fetch, and the data just fetched is still returned.
		await pruneOldData(db)
	} catch (error) {
		// The caller falls back to stored data, so log here or a broken refresh goes unnoticed.
		console.error('Lazy refresh failed', error)
	} finally {
		await restartCooldown(db)
	}

	// Read the state again either way. After a failure it is the old data, and after a success
	// it can still be old if the API has not published the newest period yet.
	return readStoredState(db)
}
