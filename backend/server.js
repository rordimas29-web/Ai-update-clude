/** PKAI local backend server. Vercel uses the serverless handlers in /api. */
import { createServer } from "node:http";
import { askCloudflare, config, isAuthorized, isConfigured, modes } from "./cloudflare.js";

const PORT = Number(process.env.PORT) || 3000;
const MAX_QUESTION_CHARS = 4000;
const RATE_LIMIT_PER_MINUTE = Number(process.env.RATE_LIMIT_PER_MINUTE) || 20;
const hits = new Map();

function send(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}
function authorized(req) {
  return !config.appToken || req.headers["x-pkai-token"] === config.appToken;
}
async function readBody(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 65536) throw Object.assign(new Error("Teks terlalu panjang."), { status: 413 });
  }
  try { return raw ? JSON.parse(raw) : {}; }
  catch { throw Object.assign(new Error("Format JSON tidak valid."), { status: 400 }); }
}

export const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
    if (url.pathname === "/health" && !authorized(req)) return send(res, 401, { error: "Token aplikasi salah atau belum diisi. Periksa Pengaturan PKAI." });
    return send(res, 200, {
      name: "PKAI Backend", status: "ok", service: "PKAI Backend", version: "1.2.0",
      provider: "Cloudflare Workers AI", model: config.model,
      apiKeyConfigured: isConfigured(), tokenRequired: Boolean(config.appToken),
      endpoints: ["GET /health", "POST /api/ask"], time: new Date().toISOString()
    });
  }
  if (req.method === "POST" && url.pathname === "/api/ask") {
    if (!authorized(req)) return send(res, 401, { error: "Token aplikasi salah atau belum diisi. Periksa Pengaturan PKAI." });
    const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown").split(",")[0].trim();
    const now = Date.now();
    const recent = (hits.get(ip) || []).filter((t) => now - t < 60_000);
    if (recent.length >= RATE_LIMIT_PER_MINUTE) return send(res, 429, { error: "Terlalu banyak pertanyaan. Tunggu 1 menit lalu coba lagi." });
    recent.push(now); hits.set(ip, recent);
    try {
      const body = await readBody(req);
      const question = typeof body.question === "string" ? body.question.trim() : "";
      const mode = typeof body.mode === "string" && modes[body.mode] ? body.mode : "jawab";
      if (!question) return send(res, 400, { error: "Pertanyaan tidak boleh kosong." });
      if (question.length > MAX_QUESTION_CHARS) return send(res, 400, { error: `Pertanyaan terlalu panjang (maksimal ${MAX_QUESTION_CHARS} karakter).` });
      const result = await askCloudflare(question, mode);
      return send(res, 200, { ...result, mode });
    } catch (error) {
      const status = Number(error.status) || 502;
      if (status === 429) return send(res, 429, { error: "Kuota atau batas permintaan Cloudflare Workers AI tercapai. Coba lagi setelah kuota tersedia." });
      console.error("[PKAI] Backend error:", error.message);
      return send(res, status >= 400 && status < 600 ? status : 502, { error: error.message || "Backend gagal menghubungi Cloudflare Workers AI." });
    }
  }
  return send(res, 404, { error: "Endpoint tidak ditemukan." });
});

if (process.env.NODE_ENV !== "test" && !process.env.VERCEL) {
  server.listen(PORT, () => console.log(`[PKAI] http://localhost:${PORT} | Cloudflare Workers AI | ${config.model}`));
}
