import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, beforeEach, describe, expect, test } from 'vitest'
import { refreshState } from '../db/schema'
import { claimRefresh, restartCooldown } from './refreshClaim'

// Requires Docker
// ===============
// Like `tiers.test.ts`, this file runs against the real local Postgres, so Docker Desktop must
// be open and the database started and migrated (`pnpm db:up`, `pnpm db:migrate`).
//
// How these tests work
// ====================
// The claim is one SQL statement, and what matters is how Postgres runs it: the conflict, the
// condition on the last claim, and the row lock when several visitors arrive at once. A fake
// database would test none of that. The minute is measured with the database's clock, so the
// tests move the last claim back in time instead of waiting. No other test file uses
// refresh_state, and its one row is deleted before each test and after the last one.

// Vitest does not load `.env` by itself. `process.loadEnvFile` is Node's own loader.
if (!process.env.DATABASE_URL) process.loadEnvFile('.env')
const client = postgres(process.env.DATABASE_URL!)
const db = drizzle(client)

/** Pretend the last claim was made this many seconds ago. */
async function lastClaimedSecondsAgo(seconds: number): Promise<void> {
	await db
		.update(refreshState)
		.set({ claimedAt: sql`now() - make_interval(secs => ${seconds})` })
		.where(eq(refreshState.id, 1))
}

/** How many of these claims, all started at the same moment, won. */
async function winnersAmong(visitors: number): Promise<number> {
	const results = await Promise.all(Array.from({ length: visitors }, () => claimRefresh(db)))
	return results.filter((won) => won).length
}

beforeEach(async () => {
	await db.delete(refreshState)
})

afterAll(async () => {
	await db.delete(refreshState)
	await client.end()
})

describe('claimRefresh', () => {
	test('wins when no refresh has been claimed yet', async () => {
		expect(await claimRefresh(db)).toBe(true)
	})

	test('loses when the last claim is under a minute old', async () => {
		await claimRefresh(db)
		await lastClaimedSecondsAgo(59)

		expect(await claimRefresh(db)).toBe(false)
	})

	test('wins once the last claim is over a minute old', async () => {
		await claimRefresh(db)
		await lastClaimedSecondsAgo(61)

		expect(await claimRefresh(db)).toBe(true)
	})

	test('only one of several visitors arriving at once wins', async () => {
		// Each claim runs on its own connection, so they really do reach Postgres together.
		await claimRefresh(db)
		await lastClaimedSecondsAgo(61)

		expect(await winnersAmong(5)).toBe(1)
	})

	test('only one wins even when the row does not exist yet', async () => {
		// The first INSERT creates the row. The others conflict with it, wait for it, then find
		// a claim that is seconds old.
		expect(await winnersAmong(5)).toBe(1)
	})
})

describe('restartCooldown', () => {
	test('starts the minute again from now', async () => {
		// A claim made over a minute ago, by a refresh that has only just finished.
		await claimRefresh(db)
		await lastClaimedSecondsAgo(61)

		await restartCooldown(db)

		expect(await claimRefresh(db)).toBe(false)
	})
})
