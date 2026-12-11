
# my-form — Self-Hosted Contact Form Backend

A lightweight, zero-bloat Node.js backend built to replace third-party form services (such as Formspree) on [mirconegri.com](https://mirconegri.com).

Designed to run with minimal memory footprint on an **Android smartphone home server** via [Homedroid](https://homedroid.seltiv.com/) (Alpine Linux / `proot`) and exposed securely over HTTPS using **Cloudflare Tunnel**—with no router port forwarding and no external SaaS accounts required[cite: 1, 9, 11].

---

## Architecture

```
[ mirconegri.com ]
       │  POST /contact (JSON fetch or HTML form)
       ▼
[ Cloudflare Tunnel ]  ──►  [https://form.mirconegri.com](https://form.mirconegri.com) (HTTPS / SSL)
       │
       ▼
[ Homedroid Server ]   ──►  Node.js HTTP Server (Port 3005)
       ├──► Local Storage (data/messages.jsonl)
       ├──► Built-in Web & JSON Admin Viewer (/admin, /messages)
       └──► Optional Alerts (SMTP via Nodemailer / Telegram Bot API)

```

---

## Key Features

* **Zero External Dependencies by Default:** Stores submissions locally in newline-delimited JSON (`messages.jsonl`) without requiring third-party email APIs or paid tiers.


* **Progressive Enhancement:** Handles both asynchronous `fetch()` (`application/json`) requests with inline UI feedback and standard HTML `<form>` submissions (`application/x-www-form-urlencoded`) with HTTP `303` redirects.


* **Built-in Admin Dashboard & API:** Includes a lightweight, token-authenticated HTML viewer (`/admin`) and JSON endpoint (`/messages`) to inspect the latest 50 submissions from any browser.


* **Multi-Layer Anti-Spam & Security:**
* **Strict CORS Policy:** Rejects cross-origin `POST` requests not originating from configured allowlisted domains.


* **Honeypot Trap:** Silently discards bot submissions that fill out the hidden `website` field while returning a simulated success response.


* **In-Memory Rate Limiting:** Caps submissions at **5 requests per 15 minutes per IP**, reading real client IPs from `CF-Connecting-IP` / `X-Forwarded-For` headers.


* **Input Sanitization & Validation:** Strips HTML tags and control characters, enforces field length limits (`name`, `email`, `message`), validates email syntax, and requires explicit privacy policy consent.


* **Open-Redirect Protection:** Validates any custom `_redirect` target against `ALLOWED_ORIGINS` before issuing a redirect.




* **Optional Non-Blocking Notifications:** Supports SMTP email forwarding (via `nodemailer`, pure JS with no native compilation) and Telegram Bot API alerts as fire-and-forget hooks.



---

## Project Structure

```
my-form/
├── server.js        # Core HTTP server, validation, rate limiter, storage & admin UI
├── package.json     # ESM configuration and dependencies (Node >= 18)
├── form.html        # Drop-in HTML form + progressive fetch() script for the frontend
├── grazie.html      # Fallback confirmation page for non-JS form submissions
├── .env.example     # Environment variable template
└── .gitignore       # Excludes node_modules, .env, and stored message logs

```

---

## API Endpoints

| Method | Endpoint | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/` or `/health` | Public | Health check returning service status and UTC timestamp

 |
| `POST` | `/contact` | CORS / Public | Accepts form submissions (`JSON` or `form-urlencoded`)

 |
| `GET` | `/admin?token=<TOKEN>` | `ADMIN_TOKEN` | Renders a minimal dark-themed HTML view of received messages

 |
| `GET` | `/messages?token=<TOKEN>` | `ADMIN_TOKEN` | Returns the latest 50 messages as a JSON payload

 |

---

## Environment Variables

Configure these variables in your deployment environment (or copy `.env.example` to `.env` for local development—never commit `.env` to Git):

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `PORT` | No | `3005` | Port the HTTP server listens on

 |
| `HOST` | No | `0.0.0.0` | Network interface bind address

 |
| `ALLOWED_ORIGINS` | Yes | `https://mirconegri.com,https://www.mirconegri.com` | Comma-separated origins allowed for CORS and redirects

 |
| `REDIRECT_SUCCESS_URL` | No | `https://mirconegri.com/grazie.html` | Redirect target after a standard HTML form submission

 |
| `REDIRECT_ERROR_URL` | No | `https://mirconegri.com/?errore=1` | Redirect target on validation or rate-limit errors

 |
| `ADMIN_TOKEN` | Recommended | *(disabled)* | Secret token required to access `/admin` and `/messages`

 |
| `DATA_DIR` | No | `./data` | Custom directory path for `messages.jsonl` (useful for persistent storage across redeploys)

 |
| `SMTP_HOST` | No | *(disabled)* | SMTP server hostname for optional email notifications

 |
| `SMTP_PORT` | No | `587` | SMTP port (`465` for SSL, `587` for STARTTLS)

 |
| `SMTP_USER` | No | — | SMTP authentication username

 |
| `SMTP_PASS` | No | — | SMTP authentication password / app password

 |
| `SMTP_FROM` | No | `SMTP_USER` | Sender email address

 |
| `EMAIL_TO` | No | `form@mirconegri.com` | Recipient email address

 |
| `TELEGRAM_BOT_TOKEN` | No | *(disabled)* | Optional Telegram Bot API token

 |
| `TELEGRAM_CHAT_ID` | No | *(disabled)* | Optional Telegram target chat ID

 |

---

## Local Development

```
git clone [https://github.com/mirconegri/my-form.git](https://github.com/mirconegri/my-form.git)
cd my-form
cp .env.example .env
npm install
npm start

```

The server will start on `http://localhost:3005`.

---

## Self-Hosting Deployment (Homedroid + Cloudflare Tunnel)

1. **Homedroid Deployments:**
* Connect this repository (`branch: main`).


* Set **Build command** to `npm install` and **Start command** to `node server.js`.


* Set **Port** to `3005` and add the required environment variables in the dashboard UI.


* *(Tip)* Set `DATA_DIR` to a persistent folder outside the deployment directory so `messages.jsonl` is preserved across redeployments.




2. **Cloudflare Tunnel:**
* In **Cloudflare Zero Trust → Networks → Tunnels**, add a **Public Hostname** (`form.mirconegri.com`) pointing to `http://localhost:3005`.




3. **Frontend Integration:**
* Embed `form.html` into the contact section of the website and upload `grazie.html` to the site root as a no-JS fallback.

