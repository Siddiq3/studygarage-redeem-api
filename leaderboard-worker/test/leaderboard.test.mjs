// Run: node leaderboard-worker/test/leaderboard.test.mjs
// Runs the Worker against the real migration on Node's built-in SQLite (the same SQL engine as D1), with a fake
// QuizData, so nothing is saved anywhere and no Cloudflare account is needed.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker, { cleanup, indiaToday, isCleanNickname, isoWeek } from "../src/index.js";

// --- A small stand-in for the D1 binding over node:sqlite -------------------------------------------------------
const sqlite = new DatabaseSync(":memory:");
sqlite.exec(readFileSync(new URL("../migrations/0001_leaderboard.sql", import.meta.url), "utf8"));
let rowsRead = 0;
const statement = (sql, args = []) => ({
  bind: (...a) => statement(sql, a),
  first: async () => { const r = sqlite.prepare(sql).get(...args); rowsRead += r ? 1 : 0; return r ?? null; },
  all: async () => { const results = sqlite.prepare(sql).all(...args); rowsRead += results.length; return { results }; },
  run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } }),
  exec: () => (/^\s*select/i.test(sql) ? { results: sqlite.prepare(sql).all(...args) } : { meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } }),
});
const DB = {
  prepare: (sql) => statement(sql),
  batch: async (list) => {
    sqlite.exec("BEGIN");
    try { const out = list.map((s) => s.exec()); sqlite.exec("COMMIT"); return out; } catch (e) { sqlite.exec("ROLLBACK"); throw e; }
  },
};

let limited = false;
const limiter = { limit: async () => ({ success: !limited }) };
const env = { DB, QUIZDATA_BASE_URL: "https://fake-quizdata", LIMIT_POST: limiter, LIMIT_GET: limiter };

// --- Fake QuizData -----------------------------------------------------------------------------------------------
let quizFetches = 0;
const challenge = {
  id: "fa3-2027", folder: "fa3", days: [{ date: "2026-12-28", file: "day-1.json" }, { date: "2026-12-29", file: "day-2.json" }],
  next: { id: "ssc-2027", folder: "ssc", days: [{ date: "2027-01-05", file: "day-1.json" }] },
};
const tenQuestions = { results: Array.from({ length: 10 }, (_, i) => ({ question: `q${i}`, correct_answer: "a", incorrect_answers: ["b", "c", "d"] })) };
globalThis.fetch = async (url) => {
  quizFetches += 1;
  if (url === "https://fake-quizdata/andhra-pradesh/9thclass/challenge.json") return Response.json(challenge);
  if (/\/andhra-pradesh\/9thclass\/(fa3|ssc)\/day-\d\.json$/.test(url)) return Response.json(tenQuestions);
  return new Response("", { status: 404 });
};

// --- Clock: India time ---------------------------------------------------------------------------------------------
const realNow = Date.now;
const at = (indiaIso) => { Date.now = () => new Date(`${indiaIso}+05:30`).getTime(); };

const post = async (body) => {
  const res = await worker.fetch(new Request("https://lb.example/leaderboard", { method: "POST", body: JSON.stringify(body) }), env);
  return { code: res.status, data: await res.json() };
};
const get = async (query) => {
  const res = await worker.fetch(new Request(`https://lb.example/leaderboard?${new URLSearchParams(query)}`), env);
  return { code: res.status, data: await res.json(), cache: res.headers.get("Cache-Control") };
};
const wait = (ms) => { const now = Date.now(); Date.now = () => now + ms; };

const A = "deviceAAAAAAAAAAAAAAAA";
const B = "deviceBBBBBBBBBBBBBBBB";
const C = "deviceCCCCCCCCCCCCCCCC";
const D = "deviceDDDDDDDDDDDDDDDD";
const base = { board: "andhra-pradesh", classValue: "9thclass" };

// Helpers
assert.equal(isoWeek("2026-12-28"), "2026-W53");
assert.equal(isoWeek("2027-01-03"), "2026-W53");
assert.equal(isoWeek("2027-01-04"), "2027-W01");
assert.equal(indiaToday(new Date("2026-12-28T19:00:00Z").getTime()), "2026-12-29"); // 00:30 in India
assert.ok(isCleanNickname("Ravi") && isCleanNickname("Hassan"));
assert.ok(!isCleanNickname("ass") && !isCleanNickname("BigShitter"));

at("2026-12-28T18:00:00");

// A plays with a nickname: counted, on the board.
let r = await post({ ...base, day: "2026-12-28", week: "2026-W53", points: 8, deviceId: A, nickname: "Ravi" });
assert.equal(r.code, 200);
assert.deepEqual([r.data.counted, r.data.joined, r.data.points, r.data.me], [true, true, 8, { rank: 1, points: 8 }]);

// Replaying the same day adds nothing, even with a higher score.
r = await post({ ...base, day: "2026-12-28", points: 10, deviceId: A, nickname: "Ravi" });
assert.deepEqual([r.code, r.data.counted, r.data.joined, r.data.points, r.data.me.points], [200, false, false, 8, 8]);

// Points are capped at the day's question count (10).
r = await post({ ...base, day: "2026-12-28", points: 999, deviceId: B, nickname: "Sita" });
assert.deepEqual([r.data.points, r.data.me.rank], [10, 1]);

// C plays without a nickname: counted in "played today", not on the board.
r = await post({ ...base, day: "2026-12-28", points: 8, deviceId: C });
assert.deepEqual([r.data.counted, r.data.joined, r.data.me], [true, false, null]);

// Public board: shared ranks, no device ids.
r = await get(base);
assert.equal(r.code, 200);
assert.deepEqual(r.data.top, [{ rank: 1, nickname: "Sita", points: 10 }, { rank: 2, nickname: "Ravi", points: 8 }]);
assert.deepEqual([r.data.playedToday, r.data.players, r.data.me, r.data.week], [3, 2, undefined, "2026-W53"]);
assert.match(r.cache, /public/);
assert.doesNotMatch(JSON.stringify(r.data), /device/);

// C joins later: the score kept from its first play goes on the board, once. The public board catches up
// within 2 minutes, the caller's own rank at once.
r = await post({ ...base, day: "2026-12-28", points: 10, deviceId: C, nickname: "Kiran" });
assert.deepEqual([r.data.counted, r.data.joined, r.data.points, r.data.me], [false, true, 8, { rank: 2, points: 8 }]);
r = await get({ ...base, deviceId: C });
assert.deepEqual(r.data.me, { rank: 2, points: 8 });
assert.equal(r.cache, "private, no-store");
wait(3 * 60 * 1000);
r = await get({ ...base, deviceId: C });
assert.deepEqual(r.data.top.map((t) => [t.rank, t.nickname, !!t.me]), [[1, "Sita", false], [2, "Kiran", true], [2, "Ravi", false]]);

// A renames: same points, one board entry.
await post({ ...base, day: "2026-12-28", points: 1, deviceId: A, nickname: "RaviK" });
wait(6 * 60 * 1000);
r = await get(base);
assert.deepEqual(r.data.top.map((t) => t.nickname).sort(), ["Kiran", "RaviK", "Sita"]);
assert.equal(r.data.players, 3);

// Reading the board again soon is served from memory, with no database reads.
rowsRead = 0;
await get(base);
assert.equal(rowsRead, 0);

// Next day: A plays day 2, and the week total grows. Yesterday's played count doesn't carry over.
at("2026-12-29T09:00:00");
r = await post({ ...base, day: "2026-12-29", points: 9, deviceId: A, nickname: "RaviK" });
assert.deepEqual(r.data.me, { rank: 1, points: 17 });
r = await get(base);
assert.deepEqual([r.data.playedToday, r.data.top[0].nickname, r.data.top[0].points], [1, "RaviK", 17]);

// A day can't be started late or early, and a date that isn't a challenge day is refused (the miss is cached).
r = await post({ ...base, day: "2026-12-28", points: 10, deviceId: D, nickname: "Late" });
assert.deepEqual([r.code, r.data.error], [409, "late"]);
assert.equal((await post({ ...base, day: "2026-12-30", points: 10, deviceId: D })).code, 409);
at("2026-12-31T09:00:00");
const before = quizFetches;
r = await post({ ...base, day: "2026-12-31", points: 3, deviceId: D });
assert.deepEqual([r.code, r.data.error], [400, "noChallenge"]);
await post({ ...base, day: "2026-12-31", points: 3, deviceId: D });
assert.equal(quizFetches - before, 1);

// The chained SSC challenge is found through "next", and a new week starts a new board.
at("2027-01-05T09:00:00");
r = await post({ ...base, day: "2027-01-05", points: 7, deviceId: A, nickname: "RaviK" });
assert.deepEqual([r.code, r.data.me], [200, { rank: 1, points: 7 }]);
r = await get(base);
assert.deepEqual([r.data.week, r.data.top], ["2027-W01", [{ rank: 1, nickname: "RaviK", points: 7 }]]);

// Bad input never reaches the board.
const good = { ...base, day: "2027-01-05", points: 5, deviceId: B };
const bad = [
  { ...good, board: "kerala" }, { ...good, classValue: "inter" }, { ...good, day: "5 Jan" }, { ...good, deviceId: "short" },
  { ...good, points: -1 }, { ...good, points: 2.5 }, { ...good, points: "10" }, { ...good, nickname: "Ra" },
  { ...good, nickname: "Ravi Kumar" }, { ...good, nickname: "9876543210" }, { ...good, nickname: "a".repeat(16) },
  { ...good, nickname: { $gt: "" } }, { ...good, week: "2026-W53" }, { ...good, deviceId: "../../etc/passwd/xxxxxx" },
  { ...good, board: "andhra-pradesh'; DROP TABLE plays; --" },
];
for (const body of bad) assert.equal((await post(body)).code, 400, JSON.stringify(body));
assert.deepEqual((await post({ ...good, nickname: "fuckboy" })).data, { ok: false, error: "nickname" });
assert.equal((await get({ board: "x", classValue: "9thclass" })).code, 400);
assert.equal((await get({ ...base, deviceId: "bad id" })).code, 400);
const notJson = await worker.fetch(new Request("https://lb.example/leaderboard", { method: "POST", body: "nope" }), env);
assert.equal(notJson.status, 400);
assert.equal((await worker.fetch(new Request("https://lb.example/leaderboard", { method: "DELETE" }), env)).status, 405);
assert.equal((await worker.fetch(new Request("https://lb.example/other"), env)).status, 404);

// Rate limit.
limited = true;
assert.deepEqual((await post(good)).data, { ok: false, error: "slowDown" });
limited = false;

// Cleanup keeps 3 weeks of plays and boards.
await cleanup(env, new Date("2027-01-26T12:00:00+05:30").getTime());
assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM plays WHERE day < '2027-01-05'").get().n, 0);
assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM plays WHERE day = '2027-01-05'").get().n, 1);
assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM weekly WHERE week = '2026-W53'").get().n, 0);

// A database error is a plain 500 with no detail.
const logged = console.error; console.error = () => {};
const broken = await worker.fetch(new Request("https://lb.example/leaderboard?board=telangana&classValue=9thclass"), { ...env, DB: { prepare() { throw new Error("secret"); } } });
console.error = logged;
assert.deepEqual([broken.status, await broken.json()], [500, { ok: false }]);

Date.now = realNow;
console.log("leaderboard worker: all checks passed");
