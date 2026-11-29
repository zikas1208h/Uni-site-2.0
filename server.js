/**
 * University Portal System - Backend Server
 *
 * Copyright (c) 2026 Mazen Hossam. All Rights Reserved.
 * Licensed under the MIT License. See LICENSE file in the project root for full license information.
 *
 * @author Mazen Hossam <Zikas1208h@gmail.com>
 * @file Main server entrypoint for the University Portal backend
 * @version 1.1.0
 */

const dotenv = require('dotenv');
dotenv.config();

const dns = require('dns');
if (process.env.DNS_SERVERS) {
  dns.setServers(process.env.DNS_SERVERS.split(',').map(s => s.trim()).filter(Boolean));
} else if (!process.env.VERCEL && !process.env.RAILWAY_ENVIRONMENT && process.platform === 'win32') {
  // Work around Windows/ISP resolvers that refuse MongoDB Atlas SRV lookups in local dev
  dns.setServers(['8.8.8.8', '8.8.4.4', '1.1.1.1']);
}

const mongoose = require('mongoose');
const { app, connectDB } = require('./app');
const notificationHub = require('./utils/notificationHub');
const clusterBus = require('./utils/clusterBus');
const logger = require('./utils/logger');

// Pre-connect on startup
connectDB().catch(err => logger.error({ err: err.message }, 'MongoDB pre-connect error'));

// Listen on persistent hosts (skipped on Vercel serverless)
let server = null;
if (!process.env.VERCEL) {
  const PORT = process.env.PORT || 5000;
  server = app.listen(PORT, () => {
    logger.info({ port: PORT }, 'HNU Portal API listening');
    console.log(`\n🚀 Server running on port ${PORT}\n`);
  });

  const gracefulShutdown = async (signal) => {
    logger.info({ signal }, 'Shutdown signal received — draining connections');
    const forceTimer = setTimeout(() => {
      logger.error('Forced shutdown after 10s timeout');
      process.exit(1);
    }, 10_000);
    if (typeof forceTimer.unref === 'function') forceTimer.unref();

    try {
      notificationHub.closeAllClients();
      await clusterBus.close();
      if (server) {
        await new Promise((resolve) => server.close(resolve));
      }
      if (mongoose.connection.readyState !== 0) {
        await mongoose.connection.close(false);
      }
      logger.info('Graceful shutdown complete');
      process.exit(0);
    } catch (err) {
      logger.error({ err: err.message }, 'Shutdown error');
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
}

module.exports = app;
