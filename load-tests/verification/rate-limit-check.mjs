#!/usr/bin/env node
/**
 * Verifies that per-IP rate limits actually trigger and are isolated per route.
 *
 * Requests intentionally do NOT send X-Forwarded-For, so nginx supplies the
 * real client IP (127.0.0.1) and the API sees one stable client key.
 *
 * Usage:
 *   node load-tests/verification/rate-limit-check.mjs
 *   BASE_URL=http://localhost:8080 node load-tests/verification/rate-limit-check.mjs
 *
 * Writes rate-limit-results.json next to this script.
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = new URL(process.env.BASE_URL || 'http://localhost:8080');
const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'rate-limit-results.json');
const agent = new http.Agent({ keepAlive: true, maxSockets: 32 });
const STAMP = Date.now().toString(36);

function request(method, urlPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null
      ? null
      : (typeof body === 'string' ? body : JSON.stringify(body));

    const req = http.request({
      hostname: BASE.hostname,
      port: BASE.port,
      path: urlPath,
      method,
      agent,
      headers: {
        ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString(),
      }));
    });

    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function sessionCookie(res) {
  const setCookie = res.headers['set-cookie'] || [];
  const raw = setCookie.find((c) => c.startsWith('shortly_session='));
  return raw ? raw.split(';')[0] : null;
}

function countStatuses(results) {
  const counts = {};
  for (const r of results) counts[r.status] = (counts[r.status] || 0) + 1;
  return counts;
}

async function burst(makeRequest, total, concurrency = 25) {
  const results = [];
  let next = 0;

  async function worker() {
    while (next < total) {
      const index = next;
      next += 1;
      try {
        results[index] = await makeRequest(index);
      } catch (err) {
        results[index] = { status: 'ERR', error: err.message };
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, total) }, worker));
  return results;
}

function firstBlockedIndex(results) {
  const i = results.findIndex((r) => r.status === 429);
  return i === -1 ? null : i;
}

async function main() {
  const report = { target: BASE.href.replace(/\/$/, ''), testedAt: new Date().toISOString() };

  // 1. Fixture: one short link (uses 1 of the 20/min shorten budget).
  const alias = `rlcheck${STAMP}`;
  const create = await request('POST', '/api/shorten', {
    body: { url: `https://example.com/rate-limit/${STAMP}`, customAlias: alias },
  });
  if (create.status !== 201) throw new Error(`fixture create failed: ${create.status} ${create.body}`);
  const code = JSON.parse(create.body).shortCode;
  report.fixture = { code };

  // 2. Account for the authenticated manage route.
  const email = `k6-rl-${STAMP}@example.test`;
  const password = 'k6-RateLimit-Password-123';
  const register = await request('POST', '/api/auth/register', { body: { email, password } });
  if (register.status !== 201) throw new Error(`register failed: ${register.status} ${register.body}`);
  const cookie = sessionCookie(register);
  if (!cookie) throw new Error('register did not set a session cookie');
  report.account = { email };

  // 3. Redirect limit (expected 1200/min).
  const redirectTotal = 1300;
  const redirects = await burst(() => request('GET', `/${code}`), redirectTotal, 20);
  report.redirect = {
    sent: redirectTotal,
    statusCounts: countStatuses(redirects),
    first429At: firstBlockedIndex(redirects),
  };
  const afterLimitNoXff = await request('GET', `/${code}`);
  const afterLimitSpoofed = await request('GET', `/${code}`, {
    headers: { 'X-Forwarded-For': '198.51.100.77' },
  });
  report.redirect.sameIpAfterLimit = afterLimitNoXff.status;
  report.redirect.spoofedXffAfterLimit = afterLimitSpoofed.status;

  // 4. Route isolation: while redirects are limited, other routes still work.
  const health = await request('GET', '/health/live');
  const shortenAfterRedirect = await request('POST', '/api/shorten', {
    body: { url: `https://example.com/rate-limit/isolation/${STAMP}` },
  });
  report.isolation = {
    healthWhileRedirectLimited: health.status,
    shortenWhileRedirectLimited: shortenAfterRedirect.status,
  };

  // 5. Shorten limit (expected 20/min; one already used by the fixture).
  const shortenTotal = 24;
  const shortens = await burst((i) => request('POST', '/api/shorten', {
    body: { url: `https://example.com/rate-limit/shorten/${STAMP}/${i}` },
  }), shortenTotal, 8);
  report.shorten = {
    sent: shortenTotal,
    statusCounts: countStatuses(shortens),
    first429At: firstBlockedIndex(shortens),
  };
  const shortenSpoofed = await request('POST', '/api/shorten', {
    body: { url: `https://example.com/rate-limit/shorten/spoofed/${STAMP}` },
    headers: { 'X-Forwarded-For': '198.51.100.78' },
  });
  report.shorten.spoofedXffWhileBlocked = shortenSpoofed.status;

  // 6. Manage limit (expected 240/min).
  const manageTotal = 250;
  const manages = await burst(() => request('GET', '/api/links?limit=1&page=1', {
    headers: { Cookie: cookie },
  }), manageTotal, 12);
  report.manage = {
    sent: manageTotal,
    statusCounts: countStatuses(manages),
    first429At: firstBlockedIndex(manages),
  };

  // 7. Auth limit (expected 20 / 5 min). Wrong password avoids creating sessions.
  const authTotal = 25;
  const logins = await burst(() => request('POST', '/api/auth/login', {
    body: { email, password: 'wrong-password' },
  }), authTotal, 8);
  report.auth = {
    sent: authTotal,
    statusCounts: countStatuses(logins),
    first429At: firstBlockedIndex(logins),
  };
  const loginSpoofed = await request('POST', '/api/auth/login', {
    body: { email, password: 'wrong-password' },
    headers: { 'X-Forwarded-For': '198.51.100.79' },
  });
  report.auth.spoofedXffWhileBlocked = loginSpoofed.status;

  fs.writeFileSync(OUT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  agent.destroy();
}

main().catch((err) => {
  console.error(err.stack || err.message);
  agent.destroy();
  process.exit(1);
});
