# Contributing to my-form

Contributions are welcome — especially fixes to validation, security, or the admin viewer.

## How to contribute

1. Fork the repository.
2. Create a branch for your change (`git checkout -b fix/your-fix`).
3. Commit your changes with a clear message in English.
4. Open a Pull Request describing what you changed.

## Guidelines

- Test locally before submitting: copy `.env.example` to `.env` (the server loads it automatically at startup; set `ADMIN_TOKEN` there to test `/admin`), run `npm install && npm start`, and submit a test message to `http://localhost:3005/contact` (at least 10 characters if you submit through `form.html`; the server itself accepts messages from 2 characters).
- Never commit a real `.env` file, real SMTP credentials, a real Telegram token, or `data/messages.jsonl` (stored submissions).
- Keep the server dependency-light and local-first: new features must work with no external service configured.
- Do not weaken the anti-spam checks (CORS allowlist, honeypot field, rate limiting, input sanitization, redirect validation) without discussion.
