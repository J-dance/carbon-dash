import adapter from '@sveltejs/adapter-cloudflare';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

export default defineConfig({
	plugins: [
		sveltekit({
			compilerOptions: {
				// Force runes mode for the project, except for libraries. Can be removed in svelte 6.
				runes: ({ filename }) =>
					filename.split(/[/\\]/).includes('node_modules') ? undefined : true
			},

			// Builds the app as a Cloudflare Worker that also serves the static assets. Dev runs in
			// an emulated Worker runtime too. Worker settings and bindings live in cloudflare.config.ts.
			// Left out under Vitest: the adapter makes imports resolve to their Workers builds, and the
			// database tests run in Node, where the Workers build of `postgres` cannot load.
			adapter: process.env.VITEST ? undefined : adapter()
		})
	],
	build: {
		// The colour tokens use light-dark() (layout.css), which needs these browsers or newer. With
		// Vite's older default targets, the production CSS minifier (Lightning CSS) rewrites
		// light-dark() to follow only the system setting, and the theme toggle stops working.
		cssTarget: ['chrome123', 'edge123', 'firefox120', 'safari17.5', 'ios17.5']
	}
});
