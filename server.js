// Backend modulo contatto mirconegri.com — v3, SENZA Resend e SENZA nuovi account
// Campi reali del sito: name, email, message + checkbox privacy.
// Default (consigliato): SOLO salvataggio locale in data/messages.jsonl.
//   Leggi i messaggi dalla dashboard di Homedroid, oppure da
//   https://form.mirconegri.com/admin?token=ADMIN_TOKEN
//   oppure da https://form.mirconegri.com/messages?token=ADMIN_TOKEN (JSON)
// Opzionale, solo se lo vuoi: email via SMTP con una casella che hai GIÀ
//   (es. form@mirconegri.com). Niente Resend, niente nuovi servizi.
//   Se SMTP_HOST / SMTP_USER / SMTP_PASS sono vuoti, la mail è disattivata
//   e non succede niente: il messaggio viene solo salvato.
// Opzionale: Telegram via Bot API (solo token + chat id).
// Endpoint:
//   GET  /          -> health check
//   GET  /health    -> health check
//   POST /contact   -> riceve il form (JSON o form-urlencoded)
//   GET  /admin?token=ADMIN_TOKEN     -> pagina semplice con i messaggi
//   GET  /messages?token=ADMIN_TOKEN  -> ultimi 50 messaggi in JSON
//   GET  /telegram/setup?token=ADMIN_TOKEN -> chat id visti dal bot (setup notifiche)
import http from 'node:http';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Carica .env a mano (qualsiasi versione di Node): prima quello nella
// cartella dati persistente (DATA_DIR/.env, es. /srv/form/data/.env su
// Homedroid, sopravvive ai redeploy e bypassa il pannello se le variabili
// non arrivano al processo), poi quello nella cartella del progetto.
// Le variabili già presenti nell'ambiente vincono, ma un valore vuoto
// impostato dal pannello non deve nascondere quello buono del file.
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

// Legge una variabile tollerando nome minuscolo e virgolette attorno al valore,
// due errori facili da fare incollando nel pannello di Homedroid.
function envValue(name) {
  const raw = process.env[name] ?? process.env[name.toLowerCase()] ?? '';
  return raw.trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').trim();
}

// Compare in /health: se la vedi, Homedroid sta eseguendo questa versione del file.
const BUILD = '2026-12-24-telegram-token-check';
const PORT = parseInt(process.env.PORT || '3005', 10);
const HOST = process.env.HOST || '0.0.0.0';
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || 'https://mirconegri.com,https://www.mirconegri.com')
  .split(',').map(s => s.trim()).filter(Boolean);
// DATA_DIR: di default ./data dentro il progetto. Se Homedroid ti dà una
// cartella persistente che sopravvive ai redeploy, impostala qui via env
// (es. DATA_DIR=/data/messaggi) così i messaggi non si perdono al prossimo deploy.
// In ogni caso, PRIMA di ogni redeploy scarica una copia di messages.jsonl.
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'messages.jsonl');

// --- Email via SMTP (OPZIONALE, casella che hai già) ---
const SMTP_HOST = (process.env.SMTP_HOST || '').trim();
const SMTP_PORT = parseInt(process.env.SMTP_PORT || '587', 10);
const SMTP_USER = (process.env.SMTP_USER || '').trim();
const SMTP_PASS = (process.env.SMTP_PASS || '').trim();
const SMTP_FROM = (process.env.SMTP_FROM || SMTP_USER || '').trim();
const EMAIL_TO = (process.env.EMAIL_TO || 'form@mirconegri.com').trim();
const SMTP_CONFIGURED = Boolean(SMTP_HOST && SMTP_USER && SMTP_PASS);

// --- Telegram (opzionale) ---
const TELEGRAM_BOT_TOKEN = envValue('TELEGRAM_BOT_TOKEN');
const TELEGRAM_CHAT_ID = envValue('TELEGRAM_CHAT_ID');
const TELEGRAM_CONFIGURED = Boolean(TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID);

const ADMIN_TOKEN = (process.env.ADMIN_TOKEN || '').trim();
// Redirect dopo un invio classico (senza JS): il default punta alla
// grazie.html del sito, che esiste (https://mirconegri.com/grazie.html).
// Il grazie.html in questa repo è una versione minima autonoma, da servire
// solo se il sito non ne ha una propria. In caso di errore si torna alla
// home (il form sta nella home, /contatti.html non esiste).
const REDIRECT_SUCCESS = process.env.REDIRECT_SUCCESS_URL || 'https://mirconegri.com/grazie.html';
const REDIRECT_ERROR = process.env.REDIRECT_ERROR_URL || 'https://mirconegri.com/?errore=1';

const MAX_BODY = 100 * 1024; // 100 KB
const RATE_WINDOW_MS = 15 * 60 * 1000; // 15 minuti
const RATE_MAX = 5; // max 5 invii per finestra per IP
const rateLimit = new Map(); // ip -> [timestamp, ...]
const ADMIN_FAIL_MAX = 5; // token sbagliati consentiti per finestra e per IP
const adminFails = new Map(); // ip -> [timestamp, ...] dei soli tentativi falliti
const MAX_TRACKED = 10000; // tetto agli IP tenuti in memoria (anti-esaurimento)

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

// Toglie le voci scadute; se ne restano troppe, butta le più vecchie.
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

// Confronto a tempo costante: l'hash porta i due valori alla stessa lunghezza.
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
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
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

// Pagine con dati personali: mai in cache, mai nel Referer, mai indicizzate.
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
    return ALLOWED_ORIGINS.includes(u.origin);
  } catch { return false; }
}

// --- Email via SMTP con la tua casella esistente (nodemailer, puro JS, niente compilazione) ---
async function sendEmail(record) {
  if (!SMTP_CONFIGURED) return false;
  try {
    // Caricato solo qui: senza SMTP la libreria non viene nemmeno letta.
    const { default: nodemailer } = await import('nodemailer');
    const transporter = nodemailer.createTransport({
      host: SMTP_HOST,
      port: SMTP_PORT,
      secure: SMTP_PORT === 465, // true solo per porta 465, false per 587 (STARTTLS)
      auth: { user: SMTP_USER, pass: SMTP_PASS },
    });
    await transporter.sendMail({
      from: SMTP_FROM,
      to: EMAIL_TO,
      replyTo: record.email,
      subject: `Nuovo messaggio da ${record.name} — mirconegri.com`,
      text:
        `Nuovo messaggio da mirconegri.com\n\n` +
        `Name: ${record.name}\n` +
        `Email: ${record.email}\n` +
        `Data: ${record.createdAt}\n\n` +
        `${record.message}\n\n` +
        `---\nRispondi direttamente a questa email per rispondere al mittente.`,
      html:
        `<p><strong>Nuovo messaggio da mirconegri.com</strong></p>` +
        `<p><strong>Name:</strong> ${escapeHtml(record.name)}<br>` +
        `<strong>Email:</strong> ${escapeHtml(record.email)}<br>` +
        `<strong>Data:</strong> ${escapeHtml(record.createdAt)}</p>` +
        `<p>${escapeHtml(record.message).replace(/\n/g, '<br>')}</p>`,
    });
    return true;
  } catch (err) {
    console.error('[email] errore:', err.message);
    return false;
  }
}


// Timeout per fetch senza AbortSignal.timeout, che manca su Node vecchi:
// senza questo, la chiamata a Telegram falliva subito con un 502.
function fetchWithTimeout(url, options = {}, ms = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return fetch(url, { ...options, signal: controller.signal }).finally(() => clearTimeout(timer));
}

// Verifica all'avvio che il token in ambiente sia davvero quello di un bot:
// un 404 da Telegram significa token sbagliato in ambiente, anche se le
// variabili risultano presenti. Nei log e in /health finiscono solo
// l'esito e lo username del bot, mai il token.
const telegramCheck = { tokenValid: null, botUsername: null };
async function checkTelegramToken() {
  if (!TELEGRAM_BOT_TOKEN) return;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const response = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getMe`, { signal: controller.signal })
      .finally(() => clearTimeout(timer));
    const data = await response.json().catch(() => null);
    if (response.ok && data && data.ok && data.result) {
      telegramCheck.tokenValid = true;
      telegramCheck.botUsername = data.result.username || null;
      console.log(`[telegram] token valido, bot @${telegramCheck.botUsername}`);
    } else {
      telegramCheck.tokenValid = false;
      console.error(`[telegram] token NON valido (HTTP ${response.status}): ricopialo da @BotFather, senza prefisso bot e senza spazi`);
    }
  } catch (error) {
    console.error(`[telegram] verifica token fallita: ${error && error.code ? error.code : 'errore di rete'}`);
  }
}

async function sendTelegram(record) {
  if (!TELEGRAM_CONFIGURED) return false;
  try {
    const text =
      `<b>📬 Nuovo messaggio da mirconegri.com</b>\n\n` +
      `<b>Name:</b> ${escapeHtml(record.name)}\n` +
      `<b>Email:</b> ${escapeHtml(record.email)}\n\n` +
      `${escapeHtml(record.message)}`;
    const resp = await fetchWithTimeout(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text, parse_mode: 'HTML', disable_web_page_preview: true }),
    });
    if (!resp.ok) console.error('[telegram] HTTP', resp.status, await resp.text().catch(() => ''));
    return resp.ok;
  } catch (err) {
    console.error('[telegram] errore:', err.message);
    return false;
  }
}


// Filtro anti-spam a punteggio, tarato sullo spam reale ricevuto a dicembre 2026
// (bot "prezzo?", link crypto/news, inviti su Telegram, testo senza senso).
// Soglia 3: un solo link in un messaggio vero (2 punti) fa comunque partire
// la notifica. Lo spam viene salvato e marcato in /admin, ma non notificato,
// così un falso positivo resta leggibile e non si perde niente.
function classifySpam(name, email, message, previous = []) {
  let score = 0;
  const reasons = [];
  const add = (points, reason) => { score += points; reasons.push(reason); };

  const links = message.match(/https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|net|org|io|link|ph|me|ru|xyz|top|site|online)\b/gi) || [];
  if (links.length > 0) add(2, 'link nel messaggio');
  if (links.length >= 3) add(1, 'molti link');
  if (/https?:|www\./i.test(name)) add(3, 'link nel nome');
  if (/telegram|whatsapp/i.test(name)) add(3, 'nome da bot di messaggistica');
  if (/(?:message|contact|write|text)\s+me\s+on\s+(?:telegram|whatsapp)/i.test(message)) add(2, 'invito a scrivere fuori dal form');
  if (/(?:earn|make|guadagna\w*)[^.]{0,40}(?:\$|€|money|soldi)|(?:\$|€)\s?[\d.,]+[^.]{0,40}(?:per month|al mese|per day|al giorno)/i.test(message)) add(3, 'promessa di guadagno');
  if (/(?:know|tell me|what(?:'s| is))[^.]{0,25}(?:your|the)\s+price|vestri pretium|ფასი/i.test(message)) add(3, 'sondaggio prezzo da bot');
  const words = message.split(/\s+/).filter(Boolean);
  if (words.length === 1 && message.length >= 8) {
    const letters = message.replace(/[^a-zà-ÿ]/gi, '');
    const vowels = (letters.match(/[aeiouàèéìòù]/gi) || []).length;
    if (letters.length >= 8 && vowels / letters.length < 0.25) add(3, 'testo senza senso');
  }
  const normalized = message.toLowerCase().replace(/\s+/g, ' ');
  if (previous.some(m => String(m.message || '').toLowerCase().replace(/\s+/g, ' ') === normalized)) {
    add(3, 'messaggio identico già ricevuto');
  } else if (message.length < 80 && previous.filter(m => m.email === email).length >= 2) {
    add(2, 'mittente ripetuto con messaggi brevi');
  }
  return { spam: score >= 3, score, reasons };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) { req.destroy(); reject(new Error('Body troppo grande')); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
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

async function readMessages() {
  try {
    const content = await fs.readFile(DATA_FILE, 'utf8');
    if (!content.trim()) return [];
    return content.trim().split('\n').reverse().slice(0, 50).map(l => JSON.parse(l));
  } catch {
    return [];
  }
}

// ---------- Handler POST /contact ----------

async function handleContact(req, res) {
  const ip = getClientIp(req);
  const jsonMode = wantsJson(req);

  if (isRateLimited(ip)) {
    console.log('[rate-limit] invio bloccato');
    if (jsonMode) return sendJson(res, 429, { ok: false, error: 'Troppi invii. Riprova tra 15 minuti.' });
    res.writeHead(303, { Location: REDIRECT_ERROR + '&motivo=troppi-invii' });
    return res.end();
  }

  let raw;
  try { raw = await readBody(req); }
  catch { return jsonMode ? sendJson(res, 413, { ok: false, error: 'Messaggio troppo grande.' }) : (res.writeHead(303, { Location: REDIRECT_ERROR }), res.end()); }

  const data = parseBody(raw, String(req.headers['content-type'] || ''));

  // --- Honeypot: campo nascosto "website". Se compilato = bot ---
  // Il campo honeypot si chiama "_gotcha" nel form attuale del sito e "website" in form.html: vale uno qualsiasi dei due.
  const honeypot = String(data.website ?? data._gotcha ?? '').trim();
  if (honeypot !== '') {
    console.log('[spam] honeypot compilato, messaggio scartato');
    if (jsonMode) return sendJson(res, 200, { ok: true, id: 'spam' });
    res.writeHead(303, { Location: REDIRECT_SUCCESS });
    return res.end();
  }

  // --- Validazione e sanitizzazione ---
  const name = clean(data.name ?? data.nome, 100);
  const email = clean(data.email, 254).toLowerCase();
  const message = clean(data.message ?? data.messaggio, 2000);
  // La casella del consenso si chiama "consent" nel form attuale del sito e "privacy" in form.html: vale una qualsiasi delle due.
  const privacyAccepted = [data.privacy, data.consent].some((v) => v === true || v === 'on' || v === 'true' || v === '1');

  const errors = [];
  if (name.length < 2) errors.push('name');
  if (!isValidEmail(email)) errors.push('email');
  if (message.length < 2) errors.push('message');
  if (!privacyAccepted) errors.push('privacy');

  if (errors.length > 0) {
    if (jsonMode) return sendJson(res, 400, { ok: false, error: 'Campi non validi.', fields: errors });
    res.writeHead(303, { Location: REDIRECT_ERROR + '&motivo=validazione' });
    return res.end();
  }

  const spam = classifySpam(name, email, message, await readMessages());

  // --- Salvataggio locale (JSONL: una riga JSON per messaggio) ---
  const record = {
    id: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    name, email, message,
    privacyAccepted: true,
    spam: spam.spam,
    spamScore: spam.score,
    spamReasons: spam.reasons,
  };
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.appendFile(DATA_FILE, JSON.stringify(record) + '\n', 'utf8');
  } catch (err) {
    console.error('[save] errore salvataggio:', err);
    if (jsonMode) return sendJson(res, 500, { ok: false, error: 'Errore interno. Riprova più tardi.' });
    res.writeHead(303, { Location: REDIRECT_ERROR });
    return res.end();
  }

  // --- Notifiche (fire-and-forget: non bloccano la risposta se falliscono) ---
  // Lo spam resta in /admin ma non fa partire nessuna notifica.
  if (spam.spam) {
    console.log(`[spam] messaggio salvato senza notifica (punteggio ${spam.score}: ${spam.reasons.join(', ')})`);
  } else {
    sendEmail(record).then(ok => { if (ok) console.log('[email] inviata a', EMAIL_TO); }).catch(() => {});
    sendTelegram(record).then(ok => { if (ok) console.log('[telegram] notifica inviata'); }).catch(() => {});
  }

  console.log(`[ok] Messaggio ${record.id} salvato`);

  if (jsonMode) return sendJson(res, 200, { ok: true, id: record.id });

  const redirect = isAllowedRedirect(data._redirect) ? data._redirect : REDIRECT_SUCCESS;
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
    if (origin && req.method === 'POST' && !ALLOWED_ORIGINS.includes(origin)) {
      return sendJson(res, 403, { ok: false, error: 'Origine non consentita.' });
    }

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/health')) {
      return sendJson(res, 200, { ok: true, service: 'contact-backend-mirconegri', build: BUILD, notifications: { telegram: TELEGRAM_CONFIGURED, email: SMTP_CONFIGURED }, telegramSetup: { botToken: Boolean(TELEGRAM_BOT_TOKEN), chatId: Boolean(TELEGRAM_CHAT_ID), tokenValid: telegramCheck.tokenValid, botUsername: telegramCheck.botUsername }, time: new Date().toISOString() });
    }

    if (req.method === 'POST' && url.pathname === '/contact') {
      return await handleContact(req, res);
    }

    // Aiuto setup Telegram: dopo aver scritto al bot, mostra i chat id visti
    // da getUpdates, così non serve @userinfobot. Solo con ADMIN_TOKEN.
    if (req.method === 'GET' && url.pathname === '/telegram/setup') {
      if (!ADMIN_TOKEN) return adminJson(res, 403, { ok: false, error: 'Imposta prima ADMIN_TOKEN.' });
      const ip = getClientIp(req);
      if (adminBlocked(ip)) return adminJson(res, 429, { ok: false, error: 'Troppi tentativi.' }, { 'Retry-After': String(RATE_WINDOW_MS / 1000) });
      if (!tokenMatches(url.searchParams.get('token') || req.headers['x-admin-token'])) {
        adminFailed(ip);
        return adminJson(res, 401, { ok: false, error: 'Token non valido.' });
      }
      if (!TELEGRAM_BOT_TOKEN) return adminJson(res, 400, { ok: false, error: 'TELEGRAM_BOT_TOKEN non impostato su Homedroid.' });
      try {
        const resp = await fetchWithTimeout(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getUpdates`);
        const body = await resp.json().catch(() => ({}));
        if (!resp.ok || !body.ok) return adminJson(res, 502, { ok: false, error: 'Telegram ha rifiutato la richiesta: token del bot valido?' });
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
            ? 'Metti il tuo id in TELEGRAM_CHAT_ID su Homedroid e riavvia il deployment.'
            : 'Nessuna chat vista: apri il bot su Telegram, premi Avvia, scrivigli un messaggio e ricarica questa pagina.',
        });
      } catch (err) {
        const code = /^[A-Z_]+$/.test(err?.cause?.code || '') ? ` (${err.cause.code})` : '';
        return adminJson(res, 502, { ok: false, error: `Telegram non raggiungibile da Homedroid${code}.` });
      }
    }

    if (req.method === 'GET' && (url.pathname === '/messages' || url.pathname === '/admin')) {
      const isPage = url.pathname === '/admin';
      if (!ADMIN_TOKEN) {
        if (isPage) return adminHtml(res, 403, '<h1>Admin disattivato</h1><p>Imposta ADMIN_TOKEN nelle variabili d\'ambiente.</p>');
        return adminJson(res, 403, { ok: false, error: 'Lettura messaggi disattivata.' });
      }
      const ip = getClientIp(req);
      if (adminBlocked(ip)) {
        const retry = { 'Retry-After': String(RATE_WINDOW_MS / 1000) };
        if (isPage) return adminHtml(res, 429, '<h1>Troppi tentativi</h1><p>Riprova tra 15 minuti.</p>', retry);
        return adminJson(res, 429, { ok: false, error: 'Troppi tentativi.' }, retry);
      }
      const token = url.searchParams.get('token') || req.headers['x-admin-token'];
      if (!tokenMatches(token)) {
        adminFailed(ip);
        if (isPage) return adminHtml(res, 401, '<h1>Token non valido</h1><p>Apri /admin?token=IL_TUO_ADMIN_TOKEN</p>');
        return adminJson(res, 401, { ok: false, error: 'Token non valido.' });
      }
      const messages = await readMessages();
      if (!isPage) return adminJson(res, 200, { ok: true, count: messages.length, messages });
      // Pagina admin semplice, leggibile da browser
      // L'email va scritta con @ come entità HTML: in chiaro, l'offuscamento
      // email di Cloudflare la sostituisce con [email protected] e lo script
      // che la decodifica è bloccato dalla CSP di questa pagina, così
      // l'indirizzo del mittente sparisce e non si può ricontattare.
      const rows = messages.map(m => {
        const emailHtml = escapeHtml(m.email).replace(/@/g, '&#64;');
        return `<article style="border:1px solid #555;padding:12px;margin:12px 0;overflow-wrap:anywhere;">` +
          `<strong>${escapeHtml(m.name)}</strong>` +
          (m.spam ? ` <strong>[SPAM${Array.isArray(m.spamReasons) && m.spamReasons.length ? ': ' + escapeHtml(m.spamReasons.join(', ')) : ''}]</strong>` : '') + `<br>` +
          `Email: <a href="mailto:${emailHtml}" style="color:#8ab4f8;">${emailHtml}</a><br>` +
          `<small>${escapeHtml(m.createdAt)}</small><p>${escapeHtml(m.message).replace(/\n/g, '<br>')}</p></article>`;
      }).join('') || '<p>Nessun messaggio ancora.</p>';
      return adminHtml(res, 200, `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Messaggi — mirconegri.com</title></head><body style="background:#111;color:#eee;font-family:monospace;max-width:800px;margin:0 auto;padding:16px;"><h1>Messaggi ricevuti (${messages.length})</h1>${rows}</body></html>`);
    }

    return sendJson(res, 404, { ok: false, error: 'Not found' });
  } catch (err) {
    console.error('[server] errore:', err);
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'Errore interno.' });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`✅ Contact backend in ascolto su http://${HOST}:${PORT}`);
  console.log(`   Origini consentite: ${ALLOWED_ORIGINS.join(', ')}`);
  console.log(`   Salvataggio locale: attivo -> ${DATA_FILE}`);
  console.log(`   Email (SMTP): ${SMTP_CONFIGURED ? `attiva -> ${EMAIL_TO} via ${SMTP_HOST}:${SMTP_PORT}` : 'disattivata (solo salvataggio locale, nessun account esterno)'}`);
  console.log(`   Telegram: ${TELEGRAM_CONFIGURED ? 'attivo' : `disattivato (manca ${[!TELEGRAM_BOT_TOKEN && 'TELEGRAM_BOT_TOKEN', !TELEGRAM_CHAT_ID && 'TELEGRAM_CHAT_ID'].filter(Boolean).join(' e ')})`}`);
  console.log(`   Admin: ${ADMIN_TOKEN ? 'attivo' : 'disattivato (ADMIN_TOKEN vuoto)'}`);
  checkTelegramToken();
  if (ADMIN_TOKEN && ADMIN_TOKEN.length < 24) {
    console.warn('   ATTENZIONE: ADMIN_TOKEN è più corto di 24 caratteri. Usane uno lungo e casuale (es. 64 caratteri esadecimali).');
  }
});
