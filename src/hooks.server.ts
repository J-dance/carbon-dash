import type { Handle } from '@sveltejs/kit/hooks'
import { env, waitUntil } from 'cloudflare:workers'
import { openDatabase } from '#lib/server/db/index.ts'

/**
 * Runs around every server request, including the in-process `fetch('/api/...')` calls that
 * `load` functions make. It gives the request its own database connection as `locals.db`, so
 * endpoints and `load` functions can query without opening one themselves.
 */
export const handle: Handle = async ({ event, resolve }) => {
	const { db, close } = openDatabase(env.HYPERDRIVE.connectionString)
	event.locals.db = db

	const response = await resolve(event)

	// `waitUntil` keeps the Worker alive until the connection has closed, without making the
	// visitor wait for it: the response goes out straight away.
	waitUntil(close())
	return response
}
