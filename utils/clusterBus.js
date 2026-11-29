/**
 * Cluster / Multi-Instance Event Bus
 *
 * Uses Redis Pub/Sub when REDIS_URL + ioredis are configured, and automatically
 * falls back to Node.js cluster IPC so multiple workers share SSE broadcasts and
 * cache invalidations seamlessly even without an external Redis server.
 */

const listeners = new Map(); // channel -> Set<Function>
let redisPub = null;
let redisSub = null;
let ipcAttached = false;

const dispatchLocal = (channel, payload) => {
  const set = listeners.get(channel);
  if (!set || set.size === 0) return;
  for (const fn of Array.from(set)) {
    try {
      fn(payload);
    } catch (err) {
      console.warn(`[clusterBus] listener error on ${channel}:`, err.message);
    }
  }
};

const ensureIpcWorkerListener = () => {
  if (ipcAttached) return;
  ipcAttached = true;
  if (typeof process.on === 'function') {
    process.on('message', (msg) => {
      if (msg && msg.__clusterBus === true && msg.channel) {
        dispatchLocal(msg.channel, msg.payload);
      }
    });
  }
};

// Optional Redis adapter (activates automatically if REDIS_URL and ioredis exist)
if (process.env.REDIS_URL) {
  try {
    const Redis = require('ioredis');
    redisPub = new Redis(process.env.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 2 });
    redisSub = new Redis(process.env.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 2 });
    redisSub.on('message', (channel, raw) => {
      try {
        const parsed = JSON.parse(raw);
        if (parsed?.senderPid === process.pid) return;
        dispatchLocal(channel, parsed?.payload);
      } catch { /* ignore malformed frame */ }
    });
  } catch {
    redisPub = null;
    redisSub = null;
  }
}

/**
 * Attach relay handler on the cluster primary process so messages from any worker
 * are broadcast to all other sibling workers (excluding the origin worker).
 */
const attachPrimaryRelay = (clusterModule) => {
  if (!clusterModule || !clusterModule.isPrimary) return;
  clusterModule.on('fork', (worker) => {
    worker.on('message', (msg) => {
      if (!msg || msg.__clusterBus !== true) return;
      const peers = Object.values(clusterModule.workers || {});
      for (const peer of peers) {
        if (!peer || peer.id === worker.id || !peer.isConnected()) continue;
        try {
          peer.send(msg);
        } catch { /* ignore disconnected worker */ }
      }
    });
  });
};

/**
 * Publish an event across cluster workers (and Redis if enabled).
 */
const publish = (channel, payload) => {
  if (!channel) return;
  if (redisPub) {
    try {
      redisPub.publish(channel, JSON.stringify({ senderPid: process.pid, payload })).catch(() => {});
      return;
    } catch { /* fall through to IPC */ }
  }
  if (typeof process.send === 'function') {
    try {
      process.send({ __clusterBus: true, channel, payload });
    } catch { /* ignore if IPC channel closed */ }
  }
};

/**
 * Subscribe to remote cluster messages for a given channel.
 * Returns an unsubscribe function.
 */
const subscribe = (channel, handler) => {
  if (!channel || typeof handler !== 'function') return () => {};
  ensureIpcWorkerListener();
  let set = listeners.get(channel);
  if (!set) {
    set = new Set();
    listeners.set(channel, set);
    if (redisSub) {
      try { redisSub.subscribe(channel).catch(() => {}); } catch {}
    }
  }
  set.add(handler);
  return () => {
    set.delete(handler);
    if (set.size === 0) listeners.delete(channel);
  };
};

const close = async () => {
  listeners.clear();
  if (redisPub) {
    try { await redisPub.quit(); } catch {}
    redisPub = null;
  }
  if (redisSub) {
    try { await redisSub.quit(); } catch {}
    redisSub = null;
  }
};

module.exports = {
  publish,
  subscribe,
  attachPrimaryRelay,
  dispatchLocal,
  close,
};
