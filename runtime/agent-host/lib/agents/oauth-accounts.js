// Multiple OAuth sign-in accounts per external agent CLI.
//
// One account is one isolated credential home for a CLI. The CLI reads its
// own token from that home because the spawn environment points at it:
//   Claude Code  CLAUDE_CONFIG_DIR
//   Codex        CODEX_HOME
//   Antigravity  HOME + file token storage (the shared OS keyring would mix accounts)
//   Gemini CLI   GEMINI_CLI_HOME
//   OpenCode     XDG_DATA_HOME / XDG_CONFIG_HOME / XDG_STATE_HOME / XDG_CACHE_HOME
//
// The registry keeps the order of accounts and the preferred (active) one.
// Selection reuses AccountPool: the active account is the primary, the next
// ready account in order is the fallback. A quota, rate-limit or auth failure
// puts that account in cooldown; new sessions then use the next ready account
// until the cooldown ends.
//
// No subprocess, HTTP or host state lives here: callers (hub, login) inject
// the environment and record failures. Tests drive it with a fake clock.
import { randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { AccountPool, MAX_POOL_SIZE } from './account-pool.js';
import { AgentError } from './errors.js';

export const MAX_OAUTH_ACCOUNTS = MAX_POOL_SIZE;
export const OAUTH_ACCOUNT_BACKENDS = Object.freeze(['claude', 'codex', 'acp:agy', 'acp:gemini', 'acp:opencode']);

const SLUGS = { claude: 'claude', codex: 'codex', 'acp:agy': 'agy', 'acp:gemini': 'gemini', 'acp:opencode': 'opencode' };
const AGY_TOKEN_FILES = ['antigravity-oauth-token-unified', 'antigravity-oauth-token', 'jetski-standalone-oauth-token'];

const expand = (value, home) => {
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const path = value.trim();
  if (path === '~') return home;
  if (path.startsWith('~/')) return join(home, path.slice(2));
  return path;
};
const baseHome = (env = process.env) => env.HOME || env.USERPROFILE || homedir();
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmptyFile = file => {
  try { return readFileSync(file).length > 0; } catch { return false; }
};
const validId = id => typeof id === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(id);
const validateBackend = backend => {
  if (!Object.hasOwn(SLUGS, backend)) throw new AgentError('unsupported', `${backend} has no OAuth accounts here`);
  return backend;
};

/** Spawn environment overrides that point the CLI at one account home. */
export function oauthAccountEnv(backend, dir) {
  validateBackend(backend);
  if (backend === 'claude') return { CLAUDE_CONFIG_DIR: join(dir, 'config') };
  if (backend === 'codex') return { CODEX_HOME: join(dir, 'codex') };
  if (backend === 'acp:gemini') return { GEMINI_CLI_HOME: join(dir, 'gemini') };
  if (backend === 'acp:opencode') {
    return {
      XDG_DATA_HOME: join(dir, 'share'),
      XDG_CONFIG_HOME: join(dir, 'config'),
      XDG_STATE_HOME: join(dir, 'state'),
      XDG_CACHE_HOME: join(dir, 'cache'),
    };
  }
  const home = join(dir, 'home');
  return {
    HOME: home,
    USERPROFILE: home,
    // Without this agy uses the OS keyring, which is shared by every home.
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
    SSH_CONNECTION: undefined,
    SSH_CLIENT: undefined,
    SSH_TTY: undefined,
    WSL_DISTRO_NAME: undefined,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    XDG_CACHE_HOME: join(home, '.cache'),
  };
}

/** Files that hold the account's sign-in, given the account environment. */
export function oauthCredentialFiles(backend, env) {
  validateBackend(backend);
  if (backend === 'claude') return [join(env.CLAUDE_CONFIG_DIR, '.credentials.json')];
  if (backend === 'codex') return [join(env.CODEX_HOME, 'auth.json')];
  if (backend === 'acp:gemini') return [join(env.GEMINI_CLI_HOME, '.gemini', 'oauth_creds.json')];
  if (backend === 'acp:opencode') return [join(env.XDG_DATA_HOME, 'opencode', 'auth.json')];
  const gemini = join(env.HOME, '.gemini');
  return [...AGY_TOKEN_FILES.map(name => join(gemini, 'antigravity-cli', name)), join(gemini, 'oauth_creds.json')];
}

/** Copies the CLI's current native sign-in into an account home: [{ from, to }]. */
function importSources(backend, dir, baseEnv = process.env) {
  const home = baseHome(baseEnv);
  if (backend === 'claude') {
    const nativeDir = expand(baseEnv.CLAUDE_CONFIG_DIR, home) || join(home, '.claude');
    return [{ from: join(nativeDir, '.credentials.json'), to: join(dir, 'config', '.credentials.json') }];
  }
  if (backend === 'codex') {
    const nativeDir = expand(baseEnv.CODEX_HOME, home) || join(home, '.codex');
    return [{ from: join(nativeDir, 'auth.json'), to: join(dir, 'codex', 'auth.json') }];
  }
  if (backend === 'acp:gemini') {
    const nativeHome = expand(baseEnv.GEMINI_CLI_HOME, home) || home;
    return ['oauth_creds.json', 'google_accounts.json'].map(name => ({
      from: join(nativeHome, '.gemini', name),
      to: join(dir, 'gemini', '.gemini', name),
    }));
  }
  if (backend === 'acp:opencode') {
    const xdg = expand(baseEnv.XDG_DATA_HOME, home) || join(home, '.local', 'share');
    const sources = [join(xdg, 'opencode', 'auth.json')];
    if (process.platform === 'win32' && baseEnv.LOCALAPPDATA?.trim()) {
      sources.push(join(baseEnv.LOCALAPPDATA.trim(), 'opencode', 'auth.json'));
    }
    return sources.map(from => ({ from, to: join(dir, 'share', 'opencode', 'auth.json') }));
  }
  const nativeGemini = join(home, '.gemini');
  const files = [...AGY_TOKEN_FILES.map(name => join('antigravity-cli', name)), 'oauth_creds.json'];
  return files.map(rel => ({
    from: join(nativeGemini, rel),
    to: join(dir, 'home', '.gemini', rel),
  }));
}

/** Status cooldown class for a failed turn's text: 429 rate, 400 quota, 401 auth, or null. */
export function oauthFailureStatusOf(text) {
  const value = String(text ?? '');
  if (value.trim() === '') return null;
  if (/(?:\b429\b|rate[ _-]?limit|too many requests|throttl)/i.test(value)) return 429;
  if (/(?:quota|usage limit|limit reached|insufficient[ _-]?(?:quota|balance|credit)|out of credits|credit balance|exceeded your|billing)/i.test(value)) return 400;
  if (/(?:\b(?:401|403)\b|unauthori[sz]ed|invalid[ _-]?(?:token|grant|api[ _-]?key|credentials)|authentication|not (?:logged|signed) in|sign[ _-]?in required|session expired|re-?login)/i.test(value)) return 401;
  return null;
}

export class OAuthAccounts {
  #root;
  #now;
  #pool;
  #debug;

  constructor({ dataRoot, now, pool, debug } = {}) {
    if (typeof dataRoot !== 'string' || dataRoot === '') throw new TypeError('OAuthAccounts needs a dataRoot');
    this.#root = join(dataRoot, 'oauth-accounts');
    this.#now = typeof now === 'function' ? now : () => Date.now();
    this.#pool = pool ?? new AccountPool({ now: this.#now });
    this.#debug = typeof debug === 'function' ? debug : () => {};
  }

  static supports(backend) {
    return Object.hasOwn(SLUGS, backend);
  }

  #dir(backend) {
    return join(this.#root, SLUGS[validateBackend(backend)]);
  }

  #home(backend, id) {
    return join(this.#dir(backend), 'accounts', id);
  }

  #file(backend) {
    return join(this.#dir(backend), 'accounts.json');
  }

  #poolKey(backend, id) {
    return `oauth:${backend}::${id}`;
  }

  #poolBackend(backend) {
    return `oauth:${backend}`;
  }

  #read(backend) {
    const file = this.#file(backend);
    let source;
    try {
      source = readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return { active: null, accounts: [] };
      throw new AgentError('oauth-account-store-failed', 'the OAuth account store could not be read on this host');
    }
    let data;
    try { data = JSON.parse(source); } catch { data = undefined; }
    if (!isObject(data) || !Array.isArray(data.accounts)) {
      throw new AgentError('oauth-account-store-failed', 'the OAuth account store is not valid on this host');
    }
    const accounts = [];
    for (const row of data.accounts) {
      if (!isObject(row) || !validId(row.id) || typeof row.label !== 'string') continue;
      accounts.push({ id: row.id, label: row.label, ...(Number.isFinite(row.addedAt) ? { addedAt: row.addedAt } : {}) });
    }
    const active = accounts.some(row => row.id === data.active) ? data.active : null;
    return { active, accounts };
  }

  #write(backend, data) {
    const file = this.#file(backend);
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(temporary, `${JSON.stringify({ version: 1, active: data.active ?? null, accounts: data.accounts }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      renameSync(temporary, file);
    } catch {
      try { rmSync(temporary, { force: true }); } catch {}
      throw new AgentError('oauth-account-store-failed', 'the OAuth account store could not be saved on this host');
    }
  }

  // Active account first, the rest in configured (fallback) order.
  #ordered(data) {
    if (data.active === null) return [...data.accounts];
    const active = data.accounts.find(row => row.id === data.active);
    return active ? [active, ...data.accounts.filter(row => row.id !== active.id)] : [...data.accounts];
  }

  #state(backend, id) {
    const env = oauthAccountEnv(backend, this.#home(backend, id));
    return oauthCredentialFiles(backend, env).some(nonEmptyFile) ? 'ready' : 'missing';
  }

  #view(backend, data) {
    const ordered = this.#ordered(data);
    const health = this.#pool.health(this.#poolBackend(backend), ordered.map(row => ({ channel: { id: row.id } })));
    const byId = new Map(health.map(row => [row.channelId, row]));
    return {
      backend,
      max: MAX_OAUTH_ACCOUNTS,
      active: data.active,
      accounts: ordered.map(row => {
        const status = byId.get(row.id);
        return {
          id: row.id,
          label: row.label,
          ...(row.addedAt === undefined ? {} : { addedAt: row.addedAt }),
          active: row.id === data.active,
          state: this.#state(backend, row.id),
          cooling: status?.state === 'cooling',
          failures: status?.failures ?? 0,
          ...(status?.retryAt ? { retryAt: status.retryAt } : {}),
        };
      }),
    };
  }

  /** Every account of one CLI with its sign-in state and cooldown. */
  list(backend) {
    return this.#view(backend, this.#read(backend));
  }

  /** Creates an empty account home; sign in into it with `authBackend(..., accountId)`. */
  add(backend, { label } = {}) {
    validateBackend(backend);
    const data = this.#read(backend);
    if (data.accounts.length >= MAX_OAUTH_ACCOUNTS) {
      throw new AgentError('oauth-account-limit', `at most ${MAX_OAUTH_ACCOUNTS} OAuth accounts are allowed per CLI`);
    }
    const id = `acct-${randomUUID().replace(/-/g, '').slice(0, 8)}`;
    const name = typeof label === 'string' && label.trim() !== '' ? label.trim().slice(0, 128) : `Account ${data.accounts.length + 1}`;
    mkdirSync(this.#home(backend, id), { recursive: true, mode: 0o700 });
    data.accounts.push({ id, label: name, addedAt: this.#now() });
    if (data.active === null) data.active = id;
    this.#write(backend, data);
    this.#debug(`oauth accounts: ${backend} added ${id}`);
    return this.list(backend);
  }

  /** Adds an account from the CLI's current native sign-in (opencode, Gemini CLI, or any CLI already signed in). */
  importCurrent(backend, { label } = {}) {
    validateBackend(backend);
    const data = this.#read(backend);
    if (data.accounts.length >= MAX_OAUTH_ACCOUNTS) {
      throw new AgentError('oauth-account-limit', `at most ${MAX_OAUTH_ACCOUNTS} OAuth accounts are allowed per CLI`);
    }
    const id = `acct-${randomUUID().replace(/-/g, '').slice(0, 8)}`;
    const home = this.#home(backend, id);
    mkdirSync(home, { recursive: true, mode: 0o700 });
    let copied = 0;
    try {
      for (const { from, to } of importSources(backend, home)) {
        if (!nonEmptyFile(from) || existsSync(to)) continue;
        mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
        copyFileSync(from, to);
        try { chmodSync(to, 0o600); } catch { /* best effort */ }
        copied += 1;
      }
    } catch {
      rmSync(home, { recursive: true, force: true });
      throw new AgentError('oauth-account-store-failed', 'the saved sign-in could not be copied on this host');
    }
    if (copied === 0) {
      rmSync(home, { recursive: true, force: true });
      throw new AgentError('oauth-account-missing', 'no saved sign-in was found for this CLI on this host; sign in with the CLI first');
    }
    const name = typeof label === 'string' && label.trim() !== '' ? label.trim().slice(0, 128) : `Account ${data.accounts.length + 1}`;
    data.accounts.push({ id, label: name, addedAt: this.#now() });
    if (data.active === null) data.active = id;
    this.#write(backend, data);
    this.#debug(`oauth accounts: ${backend} imported ${id}`);
    return this.list(backend);
  }

  /** `null` goes back to the CLI's own sign-in (no account home). */
  use(backend, accountId) {
    validateBackend(backend);
    const data = this.#read(backend);
    if (accountId === null) {
      data.active = null;
    } else {
      if (!validId(accountId) || !data.accounts.some(row => row.id === accountId)) {
        throw new AgentError('unknown-oauth-account', 'no such OAuth account on this host');
      }
      data.active = accountId;
      this.#pool.clear(this.#poolKey(backend, accountId));
    }
    this.#write(backend, data);
    return this.list(backend);
  }

  rename(backend, accountId, label) {
    validateBackend(backend);
    const name = typeof label === 'string' ? label.trim() : '';
    if (name === '' || name.length > 128) throw new AgentError('bad-request', 'name must be one line under 128 characters');
    const data = this.#read(backend);
    const row = data.accounts.find(each => each.id === accountId);
    if (!validId(accountId) || row === undefined) throw new AgentError('unknown-oauth-account', 'no such OAuth account on this host');
    row.label = name;
    this.#write(backend, data);
    return this.list(backend);
  }

  remove(backend, accountId) {
    validateBackend(backend);
    const data = this.#read(backend);
    if (!validId(accountId) || !data.accounts.some(row => row.id === accountId)) {
      throw new AgentError('unknown-oauth-account', 'no such OAuth account on this host');
    }
    data.accounts = data.accounts.filter(row => row.id !== accountId);
    if (data.active === accountId) data.active = data.accounts[0]?.id ?? null;
    this.#write(backend, data);
    this.#pool.clear(this.#poolKey(backend, accountId));
    rmSync(this.#home(backend, accountId), { recursive: true, force: true });
    this.#debug(`oauth accounts: ${backend} removed ${accountId}`);
    return this.list(backend);
  }

  /**
   * Environment for the next spawn of `backend`: the active account, or the
   * next ready account when the active one is cooling. Native sign-in when
   * there is no active account.
   */
  envFor(backend) {
    if (!Object.hasOwn(SLUGS, backend)) return { env: undefined, accountId: null };
    const data = this.#read(backend);
    if (data.active === null || data.accounts.length === 0) return { env: undefined, accountId: null };
    // A home without a saved sign-in cannot serve a session; leave it out so a
    // ready fallback takes the session instead, and keep the CLI's own sign-in
    // when no account is signed in yet.
    const ready = this.#ordered(data).filter(row => this.#state(backend, row.id) === 'ready');
    if (ready.length === 0) return { env: undefined, accountId: null };
    const picked = this.#pool.begin(this.#poolBackend(backend), ready.map(row => ({ channel: { id: row.id } })));
    const accountId = picked[0]?.cand?.channel?.id ?? ready[0].id;
    return { env: oauthAccountEnv(backend, this.#home(backend, accountId)), accountId };
  }

  /** Environment for one named account (login into it). */
  envForAccount(backend, accountId) {
    validateBackend(backend);
    const data = this.#read(backend);
    if (!validId(accountId) || !data.accounts.some(row => row.id === accountId)) {
      throw new AgentError('unknown-oauth-account', 'no such OAuth account on this host');
    }
    return { env: oauthAccountEnv(backend, this.#home(backend, accountId)), accountId };
  }

  recordFailure(backend, accountId, { status, retryAfterHeader = null } = {}) {
    if (!Object.hasOwn(SLUGS, backend) || !validId(accountId)) return null;
    return this.#pool.recordFailure(this.#poolKey(backend, accountId), { status, retryAfterHeader });
  }

  recordSuccess(backend, accountId) {
    if (!Object.hasOwn(SLUGS, backend) || !validId(accountId)) return;
    this.#pool.clear(this.#poolKey(backend, accountId));
  }
}
