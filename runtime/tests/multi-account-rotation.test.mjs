// Multi-account rotation: one channel per account/key, chained as fallbacks.
// Covers the full pool (1 primary + up to 8 fallbacks) and rotation on
// 429 / quota / 503 before the first byte is sent.
//   node --test runtime/tests/multi-account-rotation.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createChannelGateway } from '../agent-host/lib/agents/gateway.js';

const POOL_SIZE = 9; // 1 primary + 8 fallbacks (host cap for fallbackIds)

function startMockServer(handler) {
  const srv = createServer((req, res) => void handler(req, res));
  return new Promise((resolve, reject) => {
    srv.once('error', reject).listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise(r => { srv.close(() => r()); srv.closeAllConnections?.(); }),
      });
    });
  });
}

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : null;
}

test('Multi-account rotation: tries every account in the pool and rotates by cooldown', async () => {
  const accounts = Array.from({ length: POOL_SIZE }, (_, i) => ({
    id: `acct-${i + 1}`,
    token: `sk-acct-${i + 1}`,
    hits: 0,
    // Every account but the last one fails with a retryable status.
    mode: i === POOL_SIZE - 1 ? 'ok' : ['429', 'quota400', '503'][i % 3],
  }));
  const byToken = new Map(accounts.map(a => [a.token, a]));

  const upstream = await startMockServer(async (req, res) => {
    await readJson(req);
    const token = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    const account = byToken.get(token);
    if (!account) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'unknown key' } }));
      return;
    }
    account.hits += 1;
    if (account.mode === 'quota400') {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'insufficient_quota: credit balance is too low' } }));
      return;
    }
    if (account.mode !== 'ok') {
      res.writeHead(Number(account.mode), { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: account.mode === '429' ? 'rate limit reached' : 'overloaded' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: `ok-${account.id}`,
      object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: `from ${account.id}` }, finish_reason: 'stop' }],
    }));
  });

  const channelOf = account => ({
    id: account.id,
    name: `Cuenta ${account.id}`,
    endpoints: { openai: `${upstream.url}/v1` },
    models: ['gpt-4o'],
  });

  const gw = createChannelGateway({
    resolveRoute: () => ({
      backendId: 'acp:qwen',
      nativeProtocol: 'openai',
      token: accounts[0].token,
      channel: channelOf(accounts[0]),
      fallbacks: accounts.slice(1).map(a => ({ token: a.token, channel: channelOf(a) })),
    }),
  });

  try {
    await gw.ensureStarted();
    const ep = gw.endpointFor('acp:qwen');
    const post = () => fetch(`${ep.v1Url}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ep.token}` },
      body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }], stream: false }),
    });

    // 1) Accounts 1..8 fail with 429 / quota-400 / 503; account 9 answers.
    const r1 = await post();
    assert.equal(r1.status, 200);
    assert.equal((await r1.json()).choices[0].message.content, `from ${accounts[POOL_SIZE - 1].id}`);
    assert.deepEqual(accounts.map(a => a.hits), [1, 1, 1, 1, 1, 1, 1, 1, 1]);
    const route = gw.status().routes.find(r => r.backend === 'acp:qwen');
    assert.equal(route.failovers, POOL_SIZE - 1);
    assert.equal(route.channelId, accounts[POOL_SIZE - 1].id);

    // 2) Failed accounts are cooling down, so the next request goes straight to account 9.
    const r2 = await post();
    assert.equal(r2.status, 200);
    assert.equal((await r2.json()).choices[0].message.content, `from ${accounts[POOL_SIZE - 1].id}`);
    assert.deepEqual(accounts.map(a => a.hits), [1, 1, 1, 1, 1, 1, 1, 1, 2]);

    // 3) Account 1 recovers and the route is refreshed: rotation starts from it again.
    accounts[0].mode = 'ok';
    gw.notifyRouteChange('acp:qwen');
    const r3 = await post();
    assert.equal(r3.status, 200);
    assert.equal((await r3.json()).choices[0].message.content, `from ${accounts[0].id}`);
    assert.equal(accounts[0].hits, 2);
  } finally {
    await gw.close();
    await upstream.close();
  }
});
