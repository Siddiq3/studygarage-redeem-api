# StudyGarage leaderboard (Cloudflare Workers + D1)

Weekly class leaderboard and "students played today" for the app's Daily Challenge. It runs on Cloudflare's
free plan, separate from the Vercel redeem API. What is stored: board, class, day, score, a random id made by
the app, and a nickname only if the student typed one. No name, phone or email.

## Set up once (on your computer, from this folder)

```sh
cd leaderboard-worker
npx wrangler login                                   # opens Cloudflare in the browser
npx wrangler d1 create studygarage-leaderboard       # prints a database_id
# paste that database_id into wrangler.toml
npx wrangler d1 migrations apply studygarage-leaderboard --remote
npx wrangler deploy                                  # prints https://studygarage-leaderboard.<your-subdomain>.workers.dev
```

Then in the app's `.env` set `EXPO_PUBLIC_LEADERBOARD_URL` to that address with `/leaderboard` at the end, and
build. Without it the app hides the leaderboard, the nickname prompt and the played-today line.

Quick check after deploying (should print `{"ok":true,...}`):

```sh
curl "https://studygarage-leaderboard.<your-subdomain>.workers.dev/leaderboard?board=andhra-pradesh&classValue=10thclass"
```

## Change it later

- Code: `src/index.js`, then `npx wrangler deploy`.
- Tables: add a new file in `migrations/`, then `npx wrangler d1 migrations apply studygarage-leaderboard --remote`.
- Check: `node test/leaderboard.test.mjs` (runs the real SQL on Node's built-in SQLite, no account needed; Node 22.13+).

## Free-plan budget

100,000 requests, 5 million rows read and 100,000 rows written a day. A score send writes a handful of rows; the
public board is a snapshot rebuilt at most every 2 minutes per class; the app keeps the board on the phone for
15 minutes on the home card. Watch Workers & Pages > studygarage-leaderboard > Metrics and D1 > Metrics in the
Cloudflare dashboard during the first busy days.
