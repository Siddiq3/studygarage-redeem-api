// Run: node test/nmms-count.test.js   Uses a fake Redis, so nothing is saved anywhere.
const assert = require("node:assert/strict");
const handler = require("../api/nmms-count.js");

const store = {};
process.env.KV_REST_API_URL = "https://fake";
process.env.KV_REST_API_TOKEN = "t";
global.fetch = async (_url, init) => {
  const [cmd, key, field, by] = JSON.parse(init.body);
  if (cmd === "HINCRBY") store[field] = (store[field] || 0) + by;
  const result = cmd === "HGETALL" ? Object.entries(store).flat().map(String) : store[field];
  return { ok: true, json: async () => ({ result }) };
};

const call = async (method, body) => {
  const out = {};
  const res = { status(code) { out.code = code; return this; }, json(data) { out.data = data; return this; } };
  await handler({ method, body }, res);
  return out;
};

(async () => {
  assert.equal((await call("POST", { test: "test1", event: "started" })).code, 200);
  await call("POST", { test: "test1", event: "started" });
  await call("POST", { test: "test1", event: "finished" });
  assert.equal((await call("POST", { test: "test1", event: "hacked" })).code, 400);
  assert.equal((await call("POST", { test: "../x", event: "started" })).code, 400);
  assert.equal((await call("POST", { test: "test1", event: "started", name: "Ravi" })).code, 200);
  assert.equal((await call("DELETE")).code, 405);
  assert.deepEqual((await call("GET")).data.counts, { "test1:started": 3, "test1:finished": 1 });

  delete process.env.KV_REST_API_URL;
  const logged = console.error; console.error = () => {};
  assert.equal((await call("POST", { test: "test1", event: "started" })).code, 500);
  console.error = logged;
  console.log("nmms-count: all checks passed");
})();
