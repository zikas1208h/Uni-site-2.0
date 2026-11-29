const mongoose = require('mongoose');

const auditLogSchema = new mongoose.Schema({
  actor:      { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  actorRole:  { type: String, default: 'unknown' },
  actorEmail: { type: String, default: '' },
  action:     { type: String, required: true, index: true },
  targetType: { type: String, default: '' },
  targetId:   { type: String, default: '' },
  details:    { type: mongoose.Schema.Types.Mixed, default: {} },
  ip:         { type: String, default: '' },
  userAgent:  { type: String, default: '' },
}, { timestamps: true });

auditLogSchema.index({ createdAt: -1 });
auditLogSchema.index({ actor: 1, createdAt: -1 });
auditLogSchema.index({ action: 1, createdAt: -1 });

module.exports = mongoose.model('AuditLog', auditLogSchema);
