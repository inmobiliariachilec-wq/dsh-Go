// Multiple OAuth sign-in accounts per external agent CLI (oauth-accounts.js),
// their hub wiring, login into an account home and rotation on quota errors.
// Fake CLIs and temporary homes only: no network and no real credentials.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  MAX_OAUTH_ACCOUNTS,
  OAUTH_ACCOUNT_BACKENDS,
  OAuthAccounts,
  oauthAccountEnv,
  oauthCredentialFiles,
  oauthFailureStatusOf,
} from '../agent-host/lib/agents/oauth-accounts.js';
import { detectOAuth } from '../agent-host/lib/agents/oauth-detect.js';
import { createAgentCommands, runAgentCommand } from '../agent-host/lib/agents/commands.js';
import { AgentHub } from '../agent-host/lib/agents/hub.js';

const write = (file, text) => {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, text);
};

function savedEnv(names) {
  const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
  return () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

test('each CLI account home gets isolated credential environment variables', () => {
  const dir = join(tmpdir(), 'acct-home');
  assert.deepEqual(oauthAccountEnv('claude', dir), { CLAUDE_CONFIG_DIR: join(dir, 'config') });
  assert.deepEqual(oauthAccountEnv('codex', dir), { CODEX_HOME: join(dir, 'codex') });
  assert.deepEqual(oauthAccountEnv('acp:gemini', dir), { GEMINI_CLI_HOME: join(dir, 'gemini') });
  assert.deepEqual(oauthAccountEnv('acp:opencode', dir), {
    XDG_DATA_HOME: join(dir, 'share'),
    XDG_CONFIG_HOME: join(dir, 'config'),
    XDG_STATE_HOME: join(dir, 'state'),
    XDG_CACHE_HOME: join(dir, 'cache'),
  });
  const agy = oauthAccountEnv('acp:agy', dir);
  assert.equal(agy.HOME, join(dir, 'home'));
  assert.equal(agy.USERPROFILE, agy.HOME);
  assert.equal(agy.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
  for (const key of ['SSH_CONNECTION', 'SSH_CLIENT', 'SSH_TTY', 'WSL_DISTRO_NAME']) {
    assert.equal(Object.hasOwn(agy, key), true);
    assert.equal(agy[key], undefined);
  }
  for (const backend of OAUTH_ACCOUNT_BACKENDS) {
    const files = oauthCredentialFiles(backend, oauthAccountEnv(backend, dir));
    assert.ok(files.length > 0, `${backend} has credential files`);
    assert.ok(files.every(file => file.startsWith(dir)), `${backend} credentials live in the account home`);
  }
  assert.throws(() => oauthAccountEnv('acp:qwen', dir), { code: 'unsupported' });
});

test('accounts keep their order, support rename, removal and the 9-account limit', t => {
  const root = mkdtempSync(join(tmpdir(), 'oauth-accounts-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const accounts = new OAuthAccounts({ dataRoot: root });

  let view = accounts.add('codex', { label: 'Work' });
  const first = view.accounts[0].id;
  assert.deepEqual([view.backend, view.max, view.active], ['codex', MAX_OAUTH_ACCOUNTS, first]);
  assert.deepEqual(view.accounts.map(a => [a.label, a.active, a.state]), [['Work', true, 'missing']]);

  view = accounts.add('codex', {});
  const second = view.accounts[1].id;
  assert.equal(view.active, first, 'a new fallback does not steal the active account');
  assert.deepEqual(view.accounts.map(a => [a.id, a.label]), [[first, 'Work'], [second, 'Account 2']]);

  view = accounts.use('codex', second);
  assert.deepEqual(view.accounts.map(a => [a.id, a.active]), [[second, true], [first, false]]);
  view = accounts.rename('codex', second, 'Personal');
  assert.equal(view.accounts[0].label, 'Personal');
  assert.throws(() => accounts.rename('codex', second, '   '), { code: 'bad-request' });

  view = accounts.remove('codex', second);
  assert.deepEqual([view.active, view.accounts.map(a => a.id)], [first, [first]]);
  view = accounts.use('codex', null);
  assert.equal(view.active, null);
  assert.deepEqual(accounts.envFor('codex'), { env: undefined, accountId: null });
  assert.throws(() => accounts.use('codex', 'acct-nope'), { code: 'unknown-oauth-account' });
  assert.throws(() => accounts.remove('codex', 'acct-nope'), { code: 'unknown-oauth-account' });

  while (accounts.list('codex').accounts.length < MAX_OAUTH_ACCOUNTS) accounts.add('codex', {});
  assert.throws(() => accounts.add('codex', {}), { code: 'oauth-account-limit' });
  assert.throws(() => accounts.importCurrent('codex', {}), { code: 'oauth-account-limit' });
  assert.throws(() => accounts.list('acp:qwen'), { code: 'unsupported' });
});

test('rotation reuses AccountPool cooldowns: quota moves new sessions to the next ready account', t => {
  const root = mkdtempSync(join(tmpdir(), 'oauth-rotation-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let now = 1_000_000;
  const accounts = new OAuthAccounts({ dataRoot: root, now: () => now });
  const id1 = accounts.add('acp:opencode', {}).accounts[0].id;
  const id2 = accounts.add('acp:opencode', {}).accounts[1].id;
  const id3 = accounts.add('acp:opencode', {}).accounts[2].id;
  for (const id of [id1, id2, id3]) {
    write(join(root, 'oauth-accounts', 'opencode', 'accounts', id, 'share', 'opencode', 'auth.json'), '{"anthropic":{"type":"oauth"}}');
  }

  assert.equal(accounts.envFor('acp:opencode').accountId, id1);
  accounts.recordFailure('acp:opencode', id1, { status: 400 });
  assert.equal(accounts.envFor('acp:opencode').accountId, id2);
  let rows = accounts.list('acp:opencode').accounts;
  assert.deepEqual([rows[0].id, rows[0].cooling, rows[0].failures, rows[0].retryAt], [id1, true, 1, now + 60_000]);

  accounts.recordFailure('acp:opencode', id2, { status: 429 });
  assert.equal(accounts.envFor('acp:opencode').accountId, id3);
  accounts.recordFailure('acp:opencode', id3, { status: 429 });
  assert.equal(accounts.envFor('acp:opencode').accountId, id1, 'all cooling: probe the account that failed longest ago');

  now += 60_000;
  assert.equal(accounts.envFor('acp:opencode').accountId, id1, 'the active account returns after its cooldown');
  accounts.recordSuccess('acp:opencode', id1);
  rows = accounts.list('acp:opencode').accounts;
  assert.equal(rows.find(row => row.id === id1).failures, 0);
  assert.throws(() => oauthAccountEnv('nope', root), { code: 'unsupported' });
});

test('rotation skips an account without a saved sign-in and keeps the native CLI login when none is ready', t => {
  const root = mkdtempSync(join(tmpdir(), 'oauth-missing-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const accounts = new OAuthAccounts({ dataRoot: root });
  const first = accounts.add('codex', { label: 'Empty' }).accounts[0].id;
  const second = accounts.add('codex', { label: 'Signed in' }).accounts[1].id;
  assert.equal(accounts.list('codex').active, first);
  assert.deepEqual(accounts.envFor('codex'), { env: undefined, accountId: null }, 'no account signed in: the CLI signs in itself');

  write(join(root, 'oauth-accounts', 'codex', 'accounts', second, 'codex', 'auth.json'), '{"tokens":{"access_token":"two"}}');
  assert.equal(accounts.envFor('codex').accountId, second, 'a signed-in fallback serves the session while the active account is empty');
});

test('importCurrent copies the native CLI sign-in into an isolated account home', t => {
  const root = mkdtempSync(join(tmpdir(), 'oauth-import-'));
  const home = join(root, 'home');
  const restore = savedEnv(['HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GEMINI_CLI_HOME', 'XDG_DATA_HOME', 'LOCALAPPDATA']);
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  for (const name of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GEMINI_CLI_HOME', 'XDG_DATA_HOME', 'LOCALAPPDATA']) delete process.env[name];
  t.after(() => { restore(); rmSync(root, { recursive: true, force: true }); });

  const sources = {
    claude: [join(home, '.claude', '.credentials.json'), '{"claudeAiOauth":{"accessToken":"claude-token"}}'],
    codex: [join(home, '.codex', 'auth.json'), '{"tokens":{"access_token":"codex-token"}}'],
    'acp:agy': [join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified'), 'agy-token'],
    'acp:gemini': [join(home, '.gemini', 'oauth_creds.json'), '{"access_token":"gemini-token"}'],
    'acp:opencode': [join(home, '.local', 'share', 'opencode', 'auth.json'), '{"anthropic":{"type":"oauth"}}'],
  };
  for (const [file, text] of Object.values(sources)) write(file, text);

  const accounts = new OAuthAccounts({ dataRoot: join(root, 'data') });
  for (const backend of OAUTH_ACCOUNT_BACKENDS) {
    const view = accounts.importCurrent(backend, { label: 'Native' });
    const account = view.accounts[0];
    assert.deepEqual([view.active, account.label, account.state], [account.id, 'Native', 'ready'], backend);
    const env = accounts.envForAccount(backend, account.id).env;
    const [file] = oauthCredentialFiles(backend, env);
    assert.ok(file.startsWith(join(root, 'data', 'oauth-accounts')), `${backend} copies into its own home`);
    assert.equal(readFileSync(file, 'utf8'), sources[backend][1]);
    assert.equal(detectOAuth(backend, { env: { ...process.env, ...env }, cachedStatus: 'ok' }).status, 'ok', `${backend} probe sees the account`);
  }

  rmSync(sources.codex[0]);
  assert.throws(() => accounts.importCurrent('codex', {}), { code: 'oauth-account-missing' });
  assert.equal(accounts.list('codex').accounts.length, 1, 'a failed import leaves no account behind');
});

test('oauthFailureStatusOf classifies quota, rate-limit and auth failures', () => {
  assert.equal(oauthFailureStatusOf('You have hit your usage limit for this account'), 400);
  assert.equal(oauthFailureStatusOf('insufficient_quota: credit balance is too low'), 400);
  assert.equal(oauthFailureStatusOf('429 Too Many Requests'), 429);
  assert.equal(oauthFailureStatusOf('rate limit reached for requests'), 429);
  assert.equal(oauthFailureStatusOf('401 Unauthorized'), 401);
  assert.equal(oauthFailureStatusOf('Invalid token, please re-login'), 401);
  assert.equal(oauthFailureStatusOf('the request was cancelled'), null);
  assert.equal(oauthFailureStatusOf(''), null);
});

function fakeModule(opened) {
  const sessions = [];
  const backend = (id, label) => ({
    id,
    descriptor: { label },
    detect: async () => ({ installed: true, auth: 'ok', version: '1.0.0' }),
    async open(target, host) {
      opened.push({ id, env: { ...host.env } });
      const listeners = new Set(), sessionId = `s${sessions.length + 1}`;
      const emit = batch => { for (const listener of listeners) listener(batch); };
      const session = {
        ref: { backendId: id, sessionId }, cwd: target.cwd, status: 'idle', emit,
        capabilities: {},
        history: async () => [],
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        dispose: async () => { session.status = 'disposed'; emit([{ type: 'session.status', status: 'disposed' }]); },
      };
      sessions.push(session);
      return session;
    },
  });
  return {
    sessions,
    module: {
      claudeBackend: backend('claude', 'Claude Code'),
      codexBackend: backend('codex', 'Codex'),
      ACP_PRESETS: [],
      createAcpBackend: spec => backend(`acp:${spec.key}`, spec.label),
      useClaudeSdkModule() {},
      closeAllCodexHubs() {},
    },
  };
}

test('hub runs new sessions on the active OAuth account and rotates after a quota turn end', async t => {
  const root = mkdtempSync(join(tmpdir(), 'oauth-hub-'));
  const home = join(root, 'home'), dataRoot = join(root, 'data');
  const restore = savedEnv(['HOME', 'USERPROFILE', 'CODEX_HOME', 'OPENAI_API_KEY', 'CODEX_API_KEY']);
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.CODEX_HOME;
  delete process.env.OPENAI_API_KEY;
  delete process.env.CODEX_API_KEY;
  write(join(home, '.codex', 'auth.json'), '{"tokens":{"access_token":"one"}}');
  const opened = [];
  const fake = fakeModule(opened);
  const hub = new AgentHub({ dataRoot, load: async () => fake.module });
  t.after(async () => { await hub.dispose(); restore(); rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const run = message => runAgentCommand(createAgentCommands(hub), { id: 1, ...message });

  const imported = await run({ op: 'oauth-account-import', backend: 'codex', name: 'Personal' });
  assert.equal(imported.ok, true);
  const first = imported.result.accounts[0].id;
  assert.equal(imported.result.active, first);

  const added = await run({ op: 'oauth-account-add', backend: 'codex', name: 'Work' });
  const second = added.result.accounts.find(row => row.id !== first).id;
  const secondHome = join(dataRoot, 'oauth-accounts', 'codex', 'accounts', second, 'codex');
  write(join(secondHome, 'auth.json'), '{"tokens":{"access_token":"two"}}');

  await hub.start({ backendId: 'codex', target: { kind: 'create', cwd: '/work' } });
  assert.equal(opened[0].env.CODEX_HOME, join(dataRoot, 'oauth-accounts', 'codex', 'accounts', first, 'codex'));

  fake.sessions[0].emit([{ type: 'turn.end', turn: 1, reason: { kind: 'error', message: 'You have hit your usage limit' } }]);
  await delay(0);
  const listed = await run({ op: 'oauth-accounts', backend: 'codex' });
  const cooled = listed.result.accounts.find(row => row.id === first);
  assert.deepEqual([cooled.cooling, cooled.failures], [true, 1]);

  await hub.start({ backendId: 'codex', target: { kind: 'create', cwd: '/work' } });
  assert.equal(opened[1].env.CODEX_HOME, secondHome, 'the next session uses the next ready account');

  const reset = await run({ op: 'oauth-account-use', backend: 'codex', accountId: null });
  assert.equal(reset.result.active, null);
  await hub.start({ backendId: 'codex', target: { kind: 'create', cwd: '/work' } });
  assert.equal(String(opened[2].env.CODEX_HOME ?? '').includes('oauth-accounts'), false, 'null goes back to the CLI sign-in');

  const removed = await run({ op: 'oauth-account-remove', backend: 'codex', accountId: second });
  assert.deepEqual(removed.result.accounts.map(row => row.id), [first]);
  assert.equal((await run({ op: 'oauth-account-use', backend: 'codex', accountId: 5 })).error.code, 'bad-request');
});

test('host login into an OAuth account writes its credential in that account home', { skip: process.platform === 'win32' }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'oauth-login-'));
  const bin = join(root, 'bin'), dataRoot = join(root, 'data');
  mkdirSync(bin);
  const script = `
const fs = require('node:fs'), path = require('node:path');
const root = ${JSON.stringify(root)}, home = process.env.CODEX_HOME;
const [, , command, flag] = process.argv;
if (command === 'login' && flag === 'status') {
  const ok = Boolean(home) && fs.existsSync(path.join(home, 'auth.json'));
  console.log(ok ? 'Logged in using ChatGPT' : 'Not logged in');
  process.exit(ok ? 0 : 1);
}
if (command === 'login' && flag === '--device-auth') {
  fs.writeFileSync(path.join(root, 'started'), String(home));
  process.stdout.write('\\n1. Open this link in your browser and sign in to your account\\n   https://auth.openai.com/codex/device\\n\\n2. Enter this one-time code (expires in 15 minutes)\\n   ABCD-1234\\n');
  const timer = setInterval(() => {
    if (!fs.existsSync(path.join(root, 'finish'))) return;
    clearInterval(timer);
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ tokens: { access_token: 'account-token' } }));
    process.exit(0);
  }, 20);
}
`;
  writeFileSync(join(bin, 'codex'), `#!${process.execPath}\n${script}`, { mode: 0o755 });
  const restore = savedEnv(['PATH', 'OPENAI_API_KEY', 'CODEX_API_KEY']);
  process.env.PATH = bin;
  delete process.env.OPENAI_API_KEY;
  delete process.env.CODEX_API_KEY;
  const hub = new AgentHub({ dataRoot, load: async () => { throw new Error('host login must not load an agent'); } });
  t.after(async () => { await hub.dispose(); restore(); rmSync(root, { recursive: true, force: true }); });

  const added = hub.addOAuthAccount('codex', { label: 'Login' });
  const account = added.accounts[0].id;
  const started = await hub.authBackend('codex', 'login', undefined, false, undefined, undefined, undefined, account);
  assert.equal(started.state, 'starting');
  let waiting;
  for (let i = 0; i < 300; i++) {
    waiting = await hub.authBackend('codex', 'status', started.loginId);
    if (waiting.state === 'waiting') break;
    await delay(20);
  }
  assert.equal(waiting.state, 'waiting');
  const expectedHome = join(dataRoot, 'oauth-accounts', 'codex', 'accounts', account, 'codex');
  assert.equal(readFileSync(join(root, 'started'), 'utf8'), expectedHome, 'login ran inside the account home');
  writeFileSync(join(root, 'finish'), '');
  let done;
  for (let i = 0; i < 300; i++) {
    done = await hub.authBackend('codex', 'status', started.loginId);
    if (done.state === 'completed') break;
    await delay(20);
  }
  assert.equal(done.state, 'completed');
  const view = hub.oauthAccounts('codex');
  assert.deepEqual([view.accounts[0].state, existsSync(join(expectedHome, 'auth.json'))], ['ready', true]);
  assert.equal((await hub.authBackend('codex', 'status')).auth, 'ok');
});
