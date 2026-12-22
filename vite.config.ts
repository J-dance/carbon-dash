import { fileURLToPath } from 'node:url';
import adapter from '@sveltejs/adapter-cloudflare';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

export default defineConfig(({ command }) => ({
	plugins: [
		sveltekit({
			compilerOptions: {
				// Force runes mode for the project, except for libraries. Can be removed in svelte 6.
				runes: ({ filename }) =>
					filename.split(/[/\\]/).includes('node_modules') ? undefined : true
			},

			// Builds the app as a Cloudflare Worker that also serves the static assets. Worker settings
			// and bindings live in cloudflare.config.ts. Dev runs the server code in Node, but resolves
			// packages to their Workers builds and emulates the bindings, so Workers problems show early.
			// Left out under Vitest: the database tests run in Node, where the Workers build of
			// `postgres` cannot load.
			adapter: process.env.VITEST ? undefined : adapter()
		})
	],
	resolve: {
		// The Workers build of `postgres` connects through `cloudflare:sockets`, which only exists on
		// Workers, and dev runs in Node. So dev points `postgres` at its Node build instead. Builds
		// still bundle the Workers build.
		alias:
			command === 'serve'
				? [
						{
							find: 'postgres',
							replacement: fileURLToPath(
								new URL('./node_modules/postgres/src/index.js', import.meta.url)
							)
						}
					]
				: []
	},
	build: {
		// The colour tokens use light-dark() (layout.css), which needs these browsers or newer. With
		// Vite's older default targets, the production CSS minifier (Lightning CSS) rewrites
		// light-dark() to follow only the system setting, and the theme toggle stops working.
		cssTarget: ['chrome123', 'edge123', 'firefox120', 'safari17.5', 'ios17.5']
	}
}));
