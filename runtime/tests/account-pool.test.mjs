// Unit tests for the account pool component (no HTTP, no server).
//   node --test runtime/tests/account-pool.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AccountPool,
  MAX_FALLBACKS,
  MAX_POOL_SIZE,
  POOL_DEFAULTS,
  isRetryableFailure,
  parseRetryAfterMs,
} from '../agent-host/lib/agents/account-pool.js';

const cand = id => ({ channel: { id }, token: `sk-${id}` });
const chain = n => Array.from({ length: n }, (_, i) => cand(`acct-${i + 1}`));
const T0 = 1_000_000;

function clock(start = T0) {
  let now = start;
  return { pool: new AccountPool({ now: () => now }), advance: ms => { now += ms; }, at: () => now };
}

test('limits: one primary plus up to 8 fallbacks, capped at 9 candidates', () => {
  assert.equal(MAX_FALLBACKS, 8);
  assert.equal(MAX_POOL_SIZE, 9);
  assert.equal(POOL_DEFAULTS.maxAttempts, 9);
  const { pool } = clock();
  const picked = pool.begin('acp:qwen', chain(12));
  assert.equal(picked.length, 9);
  assert.deepEqual(picked.map(p => p.cand.channel.id), chain(9).map(c => c.channel.id));
  assert.equal(picked[0].key, 'acp:qwen::acct-1');
  assert.equal(picked[8].key, 'acp:qwen::acct-9');
});

test('order is kept and cooling accounts are skipped', () => {
  const { pool } = clock();
  const list = chain(4);
  const [, second] = pool.begin('b', list);
  pool.recordFailure(second.key, { status: 429 });
  const picked = pool.begin('b', list);
  assert.deepEqual(picked.map(p => p.cand.channel.id), ['acct-1', 'acct-3', 'acct-4']);
  pool.recordSuccess(picked[0].key);
  assert.equal(pool.begin('b', list).length, 3);
});

test('cooldowns: 401/403 -> 3 min, quota 400 doubles 60s..capped, others double 15s..capped', () => {
  const { pool, advance } = clock();
  const k = 'b::x';

  assert.equal(pool.recordFailure('b::a', { status: 401 }).cooldownMs, 180_000);
  assert.equal(pool.recordFailure('b::a2', { status: 403 }).cooldownMs, 180_000);

  assert.equal(pool.recordFailure(k, { status: 400 }).cooldownMs, 60_000);
  assert.equal(pool.recordFailure(k, { status: 400 }).cooldownMs, 120_000);
  assert.equal(pool.recordFailure(k, { status: 400 }).cooldownMs, 240_000);
  assert.equal(pool.recordFailure(k, { status: 400 }).cooldownMs, 300_000); // capped at 5 min

  const o = 'b::other';
  assert.equal(pool.recordFailure(o, { status: 429 }).cooldownMs, 15_000);
  assert.equal(pool.recordFailure(o, { status: 503 }).cooldownMs, 30_000);
  assert.equal(pool.recordFailure(o, { status: 502 }).cooldownMs, 60_000);
  assert.equal(pool.recordFailure(o, { status: 500 }).cooldownMs, 120_000);
  assert.equal(pool.recordFailure(o, { status: 500 }).cooldownMs, 240_000);
  assert.equal(pool.recordFailure(o, { status: 500 }).cooldownMs, 300_000); // 480s capped at 5 min

  // retry-after wins over the doubling rule.
  assert.equal(pool.recordFailure('b::ra', { status: 429, retryAfterHeader: '7' }).cooldownMs, 7_000);
  // Auth failures always use the fixed auth cooldown, even after other failures.
  assert.equal(pool.recordFailure(o, { status: 403 }).cooldownMs, 180_000);

  advance(15_000);
  assert.equal(pool.recordFailure('b::exp', { status: 429 }).cooldownMs, 15_000);
});

test('a cooled account returns when its cooldown ends; success resets the failure count', () => {
  const { pool, advance } = clock();
  const list = chain(2);
  const picked = pool.begin('b', list);
  pool.recordFailure(picked[0].key, { status: 429 });
  assert.deepEqual(pool.begin('b', list).map(p => p.cand.channel.id), ['acct-2']);
  advance(15_000);
  assert.deepEqual(pool.begin('b', list).map(p => p.cand.channel.id), ['acct-1', 'acct-2']);
  // One success clears the failures, so the next cooldown starts at the base again.
  pool.recordSuccess(picked[0].key);
  assert.equal(pool.recordFailure(picked[0].key, { status: 429 }).cooldownMs, 15_000);
});

test('all accounts cooling -> one probe of the account that failed longest ago', () => {
  const { pool, advance } = clock();
  const list = chain(3);
  const keys = pool.begin('b', list).map(p => p.key);
  pool.recordFailure(keys[0], { status: 429 });
  advance(5_000);
  pool.recordFailure(keys[1], { status: 429 });
  advance(5_000);
  pool.recordFailure(keys[2], { status: 429 });
  const probe = pool.begin('b', list);
  assert.equal(probe.length, 1);
  assert.equal(probe[0].cand.channel.id, 'acct-1');
});

test('clearMatching removes one backend only; clearAll resets the pool', () => {
  const { pool } = clock();
  const a = pool.begin('acp:qwen', chain(2)).map(p => p.key);
  const b = pool.begin('claude', chain(2));
  for (const key of [...a, ...b.map(p => p.key)]) pool.recordFailure(key, { status: 429 });
  pool.clearMatching(['acp:qwen::', 'qwen::']);
  assert.deepEqual(pool.begin('acp:qwen', chain(2)).map(p => p.cand.channel.id), ['acct-1', 'acct-2']);
  assert.equal(pool.health('claude', chain(2)).filter(h => h.state === 'cooling').length, 2);
  pool.clearAll();
  assert.equal(pool.begin('claude', chain(2)).length, 2);
});

test('health snapshot reports ready and cooling accounts with remaining wait', () => {
  const { pool, advance } = clock();
  const list = chain(3);
  const [first] = pool.begin('b', list);
  pool.recordFailure(first.key, { status: 429 });
  advance(5_000);
  const health = pool.health('b', list);
  assert.deepEqual(health.map(h => [h.channelId, h.state, h.failures, h.cooldownRemainingMs]), [
    ['acct-1', 'cooling', 1, 10_000],
    ['acct-2', 'ready', 0, 0],
    ['acct-3', 'ready', 0, 0],
  ]);
  assert.equal(health[0].retryAt, T0 + 15_000);
  assert.equal(health[1].retryAt, null);
});

test('retry-after parsing: seconds, HTTP date, clamp and invalid values', () => {
  const now = Date.parse('2026-12-28T10:00:00Z');
  assert.equal(parseRetryAfterMs('2', 300_000, now), 2000);
  assert.equal(parseRetryAfterMs('0', 300_000, now), 1000);
  assert.equal(parseRetryAfterMs('999999', 300_000, now), 300_000);
  assert.equal(parseRetryAfterMs('Mon, 28 Dec 2026 10:00:07 GMT', 300_000, now), 7000);
  assert.equal(parseRetryAfterMs('Mon, 28 Dec 2026 09:59:00 GMT', 300_000, now), null);
  assert.equal(parseRetryAfterMs('soon', 300_000, now), null);
  assert.equal(parseRetryAfterMs(null, 300_000, now), null);
});

test('isRetryableFailure: retryable statuses and quota/rate 400 bodies', () => {
  for (const status of [401, 403, 408, 429, 500, 502, 503, 504, 529]) {
    assert.equal(isRetryableFailure(status, ''), true, `status ${status}`);
  }
  assert.equal(isRetryableFailure(400, '{"error":{"message":"insufficient_quota: credit balance is too low"}}'), true);
  assert.equal(isRetryableFailure(400, 'rate limit reached for requests'), true);
  assert.equal(isRetryableFailure(400, 'model gpt-4o is deprecated'), true);
  assert.equal(isRetryableFailure(400, 'context_length_exceeded'), false);
  assert.equal(isRetryableFailure(400, 'invalid json body'), false);
  assert.equal(isRetryableFailure(418, 'teapot'), false);
});
