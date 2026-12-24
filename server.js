// Contact form backend for mirconegri.com \u2014 v3, no Resend, no new accounts.
// Site fields: name, email, message + privacy checkbox.
// Default (recommended): local saving only, in data/messages.jsonl.
//   Read messages from the Homedroid dashboard, or from the /admin page,
//   or from /messages (JSON), both token-protected.
// Optional: email via SMTP with a mailbox you already own.
//   If SMTP_HOST / SMTP_USER / SMTP_PASS are empty, email is disabled
//   and nothing breaks: the message is simply saved.
// Optional: Telegram via Bot API (token + chat id only).
// Endpoints:
//   GET  /          -> health check
//   GET  /health    -> health check
//   POST /contact   -> receives the form (JSON or form-urlencoded)
//   GET  /admin     -> simple page listing messages (admin token)
//   GET  /messages  -> latest 50 messages as JSON (admin token)
//   GET  /telegram/setup -> chat ids seen by the bot (admin token)
import http from 'node:http';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Loads .env manually (any Node version): first the one in the persistent
// data directory (DATA_DIR/.env, e.g. /srv/form/data/.env on Homedroid,
// survives redeploys and bypasses the panel if variables never reach the
// process), then the one in the project directory. Variables already in
// the environment win, but an empty panel value must not shadow the file.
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

// Reads a variable tolerating a lowercase name and quotes around the value,
// two easy mistakes when pasting into the Homedroid panel.
function envValue(name) {
  const raw = process.env[name] ?? process.env[name.toLowerCase()] ?? '';
  return raw.trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').trim();
}

// Shown in /health: if you see it, Homedroid is running this version of the file.
const BUILD = '2026-12-24-expansion';
const PORT = parseInt(process.env.PORT || '3005', 10);
const HOST = process.env.HOST || '0.0.0.0';
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || 'https://mirconegri.com,https://www.mirconegri.com')
  .split(',').map(s => s.trim()).filter(Boolean);
// DATA_DIR: ./data inside the project by default. If Homedroid gives you a
// persistent directory that survives redeploys, set it via env
// (e.g. DATA_DIR=/data/messages) so messages survive the next deploy.
// Either way, download a copy of messages.jsonl BEFORE every redeploy.
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'messages.jsonl');

// --- Email via SMTP (OPTIONAL, a mailbox you already own) ---
const SMTP_HOST = (process.env.SMTP_HOST || '').trim();
const SMTP_PORT = parseInt(process.env.SMTP_PORT || '587', 10);
const SMTP_USER = (process.env.SMTP_USER || '').trim();
const SMTP_PASS = (process.env.SMTP_PASS || '').trim();
const SMTP_FROM = (process.env.SMTP_FROM || SMTP_USER || '').trim();
const EMAIL_TO = (process.env.EMAIL_TO || 'form@mirconegri.com').trim();
const SMTP_CONFIGURED = Boolean(SMTP_HOST && SMTP_USER && SMTP_PASS);

// --- Telegram (optional) ---
const TELEGRAM_BOT_TOKEN = envValue('TELEGRAM_BOT_TOKEN');
const TELEGRAM_CHAT_ID = envValue('TELEGRAM_CHAT_ID');
const TELEGRAM_CONFIGURED = Boolean(TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID);
// API base overridable only for local tests with a Telegram mock.
const TELEGRAM_API_BASE = (process.env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/$/, '');

// Optional generic webhook (Discord/Slack/ntfy/your own endpoint): a JSON
// POST for every genuine message. The secret, if set, travels in the
// X-Webhook-Secret header so the receiver can verify the sender.
const WEBHOOK_URL = envValue('WEBHOOK_URL');
const WEBHOOK_SECRET = envValue('WEBHOOK_SECRET');

// Optional multi-site mode: one backend, several sites. FORMS is JSON like
// {"blog":{"origins":["https://blog.example"],"redirectSuccess":"https://blog.example/thanks"}}
// The form sends a hidden _form field with the key; the record keeps it.
// Without FORMS everything behaves as the single default site.
let FORMS = {};
try { FORMS = JSON.parse(process.env.FORMS || '{}'); } catch { console.error('[config] FORMS is not valid JSON, ignoring it'); }
const ALL_ORIGINS = [...new Set([...ALLOWED_ORIGINS, ...Object.values(FORMS).flatMap(f => f.origins || [])])];

// Optional daily digest on Telegram, "HH:MM" Europe/Rome. Empty = off.
const DIGEST_TIME = envValue('DIGEST_TIME');

const ADMIN_TOKEN = (process.env.ADMIN_TOKEN || '').trim();
// Redirect after a classic (no-JS) submission: the default points to the
// site's own thank-you page. The thanks.html in this repo is a minimal
// standalone version, to serve only if your site does not have one.
// On error the user returns to the home page, where the form lives.
const REDIRECT_SUCCESS = process.env.REDIRECT_SUCCESS_URL || 'https://mirconegri.com/grazie.html';
const REDIRECT_ERROR = process.env.REDIRECT_ERROR_URL || 'https://mirconegri.com/?error=1';

const MAX_BODY = 3 * 1024 * 1024; // 3 MB, room for one attachment
const MAX_ATTACHMENT = 2 * 1024 * 1024; // 2 MB
const ATTACHMENT_TYPES = { 'application/pdf': '.pdf', 'image/png': '.png', 'image/jpeg': '.jpg', 'text/plain': '.txt' };
const RATE_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const RATE_MAX = 5; // max 5 submissions per window per IP
const rateLimit = new Map(); // ip -> [timestamp, ...]
const ADMIN_FAIL_MAX = 5; // wrong tokens allowed per window per IP
const adminFails = new Map(); // ip -> [timestamp, ...] of failed attempts only
const MAX_TRACKED = 10000; // cap on IPs kept in memory (exhaustion guard)

// ---------- Utility ----------

function getClientIp(req) {
  const cfIp = req.headers['cf-connecting-ip'];
  if (typeof cfIp === 'string' && cfIp) return cfIp.trim();
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff) return xff.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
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

// Drops expired entries; if too many remain, drops the oldest.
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

// Constant-time comparison: hashing brings both values to the same length.
function tokenMatches(given) {
  if (typeof given !== 'string' || !ADMIN_TOKEN) return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(ADMIN_TOKEN).digest();
  return crypto.timingSafeEqual(a, b);
}

function clean(value, max) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .trim()
    .slice(0, max);
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) && email.length <= 254;
}

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function setCors(req, res) {
  const origin = req.headers.origin;
  if (origin && ALL_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
  res.end(body);
}

// Pages with personal data: never cached, never in Referer, never indexed.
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
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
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

// --- Email via SMTP with your existing mailbox (nodemailer, pure JS, no build step) ---
async function sendEmail(record) {
  if (!SMTP_CONFIGURED) return false;
  try {
    // Loaded only here: without SMTP the library is never even read.
    const { default: nodemailer } = await import('nodemailer');
    const transporter = nodemailer.createTransport({
      host: SMTP_HOST,
      port: SMTP_PORT,
      secure: SMTP_PORT === 465, // true only for port 465, false for 587 (STARTTLS)
      auth: { user: SMTP_USER, pass: SMTP_PASS },
    });
    await transporter.sendMail({
      from: SMTP_FROM,
      to: EMAIL_TO,
      replyTo: record.email,
      subject: `New message from ${record.name} — mirconegri.com`,
      text:
        `New message from mirconegri.com\n\n` +
        `Name: ${record.name}\n` +
        `Email: ${record.email}\n` +
        (record.subject ? `Subject: ${record.subject}\n` : '') +
        (record.phone ? `Phone: ${record.phone}\n` : '') +
        (record.form ? `Form: ${record.form}\n` : '') +
        (record.attachment ? `Attachment: ${record.attachment.filename} (${record.attachment.size} bytes, in /admin)\n` : '') +
        `Date: ${record.createdAt}\n\n` +
        `${record.message}\n\n` +
        `---\nReply directly to this email to answer the sender.`,
      html:
        `<p><strong>New message from mirconegri.com</strong></p>` +
        `<p><strong>Name:</strong> ${escapeHtml(record.name)}<br>` +
        `<strong>Email:</strong> ${escapeHtml(record.email)}<br>` +
        `<strong>Date:</strong> ${escapeHtml(record.createdAt)}</p>` +
        `<p>${escapeHtml(record.message).replace(/\n/g, '<br>')}</p>`,
    });
    return true;
  } catch (err) {
    console.error('[email] error:', err.message);
    return false;
  }
}


// Fetch timeout without AbortSignal.timeout, missing on old Node versions:
// without it, the Telegram call failed immediately with a 502.
function fetchWithTimeout(url, options = {}, ms = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return fetch(url, { ...options, signal: controller.signal }).finally(() => clearTimeout(timer));
}

// Startup check that the token in the environment really belongs to a bot:
// a 404 from Telegram means a wrong token in the environment, even if the
// variables look present. Only the outcome and the bot username reach the
// logs and /health, never the token.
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

// Generic Bot API call: returns the result or null, logs the error without
// ever writing the token (it sits in the URL, not in the response body).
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

function formatRecord(record, { rescued = false } = {}) {
  return `<b>📬 New message from mirconegri.com</b>${rescued ? ' (rescued from spam)' : ''}\n\n` +
    `<b>Name:</b> ${escapeHtml(record.name)}\n` +
    `<b>Email:</b> ${escapeHtml(record.email)}\n` +
    (record.subject ? `<b>Subject:</b> ${escapeHtml(record.subject)}\n` : '') +
    (record.phone ? `<b>Phone:</b> ${escapeHtml(record.phone)}\n` : '') +
    (record.form ? `<b>Form:</b> ${escapeHtml(record.form)}\n` : '') +
    (record.attachment ? `<b>Attachment:</b> ${escapeHtml(record.attachment.filename)} (download it from /admin)\n` : '') +
    `\n${escapeHtml(record.message)}`;
}

function recordKeyboard(record, { read = false } = {}) {
  const row = [];
  if (!read) row.push({ text: 'Mark as read', callback_data: `read:${record.id}` });
  // Telegram rejects mailto: buttons (BUTTON_URL_INVALID): copy-email is
  // the working equivalent, and the address in the text stays tappable.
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
        // content/text make Discord and Slack webhooks work as-is.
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

// Score-based anti-spam filter, tuned on the real spam received in
// December 2026 (price-probe bots, crypto/news links, Telegram invites,
// gibberish). Threshold 3: a single link in a genuine message (2 points)
// still notifies. Spam is saved and marked in /admin but not notified, so
// a false positive stays readable and nothing is lost.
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

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) { req.destroy(); reject(new Error('Body too large')); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// Minimal multipart/form-data parser for one optional file attachment:
// fields plus at most one file part named "attachment". No dependencies.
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
    const type = /content-type:\s*([^\r\n]+)/i.exec(headers)?.[1]?.trim().toLowerCase();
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


// ---------- Telegram bot commands ----------
// Persistent state next to the messages: read ids, rescued spam, sent
// notification ids (for /clear), getUpdates offset. On first creation
// every existing message starts as read, so /unseen never lists history.
// The bot answers only the configured TELEGRAM_CHAT_ID: anyone else
// writing to the bot is ignored.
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
        `<b>Name:</b> ${escapeHtml(record.name)}\n<b>Email:</b> ${escapeHtml(record.email)}\n\n${escapeHtml(record.message)}`,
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
    // Rescued from spam = to read: out of the read set even if it was in
    // the initial baseline, so it shows in /unseen until marked read.
    botState.readIds = botState.readIds.filter(id => id !== record.id);
    saveBotState();
    await telegramApi('editMessageText', {
      chat_id: TELEGRAM_CHAT_ID,
      message_id: callback.message.message_id,
      text: `<b>🚫 Rescued from spam</b>\n\n<b>Name:</b> ${escapeHtml(record.name)}\n<b>Email:</b> ${escapeHtml(record.email)}\n\n${escapeHtml(record.message)}\n\n✅ Moved to genuine messages.`,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    });
    await sendTelegram(record, { rescued: true });
    return answer('Rescued: re-notifying it as a genuine message.');
  }

  return answer('Unknown action.');
}

// getUpdates polling: no new exposed port, the backend calls Telegram.
// Only the configured chat can give commands or tap buttons.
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

// Daily digest at DIGEST_TIME (Europe/Rome): counts plus unread, once a day.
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

// ---------- Handler POST /contact ----------

async function handleContact(req, res) {
  const ip = getClientIp(req);
  const jsonMode = wantsJson(req);

  if (isRateLimited(ip)) {
    console.log('[rate-limit] submission blocked');
    if (jsonMode) return sendJson(res, 429, { ok: false, error: 'Too many submissions. Try again in 15 minutes.' });
    res.writeHead(303, { Location: REDIRECT_ERROR + '&reason=rate-limit' });
    return res.end();
  }

  let rawBuffer;
  try { rawBuffer = await readBody(req); }
  catch { return jsonMode ? sendJson(res, 413, { ok: false, error: 'Message too large.' }) : (res.writeHead(303, { Location: REDIRECT_ERROR }), res.end()); }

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

  // Multi-site: a hidden _form field picks the site configuration.
  const formKey = clean(data._form, 50);
  const formConfig = formKey ? FORMS[formKey] : null;
  if (formKey && !formConfig) {
    if (jsonMode) return sendJson(res, 400, { ok: false, error: 'Unknown form.', fields: ['_form'] });
    res.writeHead(303, { Location: REDIRECT_ERROR + '&reason=unknown-form' });
    return res.end();
  }
  const redirectSuccess = formConfig?.redirectSuccess || REDIRECT_SUCCESS;
  const redirectError = formConfig?.redirectError || REDIRECT_ERROR;

  // --- Honeypot: hidden "website" field. Filled in = bot ---
  // The honeypot field is "_gotcha" in the site's current form and "website" in form.html: either one counts.
  const honeypot = String(data.website ?? data._gotcha ?? '').trim();
  if (honeypot !== '') {
    console.log('[spam] honeypot filled, message discarded');
    if (jsonMode) return sendJson(res, 200, { ok: true, id: 'spam' });
    res.writeHead(303, { Location: redirectSuccess });
    return res.end();
  }

  // --- Validation and sanitization ---
  const name = clean(data.name, 100);
  const email = clean(data.email, 254).toLowerCase();
  const message = clean(data.message, 2000);
  const subject = clean(data.subject, 150);
  const phone = clean(data.phone, 30);
  // The consent checkbox is "consent" in the site's current form and "privacy" in form.html: either one counts.
  const privacyAccepted = [data.privacy, data.consent].some((v) => v === true || v === 'on' || v === 'true' || v === '1');

  const errors = [];
  if (name.length < 2) errors.push('name');
  if (!isValidEmail(email)) errors.push('email');
  if (message.length < 2) errors.push('message');
  if (!privacyAccepted) errors.push('privacy');
  if (phone && !/^[+0-9][0-9 .()-]{4,29}$/.test(phone)) errors.push('phone');
  if (attachmentFile && (attachmentFile.data.length > MAX_ATTACHMENT || !ATTACHMENT_TYPES[attachmentFile.type])) errors.push('attachment');

  if (errors.length > 0) {
    if (jsonMode) return sendJson(res, 400, { ok: false, error: 'Invalid fields.', fields: errors });
    res.writeHead(303, { Location: redirectError + '&reason=validation' });
    return res.end();
  }

  const spam = classifySpam(name, email, message, await readMessages());

  // --- Local saving (JSONL: one JSON line per message) ---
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
  };
  if (attachmentFile && !spam.spam) {
    const safeName = path.basename(attachmentFile.filename).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || ('attachment' + ATTACHMENT_TYPES[attachmentFile.type]);
    const storedName = `${record.id}-${safeName}`;
    try {
      await fs.mkdir(path.join(DATA_DIR, 'attachments'), { recursive: true });
      await fs.writeFile(path.join(DATA_DIR, 'attachments', storedName), attachmentFile.data);
      record.attachment = { filename: safeName, storedName, size: attachmentFile.data.length, type: attachmentFile.type };
    } catch (err) {
      console.error('[save] attachment save error:', err.message);
    }
  }
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.appendFile(DATA_FILE, JSON.stringify(record) + '\n', 'utf8');
  } catch (err) {
    console.error('[save] save error:', err);
    if (jsonMode) return sendJson(res, 500, { ok: false, error: 'Internal error. Try again later.' });
    res.writeHead(303, { Location: redirectError });
    return res.end();
  }

  // --- Notifications (fire-and-forget: failures never block the response) ---
  // Spam stays in /admin but triggers no notification.
  if (spam.spam) {
    console.log(`[spam] message saved without notification (score ${spam.score}: ${spam.reasons.join(', ')})`);
  } else {
    sendEmail(record).then(ok => { if (ok) console.log('[email] sent to', EMAIL_TO); }).catch(() => {});
    if (isMuted()) console.log('[telegram] notification muted, message saved as unread');
    else sendTelegram(record).then(ok => { if (ok) console.log('[telegram] notification sent'); }).catch(() => {});
    sendWebhook(record).then(ok => { if (ok) console.log('[webhook] sent'); }).catch(() => {});
  }

  console.log(`[ok] Message ${record.id} saved`);

  if (jsonMode) return sendJson(res, 200, { ok: true, id: record.id });

  const redirect = isAllowedRedirect(data._redirect) ? data._redirect : redirectSuccess;
  res.writeHead(303, { Location: redirect });
  return res.end();
}

// ---------- Server ----------

const server = http.createServer(async (req, res) => {
  try {
    setCors(req, res);
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

    const origin = req.headers.origin;
    if (origin && req.method === 'POST' && !ALL_ORIGINS.includes(origin)) {
      return sendJson(res, 403, { ok: false, error: 'Origin not allowed.' });
    }

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/health')) {
      return sendJson(res, 200, { ok: true, service: 'contact-backend-mirconegri', build: BUILD, notifications: { telegram: TELEGRAM_CONFIGURED, email: SMTP_CONFIGURED, webhook: Boolean(WEBHOOK_URL) }, forms: Object.keys(FORMS), digest: DIGEST_TIME || null, telegramSetup: { botToken: Boolean(TELEGRAM_BOT_TOKEN), chatId: Boolean(TELEGRAM_CHAT_ID), tokenValid: telegramCheck.tokenValid, botUsername: telegramCheck.botUsername }, time: new Date().toISOString() });
    }

    if (req.method === 'POST' && url.pathname === '/contact') {
      return await handleContact(req, res);
    }

    // Telegram setup helper: after writing to the bot, shows the chat ids
    // seen via getUpdates, so no @userinfobot is needed. ADMIN_TOKEN only.
    if (req.method === 'GET' && url.pathname === '/telegram/setup') {
      if (!ADMIN_TOKEN) return adminJson(res, 403, { ok: false, error: 'Set ADMIN_TOKEN first.' });
      const ip = getClientIp(req);
      if (adminBlocked(ip)) return adminJson(res, 429, { ok: false, error: 'Too many attempts.' }, { 'Retry-After': String(RATE_WINDOW_MS / 1000) });
      if (!tokenMatches(url.searchParams.get('token') || req.headers['x-admin-token'])) {
        adminFailed(ip);
        return adminJson(res, 401, { ok: false, error: 'Invalid token.' });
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

    // Guided setup checklist: what is configured, what is missing, and a
    // one-click Telegram test. Admin token only, same lockout as /admin.
    if (req.method === 'GET' && url.pathname === '/setup') {
      const ip = getClientIp(req);
      if (!ADMIN_TOKEN) return adminHtml(res, 403, '<h1>Setup disabled</h1><p>Set ADMIN_TOKEN in the environment variables first.</p>');
      if (adminBlocked(ip)) return adminHtml(res, 429, '<h1>Too many attempts</h1><p>Try again in 15 minutes.</p>');
      if (!tokenMatches(url.searchParams.get('token') || req.headers['x-admin-token'])) {
        adminFailed(ip);
        return adminHtml(res, 401, '<h1>Invalid token</h1><p>Open /setup with your admin token.</p>');
      }
      let dataWritable = true;
      try { await fs.mkdir(DATA_DIR, { recursive: true }); await fs.access(DATA_DIR, fs.constants.W_OK); } catch { dataWritable = false; }
      const row = (ok, label, hint) => `<li>${ok ? '✅' : '⚠️'} <strong>${label}</strong>${hint ? ' — ' + hint : ''}</li>`;
      const token = encodeURIComponent(url.searchParams.get('token') || '');
      return adminHtml(res, 200, `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Setup — my-form</title></head><body style="background:#111;color:#eee;font-family:monospace;max-width:800px;margin:0 auto;padding:16px;"><h1>my-form setup</h1><p>Build ${BUILD}</p><ul>` +
        row(dataWritable, 'Data directory writable', escapeHtml(DATA_DIR)) +
        row(true, 'Allowed origins', escapeHtml(ALL_ORIGINS.join(', '))) +
        row(Object.keys(FORMS).length > 0, 'Multi-site forms', Object.keys(FORMS).length ? escapeHtml(Object.keys(FORMS).join(', ')) : 'single site (set FORMS for several)') +
        row(Boolean(TELEGRAM_BOT_TOKEN), 'Telegram bot token', TELEGRAM_BOT_TOKEN ? (telegramCheck.tokenValid ? 'valid, bot @' + escapeHtml(telegramCheck.botUsername || '?') : 'present, validity unverified') : 'set TELEGRAM_BOT_TOKEN') +
        row(Boolean(TELEGRAM_CHAT_ID), 'Telegram chat id', TELEGRAM_CHAT_ID ? 'set' : 'message your bot, then open /telegram/setup with your admin token') +
        row(SMTP_CONFIGURED, 'Email via SMTP', SMTP_CONFIGURED ? 'active' : 'optional, off') +
        row(Boolean(WEBHOOK_URL), 'Webhook', WEBHOOK_URL ? 'active' : 'optional, off') +
        row(Boolean(DIGEST_TIME), 'Daily digest', DIGEST_TIME ? 'at ' + escapeHtml(DIGEST_TIME) + ' Europe/Rome' : 'optional, off') +
        `</ul><p><a style="color:#8ab4f8;" href="/setup/test-telegram?token=${token}">Send a Telegram test message</a> · <a style="color:#8ab4f8;" href="/admin?token=${token}">Open /admin</a></p></body></html>`);
    }

    if (req.method === 'GET' && url.pathname === '/setup/test-telegram') {
      const ip = getClientIp(req);
      if (!ADMIN_TOKEN || adminBlocked(ip) || !tokenMatches(url.searchParams.get('token') || req.headers['x-admin-token'])) {
        if (ADMIN_TOKEN && !adminBlocked(ip)) adminFailed(ip);
        return adminJson(res, 401, { ok: false, error: 'Invalid token.' });
      }
      if (!TELEGRAM_CONFIGURED) return adminJson(res, 400, { ok: false, error: 'Telegram is not configured yet.' });
      const sent = await sendBotMessage('✅ my-form test message: Telegram notifications work.');
      return adminJson(res, sent ? 200 : 502, { ok: Boolean(sent) });
    }

    // Attachment download, admin token only, stored name only (no traversal).
    if (req.method === 'GET' && url.pathname.startsWith('/attachments/')) {
      const ip = getClientIp(req);
      if (!ADMIN_TOKEN || adminBlocked(ip) || !tokenMatches(url.searchParams.get('token') || req.headers['x-admin-token'])) {
        if (ADMIN_TOKEN && !adminBlocked(ip)) adminFailed(ip);
        return adminJson(res, 401, { ok: false, error: 'Invalid token.' });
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
      const ip = getClientIp(req);
      if (adminBlocked(ip)) {
        const retry = { 'Retry-After': String(RATE_WINDOW_MS / 1000) };
        if (isPage) return adminHtml(res, 429, '<h1>Too many attempts</h1><p>Try again in 15 minutes.</p>', retry);
        return adminJson(res, 429, { ok: false, error: 'Too many attempts.' }, retry);
      }
      const token = url.searchParams.get('token') || req.headers['x-admin-token'];
      if (!tokenMatches(token)) {
        adminFailed(ip);
        if (isPage) return adminHtml(res, 401, '<h1>Invalid token</h1><p>Apri /admin?token=IL_TUO_ADMIN_TOKEN</p>');
        return adminJson(res, 401, { ok: false, error: 'Invalid token.' });
      }
      const messages = await readMessages();
      if (!isPage) return adminJson(res, 200, { ok: true, count: messages.length, messages: messages.map(m => ({ ...m, spam: isSpam(m), read: isRead(m) })) });
      // Simple admin page, readable in a browser
      // The email is written with @ as an HTML entity: in plain text,
      // Cloudflare email obfuscation replaces it with [email protected]
      // and its decode script is blocked by this page's CSP, so the
      // sender address would vanish and could not be contacted.
      const rows = messages.map(m => {
        const emailHtml = escapeHtml(m.email).replace(/@/g, '&#64;');
        return `<article style="border:1px solid #555;padding:12px;margin:12px 0;overflow-wrap:anywhere;">` +
          `<strong>${escapeHtml(m.name)}</strong>` +
          (isSpam(m) ? ` <strong>[SPAM${Array.isArray(m.spamReasons) && m.spamReasons.length ? ': ' + escapeHtml(m.spamReasons.join(', ')) : ''}]</strong>` : (isRead(m) ? '' : ' <strong>[UNREAD]</strong>')) + `<br>` +
          `Email: <a href="mailto:${emailHtml}" style="color:#8ab4f8;">${emailHtml}</a><br>` +
          (m.subject ? `Subject: ${escapeHtml(m.subject)}<br>` : '') +
          (m.phone ? `Phone: ${escapeHtml(m.phone)}<br>` : '') +
          (m.form ? `Form: ${escapeHtml(m.form)}<br>` : '') +
          (m.attachment ? `Attachment: <a href="/attachments/${encodeURIComponent(m.attachment.storedName)}?token=${encodeURIComponent(url.searchParams.get('token') || '')}" style="color:#8ab4f8;">${escapeHtml(m.attachment.filename)}</a> (${m.attachment.size} bytes)<br>` : '') +
          `<small>${escapeHtml(m.createdAt)}</small><p>${escapeHtml(m.message).replace(/\n/g, '<br>')}</p></article>`;
      }).join('') || '<p>No messages yet.</p>';
      return adminHtml(res, 200, `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Messages — mirconegri.com</title></head><body style="background:#111;color:#eee;font-family:monospace;max-width:800px;margin:0 auto;padding:16px;"><h1>Received messages (${messages.length})</h1>${rows}</body></html>`);
    }

    return sendJson(res, 404, { ok: false, error: 'Not found' });
  } catch (err) {
    console.error('[server] error:', err);
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'Internal error.' });
  }
});

await loadBotState();

server.listen(PORT, HOST, () => {
  console.log(`✅ Contact backend listening on http://${HOST}:${PORT}`);
  console.log(`   Allowed origins: ${ALL_ORIGINS.join(', ')}`);
  console.log(`   Local saving: active -> ${DATA_FILE}`);
  console.log(`   Email (SMTP): ${SMTP_CONFIGURED ? `active -> ${EMAIL_TO} via ${SMTP_HOST}:${SMTP_PORT}` : 'disabled (local saving only, no external account)'}`);
  console.log(`   Telegram: ${TELEGRAM_CONFIGURED ? 'active' : `disabled (missing ${[!TELEGRAM_BOT_TOKEN && 'TELEGRAM_BOT_TOKEN', !TELEGRAM_CHAT_ID && 'TELEGRAM_CHAT_ID'].filter(Boolean).join(' and ')})`}`);
  console.log(`   Admin: ${ADMIN_TOKEN ? 'active' : 'disabled (ADMIN_TOKEN empty)'}`);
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
