// Same rules as the app's form, in src/services/rewards/redeemValidation.js.
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UPI_ID_REGEX = /^[a-zA-Z0-9._-]{2,}@[a-zA-Z]{2,}$/;
const PHONE_REGEX = /^\d{10}$/;
const MAX_NAME = 100;
const MAX_EMAIL = 254;
const MAX_TEXT = 40;
const MAX_UPI = 100;

const text = (value) => (typeof value === "string" ? value.trim() : "");
const isPositive = (value) => Number.isFinite(value) && value > 0;

const readRequest = (body) => {
  const request = {
    name: text(body?.name),
    email: text(body?.email),
    phone: text(body?.phone),
    voucherType: text(body?.voucherType),
    provider: text(body?.provider) || "unknown",
    upiId: text(body?.upiId).toLowerCase(),
    amount: Number(body?.amount),
    coinsUsed: Number(body?.coinsUsed),
  };

  const valid =
    request.name && request.name.length <= MAX_NAME &&
    request.email.length <= MAX_EMAIL && EMAIL_REGEX.test(request.email) &&
    PHONE_REGEX.test(request.phone) &&
    request.voucherType && request.voucherType.length <= MAX_TEXT &&
    request.provider.length <= MAX_TEXT &&
    isPositive(request.amount) && isPositive(request.coinsUsed) &&
    (!request.upiId || (request.upiId.length <= MAX_UPI && UPI_ID_REGEX.test(request.upiId)));

  return valid ? request : null;
};

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, message: "Method not allowed" });
  }

  try {
    const request = readRequest(req.body);
    if (!request) {
      return res.status(400).json({ ok: false, message: "Please check your details and try again." });
    }

    // No default repo on purpose: these requests hold personal details and must
    // never fall back to a public repo if a setting goes missing.
    const token = process.env.GITHUB_TOKEN;
    const repo = process.env.GITHUB_REPO;
    const owner = process.env.GITHUB_OWNER || "Siddiq3";
    const branch = process.env.GITHUB_BRANCH || "main";

    if (!token || !repo) {
      console.error("Redeem server is missing GITHUB_TOKEN or GITHUB_REPO");
      return res.status(500).json({ ok: false, message: "Redeem is unavailable. Please try again later." });
    }

    const requestId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const isUpi = request.provider === "upi" || request.voucherType.toLowerCase().includes("upi");
    const payload = {
      id: requestId,
      name: request.name,
      email: request.email,
      phone: request.phone,
      voucherType: request.voucherType,
      provider: request.provider,
      amount: request.amount,
      coinsUsed: request.coinsUsed,
      ...(request.upiId ? { upiId: request.upiId } : {}),
      // App versions before March 2026 do not send it, and rejecting them would block their redeem.
      ...(isUpi && !request.upiId ? { needsUpiId: true } : {}),
      status: "pending",
      createdAt: new Date().toISOString(),
    };

    const url = `https://api.github.com/repos/${owner}/${repo}/contents/redeemRequests/${requestId}.json`;
    const content = Buffer.from(JSON.stringify(payload, null, 2)).toString("base64");

    const ghResp = await fetch(url, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        // Commit messages hold no personal details.
        message: `New redeem request: ${request.voucherType} ₹${request.amount}`,
        content,
        branch,
      }),
    });

    if (!ghResp.ok) {
      console.error("GitHub write failed with status", ghResp.status);
      return res.status(500).json({ ok: false, message: "Could not submit your request. Please try again." });
    }

    return res.status(200).json({ ok: true, requestId });
  } catch (error) {
    console.error("Redeem failed:", error?.message);
    return res.status(500).json({ ok: false, message: "Could not submit your request. Please try again." });
  }
};
