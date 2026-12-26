#!/usr/bin/env node
/**
 * Generates redirect traffic against one short code with a unique spoofed
 * client IP per request. Used by the worker failure/recovery test so the
 * per-IP rate limiter does not interfere with event volume.
 *
 * Usage:
 *   CODE=workertest1 COUNT=2000 node load-tests/verification/worker-outage-check.mjs
 *
 * Prints a one-line JSON summary.
 */

import http from 'node:http';

const BASE = new URL(process.env.BASE_URL || 'http://localhost:8080');
const CODE = process.env.CODE || 'workertest1';
const COUNT = Number(process.env.COUNT || 2000);
const CONCURRENCY = Number(process.env.CONCURRENCY || 50);
const IP_PREFIX = process.env.IP_PREFIX || '198.18';

const agent = new http.Agent({ keepAlive: true, maxSockets: CONCURRENCY });
let ipSeq = 0;

function nextIp() {
  ipSeq += 1;
  return `${IP_PREFIX}.${(ipSeq >>> 8) & 0xff}.${ipSeq & 0xff}`;
}

function hit() {
  return new Promise((resolve) => {
    const req = http.request({
      hostname: BASE.hostname,
      port: BASE.port,
      path: `/${CODE}`,
      method: 'GET',
      agent,
      headers: { 'X-Forwarded-For': nextIp(), 'User-Agent': 'k6-worker-outage-check' },
    }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', (err) => resolve(`ERR:${err.code || err.message}`));
    req.setTimeout(10000, () => req.destroy(new Error('timeout')));
    req.end();
  });
}

async function main() {
  const startedAt = Date.now();
  const counts = {};
  let next = 0;

  async function worker() {
    while (next < COUNT) {
      next += 1;
      const status = await hit();
      counts[status] = (counts[status] || 0) + 1;
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, COUNT) }, worker));
  agent.destroy();

  console.log(JSON.stringify({
    code: CODE,
    sent: COUNT,
    statusCounts: counts,
    elapsedMs: Date.now() - startedAt,
    requestsPerSecond: Math.round((COUNT / (Date.now() - startedAt)) * 1000),
  }));
}

main().catch((err) => {
  console.error(err.stack || err.message);
  process.exit(1);
});
