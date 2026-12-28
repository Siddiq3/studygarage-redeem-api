// Weekly class leaderboard and "students played today" for the StudyGarage Daily Challenge.
//
// POST {board, classValue, day, points, deviceId, nickname?, week?}
//   One score per device per challenge day. A new day is accepted only on its own date (India time, by this
//   server's clock). Replaying a day never adds points: the first score is kept in a flag key, and a later POST
//   with a nickname only joins the board with that kept score. Points are capped at the day's question count,
//   read from QuizData on GitHub, and a day that isn't in the class's challenge.json is refused.
//   No nickname = the play is counted in "played today" but the device is not on the leaderboard.
// GET ?board=&classValue=[&deviceId=]
//   Top 50 for this week with shared ranks, today's played count, and with deviceId the caller's rank.
//   Without deviceId the reply is the same for everyone, so Vercel's CDN may cache it for a minute.
//
// Privacy (students are minors): only a nickname the student types (3-15 letters, checked against a small
// bad-word list) and a random id made by the app. No phone, email or full name. deviceIds are never returned.
// Storage: Upstash Redis from the Vercel Marketplace (KV_REST_API_URL and KV_REST_API_TOKEN), like nmms-count.js.
//   lb:<board>:<class>:<isoWeek>          sorted set deviceId -> points, kept 21 days
//   lbn:<board>:<class>:<isoWeek>         hash deviceId -> nickname, kept 21 days
//   lbd:<board>:<class>:<day>:<deviceId>  first score of that day (flag), kept 21 days
//   lbj:<board>:<class>:<day>:<deviceId>  set once the day's score is on the board, kept 21 days
//   played:<board>:<class>:<day>          devices that finished that day, kept 3 days
//   lbq:<board>:<class>:<day>             question count of that day (cache), 2 days; 0 = not a challenge day
//   lbrl:<ip>:<minute>                    requests per IP per minute
// ponytail: a student can make many random deviceIds to add more entries; each still needs a real day played
// on its date and at most the day's question count, so the gain is small. Raise it with a sign-in if it matters.
const BOARDS = ["andhra-pradesh", "telangana", "karnataka"];
const CLASS = /^(6|7|8|9|10)thclass$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DEVICE = /^[A-Za-z0-9_-]{16,64}$/;
const NICKNAME = /^[A-Za-z]{3,15}$/;
const KEEP = 21 * 24 * 60 * 60;
const TOP = 50;
const LIMITS = { POST: 30, GET: 120 };   // requests per IP per minute; mobile networks share IPs, so kept generous
const QUIZDATA = () => process.env.QUIZDATA_BASE_URL || "https://raw.githubusercontent.com/Siddiq3/QuizData/main/quizdata";

// Substring anywhere in the nickname, then whole-nickname matches for short words that occur inside real names.
const BAD_PARTS = ["fuck", "shit", "bitch", "bastard", "slut", "whore", "sex", "porn", "nude", "boob", "penis", "vagina",
  "chutiy", "madarchod", "behenchod", "bhenchod", "bhosd", "lanja", "dengu", "modda", "studygarage", "admin", "official"];
const BAD_NAMES = ["ass", "arse", "dick", "cock", "cunt", "gandu", "randi", "puku", "kutta", "kamina", "kaminey", "idiot",
  "stupid", "loser", "moderator", "teacher", "principal"];

const isCleanNickname = (name) => {
  const lower = name.toLowerCase();
  return !BAD_PARTS.some((w) => lower.includes(w)) && !BAD_NAMES.includes(lower);
};

// "2026-12-28" in India, the date students see on their phones.
const indiaToday = (now = Date.now()) => new Date(now + 330 * 60 * 1000).toISOString().slice(0, 10);

// ISO week of a date, e.g. "2026-12-28" -> "2026-W53". Weeks start on Monday.
const isoWeek = (day) => {
  const d = new Date(`${day}T00:00:00Z`);
  const weekday = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - weekday);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
};

const redisConfig = () => {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error("Leaderboard storage is not configured");
  return { url, token };
};

// Several commands in one request; returns their results in order.
const redis = async (...commands) => {
  const { url, token } = redisConfig();
  const response = await fetch(`${url}/pipeline`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(commands),
  });
  if (!response.ok) throw new Error(`Leaderboard storage returned ${response.status}`);
  const replies = await response.json();
  return replies.map((reply) => {
    if (reply.error) throw new Error(`Leaderboard storage: ${reply.error}`);
    return reply.result;
  });
};

const clientIp = (req) =>
  String(req.headers?.["x-forwarded-for"] || req.headers?.["x-real-ip"] || "unknown").split(",")[0].trim().slice(0, 64);

// true when this IP has made too many requests of this kind in the current minute.
const overLimit = async (req) => {
  const key = `lbrl:${req.method}:${clientIp(req)}:${Math.floor(Date.now() / 60000)}`;
  const [count] = await redis(["INCR", key], ["EXPIRE", key, 120]);
  return count > LIMITS[req.method];
};

const isQuestion = (q) => q && typeof q.question === "string" && typeof q.correct_answer === "string" && Array.isArray(q.incorrect_answers);

// Number of questions in the class's challenge set for this day, or 0 when that day has no set.
// The class's challenge.json may chain later challenges with "next" (FA-3, then SSC 2027).
const questionCount = async (board, cls, day) => {
  const key = `lbq:${board}:${cls}:${day}`;
  const [cached] = await redis(["GET", key]);
  if (cached !== null && cached !== undefined) return Number(cached);

  const base = `${QUIZDATA()}/${board}/${cls}`;
  const response = await fetch(`${base}/challenge.json`, { cache: "no-store" });
  if (!response.ok && response.status !== 404) throw new Error(`QuizData returned ${response.status}`);
  let config = response.ok ? await response.json() : null;
  let count = 0;
  for (let hops = 0; config && hops < 5 && !count; hops += 1, config = config.next) {
    const entry = Array.isArray(config.days) ? config.days.find((d) => d?.date === day) : null;
    if (!entry || typeof config.folder !== "string" || typeof entry.file !== "string") continue;
    const set = await fetch(`${base}/${config.folder}/${entry.file}`, { cache: "no-store" });
    if (!set.ok) throw new Error(`QuizData returned ${set.status}`);
    const rows = (await set.json())?.results;
    count = Array.isArray(rows) ? rows.filter(isQuestion).length : 0;
  }
  await redis(["SET", key, count, "EX", count ? 2 * 24 * 3600 : 3600]);
  return count;
};

const readAudience = (source) => {
  const board = typeof source?.board === "string" ? source.board.trim().toLowerCase() : "";
  const cls = typeof source?.classValue === "string" ? source.classValue.trim().toLowerCase().replace(/\s+/g, "") : "";
  return BOARDS.includes(board) && CLASS.test(cls) ? { board, cls } : null;
};

// Rank shared by equal scores: 1 + the number of devices with more points.
const rankOf = async (lbKey, deviceId) => {
  const [score] = await redis(["ZSCORE", lbKey, deviceId]);
  if (score === null || score === undefined) return null;
  const [higher] = await redis(["ZCOUNT", lbKey, `(${score}`, "+inf"]);
  return { rank: Number(higher) + 1, points: Number(score) };
};

async function submit(req, res) {
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const audience = readAudience(body);
  const { day, deviceId, nickname, week } = body;
  const points = body.points;
  if (!audience || typeof day !== "string" || !DAY.test(day) || typeof deviceId !== "string" || !DEVICE.test(deviceId) ||
      !Number.isInteger(points) || points < 0 || points > 1000 ||
      (nickname !== undefined && nickname !== null && (typeof nickname !== "string" || !NICKNAME.test(nickname))) ||
      (week !== undefined && week !== isoWeek(day))) {
    return res.status(400).json({ ok: false, error: "invalid" });
  }
  if (nickname && !isCleanNickname(nickname)) return res.status(400).json({ ok: false, error: "nickname" });

  const { board, cls } = audience;
  const today = indiaToday();
  if (day > today || isoWeek(day) !== isoWeek(today)) return res.status(409).json({ ok: false, error: "notThisWeek" });
  const count = await questionCount(board, cls, day);
  if (!count) return res.status(400).json({ ok: false, error: "noChallenge" });

  const flagKey = `lbd:${board}:${cls}:${day}:${deviceId}`;
  let counted = false;
  let kept;
  if (day === today) {
    const capped = Math.min(points, count);
    const [set, existing] = await redis(["SET", flagKey, capped, "NX", "EX", KEEP], ["GET", flagKey]);
    counted = set === "OK";
    kept = Number(existing);
    if (counted) {
      const playedKey = `played:${board}:${cls}:${day}`;
      await redis(["INCR", playedKey], ["EXPIRE", playedKey, 3 * 24 * 3600]);
    }
  } else {
    // An earlier day of this week can only join the board with the score sent on its own date.
    const [existing] = await redis(["GET", flagKey]);
    if (existing === null || existing === undefined) return res.status(409).json({ ok: false, error: "late" });
    kept = Number(existing);
  }

  const lbKey = `lb:${board}:${cls}:${isoWeek(day)}`;
  let joined = false;
  if (nickname) {
    const namesKey = `lbn:${board}:${cls}:${isoWeek(day)}`;
    const joinKey = `lbj:${board}:${cls}:${day}:${deviceId}`;
    const [join] = await redis(["SET", joinKey, 1, "NX", "EX", KEEP], ["HSET", namesKey, deviceId, nickname], ["EXPIRE", namesKey, KEEP]);
    joined = join === "OK";
    if (joined) await redis(["ZINCRBY", lbKey, kept, deviceId], ["EXPIRE", lbKey, KEEP]);
  }
  const me = nickname ? await rankOf(lbKey, deviceId) : null;
  return res.status(200).json({ ok: true, counted, joined, points: kept, me });
}

async function board(req, res) {
  const audience = readAudience(req.query);
  const deviceId = req.query?.deviceId;
  if (!audience || (deviceId !== undefined && (typeof deviceId !== "string" || !DEVICE.test(deviceId)))) {
    return res.status(400).json({ ok: false, error: "invalid" });
  }
  const { board: b, cls } = audience;
  const today = indiaToday();
  const week = isoWeek(today);
  const lbKey = `lb:${b}:${cls}:${week}`;
  const [flat, played, players] = await redis(
    ["ZREVRANGE", lbKey, 0, TOP - 1, "WITHSCORES"],
    ["GET", `played:${b}:${cls}:${today}`],
    ["ZCARD", lbKey]
  );
  const ids = [];
  const scores = [];
  for (let i = 0; i < (flat || []).length; i += 2) {
    ids.push(flat[i]);
    scores.push(Number(flat[i + 1]));
  }
  const [names] = ids.length ? await redis(["HMGET", `lbn:${b}:${cls}:${week}`, ...ids]) : [[]];
  let rank = 0;
  const top = ids.map((id, i) => {
    if (i === 0 || scores[i] !== scores[i - 1]) rank = i + 1;
    const row = { rank, nickname: names?.[i] || "Student", points: scores[i] };
    if (deviceId && id === deviceId) row.me = true;
    return row;
  });
  const me = deviceId ? await rankOf(lbKey, deviceId) : undefined;

  res.setHeader("Cache-Control", deviceId ? "private, no-store" : "public, s-maxage=60, stale-while-revalidate=120");
  const reply = { ok: true, week, today, playedToday: Number(played) || 0, players: Number(players) || 0, top };
  if (deviceId) reply.me = me;
  return res.status(200).json(reply);
}

module.exports = async function handler(req, res) {
  try {
    if (req.method !== "GET" && req.method !== "POST") return res.status(405).json({ ok: false });
    if (await overLimit(req)) return res.status(429).json({ ok: false, error: "slowDown" });
    return req.method === "POST" ? await submit(req, res) : await board(req, res);
  } catch (error) {
    console.error("leaderboard failed:", error.message);
    return res.status(500).json({ ok: false });
  }
};

module.exports.isoWeek = isoWeek;
module.exports.indiaToday = indiaToday;
module.exports.isCleanNickname = isCleanNickname;
