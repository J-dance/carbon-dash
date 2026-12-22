import { and, eq, inArray } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, beforeEach, describe, expect, test } from 'vitest'
import { nationalIntensity, readings } from '../db/schema'
import { pruneOldData } from './retention'

// Requires Docker
// ===============
// Like `refreshClaim.test.ts`, this file runs against the real local Postgres, so Docker Desktop
// must be open and the database started and migrated (`pnpm db:up`, `pnpm db:migrate`).
//
// How these tests work
// ====================
// The cutoff is worked out by Postgres (`now()` minus 90 days), so a fake database would test
// nothing. Each test stores one row just older than the cutoff and one just newer, in both
// tables, runs `pruneOldData`, and checks which rows are left.
//
// The local database also holds the app's real data, so two things keep the tests apart from it:
//   - The test rows are timed a few seconds past the hour. Real periods start on the hour or
//     half hour, so a test row can never overwrite a real one.
//   - Only the test rows are cleaned up. But `pruneOldData` deletes every row older than 90 days,
//     so running these tests also removes any real dev data that old, as the app itself would.
// No other test file stores rows older than 90 days, so running in parallel with them is safe.

// Vitest does not load `.env` by itself. `process.loadEnvFile` is Node's own loader.
if (!process.env.DATABASE_URL) process.loadEnvFile('.env')
const client = postgres(process.env.DATABASE_URL!)
const db = drizzle(client)

// ---------------------------------------------------------------------------------------------
// Test data
// ---------------------------------------------------------------------------------------------

const MS_PER_DAY = 24 * 60 * 60 * 1000
const REGION_ID = 1 // any real region; migration 0001 adds all 18

/** An instant the given number of days ago, 7 seconds past the hour so it is never a real period. */
function daysAgo(days: number): Date {
	const date = new Date(Date.now() - days * MS_PER_DAY)
	date.setUTCMinutes(0, 7, 0)
	return date
}

// A day either side of the 90-day cutoff, so the gap between the test's clock and the
// database's clock cannot matter.
const OLD_PERIOD = daysAgo(91)
const RECENT_PERIOD = daysAgo(89)
const TEST_PERIODS = [OLD_PERIOD, RECENT_PERIOD]

/** One regional reading. Pruning only looks at the period, so the values are arbitrary. */
function reading(periodFrom: Date) {
	return {
		regionId: REGION_ID,
		periodFrom,
		forecast: 100,
		index: 'moderate' as const,
		biomass: 0,
		coal: 0,
		imports: 0,
		gas: 0,
		nuclear: 0,
		hydro: 0,
		solar: 0,
		wind: 0,
		other: 0
	}
}

/** One national period. As above, only the period matters. */
function nationalPeriod(periodFrom: Date) {
	return { periodFrom, forecast: 100, actual: 100, index: 'moderate' as const }
}

/** Store a reading and a national period at each of the given times. */
async function storeBothTablesAt(periods: Date[]) {
	await db.insert(readings).values(periods.map(reading))
	await db.insert(nationalIntensity).values(periods.map(nationalPeriod))
}

/** Which of the test periods are still in `readings`. */
async function readingsLeft(): Promise<Date[]> {
	const rows = await db
		.select({ periodFrom: readings.periodFrom })
		.from(readings)
		.where(and(eq(readings.regionId, REGION_ID), inArray(readings.periodFrom, TEST_PERIODS)))
	return rows.map((row) => row.periodFrom)
}

/** Which of the test periods are still in `national_intensity`. */
async function nationalPeriodsLeft(): Promise<Date[]> {
	const rows = await db
		.select({ periodFrom: nationalIntensity.periodFrom })
		.from(nationalIntensity)
		.where(inArray(nationalIntensity.periodFrom, TEST_PERIODS))
	return rows.map((row) => row.periodFrom)
}

async function deleteTestData() {
	await db
		.delete(readings)
		.where(and(eq(readings.regionId, REGION_ID), inArray(readings.periodFrom, TEST_PERIODS)))
	await db.delete(nationalIntensity).where(inArray(nationalIntensity.periodFrom, TEST_PERIODS))
}

beforeEach(deleteTestData)
afterAll(async () => {
	await deleteTestData()
	await client.end()
})

// ---------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------

describe('pruneOldData', () => {
	test('deletes readings older than 90 days and keeps newer ones', async () => {
		await storeBothTablesAt(TEST_PERIODS)

		await pruneOldData(db)

		expect(await readingsLeft()).toStrictEqual([RECENT_PERIOD])
	})

	test('deletes national periods older than 90 days and keeps newer ones', async () => {
		await storeBothTablesAt(TEST_PERIODS)

		await pruneOldData(db)

		expect(await nationalPeriodsLeft()).toStrictEqual([RECENT_PERIOD])
	})

	test('does nothing when there is nothing old to delete', async () => {
		await storeBothTablesAt([RECENT_PERIOD])

		await pruneOldData(db)

		expect(await readingsLeft()).toStrictEqual([RECENT_PERIOD])
		expect(await nationalPeriodsLeft()).toStrictEqual([RECENT_PERIOD])
	})
})
