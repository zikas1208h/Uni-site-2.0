const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const jwt = require('jsonwebtoken');

const sc = require('../utils/serverCache');
const notificationHub = require('../utils/notificationHub');
const {
  isValidRasterImage,
  isAllowedSubmissionFile,
  isTrustedCloudinaryUrl,
} = require('../utils/fileValidation');
const { buildApiRateLimitKey } = require('../app');
const clusterBus = require('../utils/clusterBus');
const { validateBody } = require('../middleware/validate');
const {
  loginSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
} = require('../validation/schemas');
const logger = require('../utils/logger');
const { assertStorageAvailable } = require('../utils/cloudinary');
const {
  getAccessSecret,
  getRefreshSecret,
  getOtpVerifySecret,
  signAccessToken,
  setRefreshCookie,
  REFRESH_COOKIE_NAME,
} = require('../utils/tokenCookies');
const { auth } = require('../middleware/auth');

test('serverCache.getOrSet coalesces 50 concurrent cold misses into 1 factory call', async () => {
  sc.flush();
  let calls = 0;
  const key = `test:stampede:${Date.now()}`;
  const factory = async () => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 25));
    return { ok: true, count: calls };
  };

  const results = await Promise.all(
    Array.from({ length: 50 }, () => sc.getOrSet(key, factory, 10))
  );

  assert.equal(calls, 1);
  assert.equal(results.length, 50);
  results.forEach((r) => assert.deepEqual(r, { ok: true, count: 1 }));
});

test('notificationHub shares a single heartbeat timer and enforces MAX_CONNECTIONS_PER_USER', () => {
  const uid = `user-sse-${Date.now()}`;
  const makeMockRes = () => {
    const res = new EventEmitter();
    res.writableEnded = false;
    res.destroyed = false;
    res.frames = [];
    res.write = (chunk) => res.frames.push(chunk);
    res.end = () => {
      res.writableEnded = true;
    };
    return res;
  };

  const streams = [];
  const totalOverLimit = notificationHub.MAX_CONNECTIONS_PER_USER + 2;
  for (let i = 0; i < totalOverLimit; i++) {
    const mockRes = makeMockRes();
    streams.push(mockRes);
    notificationHub.addClient(uid, mockRes);
  }

  // Only MAX_CONNECTIONS_PER_USER stay active; oldest 2 evicted & closed
  assert.equal(streams[0].writableEnded, true);
  assert.equal(streams[1].writableEnded, true);
  assert.equal(streams[totalOverLimit - 1].writableEnded, false);
  assert.equal(notificationHub._hasActiveHeartbeat(), true);
  assert.equal(notificationHub.getConnectedCount() >= notificationHub.MAX_CONNECTIONS_PER_USER, true);

  // Clean up remaining streams and verify shared heartbeat stops
  streams.forEach((s) => s.emit('close'));
  assert.equal(notificationHub.getConnectedCount(), 0);
  assert.equal(notificationHub._hasActiveHeartbeat(), false);
});

test('fileValidation.isValidRasterImage accepts valid magic bytes and blocks SVG/spoofed uploads', () => {
  const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  const validJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  const validGif = Buffer.from('GIF89a\x01\x00\x01\x00\x80\x00');
  const validWebp = Buffer.from('RIFF\x24\x00\x00\x00WEBP');
  const svgPayload = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

  assert.equal(isValidRasterImage(validPng, 'image/png', 'avatar.png'), true);
  assert.equal(isValidRasterImage(validJpg, 'image/jpeg', 'avatar.jpg'), true);
  assert.equal(isValidRasterImage(validGif, 'image/gif', 'avatar.gif'), true);
  assert.equal(isValidRasterImage(validWebp, 'image/webp', 'avatar.webp'), true);

  assert.equal(isValidRasterImage(svgPayload, 'image/svg+xml', 'xss.svg'), false);
  assert.equal(isValidRasterImage(svgPayload, 'image/png', 'spoof.png'), false);
  assert.equal(isValidRasterImage(validPng, 'image/jpeg', 'mismatch.jpg'), false);
  assert.equal(isValidRasterImage(validPng, 'image/png', 'bad.svg'), false);
});

test('fileValidation.isAllowedSubmissionFile blocks dangerous extensions and traversal', () => {
  assert.equal(isAllowedSubmissionFile('homework.pdf', 'application/pdf'), true);
  assert.equal(isAllowedSubmissionFile('report.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'), true);
  assert.equal(isAllowedSubmissionFile('project.zip', 'application/zip'), true);

  assert.equal(isAllowedSubmissionFile('payload.svg', 'image/svg+xml'), false);
  assert.equal(isAllowedSubmissionFile('shell.html', 'text/html'), false);
  assert.equal(isAllowedSubmissionFile('malware.pdf.exe', 'application/pdf'), false);
  assert.equal(isAllowedSubmissionFile('bad.exe.pdf', 'application/pdf'), false);
  assert.equal(isAllowedSubmissionFile('../escape.pdf', 'application/pdf'), false);
});

test('fileValidation.isTrustedCloudinaryUrl permits only https res.cloudinary.com', () => {
  assert.equal(isTrustedCloudinaryUrl('https://res.cloudinary.com/demo/raw/upload/file.pdf'), true);
  assert.equal(isTrustedCloudinaryUrl('http://169.254.169.254/latest/meta-data/'), false);
  assert.equal(isTrustedCloudinaryUrl('http://localhost:5000/api/auth'), false);
  assert.equal(isTrustedCloudinaryUrl('https://evil.example.com/file.pdf'), false);
});

test('buildApiRateLimitKey scopes authenticated requests by userId and fallback by IP', () => {
  const prevSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'unit-test-secret-key';
  try {
    const token = jwt.sign({ userId: 'student123', role: 'student' }, process.env.JWT_SECRET);
    const authedReq = {
      ip: '10.0.0.1',
      header: (name) => (name.toLowerCase() === 'authorization' ? `Bearer ${token}` : null),
    };
    const anonReq = {
      ip: '::ffff:192.168.1.50',
      header: () => null,
    };

    assert.equal(buildApiRateLimitKey(authedReq), 'user:student123');
    assert.equal(buildApiRateLimitKey(anonReq), 'ip:192.168.1.50');
  } finally {
    if (prevSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevSecret;
  }
});

test('clusterBus dispatches subscribed channel events locally and unsubscribes cleanly', () => {
  const received = [];
  const off = clusterBus.subscribe('test:channel', (payload) => received.push(payload));
  clusterBus.dispatchLocal('test:channel', { n: 1 });
  off();
  clusterBus.dispatchLocal('test:channel', { n: 2 });
  assert.deepEqual(received, [{ n: 1 }]);
});

test('validateBody enforces zod schema cleanly and rejects malformed payloads with 400', () => {
  const mw = validateBody(loginSchema);
  let statusCode = 200;
  let bodyOut = null;
  let nextCalled = false;

  const badReq = { body: { email: '', password: '' } };
  const badRes = {
    status(code) { statusCode = code; return this; },
    json(payload) { bodyOut = payload; return this; },
  };
  mw(badReq, badRes, () => { nextCalled = true; });
  assert.equal(nextCalled, false);
  assert.equal(statusCode, 400);
  assert.equal(bodyOut.success, false);

  const okReq = { body: { email: '  student@hnu.edu.eg  ', password: 'secret' } };
  const okRes = { status() { return this; }, json() { return this; } };
  let okNext = false;
  mw(okReq, okRes, () => { okNext = true; });
  assert.equal(okNext, true);
  assert.equal(okReq.body.email, 'student@hnu.edu.eg');
});

test('cloudinary.assertStorageAvailable enforces external storage in production unless explicitly allowed', () => {
  const prevEnv = process.env.NODE_ENV;
  const prevName = process.env.CLOUDINARY_CLOUD_NAME;
  const prevFallback = process.env.ALLOW_DB_FILE_FALLBACK;

  try {
    delete process.env.CLOUDINARY_CLOUD_NAME;
    delete process.env.ALLOW_DB_FILE_FALLBACK;
    process.env.NODE_ENV = 'production';
    assert.throws(() => assertStorageAvailable(), /External file storage/);

    process.env.ALLOW_DB_FILE_FALLBACK = 'true';
    assert.equal(assertStorageAvailable(), true);
  } finally {
    process.env.NODE_ENV = prevEnv;
    if (prevName !== undefined) process.env.CLOUDINARY_CLOUD_NAME = prevName;
    if (prevFallback !== undefined) process.env.ALLOW_DB_FILE_FALLBACK = prevFallback;
    else delete process.env.ALLOW_DB_FILE_FALLBACK;
  }
});

test('tokenCookies signs short-lived access token with domain-separated refresh/OTP secrets', async () => {
  const prevSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'cookie-unit-secret';
  try {
    const user = { _id: 'u-99', role: 'student', tokenVersion: 3 };
    const access = signAccessToken(user);
    const decoded = jwt.verify(access, getAccessSecret());
    assert.equal(decoded.userId, 'u-99');
    assert.equal(decoded.tv, 3);
    assert.equal(decoded.type, 'access');

    let setCookieArgs = null;
    const mockRes = {
      cookie(name, val, opts) { setCookieArgs = { name, val, opts }; },
    };
    setRefreshCookie(mockRes, user);
    assert.equal(setCookieArgs.name, REFRESH_COOKIE_NAME);
    assert.equal(setCookieArgs.opts.httpOnly, true);
    assert.equal(setCookieArgs.opts.path, '/api/auth');

    assert.notEqual(getRefreshSecret(), getAccessSecret());
    assert.notEqual(getOtpVerifySecret(), getAccessSecret());
    assert.throws(() => jwt.verify(setCookieArgs.val, getAccessSecret()));

    const rtDecoded = jwt.verify(setCookieArgs.val, getRefreshSecret());
    assert.equal(rtDecoded.type, 'refresh');
    assert.equal(rtDecoded.tv, 3);
    assert.ok(rtDecoded.jti);
    assert.ok(rtDecoded.fid);

    // auth middleware must reject non-access tokens even if signed with access secret
    const forgedTypeTok = jwt.sign({ userId: 'u-99', type: 'refresh' }, getAccessSecret());
    let authStatus = 200;
    let nextCalled = false;
    await auth(
      { header: () => `Bearer ${forgedTypeTok}` },
      { status(c) { authStatus = c; return this; }, json() { return this; } },
      () => { nextCalled = true; }
    );
    assert.equal(authStatus, 401);
    assert.equal(nextCalled, false);
  } finally {
    if (prevSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevSecret;
  }
});

test('forgotPasswordSchema & resetPasswordSchema validate inputs and enforce minimum password length', () => {
  assert.equal(forgotPasswordSchema.safeParse({ email: 'student@hnu.edu.eg' }).success, true);
  assert.equal(forgotPasswordSchema.safeParse({ email: 'not-an-email' }).success, false);

  assert.equal(
    resetPasswordSchema.safeParse({ email: 'a@b.com', otp: '123456', newPassword: 'Password1!' }).success,
    true
  );
  assert.equal(
    resetPasswordSchema.safeParse({ email: 'a@b.com', otp: '123', newPassword: 'Password1!' }).success,
    false
  );
  assert.equal(
    resetPasswordSchema.safeParse({ email: 'a@b.com', otp: '123456', newPassword: 'short' }).success,
    false
  );
});

test('pino structured logger exports info/warn/error and runs silently during tests', () => {
  assert.equal(typeof logger.info, 'function');
  assert.equal(typeof logger.warn, 'function');
  assert.equal(typeof logger.error, 'function');
  assert.doesNotThrow(() => logger.info({ password: 'secret', otp: '123456' }, 'unit-test log'));
});
