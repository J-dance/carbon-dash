# Carbon Dash

An analytics dashboard for the [UK Carbon Intensity API](https://carbon-intensity.github.io/api-definitions/), built with SvelteKit and Postgres.

**Live demo:** https://carbon-dash.jjdance-dev.workers.dev

## Features

- **National dashboard:** current carbon intensity compared with the 30-day average, the fuel mix, and actual vs forecast intensity over the last 24 hours with a forecast accuracy summary (mean error, bias, share within ±10%).
- **Regions:** the 14 GB regions in a sortable table, ranked into Top, Middle and Bottom tiers, filterable by period (24 hours, 7 or 30 days) and tier. Selecting a region opens a preview panel, with a link to a detail page. Filters and selection live in the URL, so any view can be shared.
- **Accessible:** works with the keyboard alone, every chart has a text readout and a data table, and tiers and index bands never rely on colour alone. Lighthouse accessibility score 100.
- Light and dark theme.

## Tech stack

SvelteKit 3 (Svelte 5, TypeScript), Postgres 17 with Drizzle ORM, plain SVG charts with `d3-scale` and `d3-shape`, and Vitest. Deployed as a Cloudflare Worker (`adapter-cloudflare`), with Neon for Postgres behind Cloudflare Hyperdrive.

## How it works

- **Data:** the API publishes intensity, forecasts and fuel mix in 30-minute periods. The app stores them in Postgres (`regions`, `readings` and `national_intensity`), and pages read from the app's own `/api` endpoints, never from the external API directly.
- **Backfill:** a one-off script (`pnpm db:backfill`) loads the last 90 days, so history-based views work straight away.
- **Lazy refresh, no cron:** when a visit finds the newest stored period more than 60 minutes old, the Worker fetches what is missing, at most a day at a time (a longer gap, up to 90 days, fills over the next visits). A one-row table in Postgres lets only one visitor a minute refresh, whichever Worker instance they reach. Everyone else gets the stored data straight away. Nothing is fetched while nobody visits. After a successful refresh, data older than 90 days is deleted, so the database stays the same size.
- **Tiers:** one SQL query averages each region's forecast over the period and splits the regions into thirds with `NTILE(3)`.

The full design, the API quirks it handles and the reasons behind each decision are in [docs/notes.md](docs/notes.md).

## Local setup

Needs Node 26, pnpm and Docker Desktop.

```bash
pnpm install
cp .env.example .env   # local database settings, matches docker-compose.yml
pnpm db:up             # start Postgres 17 in Docker (host port 5433)
pnpm db:migrate        # create the tables and seed the 18 regions
pnpm db:backfill       # load the last 90 days of data (about 30 seconds)
pnpm dev
```

- `pnpm dev` runs the app with Cloudflare's bindings emulated, connecting to the Docker database. `pnpm build` then `pnpm preview` runs the built Worker in Cloudflare's local runtime.
- `pnpm test` runs the Vitest suite. The query, tier and refresh-claim tests use the local database, so Docker must be running and the database migrated.
- `pnpm check` type-checks, and `pnpm db:down` stops the database and keeps its data.

## Deploy

The live demo runs on Cloudflare's free Workers plan, with a Neon free Postgres database.

**1. Database (Neon).** Create a project and copy its **direct** connection string (connection pooling off), keeping `?sslmode=require`. Then create the tables and load the data from your own machine:

```bash
read -s "DATABASE_URL?Neon connection string: " && export DATABASE_URL
pnpm db:migrate
pnpm db:backfill
```

`read -s` keeps the connection string, which contains the password, off the screen and out of the shell history. `pnpm db:migrate` reads `.env` by itself, so run it in the same terminal straight after (or on one line with `&&`), and close that terminal afterwards so later commands use the local database again. Run `pnpm db:migrate` the same way after adding a migration.

**2. Hyperdrive.** In the Cloudflare dashboard, create a Hyperdrive configuration for a public database with the same direct connection string, and turn query caching off (lazy refresh reads its own writes). Put the configuration's ID in `cloudflare.config.ts`. It is not a secret: the password stays in Cloudflare.

**3. Worker.** Log in once, then build and deploy:

```bash
pnpm exec cf auth login
pnpm exec cf deploy
```

Deploys are manual: run `pnpm exec cf deploy` again after changes. The free plan allows 10 ms of CPU per request, and server-rendering a page takes more (see [docs/notes.md](docs/notes.md)), so requests may fail with error 1102 under load. The $5 Workers Paid plan removes that limit without code changes.

## How I used AI tools

I used Claude (in Claude Code) as a pair programmer and reviewer. The project was also a way to learn Svelte 5 and SvelteKit, so the aim was code I understand and can explain.

- **Ground rules:** [CLAUDE.md](CLAUDE.md), written on the first day, sets how Claude works here. It describes each change and waits for my approval before editing or installing anything, explains the Svelte concepts involved, and holds the project's bar for types, accessibility and tests.
- **Who wrote what:** I wrote the parts that teach Svelte, SvelteKit and Postgres, such as lazy refresh, with Claude reviewing and explaining. Claude wrote the rest under my review: layout CSS, refactors, pure TypeScript helpers with their tests, and documentation.
- **What I reviewed:** every proposed change before it was made, and every diff before I committed it.
- **What I tested:** `pnpm check` and the Vitest suite after each change, breaking code on purpose to make sure the tests catch it. Claims about the API were checked against the live API rather than trusted. That is how I found that a period is only published after it ends (so data counts as stale after 60 minutes, not 30), and that regional requests must cover less than 14 days. I also ran the production build locally before deploying, which caught a CSS bug that only appeared in production.
