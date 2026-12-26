#!/usr/bin/env node
/**
 * Steady low-rate redirect probe used during a Redis restart.
 *
 * Sends ~100 req/s for DURATION seconds against one code with a unique
 * spoofed client IP so per-IP limits never apply. Records per-second status
 * counts, then writes a timeline of any second that was not fully 302.
 *
 * Usage:
 *   CODE=workertest1 DURATION=75 node load-tests/verification/redis-restart-check.mjs
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = new URL(process.env.BASE_URL || 'http://localhost:8080');
const CODE = process.env.CODE || 'workertest1';
const DURATION = Number(process.env.DURATION || 75);
const RATE = Number(process.env.RATE || 100); // requests per second target
const CONCURRENCY = Number(process.env.CONCURRENCY || 10);
const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'results', 'redis-restart-results.json');

const agent = new http.Agent({ keepAlive: true, maxSockets: CONCURRENCY });
let ipSeq = 0;
let stopped = false;

function nextIp() {
  ipSeq += 1;
  return `198.21.${(ipSeq >>> 8) & 0xff}.${ipSeq & 0xff}`;
}

function hit() {
  return new Promise((resolve) => {
    const started = Date.now();
    const req = http.request({
      hostname: BASE.hostname,
      port: BASE.port,
      path: `/${CODE}`,
      method: 'GET',
      agent,
      headers: { 'X-Forwarded-For': nextIp(), 'User-Agent': 'k6-redis-restart-check' },
    }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode, ms: Date.now() - started, at: started }));
    });
    req.on('error', (err) => resolve({ status: `ERR:${err.code || err.message}`, ms: Date.now() - started, at: started }));
    req.setTimeout(5000, () => req.destroy(new Error('timeout')));
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const startedAt = Date.now();
  const secondBuckets = new Map(); // second offset -> { status: count }

  const workers = Array.from({ length: CONCURRENCY }, async () => {
    while (!stopped) {
      const at = Date.now();
      const result = await hit();
      if (!result) continue;
      const offset = Math.floor((result.at - startedAt) / 1000);
      const bucket = secondBuckets.get(offset) || {};
      bucket[result.status] = (bucket[result.status] || 0) + 1;
      secondBuckets.set(offset, bucket);
      const wait = (1000 / RATE) * CONCURRENCY - (Date.now() - at);
      if (wait > 0) await sleep(wait);
    }
  });

  setTimeout(() => { stopped = true; }, DURATION * 1000);
  await Promise.all(workers);
  agent.destroy();

  const timeline = [...secondBuckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([second, counts]) => ({ second, counts }));

  const totals = {};
  let total = 0;
  for (const { counts } of timeline) {
    for (const [status, count] of Object.entries(counts)) {
      totals[status] = (totals[status] || 0) + count;
      total += count;
    }
  }

  const anomalySeconds = timeline.filter(({ counts }) => {
    const ok = counts['302'] || 0;
    const sum = Object.values(counts).reduce((a, b) => a + b, 0);
    return ok !== sum || sum < RATE * 0.6;
  });

  const report = {
    code: CODE,
    startedAt: new Date(startedAt).toISOString(),
    durationSeconds: DURATION,
    targetRatePerSecond: RATE,
    totalRequests: total,
    statusTotals: totals,
    errorRate: Number((((totals.ERR || 0) / Math.max(1, total)) * 100).toFixed(3)),
    anomalySeconds,
  };

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error(err.stack || err.message);
  process.exit(1);
});
