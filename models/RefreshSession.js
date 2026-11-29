const mongoose = require('mongoose');

const refreshSessionSchema = new mongoose.Schema({
  jti: { type: String, required: true, unique: true },
  familyId: { type: String, required: true, index: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  revokedAt: { type: Date, default: null },
  expiresAt: { type: Date, required: true },
  ip: { type: String, default: '' },
  userAgent: { type: String, default: '' },
}, { timestamps: true });

refreshSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
refreshSessionSchema.index({ userId: 1, revokedAt: 1 });

module.exports = mongoose.model('RefreshSession', refreshSessionSchema);
