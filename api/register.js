// Saves an NMMS student registration to the QuizData repo, ENCRYPTED.
// The repo is public, so the file holds only ciphertext: name, class, school and mobile
// can be read back only with the private key, which never leaves the owner's computer.
// Env: GITHUB_TOKEN (same as redeem), REGISTRATION_PUBLIC_KEY (PEM), optional REGISTRATION_REPO (default QuizData) / GITHUB_OWNER / GITHUB_BRANCH.
const crypto = require("crypto");

const MOBILE = /^[6-9]\d{9}$/;
const clean = (value, max) => String(value || "").replace(/\s+/g, " ").trim().slice(0, max);

// Hybrid encryption: a fresh AES-256-GCM key per record, wrapped with the owner's RSA public key.
function encrypt(record, publicKeyPem) {
  const key = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(record), "utf8"), cipher.final()]);
  const wrappedKey = crypto.publicEncrypt({ key: publicKeyPem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, key);
  return { v: 1, alg: "RSA-OAEP-256+A256GCM", key: wrappedKey.toString("base64"), iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") };
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ ok: false, message: "Method not allowed" });

  try {
    const body = req.body || {};
    const record = {
      name: clean(body.name, 60),
      className: clean(body.className, 30),
      school: clean(body.school, 120),
      mobile: clean(body.mobile, 10),
      parentConsent: body.parentConsent === true,
      test: clean(body.test, 40),
      language: clean(body.language, 5),
      appVersion: clean(body.appVersion, 20),
      createdAt: new Date().toISOString(),
    };
    if (!record.name || !record.className || !record.school) return res.status(400).json({ ok: false, message: "Missing fields" });
    if (!MOBILE.test(record.mobile)) return res.status(400).json({ ok: false, message: "Invalid mobile number" });
    if (!record.parentConsent) return res.status(400).json({ ok: false, message: "Parent consent is required" });

    const token = process.env.GITHUB_TOKEN;
    const publicKey = (process.env.REGISTRATION_PUBLIC_KEY || "").replace(/\\n/g, "\n");
    if (!token || !publicKey.includes("PUBLIC KEY")) return res.status(500).json({ ok: false, message: "Server not configured" });

    const owner = process.env.GITHUB_OWNER || "Siddiq3";
    // Its own setting, separate from redeem's GITHUB_REPO. Default QuizData is safe here: the file is ciphertext only.
    const repo = process.env.REGISTRATION_REPO || "QuizData";
    const branch = process.env.GITHUB_BRANCH || "main";
    const id = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
    const day = record.createdAt.slice(0, 10);
    const file = { id, createdAt: record.createdAt, encrypted: encrypt(record, publicKey) };

    const url = `https://api.github.com/repos/${owner}/${repo}/contents/studentRegistrations/${day}/${id}.json`;
    const ghResp = await fetch(url, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "Content-Type": "application/json" },
      // The commit message carries no personal data either.
      body: JSON.stringify({ message: `New student registration ${id}`, content: Buffer.from(JSON.stringify(file, null, 2)).toString("base64"), branch }),
    });
    if (!ghResp.ok) return res.status(502).json({ ok: false, message: "Could not save, please try again" });

    return res.status(200).json({ ok: true, id });
  } catch (e) {
    return res.status(500).json({ ok: false, message: "Server error" });
  }
};
