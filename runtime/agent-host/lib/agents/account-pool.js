// Account pool for channels: candidate order, bounded failover and per-account
// cooldowns. One account is one channel with its own key. The pool has no I/O
// and no HTTP state, so the gateway and the tests use the same rules.
//
// Rules:
// - A chain has one primary channel plus up to MAX_FALLBACKS fallbacks
//   (MAX_POOL_SIZE accounts in total).
// - Candidates are tried in the configured order. Cooling accounts are skipped.
// - If every account is cooling, the pool returns the one that failed longest
//   ago (one probe) so a request never deadlocks.
// - Cooldowns: 401/403 -> authCooldownMs; 400 (quota / rate limit) ->
//   quotaCooldownMs doubled per failure up to 8x; other failures -> the
//   retry-after header if present, else baseCooldownMs doubled per failure up
//   to 32x. All durations are capped at maxCooldownMs.

export const MAX_FALLBACKS = 8;
export const MAX_POOL_SIZE = MAX_FALLBACKS + 1;

export const RETRYABLE_STATUSES = new Set([401, 403, 408, 429, 500, 502, 503, 504, 529]);

const NON_RETRYABLE_400_RE = /context_length_exceeded|maximum context length|prompt is too long|too many tokens|invalid_request_error.*schema|json schema|content_policy|safety|blocked|previous_response_not_found/i;
const RETRYABLE_400_RE = /insufficient_quota|quota exceeded|exceeded your current quota|insufficient[ _-]?balance|balance is not enough|out of credits|credit balance|billing|rate[ _-]?limit|concurrency limit|too many concurrent|model_not_found|model .* (?:deprecated|decommissioned|not available|does not exist)|余额不足|额度耗尽|额度不足|并发超限|模型已下线/i;

export const POOL_DEFAULTS = Object.freeze({
  maxAttempts: MAX_POOL_SIZE,
  maxCooldownMs: 5 * 60 * 1000,
  baseCooldownMs: 15_000,
  authCooldownMs: 3 * 60 * 1000,
  quotaCooldownMs: 60_000,
});

/** True for a 400 whose body means quota, balance, rate limit or model loss. */
export function isRetryableBadRequest(bodyText) {
  if (!bodyText || NON_RETRYABLE_400_RE.test(bodyText)) return false;
  return RETRYABLE_400_RE.test(bodyText);
}

/** True when the status (and body, for 400) means: try the next account. */
export function isRetryableFailure(status, bodyText = '') {
  return RETRYABLE_STATUSES.has(status) || (status === 400 && isRetryableBadRequest(bodyText));
}

/** retry-after header (seconds or HTTP date) in ms, clamped to [1s, maxMs]. */
export function parseRetryAfterMs(headerValue, maxMs = POOL_DEFAULTS.maxCooldownMs, nowMs = Date.now()) {
  if (!headerValue) return null;
  const trimmed = String(headerValue).trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.min(maxMs, Math.max(1000, Number(trimmed) * 1000));
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    const delta = dateMs - nowMs;
    if (delta > 0) return Math.min(maxMs, Math.max(1000, delta));
  }
  return null;
}

export class AccountPool {
  #entries = new Map(); // key -> { until, failures, lastFailureAt }
  #now;
  #options;

  // `now` can be replaced in tests; options override POOL_DEFAULTS.
  constructor({ now, ...options } = {}) {
    this.#now = typeof now === 'function' ? now : () => Date.now();
    this.#options = { ...POOL_DEFAULTS, ...options };
  }

  static keyOf(backendKey, candidate, index) {
    return `${backendKey}::${candidate?.channel?.id ?? `cand-${index}`}`;
  }

  // Ordered candidates for one request: ready accounts first (in configured
  // order, capped at maxAttempts); if none is ready, one probe of the account
  // that failed longest ago.
  begin(backendKey, candidates) {
    const now = this.#now();
    const ready = [];
    const cooling = [];
    (candidates ?? []).forEach((cand, index) => {
      const key = AccountPool.keyOf(backendKey, cand, index);
      const entry = this.#entries.get(key);
      if (entry && entry.until > now) cooling.push({ cand, key, lastFailureAt: entry.lastFailureAt });
      else ready.push({ cand, key });
    });
    if (ready.length > 0) return ready.slice(0, this.#options.maxAttempts);
    if (cooling.length > 0) {
      cooling.sort((a, b) => a.lastFailureAt - b.lastFailureAt);
      return [{ cand: cooling[0].cand, key: cooling[0].key }];
    }
    return [];
  }

  // Marks one account as failed and starts its cooldown.
  recordFailure(key, { status, retryAfterHeader = null } = {}) {
    const now = this.#now();
    const { maxCooldownMs, baseCooldownMs, authCooldownMs, quotaCooldownMs } = this.#options;
    const prev = this.#entries.get(key);
    const failures = (prev?.failures ?? 0) + 1;
    let cooldownMs;
    if (status === 401 || status === 403) {
      cooldownMs = authCooldownMs;
    } else if (status === 400) {
      cooldownMs = Math.min(maxCooldownMs, quotaCooldownMs * (2 ** Math.min(failures - 1, 3)));
    } else {
      const retryAfter = parseRetryAfterMs(retryAfterHeader, maxCooldownMs, now);
      cooldownMs = retryAfter ?? Math.min(maxCooldownMs, baseCooldownMs * (2 ** Math.min(failures - 1, 5)));
    }
    const until = now + cooldownMs;
    this.#entries.set(key, { until, failures, lastFailureAt: now });
    return { until, failures, cooldownMs };
  }

  // Marks one account as healthy again.
  recordSuccess(key) {
    this.#entries.delete(key);
  }

  clear(key) {
    this.#entries.delete(key);
  }

  clearAll() {
    this.#entries.clear();
  }

  // Removes every cooldown whose key starts with one of the prefixes
  // (backendId and slug share the same channels).
  clearMatching(prefixes) {
    for (const key of [...this.#entries.keys()]) {
      if (prefixes.some(prefix => key.startsWith(prefix))) this.#entries.delete(key);
    }
  }

  // Per-account health snapshot for the UI (channel list, quota view).
  health(backendKey, candidates) {
    const now = this.#now();
    return (candidates ?? []).map((cand, index) => {
      const key = AccountPool.keyOf(backendKey, cand, index);
      const entry = this.#entries.get(key);
      const cooling = Boolean(entry && entry.until > now);
      return {
        channelId: cand?.channel?.id ?? null,
        key,
        state: cooling ? 'cooling' : 'ready',
        failures: entry?.failures ?? 0,
        lastFailureAt: entry?.lastFailureAt ?? null,
        retryAt: cooling ? entry.until : null,
        cooldownRemainingMs: cooling ? entry.until - now : 0,
      };
    });
  }
}
