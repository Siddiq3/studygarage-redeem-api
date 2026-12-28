// StudyGarage Daily Challenge: weekly class leaderboard and "students played today", on Cloudflare Workers + D1.
//
// POST {board, classValue, day, points, deviceId, nickname?, week?}
//   One score per device per challenge day. A new day is accepted only on its own date (India time, by this
//   server's clock). The first score is kept in `plays`, so replaying a day never adds points. A later POST with
//   a nickname only joins the weekly board with that kept score, once. Points are capped at the day's question
//   count, read from QuizData on GitHub, and a date that isn't a challenge day of that class is refused.
//   No nickname = counted in "played today", not on the board.
// GET ?board=&classValue=[&deviceId=]
//   Top 50 of this week with shared ranks, today's played count, and with deviceId the caller's rank.
//   Device ids are never returned.
// Privacy (students are minors): only a nickname the student types (3-15 letters, checked against a small
// bad-word list) and a random id made by the app. No phone, email or full name.
//
// Free-plan budget (100k requests, 5M rows read, 100k rows written a day): the public board is a stored
// snapshot rebuilt at most every 2 minutes per class (about 150 rows read), a rank is worked out from a small
// points histogram, a POST writes a handful of rows, and a daily cron deletes rows older than 3 weeks.
// ponytail: a student can make many random deviceIds; each still needs a real day played on its date and at
// most that day's question count, so the gain is small. Add a sign-in if it ever matters.

const BOARDS = ["andhra-pradesh", "telangana", "karnataka"];
const CLASS = /^(6|7|8|9|10)thclass$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DEVICE = /^[A-Za-z0-9_-]{16,64}$/;
const NICKNAME = /^[A-Za-z]{3,15}$/;
const TOP = 50;
const SNAPSHOT_MS = 2 * 60 * 1000;
const KEEP_DAYS = 21;
const QUIZDATA = "https://raw.githubusercontent.com/Siddiq3/QuizData/main/quizdata";

// Substring anywhere in the nickname, then whole-nickname matches for short words that occur inside real names.
// Keep in step with nicknameProblem in the app (src/features/challenge/challengeLogic.js).
const BAD_PARTS = ["fuck", "shit", "bitch", "bastard", "slut", "whore", "sex", "porn", "nude", "boob", "penis", "vagina",
  "chutiy", "madarchod", "behenchod", "bhenchod", "bhosd", "lanja", "dengu", "modda", "studygarage", "admin", "official"];
const BAD_NAMES = ["ass", "arse", "dick", "cock", "cunt", "gandu", "randi", "puku", "kutta", "kamina", "kaminey", "idiot",
  "stupid", "loser", "moderator", "teacher", "principal"];

export const isCleanNickname = (name) => {
  const lower = name.toLowerCase();
  return !BAD_PARTS.some((w) => lower.includes(w)) && !BAD_NAMES.includes(lower);
};

// "2026-12-28" in India, the date students see on their phones.
export const indiaToday = (now = Date.now()) => new Date(now + 330 * 60 * 1000).toISOString().slice(0, 10);

// ISO week of a date, e.g. "2026-12-28" -> "2026-W53". Weeks start on Monday.
export const isoWeek = (day) => {
  const d = new Date(`${day}T00:00:00Z`);
  const weekday = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - weekday);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return `${d.getUTCFullYear()}-W${String(Math.ceil(((d - yearStart) / 86400000 + 1) / 7)).padStart(2, "0")}`;
};

const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

const readAudience = (board, classValue) => {
  const b = typeof board === "string" ? board.trim().toLowerCase() : "";
  const c = typeof classValue === "string" ? classValue.trim().toLowerCase().replace(/\s+/g, "") : "";
  return BOARDS.includes(b) && CLASS.test(c) ? { board: b, cls: c } : null;
};

const isQuestion = (q) => q && typeof q.question === "string" && typeof q.correct_answer === "string" && Array.isArray(q.incorrect_answers);

// Number of questions in the class's challenge set for this day, or 0 when that day has no set.
// The class's challenge.json may chain later challenges with "next" (FA-3, then SSC 2027).
async function questionCount(env, board, cls, day) {
  const row = await env.DB.prepare("SELECT count, checked_at FROM qcount WHERE board = ? AND cls = ? AND day = ?")
    .bind(board, cls, day).first();
  if (row && (row.count > 0 || Date.now() - row.checked_at < 3600 * 1000)) return row.count;

  const base = `${env.QUIZDATA_BASE_URL || QUIZDATA}/${board}/${cls}`;
  const response = await fetch(`${base}/challenge.json`, { cf: { cacheTtl: 300 } });
  if (!response.ok && response.status !== 404) throw new Error(`QuizData returned ${response.status}`);
  let config = response.ok ? await response.json() : null;
  let count = 0;
  for (let hops = 0; config && hops < 5 && !count; hops += 1, config = config.next) {
    const entry = Array.isArray(config.days) ? config.days.find((d) => d?.date === day) : null;
    if (!entry || typeof config.folder !== "string" || typeof entry.file !== "string") continue;
    const set = await fetch(`${base}/${config.folder}/${entry.file}`, { cf: { cacheTtl: 300 } });
    if (!set.ok) throw new Error(`QuizData returned ${set.status}`);
    const rows = (await set.json())?.results;
    count = Array.isArray(rows) ? rows.filter(isQuestion).length : 0;
  }
  await env.DB.prepare(
    "INSERT INTO qcount (board, cls, day, count, checked_at) VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT (board, cls, day) DO UPDATE SET count = excluded.count, checked_at = excluded.checked_at"
  ).bind(board, cls, day, count, Date.now()).run();
  return count;
}

// Rank shared by equal scores: 1 + the number of devices with more points.
const rankFromHist = (hist, points) => 1 + hist.reduce((sum, [p, n]) => (p > points ? sum + n : sum), 0);

async function myPoints(env, board, cls, week, deviceId) {
  const row = await env.DB.prepare("SELECT points FROM weekly WHERE board = ? AND cls = ? AND week = ? AND device_id = ?")
    .bind(board, cls, week, deviceId).first();
  return row ? row.points : null;
}

async function submit(env, body) {
  const audience = readAudience(body?.board, body?.classValue);
  const { day, deviceId, nickname, week, points } = body || {};
  if (!audience || typeof day !== "string" || !DAY.test(day) || typeof deviceId !== "string" || !DEVICE.test(deviceId) ||
      !Number.isInteger(points) || points < 0 || points > 1000 ||
      (nickname !== undefined && nickname !== null && (typeof nickname !== "string" || !NICKNAME.test(nickname))) ||
      (week !== undefined && week !== isoWeek(day))) {
    return json(400, { ok: false, error: "invalid" });
  }
  if (nickname && !isCleanNickname(nickname)) return json(400, { ok: false, error: "nickname" });

  const { board, cls } = audience;
  const today = indiaToday();
  if (day > today || isoWeek(day) !== isoWeek(today)) return json(409, { ok: false, error: "notThisWeek" });
  const count = await questionCount(env, board, cls, day);
  if (!count) return json(400, { ok: false, error: "noChallenge" });

  let counted = false;
  if (day === today) {
    const insert = await env.DB.prepare("INSERT INTO plays (board, cls, day, device_id, points) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING")
      .bind(board, cls, day, deviceId, Math.min(points, count)).run();
    counted = insert.meta.changes === 1;
    if (counted) {
      await env.DB.prepare("INSERT INTO daily (board, cls, day, played) VALUES (?, ?, ?, 1) ON CONFLICT (board, cls, day) DO UPDATE SET played = played + 1")
        .bind(board, cls, day).run();
    }
  }
  // An earlier day of this week can only join the board with the score sent on its own date.
  const play = await env.DB.prepare("SELECT points, joined FROM plays WHERE board = ? AND cls = ? AND day = ? AND device_id = ?")
    .bind(board, cls, day, deviceId).first();
  if (!play) return json(409, { ok: false, error: "late" });

  const wk = isoWeek(day);
  let joined = false;
  let me = null;
  if (nickname) {
    const take = await env.DB.prepare("UPDATE plays SET joined = 1 WHERE board = ? AND cls = ? AND day = ? AND device_id = ? AND joined = 0")
      .bind(board, cls, day, deviceId).run();
    joined = take.meta.changes === 1;
    const before = await myPoints(env, board, cls, wk, deviceId);
    const after = (before ?? 0) + (joined ? play.points : 0);
    const steps = [
      env.DB.prepare(
        "INSERT INTO weekly (board, cls, week, device_id, nickname, points) VALUES (?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT (board, cls, week, device_id) DO UPDATE SET nickname = excluded.nickname, points = excluded.points"
      ).bind(board, cls, wk, deviceId, nickname, after),
    ];
    if (before !== after || before === null) {
      if (before !== null) {
        steps.push(env.DB.prepare("UPDATE hist SET n = n - 1 WHERE board = ? AND cls = ? AND week = ? AND points = ?").bind(board, cls, wk, before));
      }
      steps.push(
        env.DB.prepare("INSERT INTO hist (board, cls, week, points, n) VALUES (?, ?, ?, ?, 1) ON CONFLICT (board, cls, week, points) DO UPDATE SET n = n + 1")
          .bind(board, cls, wk, after)
      );
    }
    await env.DB.batch(steps);
    const { results } = await env.DB.prepare("SELECT points, n FROM hist WHERE board = ? AND cls = ? AND week = ? AND n > 0")
      .bind(board, cls, wk).all();
    me = { rank: rankFromHist(results.map((r) => [r.points, r.n]), after), points: after };
  }
  return json(200, { ok: true, counted, joined, points: play.points, me });
}

// The public board of a class. Kept in this isolate's memory for 30 s and in D1 for 2 minutes.
const memory = new Map();
async function snapshot(env, board, cls) {
  const key = `${board}:${cls}`;
  const today = indiaToday();
  const fresh = (s) => s && s.today === today && Date.now() - s.madeAt < SNAPSHOT_MS;
  const inMemory = memory.get(key);
  if (fresh(inMemory) && Date.now() - inMemory.seenAt < 30 * 1000) return inMemory;

  const stored = await env.DB.prepare("SELECT body FROM snapshot WHERE board = ? AND cls = ?").bind(board, cls).first();
  let snap = stored ? JSON.parse(stored.body) : null;
  if (!fresh(snap)) {
    const week = isoWeek(today);
    const [top, hist, daily] = await env.DB.batch([
      env.DB.prepare("SELECT device_id, nickname, points FROM weekly WHERE board = ? AND cls = ? AND week = ? ORDER BY points DESC, nickname LIMIT ?")
        .bind(board, cls, week, TOP),
      env.DB.prepare("SELECT points, n FROM hist WHERE board = ? AND cls = ? AND week = ? AND n > 0").bind(board, cls, week),
      env.DB.prepare("SELECT played FROM daily WHERE board = ? AND cls = ? AND day = ?").bind(board, cls, today),
    ]);
    let rank = 0;
    snap = {
      week,
      today,
      madeAt: Date.now(),
      playedToday: daily.results[0]?.played || 0,
      players: hist.results.reduce((sum, r) => sum + r.n, 0),
      hist: hist.results.map((r) => [r.points, r.n]),
      top: top.results.map((r, i, all) => {
        if (i === 0 || r.points !== all[i - 1].points) rank = i + 1;
        return { rank, nickname: r.nickname, points: r.points, d: r.device_id };
      }),
    };
    await env.DB.prepare("INSERT INTO snapshot (board, cls, body, made_at) VALUES (?, ?, ?, ?) ON CONFLICT (board, cls) DO UPDATE SET body = excluded.body, made_at = excluded.made_at")
      .bind(board, cls, JSON.stringify(snap), snap.madeAt).run();
  }
  memory.set(key, { ...snap, seenAt: Date.now() });
  return snap;
}

async function readBoard(env, url) {
  const audience = readAudience(url.searchParams.get("board"), url.searchParams.get("classValue"));
  const deviceId = url.searchParams.get("deviceId");
  if (!audience || (deviceId !== null && !DEVICE.test(deviceId))) return json(400, { ok: false, error: "invalid" });
  const snap = await snapshot(env, audience.board, audience.cls);
  const reply = {
    ok: true,
    week: snap.week,
    today: snap.today,
    playedToday: snap.playedToday,
    players: snap.players,
    top: snap.top.map(({ d, ...row }) => (deviceId && d === deviceId ? { ...row, me: true } : row)),
  };
  if (deviceId) {
    const points = await myPoints(env, audience.board, audience.cls, snap.week, deviceId);
    reply.me = points === null ? null : { rank: rankFromHist(snap.hist, points), points };
  }
  return json(200, reply, { "Cache-Control": deviceId ? "private, no-store" : "public, max-age=60" });
}

// true when this IP has made too many requests of this kind this minute (Workers rate limiting binding).
async function overLimit(env, request) {
  const limiter = request.method === "POST" ? env.LIMIT_POST : env.LIMIT_GET;
  if (!limiter) return false;
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const { success } = await limiter.limit({ key: ip });
  return !success;
}

// Deletes what is no longer shown: plays and weekly boards older than 3 weeks, counts older than 3 days.
export async function cleanup(env, now = Date.now()) {
  const today = indiaToday(now);
  const oldDay = addDays(today, -KEEP_DAYS);
  const oldWeek = isoWeek(oldDay);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM plays WHERE day < ?").bind(oldDay),
    env.DB.prepare("DELETE FROM weekly WHERE week < ?").bind(oldWeek),
    env.DB.prepare("DELETE FROM hist WHERE week < ? OR n <= 0").bind(oldWeek),
    env.DB.prepare("DELETE FROM daily WHERE day < ?").bind(addDays(today, -3)),
    env.DB.prepare("DELETE FROM qcount WHERE day < ?").bind(addDays(today, -3)),
  ]);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== "/" && url.pathname !== "/leaderboard") return json(404, { ok: false });
    try {
      if (request.method !== "GET" && request.method !== "POST") return json(405, { ok: false });
      if (await overLimit(env, request)) return json(429, { ok: false, error: "slowDown" });
      if (request.method === "GET") return await readBoard(env, url);
      const body = await request.json().catch(() => null);
      return await submit(env, body && typeof body === "object" ? body : {});
    } catch (error) {
      console.error("leaderboard failed:", error.message);
      return json(500, { ok: false });
    }
  },
  async scheduled(_event, env) {
    await cleanup(env);
  },
};
