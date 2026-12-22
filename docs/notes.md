# Carbon Dash: design notes

The decisions behind the app and the reasons for them: data design, API quirks, lazy refresh, tiers, metrics, charts and hosting. The [README](../README.md) covers what the app is and how to run and deploy it.

## Backfill

`pnpm db:backfill` fills the database with the last 90 days of data, so the app has history to work from straight away (the 30-day average, the 7 and 30 day tier periods, forecast accuracy). The code is in `scripts/backfill.ts`, with the fetching and storing in `src/lib/server/ingest/`.

### What it does

1. Splits the last 90 days into chunks of at most 13 days. The API rejects a regional range of 14 days or more with a 400, so 13 is the safe size (see Data quirks).
2. For each chunk, one after the other with a 0.5 second pause between chunks: fetches all 18 regions (`/regional/intensity/{from}/{to}`) and the national intensity (`/intensity/{from}/{to}`).
3. Validates each response in the API client (`src/lib/api/`), then upserts the rows into `readings` and `national_intensity`, in batches of 1,000 because Postgres allows only 65,534 parameters per statement.
4. Retries a chunk after 1, 2 and 4 seconds if the API answers 429 or a 5xx, then gives up and stops with the error.

For 90 days it stores 77,760 `readings` rows (18 regions x 4,320 periods) and 4,320 `national_intensity` rows, in about 30 seconds. Both endpoints use the same 13-day chunks, so it makes about 14 requests, not the 7 + 3 first planned: one chunk size keeps `ingestRange` simple and the extra national calls are small.

### When it runs

**Only when you run it. Nothing triggers it** (no deploy hook, no cron, and the app never calls it). It is a one-off setup step for each database:

- **Local:** the first time you set up, after `pnpm db:migrate` (see Local setup in the README). It is not needed again unless you reset the database with `docker compose down -v`.
- **Production:** once, from your own machine, against the hosted database. Run `pnpm db:migrate` first, then the backfill, with `DATABASE_URL` set to the hosted connection string for that one command (do not put it in a committed file). It runs from your machine rather than the host because it takes longer than many hosts allow a request to run. The exact commands are under Hosting, Deploy.

After that, **lazy refresh keeps the data current** (see Data design, Ingest and refresh): a visit that finds the newest period more than 60 minutes old re-fetches the last 6 hours, or from the newest stored period if that is older. Each refresh fetches at most one day, so a gap of up to 90 days fills a day per refresh over the next visits (at most one refresh a minute). Each successful refresh also deletes data older than 90 days (see Data design, Ingest and refresh, Retention). Run the backfill again only for a gap longer than 90 days, or after resetting the database.

### How to run it

```bash
pnpm db:up        # Docker Desktop must be running
pnpm db:migrate   # the regions must exist first: readings.region_id points at them
pnpm db:backfill
```

- It needs `tsx`, a dev dependency that runs a TypeScript file directly. It is not part of the deployed app. `pnpm install` is enough to get it.
- `--env-file=.env` in the `db:backfill` script loads `DATABASE_URL` from the gitignored `.env`, so the script holds no credentials.
- The script runs outside SvelteKit, so it cannot use `$app/env/private` or `$lib`. It makes its own connection from `process.env.DATABASE_URL`, like `drizzle.config.ts`.
- **Safe to run again.** Each row is keyed on its region and period (the primary key), so a repeat run overwrites rows instead of adding duplicates. Run twice, the row counts stay the same.
- To change how far back it goes, change `BACKFILL_DAYS` in `scripts/backfill.ts`. The chunking does not change.
- If it fails with an error about `readings_region_id_regions_id_fk`, the regions are missing: run `pnpm db:migrate`. If it fails right away with a connection error, Docker or the database is not running.

## Hosting

**Decision (2026-12-22):** a Cloudflare Worker (SvelteKit `adapter-cloudflare`) on the free Workers plan, with the Neon database behind Cloudflare Hyperdrive. Still no scheduled ingest. It replaces one long-lived Node server on Render (see Earlier: Render below).

**Why**

- **The cold start.** Render's free service slept after 15 minutes without traffic and took about a minute to wake, and a daytime pinger only hid that from 06:00 to 23:00. A Worker starts in milliseconds (32 ms startup, measured at deploy), needs no pinger, and has no idle hours to budget.
- **Still free, still no cron.** It may sit unvisited for weeks or months, so data is still only refreshed when someone visits.
- **An existing Cloudflare account.** Vercel's free Hobby plan was the other option: a Node runtime with roughly one-second cold starts, and limits on run time rather than CPU time. Cloudflare was chosen because the account already existed.

**What the move changed, and why**

- **A database connection per request.** On Workers a connection cannot be used by a later request, so `src/hooks.server.ts` opens one for every request (including the in-process `fetch('/api/...')` calls from `load`), puts it on `locals.db`, and closes it with `waitUntil` after the response. That is cheap because Hyperdrive keeps the real connections to Neon open. Each client has `max: 1`: the home page's `load` calls two endpoints, each opens its own, and Workers allow six open connections per request.
- **Hyperdrive with query caching off.** Hyperdrive caches read queries for about a minute and does not clear them when the app writes. Lazy refresh reads its own writes (the newest period, straight after upserting), so with caching on it would see the old data and could refresh again for nothing. Little is lost: there are few repeat reads, and pages already set a 60-second browser cache.
- **A claim in Postgres instead of the in-memory guard.** Each Worker instance has its own memory, and a refresh promise cannot be shared between requests that each have their own connection. See Ingest and refresh.
- **Small refreshes.** The visitor who wins the claim waits for the whole refresh, so it is at most a day of data, with a short API timeout and no retries. See Ingest and refresh.
- **`postgres` is only imported by `src/hooks.server.ts`.** After the build, SvelteKit loads every endpoint in Node to analyse the routes, and the Workers build of `postgres` imports `cloudflare:sockets`, which Node does not have. The hooks file is not loaded by that analysis.
- **Dev and tests run in Node.** `pnpm dev` runs the server code in Node with the bindings emulated, but resolves packages to their Workers builds, so `vite.config.ts` points `postgres` at its Node build in dev. Vitest leaves the adapter out for the same reason.
- **`workerd`'s install script is declined** (`pnpm-workspace.yaml`). It only downloads a fallback binary or swaps in a faster launcher, and pnpm treats an unapproved script as an error, which broke `pnpm install --frozen-lockfile`.

**The CPU limit (measured 2026-12-22).** The free plan allows 10 ms of CPU per request; time spent waiting for the database or the API does not count. Measured in the Worker's Observability logs: a request that refreshed took 73 ms, `/` took 99 ms on a new instance and about 20 to 80 ms on a warm one. So even without a refresh, server-rendering a page (its `load` calls two endpoints, then the charts and tables are rendered to HTML) is over the limit. No request has failed so far, but Cloudflare can stop one that goes over with error 1102. **Decision:** stay on the free plan and accept that risk, and move to Workers Paid ($5 a month, 30 seconds of CPU by default) if errors appear. That is a plan change in the dashboard, with no code changes. To check, look in the Worker's Observability tab for failed requests or "exceeded resource limits".

The limits above were read on Cloudflare's own docs in December 2026. The Render figures below came from third-party sources and were not checked on Render's pages.

**Earlier: Render (2026-11-19 to 2026-12-22).** One long-lived Node server (`adapter-node`) on Render's free web service, with Neon free. It was chosen because lazy refresh kept its single-flight guard and cooldown in memory, which only works in one process, and because serverless infrastructure would take time from what the project is meant to show. The free service slept after 15 minutes, so cron-job.org pinged a `/health` route every 10 minutes from 06:00 to 23:00 UK time. That route touched neither the database nor the refresh, so pings never called the API or woke Neon, and the hours kept within Render's reported 750 free instance hours a month. The minute-long cold start outside those hours is what prompted the move. Both the Render service and the pinger were stopped on 2026-12-22, and the route was deleted.

**Database: Neon free.** Its compute sleeps when idle and wakes in a fraction of a second, and the data is kept. Avoid Supabase free: it is reported to pause a project after a week of inactivity, and a paused project has to be restarted by hand.

### Deploy

**Database (Neon).** One Neon project. The app uses the **direct** connection string (connection pooling off in Neon's Connect dialog), with `?sslmode=require`. Hyperdrive does the pooling, so Neon's pooler would only add a second pool.

Set the database up once, from your own machine, in a terminal tab you close afterwards:

```bash
read -s "DATABASE_URL?Neon connection string: " && export DATABASE_URL
pnpm db:migrate
pnpm db:backfill
```

- `read -s` keeps the string (which holds the password) off the screen and out of the shell history. Closing the tab makes later commands use the local database again.
- **Check which database it reached.** drizzle-kit and the backfill read `.env` themselves, and an exported variable takes priority over it. In a shell where the Neon string was not exported (including Claude Code's `!` commands, which cannot take hidden input), they quietly use Docker, and the output looks the same. Check in Neon's Tables view that the tables (and, after a backfill, the rows) are there.
- Run `pnpm db:migrate` the same way after adding a migration, before deploying code that needs it (for example `0002_add_refresh_state`).
- The Worker connects with the same Neon role as the migrations. A separate role with only `SELECT`, `INSERT` and `UPDATE` was considered and judged not worth it for one small app. It can be added later by changing the string in the Hyperdrive configuration, with no code changes.
- Neon's own setup prompt (`neon init` and `neon deploy`) was not used: it writes the hosted connection string into `.env` and adds config files the app does not need.

**Hyperdrive.** In the Cloudflare dashboard, create a Hyperdrive configuration for a **public database** with the direct connection string, and turn query caching off (see above). Workers VPC and Cloudflare Access are for databases on a private network, which Neon is not. The configuration's ID goes in `cloudflare.config.ts`. It is not a secret: the password stays in Cloudflare. The binding's `dev.connectionString` points `pnpm dev` and `pnpm preview` at the Docker database instead.

**Worker.** `cloudflare.config.ts` describes the Worker: its name, compatibility date, the `nodejs_compat` flag (`postgres` needs Node's built-in modules), observability (logs and CPU time in the dashboard) and the `HYPERDRIVE` binding. Cloudflare's `cf` CLI reads it and replaces Wrangler and `wrangler.jsonc`.

```bash
pnpm exec cf auth login   # opens the browser; the login lasts about an hour
pnpm exec cf deploy       # builds the app and deploys it to carbon-dash.<subdomain>.workers.dev
```

- `pnpm exec cf deploy --dry-run` builds and checks the Worker, and lists its bindings, without uploading it.
- **Deploys are manual.** Pushing to `main` deploys nothing. Cloudflare's Git integration (Workers Builds) could deploy on every push, but it is not set up.
- To try the production build locally first: `pnpm build`, then `pnpm preview`, which runs the built Worker in Cloudflare's local runtime against Docker.

## Data

Using the Intensity API (`https://api.carbonintensity.org.uk`, no key needed). Data is in 30-minute periods. Verified against the live API.

- Get carbon intensity national: forecast, actual, index
  - can retrieve for current period or any past one (e.g. `/intensity/date/{date}`, `/intensity/{from}/{to}`)
  - forecast: `/intensity/{from}/fw48h` (next 48h) and `/intensity/{from}/pt24h` (past 24h)
  - `actual` is `null` for future periods, so types need `number | null`
  - what are intensity factors?? `/intensity/factors` gives gCO2/kWh per fuel type (e.g. coal 937, gas CCGT 394, wind/solar/nuclear/hydro 0)
    - factor names are more detailed than generation mix fuels ("Gas (Combined Cycle)", "Dutch Imports" vs "gas", "imports"), so they need mapping before use
- Get carbon intensity statistics for nation over a date range
  - `/intensity/stats/{from}/{to}`: any range up to 31 days (longer returns a 400 error)
  - max, average, min, index
- Generation mix: get electricity fuel source distribution: fuel source % list
  - current period: `/generation`; history: `/generation/{from}/{to}`
  - fuels: biomass, coal, imports, gas, nuclear, other, hydro, solar, wind
- Get regional data: specific regions using defined ids e.g london = 13
  - ids 1-14 are the distribution network regions; 15 = England, 16 = Scotland, 17 = Wales, 18 = GB (so Great Britain, not the whole UK). Exclude 15-18 when ranking regions.
  - `/regional` (all, current), `/regional/regionid/{id}`, and `/regional/intensity/{from}/fw48h/regionid/{id}` for forecasts
  - returns both intensity data (`forecast` and `index`) and generation mix but not "actual" intensity values like national

## Data design

### Tables

**`regions`** (reference): `id`, `short_name`, `dno_name`, `kind` (`dno | nation | gb`). Ids 1-14 are `dno`, 15-17 are `nation`, 18 is `gb`.

**`readings`**: one row per region per 30-minute period (not a snapshot of when it was fetched). Rows are updated in place when `actual` arrives later.

| Column                                                                            | Type                      | Notes                                                                   |
| --------------------------------------------------------------------------------- | ------------------------- | ----------------------------------------------------------------------- |
| `region_id`                                                                       | smallint, FK to `regions` | Part of the primary key                                                 |
| `period_from`                                                                     | timestamptz               | Part of the primary key. `period_to` is always +30 min, so not stored   |
| `forecast`                                                                        | smallint                  | gCO2/kWh, the regional forecast                                         |
| `index`                                                                           | enum                      | very low, low, moderate, high, very high. Stored as returned by the API |
| `biomass`, `coal`, `imports`, `gas`, `nuclear`, `other`, `hydro`, `solar`, `wind` | numeric(4,1)              | Percent shares of the generation mix                                    |

Primary key (`region_id`, `period_from`) so re-ingesting a period overwrites it. Second index on (`period_from`, `region_id`) for "latest for all regions" and tier queries.

**`national_intensity`**: one row per 30-minute period from the national `/intensity` endpoint.

| Column        | Type               | Notes                           |
| ------------- | ------------------ | ------------------------------- |
| `period_from` | timestamptz        | Primary key                     |
| `forecast`    | smallint           | gCO2/kWh, the national forecast |
| `actual`      | smallint, nullable | Null until the period has ended |
| `index`       | enum               | As returned by the API          |

**Why two tables:** the all-regions endpoint returns GB (region 18), but its forecast is not the same data as the national endpoint. Checked over 13 days (625 periods): the forecast differed in 579 of them, and the index in 29. The regional endpoint also never returns `actual`. So the national call cannot be dropped: it is the only source of `actual`, and forecast accuracy must compare the national forecast with the national actual. Region 18 stays in `readings` for its fuel mix: checked over the same 625 periods, its mix is identical to `/generation`, so the national fuel mix comes from the regional call and no separate `/generation` backfill is needed. Ignore region 18's `forecast` and `index` columns for national analytics (use `national_intensity`).

Optional (stretch only): `intensity_factors` for the emissions-by-fuel metric.

### Size

Estimates, not measured: 48 periods a day x 18 regions. 90 days is about 78k rows (10-15 MB), a year is about 315k rows (40-50 MB). Storage is not a constraint; the 90-day limit is about backfill time and download size. Since 2026-12-22 lazy refresh deletes anything older than 90 days, so the database stays at about the 90-day size instead of growing (see Ingest and refresh, Retention).

### Where each metric gets its data

| Metric                            | Source                                                                                                                                                                                      |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Renewable / low-carbon / fossil % | Latest fuel mix. The fuel classification (is biomass renewable? imports?) lives in one constants file                                                                                       |
| (Stretch) Cleanest / dirtiest 48h window | Live `fw48h` call, cached for a few minutes. Slide a window (e.g. 2h) over the 97 periods                                                                                            |
| Current vs 30-day average         | Stored `national_intensity`                                                                                                                                                                 |
| Region tier                       | Average forecast per region over a chosen period, then `NTILE(3)` over regions 1-14 only. 14 regions split 4/5/5, ties broken by region name (see Performance tiers)                        |
| Region gap                        | Average forecast per region over the chosen period (the same averages as the tiers), across all 14 regions whatever the tier filter                                                          |
| Forecast accuracy                 | `forecast` and `actual` in `national_intensity`                                                                                                                                             |

### Ingest and refresh

- **Backfill:** 90 days, in 13-day chunks, one chunk at a time with a short pause (500 ms). Use the all-regions endpoint (`/regional/intensity/{from}/{to}`, about 4.7 MB per 13 days) rather than per-region calls, plus the national `/intensity` endpoint into `national_intensity`, using the same chunks. About 7 regional and 7 national calls. See Backfill.
- **Lazy refresh (no cron):** `refreshIfStale` in `src/lib/server/ingest/lazyRefresh.ts`. When the newest stored `national_intensity` period started more than 60 minutes ago, it fetches and upserts. Nothing is fetched while nobody visits, which matters for a project that may sit unvisited for months.
  - **Why 60 minutes, not 30:** the API only serves a period once it has ended (checked against the live API on 2026-11-20: at 15:15 UTC a range ending 15:20 stopped at the 14:30-15:00 period). So the newest period available has always started 30 to 60 minutes ago. A 30-minute limit was always exceeded, so every visit looked stale and tried a refresh, and the page would show "data from ..." even with the freshest data there is. Over 60 minutes means a whole period is missing. Not measured: how long after a period ends the API publishes it. If there is a delay, `isStale` is true for a few minutes after each period ends, which costs at most one refresh a minute (the cooldown).
  - **What it fetches (`refreshRange`):** the last 6 hours (`actual` is filled in after a period ends), or from the newest stored period if that is older. Without that, a visit after a quiet spell would leave a hole behind data that then looks fresh. One refresh fetches at most one day, so a longer gap is filled a day per refresh, oldest first, over the next visits. It reaches back at most 90 days, the same as the backfill. A gap longer than 90 days, or an empty database, needs `pnpm db:backfill`. **Why 6 hours and one day (2026-12-22):** the free Workers plan allows 10 ms of CPU per request, and parsing the regional JSON is most of a refresh's work. Before the move to Workers it was 48 hours, and gaps were filled in 13-day pieces in one go.
  - **One visitor refreshes (`claimRefresh` in `refreshClaim.ts`, 2026-12-22):** a one-row `refresh_state` table holds when a refresh was last claimed. A single statement, `INSERT ... ON CONFLICT (id) DO UPDATE SET claimed_at = now() WHERE claimed_at < now() - 60 seconds RETURNING id`, decides who refreshes. The first time, the INSERT creates the row (so the migration needs no seed row). After that, the update only happens if the last claim is over a minute old. When several visitors run it at once, Postgres locks the row for the first; the others wait, re-check the condition against the claim just made, and update nothing, so `RETURNING` gives a row to exactly one. `now()` is the database's clock, so every Worker instance measures the minute the same way. Tested against the real database, including five claims at once (`refreshClaim.test.ts`). **Why not in memory, as before:** each Worker instance has its own memory, and a refresh promise cannot be shared between requests that each have their own database connection: in testing, a second request that shared one failed when the first request's connection closed.
  - **Cooldown:** at most one attempt a minute, counted from when the last attempt ended (`restartCooldown` sets `claimed_at` to `now()` again when a refresh finishes, even after a failure). A failing API is then not hit by every visitor, a slow attempt is not retried the moment it fails, and nothing is refetched over and over when the API has not published the newest period yet.
  - **Waiting:** visitors who lose the claim get the stored data straight away. The winner waits for the whole refresh, which is small (see above), with a 5-second API timeout and a single attempt (`IngestOptions`), so a hung API costs that visitor at most about 10 seconds. A visitor after the cooldown is the retry. Nothing runs after the response, so the request's connection can close as normal. The backfill keeps the API client's defaults: 60 seconds and four attempts.
  - **Failure:** a failed refresh is logged, and the stored data is used.
  - **Retention (`pruneOldData` in `retention.ts`, 2026-12-22):** after a successful fetch, the visitor who refreshed also deletes `readings` and `national_intensity` rows whose period started more than 90 days ago (`period_from < now() - make_interval(days => 90)`). `regions` and `refresh_state` are left alone.
    - **One number:** `RETENTION_DAYS` is shared by the backfill, the catch-up limit in `refreshRange` and the prune, so nothing is fetched only to be deleted at the next refresh.
    - **Only after a successful fetch:** without new data there is nothing to balance out. Data only grows when someone visits, so pruning on visits keeps the database at about 90 days. A failed prune is logged like a failed fetch, the cooldown still restarts, and the data just fetched is still returned.
    - **Cost:** the cutoff uses the database's clock, like the claim. Both tables have an index that starts with `period_from`, so a normal prune finds about a day's worth of rows (48 periods x 19 rows) without reading the whole table. Time spent waiting on the database does not count towards the Workers CPU limit. `DELETE` does not shrink the table files straight away: autovacuum marks the space free and new rows reuse it, so Neon's storage figure may not drop.
    - **Why not a scheduled job:** these were considered. A Cloudflare Cron Trigger would need a custom Worker entry around the one `adapter-cloudflare` generates, and would wake Neon every day even with no visitors. `pg_cron` in Neon reportedly only runs while the compute is awake (not checked), which on the free plan is mostly when someone visits anyway. A scheduled GitHub Actions workflow would need the database password as a repository secret, and GitHub disables scheduled workflows in repositories with no activity for 60 days. A manual script would only run when remembered.
    - **First deploy:** the first refresh on Neon deletes everything from the original backfill that is now past 90 days, a bigger one-off delete than usual.
    - **Tests:** `retention.test.ts` runs against the real local Postgres, with rows 91 and 89 days old. It also deletes any real dev data older than 90 days, as the app would. `lazyRefresh.test.ts` checks when the prune runs, with a stand-in.
  - **What it returns:** a `StoredState` (`newestPeriod`, `isStale`). It describes the data after the attempt, not whether the attempt worked, because the page shows the same thing either way: a "data from ..." note when `isStale` is true. The note says newer data "has not been fetched yet" and to reload in a minute (the cooldown), rather than that an update failed (changed 2026-12-22). Data can still be stale after a refresh that worked: it may have filled only one day of a longer gap, another visitor may hold the claim, or the API may not have published the newest period yet.
- **Being polite to the API:** it is free and keyless, and I found no published rate limit (not tested on purpose). Fetch sequentially, never `Promise.all` across many chunks. Cache any live call (such as the stretch 48h forecast) for a few minutes and serve with `Cache-Control`, so most reads hit Postgres. Retry with backoff on 429 and 5xx, with a limited number of attempts (the backfill only: lazy refresh tries once, because a visitor is waiting).
- **Page caching (browser only):** the three pages' `load` functions set `Cache-Control: private, max-age=60` with `setHeaders` (`PAGE_MAX_AGE_SECONDS` in `src/lib/constants.ts`), so back/forward and repeat filter clicks reuse the page and its `__data.json` without running the queries again. Decisions (2026-11-26):
  - **Set in `load`, not the endpoints:** `load` calls the endpoints in-process, so their response headers never reach the browser.
  - **`private`:** the cached page must not be shared between visitors by a CDN or proxy. Cloudflare's network now sits in front of the Worker, but it only caches what a response marks as public, and `private` keeps it that way.
  - **60 seconds:** a new period can arrive at any time, so a longer cache could keep the previous one on screen.
  - **Only when `isStale` is false, and after the error checks:** after a failed refresh the next visit should try again, and an error page should never be cached.
  - **Known side effect:** on `/regions` the header is decided by the list alone, because headers go out before the streamed preview panel arrives. If the panel fails, back/forward can show that failure again for up to 60 seconds. A reload asks the server again.
  - **Not done:** caching query results in memory. The queries are small and indexed, so it is not worth it without a measurement showing they are slow.

### Data quirks to handle

- `actual` is `null` for future periods and arrives later, so ingest must upsert, not append
- Range queries return one extra period at the start (ask for 00:00, get 23:30 first). Upsert on the primary key handles it
- Fuel order in the JSON is not stable (`{"perc":0,"fuel":"coal"}` vs `{"fuel":"coal","perc":0}`). Parse by key, never by position
- Regional forecasts can be 0 (North Scotland was 0 once), so tiers tie. Use a tiebreak, e.g. renewable share or name
- The index bands change every year, as the grid gets cleaner. The regional readings stored over the 60 days to 2026-11-26 all fit very low 0-24, low 25-89, moderate 90-169, high 170-229 and very high 230 and up, with no overlap. `indexForIntensity` uses these bands for regional averages, so update it if the API moves to new ones. The national `index` does not follow them (its bands overlap), so it is not used for national values
- All timestamps are UTC. Time-of-day profiles (stretch) probably want Europe/London time, so decide up front
- The API keeps one `forecast` per period, so forecast accuracy cannot compare 24h-ahead vs 1h-ahead forecasts unless forecasts are snapshotted repeatedly (out of scope)
- The regional range limit is documented as 14 days, and a range of exactly 14 days is rejected with a 400 ("greater than 14 days"), while 13 days 23 hours 30 minutes worked (checked against the live API). The response includes the period before the start, which is probably why. Chunk to 13 days. The national range worked at 14 days, and its documented limit is 31

## Performance tiers (Top / Middle / Bottom)

Mirrors the performance scores in the job posting. Regions (or time windows) are ranked by forecast carbon intensity over a chosen period (default: last 24 hours) and split into thirds. The lowest third is **Top**, the middle third **Middle**, and the highest third **Bottom**. Shown as a labelled badge (text plus icon, not colour only), and usable for sorting and filtering.

**How it is computed (decided 2026-11-20).** `regionTiers` in `src/lib/server/db/tiers.ts` averages each region's `forecast` over the window, then ranks and splits with `NTILE(3)`. It is one SQL query, so the database does the ranking.

- **Only regions 1-14** (`kind = 'dno'`). England, Scotland, Wales and GB overlap them, so ranking them too would count the same electricity twice.
- **Tiers are relative.** The split is always the same, whatever the numbers are, so the table shows the average beside the tier and "Bottom" does not read as "bad".
- **Bottom gets the extra region.** 14 does not divide by 3, and `NTILE` gives leftover rows to the first buckets. Ranking dirtiest first makes bucket 1 the Bottom tier, so the split is Bottom 5, Middle 5, Top 4.
- **Ties break on region name.** North Scotland has averaged 0, so ties happen. Without a second sort column, tied regions could land in different tiers from one request to the next.
- **Tests** run against the real local Postgres (they need Docker, see Local setup), because the ranking happens in the SQL and a fake database would test nothing.

## Metrics

Raw API values are only the starting point. The more interesting analytics are derived from them, and several need data stored in Postgres over time, which is what justifies the database.

**MVP**

- **Renewable % vs low-carbon % vs fossil %**: wind + solar + hydro (+ biomass) vs adding nuclear vs gas + coal. Derived from the generation mix.
- **Current vs 30-day average**: how much cleaner or dirtier than normal right now (from stored readings).
- **Region tier and rank** (Top/Middle/Bottom): see below.
- **Gap between cleanest and dirtiest region**: shows how much location matters.
- **Forecast accuracy**: forecast vs actual error over time (national only, since regions have no `actual`). The API history already returns both values for past periods, so the backfill gives enough data straight away. Measures: mean absolute error (gCO2/kWh), bias (over or under forecasting), and share of periods within +/-10%.

**Stretch (needs stored history, computed in SQL from the `readings` and `national_intensity` tables; not implemented unless the MVP is finished early)**

- **Cleanest / dirtiest window in the next 48h**: "best time to use electricity". Plain-language and useful for editorial users. Needs a live forecast call rather than stored history (dropped from the MVP on 2026-11-26).
- **Time-of-day profile**: average intensity by hour, split weekday/weekend.
- **Volatility**: spread (standard deviation) of intensity per day or region.
- **Index distribution**: share of time spent in each band (very low to very high).
- **Rank movement**: how a region's tier changed week on week.
- **Emissions contribution by fuel**: fuel share x intensity factor, to show which fuels drive the number (needs the fuel-name mapping above).

## Visualisations

There are 3 areas of data: intensity, statistics (time comparison) and generation mix. Each chart below is tied to a metric above, and every chart needs a text or table alternative for accessibility.

### National dashboard (`/`)

| Visual                                | Metric                                                                                                                  | Chart type                                       |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| "Now" card                            | Current intensity, index badge, vs 30-day average                                                                       | Big number, labelled badge, small delta          |
| Fuel mix now                          | Renewable / low-carbon / fossil %                                                                                       | Stacked bar or donut with labels                 |
| (Stretch) Next 48h                    | Forecast intensity, cleanest and dirtiest window highlighted                                                            | Line chart with highlighted band (cut from MVP)  |
| Last 24h                              | Actual vs forecast intensity, with forecast accuracy summary (mean error, bias, share within +/-10%) in its own widget beside "now" and the fuel mix (moved out of the chart's card header in the restyle, so the top row holds three widgets and more fits on one screen) | Two-line chart (solid actual, dashed forecast)   |
| (Stretch) Fuel mix over time          | National fuel shares over the last day or week                                                                          | Stacked area chart (cut from MVP, time is short) |
| (Stretch) Forecast accuracy over time | Forecast vs actual error over time                                                                                      | Line of error                                    |

### Regions (`/regions`, `/regions/[id]`)

| Visual                                      | Metric                                       | Chart type                                                                               |
| ------------------------------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Regions table                               | Average forecast intensity, index, tier      | Sortable, filterable table with tier badges and index meters                             |
| Preview panel (side panel beside the table) | One region's forecast and fuel mix           | Sparkline over the selected period plus small stacked bar, with a "Full detail for London" link to `/regions/[id]` |
| Region detail                               | Forecast intensity over the selected period, fuel mix now | Line chart (forecast only, regions have no actual) plus small stacked bar |
| (Stretch) Region fuel mix over time         | One region's fuel shares over the selected period | Stacked area chart (cut from MVP, needs a new query) |
| Region gap                                  | Cleanest vs dirtiest region over the period  | Summary tile                                                                             |
| (Stretch) Map                               | Forecast intensity by region                 | Choropleth                                                                               |

Statistics over time (averages, ranges) are drawn from the data stored in Postgres, not just the API's `/stats` endpoint.

### UI decisions

- **Regions layout:** master-detail. On desktop the table is on the left (about 60%), and on the right the region gap widget sits above a sticky preview panel, so clicking down the table updates the preview without scrolling. On narrow screens they stack: gap widget, table, then the panel. No drawer or modal (avoids focus-trap work), and no hover-only previews (not accessible on touch or keyboard).
- **Selection** is a link on each row's region name (keyboard reachable) to `?region=13`, so it can be shared. **A link, not a button (decided 2026-11-26):** choosing a region changes the URL, which is navigation, and a link works before JavaScript loads, like the filter links. `aria-current="true"` marks the selected row. A status line in the preview panel announces the selected region (not the whole panel).
- **Tier period** defaults to the last 24 hours, with a period control (24h / 7 days / 30 days) in a filter row above the table, synced to the URL.
- **Index** is shown as a word plus a 5-step meter, not by colour. **Tiers** use an icon, a label and a colour (never colour alone). Fuel mix is shown as four groups (renewable, nuclear, gas, imports), not nine fuels.
- **Charts** use a single y-axis starting at 0. Hovering a chart shows a text readout above it (time, value, index band) rather than a floating tooltip. **Keyboard access to the readout (decided 2026-11-24):** a real `<input type="range">` under the chart, one step per period, labelled "Select a time to read its values". The browser gives arrow-key, Home and End support, and screen readers announce the readout through `aria-valuetext`. Pointer and touch on the chart move the same selection, and the newest period shows until one is chosen. This was chosen over arrow-key handling on the chart itself because it needs no custom key code or ARIA.
