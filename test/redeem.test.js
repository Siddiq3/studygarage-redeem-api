// Run: node test/redeem.test.js   Uses a fake GitHub, so nothing is saved anywhere.
const assert = require("node:assert/strict");
const handler = require("../api/redeem.js");

const good = { name: "Test", email: "a@b.co", phone: "9876543210", voucherType: "Google", provider: "google", amount: 10, coinsUsed: 1020 };
const upi = { ...good, voucherType: "UPI", provider: "upi", upiId: " Student@Okaxis " };

const run = async (body, { env = { GITHUB_TOKEN: "t", GITHUB_REPO: "Private" }, github = { ok: true, status: 201 }, method = "POST" } = {}) => {
  delete process.env.GITHUB_TOKEN;
  delete process.env.GITHUB_REPO;
  Object.assign(process.env, env);
  const calls = [];
  global.fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    if (github === "throw") throw new Error("secret detail");
    return github;
  };
  const out = {};
  const res = { status(code) { out.code = code; return this; }, json(data) { out.data = data; return this; } };
  const logged = console.error;
  console.error = () => {};
  await handler({ method, body }, res);
  console.error = logged;
  const saved = calls[0] ? JSON.parse(Buffer.from(calls[0].body.content, "base64").toString()) : null;
  return { ...out, calls, saved };
};

(async () => {
  // Saves to the configured private repo, never QuizData.
  let r = await run(good);
  assert.equal(r.code, 200);
  assert.match(r.calls[0].url, /repos\/Siddiq3\/Private\/contents\/redeemRequests\//);
  assert.equal(r.saved.upiId, undefined);
  assert.equal(r.saved.needsUpiId, undefined);

  // No repo setting means it stops, with no fallback.
  for (const env of [{ GITHUB_TOKEN: "t" }, { GITHUB_REPO: "Private" }, {}]) {
    r = await run(good, { env });
    assert.equal(r.code, 500);
    assert.equal(r.calls.length, 0);
  }

  // UPI ID is saved and normalised, and stays out of the public-style commit message.
  r = await run(upi);
  assert.equal(r.code, 200);
  assert.equal(r.saved.upiId, "student@okaxis");
  assert.equal(r.saved.needsUpiId, undefined);
  assert.doesNotMatch(r.calls[0].body.message, /student|okaxis|Test|9876/i);

  // Older apps send no UPI ID: accepted and flagged, so the payer knows to ask.
  const { upiId, ...oldApp } = upi;
  r = await run(oldApp);
  assert.equal(r.code, 200);
  assert.equal(r.saved.needsUpiId, true);

  // Bad input never reaches GitHub.
  const bad = [
    null, {}, { ...good, name: "" }, { ...good, name: "x".repeat(101) }, { ...good, email: "nope" }, { ...good, phone: "123" },
    { ...good, phone: "98765432101" }, { ...good, voucherType: "" }, { ...good, amount: 0 }, { ...good, amount: "abc" },
    { ...good, coinsUsed: -5 }, { ...upi, upiId: "not a upi" }, { ...good, name: { $gt: "" } },
  ];
  for (const body of bad) {
    r = await run(body);
    assert.equal(r.code, 400, JSON.stringify(body));
    assert.equal(r.calls.length, 0);
  }

  // Failures tell the student nothing technical.
  r = await run(good, { github: { ok: false, status: 401 } });
  assert.equal(r.code, 500);
  assert.doesNotMatch(r.data.message, /credential|github|401/i);
  r = await run(good, { github: "throw" });
  assert.equal(r.code, 500);
  assert.doesNotMatch(r.data.message, /secret/);

  r = await run(good, { method: "GET" });
  assert.equal(r.code, 405);

  console.log("redeem server checks passed");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
