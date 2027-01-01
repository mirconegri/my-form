# my-form — Self-Hosted Contact Form Backend

[![Node.js](https://img.shields.io/badge/Node.js-22.23.4%2B-339933?style=for-the-badge&logo=node.js&logoColor=white)](https://nodejs.org/)
[![License](https://img.shields.io/badge/License-MIT-green?style=for-the-badge)](LICENSE)

A lightweight, self-hosted contact form backend: a **Formspree alternative** with built-in anti-spam and a Telegram inbox, no database and no SaaS account. Built for one static site, usable for any of them: everything personal is an environment variable, nothing is hardcoded.

It runs anywhere Node.js runs: a VPS, a home server, a Raspberry Pi, or an old Android phone behind a Cloudflare Tunnel, with no router port forwarding. Submissions are saved locally by default; email and Telegram notifications are optional. If you are replacing a third-party form service and do not want to start from zero, this is the whole thing: one Node.js file, a JSONL message store, and a bot that tells you when someone writes.

## Table of Contents

- [Preview](#preview)
- [Features](#features)
- [Tech Stack](#tech-stack)
- [Project Structure](#project-structure)
- [Getting Started](#getting-started)
- [Usage](#usage)
- [Configuration and Environment](#configuration-and-environment)
- [Contributing](#contributing)
- [License](#license)

## Preview

| Admin dashboard (`/admin`) | Terminal session |
|---|---|
| ![Admin dashboard listing received messages](images/admin.jpg) | ![Server startup and a test submission](images/terminal.png) |

From a local run with three example submissions, one of them spam.

## Features

- **Local-first storage:** Submissions are saved to newline-delimited JSON (`data/messages.jsonl`) with no external service required.
- **Progressive enhancement:** Handles both asynchronous `fetch()` (`application/json`) requests with inline UI feedback and standard HTML `<form>` submissions (`application/x-www-form-urlencoded`) with HTTP `303` redirects. A failed no-JS submission never looks like success: by default the backend answers with a "Message not sent" page that keeps the typed data in a retry form (a configured `REDIRECT_ERROR_URL` still redirects, with `reason=` appended, and `/thanks?error=1` shows the error too).
- **Built-in admin dashboard & API:** Token-authenticated HTML viewer (`/admin`) and JSON endpoint (`/messages`) to inspect the latest 50 submissions from any browser. Each entry shows the sender name, a clickable reply email address and the message; the `@` is written as an HTML entity so Cloudflare email obfuscation cannot hide the address behind its decode script, which the page CSP would block.
- **Strict CORS policy:** Rejects cross-origin `POST` requests not originating from configured allowlisted domains.
- **Honeypot trap:** Silently discards bot submissions that fill out the hidden `website` or `_gotcha` field while returning a simulated success response.
- **Spam scoring:** Each submission gets a spam score (links, earning promises, bot price probes, messaging-app solicitations, gibberish, exact duplicates, repeat short senders). At score 3 or more the message is still saved and marked `[SPAM: reasons]` in `/admin`, but no email or Telegram notification is sent, so a false positive is never lost. A single link in a genuine message (2 points) still notifies.
- **Idempotent submissions:** A double click, a retry after a disconnect, or two concurrent submits of the same message save once and notify once, inside a 15-minute window (`DEDUPE_WINDOW_MS`). Clients may send an `Idempotency-Key` header or `_idempotency` field (the bundled forms do, reusing the key after a timeout); without one, the content itself is the key. A duplicate answers `200` with `duplicate: true` and the original id.
- **In-memory rate limiting:** Caps valid, non-duplicate submissions at 5 per 15 minutes per IP; invalid and honeypot submits do not consume the budget, so typos cannot lock a shared IP out. Forwarded client-IP headers (`CF-Connecting-IP` / `X-Forwarded-For`) are spoofable, so they are ignored unless `TRUST_PROXY` says a known proxy sets them (`cloudflare` behind a Cloudflare Tunnel, `true` behind another trusted reverse proxy).
- **Input sanitization & validation:** Strips control, zero-width and bidi characters (they can visually reorder shown text), requires at least one letter or digit in the name, and enforces field limits by rejecting, never silently cutting: `name` 2–100, `email` up to 254, `message` 10–2000, `subject` up to 150, `phone` up to 30 characters. Validates email syntax and requires explicit privacy policy consent. Text is stored as typed and escaped (and direction-isolated) wherever it is shown (admin page, email, Telegram), so characters like `<` and `>` are kept.
- **Declared timeouts:** The bundled forms abort a hung fetch after 15 seconds, keep the typed text and re-enable the button. On the server, a body that stalls for 10 seconds answers `408`, an oversized body `413`, and request/headers timeouts plus a connection cap are explicit (`BODY_TIMEOUT_MS`, `REQUEST_TIMEOUT_MS`, `HEADERS_TIMEOUT_MS`, `MAX_CONNECTIONS`, `MAX_BODY_BYTES`) instead of Node defaults.
- **Minimal data:** Each record holds only id, date, name, email, message, the consent flag, the spam verdict (flag, score and reasons) and a one-way dedupe hash of the content. IP address and user agent are never stored or logged: the IP is used in memory only for rate limiting and is lost on restart.
- **Protected reading:** `/admin` asks for the token in a login form and then carries the session in an `HttpOnly`, `SameSite=Strict` cookie holding an HMAC of the token, so the secret never appears in a URL, browser history or proxy log; API clients can send it as the `X-Admin-Token` header instead. Comparisons are constant-time, an IP is blocked after 5 wrong tokens in 15 minutes (HTTP 429), and answers carry `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `noindex` and a strict Content-Security-Policy. Tracked IPs are capped at 10,000 so the in-memory maps cannot grow without limit.
- **Open-redirect protection:** Validates any custom `_redirect` target against `ALLOWED_ORIGINS` before issuing a redirect.
- **Optional non-blocking notifications:** SMTP email forwarding (via `nodemailer`) and Telegram Bot API alerts as fire-and-forget hooks. With both left unconfigured, the backend works in local-only mode.
- **Docker ready:** A `Dockerfile`, a `docker-compose.yml` and a published image at `ghcr.io/mirconegri/my-form` (built by GitHub Actions on every push to `main` and every version tag), with messages on a named volume.
- **Copy-paste examples:** Plain HTML, Astro, Hugo and WordPress forms in [`examples/`](examples/), including the optional fields and the honeypot.
- **Optional subject, phone and attachment:** Forms may add `subject`, `phone` and one `attachment` file (PDF/PNG/JPG/TXT, max 2 MB, stored next to the messages and downloadable from `/admin`; spam attachments are never stored). The real type is sniffed from the file bytes and must match the declared type, and the stored name always ends with that type's extension, so a `selfie.jpg.php` cannot keep its `.php`.
- **Generic webhook:** `WEBHOOK_URL` receives a JSON POST for every genuine message, with `content`/`text` fields so Discord and Slack webhooks work as-is, plus an optional `X-Webhook-Secret` header. ntfy and custom endpoints work too.
- **Multi-site mode:** One backend can serve several sites: `FORMS` maps a form key to its origins and redirects, forms send a hidden `_form` field, and each record keeps its form key.
- **Guided setup page:** `/setup` (admin login) is a checklist of what is configured and what is missing — data directory, origins, Telegram token and chat id, SMTP, webhook, digest — with a one-click Telegram test message.
- **Mute and daily digest:** `/mute [hours]` pauses Telegram notifications while messages keep being saved as unread, `/unmute` resumes; `DIGEST_TIME` sends a daily counts-and-unread digest on Telegram.
- **Telegram inbox commands:** When Telegram is configured, each notification carries **Mark as read** and **Copy email** buttons — Telegram rejects `mailto:` buttons, so copying is the working equivalent, and the address in the text stays tappable. The backend polls `getUpdates` (no new exposed port) and answers only the configured `TELEGRAM_CHAT_ID`: `/unseen` lists genuine unread messages, `/spam` lists the latest discarded ones with a **Not spam** rescue button that re-notifies them as genuine, `/stats` counts today / 7 days / total, `/state` reports build, uptime and counts, `/clear` deletes already-read notification messages from the chat (records stay on disk; Telegram cannot delete messages older than 48 hours), `/restart` exits the process so the host supervisor restarts it and the bot confirms when it is back, `/mute` and `/unmute` pause and resume notifications, `/help` lists the commands. Read/rescued state, notification message IDs and the polling offset persist in `telegram-state.json` inside the data directory; messages already present when that file is first created start as read.

## Tech Stack

- **Language:** JavaScript (ES modules, Node.js 22.23.4+, 24.22.1+ or 26.12.1+)
- **Runtime:** Plain Node.js `http` server — no web framework
- **Storage:** Local newline-delimited JSON (`data/messages.jsonl`)
- **Dependency:** `nodemailer` ^10.6.7 — installed by `npm install` like any other dependency, but loaded at runtime only when SMTP is configured. The optional part is the SMTP notification feature, not the package. Older Node.js lines are end-of-life and miss current security fixes, so they are not supported.

## Project Structure

```
my-form/
├── server.js        # Core HTTP server, validation, rate limiter, storage & admin UI
├── package.json     # ESM configuration and dependencies
├── form.html        # Drop-in HTML form + progressive fetch() script for the frontend
├── thanks.html      # Fallback confirmation page for non-JS form submissions
├── test/            # End-to-end checks (npm test)
├── .env.example     # Environment variable template
├── data/            # Stored submissions (messages.jsonl; .gitkeep keeps the folder in Git)
├── images/          # README screenshots (admin dashboard, terminal session)
├── CONTRIBUTING.md  # How to contribute
├── LICENSE          # MIT license
└── .gitignore       # Excludes node_modules/, .env, and stored messages (data/*.jsonl, data/*.json)
```

## Getting Started

### With Docker (fastest)

```bash
docker compose up -d
```

Edit `docker-compose.yml` first: your site origin in `ALLOWED_ORIGINS` and a long random `ADMIN_TOKEN`. Then open `http://localhost:3005/setup` and log in with the token for the guided checklist. The image is published at `ghcr.io/mirconegri/my-form`; messages live on the `my-form-data` volume.

### Without Docker

### Prerequisites

- Node.js 22.23.4+, 24.22.1+ or 26.12.1+ (patched runtime lines)
- npm

### Installation

```bash
git clone https://github.com/mirconegri/my-form.git
cd my-form
cp .env.example .env
npm install
npm start
```

Edit `.env` first (at least `ADMIN_TOKEN`, if you want to read messages at `/admin`). For local runs the server loads `.env` automatically at startup; variables already set in the environment take precedence over the file.

The server starts on `http://localhost:3005`.

## Usage

### API Endpoints

| Method | Endpoint | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/` or `/health` | Public | Health check returning service status, build, whether Telegram/email notifications are configured and which Telegram variable is present and whether the bot token is valid (`telegramSetup.botToken` / `chatId` / `tokenValid` / `botUsername`, no secrets) and UTC timestamp |
| `POST` | `/contact` | CORS / Public | Accepts form submissions (`JSON` or `form-urlencoded`) |
| `GET` | `/admin` | Admin session | Renders an HTML view of received messages (login form when logged out) |
| `POST` | `/admin/login` | `ADMIN_TOKEN` in the form | Logs in and sets the session cookie |
| `POST` | `/admin/logout` | Admin session | Clears the session cookie |
| `GET` | `/messages` | Admin session or `X-Admin-Token` header | Returns the latest 50 messages as JSON |
| `GET` | `/setup` | Admin session | Guided setup checklist: what is configured, what is missing, one-click Telegram test |
| `GET` | `/attachments/<stored-name>` | Admin session or `X-Admin-Token` header | Downloads a stored message attachment |
| `GET` | `/telegram/setup` | Admin session or `X-Admin-Token` header | Lists the chat IDs the Telegram bot has seen, to fill `TELEGRAM_CHAT_ID` without a third-party bot; once Telegram is configured it only reports that, because command polling owns `getUpdates` |

Submit a message:

```bash
curl -X POST https://form.example.com/contact \
  -H 'Content-Type: application/json' \
  -H 'Origin: https://example.com' \
  -d '{"name": "Jane Doe", "email": "jane@example.com", "message": "Hello, I would like to talk about a project.", "privacy": true}'
```

### Self-Hosting Deployment (Homedroid + Cloudflare Tunnel)

1. **Homedroid:** Connect this repository (branch `main`). Set the build command to `npm install` and the start command to `node server.js`, port `3005`, and add the required environment variables in the dashboard. Set `DATA_DIR` to a persistent folder outside the deployment directory so `messages.jsonl` is preserved across redeployments, and `TRUST_PROXY=cloudflare` so rate limiting sees real client IPs through the tunnel.
2. **Cloudflare Tunnel:** In Cloudflare Zero Trust → Networks → Tunnels, add a Public Hostname (for example `form.example.com`) pointing to the backend host (port `3005`).
3. **Frontend integration:** Embed `form.html` into the contact section of the website. Classic no-JS submissions redirect to `REDIRECT_SUCCESS_URL` (by default the site's own thank-you page); the `thanks.html` in this repo is a minimal standalone version to serve only if your site does not have one.

## Configuration and Environment

Copy `.env.example` to `.env` for local development — the server loads it automatically at startup, and variables already set in the environment take precedence over the file. Never commit `.env` to Git. In Homedroid, set the same variables in the dashboard instead of uploading a `.env` file.

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `PORT` | No | `3005` | Port the HTTP server listens on |
| `HOST` | No | `0.0.0.0` | Network interface bind address |
| `SITE_NAME` | No | `my website` | Your site name, shown in notifications and the admin page |
| `SITE_URL` | No | — | Your site URL, linked from the thank-you page |
| `ALLOWED_ORIGINS` | No | `http://localhost:3000` | Comma-separated origins allowed for CORS and redirects: set your site's origins |
| `REDIRECT_SUCCESS_URL` | No | `/thanks` (served by the backend) | Redirect target after a standard HTML form submission |
| `REDIRECT_ERROR_URL` | No | *(inline error page)* | Redirect target on validation or rate-limit errors, with `reason=` appended. Unset, the backend answers with a "Message not sent" page keeping the typed data for retry; `/thanks?error=1` shows that error page too |
| `BODY_TIMEOUT_MS` | No | `10000` | Idle gap allowed while reading a request body, then `408` |
| `REQUEST_TIMEOUT_MS` / `HEADERS_TIMEOUT_MS` | No | `30000` / `10000` | Whole-request and headers timeouts |
| `MAX_CONNECTIONS` | No | `100` | Simultaneous connections cap |
| `MAX_BODY_BYTES` | No | `3145728` | Request body cap, then `413` |
| `DEDUPE_WINDOW_MS` | No | `900000` | Window where an identical resubmit is a duplicate, not a new message |
| `DISPLAY_TIME_ZONE` | No | `Europe/Rome` | Time zone for dates shown in `/admin` and notification email (storage stays UTC ISO) |
| `ADMIN_TOKEN` | Recommended | *(disabled)* | Secret token typed into the `/admin` login form (or sent as `X-Admin-Token` header); when unset, admin endpoints return 403. Use at least 24 random characters (for example 64 hex characters from `randomBytes(32)`): the server warns at startup if it is shorter |
| `TRUST_PROXY` | No | *(off)* | Trust forwarded client-IP headers for rate limiting and the admin lockout: `cloudflare` behind a Cloudflare Tunnel, `true` behind another trusted reverse proxy. Leave off when the backend is directly reachable, the headers are spoofable there |
| `DATA_DIR` | No | `./data` | Custom directory for `messages.jsonl` (useful for persistent storage across redeploys) |
| `SMTP_HOST` | No | *(disabled)* | SMTP server hostname for optional email notifications |
| `SMTP_PORT` | No | `587` | SMTP port (`465` for SSL, `587` for STARTTLS) |
| `SMTP_USER` | No | — | SMTP authentication username |
| `SMTP_PASS` | No | — | SMTP authentication password / app password |
| `SMTP_FROM` | No | `SMTP_USER` | Sender email address |
| `EMAIL_TO` | No | — | Recipient email address |
| `TELEGRAM_BOT_TOKEN` | No | *(disabled)* | Optional Telegram Bot API token |
| `TELEGRAM_CHAT_ID` | No | *(disabled)* | Optional Telegram target chat ID |
| `WEBHOOK_URL` | No | *(disabled)* | Optional generic webhook URL notified for every genuine message |
| `WEBHOOK_SECRET` | No | — | Optional secret sent as `X-Webhook-Secret` header |
| `FORMS` | No | — | Optional multi-site JSON map of form key to origins and redirects |
| `DIGEST_TIME` | No | *(disabled)* | Optional daily Telegram digest time, `HH:MM` Europe/Rome |

### Telegram notifications

1. On Telegram, open [@BotFather](https://t.me/BotFather), send `/newbot`, choose a name and username, and copy the bot token.
2. Set `TELEGRAM_BOT_TOKEN` in the Homedroid dashboard (never in Git or chat) and redeploy/restart.
3. Open your new bot on Telegram, press **Start** and send it any message.
4. Log in at `https://your-backend.example/admin`, then open `https://your-backend.example/telegram/setup`: it lists the chat ID the bot saw. Set it as `TELEGRAM_CHAT_ID` and restart.
5. Check `https://your-backend.example/health`: `notifications.telegram` must be `true`. Spam-scored submissions are saved but not notified. If it stays `false`, `telegramSetup` in the same response and the startup log name the missing variable. At startup the backend also calls Telegram `getMe` with the configured token and logs `[telegram] token valid, bot @username` or `token NOT valid`: a present but mistyped token (truncated, stray characters, a `bot` prefix) shows up there and as `telegramSetup.tokenValid: false` instead of failing silently on the first submission. Variable names are read case-insensitively and surrounding quotes are stripped. If the hosting panel does not pass the variables to the process, put them in a `.env` file inside the persistent data directory instead (`DATA_DIR/.env`, for example `/srv/form/data/.env` on Homedroid): it is read at startup, survives redeploys, and empty panel values do not shadow it.

Note on SMTP: a receive-only forwarding alias (for example a Cloudflare Email Routing address) has no mailbox and cannot be `SMTP_USER`. Use a real mailbox you own (for example Gmail with an app password) as the sender and keep the alias only as `EMAIL_TO`.

## The author's deployment

my-form was written to replace Formspree on [mirconegri.com](https://mirconegri.com), and that is still its production home: an Android smartphone home server via [Homedroid](https://homedroid.seltiv.com/), exposed at `form.mirconegri.com` through a Cloudflare Tunnel, with Telegram notifications to the author's bot. Nothing about that setup is hardcoded: the same code, with different environment variables, is the whole product.

## Contributing

Contributions are welcome — especially fixes to validation, security, or the admin viewer. See [CONTRIBUTING.md](CONTRIBUTING.md) for how to contribute.

Maintained by **Mirco Negri** — Computer Science @ UniTrento.

## License

This project is licensed under the MIT License — see the [LICENSE](LICENSE) file for details.
