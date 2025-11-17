// server.js (ESM) — combined, writes to Users!A:E exactly like your working index.js
// Place next to creds.json and run: node server.js
import express from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import NodeCache from "node-cache";
import crypto from "crypto";
import dotenv from "dotenv";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { google } from "googleapis";

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Config — using port 5000 to match your working index.js
const PORT = process.env.PORT || 5000;
const API_KEY = process.env.SCREENSHOTMACHINE_KEY || null;
const CACHE_TTL = Number(process.env.CACHE_TTL_SECONDS) || 60 * 60 * 24;
const SHEET_ID = process.env.SHEET_ID || "1p9grBOo1yqVVuUJUYCJ37fxiWxMQVw_sqIcXhVv0k5o";
const CORS_ALLOW = process.env.CORS_ALLOW_ORIGIN || "*";

const app = express();
app.use(helmet());
app.use(cors({ origin: CORS_ALLOW }));
app.use(express.json({ limit: "10mb" }));
app.set("trust proxy", 1);

app.use(
  rateLimit({
    windowMs: 60 * 1000,
    max: 120,
    standardHeaders: true,
    legacyHeaders: false,
  })
);

// ScreenshotMachine proxy (unchanged from previous version)
const cache = new NodeCache({ stdTTL: CACHE_TTL, checkperiod: 120 });
const ALLOWED_HOSTS = process.env.ALLOWED_HOSTS
  ? process.env.ALLOWED_HOSTS.split(",").map((h) => h.trim())
  : null;

function isAllowedHost(hostname) {
  if (!ALLOWED_HOSTS || ALLOWED_HOSTS.length === 0) return true;
  return (
    ALLOWED_HOSTS.includes(hostname) ||
    ALLOWED_HOSTS.some((ah) => hostname === ah || hostname.endsWith("." + ah))
  );
}
function makeCacheKey(url, options = {}) {
  const k = `${url}|${options.dimension || ""}|${options.format || ""}|${options.device || ""}|${options.delay || ""}`;
  return crypto.createHash("sha256").update(k).digest("hex");
}

app.get("/api/screenshot", async (req, res) => {
  try {
    if (!API_KEY) return res.status(500).json({ error: "Missing SCREENSHOTMACHINE_KEY on server." });

    const target = req.query.url;
    if (!target) return res.status(400).json({ error: "Missing url query parameter." });

    let parsed;
    try { parsed = new URL(target); } catch { return res.status(400).json({ error: "Invalid URL." }); }
    if (!["http:", "https:"].includes(parsed.protocol)) return res.status(400).json({ error: "URL must be http or https." });
    if (!isAllowedHost(parsed.hostname)) return res.status(403).json({ error: "Host not allowed." });

    const dimension = req.query.dimension || "1366xfull";
    const format = req.query.format || "png";
    const device = req.query.device || "desktop";
    const delay = req.query.delay || "200";

    const cacheKey = makeCacheKey(target, { dimension, format, device, delay });
    const cached = cache.get(cacheKey);
    if (cached) {
      res.setHeader("Content-Type", cached.contentType || "image/png");
      res.setHeader("X-Cache", "HIT");
      res.setHeader("Access-Control-Allow-Origin", CORS_ALLOW);
      return res.send(Buffer.from(cached.buffer, "base64"));
    }

    const apiUrl = `https://api.screenshotmachine.com?key=${encodeURIComponent(API_KEY)}&url=${encodeURIComponent(
      target
    )}&dimension=${encodeURIComponent(dimension)}&format=${encodeURIComponent(format)}&device=${encodeURIComponent(device)}&delay=${encodeURIComponent(delay)}`;

    const fetchFn = globalThis.fetch;
    if (!fetchFn) return res.status(500).json({ error: "Server environment missing fetch" });

    const resp = await fetchFn(apiUrl, { method: "GET" });
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      console.error("Screenshot provider returned error:", resp.status, text);
      return res.status(502).json({ error: "Screenshot provider error", status: resp.status, body: text });
    }

    const contentType = resp.headers.get("content-type") || "image/png";
    const arrayBuffer = await resp.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    cache.set(cacheKey, { buffer: buffer.toString("base64"), contentType });

    res.setHeader("Access-Control-Allow-Origin", CORS_ALLOW);
    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", `public, max-age=${Math.min(CACHE_TTL, 60 * 60 * 24)}`);
    res.setHeader("X-Cache", "MISS");
    return res.send(buffer);
  } catch (err) {
    console.error("/api/screenshot error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// ---------- Google Sheets (load creds.json) ----------
let creds = null;
try {
  const credsPath = path.join(__dirname, "creds.json");
  const raw = fs.readFileSync(credsPath, "utf8");
  creds = JSON.parse(raw);
  console.log("✅ creds.json loaded successfully");
  if (creds.client_email) console.log("Service account:", creds.client_email);
} catch (err) {
  console.warn("⚠ Could not load creds.json:", err.message);
}
console.log("Using SHEET_ID:", SHEET_ID);

// Helper to create sheets client
async function getSheetsClient() {
  if (!creds) throw new Error("Missing Google service account credentials (creds.json)");
  const auth = new google.auth.GoogleAuth({
    credentials: creds,
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });
  return google.sheets({ version: "v4", auth });
}

// Debug route — reads spreadsheet metadata
app.get("/debug/sheet", async (req, res) => {
  try {
    const sheets = await getSheetsClient();
    const info = await sheets.spreadsheets.get({ spreadsheetId: SHEET_ID });
    const titles = (info.data.sheets || []).map((s) => s.properties.title);
    console.log("Spreadsheet metadata fetched:", titles);
    return res.json({ ok: true, title: info.data.properties.title, sheets: titles });
  } catch (err) {
    console.error("DEBUG: Could not read spreadsheet metadata:", err);
    return res.status(500).json({ ok: false, error: err.toString() });
  }
});

// ---------- appendToSheet: match your working index.js behavior ----------
async function appendToSheet(data = {}) {
  // mirrors your original index.js: write data.name, data.company, data.email into Users!A:E
  const sheets = await getSheetsClient();

  // no timestamp here to match your working file exactly (your index.js didn't add it)
  const valuesRow = [
    data.name || "",
    data.company || "",
    data.email || ""
  ];

  console.log("Appending row to sheet (Users!A:E):", valuesRow);

  try {
    const result = await sheets.spreadsheets.values.append({
      spreadsheetId: SHEET_ID,
      range: "Users!A:E",
      valueInputOption: "USER_ENTERED",
      resource: { values: [valuesRow] },
    });

    console.log("Append result:", result.data ? result.data : result);
    return true;
  } catch (err) {
    console.error("Append error:", err);
    throw err;
  }
}

// API endpoint to save user (same route as your original)
app.post("/save-user", async (req, res) => {
  try {
    if (!creds) return res.status(500).json({ ok: false, error: "Server missing Google credentials (creds.json)" });
    await appendToSheet(req.body || {});
    return res.json({ ok: true });
  } catch (err) {
    console.error("Sheet Insert Error:", err);
    return res.status(500).json({ ok: false, error: err.toString() });
  }
});

app.get("/health", (req, res) => res.json({ ok: true }));

app.listen(PORT, () => {
  console.log(`✅ Server running on http://localhost:${PORT}`);
  if (!API_KEY) console.warn("⚠ SCREENSHOTMACHINE_KEY not set — /api/screenshot will fail until configured.");
  if (!creds) console.warn("⚠ creds.json missing or invalid — /save-user will fail until fixed.");
});
