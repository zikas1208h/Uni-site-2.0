const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const mongoose = require('mongoose');
const RefreshSession = require('../models/RefreshSession');

const REFRESH_COOKIE_NAME = 'hnu_rt';
const REFRESH_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const getAccessSecret = () => process.env.JWT_SECRET;

const getRefreshSecret = () =>
  process.env.JWT_REFRESH_SECRET ||
  crypto
    .createHmac('sha256', process.env.JWT_SECRET || 'hnu-dev-fallback')
    .update('hnu:refresh:v1')
    .digest('hex');

const getOtpVerifySecret = () =>
  process.env.JWT_OTP_SECRET ||
  crypto
    .createHmac('sha256', process.env.JWT_SECRET || 'hnu-dev-fallback')
    .update('hnu:otp-verify:v1')
    .digest('hex');

const signAccessToken = (user) => {
  return jwt.sign(
    {
      userId: user._id,
      role: user.role,
      tv: user.tokenVersion || 0,
      type: 'access',
    },
    getAccessSecret(),
    { expiresIn: process.env.ACCESS_TOKEN_EXPIRY || '15m' }
  );
};

const signRefreshToken = (user, { jti, familyId } = {}) => {
  return jwt.sign(
    {
      userId: user._id,
      tv: user.tokenVersion || 0,
      type: 'refresh',
      jti: jti || crypto.randomUUID(),
      fid: familyId || crypto.randomUUID(),
    },
    getRefreshSecret(),
    { expiresIn: process.env.REFRESH_TOKEN_EXPIRY || '7d' }
  );
};

const getRefreshCookieOptions = () => {
  const isProd = process.env.NODE_ENV === 'production';
  return {
    httpOnly: true,
    secure: isProd,
    sameSite: process.env.COOKIE_SAMESITE || (isProd ? 'none' : 'lax'),
    path: '/api/auth',
    maxAge: REFRESH_TTL_MS,
  };
};

const setRefreshCookie = (res, user, tokenMeta = {}) => {
  const rt = signRefreshToken(user, tokenMeta);
  res.cookie(REFRESH_COOKIE_NAME, rt, getRefreshCookieOptions());
  return rt;
};

const createAndSetRefreshCookie = async (res, user, { familyId, req } = {}) => {
  const jti = crypto.randomUUID();
  const fid = familyId || crypto.randomUUID();
  const rt = setRefreshCookie(res, user, { jti, familyId: fid });
  if (mongoose.connection.readyState === 1 && user?._id) {
    try {
      await RefreshSession.create({
        jti,
        familyId: fid,
        userId: user._id,
        expiresAt: new Date(Date.now() + REFRESH_TTL_MS),
        ip: String(req?.ip || '').slice(0, 64),
        userAgent: String(req?.get?.('user-agent') || '').slice(0, 200),
      });
    } catch {
      // Never block login/refresh if session persistence encounters a transient error
    }
  }
  return { token: rt, jti, familyId: fid };
};

const revokeRefreshTokenByJwt = async (rt) => {
  if (!rt || mongoose.connection.readyState !== 1) return;
  try {
    const decoded = jwt.verify(rt, getRefreshSecret());
    if (decoded?.jti) {
      await RefreshSession.updateOne(
        { jti: decoded.jti, revokedAt: null },
        { $set: { revokedAt: new Date() } }
      );
    }
  } catch {
    // Expired or invalid refresh token still gets cookie cleared
  }
};

const clearRefreshCookie = (res) => {
  const opts = getRefreshCookieOptions();
  delete opts.maxAge;
  res.clearCookie(REFRESH_COOKIE_NAME, opts);
};

module.exports = {
  REFRESH_COOKIE_NAME,
  getAccessSecret,
  getRefreshSecret,
  getOtpVerifySecret,
  signAccessToken,
  signRefreshToken,
  setRefreshCookie,
  createAndSetRefreshCookie,
  revokeRefreshTokenByJwt,
  clearRefreshCookie,
};
