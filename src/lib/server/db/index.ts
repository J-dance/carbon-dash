import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import type { Database } from '../ingest/ingest'

// This file is under src/lib/server/, so SvelteKit refuses to bundle it into browser code.
// Only src/hooks.server.ts imports it. Keeping the `postgres` import out of the route files
// matters: SvelteKit loads every endpoint in Node after the build to analyse the routes, and
// the Workers build of `postgres` cannot load in Node.

/** A database connection for one request, and the means to close it when the request is done. */
export interface RequestDatabase {
	/** Typed query builder for the app's Postgres database. */
	db: Database
	/** Closes the connection once its queries have finished. */
	close: () => Promise<void>
}

/**
 * Opens a database connection for one request. On Workers a connection cannot be reused by a
 * later request, so each request gets its own. That is cheap, because Hyperdrive keeps the real
 * connections to the database open, and `postgres` only connects on the first query.
 */
export function openDatabase(connectionString: string): RequestDatabase {
	// One connection is enough for one request, and keeps well inside Workers' limit of six
	// open connections per request: the home page's `load` calls two endpoints in-process, and
	// each of those requests opens its own.
	const client = postgres(connectionString, { max: 1 })
	return { db: drizzle(client), close: () => client.end() }
}
