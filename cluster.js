/**
 * Cluster entry point — University Portal Backend
 *
 * Spawns worker processes (capped at 2 to fit memory limits) with crash-loop protection.
 */

const cluster = require('cluster');
const os      = require('os');
const clusterBus = require('./utils/clusterBus');

const MAX_WORKERS = Number(process.env.MAX_WORKERS || 4);

const NUM_WORKERS = Math.min(
  MAX_WORKERS,
  process.env.WEB_CONCURRENCY
    ? parseInt(process.env.WEB_CONCURRENCY, 10)
    : Math.max(1, os.cpus().length)
);

const CRASH_WINDOW_MS = 60_000;
const MAX_CRASHES_IN_WINDOW = 5;

if (cluster.isPrimary) {
  console.log(`\n🚀 Primary ${process.pid} — forking ${NUM_WORKERS} worker(s)\n`);
  clusterBus.attachPrimaryRelay(cluster);

  for (let i = 0; i < NUM_WORKERS; i++) {
    cluster.fork();
  }

  let crashTimestamps = [];

  cluster.on('exit', (worker, code, signal) => {
    const now = Date.now();
    crashTimestamps = crashTimestamps.filter(ts => now - ts < CRASH_WINDOW_MS);
    crashTimestamps.push(now);

    const reason = signal || code;
    if (crashTimestamps.length > MAX_CRASHES_IN_WINDOW) {
      console.error(
        `🛑 Worker ${worker.process.pid} died (${reason}). Crash loop detected (${crashTimestamps.length} exits in ${CRASH_WINDOW_MS / 1000}s) — halting respawns.`
      );
      return;
    }

    const delayMs = Math.min(30_000, 1000 * Math.pow(2, crashTimestamps.length - 1));
    console.warn(`⚠️  Worker ${worker.process.pid} died (${reason}) — respawning in ${delayMs}ms…`);
    setTimeout(() => cluster.fork(), delayMs);
  });

  cluster.on('online', (worker) => {
    console.log(`✓ Worker ${worker.process.pid} online`);
  });
} else {
  require('./server.js');
  console.log(`  Worker ${process.pid} started`);
}
