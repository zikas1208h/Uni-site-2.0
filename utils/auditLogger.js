const AuditLog = require('../models/AuditLog');

/**
 * Writes an immutable audit log entry asynchronously without blocking or throwing
 * into the primary HTTP response path.
 */
const logAudit = (req, { action, targetType = '', targetId = '', details = {} }) => {
  if (!action) return Promise.resolve(null);
  const rawIp = req?.ip || req?.socket?.remoteAddress || '';
  const ip = rawIp.startsWith('::ffff:') ? rawIp.slice(7) : rawIp;
  const userAgent = (req?.header?.('User-Agent') || req?.headers?.['user-agent'] || '').slice(0, 200);

  return AuditLog.create({
    actor: req?.userId || req?.user?._id || null,
    actorRole: req?.user?.role || 'system',
    actorEmail: req?.user?.email || '',
    action,
    targetType: String(targetType || ''),
    targetId: targetId ? String(targetId) : '',
    details: details && typeof details === 'object' ? details : {},
    ip,
    userAgent,
  }).catch((err) => {
    console.warn(`[auditLog] non-fatal write error for ${action}:`, err.message);
    return null;
  });
};

module.exports = { logAudit };
