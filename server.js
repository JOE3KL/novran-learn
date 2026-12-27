// سيرفر صغير: بيقدم صفحة التطبيق ويحمل مفتاح الذكاء الاصطناعي بعيد عن المتصفح.
// بيدعم Gemini أو Claude، والأسئلة النصية والصور.
//   Gemini: GEMINI_API_KEY=... node server.js
//   Claude: ANTHROPIC_API_KEY=sk-ant-... node server.js
// (يحتاج Node 18 أو أحدث، ومفيش أي مكتبات إضافية.)
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const env = process.env;
const GEMINI_KEY = env.GEMINI_API_KEY;
const CLAUDE_KEY = env.ANTHROPIC_API_KEY;
const PROVIDER = env.PROVIDER || (GEMINI_KEY ? "gemini" : CLAUDE_KEY ? "claude" : "gemini");
const GEMINI_MODEL = env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const CLAUDE_MODEL = env.MODEL || "claude-sonnet-5-5";
const GEMINI_BASE = env.GEMINI_BASE || "https://generativelanguage.googleapis.com/v1beta";
const CLAUDE_BASE = env.CLAUDE_BASE || "https://api.anthropic.com";
const PORT = env.PORT || 3000;
const ACCESS_CODE = env.ACCESS_CODE || "";                  // لو متحدد، لازم المستخدم يكتبه في الإعدادات
const PER_MINUTE = Number(env.RATE_PER_MIN || 15);          // أسئلة في الدقيقة للجهاز الواحد
const DAILY_CAP = Number(env.DAILY_CAP || 500);             // سقف يومي لكل السيرفر (يحمي فاتورتك)
const TEACHER_CODE = env.TEACHER_CODE || "";
const SUPABASE_URL = env.SUPABASE_URL || "";
const SUPABASE_PUBLISHABLE_KEY = env.SUPABASE_PUBLISHABLE_KEY || env.SUPABASE_ANON_KEY || "";
const SUPABASE_SECRET_KEY = env.SUPABASE_SECRET_KEY || ""; // سيرفر فقط؛ لا يوضع في المتصفح أو ملفات النشر
const VIDEO_DB = path.join(__dirname, "videos.json");
const ALLOWED_ORIGIN = env.ALLOWED_ORIGIN || "";

const MAX_BODY = 8 * 1024 * 1024;                           // أقصى حجم للطلب
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;                    // أقصى حجم للصورة بعد فك الترميز
const MAX_TEXT_CHARS = 120000;
const IMAGE_MAGIC = {
  "image/jpeg": (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  "image/png": (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47,
  "image/gif": (b) => b.toString("latin1", 0, 4) === "GIF8",
  "image/webp": (b) => b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP",
};

const hits = new Map();
function cairoDay() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date()).map((p) => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}
let day = cairoDay();
let dayCount = 0;
setInterval(() => {
  const now = Date.now();
  for (const [ip, a] of hits) if (!a.some((t) => now - t < 60000)) hits.delete(ip);
}, 300000).unref();

function clientIp(req) {
  return req.socket.remoteAddress || "x";
}
function limited(ip, limit = PER_MINUTE) {
  const now = Date.now();
  const a = (hits.get(ip) || []).filter((t) => now - t < 60000);
  a.push(now);
  hits.set(ip, a);
  return a.length > limit;
}
async function overDailyCap() {
  if (SUPABASE_URL && SUPABASE_SECRET_KEY) {
    try {
      const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/consume_daily_request`, {
        method: "POST",
        headers: { apikey: SUPABASE_SECRET_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ p_cap: DAILY_CAP }),
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw new Error("daily_limit_storage_failed");
      return await response.json();
    } catch {
      console.error("Daily request counter unavailable");
      return null;
    }
  }
  if (process.env.K_SERVICE) return null;
  const today = cairoDay();
  if (today !== day) { day = today; dayCount = 0; }
  dayCount += 1;
  return dayCount > DAILY_CAP;
}
function codeOk(req) {
  if (!ACCESS_CODE) return true;
  const given = Buffer.from(String(req.headers["x-access-code"] || ""));
  const want = Buffer.from(ACCESS_CODE);
  return given.length === want.length && crypto.timingSafeEqual(given, want);
}
function safeEqual(a, b) {
  const given = Buffer.from(String(a || ""));
  const want = Buffer.from(String(b || ""));
  return given.length === want.length && given.length > 0 && crypto.timingSafeEqual(given, want);
}
function teacherOk(req) { return safeEqual(req.headers["x-teacher-code"], TEACHER_CODE); }
function teacherAttemptKey(code) {
  return "teacher:" + crypto.createHash("sha256").update(String(code || "")).digest("hex");
}
function authAttemptKey(token) {
  return "auth-token:" + crypto.createHash("sha256").update(token).digest("hex");
}
function listLocalVideos() {
  try {
    const rows = JSON.parse(fs.readFileSync(VIDEO_DB, "utf8"));
    return Array.isArray(rows) ? rows : [];
  } catch { return []; }
}
function saveLocalVideos(rows) {
  const tmp = VIDEO_DB + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(rows, null, 2), "utf8");
  fs.renameSync(tmp, VIDEO_DB);
}
function asVideo(row) {
  return { id: row.id, title: row.title, subject: row.subject, lesson: row.lesson, url: row.url, createdAt: row.created_at || row.createdAt };
}
async function supabaseVideoRequest(method, query = "", body) {
  const response = await fetch(`${SUPABASE_URL}/rest/v1/teacher_videos${query}`, {
    method,
    headers: {
      apikey: SUPABASE_SECRET_KEY,
      ...(body ? { "Content-Type": "application/json" } : {}),
      Prefer: "return=representation",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    console.error("Supabase video storage failed", response.status);
    throw new Error("video_storage_failed");
  }
  return response.json().catch(() => []);
}
async function listVideos() {
  if (process.env.K_SERVICE && (!SUPABASE_URL || !SUPABASE_SECRET_KEY)) throw new Error("video_storage_not_configured");
  if (SUPABASE_URL && SUPABASE_SECRET_KEY) {
    const rows = await supabaseVideoRequest("GET", "?select=id,title,subject,lesson,url,created_at&order=created_at.desc");
    return rows.map(asVideo);
  }
  return listLocalVideos();
}
async function addVideo(video) {
  if (process.env.K_SERVICE && (!SUPABASE_URL || !SUPABASE_SECRET_KEY)) throw new Error("video_storage_not_configured");
  if (SUPABASE_URL && SUPABASE_SECRET_KEY) {
    const rows = await supabaseVideoRequest("POST", "", [{ id: video.id, title: video.title, subject: video.subject, lesson: video.lesson, url: video.url, created_at: video.createdAt }]);
    return asVideo(rows[0] || video);
  }
  const rows = listLocalVideos();
  rows.unshift(video);
  saveLocalVideos(rows.slice(0, 500));
  return video;
}
async function updateVideo(id, fields) {
  if (process.env.K_SERVICE && (!SUPABASE_URL || !SUPABASE_SECRET_KEY)) throw new Error("video_storage_not_configured");
  if (SUPABASE_URL && SUPABASE_SECRET_KEY) {
    const rows = await supabaseVideoRequest("PATCH", `?id=eq.${encodeURIComponent(id)}&select=id,title,subject,lesson,url,created_at`, {
      title: fields.title, subject: fields.subject, lesson: fields.lesson, url: fields.url,
    });
    return rows.length ? asVideo(rows[0]) : null;
  }
  const rows = listLocalVideos(), index = rows.findIndex((v) => v.id === id);
  if (index < 0) return null;
  rows[index] = { ...rows[index], ...fields };
  saveLocalVideos(rows);
  return rows[index];
}
async function removeVideo(id) {
  if (process.env.K_SERVICE && (!SUPABASE_URL || !SUPABASE_SECRET_KEY)) throw new Error("video_storage_not_configured");
  if (SUPABASE_URL && SUPABASE_SECRET_KEY) {
    const rows = await supabaseVideoRequest("DELETE", `?id=eq.${encodeURIComponent(id)}&select=id`);
    return rows.length > 0;
  }
  const rows = listLocalVideos(), next = rows.filter((v) => v.id !== id);
  if (next.length === rows.length) return false;
  saveLocalVideos(next);
  return true;
}
async function readJson(req, maxBytes = 16000) {
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    total += c.length;
    if (total > maxBytes) return { error: "too_large" };
    chunks.push(c);
  }
  try { return { value: JSON.parse(Buffer.concat(chunks).toString("utf8")) }; }
  catch { return { error: "bad_request" }; }
}

async function cloudStudentAuthenticated(req) {
  if (!SUPABASE_URL || !SUPABASE_PUBLISHABLE_KEY) return false;
  const match = String(req.headers.authorization || "").match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  try {
    const response = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: SUPABASE_PUBLISHABLE_KEY, Authorization: `Bearer ${match[1]}` },
      signal: AbortSignal.timeout(10000),
    });
    const user = await response.json().catch(() => null);
    return response.ok && user && typeof user.id === "string" ? user.id : false;
  } catch { return false; }
}

function headers(extra) {
  return Object.assign({
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Access-Control-Allow-Origin": ALLOWED_ORIGIN || "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Access-Code, X-Teacher-Code",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Content-Security-Policy":
      "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
      "font-src https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self' https://*.supabase.co wss://*.supabase.co; frame-ancestors 'none'",
  }, extra);
}
function send(res, code, obj) {
  res.writeHead(code, headers({ "Content-Type": "application/json; charset=utf-8" }));
  res.end(JSON.stringify(obj));
}

// بيتأكد من شكل الرسايل، والصورة (لو موجودة) لازم تكون في آخر رسالة من الطالب بس.
function validate(messages) {
  const bad = (error, code = 400) => ({ ok: false, code, error });
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > 12) return bad("bad_request");
  let chars = 0;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m || (m.role !== "user" && m.role !== "assistant") || typeof m.content !== "string") return bad("bad_request");
    chars += m.content.length;
    if (m.image !== undefined) {
      if (i !== messages.length - 1 || m.role !== "user") return bad("bad_request");
      const im = m.image;
      if (!im || typeof im.mime !== "string" || typeof im.data !== "string") return bad("bad_image", 415);
      if (!IMAGE_MAGIC[im.mime]) return bad("bad_image", 415);
      if (im.data.length > Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 8) return bad("too_large", 413);
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(im.data)) return bad("bad_image", 415);
      const head = Buffer.from(im.data.slice(0, 24), "base64");
      if (!IMAGE_MAGIC[im.mime](head)) return bad("bad_image", 415);
    }
  }
  if (chars > MAX_TEXT_CHARS) return bad("too_large", 413);
  return { ok: true };
}

function upstreamFail(status, message) {
  const msg = String(message || "");
  console.error("upstream error", status, msg.slice(0, 160));
  if (status === 429) return { code: 429, error: "rate_limited" };
  if (status === 401 || status === 403) return { code: 500, error: "provider_missing" };
  if (status === 400 && /image|media|mime|base64/i.test(msg)) return { code: 422, error: "image_unreadable" };
  return { code: 502, error: "upstream_failed" };
}

function writeSse(res, value) {
  res.write(`data: ${JSON.stringify(value)}\n\n`);
}

async function streamGemini(messages, res) {
  const contents = messages.map((m) => {
    const parts = [];
    if (m.image) parts.push({ inline_data: { mime_type: m.image.mime, data: m.image.data } });
    parts.push({ text: m.content });
    return { role: m.role === "assistant" ? "model" : "user", parts };
  });
  const r = await fetch(`${GEMINI_BASE}/models/${GEMINI_MODEL}:streamGenerateContent?alt=sse`, {
    method: "POST",
    headers: { "x-goog-api-key": GEMINI_KEY, "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify({ contents, generationConfig: { maxOutputTokens: 4000 } }),
    signal: AbortSignal.timeout(60000),
  });
  if (!r.ok) {
    const j = await r.json().catch(() => ({}));
    return upstreamFail(r.status, j.error && j.error.message);
  }

  res.writeHead(200, headers({
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  }));
  let buffer = "", hasText = false, blocked = false;
  const consume = (frame) => {
    for (const line of frame.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      let item;
      try { item = JSON.parse(payload); } catch { continue; }
      if (item.promptFeedback && item.promptFeedback.blockReason) {
        blocked = true;
        writeSse(res, { error: "blocked" });
        continue;
      }
      const candidate = item.candidates && item.candidates[0];
      const finish = String((candidate && candidate.finishReason) || "");
      if (/SAFETY|PROHIBITED|BLOCK|RECITATION/i.test(finish)) {
        blocked = true;
        writeSse(res, { error: "blocked" });
        continue;
      }
      const text = ((candidate && candidate.content && candidate.content.parts) || []).map((part) => part.text || "").join("");
      if (text) {
        hasText = true;
        writeSse(res, { delta: text });
      }
    }
  };

  try {
    const reader = r.body.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
      let boundary;
      while ((boundary = buffer.indexOf("\n\n")) >= 0) {
        consume(buffer.slice(0, boundary));
        buffer = buffer.slice(boundary + 2);
      }
      if (done) break;
    }
    if (buffer.trim()) consume(buffer);
    if (blocked) {
      res.end();
      return null;
    }
    if (!hasText) writeSse(res, { error: "empty_response" });
    else writeSse(res, { done: true });
  } catch (e) {
    writeSse(res, { error: e && e.name === "TimeoutError" ? "upstream_failed" : "upstream_failed" });
  }
  res.end();
  return null;
}

async function askClaude(messages) {
  const msgs = messages.map((m) => ({
    role: m.role,
    content: m.image
      ? [{ type: "image", source: { type: "base64", media_type: m.image.mime, data: m.image.data } }, { type: "text", text: m.content }]
      : m.content,
  }));
  const r = await fetch(`${CLAUDE_BASE}/v1/messages`, {
    method: "POST",
    headers: { "x-api-key": CLAUDE_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: CLAUDE_MODEL, max_tokens: 1500, messages: msgs }),
    signal: AbortSignal.timeout(60000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) return upstreamFail(r.status, j.error && j.error.message);
  const text = (j.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
  if (!text.trim()) return j.stop_reason === "refusal" ? { code: 422, error: "blocked" } : { code: 502, error: "empty_response" };
  return { text };
}

const server = http.createServer(async (req, res) => {
  try {
  const url = (req.url || "/").split("?")[0];
  if (req.method === "OPTIONS") {
    res.writeHead(204, headers());
    return res.end();
  }
  if (req.method === "GET" && (url === "/" || url === "/index.html")) {
    res.writeHead(200, headers({ "Content-Type": "text/html; charset=utf-8" }));
    return res.end(fs.readFileSync(path.join(__dirname, "index.html")));
  }
  if (req.method === "GET" && url === "/arabic-stories.pdf") {
    const storyPath = path.join(__dirname, "arabic-stories.pdf");
    if (!fs.existsSync(storyPath)) return send(res, 404, { error: "story_file_missing" });
    res.writeHead(200, headers({
      "Content-Type": "application/pdf",
      "Content-Disposition": 'inline; filename="arabic-stories.pdf"',
      "Content-Length": fs.statSync(storyPath).size,
    }));
    return fs.createReadStream(storyPath).pipe(res);
  }
  if (req.method === "GET" && url === "/supabase-config.js") {
    const config = `window.NOVRAN_SUPABASE_URL=${JSON.stringify(SUPABASE_URL)};window.NOVRAN_SUPABASE_PUBLISHABLE_KEY=${JSON.stringify(SUPABASE_PUBLISHABLE_KEY)};`;
    res.writeHead(200, headers({ "Content-Type": "application/javascript; charset=utf-8" }));
    return res.end(config);
  }
  if (req.method === "GET" && url === "/health") {
    res.writeHead(200, headers({ "Content-Type": "text/plain" }));
    return res.end("ok");
  }
  if (req.method === "GET" && url === "/api/videos") {
    try { return send(res, 200, { videos: await listVideos() }); }
    catch { return send(res, 503, { error: "video_storage_unavailable" }); }
  }
  if (req.method === "POST" && url === "/api/teacher/verify") {
    if (!TEACHER_CODE || TEACHER_CODE.length < 8) return send(res, 503, { error: "teacher_not_configured" });
    const body = await readJson(req, 4096);
    if (body.error) return send(res, body.error === "too_large" ? 413 : 400, { error: body.error });
    const code = String(body.value && body.value.code || "");
    const accepted = safeEqual(code, TEACHER_CODE);
    if (accepted) {
      if (limited(teacherAttemptKey(code), 60)) return send(res, 429, { error: "rate_limited" });
    } else {
      if (limited("teacher-fail-global", 30) || limited(teacherAttemptKey(code), 5)) return send(res, 429, { error: "rate_limited" });
    }
    return accepted ? send(res, 200, { ok: true }) : send(res, 401, { error: "teacher_unauthorized" });
  }
  if (req.method === "POST" && url === "/api/videos") {
    if (!TEACHER_CODE || TEACHER_CODE.length < 8) return send(res, 503, { error: "teacher_not_configured" });
    const code = String(req.headers["x-teacher-code"] || "");
    const accepted = teacherOk(req);
    if (accepted) {
      if (limited(teacherAttemptKey(code), 60)) return send(res, 429, { error: "rate_limited" });
    } else {
      if (limited("teacher-fail-global", 30) || limited(teacherAttemptKey(code), 5)) return send(res, 429, { error: "rate_limited" });
    }
    if (!accepted) return send(res, 401, { error: "teacher_unauthorized" });
    const body = await readJson(req);
    if (body.error) return send(res, body.error === "too_large" ? 413 : 400, { error: body.error });
    const v = body.value || {};
    const title = typeof v.title === "string" ? v.title.trim() : "";
    const subject = typeof v.subject === "string" ? v.subject.trim() : "";
    const lesson = typeof v.lesson === "string" ? v.lesson.trim() : "";
    const link = typeof v.url === "string" ? v.url.trim() : "";
    let parsed;
    try { parsed = new URL(link); } catch { return send(res, 400, { error: "bad_video" }); }
    if (!title || title.length > 120 || !subject || subject.length > 100 || !lesson || lesson.length > 140 ||
        link.length > 2000 || parsed.protocol !== "https:" || parsed.username || parsed.password) {
      return send(res, 400, { error: "bad_video" });
    }
    const video = { id: crypto.randomUUID(), title, subject, lesson, url: parsed.href, createdAt: new Date().toISOString() };
    try { return send(res, 201, { video: await addVideo(video) }); }
    catch { return send(res, 503, { error: "video_save_failed" }); }
  }
  if (req.method === "PUT" && url.startsWith("/api/videos/")) {
    if (!TEACHER_CODE || TEACHER_CODE.length < 8) return send(res, 503, { error: "teacher_not_configured" });
    const code = String(req.headers["x-teacher-code"] || "");
    const accepted = teacherOk(req);
    if (accepted) {
      if (limited(teacherAttemptKey(code), 60)) return send(res, 429, { error: "rate_limited" });
    } else {
      if (limited("teacher-fail-global", 30) || limited(teacherAttemptKey(code), 5)) return send(res, 429, { error: "rate_limited" });
    }
    if (!accepted) return send(res, 401, { error: "teacher_unauthorized" });
    let id;
    try { id = decodeURIComponent(url.slice("/api/videos/".length)); }
    catch { return send(res, 400, { error: "bad_request" }); }
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) return send(res, 404, { error: "video_not_found" });
    const body = await readJson(req);
    if (body.error) return send(res, body.error === "too_large" ? 413 : 400, { error: body.error });
    const v = body.value || {};
    const title = typeof v.title === "string" ? v.title.trim() : "";
    const subject = typeof v.subject === "string" ? v.subject.trim() : "";
    const lesson = typeof v.lesson === "string" ? v.lesson.trim() : "";
    const link = typeof v.url === "string" ? v.url.trim() : "";
    let parsed;
    try { parsed = new URL(link); } catch { return send(res, 400, { error: "bad_video" }); }
    if (!title || title.length > 120 || !subject || subject.length > 100 || !lesson || lesson.length > 140 ||
        link.length > 2000 || parsed.protocol !== "https:" || parsed.username || parsed.password) {
      return send(res, 400, { error: "bad_video" });
    }
    try {
      const video = await updateVideo(id, { title, subject, lesson, url: parsed.href });
      return video ? send(res, 200, { video }) : send(res, 404, { error: "video_not_found" });
    } catch { return send(res, 503, { error: "video_save_failed" }); }
  }
  if (req.method === "DELETE" && url.startsWith("/api/videos/")) {
    if (!TEACHER_CODE || TEACHER_CODE.length < 8) return send(res, 503, { error: "teacher_not_configured" });
    const code = String(req.headers["x-teacher-code"] || "");
    const accepted = teacherOk(req);
    if (accepted) {
      if (limited(teacherAttemptKey(code), 60)) return send(res, 429, { error: "rate_limited" });
    } else {
      if (limited("teacher-fail-global", 30) || limited(teacherAttemptKey(code), 5)) return send(res, 429, { error: "rate_limited" });
    }
    if (!accepted) return send(res, 401, { error: "teacher_unauthorized" });
    let id;
    try { id = decodeURIComponent(url.slice("/api/videos/".length)); }
    catch { return send(res, 400, { error: "bad_request" }); }
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) return send(res, 404, { error: "video_not_found" });
    try {
      if (!await removeVideo(id)) return send(res, 404, { error: "video_not_found" });
      return send(res, 200, { ok: true });
    } catch { return send(res, 503, { error: "video_save_failed" }); }
  }
  if (req.method === "POST" && url === "/api/chat") {
    const authRequired = !!process.env.K_SERVICE || !!(SUPABASE_URL && SUPABASE_PUBLISHABLE_KEY);
    let studentId = null;
    if (authRequired) {
      const header = String(req.headers.authorization || "");
      const bearer = header.match(/^Bearer\s+([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i);
      if (!bearer) {
        if (limited("auth-fail:" + clientIp(req), 30)) return send(res, 429, { error: "rate_limited" });
        return send(res, 401, { error: "unauthorized" });
      }
      if (limited(authAttemptKey(bearer[1]), PER_MINUTE)) return send(res, 429, { error: "rate_limited" });
      studentId = await cloudStudentAuthenticated(req);
      if (!studentId) {
        if (limited("auth-fail:" + clientIp(req), 30)) return send(res, 429, { error: "rate_limited" });
        return send(res, 401, { error: "unauthorized" });
      }
    }
    if (limited(studentId ? "student:" + studentId : clientIp(req))) return send(res, 429, { error: "rate_limited" });
    if (!codeOk(req)) return send(res, 401, { error: "unauthorized" });
    if (PROVIDER !== "gemini" && PROVIDER !== "claude") return send(res, 500, { error: "provider_missing" });
    const key = PROVIDER === "gemini" ? GEMINI_KEY : CLAUDE_KEY;
    if (!key) return send(res, 500, { error: "provider_missing" });

    // بنقرا الطلب في الذاكرة بس. مفيش أي حاجة بتتكتب على القرص ومفيش لوج للمحتوى.
    const chunks = [];
    let total = 0, tooBig = false;
    for await (const c of req) {
      total += c.length;
      if (total > MAX_BODY * 2) { req.destroy(); return; }
      if (total > MAX_BODY) tooBig = true; else chunks.push(c);
    }
    if (tooBig) return send(res, 413, { error: "too_large" });

    let messages;
    try { messages = JSON.parse(Buffer.concat(chunks).toString("utf8")).messages; }
    catch { return send(res, 400, { error: "bad_request" }); }
    const v = validate(messages);
    if (!v.ok) return send(res, v.code, { error: v.error });
    const dailyAllowed = await overDailyCap();
    if (dailyAllowed === null) return send(res, 503, { error: "daily_limit_unavailable" });
    if (!dailyAllowed) return send(res, 503, { error: "daily_limit" });

    try {
      if (PROVIDER === "gemini") {
        const out = await streamGemini(messages, res);
        if (out && out.error) return send(res, out.code, { error: out.error });
        return;
      }
      const out = await askClaude(messages);
      if (out.error) return send(res, out.code, { error: out.error });
      return send(res, 200, { text: out.text });
    } catch (e) {
      console.error("request failed:", e && e.name);
      return send(res, 502, { error: "upstream_failed" });
    }
  }
  res.writeHead(404, headers());
  res.end();
  } catch (e) {
    console.error("handler failed:", e && e.name);
    if (!res.headersSent) return send(res, 500, { error: "server_error" });
    if (!res.writableEnded) res.end();
  }
});

server.listen(PORT, () => console.log("شغال على http://localhost:" + PORT + " | المزود: " + PROVIDER));


