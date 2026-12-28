// Limits of the channel account pool: one channel per account/key.
// Must match the host: runtime/agent-host/lib/agents/account-pool.js
// (MAX_FALLBACKS = 8, MAX_POOL_SIZE = 9).
const channelMaxFallbacks = 8;
const channelMaxPoolSize = channelMaxFallbacks + 1;
