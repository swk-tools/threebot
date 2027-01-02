# Usage-stats collector

A Cloudflare Worker that receives Threebot's opt-in usage pings at `https://stats.swk.tools` and counts visits to the threebot.dev website at `https://events.swk.tools` ([PRIVACY.md](../PRIVACY.md) covers both). Each hostname has its own D1 database, and neither reads the other's. Deployed by hand, not by CI.

On `stats.swk.tools`:

- `POST /v1/ping`: validates the ping against schema 1 ([`src/schema.ts`](src/schema.ts)), rebuilds it from known fields only, and stores one ping per install ID per UTC day (later ones get `429`). It reads no IP address, user agent or other header, and `observability` is off in `wrangler.toml` so Cloudflare keeps no request logs for it.
- `GET /v1/stats?days=30`: installs per day, installs by version, installs by OS (`installsByOs`), installs by install type (`installsByInstallType`), and tokens by model per day. Needs `Authorization: Bearer <STATS_TOKEN>`; without the secret set it answers 404.
- `GET /v1/public`: the public aggregate that [threebot.dev/stats/](https://threebot.dev/stats/) shows. No token needed; answers with `cache-control: public, max-age=900` and `access-control-allow-origin: https://threebot.dev`. The site's deploy (`.github/workflows/landing.yml`, every 4 hours) copies it to `https://threebot.dev/stats/data.json`, so browsers never call the collector. It publishes only:
  - `days`: for each UTC day of the last 90, `tokens` (input + output) and `output` summed, and `turns` rounded up to the next 10, per AI lab: `Anthropic`, `OpenAI`, `Google`, `Z.ai (GLM)`, `DeepSeek` and `xAI / Other` (every other model). Model ids are grouped server-side by `labOf` in [`src/worker.ts`](src/worker.ts). A day that fewer than 3 installs (`PUBLIC_MIN_INSTALLS`) reported usage for is left out; rows with no turns or tokens don't count. The threshold is per day, not per lab, so a lab's total on a day can come from a single install.
  - `platformMonths`: for each of the last 3 calendar months (UTC), the share of installs on macOS, Linux and Windows and on x64 and arm64, to the nearest 10% and adding up to 100. Other systems are left out of both. It adds up the daily installs of the days with at least 3 installs on those systems, and a month needs 14 such days (`PLATFORM_MIN_DAYS`). `platformDays` is always empty; the site's deploy still checks that it is there.
  - Never install IDs, install counts, model ids or versions. The day and the month in progress are left out, so two snapshots can't be subtracted to isolate one ping.
  - The platform shares are this coarse, and fixed once a month, so that the number of installs can't be worked out from them. The daily totals are exact on purpose, so they still give a rough idea of how many people take part.
- [`queries.sql`](queries.sql): the same and more for `wrangler d1 execute`.

On `events.swk.tools` ([`src/site-counts.ts`](src/site-counts.ts)):

- `POST /v1/count`: adds one to the day's total for an `{event, page, source}` triple from [`count.js`](../web/public/welcome/img/count.js), each a value from a fixed list. It accepts only `https://threebot.dev` as the origin, and it stores nothing when the browser sends Do Not Track or Global Privacy Control. No single visit is recorded ([`site-counts.sql`](site-counts.sql)).
- `GET /health`: answers 204.

## Deploy

```sh
cd telemetry
npx wrangler login
npx wrangler d1 create threebot-telemetry          # put the database_id in wrangler.toml
npx wrangler d1 execute threebot-telemetry --remote --file schema.sql
npx wrangler d1 create threebot-site-counts        # the same, for the COUNTS binding
npx wrangler d1 execute threebot-site-counts --remote --file site-counts.sql
npx wrangler secret put STATS_TOKEN                # any long random string
npx wrangler deploy                                # prints https://threebot-telemetry.<account>.workers.dev
```

### Upgrading an existing D1 database

Before deploying the `installType` collector update onto an existing D1 database, add the nullable column first:

```sh
cd telemetry
npx wrangler d1 execute threebot-telemetry --remote --command "ALTER TABLE pings ADD COLUMN install_type TEXT;"
npx wrangler deploy
```

To use your own domain, change the routes in `wrangler.toml` (for example `routes = [{ pattern = "stats.example.com", custom_domain = true }]`). The visit counter only answers on `events.swk.tools`, so leave out that route and the `COUNTS` database.

Then set `TELEMETRY_ENDPOINT` in [`server/telemetry.mts`](../server/telemetry.mts) to `https://<host>/v1/ping` and release. Until it is set, Threebot sends nothing even when a user turns stats on. To try a collector without a release, run a gateway with `THREEBOT_TELEMETRY_URL=https://<host>/v1/ping`.

Retention: a daily Cron Trigger (`scheduled` in `src/worker.ts`) deletes rows older than 400 days. The two `DELETE` statements at the end of `queries.sql` do the same by hand.

## Test

`npm run check` at the repo root runs `test/worker.test.ts` (validation, the Worker against the real `schema.sql` on `node:sqlite`, the stats and public endpoints, the visit counter and every query in `queries.sql`) and type-checks the Worker.
