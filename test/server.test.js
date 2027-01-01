// End-to-end checks against a real server process on a temp data dir.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const port = 20000 + Math.floor(Math.random() * 20000);
const base = `http://127.0.0.1:${port}`;
let server;
let dataDir;

const valid = (over = {}) => ({
  name: 'Jane Doe', email: 'jane@example.com',
  message: 'Hello, I would like to talk about a project.', privacy: true, ...over,
});
const postJson = (body) => fetch(`${base}/contact`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
  body: JSON.stringify(body),
});
const records = async () => {
  try {
    const text = await fs.readFile(path.join(dataDir, 'messages.jsonl'), 'utf8');
    return text.trim() ? text.trim().split('\n').map((l) => JSON.parse(l)) : [];
  } catch { return []; }
};

before(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'my-form-test-'));
  server = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: {
      ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir,
      ADMIN_TOKEN: 'test-token-test-token-test-token', BODY_TIMEOUT_MS: '300',
      MAX_BODY_BYTES: '8192', SITE_URL: 'https://example.com',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`${base}/health`)).ok) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
});

after(async () => {
  server.kill();
  await fs.rm(dataDir, { recursive: true, force: true });
});

test('error redirect page says not sent, never success', async () => {
  const res = await fetch(`${base}/thanks?error=1&reason=rate-limit`);
  const html = await res.text();
  assert.equal(res.status, 400);
  assert.match(html, /Message not sent\./);
  assert.match(html, /Too many messages/);
  assert.doesNotMatch(html, /<h1>Message sent\.<\/h1>/);
  const ok = await (await fetch(`${base}/thanks`)).text();
  assert.match(ok, /<h1>Message sent\.<\/h1>/);
});

test('no-JS validation failure keeps the typed message for retry', async () => {
  const form = new URLSearchParams({
    name: 'Jane Doe', email: 'not-an-email',
    message: 'Please keep this exact text for my retry.', privacy: 'on',
  });
  const res = await fetch(`${base}/contact`, { method: 'POST', body: form });
  const html = await res.text();
  assert.equal(res.status, 400);
  assert.match(html, /Message not sent\./);
  assert.match(html, /Please keep this exact text for my retry\./);
  assert.match(html, /Check: email/);
});

test('over-limit fields are rejected, not silently truncated', async () => {
  const res = await postJson(valid({ message: 'x'.repeat(2001) }));
  assert.equal(res.status, 400);
  assert.deepEqual((await res.json()).fields, ['message']);
  const res2 = await postJson(valid({ name: 'a'.repeat(101) }));
  assert.equal(res2.status, 400);
  assert.deepEqual((await res2.json()).fields, ['name']);
  assert.equal((await records()).length, 0);
});

test('emoji-only name and bidi controls do not pass or survive', async () => {
  const res = await postJson(valid({ name: '😀' }));
  assert.equal(res.status, 400);
  assert.deepEqual((await res.json()).fields, ['name']);
  const ok = await postJson(valid({
    name: 'Ja\u202Ene', message: 'Hello\u200B there, this is a genuine long message.',
    email: 'bidi@example.com',
  }));
  assert.equal(ok.status, 200);
  const [record] = await records();
  assert.equal(record.name, 'Jane');
  assert.doesNotMatch(record.message, /[\u200b\u202e]/);
});

test('duplicate submits, concurrent and sequential, save once', async () => {
  const body = valid({ email: 'dup@example.com', _idempotency: 'test-key-1' });
  const [a, b] = await Promise.all([postJson(body), postJson(body)]);
  const [ja, jb] = await Promise.all([a.json(), b.json()]);
  assert.equal(ja.id, jb.id);
  assert.ok(ja.duplicate || jb.duplicate);
  const again = await (await postJson(body)).json();
  assert.equal(again.id, ja.id);
  assert.equal(again.duplicate, true);
  const mine = (await records()).filter((r) => r.email === 'dup@example.com');
  assert.equal(mine.length, 1);
});

test('invalid and honeypot submits do not consume the rate budget', async () => {
  for (let i = 0; i < 6; i++) {
    assert.equal((await postJson(valid({ email: 'bad' }))).status, 400);
    const honey = await postJson(valid({ website: 'http://spam.example' }));
    assert.equal(honey.status, 200);
  }
  const ok = await postJson(valid({ email: 'after-typos@example.com' }));
  assert.equal(ok.status, 200);
});

test('oversized body is 413, stalled body is 408', async () => {
  const big = await postJson(valid({ message: 'y'.repeat(9000) }));
  assert.equal(big.status, 413);
  const stalled = await new Promise((resolve, reject) => {
    const req = http.request(`${base}/contact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.write('{"name":"Jane"'); // then silence: the idle timer must answer
  });
  assert.equal(stalled, 408);
});

test('rate limit still caps valid submissions at five', async () => {
  let limited = false;
  for (let i = 0; i < 8 && !limited; i++) {
    const res = await postJson(valid({
      email: `flood${i}@example.com`, message: `Unique genuine message number ${i} here.`,
    }));
    if (res.status === 429) limited = true;
  }
  assert.ok(limited);
});
