// Self-hosted contact form backend: local saving, anti-spam, Telegram inbox.
import http from 'node:http';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Load .env from the data dir first, then the project dir; real env wins.
function loadEnvFile(envPath) {
  let text;
  try { text = readFileSync(envPath, 'utf8'); } catch { return; }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key && (process.env[key] === undefined || process.env[key].trim() === '')) process.env[key] = value;
  }
}
const EARLY_DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');
loadEnvFile(path.join(EARLY_DATA_DIR, '.env'));
loadEnvFile(path.join(__dirname, '.env'));

// Read an env var, tolerating lowercase names and surrounding quotes.
function envValue(name) {
  const raw = process.env[name] ?? process.env[name.toLowerCase()] ?? '';
  return raw.trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').trim();
}

// Build tag shown in /health, so you know what is actually running.
const BUILD = '2027-01-01-reliability';
const PORT = parseInt(process.env.PORT || '3005', 10);
const HOST = process.env.HOST || '0.0.0.0';
const SITE_NAME = envValue('SITE_NAME') || 'my website';
const SITE_URL = envValue('SITE_URL');
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || 'http://localhost:3000')
  .split(',').map(s => s.trim()).filter(Boolean);
// Point DATA_DIR at persistent storage so messages survive redeploys.
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'messages.jsonl');

// Optional SMTP email, with a mailbox you already own.
const SMTP_HOST = (process.env.SMTP_HOST || '').trim();
const SMTP_PORT = parseInt(process.env.SMTP_PORT || '587', 10);
const SMTP_USER = (process.env.SMTP_USER || '').trim();
const SMTP_PASS = (process.env.SMTP_PASS || '').trim();
const SMTP_FROM = (process.env.SMTP_FROM || SMTP_USER || '').trim();
const EMAIL_TO = (process.env.EMAIL_TO || '').trim();
const SMTP_CONFIGURED = Boolean(SMTP_HOST && SMTP_USER && SMTP_PASS && EMAIL_TO);

// Optional Telegram notifications and bot commands.
const TELEGRAM_BOT_TOKEN = envValue('TELEGRAM_BOT_TOKEN');
const TELEGRAM_CHAT_ID = envValue('TELEGRAM_CHAT_ID');
const TELEGRAM_CONFIGURED = Boolean(TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID);
// API base override, only for local tests with a Telegram mock.
const TELEGRAM_API_BASE = (process.env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/$/, '');

// Optional webhook (Discord/Slack/ntfy/yours) for genuine messages.
const WEBHOOK_URL = envValue('WEBHOOK_URL');
const WEBHOOK_SECRET = envValue('WEBHOOK_SECRET');

// Optional multi-site mode: FORMS maps a form key to origins/redirects.
let FORMS = {};
try { FORMS = JSON.parse(process.env.FORMS || '{}'); } catch { console.error('[config] FORMS is not valid JSON, ignoring it'); }
const ALL_ORIGINS = [...new Set([...ALLOWED_ORIGINS, ...Object.values(FORMS).flatMap(f => f.origins || [])])];

// Optional daily Telegram digest, "HH:MM" Europe/Rome.
const DIGEST_TIME = envValue('DIGEST_TIME');

const ADMIN_TOKEN = (process.env.ADMIN_TOKEN || '').trim();
// Forwarded IP headers are spoofable: trust them only behind a known proxy.
// 'cloudflare' trusts CF-Connecting-IP, 'true' also X-Forwarded-For.
const TRUST_PROXY = envValue('TRUST_PROXY').toLowerCase();
// Success redirect for classic no-JS submissions; errors answer inline
// unless REDIRECT_ERROR_URL is set (see handleContact).
const REDIRECT_SUCCESS = process.env.REDIRECT_SUCCESS_URL || '/thanks';

// Positive-integer env override, clamped so a typo cannot disable a guard.
function envInt(name, fallback, min, max) {
  const value = parseInt(process.env[name] || '', 10);
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}
const MAX_BODY = envInt('MAX_BODY_BYTES', 3 * 1024 * 1024, 1024, 64 * 1024 * 1024);
const MAX_ATTACHMENT = 2 * 1024 * 1024; // 2 MB
const BODY_TIMEOUT_MS = envInt('BODY_TIMEOUT_MS', 10000, 100, 120000); // idle gap while reading a body
const REQUEST_TIMEOUT_MS = envInt('REQUEST_TIMEOUT_MS', 30000, 1000, 300000);
const HEADERS_TIMEOUT_MS = envInt('HEADERS_TIMEOUT_MS', 10000, 1000, 120000);
const MAX_CONNECTIONS = envInt('MAX_CONNECTIONS', 100, 1, 10000);
const DEDUPE_WINDOW_MS = envInt('DEDUPE_WINDOW_MS', 15 * 60 * 1000, 1000, 24 * 3600 * 1000);
const DISPLAY_TIME_ZONE = envValue('DISPLAY_TIME_ZONE') || 'Europe/Rome';
// Field limits are rejected over, never silently cut (characters, not bytes).
const FIELD_LIMITS = { name: 100, email: 254, message: 2000, subject: 150, phone: 30, _form: 50 };
const pendingSubmissions = new Map(); // dedupe key -> promise of the saved id
const ATTACHMENT_TYPES = { 'application/pdf': '.pdf', 'image/png': '.png', 'image/jpeg': '.jpg', 'text/plain': '.txt' };
const RATE_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const RATE_MAX = 5; // max 5 submissions per window per IP
const rateLimit = new Map(); // ip -> [timestamp, ...]
const ADMIN_FAIL_MAX = 5; // wrong tokens allowed per window per IP
const adminFails = new Map(); // ip -> [timestamp, ...] of failed attempts only
const MAX_TRACKED = 10000; // cap on IPs kept in memory (exhaustion guard)

function getClientIp(req) {
  const socketIp = req.socket.remoteAddress || 'unknown';
  if (TRUST_PROXY !== 'cloudflare' && TRUST_PROXY !== 'true') return socketIp;
  const cfIp = req.headers['cf-connecting-ip'];
  if (typeof cfIp === 'string' && isIpLike(cfIp.trim())) return cfIp.trim();
  if (TRUST_PROXY === 'true') {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && isIpLike(xff.split(',')[0].trim())) return xff.split(',')[0].trim();
  }
  return socketIp;
}

// A forwarded value only counts if it at least looks like an IP address.
function isIpLike(value) {
  return value.length <= 45 && /^[0-9a-fA-F.:]+$/.test(value);
}

function isRateLimited(ip) {
  const now = Date.now();
  const hits = (rateLimit.get(ip) || []).filter(t => now - t < RATE_WINDOW_MS);
  if (hits.length >= RATE_MAX) {
    rateLimit.set(ip, hits);
    return true;
  }
  hits.push(now);
  rateLimit.set(ip, hits);
  trimMap(rateLimit, now);
  return false;
}

// Drop expired entries, then the oldest if still too many.
function trimMap(map, now) {
  if (map.size <= 1000) return;
  for (const [k, v] of map) {
    if (v.every(t => now - t >= RATE_WINDOW_MS)) map.delete(k);
  }
  for (const k of map.keys()) {
    if (map.size <= MAX_TRACKED) break;
    map.delete(k);
  }
}

function adminBlocked(ip) {
  const now = Date.now();
  return (adminFails.get(ip) || []).filter(t => now - t < RATE_WINDOW_MS).length >= ADMIN_FAIL_MAX;
}

function adminFailed(ip) {
  const now = Date.now();
  const list = (adminFails.get(ip) || []).filter(t => now - t < RATE_WINDOW_MS);
  list.push(now);
  adminFails.set(ip, list);
  trimMap(adminFails, now);
}

// Constant-time token comparison, via equal-length hashes.
function tokenMatches(given) {
  if (typeof given !== 'string' || !ADMIN_TOKEN) return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(ADMIN_TOKEN).digest();
  return crypto.timingSafeEqual(a, b);
}

// The browser session cookie holds an HMAC of the token, never the token
// itself, so the secret stays out of URLs, history and proxy logs.
function adminCookieValue() {
  return crypto.createHmac('sha256', ADMIN_TOKEN).update('my-form-admin-v1').digest('hex');
}

function hasAdminCookie(req) {
  if (!ADMIN_TOKEN) return false;
  const match = /(?:^|;\s*)myform_admin=([0-9a-f]{64})(?:;|$)/.exec(req.headers.cookie || '');
  if (!match) return false;
  return crypto.timingSafeEqual(Buffer.from(match[1]), Buffer.from(adminCookieValue()));
}

function adminCookieHeader(req, maxAge) {
  const secure = SITE_URL.startsWith('https://') ||
    (TRUST_PROXY && String(req.headers['x-forwarded-proto'] || '').includes('https'));
  return `myform_admin=${maxAge ? adminCookieValue() : ''}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}` +
    (secure ? '; Secure' : '');
}

// Admin auth: session cookie in the browser, X-Admin-Token header for API
// clients. A wrong header token counts toward the lockout; a missing or
// stale credential does not, so nobody can lock the owner out by visiting.
function authorizeAdmin(req) {
  if (hasAdminCookie(req) || tokenMatches(req.headers['x-admin-token'])) return true;
  if (req.headers['x-admin-token']) adminFailed(getClientIp(req));
  return false;
}

const LOGIN_NEXT = new Set(['/admin', '/setup', '/telegram/setup']);

// Login form: the token is posted once, then the cookie carries the session.
function adminLoginPage(res, status, next, error) {
  const target = LOGIN_NEXT.has(next) ? next : '/admin';
  return adminHtml(res, status, `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Admin login — my-form</title></head><body style="background:#111;color:#eee;font-family:monospace;max-width:480px;margin:0 auto;padding:48px 16px;"><h1>Admin login</h1>${error ? `<p style="color:#f87171;">${escapeHtml(error)}</p>` : ''}<form method="post" action="/admin/login"><input type="hidden" name="next" value="${target}"><label>Admin token<br><input type="password" name="token" autocomplete="current-password" required autofocus style="width:100%;padding:10px;margin:8px 0;background:#1a1a1a;color:#eee;border:1px solid #555;"></label><button type="submit" style="padding:10px 18px;background:#22c55e;border:0;font-family:monospace;cursor:pointer;">Log in</button></form></body></html>`);
}

// Sniff the real attachment type from its bytes; the declared type alone
// is client-controlled and proves nothing.
function sniffAttachmentType(data) {
  if (data.length >= 5 && data.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  // Text in any encoding (UTF-8, Latin-1): no NUL or control bytes.
  if (data.length && !data.some(b => b < 0x09 || (b > 0x0d && b < 0x20) || b === 0x7f)) return 'text/plain';
  return null;
}

// Strip controls plus zero-width and bidi marks that can reorder shown text.
function clean(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '')
    .trim();
}

const charLength = (value) => [...value].length;

// Stored timestamps stay UTC ISO; humans see the display time zone.
function formatDateTime(iso) {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: DISPLAY_TIME_ZONE, dateStyle: 'medium', timeStyle: 'short',
    }).format(new Date(iso)) + ` (${DISPLAY_TIME_ZONE})`;
  } catch { return iso; }
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) && email.length <= 254;
}

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(s) {
  return escapeHtml(s).replace(/"/g, '&quot;');
}

function setCors(req, res) {
  const origin = req.headers.origin;
  if (origin && ALL_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Idempotency-Key');
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
  res.end(body);
}

// Personal-data pages: no cache, no Referer, no indexing.
const ADMIN_HEADERS = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow',
};

function adminJson(res, status, obj, extra = {}) {
  res.writeHead(status, { ...ADMIN_HEADERS, ...extra, 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function adminHtml(res, status, html, extra = {}) {
  res.writeHead(status, {
    ...ADMIN_HEADERS,
    ...extra,
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
  });
  res.end(html);
}

function wantsJson(req) {
  const accept = String(req.headers.accept || '');
  const ct = String(req.headers['content-type'] || '');
  return ct.includes('application/json') || accept.includes('application/json');
}

function isAllowedRedirect(url) {
  if (!url || typeof url !== 'string') return false;
  try {
    const u = new URL(url);
    return ALL_ORIGINS.includes(u.origin);
  } catch { return false; }
}

// Send the notification email through your own mailbox.
async function sendEmail(record) {
  if (!SMTP_CONFIGURED) return false;
  try {
    // Load nodemailer lazily, only when SMTP is on.
    const { default: nodemailer } = await import('nodemailer');
    const transporter = nodemailer.createTransport({
      host: SMTP_HOST,
      port: SMTP_PORT,
      secure: SMTP_PORT === 465,
      auth: { user: SMTP_USER, pass: SMTP_PASS },
      connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 20000,
    });
    await transporter.sendMail({
      from: SMTP_FROM,
      to: EMAIL_TO,
      replyTo: record.email,
      subject: `New message from ${record.name} — ${SITE_NAME}`,
      text:
        `New message from ${SITE_NAME}\n\n` +
        `Name: ${record.name}\n` +
        `Email: ${record.email}\n` +
        (record.subject ? `Subject: ${record.subject}\n` : '') +
        (record.phone ? `Phone: ${record.phone}\n` : '') +
        (record.form ? `Form: ${record.form}\n` : '') +
        (record.attachment ? `Attachment: ${record.attachment.filename} (${record.attachment.size} bytes, in /admin)\n` : '') +
        `Date: ${formatDateTime(record.createdAt)}\n\n` +
        `${record.message}\n\n` +
        `---\nReply directly to this email to answer the sender.`,
      html:
        `<p><strong>New message from ${escapeHtml(SITE_NAME)}</strong></p>` +
        `<p><strong>Name:</strong> ${escapeHtml(record.name)}<br>` +
        `<strong>Email:</strong> ${escapeHtml(record.email)}<br>` +
        `<strong>Date:</strong> ${escapeHtml(formatDateTime(record.createdAt))}</p>` +
        `<p>${escapeHtml(record.message).replace(/\n/g, '<br>')}</p>`,
    });
    return true;
  } catch (err) {
    console.error('[email] error:', err.message);
    return false;
  }
}

// Fetch with a timeout that also works on old Node versions.
function fetchWithTimeout(url, options = {}, ms = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return fetch(url, { ...options, signal: controller.signal }).finally(() => clearTimeout(timer));
}

// At startup, verify the Telegram token really belongs to a bot.
const telegramCheck = { tokenValid: null, botUsername: null };
async function checkTelegramToken() {
  if (!TELEGRAM_BOT_TOKEN) return;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const response = await fetch(`${TELEGRAM_API_BASE}/bot${TELEGRAM_BOT_TOKEN}/getMe`, { signal: controller.signal })
      .finally(() => clearTimeout(timer));
    const data = await response.json().catch(() => null);
    if (response.ok && data && data.ok && data.result) {
      telegramCheck.tokenValid = true;
      telegramCheck.botUsername = data.result.username || null;
      console.log(`[telegram] token valid, bot @${telegramCheck.botUsername}`);
    } else {
      telegramCheck.tokenValid = false;
      console.error(`[telegram] token NOT valid (HTTP ${response.status}): copy it again from @BotFather, no bot prefix, no spaces`);
    }
  } catch (error) {
    console.error(`[telegram] token check failed: ${error && error.code ? error.code : 'network error'}`);
  }
}

// One Bot API call; logs errors, never the token.
async function telegramApi(method, payload = {}, timeoutMs = 8000) {
  try {
    const resp = await fetchWithTimeout(`${TELEGRAM_API_BASE}/bot${TELEGRAM_BOT_TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }, timeoutMs);
    const data = await resp.json().catch(() => null);
    if (!resp.ok || !data?.ok) {
      console.error(`[telegram] ${method} HTTP ${resp.status}`, data?.description || '');
      return null;
    }
    return data.result;
  } catch (err) {
    console.error(`[telegram] ${method} error:`, err.message);
    return null;
  }
}

// Unicode isolates keep right-to-left user text from reordering the labels.
const isolate = (value) => `\u2066${escapeHtml(value)}\u2069`;

function formatRecord(record, { rescued = false } = {}) {
  return `<b>📬 New message from ${escapeHtml(SITE_NAME)}</b>${rescued ? ' (rescued from spam)' : ''}\n\n` +
    `<b>Name:</b> ${isolate(record.name)}\n` +
    `<b>Email:</b> ${isolate(record.email)}\n` +
    (record.subject ? `<b>Subject:</b> ${isolate(record.subject)}\n` : '') +
    (record.phone ? `<b>Phone:</b> ${isolate(record.phone)}\n` : '') +
    (record.form ? `<b>Form:</b> ${isolate(record.form)}\n` : '') +
    (record.attachment ? `<b>Attachment:</b> ${isolate(record.attachment.filename)} (download it from /admin)\n` : '') +
    `\n${isolate(record.message)}`;
}

function recordKeyboard(record, { read = false } = {}) {
  const row = [];
  if (!read) row.push({ text: 'Mark as read', callback_data: `read:${record.id}` });
  // Telegram rejects mailto: buttons, so copy-email it is.
  row.push({ text: 'Copy email', copy_text: { text: record.email } });
  return { inline_keyboard: [row] };
}

async function sendTelegram(record, options = {}) {
  if (!TELEGRAM_CONFIGURED) return false;
  const sent = await telegramApi('sendMessage', {
    chat_id: TELEGRAM_CHAT_ID,
    text: formatRecord(record, options),
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: recordKeyboard(record),
  });
  if (sent?.message_id && botState) {
    botState.notificationMessageIds[record.id] = sent.message_id;
    saveBotState();
  }
  return Boolean(sent);
}

async function sendWebhook(record) {
  if (!WEBHOOK_URL) return false;
  try {
    const resp = await fetchWithTimeout(WEBHOOK_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(WEBHOOK_SECRET ? { 'X-Webhook-Secret': WEBHOOK_SECRET } : {}),
      },
      body: JSON.stringify({
        event: 'message.created',
        // content/text make Discord and Slack work as-is.
        content: `New message from ${record.name} <${record.email}>: ${record.message}`,
        text: `New message from ${record.name} <${record.email}>: ${record.message}`,
        record,
      }),
    });
    if (!resp.ok) console.error(`[webhook] HTTP ${resp.status}`);
    return resp.ok;
  } catch (err) {
    console.error('[webhook] error:', err.message);
    return false;
  }
}

// Anti-spam scoring, tuned on real spam; threshold 3, spam never notifies.
function classifySpam(name, email, message, previous = []) {
  let score = 0;
  const reasons = [];
  const add = (points, reason) => { score += points; reasons.push(reason); };

  const links = message.match(/https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|net|org|io|link|ph|me|ru|xyz|top|site|online)\b/gi) || [];
  if (links.length > 0) add(2, 'link in message');
  if (links.length >= 3) add(1, 'many links');
  if (/https?:|www\./i.test(name)) add(3, 'link in name');
  if (/telegram|whatsapp/i.test(name)) add(3, 'messaging-app bot name');
  if (/(?:message|contact|write|text)\s+me\s+on\s+(?:telegram|whatsapp)/i.test(message)) add(2, 'invites contact outside the form');
  if (/(?:earn|make|guadagna\w*)[^.]{0,40}(?:\$|€|money|soldi)|(?:\$|€)\s?[\d.,]+[^.]{0,40}(?:per month|al mese|per day|al giorno)/i.test(message)) add(3, 'earning promise');
  if (/(?:know|tell me|what(?:'s| is))[^.]{0,25}(?:your|the)\s+price|vestri pretium|ფასი/i.test(message)) add(3, 'bot price probe');
  const words = message.split(/\s+/).filter(Boolean);
  if (words.length === 1 && message.length >= 8) {
    const letters = message.replace(/[^a-zà-ÿ]/gi, '');
    const vowels = (letters.match(/[aeiouàèéìòù]/gi) || []).length;
    if (letters.length >= 8 && vowels / letters.length < 0.25) add(3, 'gibberish text');
  }
  const normalized = message.toLowerCase().replace(/\s+/g, ' ');
  if (previous.some(m => String(m.message || '').toLowerCase().replace(/\s+/g, ' ') === normalized)) {
    add(3, 'identical message already received');
  } else if (message.length < 80 && previous.filter(m => m.email === email).length >= 2) {
    add(2, 'repeat sender with short messages');
  }
  return { spam: score >= 3, score, reasons };
}

// Read a body with a size cap and an idle timer; typed errors, and the
// socket is left alive so the handler can still answer 408/413.
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    let timer;
    const fail = (code, message) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.pause();
      const err = new Error(message);
      err.code = code;
      reject(err);
    };
    const armTimer = () => {
      clearTimeout(timer);
      timer = setTimeout(() => fail('BODY_TIMEOUT', 'Body read timed out'), BODY_TIMEOUT_MS);
      timer.unref?.();
    };
    armTimer();
    req.on('data', (chunk) => {
      if (settled) return;
      armTimer();
      size += chunk.length;
      if (size > MAX_BODY) { fail('BODY_TOO_LARGE', 'Body too large'); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => fail(err.code || 'BODY_ERROR', 'Body read failed'));
    req.on('aborted', () => fail('BODY_ERROR', 'Body read aborted'));
  });
}

// Minimal multipart parser: fields plus one optional attachment.
function parseMultipart(buffer, contentType) {
  const match = /boundary=(.+)$/.exec(contentType);
  if (!match) return { fields: {}, file: null };
  const boundary = Buffer.from('--' + match[1].trim().replace(/^"|"$/g, ''));
  const fields = {};
  let file = null;
  let start = buffer.indexOf(boundary);
  while (start !== -1) {
    const headerEnd = buffer.indexOf('\r\n\r\n', start);
    if (headerEnd === -1) break;
    const headers = buffer.slice(start, headerEnd).toString('utf8');
    const dataStart = headerEnd + 4;
    const next = buffer.indexOf(boundary, dataStart);
    if (next === -1) break;
    const data = buffer.slice(dataStart, next - 2); // strip trailing CRLF
    const name = /name="([^"]+)"/.exec(headers)?.[1];
    const filename = /filename="([^"]*)"/.exec(headers)?.[1];
    const type = /content-type:\s*([^\r\n;]+)/i.exec(headers)?.[1]?.trim().toLowerCase();
    if (name && filename) {
      if (name === 'attachment' && filename) file = { filename, type: type || '', data };
    } else if (name) {
      fields[name] = data.toString('utf8');
    }
    start = next;
    if (buffer.slice(start + boundary.length, start + boundary.length + 2).toString() === '--') break;
  }
  return { fields, file };
}

function parseBody(raw, contentType) {
  if (contentType.includes('application/json')) {
    try { return JSON.parse(raw || '{}'); } catch { return {}; }
  }
  const params = new URLSearchParams(raw);
  const obj = {};
  for (const [k, v] of params.entries()) obj[k] = v;
  return obj;
}

async function readAllMessages() {
  try {
    const content = await fs.readFile(DATA_FILE, 'utf8');
    if (!content.trim()) return [];
    return content.trim().split('\n').map(l => JSON.parse(l));
  } catch {
    return [];
  }
}

async function readMessages() {
  return (await readAllMessages()).slice(-50).reverse();
}

// Bot state lives next to the messages; old ones start as read.
const STATE_FILE = path.join(DATA_DIR, 'telegram-state.json');
let botState = null;
let stateWrite = Promise.resolve();

async function loadBotState() {
  try {
    botState = JSON.parse(await fs.readFile(STATE_FILE, 'utf8'));
  } catch {
    botState = {
      readIds: (await readAllMessages()).map(m => m.id),
      notSpamIds: [],
      notificationMessageIds: {},
      updateOffset: 0,
      restartRequestedAt: null,
      mutedUntil: null,
      lastDigestDate: null,
    };
    saveBotState();
  }
  botState.readIds ||= [];
  botState.notSpamIds ||= [];
  botState.notificationMessageIds ||= {};
  botState.updateOffset ||= 0;
}

function saveBotState() {
  const snapshot = JSON.stringify(botState, null, 2);
  stateWrite = stateWrite.then(async () => {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(STATE_FILE + '.tmp', snapshot, 'utf8');
    await fs.rename(STATE_FILE + '.tmp', STATE_FILE);
  }).catch(err => console.error('[telegram] state save failed:', err.message));
  return stateWrite;
}

const isRead = (m) => botState.readIds.includes(m.id);
const isSpam = (m) => Boolean(m.spam) && !botState.notSpamIds.includes(m.id);

async function sendBotMessage(text, replyMarkup) {
  return telegramApi('sendMessage', {
    chat_id: TELEGRAM_CHAT_ID,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  });
}

const HELP_TEXT =
  '<b>Commands</b>\n' +
  '/unseen — genuine messages not read yet\n' +
  '/spam — latest messages discarded by the anti-spam filter\n' +
  '/stats — counts for today, 7 days, total\n' +
  '/state — backend state\n' +
  '/clear — delete already-read notifications from the chat\n' +
  '/restart — restart the backend (the host must restart it)\n' +
  '/mute [hours] — pause notifications (messages still saved)\n' +
  '/unmute — resume notifications\n' +
  '/help — this list\n\n' +
  'Under every notification: <b>Mark as read</b> and <b>Copy email</b>.';

function romeDate(iso) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome' }).format(new Date(iso));
}

async function handleBotCommand(rawText) {
  const command = rawText.trim().split(/\s+/)[0].split('@')[0].toLowerCase();
  const messages = await readAllMessages();
  const genuine = messages.filter(m => !isSpam(m));
  const spam = messages.filter(isSpam);
  const unseen = genuine.filter(m => !isRead(m));

  if (command === '/help' || command === '/start') return sendBotMessage(HELP_TEXT);

  if (command === '/unseen') {
    if (!unseen.length) return sendBotMessage('No unread messages.');
    const shown = unseen.slice(-10);
    if (unseen.length > shown.length) {
      await sendBotMessage(`${unseen.length} unread messages, showing the latest ${shown.length}.`);
    }
    for (const record of shown) await sendTelegram(record);
    return;
  }

  if (command === '/spam') {
    if (!spam.length) return sendBotMessage('No messages in spam.');
    const shown = spam.slice(-10);
    await sendBotMessage(`Latest ${shown.length} messages discarded by the anti-spam filter (total ${spam.length}). If one is genuine, tap Not spam.`);
    for (const record of shown) {
      await sendBotMessage(
        `<b>🚫 Spam</b> (${escapeHtml((record.spamReasons || []).join(', ') || 'score ' + record.spamScore)})\n\n` +
        `<b>Name:</b> ${isolate(record.name)}\n<b>Email:</b> ${isolate(record.email)}\n\n${isolate(record.message)}`,
        { inline_keyboard: [[{ text: 'Not spam', callback_data: `notspam:${record.id}` }]] },
      );
    }
    return;
  }

  if (command === '/stats') {
    const today = romeDate(new Date().toISOString());
    const weekAgo = Date.now() - 7 * 24 * 3600 * 1000;
    const count = (list, fn) => list.filter(fn).length;
    return sendBotMessage(
      '<b>Form statistics</b>\n' +
      `Today: ${count(genuine, m => romeDate(m.createdAt) === today)} genuine, ${count(spam, m => romeDate(m.createdAt) === today)} spam\n` +
      `Last 7 days: ${count(genuine, m => Date.parse(m.createdAt) >= weekAgo)} genuine, ${count(spam, m => Date.parse(m.createdAt) >= weekAgo)} spam\n` +
      `Total: ${genuine.length} genuine, ${spam.length} spam\n` +
      `Unread: ${unseen.length}`,
    );
  }

  if (command === '/state') {
    const last = messages[messages.length - 1];
    const uptimeMin = Math.floor(process.uptime() / 60);
    return sendBotMessage(
      '<b>Backend state</b>\n' +
      `Build: ${BUILD}\n` +
      `Up for: ${uptimeMin} minutes\n` +
      `Bot: @${telegramCheck.botUsername || '?'} (token ${telegramCheck.tokenValid ? 'valid' : 'unverified'})\n` +
      `Messages: ${genuine.length} genuine, ${spam.length} spam, ${unseen.length} unread\n` +
      `Latest message: ${last ? escapeHtml(last.createdAt) : 'none'}`,
    );
  }

  if (command === '/clear') {
    let deleted = 0;
    for (const [recordId, messageId] of Object.entries(botState.notificationMessageIds)) {
      if (!botState.readIds.includes(recordId)) continue;
      const ok = await telegramApi('deleteMessage', { chat_id: TELEGRAM_CHAT_ID, message_id: messageId });
      if (ok) { deleted += 1; delete botState.notificationMessageIds[recordId]; }
    }
    saveBotState();
    return sendBotMessage(deleted
      ? `Deleted ${deleted} already-read notifications. The messages stay saved on the server.`
      : 'No read notifications to delete (Telegram cannot delete messages older than 48 hours).');
  }

  if (command === '/mute') {
    const hours = Math.min(168, Math.max(1, parseInt(rawText.trim().split(/\s+/)[1], 10) || 8));
    botState.mutedUntil = new Date(Date.now() + hours * 3600 * 1000).toISOString();
    saveBotState();
    return sendBotMessage(`Notifications paused for ${hours} hours. Messages are still saved; /unseen shows them, /unmute resumes.`);
  }

  if (command === '/unmute') {
    botState.mutedUntil = null;
    saveBotState();
    return sendBotMessage('Notifications resumed.');
  }

  if (command === '/restart') {
    botState.restartRequestedAt = new Date().toISOString();
    await saveBotState();
    await sendBotMessage('Restarting the backend. If the host restarts it, I will write as soon as it is back.');
    console.log('[telegram] restart requested via /restart command');
    setTimeout(() => process.exit(0), 500);
    return;
  }

  return sendBotMessage('Unknown command.\n\n' + HELP_TEXT);
}

async function handleBotCallback(callback) {
  const [action, recordId] = String(callback.data || '').split(':');
  const record = (await readAllMessages()).find(m => m.id === recordId);
  const answer = (text) => telegramApi('answerCallbackQuery', { callback_query_id: callback.id, text });
  if (!record) return answer('Message not found.');

  if (action === 'read') {
    if (!isRead(record)) { botState.readIds.push(record.id); saveBotState(); }
    await telegramApi('editMessageText', {
      chat_id: TELEGRAM_CHAT_ID,
      message_id: callback.message.message_id,
      text: formatRecord(record) + '\n\n✅ Read',
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      reply_markup: recordKeyboard(record, { read: true }),
    });
    return answer('Marked as read.');
  }

  if (action === 'notspam') {
    if (!botState.notSpamIds.includes(record.id)) botState.notSpamIds.push(record.id);
    // Rescued from spam means unread again, so /unseen shows it.
    botState.readIds = botState.readIds.filter(id => id !== record.id);
    saveBotState();
    await telegramApi('editMessageText', {
      chat_id: TELEGRAM_CHAT_ID,
      message_id: callback.message.message_id,
      text: `<b>🚫 Rescued from spam</b>\n\n<b>Name:</b> ${isolate(record.name)}\n<b>Email:</b> ${isolate(record.email)}\n\n${isolate(record.message)}\n\n✅ Moved to genuine messages.`,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    });
    await sendTelegram(record, { rescued: true });
    return answer('Rescued: re-notifying it as a genuine message.');
  }

  return answer('Unknown action.');
}

// Poll Telegram for commands; only the configured chat is obeyed.
async function pollTelegram() {
  await telegramApi('deleteWebhook', { drop_pending_updates: false });
  await telegramApi('setMyCommands', {
    commands: [
      { command: 'unseen', description: 'Genuine messages not read yet' },
      { command: 'spam', description: 'Latest messages discarded by the anti-spam filter' },
      { command: 'stats', description: 'Counts for today, 7 days, total' },
      { command: 'state', description: 'Backend state' },
      { command: 'clear', description: 'Delete already-read notifications from the chat' },
      { command: 'restart', description: 'Restart the backend' },
      { command: 'mute', description: 'Pause notifications for some hours' },
      { command: 'unmute', description: 'Resume notifications' },
      { command: 'help', description: 'Command list' },
    ],
  });
  console.log('[telegram] commands active: /unseen /spam /stats /state /clear /restart /mute /unmute /help');
  for (;;) {
    const updates = await telegramApi('getUpdates', {
      offset: botState.updateOffset,
      timeout: 25,
      allowed_updates: ['message', 'callback_query'],
    }, 35000);
    if (!updates) {
      await new Promise(r => setTimeout(r, 10000));
      continue;
    }
    for (const update of updates) {
      botState.updateOffset = update.update_id + 1;
      saveBotState();
      try {
        const message = update.message;
        const callback = update.callback_query;
        if (message?.text && String(message.chat.id) === String(TELEGRAM_CHAT_ID)) {
          await handleBotCommand(message.text);
        } else if (callback && String(callback.message?.chat.id) === String(TELEGRAM_CHAT_ID)) {
          await handleBotCallback(callback);
        }
      } catch (err) {
        console.error('[telegram] command handling failed:', err.message);
      }
    }
  }
}

const isMuted = () => botState.mutedUntil && Date.parse(botState.mutedUntil) > Date.now();

// Daily digest: today's counts plus unread, once a day.
function scheduleDigest() {
  if (!DIGEST_TIME || !TELEGRAM_CONFIGURED) return;
  setInterval(async () => {
    try {
      const now = new Date();
      const hhmm = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Rome', hour: '2-digit', minute: '2-digit', hour12: false }).format(now);
      const today = romeDate(now.toISOString());
      if (hhmm !== DIGEST_TIME || botState.lastDigestDate === today) return;
      botState.lastDigestDate = today;
      saveBotState();
      const messages = await readAllMessages();
      const genuine = messages.filter(m => !isSpam(m));
      const unseen = genuine.filter(m => !isRead(m));
      const todayCount = genuine.filter(m => romeDate(m.createdAt) === today).length;
      const spamToday = messages.filter(m => isSpam(m) && romeDate(m.createdAt) === today).length;
      await sendBotMessage(`<b>Daily digest</b>\nToday: ${todayCount} genuine, ${spamToday} spam\nUnread: ${unseen.length}${unseen.length ? ' — /unseen to read them' : ''}`);
    } catch (err) {
      console.error('[telegram] digest failed:', err.message);
    }
  }, 30 * 1000);
}

// Why a submission failed, in words the sender can act on.
const ERROR_TEXT = {
  validation: 'Some fields are missing or invalid. Check them and send again.',
  'rate-limit': 'Too many messages from your connection. Wait 15 minutes, then send again.',
  'too-large': 'The message or its attachment is too large. Shorten it and send again.',
  timeout: 'The connection stalled while sending. Check it and send again.',
  'unknown-form': 'This form is not configured on the server. Your message was not sent.',
  server: 'The server could not save your message. Try again in a moment.',
};

// Append ?reason= / &reason= to a configured redirect, before any fragment.
function withReason(url, reason) {
  const [base, fragment] = String(url).split('#', 2);
  return base + (base.includes('?') ? '&' : '?') + 'reason=' + reason + (fragment ? '#' + fragment : '');
}

// No-JS failure page: says plainly nothing was sent, keeps the typed data
// in a retry form instead of dropping it behind a redirect.
function submissionErrorPage(res, status, reason, fields = {}, invalid = []) {
  const back = SITE_URL ? `<p><a href="${escapeAttr(SITE_URL)}">← back to ${escapeHtml(SITE_NAME)}</a></p>` : '';
  const invalidNote = invalid.length
    ? `<p>Check: ${invalid.map((name) => escapeHtml(name)).join(', ')}.</p>` : '';
  const retry = reason === 'unknown-form' ? '' : `
<form method="post" action="/contact">
  ${fields._form ? `<input type="hidden" name="_form" value="${escapeAttr(fields._form)}">` : ''}
  <p><label>Name<br><input name="name" required minlength="2" maxlength="100" autocomplete="name" value="${escapeAttr(fields.name || '')}"></label></p>
  <p><label>Email<br><input name="email" type="email" required maxlength="254" autocomplete="email" value="${escapeAttr(fields.email || '')}"></label></p>
  <p><label>Subject<br><input name="subject" maxlength="150" value="${escapeAttr(fields.subject || '')}"></label></p>
  <p><label>Phone<br><input name="phone" type="tel" maxlength="30" autocomplete="tel" value="${escapeAttr(fields.phone || '')}"></label></p>
  <p><label>Message<br><textarea name="message" required minlength="10" maxlength="2000" rows="6">${escapeHtml(fields.message || '')}</textarea></label></p>
  <div style="position:absolute;left:-9999px;" aria-hidden="true"><label>Leave this field empty <input name="website" tabindex="-1" autocomplete="off"></label></div>
  <p><label><input type="checkbox" name="privacy" required> I have read and accept the privacy policy.</label></p>
  <p><button type="submit">Send again</button></p>
</form>`;
  return adminHtml(res, status, `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Message not sent — ${escapeHtml(SITE_NAME)}</title><style>body{background:#111;color:#eee;font-family:monospace;max-width:640px;margin:0 auto;padding:48px 16px}a{color:#f87171}.box{border:1px solid #f87171;padding:24px;margin-top:24px}input,textarea{width:100%;padding:10px;margin-top:6px;background:#1a1a1a;color:#eee;border:1px solid #555;font-family:monospace}input[type=checkbox]{width:auto}button{padding:10px 18px;background:#22c55e;border:0;font-family:monospace;cursor:pointer}</style></head><body><h1>Message not sent.</h1><div class="box"><p>${escapeHtml(ERROR_TEXT[reason] || ERROR_TEXT.server)}</p>${invalidNote}${retry}${back}</div></body></html>`);
}

// Receive a form submission, save it, notify if genuine.
async function handleContact(req, res) {
  const ip = getClientIp(req);
  const jsonMode = wantsJson(req);
  // A configured error redirect is the site owner's choice; the default
  // answers inline so the typed message survives for a retry.
  const fail = (status, reason, fields, invalid, redirectError) => {
    if (jsonMode) {
      const error = reason === 'validation' ? 'Invalid fields.' : (ERROR_TEXT[reason] || ERROR_TEXT.server);
      return sendJson(res, status, { ok: false, error, ...(invalid?.length ? { fields: invalid } : {}) });
    }
    if (redirectError) {
      res.writeHead(303, { Location: withReason(redirectError, reason) });
      return res.end();
    }
    return submissionErrorPage(res, status, reason, fields, invalid);
  };

  let rawBuffer;
  try { rawBuffer = await readBody(req); }
  catch (err) {
    // Answer first, then drop the socket: the client may still be sending.
    res.on('finish', () => req.destroy());
    if (err.code === 'BODY_TOO_LARGE') return fail(413, 'too-large');
    if (err.code === 'BODY_TIMEOUT') return fail(408, 'timeout');
    return fail(400, 'server');
  }

  const contentType = String(req.headers['content-type'] || '');
  let data;
  let attachmentFile = null;
  if (contentType.includes('multipart/form-data')) {
    const parsed = parseMultipart(rawBuffer, contentType);
    data = parsed.fields;
    attachmentFile = parsed.file;
  } else {
    data = parseBody(rawBuffer.toString('utf8'), contentType);
  }
  if (!data || typeof data !== 'object') data = {};

  // A hidden _form field picks the site in multi-site mode.
  const formKey = clean(data._form);
  const formConfig = formKey ? FORMS[formKey] : null;
  const redirectSuccess = formConfig?.redirectSuccess || REDIRECT_SUCCESS;
  const redirectError = formConfig?.redirectError || process.env.REDIRECT_ERROR_URL || null;
  if (charLength(formKey) > FIELD_LIMITS._form || (formKey && !formConfig)) {
    return fail(400, 'unknown-form', {}, ['_form'], redirectError);
  }

  // Honeypot filled in means bot: fake success, save nothing, no rate cost.
  const honeypot = String(data.website ?? data._gotcha ?? '').trim();
  if (honeypot !== '') {
    console.log('[spam] honeypot filled, message discarded');
    if (jsonMode) return sendJson(res, 200, { ok: true, id: 'spam' });
    res.writeHead(303, { Location: redirectSuccess });
    return res.end();
  }

  // Validate every field; over-limit input is rejected, never cut down.
  const name = clean(data.name);
  const email = clean(data.email).toLowerCase();
  const message = clean(data.message);
  const subject = clean(data.subject);
  const phone = clean(data.phone);
  const fields = { name, email, message, subject, phone, _form: formKey };
  // Consent checkbox may be named consent or privacy.
  const privacyAccepted = [data.privacy, data.consent].some((v) => v === true || v === 'on' || v === 'true' || v === '1');

  const errors = [];
  if (charLength(name) < 2 || charLength(name) > FIELD_LIMITS.name || !/[\p{L}\p{N}]/u.test(name)) errors.push('name');
  if (!isValidEmail(email) || charLength(email) > FIELD_LIMITS.email) errors.push('email');
  if (charLength(message) < 10 || charLength(message) > FIELD_LIMITS.message) errors.push('message');
  if (charLength(subject) > FIELD_LIMITS.subject) errors.push('subject');
  if (charLength(phone) > FIELD_LIMITS.phone || (phone && !/^[+0-9][0-9 .()-]{4,29}$/.test(phone))) errors.push('phone');
  if (!privacyAccepted) errors.push('privacy');
  if (attachmentFile && (attachmentFile.data.length > MAX_ATTACHMENT || sniffAttachmentType(attachmentFile.data) !== attachmentFile.type)) errors.push('attachment');

  if (errors.length > 0) return fail(400, 'validation', fields, errors, redirectError);

  // Idempotency: an explicit key, or the content itself, dedupes retries
  // and double submits inside the window instead of saving twice.
  const idempotencyKey = clean(String(req.headers['idempotency-key'] || data._idempotency || ''));
  const attachmentHash = attachmentFile
    ? crypto.createHash('sha256').update(attachmentFile.data).digest('hex') : '';
  const dedupeKey = crypto.createHash('sha256')
    .update(JSON.stringify([idempotencyKey, formKey, name, email, subject, phone, message, attachmentHash]))
    .digest('hex');
  const duplicate = (id) => jsonMode
    ? sendJson(res, 200, { ok: true, id, duplicate: true })
    : (res.writeHead(303, { Location: isAllowedRedirect(data._redirect) ? data._redirect : redirectSuccess }), res.end());

  const pending = pendingSubmissions.get(dedupeKey);
  if (pending) {
    const savedId = await pending;
    if (savedId) return duplicate(savedId);
  }
  const recent = (await readAllMessages()).slice(-200);
  const stored = recent.find((m) => m.dedupeKey === dedupeKey &&
    Date.now() - Date.parse(m.createdAt) < DEDUPE_WINDOW_MS);
  if (stored) return duplicate(stored.id);

  // Reserve the key synchronously, so a concurrent twin waits on this save.
  let settle;
  const reservation = new Promise((resolve) => { settle = resolve; });
  if (pendingSubmissions.has(dedupeKey)) {
    const savedId = await pendingSubmissions.get(dedupeKey);
    if (savedId) return duplicate(savedId);
    return fail(409, 'server', fields, [], redirectError);
  }
  pendingSubmissions.set(dedupeKey, reservation);
  const release = (id) => { pendingSubmissions.delete(dedupeKey); settle(id); };

  // Only valid, non-duplicate submissions consume the rate budget.
  if (isRateLimited(ip)) {
    release(null);
    console.log('[rate-limit] submission blocked');
    return fail(429, 'rate-limit', fields, [], redirectError);
  }

  try {
    const spam = classifySpam(name, email, message, recent.slice(-50));

    // Save locally as JSONL, one line per message.
    const record = {
      id: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      name, email, message,
      ...(subject ? { subject } : {}),
      ...(phone ? { phone } : {}),
      ...(formKey ? { form: formKey } : {}),
      privacyAccepted: true,
      spam: spam.spam,
      spamScore: spam.score,
      spamReasons: spam.reasons,
      dedupeKey,
    };
    let attachmentPath = null;
    if (attachmentFile && !spam.spam) {
      // Force the extension of the sniffed type: selfie.jpg.php cannot keep .php.
      const ext = ATTACHMENT_TYPES[attachmentFile.type];
      const base = path.basename(attachmentFile.filename).replace(/[^a-zA-Z0-9._-]/g, '_')
        .replace(/\.[^.]*$/, '').slice(0, 80 - ext.length).replace(/\.+$/, '') || 'attachment';
      const safeName = base + ext;
      const storedName = `${record.id}-${safeName}`;
      attachmentPath = path.join(DATA_DIR, 'attachments', storedName);
      await fs.mkdir(path.join(DATA_DIR, 'attachments'), { recursive: true });
      await fs.writeFile(attachmentPath, attachmentFile.data);
      record.attachment = { filename: safeName, storedName, size: attachmentFile.data.length, type: attachmentFile.type };
    }
    try {
      await fs.mkdir(DATA_DIR, { recursive: true });
      await fs.appendFile(DATA_FILE, JSON.stringify(record) + '\n', 'utf8');
    } catch (err) {
      // No orphan attachment for a record that never landed.
      if (attachmentPath) await fs.unlink(attachmentPath).catch(() => {});
      throw err;
    }

    // Notify fire-and-forget; spam stays silent in /admin.
    if (spam.spam) {
      console.log(`[spam] message saved without notification (score ${spam.score}: ${spam.reasons.join(', ')})`);
    } else {
      sendEmail(record).then(ok => { if (ok) console.log('[email] sent to', EMAIL_TO); }).catch(() => {});
      if (isMuted()) console.log('[telegram] notification muted, message saved as unread');
      else sendTelegram(record).then(ok => { if (ok) console.log('[telegram] notification sent'); }).catch(() => {});
      sendWebhook(record).then(ok => { if (ok) console.log('[webhook] sent'); }).catch(() => {});
    }

    console.log(`[ok] Message ${record.id} saved`);
    release(record.id);
    if (jsonMode) return sendJson(res, 200, { ok: true, id: record.id });
    const redirect = isAllowedRedirect(data._redirect) ? data._redirect : redirectSuccess;
    res.writeHead(303, { Location: redirect });
    return res.end();
  } catch (err) {
    release(null);
    console.error('[save] save error:', err);
    return fail(500, 'server', fields, [], redirectError);
  }
}

// ---------- Server ----------

const server = http.createServer(async (req, res) => {
  try {
    setCors(req, res);
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

    const origin = req.headers.origin;
    let sameHost = false;
    try { sameHost = Boolean(origin) && new URL(origin).host === req.headers.host; } catch { /* malformed origin */ }
    if (origin && req.method === 'POST' && !sameHost && !ALL_ORIGINS.includes(origin)) {
      return sendJson(res, 403, { ok: false, error: 'Origin not allowed.' });
    }

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/health')) {
      return sendJson(res, 200, { ok: true, service: 'my-form', build: BUILD, notifications: { telegram: TELEGRAM_CONFIGURED, email: SMTP_CONFIGURED, webhook: Boolean(WEBHOOK_URL) }, forms: Object.keys(FORMS), digest: DIGEST_TIME || null, telegramSetup: { botToken: Boolean(TELEGRAM_BOT_TOKEN), chatId: Boolean(TELEGRAM_CHAT_ID), tokenValid: telegramCheck.tokenValid, botUsername: telegramCheck.botUsername }, time: new Date().toISOString() });
    }

    if (req.method === 'GET' && (url.pathname === '/thanks' || url.pathname === '/thanks.html')) {
      // An error redirect must never read as success.
      if (url.searchParams.has('error')) {
        const reason = url.searchParams.get('reason') || 'validation';
        return submissionErrorPage(res, 400, ERROR_TEXT[reason] ? reason : 'server');
      }
      const back = SITE_URL ? `<p><a href="${escapeAttr(SITE_URL)}">← back to ${escapeHtml(SITE_NAME)}</a></p>` : '';
      return adminHtml(res, 200, `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Message sent — ${escapeHtml(SITE_NAME)}</title><style>body{background:#111;color:#eee;font-family:monospace;max-width:640px;margin:0 auto;padding:48px 16px}a{color:#22c55e}.box{border:1px solid #22c55e;padding:24px;margin-top:24px}</style></head><body><h1>Message sent.</h1><div class="box"><p>Thanks, your message has been received.<br>I will get back to you soon.</p>${back}</div></body></html>`);
    }

    if (req.method === 'POST' && url.pathname === '/contact') {
      return await handleContact(req, res);
    }

    // Admin login/logout: token posted once, session cookie after that.
    if (req.method === 'POST' && url.pathname === '/admin/login') {
      if (!ADMIN_TOKEN) return adminHtml(res, 403, '<h1>Admin disabled</h1><p>Set ADMIN_TOKEN in the environment variables.</p>');
      const ip = getClientIp(req);
      if (adminBlocked(ip)) return adminHtml(res, 429, '<h1>Too many attempts</h1><p>Try again in 15 minutes.</p>', { 'Retry-After': String(RATE_WINDOW_MS / 1000) });
      let data = {};
      try { data = parseBody((await readBody(req)).toString('utf8'), String(req.headers['content-type'] || '')); } catch { /* oversized body */ }
      if (!tokenMatches(typeof data.token === 'string' ? data.token.trim() : '')) {
        adminFailed(ip);
        return adminLoginPage(res, 401, data.next, 'Invalid token.');
      }
      res.writeHead(303, { ...ADMIN_HEADERS, Location: LOGIN_NEXT.has(data.next) ? data.next : '/admin', 'Set-Cookie': adminCookieHeader(req, 7 * 24 * 60 * 60) });
      return res.end();
    }

    if (req.method === 'POST' && url.pathname === '/admin/logout') {
      res.writeHead(303, { ...ADMIN_HEADERS, Location: '/admin', 'Set-Cookie': adminCookieHeader(req, 0) });
      return res.end();
    }

    // Telegram setup helper: chat ids the bot has seen.
    if (req.method === 'GET' && url.pathname === '/telegram/setup') {
      if (!ADMIN_TOKEN) return adminJson(res, 403, { ok: false, error: 'Set ADMIN_TOKEN first.' });
      if (!authorizeAdmin(req)) {
        if (adminBlocked(getClientIp(req))) return adminJson(res, 429, { ok: false, error: 'Too many attempts.' }, { 'Retry-After': String(RATE_WINDOW_MS / 1000) });
        return adminJson(res, 401, { ok: false, error: 'Log in at /admin first, or send the X-Admin-Token header.' });
      }
      if (!TELEGRAM_BOT_TOKEN) return adminJson(res, 400, { ok: false, error: 'TELEGRAM_BOT_TOKEN is not set on the host.' });
      if (TELEGRAM_CONFIGURED) return adminJson(res, 200, { ok: true, telegramConfigured: true, botUsername: telegramCheck.botUsername, next: 'Telegram is already configured: command polling owns getUpdates, this page is only useful before setting TELEGRAM_CHAT_ID.' });
      try {
        const resp = await fetchWithTimeout(`${TELEGRAM_API_BASE}/bot${TELEGRAM_BOT_TOKEN}/getUpdates`);
        const body = await resp.json().catch(() => ({}));
        if (!resp.ok || !body.ok) return adminJson(res, 502, { ok: false, error: 'Telegram rejected the request: is the bot token valid?' });
        const chats = new Map();
        for (const update of body.result || []) {
          const chat = update.message?.chat || update.edited_message?.chat;
          if (chat) chats.set(chat.id, { id: chat.id, type: chat.type, username: chat.username || null, firstName: chat.first_name || null });
        }
        return adminJson(res, 200, {
          ok: true,
          telegramConfigured: TELEGRAM_CONFIGURED,
          chats: [...chats.values()],
          next: chats.size
            ? 'Put your id in TELEGRAM_CHAT_ID on the host and restart the deployment.'
            : 'No chat seen yet: open the bot on Telegram, press Start, send it a message and reload this page.',
        });
      } catch (err) {
        const code = /^[A-Z_]+$/.test(err?.cause?.code || '') ? ` (${err.cause.code})` : '';
        return adminJson(res, 502, { ok: false, error: `Telegram unreachable from the host${code}.` });
      }
    }

    // Guided setup checklist, admin token only.
    if (req.method === 'GET' && url.pathname === '/setup') {
      if (!ADMIN_TOKEN) return adminHtml(res, 403, '<h1>Setup disabled</h1><p>Set ADMIN_TOKEN in the environment variables first.</p>');
      if (!authorizeAdmin(req)) {
        if (adminBlocked(getClientIp(req))) return adminHtml(res, 429, '<h1>Too many attempts</h1><p>Try again in 15 minutes.</p>');
        return adminLoginPage(res, 401, '/setup');
      }
      let dataWritable = true;
      try { await fs.mkdir(DATA_DIR, { recursive: true }); await fs.access(DATA_DIR, fs.constants.W_OK); } catch { dataWritable = false; }
      const row = (ok, label, hint) => `<li>${ok ? '✅' : '⚠️'} <strong>${label}</strong>${hint ? ' — ' + hint : ''}</li>`;
      return adminHtml(res, 200, `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Setup — my-form</title></head><body style="background:#111;color:#eee;font-family:monospace;max-width:800px;margin:0 auto;padding:16px;"><h1>my-form setup</h1><p>Build ${BUILD}</p><ul>` +
        row(Boolean(process.env.SITE_NAME), 'Site name', escapeHtml(SITE_NAME)) +
        row(dataWritable, 'Data directory writable', escapeHtml(DATA_DIR)) +
        row(true, 'Allowed origins', escapeHtml(ALL_ORIGINS.join(', '))) +
        row(Object.keys(FORMS).length > 0, 'Multi-site forms', Object.keys(FORMS).length ? escapeHtml(Object.keys(FORMS).join(', ')) : 'single site (set FORMS for several)') +
        row(Boolean(TELEGRAM_BOT_TOKEN), 'Telegram bot token', TELEGRAM_BOT_TOKEN ? (telegramCheck.tokenValid ? 'valid, bot @' + escapeHtml(telegramCheck.botUsername || '?') : 'present, validity unverified') : 'set TELEGRAM_BOT_TOKEN') +
        row(Boolean(TELEGRAM_CHAT_ID), 'Telegram chat id', TELEGRAM_CHAT_ID ? 'set' : 'message your bot, then open /telegram/setup') +
        row(SMTP_CONFIGURED, 'Email via SMTP', SMTP_CONFIGURED ? 'active' : 'optional, off') +
        row(Boolean(WEBHOOK_URL), 'Webhook', WEBHOOK_URL ? 'active' : 'optional, off') +
        row(Boolean(DIGEST_TIME), 'Daily digest', DIGEST_TIME ? 'at ' + escapeHtml(DIGEST_TIME) + ' Europe/Rome' : 'optional, off') +
        row(TRUST_PROXY === 'cloudflare' || TRUST_PROXY === 'true', 'Proxy trust', TRUST_PROXY ? escapeHtml(TRUST_PROXY) : 'off — set TRUST_PROXY=cloudflare behind a Cloudflare Tunnel so rate limiting sees real client IPs') +
        `</ul><p><a style="color:#8ab4f8;" href="/setup/test-telegram">Send a Telegram test message</a> · <a style="color:#8ab4f8;" href="/admin">Open /admin</a></p></body></html>`);
    }

    if (req.method === 'GET' && url.pathname === '/setup/test-telegram') {
      if (!ADMIN_TOKEN || !authorizeAdmin(req)) {
        return adminJson(res, 401, { ok: false, error: 'Log in at /admin first, or send the X-Admin-Token header.' });
      }
      if (!TELEGRAM_CONFIGURED) return adminJson(res, 400, { ok: false, error: 'Telegram is not configured yet.' });
      const sent = await sendBotMessage('✅ my-form test message: Telegram notifications work.');
      return adminJson(res, sent ? 200 : 502, { ok: Boolean(sent) });
    }

    // Attachment download, admin session or token header only.
    if (req.method === 'GET' && url.pathname.startsWith('/attachments/')) {
      if (!ADMIN_TOKEN || !authorizeAdmin(req)) {
        return adminJson(res, 401, { ok: false, error: 'Log in at /admin first, or send the X-Admin-Token header.' });
      }
      const storedName = path.basename(decodeURIComponent(url.pathname.slice('/attachments/'.length)));
      try {
        const data = await fs.readFile(path.join(DATA_DIR, 'attachments', storedName));
        res.writeHead(200, { ...ADMIN_HEADERS, 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${storedName}"` });
        return res.end(data);
      } catch {
        return adminJson(res, 404, { ok: false, error: 'Attachment not found.' });
      }
    }

    if (req.method === 'GET' && (url.pathname === '/messages' || url.pathname === '/admin')) {
      const isPage = url.pathname === '/admin';
      if (!ADMIN_TOKEN) {
        if (isPage) return adminHtml(res, 403, '<h1>Admin disabled</h1><p>Set ADMIN_TOKEN in the environment variables.</p>');
        return adminJson(res, 403, { ok: false, error: 'Message reading is disabled.' });
      }
      if (!authorizeAdmin(req)) {
        if (adminBlocked(getClientIp(req))) {
          const retry = { 'Retry-After': String(RATE_WINDOW_MS / 1000) };
          if (isPage) return adminHtml(res, 429, '<h1>Too many attempts</h1><p>Try again in 15 minutes.</p>', retry);
          return adminJson(res, 429, { ok: false, error: 'Too many attempts.' }, retry);
        }
        if (isPage) return adminLoginPage(res, 401, '/admin');
        return adminJson(res, 401, { ok: false, error: 'Log in at /admin first, or send the X-Admin-Token header.' });
      }
      const messages = await readMessages();
      if (!isPage) return adminJson(res, 200, { ok: true, count: messages.length, messages: messages.map(m => ({ ...m, spam: isSpam(m), read: isRead(m) })) });
      // Admin page; @ as an entity beats Cloudflare obfuscation.
      const rows = messages.map(m => {
        const emailHtml = escapeHtml(m.email).replace(/@/g, '&#64;');
        return `<article style="border:1px solid #555;padding:12px;margin:12px 0;overflow-wrap:anywhere;">` +
          `<strong><bdi>${escapeHtml(m.name)}</bdi></strong>` +
          (isSpam(m) ? ` <strong>[SPAM${Array.isArray(m.spamReasons) && m.spamReasons.length ? ': ' + escapeHtml(m.spamReasons.join(', ')) : ''}]</strong>` : (isRead(m) ? '' : ' <strong>[UNREAD]</strong>')) + `<br>` +
          `Email: <a href="mailto:${emailHtml}" style="color:#8ab4f8;">${emailHtml}</a><br>` +
          (m.subject ? `Subject: <bdi>${escapeHtml(m.subject)}</bdi><br>` : '') +
          (m.phone ? `Phone: ${escapeHtml(m.phone)}<br>` : '') +
          (m.form ? `Form: ${escapeHtml(m.form)}<br>` : '') +
          (m.attachment ? `Attachment: <a href="/attachments/${encodeURIComponent(m.attachment.storedName)}" style="color:#8ab4f8;">${escapeHtml(m.attachment.filename)}</a> (${m.attachment.size} bytes)<br>` : '') +
          `<small>${escapeHtml(formatDateTime(m.createdAt))}</small><p><bdi>${escapeHtml(m.message).replace(/\n/g, '<br>')}</bdi></p></article>`;
      }).join('') || '<p>No messages yet.</p>';
      return adminHtml(res, 200, `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Messages — ${escapeHtml(SITE_NAME)}</title></head><body style="background:#111;color:#eee;font-family:monospace;max-width:800px;margin:0 auto;padding:16px;"><h1>Received messages (${messages.length})</h1><p><a href="/setup" style="color:#8ab4f8;">Setup</a></p><form method="post" action="/admin/logout"><button type="submit" style="background:none;border:1px solid #555;color:#eee;font-family:monospace;padding:6px 12px;cursor:pointer;">Log out</button></form>${rows}</body></html>`);
    }

    return sendJson(res, 404, { ok: false, error: 'Not found' });
  } catch (err) {
    console.error('[server] error:', err);
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'Internal error.' });
  }
});

await loadBotState();

// Declared limits, not Node defaults: slow clients cannot hold the server.
server.requestTimeout = REQUEST_TIMEOUT_MS;
server.headersTimeout = HEADERS_TIMEOUT_MS;
server.keepAliveTimeout = 5000;
server.maxConnections = MAX_CONNECTIONS;

server.listen(PORT, HOST, () => {
  console.log(`✅ Contact backend listening on http://${HOST}:${PORT}`);
  console.log(`   Allowed origins: ${ALL_ORIGINS.join(', ')}`);
  console.log(`   Local saving: active -> ${DATA_FILE}`);
  console.log(`   Email (SMTP): ${SMTP_CONFIGURED ? `active -> ${EMAIL_TO} via ${SMTP_HOST}:${SMTP_PORT}` : 'disabled (local saving only, no external account)'}`);
  console.log(`   Telegram: ${TELEGRAM_CONFIGURED ? 'active' : `disabled (missing ${[!TELEGRAM_BOT_TOKEN && 'TELEGRAM_BOT_TOKEN', !TELEGRAM_CHAT_ID && 'TELEGRAM_CHAT_ID'].filter(Boolean).join(' and ')})`}`);
  console.log(`   Admin: ${ADMIN_TOKEN ? 'active' : 'disabled (ADMIN_TOKEN empty)'}`);
  console.log(`   Proxy trust: ${TRUST_PROXY === 'cloudflare' || TRUST_PROXY === 'true' ? TRUST_PROXY : 'off (forwarded IP headers ignored; set TRUST_PROXY=cloudflare behind a Cloudflare Tunnel)'}`);
  console.log(`   Webhook: ${WEBHOOK_URL ? 'active' : 'disabled (optional)'}`);
  if (Object.keys(FORMS).length) console.log(`   Forms: ${Object.keys(FORMS).join(', ')}`);
  checkTelegramToken();
  scheduleDigest();
  if (TELEGRAM_CONFIGURED) {
    pollTelegram().catch(err => console.error('[telegram] polling stopped:', err.message));
    if (botState.restartRequestedAt && Date.now() - Date.parse(botState.restartRequestedAt) < 10 * 60 * 1000) {
      botState.restartRequestedAt = null;
      saveBotState();
      sendBotMessage(`✅ Backend restarted. Build ${BUILD}.`).catch(() => {});
    }
  }
  if (ADMIN_TOKEN && ADMIN_TOKEN.length < 24) {
    console.warn('   WARNING: ADMIN_TOKEN is shorter than 24 characters. Use a long random one (e.g. 64 hex characters).');
  }
});
