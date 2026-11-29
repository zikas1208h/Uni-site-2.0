/**
 * Shared Express Application Factory — University Portal Backend
 *
 * Used by both server.js (Railway / local Node) and api/index.js (Vercel serverless).
 */
const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const helmet = require('helmet');
const mongoSanitize = require('express-mongo-sanitize');
const rateLimit = require('express-rate-limit');
const compression = require('compression');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const path = require('path');

const escapeRegex = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Build a strict CORS origin validator from environment variables.
 * Allows configured FRONTEND_URL, ALLOWED_ORIGINS, localhost:3000,
 * and (optionally) Vercel preview deploys scoped to VERCEL_PROJECT_SLUG.
 */
const buildCorsOriginValidator = () => {
  const extra = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);

  const allowedOrigins = [
    process.env.FRONTEND_URL,
    ...extra,
    'http://localhost:3000',
    'http://127.0.0.1:3000',
  ].filter(Boolean);

  const slug = (process.env.VERCEL_PROJECT_SLUG || '').trim();
  const vercelRegex = slug
    ? new RegExp(`^https://${escapeRegex(slug)}(-[a-z0-9-]+)?\\.vercel\\.app$`, 'i')
    : null;

  return (origin, cb) => {
    if (!origin) return cb(null, true);
    if (allowedOrigins.includes(origin)) return cb(null, true);
    if (vercelRegex && vercelRegex.test(origin)) return cb(null, true);
    return cb(null, false);
  };
};

// Cached DB connection (survives warm serverless invocations)
let connectionPromise = null;

const connectDB = async () => {
  if (mongoose.connection.readyState === 1) return mongoose.connection;
  if (connectionPromise) return connectionPromise;
  if (!process.env.MONGODB_URI) {
    throw new Error('MONGODB_URI environment variable is not set');
  }

  connectionPromise = mongoose.connect(process.env.MONGODB_URI, {
    serverSelectionTimeoutMS: 15000,
    socketTimeoutMS: 30000,
    connectTimeoutMS: 15000,
    bufferCommands: true,
    maxPoolSize: Number(process.env.MONGO_POOL_SIZE || 50),
    minPoolSize: 2,
    waitQueueTimeoutMS: 15000,
    heartbeatFrequencyMS: 10000,
    maxIdleTimeMS: 270000,
  }).then((conn) => {
    connectionPromise = null;
    console.log('✓ MongoDB connected');
    return conn;
  }).catch(err => {
    connectionPromise = null;
    throw err;
  });

  return connectionPromise;
};

const app = express();

// Trust reverse proxy (Railway / Vercel) for X-Forwarded-For rate-limiting
app.set('trust proxy', 1);

// Gzip responses (skip compression on SSE streams so events flush immediately)
app.use(compression({
  level: 6,
  threshold: 512,
  filter: (req, res) => {
    if (req.path.endsWith('/stream') || req.headers.accept === 'text/event-stream') {
      return false;
    }
    return compression.filter(req, res);
  },
}));
app.disable('x-powered-by');

// Security headers via Helmet (strict CSP allowing self, Google Fonts, and Cloudinary media)
const extraConnectOrigins = [
  process.env.FRONTEND_URL,
  ...(process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()),
].filter(Boolean);

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      fontSrc: ["'self'", 'data:', 'https://fonts.gstatic.com'],
      imgSrc: ["'self'", 'data:', 'blob:', 'https://res.cloudinary.com'],
      connectSrc: ["'self'", 'https://res.cloudinary.com', 'http://localhost:3000', 'http://127.0.0.1:3000', 'http://localhost:5000', ...extraConnectOrigins],
      mediaSrc: ["'self'", 'blob:', 'https://res.cloudinary.com'],
      frameAncestors: ["'none'"],
      objectSrc: ["'none'"],
    },
  },
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: false,
  referrerPolicy: { policy: 'no-referrer' },
  hsts: { maxAge: 31536000, includeSubDomains: true, preload: true },
  noSniff: true,
  frameguard: { action: 'deny' },
  xssFilter: true,
  hidePoweredBy: true,
}));

// Strip internal headers
app.use((req, res, next) => {
  res.removeHeader('Server');
  res.removeHeader('X-Powered-By');
  next();
});

// Strict CORS (registered before rate limiters so 429 responses still carry CORS headers)
const corsOptions = {
  origin: buildCorsOriginValidator(),
  credentials: true,
  optionsSuccessStatus: 200,
};
app.use(cors(corsOptions));
app.options('*', cors(corsOptions));

// Body parsers, cookies & static uploads (before authLimiter so keyGenerator can read normalized email)
app.use(cookieParser());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use('/uploads', express.static(path.join(__dirname, 'uploads'), {
  setHeaders: (res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', 'attachment');
  },
}));

// NoSQL injection sanitization
app.use(mongoSanitize());

const normalizeIp = (rawIp) => {
  const ip = (rawIp || 'unknown').trim();
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
};

const buildAuthRateLimitKey = (req) => {
  const ip = normalizeIp(req.ip || req.socket?.remoteAddress);
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  return email ? `${ip}:${email}` : ip;
};

const buildApiRateLimitKey = (req) => {
  try {
    const authHeader = req.header ? req.header('Authorization') : req.headers?.authorization;
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
    if (token && process.env.JWT_SECRET) {
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      if (decoded?.userId) return `user:${decoded.userId}`;
    }
  } catch {
    // Invalid/expired token falls back cleanly to normalized IP key
  }
  return `ip:${normalizeIp(req.ip || req.socket?.remoteAddress)}`;
};

// Rate limiters sized for 3,000+ concurrent campus users behind shared NAT IPs
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: (req) => buildApiRateLimitKey(req).startsWith('user:')
    ? Number(process.env.USER_RATE_LIMIT_MAX || 600)
    : Number(process.env.RATE_LIMIT_MAX || 3000),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: buildApiRateLimitKey,
  validate: { ip: false, xForwardedForHeader: false },
  message: { success: false, message: 'Too many requests, please try again later.' },
});

const heavyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.HEAVY_RATE_LIMIT_MAX || 40),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: buildApiRateLimitKey,
  validate: { ip: false, xForwardedForHeader: false },
  message: { success: false, message: 'Too many import/export requests, please try again shortly.' },
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.AUTH_RATE_LIMIT_MAX || 25),
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: buildAuthRateLimitKey,
  validate: { ip: false, xForwardedForHeader: false },
  message: { success: false, message: 'Too many authentication attempts, please try again later.' },
});

const otpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.OTP_RATE_LIMIT_MAX || 15),
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many verification attempts, please try again later.' },
});

const refreshLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.REFRESH_RATE_LIMIT_MAX || 60),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: buildApiRateLimitKey,
  validate: { ip: false, xForwardedForHeader: false },
  message: { success: false, message: 'Too many session refresh requests, please try again later.' },
});

const logger = require('./utils/logger');

app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    if (res.statusCode >= 500) {
      logger.error({ method: req.method, path: req.originalUrl, status: res.statusCode, ms: Date.now() - start }, 'Server error response');
    } else if (res.statusCode === 429) {
      logger.warn({ method: req.method, path: req.originalUrl, ip: req.ip }, 'Rate limit triggered');
    }
  });
  next();
});

app.use('/api/', apiLimiter);
app.use('/api/auth/login', authLimiter);
app.use('/api/auth/register', authLimiter);
app.use('/api/auth/refresh', refreshLimiter);
app.use('/api/auth/send-otp', otpLimiter);
app.use('/api/auth/verify-otp', otpLimiter);
app.use('/api/auth/setup-credentials', otpLimiter);
app.use('/api/auth/forgot-password', otpLimiter);
app.use('/api/auth/reset-password', otpLimiter);
app.use('/api/export', heavyLimiter);
app.use('/api/import', heavyLimiter);

// Disable caching for API responses
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.set('Pragma', 'no-cache');
  next();
});

// Ensure DB connection before API requests (with 1 short retry)
app.use(async (req, res, next) => {
  if (req.path === '/health' || req.path === '/') return next();
  try {
    await connectDB();
    next();
  } catch (err) {
    try {
      await new Promise(r => setTimeout(r, 200));
      await connectDB();
      next();
    } catch (err2) {
      console.error('DB connect error:', err2.message);
      res.status(503).json({ success: false, message: 'Database unavailable, please retry' });
    }
  }
});

// Routes
const routeMap = {
  '/api/auth':          path.join(__dirname, 'routes/auth'),
  '/api/students':      path.join(__dirname, 'routes/students'),
  '/api/courses':       path.join(__dirname, 'routes/courses'),
  '/api/dashboard':     path.join(__dirname, 'routes/dashboard'),
  '/api/materials':     path.join(__dirname, 'routes/materials'),
  '/api/grades':        path.join(__dirname, 'routes/grades'),
  '/api/registration':  path.join(__dirname, 'routes/registration'),
  '/api/assignments':   path.join(__dirname, 'routes/assignments'),
  '/api/submissions':   path.join(__dirname, 'routes/submissions'),
  '/api/notifications': path.join(__dirname, 'routes/notifications'),
  '/api/quizzes':       path.join(__dirname, 'routes/quizzes'),
  '/api/schedule':      path.join(__dirname, 'routes/schedule'),
  '/api/import':        path.join(__dirname, 'routes/import'),
  '/api/export':        path.join(__dirname, 'routes/export'),
};

for (const [prefix, file] of Object.entries(routeMap)) {
  app.use(prefix, require(file));
}

// Health check & root
app.get('/health', async (req, res) => {
  if (mongoose.connection.readyState !== 1 && process.env.MONGODB_URI) {
    await Promise.race([
      connectDB().catch(() => {}),
      new Promise((r) => setTimeout(r, 3000)),
    ]);
  }
  res.status(200).json({
    status: 'OK',
    timestamp: new Date().toISOString(),
    mongodb: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected',
  });
});

app.get('/', (req, res) => {
  res.json({ message: 'HNU Portal API', version: '1.1.0', status: 'running' });
});

// 404 Handler
app.use((req, res) => {
  res.status(404).json({ success: false, message: 'Route not found' });
});

// Global Error Handler — never expose stack traces or internal errors in production
app.use((err, req, res, next) => {
  logger.error({ err, method: req.method, path: req.originalUrl }, '[Global Error]');
  const isProd = process.env.NODE_ENV === 'production';
  const status = err.status || err.statusCode || 500;
  res.status(status).json({
    success: false,
    message: isProd && status === 500 ? 'An internal error occurred' : (err.message || 'Internal Server Error'),
    ...(isProd ? {} : { stack: err.stack }),
  });
});

module.exports = { app, connectDB, buildCorsOriginValidator, buildAuthRateLimitKey, buildApiRateLimitKey };
