// Anonymous NMMS test counter. The app sends only a test id and an event: no name, device or user id.
// POST {test, event} adds one. GET returns the totals, e.g. {"test1:started": 120, "test1:finished": 85}.
// Storage: Upstash Redis from the Vercel Marketplace (it sets KV_REST_API_URL and KV_REST_API_TOKEN).
// ponytail: anyone can send pings, so totals can be inflated; add rate limiting if that ever matters.
const EVENTS = ["started", "finished"];
const TEST_ID = /^[a-z0-9-]{1,30}$/;
const KEY = "nmms_counts";

const redis = async (command) => {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error("Counter storage is not configured");
  const response = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(command),
  });
  if (!response.ok) throw new Error(`Counter storage returned ${response.status}`);
  return (await response.json()).result;
};

module.exports = async function handler(req, res) {
  try {
    if (req.method === "GET") {
      const flat = (await redis(["HGETALL", KEY])) || [];
      const counts = {};
      for (let i = 0; i < flat.length; i += 2) counts[flat[i]] = Number(flat[i + 1]);
      return res.status(200).json({ ok: true, counts });
    }
    if (req.method !== "POST") return res.status(405).json({ ok: false });

    const test = typeof req.body?.test === "string" ? req.body.test : "";
    const event = req.body?.event;
    if (!TEST_ID.test(test) || !EVENTS.includes(event)) return res.status(400).json({ ok: false });

    await redis(["HINCRBY", KEY, `${test}:${event}`, 1]);
    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error("nmms-count failed:", error.message);
    return res.status(500).json({ ok: false });
  }
};
