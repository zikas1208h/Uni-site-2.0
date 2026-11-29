const pino = require('pino');

const isTest = process.env.NODE_ENV === 'test' || process.argv.includes('--test');

const logger = pino({
  level: process.env.LOG_LEVEL || (isTest ? 'silent' : 'info'),
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'password',
      'newPassword',
      'currentPassword',
      'token',
      'verifyToken',
      'otp',
    ],
    censor: '[REDACTED]',
  },
  base: {
    service: 'hnu-portal-api',
    env: process.env.NODE_ENV || 'development',
  },
  timestamp: pino.stdTimeFunctions.isoTime,
});

module.exports = logger;
