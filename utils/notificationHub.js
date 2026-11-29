/**
 * Simultaneous Real-Time Notification Hub (Server-Sent Events)
 *
 * Maintains lightweight open SSE streams per authenticated userId and fans out
 * created notifications + multi-tab read-state sync events immediately.
 */
const Notification = require('../models/Notification');
const sc = require('./serverCache');
const clusterBus = require('./clusterBus');

const HEARTBEAT_MS = 25_000;
const MAX_CONNECTIONS_PER_USER = 5;
const MAX_TOTAL_CONNECTIONS = 10_000;
const subscribers = new Map(); // userId -> Map<res, cleanupFn>
let sharedHeartbeatTimer = null;

const getTotalConnections = () => {
  let count = 0;
  for (const map of subscribers.values()) {
    count += map.size;
  }
  return count;
};

const ensureHeartbeatRunning = () => {
  if (sharedHeartbeatTimer || getTotalConnections() === 0) return;
  sharedHeartbeatTimer = setInterval(() => {
    for (const [uid, map] of Array.from(subscribers.entries())) {
      for (const [res, cleanupFn] of Array.from(map.entries())) {
        try {
          if (res.writableEnded || res.destroyed) {
            cleanupFn();
            continue;
          }
          res.write(': ping\n\n');
          res.flush?.();
        } catch {
          cleanupFn();
        }
      }
      if (map.size === 0) subscribers.delete(uid);
    }
    if (getTotalConnections() === 0 && sharedHeartbeatTimer) {
      clearInterval(sharedHeartbeatTimer);
      sharedHeartbeatTimer = null;
    }
  }, HEARTBEAT_MS);
  if (typeof sharedHeartbeatTimer.unref === 'function') {
    sharedHeartbeatTimer.unref();
  }
};

const stopHeartbeatIfEmpty = () => {
  if (getTotalConnections() === 0 && sharedHeartbeatTimer) {
    clearInterval(sharedHeartbeatTimer);
    sharedHeartbeatTimer = null;
  }
};

const removeClient = (userId, res) => {
  const uid = userId?.toString();
  if (!uid) return;
  const map = subscribers.get(uid);
  if (!map) return;
  map.delete(res);
  if (map.size === 0) {
    subscribers.delete(uid);
  }
  stopHeartbeatIfEmpty();
};

const addClient = (userId, res) => {
  const uid = userId?.toString();
  if (!uid || !res) return () => {};

  let map = subscribers.get(uid);
  if (!map) {
    map = new Map();
    subscribers.set(uid, map);
  }

  // Cap concurrent SSE connections per user by evicting oldest stream
  while (map.size >= MAX_CONNECTIONS_PER_USER) {
    const oldestEntry = map.entries().next().value;
    if (!oldestEntry) break;
    const [oldRes, oldCleanup] = oldestEntry;
    try { oldCleanup(); } catch { map.delete(oldRes); }
    try { if (typeof oldRes.end === 'function' && !oldRes.writableEnded) oldRes.end(); } catch {}
  }

  // Cap server-wide open SSE streams to protect memory/FD limits
  if (getTotalConnections() >= MAX_TOTAL_CONNECTIONS) {
    try { if (typeof res.end === 'function' && !res.writableEnded) res.end(); } catch {}
    return () => {};
  }

  const cleanup = () => {
    if (typeof res.off === 'function') {
      res.off('close', cleanup);
      res.off('error', cleanup);
    } else if (typeof res.removeListener === 'function') {
      res.removeListener('close', cleanup);
      res.removeListener('error', cleanup);
    }
    removeClient(uid, res);
  };

  map.set(res, cleanup);
  ensureHeartbeatRunning();

  if (typeof res.on === 'function') {
    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  return cleanup;
};

const writeSseFrame = (res, eventName, payload) => {
  const data = JSON.stringify(payload);
  res.write(`event: ${eventName}\ndata: ${data}\n\n`);
  if (typeof res.flush === 'function') res.flush();
};

const localEmitToUser = (userId, eventName, payload) => {
  const uid = userId?.toString();
  if (!uid) return 0;
  const map = subscribers.get(uid);
  if (!map || map.size === 0) return 0;

  let delivered = 0;
  for (const [res, cleanupFn] of Array.from(map.entries())) {
    try {
      if (res.writableEnded || res.destroyed) {
        cleanupFn();
        continue;
      }
      writeSseFrame(res, eventName, payload);
      delivered += 1;
    } catch {
      cleanupFn();
    }
  }
  return delivered;
};

const emitToUser = (userId, eventName, payload, { localOnly = false } = {}) => {
  const uid = userId?.toString();
  if (!uid) return 0;
  const delivered = localEmitToUser(uid, eventName, payload);
  if (!localOnly) {
    clusterBus.publish('sse:emit', { userId: uid, eventName, payload });
  }
  return delivered;
};

clusterBus.subscribe('sse:emit', (msg) => {
  if (msg?.userId && msg?.eventName) {
    localEmitToUser(msg.userId, msg.eventName, msg.payload);
  }
});

const closeAllClients = () => {
  for (const [, map] of Array.from(subscribers.entries())) {
    for (const [res, cleanupFn] of Array.from(map.entries())) {
      try { cleanupFn(); } catch {}
      try { if (typeof res.end === 'function' && !res.writableEnded) res.end(); } catch {}
    }
  }
  subscribers.clear();
  stopHeartbeatIfEmpty();
};

const emitToUsers = (userIds, eventName, payload) => {
  const unique = new Set((userIds || []).map((id) => id?.toString()).filter(Boolean));
  let total = 0;
  for (const uid of unique) {
    total += emitToUser(uid, eventName, payload);
  }
  return total;
};

const createAndBroadcastNotifications = async (docs, courseInfo = null) => {
  if (!Array.isArray(docs) || docs.length === 0) return [];
  const inserted = await Notification.insertMany(docs, { ordered: false });
  sc.del('notif:unread:');

  inserted.forEach((doc) => {
    const plain = typeof doc.toObject === 'function' ? doc.toObject() : doc;
    if (courseInfo && plain.course) {
      plain.course = courseInfo;
    }
    emitToUser(plain.recipient, 'notification', plain);
  });

  return inserted;
};

const createAndBroadcastOne = async (doc, courseInfo = null) => {
  const created = await Notification.create(doc);
  if (doc?.recipient) {
    sc.del(`notif:unread:${doc.recipient.toString()}`);
  }
  const plain = typeof created.toObject === 'function' ? created.toObject() : created;
  if (courseInfo && plain.course) {
    plain.course = courseInfo;
  }
  emitToUser(plain.recipient, 'notification', plain);
  return created;
};

const getConnectedCount = () => getTotalConnections();

module.exports = {
  addClient,
  removeClient,
  emitToUser,
  emitToUsers,
  createAndBroadcastNotifications,
  createAndBroadcastOne,
  getConnectedCount,
  closeAllClients,
  MAX_CONNECTIONS_PER_USER,
  _hasActiveHeartbeat: () => Boolean(sharedHeartbeatTimer),
};
