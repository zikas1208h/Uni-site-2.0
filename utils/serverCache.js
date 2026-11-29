/**
 * Server-side cache utility using node-cache
 * Sized for 5,000 student load:
 *   - GPA cached 2 min per student (5k × ~500 bytes = 2.5MB max)
 *   - Dashboard cached 1 min per student
 *   - Schedule/master cached 10 min (shared across all users)
 *   - Staff list / courses cached 5 min
 */
const NodeCache = require('node-cache');
const clusterBus = require('./clusterBus');

// stdTTL = default TTL in seconds, checkperiod = cleanup interval, maxKeys bounds RAM under 3k+ load
const cache = new NodeCache({ stdTTL: 120, checkperiod: 60, useClones: false, maxKeys: 25000 });
const inFlight = new Map();

/**
 * Safely write to NodeCache without crashing if maxKeys is temporarily reached.
 */
const set = (key, val, ttl) => {
  try {
    cache.set(key, val, ttl !== undefined ? ttl : undefined);
  } catch (err) {
    if (err && err.errorcode === 'ECACHEFULL') {
      cache.flushAll();
      try { cache.set(key, val, ttl !== undefined ? ttl : undefined); } catch {}
    }
  }
};

/**
 * Get or compute a cached value with single-flight promise coalescing
 * so 3,000+ concurrent cache misses collapse into a single DB query.
 * @param {string} key - Cache key
 * @param {Function} fn - Async function to compute value on cache miss
 * @param {number} [ttl] - TTL in seconds (overrides default)
 */
const getOrSet = async (key, fn, ttl) => {
  const cached = cache.get(key);
  if (cached !== undefined) return cached;

  if (inFlight.has(key)) {
    return inFlight.get(key);
  }

  const promise = Promise.resolve()
    .then(fn)
    .then((value) => {
      set(key, value, ttl);
      return value;
    })
    .finally(() => {
      inFlight.delete(key);
    });

  inFlight.set(key, promise);
  return promise;
};

const delLocal = (keyOrPrefix) => {
  if (!keyOrPrefix) return;
  if (!keyOrPrefix.endsWith(':')) {
    cache.del(keyOrPrefix);
    return;
  }
  const keys = cache.keys().filter(k => k.startsWith(keyOrPrefix));
  cache.del(keys);
};

/**
 * Invalidate one or more cache keys (supports prefix wildcard) across all cluster workers.
 * serverCache.del('gpa:') deletes all keys starting with 'gpa:'
 */
const del = (keyOrPrefix) => {
  delLocal(keyOrPrefix);
  clusterBus.publish('cache:del', { keyOrPrefix });
};

/** Flush the entire cache across all cluster workers */
const flushLocal = () => cache.flushAll();
const flush = () => {
  flushLocal();
  clusterBus.publish('cache:flush', {});
};

clusterBus.subscribe('cache:del', (msg) => {
  if (msg?.keyOrPrefix) delLocal(msg.keyOrPrefix);
});
clusterBus.subscribe('cache:flush', () => {
  flushLocal();
});

const TTL = {
  GPA:          120,   // 2 min  — per-student GPA
  DASHBOARD:     60,   // 1 min  — per-student dashboard stats
  SCHEDULE:     600,   // 10 min — master schedule (shared)
  COURSES:      300,   // 5 min  — course list
  STAFF:        300,   // 5 min  — staff list
  STATS:        180,   // 3 min  — grade statistics
  AUTH_USER:     60,   // 1 min  — authenticated user lookup
  REGISTRATION:  30,   // 30 sec — active registration window
  UNREAD_COUNT:  20,   // 20 sec — per-user notification badge count
};

module.exports = { getOrSet, set, del, flush, TTL, _cache: cache };

