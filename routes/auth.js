const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const mongoose = require('mongoose');
const User = require('../models/User');
const AuditLog = require('../models/AuditLog');
const RefreshSession = require('../models/RefreshSession');
const sc = require('../utils/serverCache');
const { auth, requireSuperAdmin, invalidateUserAuthCache } = require('../middleware/auth');
const { validateBody } = require('../middleware/validate');
const { loginSchema, registerSchema, createStaffSchema, forgotPasswordSchema, resetPasswordSchema } = require('../validation/schemas');
const { sendError } = require('../utils/errorResponse');
const { logAudit } = require('../utils/auditLogger');
const {
  REFRESH_COOKIE_NAME,
  getRefreshSecret,
  getOtpVerifySecret,
  signAccessToken,
  createAndSetRefreshCookie,
  revokeRefreshTokenByJwt,
  clearRefreshCookie,
} = require('../utils/tokenCookies');

// Mailer is lazy-loaded only in send-otp — never on login path
const getMailer = () => require('../utils/mailer');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ── Helper: compute effective assignedCourses for a staff member ─────────────
const computeEffectiveCourses = (staffMember) => {
  if (staffMember.role === 'assistant') {
    const courseMap = new Map();
    (staffMember.linkedDoctors || []).forEach(doc => {
      (doc.assignedCourses || []).forEach(c => courseMap.set(c._id.toString(), c));
    });
    (staffMember.extraCourses || []).forEach(c => courseMap.set(c._id.toString(), c));
    staffMember.assignedCourses = Array.from(courseMap.values());
  }
  return staffMember;
};

// ── Register (students self-register) ───────────────────────────────────────
router.post('/register', validateBody(registerSchema), async (req, res) => {
  try {
    if (process.env.ALLOW_PUBLIC_REGISTRATION === 'false') {
      return res.status(403).json({ message: 'Public registration is disabled. Contact administration.' });
    }

    const { studentId, email, password, firstName, lastName, major, year } = req.body;

    if (!studentId || typeof studentId !== 'string' || !studentId.trim()) {
      return res.status(400).json({ message: 'Student ID is required' });
    }
    if (!email || typeof email !== 'string' || !EMAIL_RE.test(email.trim())) {
      return res.status(400).json({ message: 'A valid email address is required' });
    }
    if (typeof password !== 'string' || password.length < 8) {
      return res.status(400).json({ message: 'Password must be at least 8 characters' });
    }
    if (!firstName || typeof firstName !== 'string' || !firstName.trim() ||
        !lastName  || typeof lastName  !== 'string' || !lastName.trim()) {
      return res.status(400).json({ message: 'First name and last name are required' });
    }
    if (!major || typeof major !== 'string' || !major.trim()) {
      return res.status(400).json({ message: 'Major is required' });
    }
    const yearNum = Number(year);
    if (!Number.isInteger(yearNum) || yearNum < 1 || yearNum > 4) {
      return res.status(400).json({ message: 'Year must be between 1 and 4' });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const cleanStudentId = studentId.trim();

    const existingUser = await User.findOne({
      $or: [{ email: normalizedEmail }, { studentId: cleanStudentId }],
    });
    if (existingUser) return res.status(400).json({ message: 'User already exists' });

    const hashedPassword = await bcrypt.hash(password, 10);
    const user = new User({
      studentId: cleanStudentId,
      email: normalizedEmail,
      password: hashedPassword,
      firstName: firstName.trim(),
      lastName: lastName.trim(),
      major: major.trim(),
      year: yearNum,
      role: 'student',
    });
    await user.save();
    sc.del('stats:');
    sc.del('dashboard:');

    res.status(201).json({ message: 'User registered successfully' });
  } catch (error) {
    return sendError(res, 500, 'Error registering user', error);
  }
});

// ── Login ────────────────────────────────────────────────────────────────────
router.post('/login', validateBody(loginSchema), async (req, res) => {
  try {
    const { email, password } = req.body;
    if (typeof email !== 'string' || !email.trim() || typeof password !== 'string' || !password) {
      return res.status(400).json({ message: 'Email and password are required' });
    }

    const trimmedEmail = email.trim();
    const emailCandidates = Array.from(new Set([trimmedEmail.toLowerCase(), trimmedEmail]));

    // Single lean query for student login; only staff require a second populated query
    const userDoc = await User.findOne({ email: { $in: emailCandidates } }).lean();
    if (!userDoc) return res.status(401).json({ message: 'Invalid credentials' });

    const isValidPassword = await bcrypt.compare(password, userDoc.password);
    if (!isValidPassword) return res.status(401).json({ message: 'Invalid credentials' });

    const isStaff = ['admin', 'superadmin', 'doctor', 'assistant'].includes(userDoc.role);

    let user;
    if (isStaff) {
      user = await User.findById(userDoc._id)
        .select('-password')
        .populate('assignedCourses', 'courseCode courseName _id status credits year semester')
        .populate('extraCourses',    'courseCode courseName _id status credits year semester')
        .populate({
          path: 'linkedDoctors',
          select: 'firstName lastName _id assignedCourses',
          populate: { path: 'assignedCourses', select: '_id courseCode courseName status credits year semester' },
        })
        .lean();
    } else {
      const { password: _removed, ...studentWithoutPassword } = userDoc;
      user = studentWithoutPassword;
    }

    const token = signAccessToken(user);
    await createAndSetRefreshCookie(res, user, { req });

    let effectiveCourses = user.assignedCourses || [];
    if (user.role === 'assistant') {
      const courseMap = new Map();
      (user.linkedDoctors || []).forEach(doc => {
        (doc.assignedCourses || []).forEach(c => courseMap.set(c._id.toString(), c));
      });
      (user.extraCourses || []).forEach(c => courseMap.set(c._id.toString(), c));
      effectiveCourses = Array.from(courseMap.values());
    }

    res.json({
      token,
      user: {
        id: user._id,
        studentId: user.studentId,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        major: user.major,
        year: user.year,
        role: user.role,
        assignedCourses: effectiveCourses,
        permissions: user.permissions || {},
        profilePicture: user.profilePicture || null,
        mustChangeCredentials: user.mustChangeCredentials || false,
      },
    });
  } catch (error) {
    return sendError(res, 500, 'Error logging in', error);
  }
});

// ── Refresh access token using HttpOnly refresh cookie ───────────────────────
router.post('/refresh', async (req, res) => {
  try {
    const rt = req.cookies?.[REFRESH_COOKIE_NAME];
    if (!rt) return res.status(401).json({ message: 'No refresh token' });

    let decoded;
    try {
      decoded = jwt.verify(rt, getRefreshSecret());
    } catch {
      clearRefreshCookie(res);
      return res.status(401).json({ message: 'Invalid or expired refresh token' });
    }
    if (decoded.type !== 'refresh' || !decoded.userId) {
      clearRefreshCookie(res);
      return res.status(401).json({ message: 'Invalid refresh token' });
    }

    const baseUser = await User.findById(decoded.userId).select('-password').lean();
    if (!baseUser || (baseUser.tokenVersion || 0) !== (decoded.tv || 0)) {
      clearRefreshCookie(res);
      return res.status(401).json({ message: 'Session revoked. Please log in again.' });
    }

    let nextFamilyId = decoded.fid || null;
    if (decoded.jti && mongoose.connection.readyState === 1) {
      const session = await RefreshSession.findOne({ jti: decoded.jti });
      if (!session || session.revokedAt) {
        const fidToRevoke = session?.familyId || decoded.fid;
        if (fidToRevoke) {
          await RefreshSession.updateMany(
            { familyId: fidToRevoke, revokedAt: null },
            { $set: { revokedAt: new Date() } }
          );
        }
        clearRefreshCookie(res);
        return res.status(401).json({ message: 'Session revoked. Please log in again.' });
      }
      nextFamilyId = session.familyId;
      session.revokedAt = new Date();
      await session.save();
    }

    let user = baseUser;
    const isStaff = ['admin', 'superadmin', 'doctor', 'assistant'].includes(baseUser.role);
    if (isStaff) {
      user = await User.findById(baseUser._id)
        .select('-password')
        .populate('assignedCourses', 'courseCode courseName _id status credits year semester')
        .populate('extraCourses',    'courseCode courseName _id status credits year semester')
        .populate({
          path: 'linkedDoctors',
          select: 'firstName lastName _id assignedCourses',
          populate: { path: 'assignedCourses', select: '_id courseCode courseName status credits year semester' },
        })
        .lean();
      computeEffectiveCourses(user);
    }

    const token = signAccessToken(user);
    await createAndSetRefreshCookie(res, user, { familyId: nextFamilyId, req });

    res.json({
      token,
      user: {
        id: user._id,
        _id: user._id,
        studentId: user.studentId,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        major: user.major,
        year: user.year,
        role: user.role,
        assignedCourses: user.assignedCourses || [],
        permissions: user.permissions || {},
        profilePicture: user.profilePicture || null,
        mustChangeCredentials: user.mustChangeCredentials || false,
      },
    });
  } catch (error) {
    return sendError(res, 500, 'Error refreshing token', error);
  }
});

// ── Logout (revokes server refresh session & clears HttpOnly cookie) ─────────
router.post('/logout', async (req, res) => {
  const rt = req.cookies?.[REFRESH_COOKIE_NAME];
  await revokeRefreshTokenByJwt(rt);
  clearRefreshCookie(res);
  res.json({ success: true });
});

// ── Get audit logs (superadmin only, paginated) ──────────────────────────────
router.get('/audit-logs', auth, requireSuperAdmin, async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));
    const query = {};
    if (req.query.action) query.action = String(req.query.action).trim();
    const [items, total] = await Promise.all([
      AuditLog.find(query).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      AuditLog.countDocuments(query),
    ]);
    res.json({ items, total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) });
  } catch (error) {
    return sendError(res, 500, 'Error fetching audit logs', error);
  }
});

// ── Get current user ─────────────────────────────────────────────────────────
router.get('/me', auth, async (req, res) => {
  try {
    if (!req.user) return res.status(401).json({ message: 'User not found' });
    res.json(req.user);
  } catch (error) {
    return sendError(res, 500, 'Error getting user', error);
  }
});

// ── Get all staff (superadmin only) ──────────────────────────────────────────
router.get('/staff', auth, requireSuperAdmin, async (req, res) => {
  try {
    const staffList = await User.find({ role: { $in: ['admin', 'superadmin', 'doctor', 'assistant'] } })
      .select('-password')
      .populate('assignedCourses', 'courseCode courseName _id status credits year semester')
      .populate('extraCourses',    'courseCode courseName _id status credits year semester')
      .populate({
        path: 'linkedDoctors',
        select: 'firstName lastName _id assignedCourses',
        populate: { path: 'assignedCourses', select: '_id courseCode courseName status credits year semester' },
      })
      .sort({ role: 1, lastName: 1 });

    const result = staffList.map(s => {
      const obj = s.toObject();
      computeEffectiveCourses(obj);
      return obj;
    });
    res.json({ success: true, data: result });
  } catch (error) {
    return sendError(res, 500, 'Error fetching staff', error);
  }
});

// ── Create staff account (superadmin only) ───────────────────────────────────
router.post('/staff', auth, requireSuperAdmin, validateBody(createStaffSchema), async (req, res) => {
  try {
    const { studentId, email, password, firstName, lastName, major, year, role, assignedCourses, linkedDoctors, extraCourses, permissions } = req.body;

    const STAFF_ROLES = ['doctor', 'assistant', 'superadmin'];
    if (!STAFF_ROLES.includes(role)) {
      return res.status(400).json({ success: false, message: 'Invalid staff role. Use doctor, assistant, or superadmin.' });
    }
    if (!email || typeof email !== 'string' || !EMAIL_RE.test(email.trim())) {
      return res.status(400).json({ success: false, message: 'Valid email is required' });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const existing = await User.findOne({ $or: [{ email: normalizedEmail }, { studentId }] });
    if (existing) return res.status(400).json({ success: false, message: 'User already exists with that email or ID' });

    let generatedTempPassword = null;
    let rawPassword = password;
    if (rawPassword !== undefined && rawPassword !== '') {
      if (typeof rawPassword !== 'string' || rawPassword.length < 8) {
        return res.status(400).json({ success: false, message: 'Password must be at least 8 characters' });
      }
    } else {
      generatedTempPassword = `${crypto.randomBytes(9).toString('base64url')}A1!`;
      rawPassword = generatedTempPassword;
    }

    const hashedPassword = await bcrypt.hash(rawPassword, 10);
    const staff = new User({
      studentId,
      email: normalizedEmail,
      password: hashedPassword,
      firstName,
      lastName,
      major: major || 'Staff',
      year: year || 1,
      role,
      assignedCourses: role === 'assistant' ? [] : (assignedCourses || []),
      linkedDoctors:   role === 'assistant' ? (linkedDoctors || []) : [],
      extraCourses:    role === 'assistant' ? (extraCourses || []) : [],
      permissions:     role === 'superadmin' ? {} : (permissions || {}),
      mustChangeCredentials: true,
    });
    await staff.save();

    const populated = await User.findById(staff._id).select('-password')
      .populate('assignedCourses', 'courseCode courseName _id status credits year semester')
      .populate('extraCourses',    'courseCode courseName _id status credits year semester')
      .populate({
        path: 'linkedDoctors',
        select: 'firstName lastName _id assignedCourses',
        populate: { path: 'assignedCourses', select: '_id courseCode courseName status credits year semester' },
      });

    const obj = populated.toObject();
    computeEffectiveCourses(obj);
    logAudit(req, { action: 'staff.create', targetType: 'User', targetId: staff._id, details: { role, email: normalizedEmail } });
    res.status(201).json({
      success: true,
      data: obj,
      ...(generatedTempPassword ? { temporaryPassword: generatedTempPassword } : {}),
    });
  } catch (error) {
    return sendError(res, 500, 'Error creating staff', error);
  }
});

// ── Semester reset: unlink all assistants from doctors (superadmin only) ─────
// MUST be before /:id routes so Express doesn't treat 'semester-reset' as an ID
router.post('/staff/semester-reset', auth, requireSuperAdmin, async (req, res) => {
  try {
    const result = await User.updateMany(
      { role: 'assistant' },
      { $set: { linkedDoctors: [], extraCourses: [], assignedCourses: [] } }
    );
    invalidateUserAuthCache();
    logAudit(req, { action: 'staff.semester_reset', targetType: 'User', details: { modifiedCount: result.modifiedCount } });
    res.json({ success: true, message: `Reset ${result.modifiedCount} assistant(s) — all doctor links cleared for new semester.` });
  } catch (error) {
    return sendError(res, 500, 'Error resetting semester', error);
  }
});

// ── Update staff account (superadmin only) ───────────────────────────────────
router.put('/staff/:id', auth, requireSuperAdmin, async (req, res) => {
  try {
    const { firstName, lastName, email, role, assignedCourses, linkedDoctors, extraCourses, password, permissions } = req.body;

    const STAFF_ROLES = ['doctor', 'assistant', 'superadmin'];
    const update = {};
    if (firstName)  update.firstName = String(firstName).trim();
    if (lastName)   update.lastName  = String(lastName).trim();
    if (email !== undefined) {
      if (typeof email !== 'string' || !EMAIL_RE.test(email.trim())) {
        return res.status(400).json({ success: false, message: 'Valid email is required' });
      }
      update.email = email.trim().toLowerCase();
    }
    if (role !== undefined) {
      if (!STAFF_ROLES.includes(role)) {
        return res.status(400).json({ success: false, message: 'Invalid staff role. Use doctor, assistant, or superadmin.' });
      }
      if (req.params.id === req.userId.toString() && role !== 'superadmin') {
        return res.status(400).json({ success: false, message: 'Cannot demote your own superadmin account' });
      }
      update.role = role;
    }
    let passwordUpdated = false;
    if (password !== undefined && password !== '') {
      if (typeof password !== 'string' || password.length < 8) {
        return res.status(400).json({ success: false, message: 'Password must be at least 8 characters' });
      }
      update.password = await bcrypt.hash(password, 10);
      update.passwordChangedAt = new Date();
      passwordUpdated = true;
    }
    if (permissions !== undefined && role !== 'superadmin') update.permissions = permissions;

    const targetRole = role || (await User.findById(req.params.id).select('role'))?.role;
    if (targetRole === 'assistant') {
      if (linkedDoctors !== undefined) update.linkedDoctors = linkedDoctors;
      if (extraCourses !== undefined) {
        update.extraCourses = extraCourses.filter(id => mongoose.Types.ObjectId.isValid(id));
      }
      update.assignedCourses = [];
    } else {
      if (assignedCourses !== undefined) update.assignedCourses = assignedCourses;
      update.linkedDoctors = [];
      update.extraCourses  = [];
    }

    const updateOps = passwordUpdated
      ? { $set: update, $inc: { tokenVersion: 1 } }
      : { $set: update };

    const staff = await User.findByIdAndUpdate(req.params.id, updateOps, { new: true })
      .select('-password')
      .populate('assignedCourses', 'courseCode courseName _id status credits year semester')
      .populate('extraCourses',    'courseCode courseName _id status credits year semester')
      .populate({
        path: 'linkedDoctors',
        select: 'firstName lastName _id assignedCourses',
        populate: { path: 'assignedCourses', select: '_id courseCode courseName status credits year semester' },
      });

    if (!staff) return res.status(404).json({ success: false, message: 'Staff member not found' });
    if (passwordUpdated) {
      await RefreshSession.updateMany({ userId: req.params.id, revokedAt: null }, { $set: { revokedAt: new Date() } });
    }
    invalidateUserAuthCache();
    logAudit(req, { action: 'staff.update', targetType: 'User', targetId: req.params.id, details: { role: update.role, passwordUpdated } });
    const obj = staff.toObject();
    computeEffectiveCourses(obj);
    res.json({ success: true, data: obj });
  } catch (error) {
    return sendError(res, 500, 'Error updating staff', error);
  }
});

// ── Delete staff account (superadmin only) ───────────────────────────────────
router.delete('/staff/:id', auth, requireSuperAdmin, async (req, res) => {
  try {
    if (req.params.id === req.userId.toString()) {
      return res.status(400).json({ success: false, message: 'Cannot delete your own account' });
    }
    const staff = await User.findByIdAndDelete(req.params.id);
    if (!staff) return res.status(404).json({ success: false, message: 'Staff member not found' });
    invalidateUserAuthCache(req.params.id);
    logAudit(req, { action: 'staff.delete', targetType: 'User', targetId: req.params.id, details: { email: staff.email, role: staff.role } });
    res.json({ success: true, message: 'Staff member deleted' });
  } catch (error) {
    return sendError(res, 500, 'Error deleting staff', error);
  }
});

// ── POST /auth/send-otp ──────────────────────────────────────────────────────
// Staff: during first-login flow, send a 6-digit OTP to the NEW email they typed
router.post('/send-otp', auth, async (req, res) => {
  try {
    const rawEmail = req.body.newEmail;
    if (typeof rawEmail !== 'string' || !EMAIL_RE.test(rawEmail.trim())) {
      return res.status(400).json({ message: 'A valid email address is required.' });
    }
    const newEmail = rawEmail.trim().toLowerCase();

    const user = await User.findById(req.userId);
    if (!user) return res.status(404).json({ message: 'User not found.' });

    const conflict = await User.findOne({ email: newEmail, _id: { $ne: req.userId } });
    if (conflict) return res.status(409).json({ message: 'That email is already registered to another account.' });

    const otp = crypto.randomInt(100000, 999999).toString();
    const otpExpiry = new Date(Date.now() + 10 * 60 * 1000); // 10 min

    user.otp          = await bcrypt.hash(otp, 8);
    user.otpExpiry    = otpExpiry;
    user.pendingEmail = newEmail;
    user.otpAttempts  = 0;
    await user.save();

    await getMailer().sendOtpEmail(newEmail, user.firstName, otp);

    res.json({ message: `Verification code sent to ${newEmail}. Check your inbox.` });
  } catch (e) {
    console.error('send-otp error:', e.message, e.code, e.responseCode);
    return res.status(500).json({ message: 'Failed to send verification email. Please try again.' });
  }
});

// ── POST /auth/verify-otp ────────────────────────────────────────────────────
// Staff: verify the OTP code and bind pendingEmail into the short-lived verifyToken
router.post('/verify-otp', auth, async (req, res) => {
  try {
    const { otp } = req.body;
    if (typeof otp !== 'string' || !otp.trim()) {
      return res.status(400).json({ message: 'OTP code is required.' });
    }

    const user = await User.findById(req.userId);
    if (!user || !user.otp || !user.otpExpiry || !user.pendingEmail) {
      return res.status(400).json({ message: 'No pending OTP. Please request a new code.' });
    }
    if ((user.otpAttempts || 0) >= 5) {
      user.otp = null;
      user.otpExpiry = null;
      user.pendingEmail = null;
      user.otpAttempts = 0;
      await user.save();
      return res.status(429).json({ message: 'Too many incorrect attempts. Please request a new verification code.' });
    }
    if (new Date() > user.otpExpiry) {
      return res.status(400).json({ message: 'This code has expired. Please request a new one.' });
    }

    const match = await bcrypt.compare(otp.trim(), user.otp);
    if (!match) {
      user.otpAttempts = (user.otpAttempts || 0) + 1;
      await user.save();
      return res.status(400).json({ message: 'Incorrect code. Please try again.' });
    }

    const verifyToken = jwt.sign(
      { userId: user._id, otpVerified: true, verifiedEmail: user.pendingEmail, type: 'otp_verify' },
      getOtpVerifySecret(),
      { expiresIn: '15m' }
    );

    user.otp = null;
    user.otpExpiry = null;
    user.otpAttempts = 0;
    await user.save();

    res.json({ message: 'Email verified!', verifyToken });
  } catch (e) {
    return sendError(res, 500, 'Error verifying OTP', e);
  }
});

// ── POST /auth/setup-credentials ─────────────────────────────────────────────
// Staff: final step — sets the verified email + new password, clears mustChangeCredentials
router.post('/setup-credentials', auth, async (req, res) => {
  try {
    const { newEmail, newPassword, verifyToken } = req.body;

    if (typeof newEmail !== 'string' || !EMAIL_RE.test(newEmail.trim()) ||
        typeof newPassword !== 'string' || !verifyToken) {
      return res.status(400).json({ message: 'Valid newEmail, newPassword, and verifyToken are required.' });
    }
    if (newPassword.length < 8) {
      return res.status(400).json({ message: 'Password must be at least 8 characters.' });
    }

    const normalizedEmail = newEmail.trim().toLowerCase();

    let decoded;
    try {
      decoded = jwt.verify(verifyToken, getOtpVerifySecret());
    } catch {
      return res.status(401).json({ message: 'Verification token is invalid or expired. Please restart.' });
    }
    if (
      decoded.type !== 'otp_verify' ||
      !decoded.otpVerified ||
      decoded.userId?.toString() !== req.userId.toString() ||
      decoded.verifiedEmail !== normalizedEmail
    ) {
      return res.status(403).json({ message: 'Token or email mismatch. Please restart the setup process.' });
    }

    const conflict = await User.findOne({ email: normalizedEmail, _id: { $ne: req.userId } });
    if (conflict) return res.status(409).json({ message: 'That email is already in use.' });

    const hashed = await bcrypt.hash(newPassword, 10);
    const user = await User.findByIdAndUpdate(
      req.userId,
      {
        $set: {
          email: normalizedEmail,
          password: hashed,
          passwordChangedAt: new Date(),
          mustChangeCredentials: false,
          otp: null,
          otpExpiry: null,
          pendingEmail: null,
          otpAttempts: 0,
        },
        $inc: { tokenVersion: 1 },
      },
      { new: true }
    )
      .select('-password')
      .populate('assignedCourses', 'courseCode courseName _id status credits year semester')
      .populate('extraCourses',    'courseCode courseName _id status credits year semester')
      .populate({
        path: 'linkedDoctors',
        select: 'firstName lastName _id assignedCourses',
        populate: { path: 'assignedCourses', select: '_id courseCode courseName status credits year semester' },
      });

    if (!user) return res.status(404).json({ message: 'User not found.' });

    invalidateUserAuthCache(req.userId);
    const obj = user.toObject();
    computeEffectiveCourses(obj);

    const token = signAccessToken(obj);
    await createAndSetRefreshCookie(res, obj, { req });

    res.json({
      message: 'Credentials updated successfully!',
      token,
      user: {
        id: obj._id,
        studentId: obj.studentId,
        email: obj.email,
        firstName: obj.firstName,
        lastName: obj.lastName,
        major: obj.major,
        year: obj.year,
        role: obj.role,
        assignedCourses: obj.assignedCourses || [],
        permissions: obj.permissions || {},
        profilePicture: obj.profilePicture || null,
        mustChangeCredentials: false,
      },
    });
  } catch (e) {
    return sendError(res, 500, 'Error setting up credentials', e);
  }
});

// ── POST /auth/forgot-password — send 6-digit reset OTP (enumeration-safe) ───
router.post('/forgot-password', validateBody(forgotPasswordSchema), async (req, res) => {
  const genericMsg = 'If an account matches that email, a 6-digit verification code has been sent.';
  try {
    const normalizedEmail = req.body.email.trim().toLowerCase();
    const user = await User.findOne({ email: normalizedEmail });
    if (!user) {
      return res.json({ message: genericMsg });
    }

    const otp = crypto.randomInt(100000, 999999).toString();
    user.otp = await bcrypt.hash(otp, 8);
    user.otpExpiry = new Date(Date.now() + 10 * 60 * 1000);
    user.otpAttempts = 0;
    await user.save();

    await getMailer().sendPasswordResetOtpEmail(normalizedEmail, user.firstName, otp);
    return res.json({ message: genericMsg });
  } catch (e) {
    return sendError(res, 500, 'Failed to process password reset request', e);
  }
});

// ── POST /auth/reset-password — verify OTP & set new password + revoke JWTs ──
router.post('/reset-password', validateBody(resetPasswordSchema), async (req, res) => {
  try {
    const normalizedEmail = req.body.email.trim().toLowerCase();
    const { otp, newPassword } = req.body;

    const user = await User.findOne({ email: normalizedEmail });
    if (!user || !user.otp || !user.otpExpiry) {
      return res.status(400).json({ message: 'Invalid or expired verification code. Please request a new one.' });
    }
    if ((user.otpAttempts || 0) >= 5) {
      user.otp = null;
      user.otpExpiry = null;
      user.otpAttempts = 0;
      await user.save();
      return res.status(429).json({ message: 'Too many incorrect attempts. Please request a new code.' });
    }
    if (new Date() > user.otpExpiry) {
      user.otp = null;
      user.otpExpiry = null;
      user.otpAttempts = 0;
      await user.save();
      return res.status(400).json({ message: 'Verification code has expired. Please request a new one.' });
    }

    const match = await bcrypt.compare(otp.trim(), user.otp);
    if (!match) {
      user.otpAttempts = (user.otpAttempts || 0) + 1;
      await user.save();
      return res.status(400).json({ message: 'Incorrect verification code. Please try again.' });
    }

    user.password = await bcrypt.hash(newPassword, 10);
    user.passwordChangedAt = new Date();
    user.tokenVersion = (user.tokenVersion || 0) + 1;
    user.otp = null;
    user.otpExpiry = null;
    user.otpAttempts = 0;
    await user.save();

    await RefreshSession.updateMany({ userId: user._id, revokedAt: null }, { $set: { revokedAt: new Date() } });
    invalidateUserAuthCache(user._id);
    clearRefreshCookie(res);
    logAudit(req, {
      action: 'auth.password_reset_self',
      targetType: 'User',
      targetId: user._id,
      details: { email: normalizedEmail },
    });

    res.json({ message: 'Password reset successfully. You can now sign in.' });
  } catch (e) {
    return sendError(res, 500, 'Error resetting password', e);
  }
});

// ── One-Time Clean SuperAdmin Bootstrap (HMAC-guarded, permanent lock) ──────
router.post('/bootstrap-superadmin', async (req, res) => {
  try {
    const secret = process.env.JWT_SECRET;
    if (!secret) {
      return res.status(503).json({ success: false, message: 'Server secret not configured' });
    }

    const provided = String(req.headers['x-bootstrap-token'] || '');
    const expected = crypto
      .createHmac('sha256', secret)
      .update('hnu:bootstrap-superadmin:v1')
      .digest('hex');

    const providedBuf = Buffer.from(provided, 'utf8');
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
      return res.status(403).json({ success: false, message: 'Invalid bootstrap token' });
    }

    const existingCount = await User.countDocuments({ role: 'superadmin' });
    const forceReset = req.body?.forceReset === true;
    if (existingCount > 0 && !forceReset) {
      return res.status(403).json({ success: false, message: 'SuperAdmin already initialized' });
    }

    const { email, password, firstName, lastName } = req.body || {};
    const normalizedEmail = String(email || '').trim().toLowerCase();
    if (!EMAIL_RE.test(normalizedEmail)) {
      return res.status(400).json({ success: false, message: 'Valid email is required' });
    }
    if (typeof password !== 'string' || password.length < 8) {
      return res.status(400).json({ success: false, message: 'Password must be at least 8 characters' });
    }

    const fullPermissions = {
      canManageGrades: true,
      canUploadMaterials: true,
      canViewStudents: true,
      canViewAllStudents: true,
      canEditCourse: true,
      canMarkCourseStatus: true,
      canResetPasswords: true,
      canManageStudentEnrollment: true,
    };

    const hashedPassword = await bcrypt.hash(password, 12);
    let userRecord = await User.findOne({ email: { $in: [normalizedEmail, String(email || '').trim()] } });
    let statusCode = 201;

    if (userRecord) {
      userRecord.email = normalizedEmail;
      userRecord.password = hashedPassword;
      userRecord.role = 'superadmin';
      userRecord.mustChangeCredentials = false;
      userRecord.tokenVersion = (userRecord.tokenVersion || 0) + 1;
      userRecord.permissions = fullPermissions;
      await userRecord.save();
      await RefreshSession.updateMany({ userId: userRecord._id, revokedAt: null }, { $set: { revokedAt: new Date() } });
      invalidateUserAuthCache(userRecord._id);
      statusCode = 200;
    } else {
      const idTaken = await User.exists({ studentId: 'SUPER001' });
      userRecord = await User.create({
        studentId: idTaken ? `SUPER${String(Date.now()).slice(-5)}` : 'SUPER001',
        email: normalizedEmail,
        password: hashedPassword,
        firstName: String(firstName || 'Mazen').trim(),
        lastName: String(lastName || 'Hossam').trim(),
        major: 'Administration',
        department: 'Computer Science',
        year: 1,
        role: 'superadmin',
        mustChangeCredentials: false,
        permissions: fullPermissions,
      });
    }

    await Promise.allSettled([
      User.createIndexes(),
      RefreshSession.createIndexes(),
      AuditLog.createIndexes(),
    ]);

    const db = mongoose.connection.db;
    const counts = {};
    for (const col of ['users', 'courses', 'grades', 'materials', 'assignments', 'quizzes']) {
      counts[col] = await db.collection(col).countDocuments();
    }
    const existingSuperAdmins = await User.find({ role: 'superadmin' }).select('email studentId -_id').lean();

    return res.status(statusCode).json({
      success: true,
      user: {
        email: userRecord.email,
        studentId: userRecord.studentId,
        role: userRecord.role,
      },
      counts,
      existingSuperAdmins,
    });
  } catch (e) {
    return sendError(res, 500, 'Error bootstrapping superadmin', e);
  }
});

module.exports = router;
