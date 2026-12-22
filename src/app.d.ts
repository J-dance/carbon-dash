import type { Database } from '#lib/server/ingest/ingest.ts'

// See https://svelte.dev/docs/kit/types#app.d.ts
// for information about these interfaces
declare global {
	namespace App {
		// interface Error {}
		interface Locals {
			/** This request's database connection, opened in src/hooks.server.ts. */
			db: Database
		}
		// interface PageData {}
		// interface PageState {}
		// interface Platform {}
	}
}

export {};
