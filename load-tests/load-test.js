// scripts/k6-loadtest.js
//
// Full-stack k6 test for Shortly.
//
// Profiles:
//   PROFILE=smoke   one pass over every path (correctness)
//   PROFILE=load    mixed concurrent workload with SLO thresholds (default)
//   PROFILE=soak    same mix at 25% concurrency for a long run
//   PROFILE=stress  ramps redirect traffic until the stack saturates
//
// Rate limits are per client IP (redirect 1200/min, shorten 20/min,
// manage 240/min, auth 20/5min). The script rotates X-Forwarded-For so a
// single k6 host can generate load without tripping the limiter. nginx
// forwards the header and Fastify trusts it when TRUST_PROXY=true.
// Set SPOOF_XFF=false to test the rate limiter itself and expect 429s.
//
// Run from the repo root:
//   k6 run -e PROFILE=smoke scripts/k6-loadtest.js
//   k6 run -e PROFILE=load -e ADMIN_API_KEY=<key> scripts/k6-loadtest.js
//   k6 run -e PROFILE=load -e VUS=50 -e DURATION=5m scripts/k6-loadtest.js
//   k6 run -e PROFILE=stress scripts/k6-loadtest.js
//   k6 run --out json=k6-timeseries.json -e PROFILE=stress scripts/k6-loadtest.js

import http from 'k6/http';
import { check, sleep, fail } from 'k6';
import { Trend, Rate } from 'k6/metrics';

// ── Configuration ────────────────────────────────────────────────────
const PROFILE = String(__ENV.PROFILE || 'load').toLowerCase();
const BASE = String(__ENV.BASE_URL || 'http://localhost:8080').replace(/\/+$/, '');
const ADMIN_KEY = __ENV.ADMIN_API_KEY || 'dev-admin-key';
const METRICS_TOKEN = __ENV.METRICS_TOKEN || '';
const SESSION_COOKIE = __ENV.SESSION_COOKIE || 'shortly_session';
const SPOOF_XFF = !['0', 'false', 'no', 'off']
  .includes(String(__ENV.SPOOF_XFF || 'true').toLowerCase());
const DURATION = __ENV.DURATION || '2m';
const VUS = toInt(__ENV.VUS, 25);
const HOT_COUNT = toInt(__ENV.HOT_COUNT, 10);
const COLD_COUNT = toInt(__ENV.COLD_COUNT, 40);
const TEST_PASSWORD = __ENV.TEST_PASSWORD || 'k6-LoadTest-Password-123';
const RUN_ID = `${Date.now().toString(36).slice(-6)}${Math.random().toString(36).slice(2, 5)}`;
const USER_AGENT = 'k6-loadtest/1.0';

function toInt(value, fallback) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

// ── Custom latency metrics (always present in the summary) ───────────
const LATENCY = {};
[
  'redirect_hot', 'redirect_mixed', 'redirect_miss',
  'shorten',
  'manage_list', 'manage_detail', 'manage_stats',
  'auth_login', 'auth_me', 'auth_logout',
  'frontend_index', 'frontend_asset',
  'health_live', 'health_ready', 'public_stats',
].forEach((key) => {
  LATENCY[key] = new Trend(`k6_${key}_ms`, true);
});

const rateLimited = new Rate('rate_limit_hits');

// ── Helpers ──────────────────────────────────────────────────────────
let ipSeq = 0;

function fakeIp() {
  ipSeq += 1;
  const n = ((__VU || 1) * 0x9e3779b1 + ipSeq * 0x85ebca6b) >>> 0;
  return `10.${(n >>> 16) & 0xff}.${(n >>> 8) & 0xff}.${n & 0xff}`;
}

function headers(extra) {
  const out = Object.assign({ 'User-Agent': USER_AGENT }, extra || {});
  if (SPOOF_XFF) out['X-Forwarded-For'] = fakeIp();
  return out;
}

function pick(items) {
  return items[Math.floor(Math.random() * items.length)];
}

function header(res, name) {
  const h = res.headers || {};
  return h[name] || h[name.toLowerCase()] || '';
}

function cookieValue(res) {
  const list = res.cookies && res.cookies[SESSION_COOKIE];
  return list && list.length ? list[0].value : null;
}

function note(endpoint, res) {
  rateLimited.add(res.status === 429);
  if (LATENCY[endpoint]) LATENCY[endpoint].add(res.timings.duration);
}

function dedupe(items) {
  return items.filter((item, index) => items.indexOf(item) === index);
}

function createLink(url, alias) {
  const res = http.post(`${BASE}/api/shorten`, JSON.stringify({ url, customAlias: alias }), {
    headers: headers({ 'Content-Type': 'application/json' }),
    tags: { endpoint: 'setup' },
    timeout: '15s',
    responseCallback: http.expectedStatuses(201, 409),
  });
  if (res.status === 201) {
    try { return res.json('shortCode'); } catch (e) { return null; }
  }
  if (res.status === 409) return alias; // custom alias already exists
  if (res.status === 429) {
    console.warn('[setup] 429 while creating fixtures — X-Forwarded-For is not trusted. '
      + 'Set TRUST_PROXY=true or raise RATE_LIMIT_SHORTEN_MAX for the test.');
  } else {
    console.warn(`[setup] create ${alias} failed: ${res.status} ${String(res.body).slice(0, 200)}`);
  }
  return null;
}

// ── Scenarios ────────────────────────────────────────────────────────
function buildScenarios() {
  if (PROFILE === 'smoke') {
    return {
      sanity: {
        executor: 'shared-iterations',
        exec: 'sanity',
        vus: 1,
        iterations: 1,
        gracefulStop: '10s',
      },
    };
  }

  if (PROFILE === 'stress') {
    return {
      redirect_mixed: {
        executor: 'ramping-vus',
        exec: 'redirectMixed',
        startVUs: 1,
        stages: [
          { duration: '30s', target: 50 },
          { duration: '1m', target: 100 },
          { duration: '1m', target: 200 },
          { duration: '1m', target: 400 },
          { duration: '1m', target: 800 },
          { duration: '30s', target: 0 },
        ],
        gracefulRampDown: '10s',
      },
      health: {
        executor: 'constant-vus',
        exec: 'healthProbe',
        vus: 1,
        duration: '5m',
      },
    };
  }

  const soak = PROFILE === 'soak';
  const vus = Math.max(2, Math.round(VUS * (soak ? 0.25 : 1)));
  const duration = soak ? (__ENV.DURATION || '30m') : DURATION;

  return {
    redirect_hot: {
      executor: 'constant-vus', exec: 'redirectHot', vus, duration, gracefulStop: '5s',
    },
    redirect_mixed: {
      executor: 'constant-vus', exec: 'redirectMixed', vus, duration, gracefulStop: '5s',
    },
    redirect_miss: {
      executor: 'constant-vus', exec: 'redirectMiss', vus: Math.max(2, Math.round(vus / 4)), duration,
    },
    shorten: {
      executor: 'constant-vus', exec: 'shortenLink', vus: Math.max(1, Math.round(vus / 10)), duration,
    },
    manage: {
      executor: 'constant-vus', exec: 'manageLinks', vus: Math.max(1, Math.round(vus / 10)), duration,
    },
    auth_flow: {
      executor: 'constant-vus', exec: 'authFlow', vus: 2, duration,
    },
    frontend: {
      executor: 'constant-vus', exec: 'frontendTraffic', vus: Math.max(1, Math.round(vus / 8)), duration,
    },
    health: {
      executor: 'constant-vus', exec: 'healthProbe', vus: 1, duration,
    },
  };
}

function buildThresholds() {
  if (PROFILE === 'stress') return {}; // capacity run: observe, don't abort

  const thresholds = {
    checks: ['rate>0.99'],
    http_req_failed: ['rate<0.01'],
  };

  if (PROFILE === 'smoke') return thresholds;

  thresholds.rate_limit_hits = ['rate<0.001'];
  thresholds.k6_redirect_hot_ms = ['p(95)<50', 'p(99)<100'];
  thresholds.k6_redirect_mixed_ms = ['p(95)<75', 'p(99)<150'];
  thresholds.k6_redirect_miss_ms = ['p(95)<75', 'p(99)<150'];
  thresholds.k6_shorten_ms = ['p(95)<300', 'p(99)<600'];
  thresholds.k6_manage_list_ms = ['p(95)<250', 'p(99)<500'];
  thresholds.k6_manage_stats_ms = ['p(95)<300', 'p(99)<600'];
  thresholds.k6_auth_login_ms = ['p(95)<1000', 'p(99)<2000'];
  thresholds.k6_frontend_index_ms = ['p(95)<100', 'p(99)<250'];
  thresholds.k6_health_live_ms = ['p(95)<20', 'p(99)<50'];
  thresholds.k6_health_ready_ms = ['p(95)<50', 'p(99)<100'];
  return thresholds;
}

export const options = {
  scenarios: buildScenarios(),
  thresholds: buildThresholds(),
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
  setupTimeout: '3m',
};

// ── Setup: fixtures, warm cache, one account, capability probes ──────
export function setup() {
  const ping = http.get(`${BASE}/health/live`, {
    tags: { endpoint: 'setup' },
    timeout: '10s',
  });
  if (ping.status !== 200) {
    fail(`Backend unreachable at ${BASE} (health/live -> ${ping.status}). `
      + 'Start the stack or set BASE_URL.');
  }

  const indexRes = http.get(`${BASE}/`, {
    tags: { endpoint: 'setup' },
    timeout: '10s',
  });
  const assets = indexRes.status === 200
    ? dedupe(String(indexRes.body || '').match(/\/assets\/[A-Za-z0-9._-]+\.(?:js|css)/g) || [])
    : [];
  if (assets.length === 0) {
    console.warn('[setup] no /assets/* found; frontend asset checks will be skipped');
  }

  const hot = [];
  for (let i = 0; i < HOT_COUNT; i += 1) {
    const code = createLink(`https://example.com/hot/${i}`, `k6${RUN_ID}h${i}`);
    if (code) hot.push(code);
  }

  const cold = [];
  for (let i = 0; i < COLD_COUNT; i += 1) {
    const code = createLink(`https://example.com/cold/${i}`, `k6${RUN_ID}c${i}`);
    if (code) cold.push(code);
  }

  if (hot.length === 0) {
    fail('Could not create test links. Check rate limits, TRUST_PROXY, and API logs.');
  }

  // Warm L1/L2 so "hot" really means cache-hit traffic.
  for (let i = 0; i < hot.length; i += 1) {
    for (let j = 0; j < 5; j += 1) {
      http.get(`${BASE}/${hot[i]}`, {
        redirects: 0,
        headers: headers(),
        tags: { endpoint: 'setup' },
        timeout: '10s',
      });
    }
  }

  // One account for the auth and session-scoped management scenarios.
  const email = `k6-${RUN_ID}@example.test`;
  let sessionToken = null;

  const reg = http.post(
    `${BASE}/api/auth/register`,
    JSON.stringify({ email, password: TEST_PASSWORD, name: 'k6 load' }),
    {
      headers: headers({ 'Content-Type': 'application/json' }),
      tags: { endpoint: 'setup' },
      timeout: '20s',
      responseCallback: http.expectedStatuses(201, 409, 429),
    },
  );
  sessionToken = cookieValue(reg);

  if (!sessionToken) {
    const login = http.post(
      `${BASE}/api/auth/login`,
      JSON.stringify({ email, password: TEST_PASSWORD }),
      {
        headers: headers({ 'Content-Type': 'application/json' }),
        tags: { endpoint: 'setup' },
        timeout: '20s',
        responseCallback: http.expectedStatuses(200, 401, 429),
      },
    );
    sessionToken = cookieValue(login);
  }
  if (!sessionToken) {
    console.warn('[setup] could not establish a session (is AUTH_REQUIRE_EMAIL_VERIFICATION=true?); '
      + 'session-scoped checks will fail');
  }

  let ownedCode = null;
  if (sessionToken) {
    const owned = http.post(
      `${BASE}/api/shorten`,
      JSON.stringify({ url: 'https://example.com/owned', customAlias: `k6${RUN_ID}own` }),
      {
        headers: headers({
          'Content-Type': 'application/json',
          Cookie: `${SESSION_COOKIE}=${sessionToken}`,
        }),
        tags: { endpoint: 'setup' },
        timeout: '15s',
        responseCallback: http.expectedStatuses(201, 409),
      },
    );
    if (owned.status === 201) {
      try { ownedCode = owned.json('shortCode'); } catch (e) { ownedCode = null; }
    }
    if (!ownedCode && owned.status === 409) ownedCode = `k6${RUN_ID}own`;
  }

  let adminOk = false;
  if (ADMIN_KEY) {
    const admin = http.get(`${BASE}/api/links?limit=1`, {
      headers: headers({ Authorization: `Bearer ${ADMIN_KEY}` }),
      tags: { endpoint: 'setup' },
      timeout: '10s',
      responseCallback: http.expectedStatuses(200, 401, 403),
    });
    adminOk = admin.status === 200;
    if (!adminOk) {
      console.warn('[setup] ADMIN_API_KEY rejected; management scenario will use the session');
    }
  }

  let metricsOk = false;
  if (METRICS_TOKEN) {
    const metrics = http.get(`${BASE}/metrics`, {
      headers: { 'X-Metrics-Token': METRICS_TOKEN },
      tags: { endpoint: 'setup' },
      timeout: '10s',
      responseCallback: http.expectedStatuses(200, 404),
    });
    metricsOk = metrics.status === 200;
  }

  return {
    base: BASE,
    runId: RUN_ID,
    hot,
    cold,
    assets,
    email,
    password: TEST_PASSWORD,
    sessionToken,
    ownedCode,
    detailCode: adminOk ? hot[0] : ownedCode,
    adminOk,
    metricsOk,
  };
}

// ── Scenario functions ───────────────────────────────────────────────
export function redirectHot(data) {
  const res = http.get(`${data.base}/${pick(data.hot)}`, {
    redirects: 0,
    headers: headers(),
    tags: { endpoint: 'redirect_hot' },
    timeout: '10s',
  });
  note('redirect_hot', res);
  check(res, {
    'redirect hot: 302': (r) => r.status === 302,
    'redirect hot: Location header': (r) => header(r, 'Location') !== '',
  });
}

export function redirectMixed(data) {
  const pool = Math.random() < 0.8 ? data.hot : data.cold;
  const res = http.get(`${data.base}/${pick(pool)}`, {
    redirects: 0,
    headers: headers(),
    tags: { endpoint: 'redirect_mixed' },
    timeout: '10s',
  });
  note('redirect_mixed', res);
  check(res, {
    'redirect mixed: 302': (r) => r.status === 302,
    'redirect mixed: Location header': (r) => header(r, 'Location') !== '',
  });
}

export function redirectMiss(data) {
  // A unique code per request => always exercises negative cache + DB fallback.
  const code = `k6m${data.runId}${Math.floor(Math.random() * 0xffffffff).toString(36)}`;
  const res = http.get(`${data.base}/${code}`, {
    redirects: 0,
    headers: headers(),
    tags: { endpoint: 'redirect_miss' },
    timeout: '10s',
    responseCallback: http.expectedStatuses(404),
  });
  note('redirect_miss', res);
  check(res, { 'redirect miss: 404': (r) => r.status === 404 });
}

export function shortenLink(data) {
  const payload = { url: `https://example.com/k6/${data.runId}/${__VU}/${__ITER}` };
  if (Math.random() < 0.3) {
    payload.customAlias = `k6${data.runId}${__VU}i${__ITER}`;
  }

  const res = http.post(`${data.base}/api/shorten`, JSON.stringify(payload), {
    headers: headers({ 'Content-Type': 'application/json' }),
    tags: { endpoint: 'shorten' },
    timeout: '15s',
    responseCallback: http.expectedStatuses(201, 409, 429),
  });
  note('shorten', res);

  let body = null;
  try { body = res.json(); } catch (e) { body = null; }

  check(res, {
    'shorten: 201': (r) => r.status === 201,
    'shorten: shortCode returned': () => Boolean(body && body.shortCode),
  });
  sleep(0.2);
}

export function manageLinks(data) {
  const auth = data.adminOk
    ? { Authorization: `Bearer ${ADMIN_KEY}` }
    : { Cookie: `${SESSION_COOKIE}=${data.sessionToken || ''}` };

  const list = http.get(`${data.base}/api/links?limit=10&page=1`, {
    headers: headers(auth),
    tags: { endpoint: 'manage_list' },
    timeout: '15s',
    responseCallback: http.expectedStatuses(200, 401),
  });
  note('manage_list', list);
  check(list, { 'manage: list 200': (r) => r.status === 200 });

  const stats = http.get(`${data.base}/api/stats`, {
    headers: headers(auth),
    tags: { endpoint: 'manage_stats' },
    timeout: '15s',
    responseCallback: http.expectedStatuses(200, 401),
  });
  note('manage_stats', stats);
  check(stats, { 'manage: stats 200': (r) => r.status === 200 });

  if (data.detailCode) {
    const detail = http.get(`${data.base}/api/links/${data.detailCode}`, {
      headers: headers(auth),
      tags: { endpoint: 'manage_detail' },
      timeout: '15s',
      responseCallback: http.expectedStatuses(200, 404),
    });
    note('manage_detail', detail);
    check(detail, { 'manage: detail 200': (r) => r.status === 200 });
  }
  sleep(0.2);
}

export function authFlow(data) {
  const login = http.post(
    `${data.base}/api/auth/login`,
    JSON.stringify({ email: data.email, password: data.password }),
    {
      headers: headers({ 'Content-Type': 'application/json' }),
      tags: { endpoint: 'auth_login' },
      timeout: '20s',
      responseCallback: http.expectedStatuses(200, 401, 429),
    },
  );
  note('auth_login', login);

  const token = cookieValue(login);
  check(login, {
    'auth: login 200': (r) => r.status === 200,
    'auth: login sets session cookie': () => Boolean(token),
  });

  if (token) {
    const cookie = { Cookie: `${SESSION_COOKIE}=${token}` };

    const me = http.get(`${data.base}/api/auth/me`, {
      headers: headers(cookie),
      tags: { endpoint: 'auth_me' },
      timeout: '10s',
    });
    note('auth_me', me);
    check(me, { 'auth: me 200': (r) => r.status === 200 });

    const logout = http.post(`${data.base}/api/auth/logout`, null, {
      headers: headers(cookie),
      tags: { endpoint: 'auth_logout' },
      timeout: '10s',
    });
    note('auth_logout', logout);
    check(logout, { 'auth: logout 204': (r) => r.status === 204 });
  }
  sleep(1);
}

export function frontendTraffic(data) {
  const index = http.get(`${data.base}/`, {
    headers: headers(),
    tags: { endpoint: 'frontend_index' },
    timeout: '10s',
  });
  note('frontend_index', index);
  check(index, {
    'frontend: index 200': (r) => r.status === 200,
    'frontend: index has #root': (r) => String(r.body || '').indexOf('id="root"') !== -1,
  });

  if (data.assets.length > 0) {
    const asset = pick(data.assets);
    const res = http.get(`${data.base}${asset}`, {
      headers: headers(),
      tags: { endpoint: 'frontend_asset' },
      timeout: '10s',
    });
    note('frontend_asset', res);
    check(res, { 'frontend: asset 200': (r) => r.status === 200 });
  }
  sleep(1);
}

export function healthProbe(data) {
  const live = http.get(`${data.base}/health/live`, {
    tags: { endpoint: 'health_live' },
    timeout: '5s',
  });
  note('health_live', live);
  check(live, { 'health: live 200': (r) => r.status === 200 });

  const ready = http.get(`${data.base}/health/ready`, {
    tags: { endpoint: 'health_ready' },
    timeout: '10s',
  });
  note('health_ready', ready);
  check(ready, { 'health: ready 200': (r) => r.status === 200 });
  sleep(1);
}

// One pass over every path, used by PROFILE=smoke.
export function sanity(data) {
  const live = http.get(`${data.base}/health/live`, { tags: { endpoint: 'sanity_health' } });
  note('health_live', live);
  check(live, { 'sanity: health/live 200': (r) => r.status === 200 });

  const ready = http.get(`${data.base}/health/ready`, { tags: { endpoint: 'sanity_health' } });
  note('health_ready', ready);
  check(ready, { 'sanity: health/ready 200': (r) => r.status === 200 });

  const home = http.get(`${data.base}/`, { tags: { endpoint: 'sanity_frontend' } });
  check(home, {
    'sanity: landing 200': (r) => r.status === 200,
    'sanity: landing renders': (r) => String(r.body || '').indexOf('id="root"') !== -1,
  });

  const publicStats = http.get(`${data.base}/api/public/stats`, {
    tags: { endpoint: 'sanity_public_stats' },
    timeout: '15s',
  });
  note('public_stats', publicStats);
  check(publicStats, { 'sanity: public stats 200': (r) => r.status === 200 });

  const code = `k6s${data.runId}${Math.random().toString(36).slice(2, 6)}`;
  const created = http.post(
    `${data.base}/api/shorten`,
    JSON.stringify({ url: 'https://example.com/sanity', customAlias: code }),
    {
      headers: headers({ 'Content-Type': 'application/json' }),
      tags: { endpoint: 'sanity_shorten' },
      timeout: '15s',
      responseCallback: http.expectedStatuses(201, 409),
    },
  );
  check(created, { 'sanity: create 201': (r) => r.status === 201 });

  if (created.status === 201) {
    const redirect = http.get(`${data.base}/${code}`, {
      redirects: 0,
      headers: headers(),
      tags: { endpoint: 'sanity_redirect' },
    });
    check(redirect, {
      'sanity: redirect 302': (r) => r.status === 302,
      'sanity: redirect Location': (r) => header(r, 'Location') !== '',
    });
  }

  const missing = http.get(`${data.base}/k6missing${data.runId}`, {
    redirects: 0,
    headers: headers(),
    tags: { endpoint: 'sanity_missing' },
    responseCallback: http.expectedStatuses(404),
  });
  check(missing, { 'sanity: unknown code 404': (r) => r.status === 404 });

  if (data.adminOk) {
    const list = http.get(`${data.base}/api/links?limit=5`, {
      headers: headers({ Authorization: `Bearer ${ADMIN_KEY}` }),
      tags: { endpoint: 'sanity_manage' },
    });
    check(list, { 'sanity: admin list 200': (r) => r.status === 200 });
  }

  if (data.sessionToken) {
    const me = http.get(`${data.base}/api/auth/me`, {
      headers: headers({ Cookie: `${SESSION_COOKIE}=${data.sessionToken}` }),
      tags: { endpoint: 'sanity_auth' },
    });
    check(me, { 'sanity: session me 200': (r) => r.status === 200 });
  }

  if (data.metricsOk) {
    const metrics = http.get(`${data.base}/metrics`, {
      headers: { 'X-Metrics-Token': METRICS_TOKEN },
      tags: { endpoint: 'sanity_metrics' },
      responseCallback: http.expectedStatuses(200, 404),
    });
    check(metrics, { 'sanity: metrics 200': (r) => r.status === 200 });
  }
}

// ── Summary ──────────────────────────────────────────────────────────
export function handleSummary(data) {
  const metrics = data.metrics || {};
  const values = (name) => (metrics[name] && metrics[name].values) || {};
  const fixed = (n) => (n === undefined ? '-' : Number(n).toFixed(2));
  const lines = [];

  lines.push('');
  lines.push('══════════ Shortly k6 summary ══════════');
  lines.push(`profile       : ${PROFILE}`);
  lines.push(`target        : ${BASE}`);
  lines.push(`requests      : ${values('http_reqs').count || 0} (${fixed(values('http_reqs').rate)} req/s)`);
  lines.push(`failed        : ${fixed((values('http_req_failed').rate || 0) * 100)}%`);
  lines.push(`checks passed : ${fixed((values('checks').rate || 0) * 100)}%`);
  lines.push(`429 responses : ${fixed((values('rate_limit_hits').rate || 0) * 100)}%`);
  lines.push('');
  lines.push('Latency (ms):');

  Object.keys(LATENCY).forEach((key) => {
    const v = values(`k6_${key}_ms`);
    if (v['p(95)'] === undefined) return;
    lines.push(
      `  ${key.padEnd(16)} avg ${fixed(v.avg).padStart(8)} | p50 ${fixed(v.med).padStart(8)}`
      + ` | p95 ${fixed(v['p(95)']).padStart(8)} | p99 ${fixed(v['p(99)']).padStart(8)}`
      + ` | max ${fixed(v.max).padStart(8)}`,
    );
  });

  lines.push('');
  lines.push('Thresholds:');
  Object.keys(metrics).sort().forEach((name) => {
    const thresholds = metrics[name].thresholds;
    if (!thresholds) return;
    Object.keys(thresholds).forEach((expr) => {
      lines.push(`  ${thresholds[expr].ok ? 'PASS' : 'FAIL'}  ${name}: ${expr}`);
    });
  });
  lines.push('════════════════════════════════════════');

  const outFile = __ENV.SUMMARY_OUT || 'k6-summary.json';
  const files = { stdout: lines.join('\n') + '\n' };
  files[outFile] = JSON.stringify(data, null, 2);
  return files;
}
