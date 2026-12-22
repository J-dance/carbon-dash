import { defineConfig } from 'cf/config'

// The Cloudflare Worker that serves the app, read by adapter-cloudflare (dev, build) and
// `cf deploy`. No `entrypoint`: the adapter points the Worker at its own generated entry.
export default defineConfig({
	worker: {
		name: 'carbon-dash',
		// The Workers runtime behaviour the app is built against. Only move it forward on purpose,
		// after testing, because a newer date can change how the runtime behaves.
		compatibilityDate: '2026-12-01',
		// The `postgres` driver needs Node's built-in modules, which Workers only provide with this flag.
		compatibilityFlags: ['nodejs_compat'],
		// Keeps console output (such as "Lazy refresh failed") and per-request CPU time in the
		// Cloudflare dashboard, which is how to check the free plan's 10 ms CPU limit.
		observability: { enabled: true }
	}
})
