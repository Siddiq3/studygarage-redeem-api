// Run: node test/leaderboard.test.js   Uses a fake Redis and a fake QuizData, so nothing is saved anywhere.
const assert = require("node:assert/strict");
const handler = require("../api/leaderboard.js");
const { isoWeek, indiaToday, isCleanNickname } = handler;

process.env.KV_REST_API_URL = "https://fake-redis";
process.env.KV_REST_API_TOKEN = "t";
process.env.QUIZDATA_BASE_URL = "https://fake-quizdata";

// --- A tiny Redis with just the commands the endpoint uses ---------------------------------------------------
let db = {};
let quizFetches = 0;
const run = ([cmd, key, ...a]) => {
  switch (cmd) {
    case "INCR": db[key] = String(Number(db[key] || 0) + 1); return Number(db[key]);
    case "EXPIRE": return 1;
    case "GET": return db[key] ?? null;
    case "SET": if (a.includes("NX") && key in db) return null; db[key] = String(a[0]); return "OK";
    case "HSET": (db[key] ||= {})[a[0]] = a[1]; return 1;
    case "HMGET": return a.map((f) => db[key]?.[f] ?? null);
    case "ZINCRBY": { const z = (db[key] ||= {}); z[a[1]] = (z[a[1]] || 0) + Number(a[0]); return String(z[a[1]]); }
    case "ZSCORE": return db[key]?.[a[0]] !== undefined ? String(db[key][a[0]]) : null;
    case "ZCARD": return Object.keys(db[key] || {}).length;
    case "ZCOUNT": { const min = Number(String(a[0]).replace("(", "")); return Object.values(db[key] || {}).filter((v) => v > min).length; }
    case "ZREVRANGE": {
      const rows = Object.entries(db[key] || {}).sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? 1 : -1)).slice(a[0], a[1] + 1);
      return rows.flatMap(([m, s]) => [m, String(s)]);
    }
    default: throw new Error(`fake redis: ${cmd}`);
  }
};

const challenge = {
  id: "fa3-2027", folder: "fa3", days: [{ date: "2026-12-28", file: "day-1.json" }, { date: "2026-12-29", file: "day-2.json" }],
  next: { id: "ssc-2027", folder: "ssc", days: [{ date: "2027-01-05", file: "day-1.json" }] },
};
const tenQuestions = { results: Array.from({ length: 10 }, (_, i) => ({ question: `q${i}`, correct_answer: "a", incorrect_answers: ["b", "c", "d"] })) };

global.fetch = async (url, init) => {
  if (url === "https://fake-redis/pipeline") {
    const commands = JSON.parse(init.body);
    return { ok: true, json: async () => commands.map((c) => ({ result: run(c) })) };
  }
  quizFetches += 1;
  if (url === "https://fake-quizdata/andhra-pradesh/9thclass/challenge.json") return { ok: true, json: async () => challenge };
  if (/\/andhra-pradesh\/9thclass\/(fa3|ssc)\/day-\d\.json$/.test(url)) return { ok: true, json: async () => tenQuestions };
  return { ok: false, status: 404, json: async () => null };
};

// India date is controlled by moving the clock.
const realNow = Date.now;
const at = (indiaIso) => { Date.now = () => new Date(`${indiaIso}+05:30`).getTime(); };

let ip = 1;
const call = async (method, data = {}, sameIp = false) => {
  const out = { headers: {} };
  const res = {
    status(code) { out.code = code; return this; },
    json(body) { out.data = body; return this; },
    setHeader(k, v) { out.headers[k] = v; },
  };
  const headers = { "x-forwarded-for": sameIp ? "9.9.9.9" : `10.0.0.${ip++}` };
  await handler(method === "GET" ? { method, query: data, headers } : { method, body: data, headers }, res);
  return out;
};

const A = "deviceAAAAAAAAAAAAAAAA";
const B = "deviceBBBBBBBBBBBBBBBB";
const C = "deviceCCCCCCCCCCCCCCCC";
const base = { board: "andhra-pradesh", classValue: "9thclass" };

(async () => {
  // Helpers
  assert.equal(isoWeek("2026-12-28"), "2026-W53");
  assert.equal(isoWeek("2027-01-03"), "2026-W53");
  assert.equal(isoWeek("2027-01-04"), "2027-W01");
  assert.equal(indiaToday(new Date("2026-12-28T19:00:00Z").getTime()), "2026-12-29"); // 00:30 in India
  assert.ok(isCleanNickname("Ravi"));
  assert.ok(isCleanNickname("Hassan"));               // "ass" alone is blocked, not inside names
  assert.ok(!isCleanNickname("ass"));
  assert.ok(!isCleanNickname("BigShitter"));

  at("2026-12-28T18:00:00");

  // A plays with a nickname: counted, on the board.
  let r = await call("POST", { ...base, day: "2026-12-28", week: "2026-W53", points: 8, deviceId: A, nickname: "Ravi" });
  assert.equal(r.code, 200);
  assert.deepEqual([r.data.counted, r.data.joined, r.data.points, r.data.me.rank], [true, true, 8, 1]);

  // Replaying the same day adds nothing, even with a higher score.
  r = await call("POST", { ...base, day: "2026-12-28", points: 10, deviceId: A, nickname: "Ravi" });
  assert.deepEqual([r.code, r.data.counted, r.data.joined, r.data.points, r.data.me.points], [200, false, false, 8, 8]);

  // Points are capped at the day's question count (10).
  r = await call("POST", { ...base, day: "2026-12-28", points: 999, deviceId: B, nickname: "Sita" });
  assert.equal(r.data.points, 10);
  assert.equal(r.data.me.rank, 1);

  // C plays without a nickname: counted in "played today", not on the board.
  r = await call("POST", { ...base, day: "2026-12-28", points: 8, deviceId: C });
  assert.deepEqual([r.data.counted, r.data.joined, r.data.me], [true, false, null]);

  // Public board: shared ranks, no device ids, cacheable.
  r = await call("GET", base);
  assert.equal(r.code, 200);
  assert.deepEqual(r.data.top, [{ rank: 1, nickname: "Sita", points: 10 }, { rank: 2, nickname: "Ravi", points: 8 }]);
  assert.equal(r.data.playedToday, 3);
  assert.equal(r.data.players, 2);
  assert.equal(r.data.me, undefined);
  assert.match(r.headers["Cache-Control"], /s-maxage/);
  assert.doesNotMatch(JSON.stringify(r.data), /device/);

  // C joins later with a nickname: uses the score kept from its first play, once.
  r = await call("POST", { ...base, day: "2026-12-28", points: 10, deviceId: C, nickname: "Kiran" });
  assert.deepEqual([r.data.counted, r.data.joined, r.data.points, r.data.me.rank], [false, true, 8, 2]); // tied with Ravi
  r = await call("GET", { ...base, deviceId: C });
  assert.deepEqual(r.data.me, { rank: 2, points: 8 });
  assert.deepEqual(r.data.top.map((t) => t.rank), [1, 2, 2]);
  assert.equal(r.data.top.filter((t) => t.me).length, 1);
  assert.equal(r.headers["Cache-Control"], "private, no-store");

  // Next day: A plays day 2, and the week total grows.
  at("2026-12-29T09:00:00");
  r = await call("POST", { ...base, day: "2026-12-29", points: 9, deviceId: A, nickname: "Ravi" });
  assert.deepEqual([r.data.me.points, r.data.me.rank], [17, 1]);

  // A day can't be started late: yesterday was never sent by a new device.
  const D = "deviceDDDDDDDDDDDDDDDD";
  r = await call("POST", { ...base, day: "2026-12-28", points: 10, deviceId: D, nickname: "Late" });
  assert.deepEqual([r.code, r.data.error], [409, "late"]);
  // A future day is refused too.
  r = await call("POST", { ...base, day: "2026-12-30", points: 10, deviceId: D });
  assert.equal(r.code, 409);
  // A date that is not a challenge day is refused, and the miss is cached.
  at("2026-12-31T09:00:00");
  const before = quizFetches;
  r = await call("POST", { ...base, day: "2026-12-31", points: 3, deviceId: D });
  assert.deepEqual([r.code, r.data.error], [400, "noChallenge"]);
  await call("POST", { ...base, day: "2026-12-31", points: 3, deviceId: D });
  assert.equal(quizFetches - before, 1);

  // The chained SSC challenge is found through "next", and a new week starts a new board.
  at("2027-01-05T09:00:00");
  r = await call("POST", { ...base, day: "2027-01-05", points: 7, deviceId: A, nickname: "Ravi" });
  assert.deepEqual([r.code, r.data.me.points, r.data.me.rank], [200, 7, 1]);
  r = await call("GET", base);
  assert.deepEqual(r.data.top, [{ rank: 1, nickname: "Ravi", points: 7 }]);
  assert.equal(r.data.week, "2027-W01");

  // Bad input never reaches the board.
  const good = { ...base, day: "2027-01-05", points: 5, deviceId: B };
  const bad = [
    { ...good, board: "kerala" }, { ...good, classValue: "inter" }, { ...good, day: "5 Jan" }, { ...good, deviceId: "short" },
    { ...good, points: -1 }, { ...good, points: 2.5 }, { ...good, points: "10" }, { ...good, nickname: "Ra" },
    { ...good, nickname: "Ravi Kumar" }, { ...good, nickname: "9876543210" }, { ...good, nickname: "a".repeat(16) },
    { ...good, nickname: { $gt: "" } }, { ...good, week: "2026-W53" }, { ...good, deviceId: "../../etc/passwd/xxxxxx" },
  ];
  for (const body of bad) assert.equal((await call("POST", body)).code, 400, JSON.stringify(body));
  assert.deepEqual((await call("POST", { ...good, nickname: "fuckboy" })).data, { ok: false, error: "nickname" });
  assert.equal((await call("GET", { board: "x", classValue: "9thclass" })).code, 400);
  assert.equal((await call("GET", { ...base, deviceId: "bad id" })).code, 400);
  assert.equal((await call("DELETE")).code, 405);

  // Per-IP rate limit.
  let last;
  for (let i = 0; i < 31; i += 1) last = await call("POST", { ...good, nickname: "Sita" }, true);
  assert.deepEqual([last.code, last.data.error], [429, "slowDown"]);

  // Storage missing: a plain 500 with no detail.
  delete process.env.KV_REST_API_URL;
  const logged = console.error; console.error = () => {};
  assert.deepEqual(await call("GET", base).then((x) => [x.code, x.data]), [500, { ok: false }]);
  console.error = logged;

  Date.now = realNow;
  console.log("leaderboard: all checks passed");
})().catch((e) => { console.error(e); process.exit(1); });
