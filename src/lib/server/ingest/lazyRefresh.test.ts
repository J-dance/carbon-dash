import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Database } from './ingest'
import { isStale, refreshIfStale, refreshRange } from './lazyRefresh'

// How these tests work
// ====================
// `refreshIfStale` decides what to do; the other modules do it. So each of those gets a
// stand-in, and these tests check the decisions:
//
//   Real thing                          Stand-in                                    Set up in
//   ----------------------------------  ------------------------------------------  -------------
//   fetching from the API (ingestRange) a fake function that counts its calls       the mocks below
//   the claim (claimRefresh,            fake functions: a test says whether this    the mocks below
//   restartCooldown)                    visitor wins the claim
//   deleting old data (pruneOldData)    a fake function that counts its calls       the mocks below
//   the database                        a tiny object that returns `stored.newest`  `beforeEach`
//   the clock                           a frozen clock                              `beforeEach`
//
// The claim and the prune themselves run in SQL, so they are tested against the real database
// in `refreshClaim.test.ts` and `retention.test.ts`.
//
// Every test then follows the same three steps: set up the pretend world, call
// `refreshIfStale`, check the result and which stand-ins were called.

// Stand-ins for the API fetch, the claim and the prune.
// `vi.fn()` makes a fake function that records its calls. `vi.mock` swaps it in for the real
// function, which `lazyRefresh.ts` imports. `vi.hoisted` only exists so the fakes are created
// early enough for `vi.mock` to use them: Vitest moves `vi.mock` above the imports, so a plain
// `const` written here would not exist yet.
const { ingestRange, claimRefresh, restartCooldown, pruneOldData } = vi.hoisted(() => ({
	ingestRange: vi.fn(),
	claimRefresh: vi.fn(),
	restartCooldown: vi.fn(),
	pruneOldData: vi.fn()
}))
// Only `ingestRange` is faked. The rest of the module (such as MAX_INGEST_RANGE_DAYS) stays real.
vi.mock('./ingest', async (importOriginal) => ({ ...(await importOriginal<object>()), ingestRange }))
vi.mock('./refreshClaim', () => ({ claimRefresh, restartCooldown }))
// Only `pruneOldData` is faked. RETENTION_DAYS stays real, because `refreshRange` uses it.
vi.mock('./retention', async (importOriginal) => ({ ...(await importOriginal<object>()), pruneOldData }))

// The pretend "now" for every test, and a way to describe a period relative to it.
const NOW = new Date('2026-01-01T12:00:00Z')

/** A period that started the given number of minutes before NOW. */
function minutesAgo(minutes: number): Date {
	return new Date(NOW.getTime() - minutes * 60 * 1000)
}

// How old a newest period must be to count as stale: over 60 minutes (see `isStale`). Used
// wherever a test needs stored data that is stale, so the tests do not repeat a bare number.
const STALE_AGE_MINUTES = 75

const HOUR = 60
const DAY = 24 * HOUR

// ---------------------------------------------------------------------------------------------
// isStale: a plain function, so it needs none of the stand-ins.
// ---------------------------------------------------------------------------------------------

describe('isStale', () => {
	test('is stale when nothing is stored yet', () => {
		expect(isStale(null, NOW)).toBe(true)
	})

	test('is fresh when the newest period started 45 minutes ago', () => {
		// The API only serves a period once it has ended, so the newest one it can have always
		// started more than 30 minutes ago. This is as fresh as the data gets, so it must not
		// count as stale.
		expect(isStale(minutesAgo(45), NOW)).toBe(false)
	})

	test('is fresh when the newest period is exactly 60 minutes old', () => {
		expect(isStale(minutesAgo(60), NOW)).toBe(false)
	})

	test('is stale when the newest period is over 60 minutes old', () => {
		expect(isStale(minutesAgo(61), NOW)).toBe(true)
	})

	test('is fresh when the newest period is in the future', () => {
		expect(isStale(minutesAgo(-30), NOW)).toBe(false)
	})
})

// ---------------------------------------------------------------------------------------------
// refreshRange: also a plain function. Minutes are used so the sample values stay readable.
// ---------------------------------------------------------------------------------------------

describe('refreshRange', () => {
	test('covers the last 6 hours when the data is recent', () => {
		expect(refreshRange(minutesAgo(STALE_AGE_MINUTES), NOW)).toStrictEqual({
			from: minutesAgo(6 * HOUR),
			to: NOW
		})
	})

	test('covers the last 6 hours when nothing is stored (the first backfill is manual)', () => {
		expect(refreshRange(null, NOW)).toStrictEqual({ from: minutesAgo(6 * HOUR), to: NOW })
	})

	test('starts at the newest stored period when that is older than 6 hours', () => {
		expect(refreshRange(minutesAgo(10 * HOUR), NOW)).toStrictEqual({
			from: minutesAgo(10 * HOUR),
			to: NOW
		})
	})

	test('fetches only the oldest day of a longer gap', () => {
		// Nobody visited for 3 days. This refresh fills the first day after the newest period;
		// the visits after it fill the rest.
		expect(refreshRange(minutesAgo(3 * DAY), NOW)).toStrictEqual({
			from: minutesAgo(3 * DAY),
			to: minutesAgo(2 * DAY)
		})
	})

	test('never reaches back more than 90 days', () => {
		expect(refreshRange(minutesAgo(200 * DAY), NOW)).toStrictEqual({
			from: minutesAgo(90 * DAY),
			to: minutesAgo(89 * DAY)
		})
	})
})

// ---------------------------------------------------------------------------------------------
// refreshIfStale: uses all the stand-ins.
// ---------------------------------------------------------------------------------------------

describe('refreshIfStale', () => {
	// ---- Setup shared by every test below ----

	/** What the pretend database holds. A test changes it to say what is "already stored". */
	let stored: { newest: Date | null }
	let db: Database

	beforeEach(() => {
		// Clock: freeze it at NOW. The code reads the clock (`new Date()`), so a real clock
		// would make "75 minutes old" depend on when the test runs.
		vi.useFakeTimers()
		vi.setSystemTime(NOW)

		// Stand-ins: forget what earlier tests told them to do, and how often they were called.
		// By default this visitor wins the claim.
		ingestRange.mockReset()
		claimRefresh.mockReset().mockResolvedValue(true)
		restartCooldown.mockReset().mockResolvedValue(undefined)
		pruneOldData.mockReset().mockResolvedValue(undefined)

		// Database: by default the newest stored period is STALE_AGE_MINUTES old, which is stale.
		// A test that wants fresh or empty data changes `stored.newest`. The object below is just
		// enough of Drizzle's `db.select(...).from(...)` for `newestStoredPeriod`, and it reads
		// `stored.newest` when called, so changing it mid-test takes effect.
		stored = { newest: minutesAgo(STALE_AGE_MINUTES) }
		db = { select: () => ({ from: async () => [{ newest: stored.newest }] }) } as unknown as Database

		// Console: the failure test triggers `console.error` on purpose. Hide it so the test output
		// is not full of fake errors, and keep a record of the calls so the test can check it.
		vi.spyOn(console, 'error').mockImplementation(() => {})
	})

	afterEach(() => {
		// Undo the temporary changes: the real clock and the real `console.error` come back.
		vi.useRealTimers()
		vi.restoreAllMocks()
	})

	// ---- Ways the fake fetch can behave. Each is named for what it does to the pretend world. ----

	/** A fetch that works: the database now has a recent period (5 minutes old). */
	function makeFetchSucceed() {
		ingestRange.mockImplementation(async () => {
			stored.newest = minutesAgo(5)
		})
	}

	/** A fetch that fails, like an API outage. The database keeps its old data. */
	function makeFetchFail() {
		ingestRange.mockRejectedValue(new Error('API down'))
	}

	// ---- The tests, grouped by the situation they start in ----

	describe('when the stored data is fresh', () => {
		test('does not claim or fetch, and returns what is stored', async () => {
			stored.newest = minutesAgo(10)

			const result = await refreshIfStale(db)

			expect(claimRefresh).not.toHaveBeenCalled()
			expect(ingestRange).not.toHaveBeenCalled()
			expect(pruneOldData).not.toHaveBeenCalled()
			expect(result).toStrictEqual({ newestPeriod: minutesAgo(10), isStale: false })
		})
	})

	describe('when the stored data is stale and this visitor wins the claim', () => {
		test('fetches the refresh range once, and returns the new state', async () => {
			makeFetchSucceed()

			const result = await refreshIfStale(db)

			expect(ingestRange).toHaveBeenCalledTimes(1)
			const [, range] = ingestRange.mock.calls[0]
			expect(range).toStrictEqual(refreshRange(minutesAgo(STALE_AGE_MINUTES), NOW))
			expect(result).toStrictEqual({ newestPeriod: minutesAgo(5), isStale: false })
		})

		test('asks the API only once, because the visitor is waiting', async () => {
			makeFetchSucceed()

			await refreshIfStale(db)

			const [, , options] = ingestRange.mock.calls[0]
			expect(options).toMatchObject({ maxAttempts: 1 })
		})

		test('restarts the cooldown when the fetch ends', async () => {
			makeFetchSucceed()

			await refreshIfStale(db)

			expect(restartCooldown).toHaveBeenCalledTimes(1)
		})

		test('deletes old data after the fetch', async () => {
			makeFetchSucceed()

			await refreshIfStale(db)

			expect(pruneOldData).toHaveBeenCalledTimes(1)
			// `invocationCallOrder` numbers every fake call in the order it happened.
			expect(pruneOldData.mock.invocationCallOrder[0]).toBeGreaterThan(
				ingestRange.mock.invocationCallOrder[0]
			)
		})

		test('fetches when nothing is stored yet', async () => {
			stored.newest = null
			ingestRange.mockResolvedValue(undefined)

			const result = await refreshIfStale(db)

			// It tried, and is honest that there is still no data.
			expect(ingestRange).toHaveBeenCalledTimes(1)
			expect(result).toStrictEqual({ newestPeriod: null, isStale: true })
		})
	})

	describe('when the stored data is stale and another visitor holds the claim', () => {
		test('does not fetch, and returns the stored data straight away', async () => {
			claimRefresh.mockResolvedValue(false)

			const result = await refreshIfStale(db)

			expect(ingestRange).not.toHaveBeenCalled()
			expect(restartCooldown).not.toHaveBeenCalled()
			expect(pruneOldData).not.toHaveBeenCalled()
			expect(result).toStrictEqual({ newestPeriod: minutesAgo(STALE_AGE_MINUTES), isStale: true })
		})
	})

	describe('when the fetch fails', () => {
		test('falls back to the old data, logs the error and still restarts the cooldown', async () => {
			makeFetchFail()

			const result = await refreshIfStale(db)

			// The cooldown matters most here: without it, every visitor would hit a failing API.
			expect(result).toStrictEqual({ newestPeriod: minutesAgo(STALE_AGE_MINUTES), isStale: true })
			expect(console.error).toHaveBeenCalledTimes(1)
			expect(restartCooldown).toHaveBeenCalledTimes(1)
		})

		test('does not delete old data, because nothing new was stored', async () => {
			makeFetchFail()

			await refreshIfStale(db)

			expect(pruneOldData).not.toHaveBeenCalled()
		})
	})

	describe('when deleting old data fails', () => {
		test('logs the error, restarts the cooldown and still returns the data just fetched', async () => {
			makeFetchSucceed()
			pruneOldData.mockRejectedValue(new Error('delete failed'))

			const result = await refreshIfStale(db)

			expect(console.error).toHaveBeenCalledTimes(1)
			expect(restartCooldown).toHaveBeenCalledTimes(1)
			expect(result).toStrictEqual({ newestPeriod: minutesAgo(5), isStale: false })
		})
	})
})
