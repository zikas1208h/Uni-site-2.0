const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const mongoose = require('mongoose');
const User = require('../models/User');
const RefreshSession = require('../models/RefreshSession');
const { auth, isAdmin, requireSuperAdmin, isSuperAdmin, getEffectiveCourseIds, invalidateUserAuthCache } = require('../middleware/auth');
const { validateBody } = require('../middleware/validate');
const { changePasswordSchema, updateStudentSchema } = require('../validation/schemas');
const multer = require('multer');
const { sendError } = require('../utils/errorResponse');
const { logAudit } = require('../utils/auditLogger');
const { signAccessToken, createAndSetRefreshCookie } = require('../utils/tokenCookies');
const { uploadToCloudinary, isCloudinaryConfigured, assertStorageAvailable } = require('../utils/cloudinary');
const { isValidRasterImage, ALLOWED_RASTER_MIMES } = require('../utils/fileValidation');

// ── Access scope: can this staff member act on this student? ──────────────────
// Superadmin and staff with canViewAllStudents → yes. Otherwise the student must
// share at least one of the staff's assigned courses (enrolled or graded).
// Returns true/false, or null when the student does not exist.
const staffCanAccessStudent = async (req, studentId) => {
  if (isSuperAdmin(req.user) || req.user.permissions?.canViewAllStudents === true) return true;
  const scopeIds = getEffectiveCourseIds(req.user);
  const scopeStrs = scopeIds.map(i => i.toString());
  if (!scopeStrs.length) return false;
  const student = await User.findById(studentId).select('enrolledCourses').lean();
  if (!student) return null;
  const enrolled = (student.enrolledCourses || []).map(c => c.toString());
  if (enrolled.some(c => scopeStrs.includes(c))) return true;
  const Grade = require('../models/Grade');
  return !!(await Grade.exists({ student: studentId, course: { $in: scopeIds } }));
};

// Does this staff member have access to a specific course? (for enroll/unenroll)
const staffCanAccessCourse = (req, courseId) => {
  if (isSuperAdmin(req.user)) return true;
  return getEffectiveCourseIds(req.user).map(i => i.toString()).includes(courseId?.toString());
};


// Use memory storage — Vercel has no writable filesystem
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 4 * 1024 * 1024 }, // 4MB max
  fileFilter: (req, file, cb) => {
    const mime = String(file.mimetype || '').toLowerCase();
    const okExt = /\.(jpe?g|png|webp|gif)$/i.test(file.originalname || '');
    if (ALLOWED_RASTER_MIMES.has(mime) && okExt) cb(null, true);
    else cb(new Error('Only JPG, PNG, WebP, or GIF images are allowed'));
  }
});

// Change own password (any authenticated user)
router.post('/profile/change-password', auth, validateBody(changePasswordSchema), async (req, res) => {
  try {
    const bcrypt = require('bcryptjs');
    const { currentPassword, newPassword } = req.body;

    const user = await User.findById(req.userId);
    if (!user) return res.status(404).json({ message: 'User not found' });
    const match = await bcrypt.compare(currentPassword, user.password);
    if (!match)
      return res.status(400).json({ message: 'Current password is incorrect' });

    user.password = await bcrypt.hash(newPassword, 10);
    user.passwordChangedAt = new Date();
    user.tokenVersion = (user.tokenVersion || 0) + 1;
    await user.save();
    await RefreshSession.updateMany({ userId: req.userId, revokedAt: null }, { $set: { revokedAt: new Date() } });
    invalidateUserAuthCache(req.userId);

    const token = process.env.JWT_SECRET ? signAccessToken(user) : undefined;
    if (process.env.JWT_SECRET) await createAndSetRefreshCookie(res, user, { req });

    res.json({ message: 'Password changed successfully', ...(token ? { token } : {}) });
  } catch (error) {
    return sendError(res, 500, 'Error changing password', error);
  }
});

// Get student profile
router.get('/profile', auth, async (req, res) => {
  try {
    const user = await User.findById(req.userId)
      .select('-password')
      .populate('enrolledCourses', '-enrolledStudents')
      .lean();
    res.json(user);
  } catch (error) {
    return sendError(res, 500, 'Error fetching profile', error);
  }
});

// Update student profile (only safe personal fields — never major or academic year)
router.put('/profile', auth, async (req, res) => {
  try {
    const { firstName, lastName } = req.body;
    const updates = {};
    if (typeof firstName === 'string' && firstName.trim()) updates.firstName = firstName.trim();
    if (typeof lastName  === 'string' && lastName.trim())  updates.lastName  = lastName.trim();
    const user = await User.findByIdAndUpdate(
      req.userId,
      updates,
      { new: true }
    ).select('-password');
    invalidateUserAuthCache(req.userId);
    res.json(user);
  } catch (error) {
    return sendError(res, 500, 'Error updating profile', error);
  }
});

// Upload profile picture — Cloudinary if configured, base64 fallback for dev
router.post('/profile/picture', auth, upload.single('profilePicture'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ message: 'No file uploaded' });
    if (!isValidRasterImage(req.file.buffer, req.file.mimetype, req.file.originalname)) {
      return res.status(400).json({ message: 'Invalid image file. Only genuine JPG, PNG, WebP, or GIF images are allowed.' });
    }

    let profilePicture;
    if (isCloudinaryConfigured()) {
      const result = await uploadToCloudinary(req.file.buffer, {
        folder: 'profile-pictures',
        filename: `${req.userId}_${Date.now()}.jpg`,
        mimetype: req.file.mimetype,
      });
      profilePicture = result.url; // Clean Cloudinary URL — NOT a 50KB base64 string
    } else {
      assertStorageAvailable();
      // Dev fallback
      profilePicture = `data:${req.file.mimetype};base64,${req.file.buffer.toString('base64')}`;
    }

    const user = await User.findByIdAndUpdate(
      req.userId,
      { profilePicture },
      { new: true }
    ).select('-password');
    invalidateUserAuthCache(req.userId);
    res.json({ message: 'Profile picture updated', profilePicture, user });
  } catch (error) {
    return sendError(res, 500, 'Error uploading picture', error);
  }
});

// Get all students (staff: superadmin sees all; doctor/assistant sees students in their courses)
// Supports backwards-compatible server-side pagination & search when ?page= or ?paginated=1 is passed.
router.get('/', auth, isAdmin, async (req, res) => {
  try {
    const SELECT   = '-password -profilePicture';
    const POPULATE = { path: 'enrolledCourses', select: 'courseCode courseName _id credits year semester' };
    const isPaginated = req.query.page !== undefined || req.query.paginated === '1';

    const canSeeAll = isSuperAdmin(req.user) || req.user.permissions?.canViewAllStudents === true;
    const baseQuery = { role: 'student' };

    if (!canSeeAll) {
      const assignedObjectIds = getEffectiveCourseIds(req.user);
      if (assignedObjectIds.length === 0) {
        return res.json(isPaginated ? { items: [], total: 0, page: 1, limit: 25, totalPages: 1 } : []);
      }
      const Grade = require('../models/Grade');
      const gradedStudentIds = await Grade.distinct('student', { course: { $in: assignedObjectIds } });
      baseQuery.$or = [
        { enrolledCourses: { $in: assignedObjectIds } },
        ...(gradedStudentIds.length > 0 ? [{ _id: { $in: gradedStudentIds } }] : []),
      ];
    }

    if (req.query.major && req.query.major !== 'all') {
      baseQuery.major = String(req.query.major).trim();
    }
    if (req.query.year && req.query.year !== 'all') {
      const yNum = parseInt(req.query.year, 10);
      if (!Number.isNaN(yNum)) baseQuery.year = yNum;
    }
    if (req.query.group && req.query.group !== 'all') {
      const [gRaw, sRaw] = String(req.query.group).split('-');
      const gNum = parseInt(gRaw, 10);
      const sNum = parseInt(sRaw, 10);
      if (!Number.isNaN(gNum)) baseQuery.lectureGroup = gNum;
      if (!Number.isNaN(sNum)) baseQuery.section = sNum;
    }
    if (req.query.courseId && req.query.courseId !== 'all' && mongoose.Types.ObjectId.isValid(req.query.courseId)) {
      baseQuery.enrolledCourses = req.query.courseId;
    }
    if (req.query.q && String(req.query.q).trim()) {
      const escaped = String(req.query.q).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const rx = new RegExp(escaped, 'i');
      const searchCond = [{ firstName: rx }, { lastName: rx }, { email: rx }, { studentId: rx }];
      if (baseQuery.$or) {
        baseQuery.$and = [{ $or: baseQuery.$or }, { $or: searchCond }];
        delete baseQuery.$or;
      } else {
        baseQuery.$or = searchCond;
      }
    }

    if (!isPaginated) {
      const students = await User.find(baseQuery).select(SELECT).populate(POPULATE).sort({ createdAt: -1 }).lean();
      return res.json(students);
    }

    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));
    const [items, total] = await Promise.all([
      User.find(baseQuery).select(SELECT).populate(POPULATE).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      User.countDocuments(baseQuery),
    ]);
    return res.json({
      items,
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  } catch (error) {
    return sendError(res, 500, 'Error fetching students', error);
  }
});

// Get student by ID (staff) — full data including profilePicture
router.get('/:id', auth, isAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid student ID' });
    }
    const access = await staffCanAccessStudent(req, req.params.id);
    if (access === null) return res.status(404).json({ message: 'Student not found' });
    if (!access) return res.status(403).json({ message: 'You do not have access to this student' });

    const student = await User.findById(req.params.id)
      .select('-password')
      .populate('enrolledCourses', 'courseCode courseName _id credits year semester prerequisites')
      .lean();
    if (!student) return res.status(404).json({ message: 'Student not found' });
    res.json(student);
  } catch (error) {
    return sendError(res, 500, 'Error fetching student', error);
  }
});

// Update student info: name, group, section (superadmin only)
router.put('/:id', auth, requireSuperAdmin, validateBody(updateStudentSchema), async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid student ID' });
    }

    const { firstName, lastName, lectureGroup, section } = req.body;
    const updates = {};
    if (typeof firstName === 'string' && firstName.trim()) updates.firstName = firstName.trim();
    if (typeof lastName  === 'string' && lastName.trim())  updates.lastName  = lastName.trim();
    if (lectureGroup !== undefined) {
      if (lectureGroup === null || lectureGroup === '') {
        updates.lectureGroup = null;
      } else {
        const lg = Number(lectureGroup);
        if (!Number.isInteger(lg) || lg < 1 || lg > 6) {
          return res.status(400).json({ message: 'lectureGroup must be an integer between 1 and 6' });
        }
        updates.lectureGroup = lg;
      }
    }
    if (section !== undefined) {
      if (section === null || section === '') {
        updates.section = null;
      } else {
        const sec = Number(section);
        if (!Number.isInteger(sec) || sec < 1 || sec > 2) {
          return res.status(400).json({ message: 'section must be 1 or 2' });
        }
        updates.section = sec;
      }
    }

    const student = await User.findOneAndUpdate({ _id: req.params.id, role: 'student' }, updates, { new: true })
      .select('-password')
      .populate('enrolledCourses', 'courseCode courseName _id credits year semester prerequisites')
      .lean();
    if (!student) return res.status(404).json({ message: 'Student not found' });
    invalidateUserAuthCache(req.params.id);
    logAudit(req, { action: 'student.update', targetType: 'User', targetId: req.params.id, details: updates });
    res.json(student);
  } catch (error) {
    return sendError(res, 500, 'Error updating student', error);
  }
});

// Add course to student (superadmin or staff with canManageStudentEnrollment permission)
router.post('/:id/courses/:courseId', auth, isAdmin, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user) && req.user.permissions?.canManageStudentEnrollment !== true) {
      return res.status(403).json({ message: 'You do not have permission to manage student enrollment' });
    }
    if (!mongoose.Types.ObjectId.isValid(req.params.id) || !mongoose.Types.ObjectId.isValid(req.params.courseId)) {
      return res.status(400).json({ message: 'Invalid student or course ID' });
    }
    if (!staffCanAccessCourse(req, req.params.courseId)) {
      return res.status(403).json({ message: 'You do not have access to this course' });
    }
    const Course = require('../models/Course');
    const [student, course] = await Promise.all([
      User.findOne({ _id: req.params.id, role: 'student' }),
      Course.findById(req.params.courseId)
    ]);
    if (!student) return res.status(404).json({ message: 'Student not found' });
    if (!course)  return res.status(404).json({ message: 'Course not found' });

    // Major check: only Shared or matching major
    const courseIsShared = !course.major || course.major === 'Shared' || course.major === 'shared';
    const courseMatchesMajor = course.major === student.major;
    if (!courseIsShared && !courseMatchesMajor) {
      return res.status(403).json({
        message: `This course is for ${course.major} students only. This student is in ${student.major}.`
      });
    }

    if (student.enrolledCourses.map(c => c.toString()).includes(course._id.toString())) {
      return res.status(400).json({ message: 'Student already enrolled in this course' });
    }
    await Promise.all([
      User.findByIdAndUpdate(student._id, { $addToSet: { enrolledCourses: course._id } }),
      Course.findByIdAndUpdate(course._id, { $addToSet: { enrolledStudents: student._id } }),
    ]);
    invalidateUserAuthCache(req.params.id);
    logAudit(req, { action: 'student.enroll_add', targetType: 'User', targetId: req.params.id, details: { courseId: req.params.courseId } });
    const updated = await User.findById(req.params.id)
      .select('-password')
      .populate('enrolledCourses', 'courseCode courseName _id credits year semester prerequisites')
      .lean();
    res.json(updated);
  } catch (error) {
    return sendError(res, 500, 'Error adding course', error);
  }
});

// Remove course from student (superadmin or staff with canManageStudentEnrollment permission)
router.delete('/:id/courses/:courseId', auth, isAdmin, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user) && req.user.permissions?.canManageStudentEnrollment !== true) {
      return res.status(403).json({ message: 'You do not have permission to manage student enrollment' });
    }
    if (!mongoose.Types.ObjectId.isValid(req.params.id) || !mongoose.Types.ObjectId.isValid(req.params.courseId)) {
      return res.status(400).json({ message: 'Invalid student or course ID' });
    }
    if (!staffCanAccessCourse(req, req.params.courseId)) {
      return res.status(403).json({ message: 'You do not have access to this course' });
    }
    const Course = require('../models/Course');
    const [student, course] = await Promise.all([
      User.findOne({ _id: req.params.id, role: 'student' }),
      Course.findById(req.params.courseId)
    ]);
    if (!student) return res.status(404).json({ message: 'Student not found' });
    if (!course)  return res.status(404).json({ message: 'Course not found' });

    await Promise.all([
      User.findByIdAndUpdate(student._id, { $pull: { enrolledCourses: course._id } }),
      Course.findByIdAndUpdate(course._id, { $pull: { enrolledStudents: student._id } }),
    ]);
    invalidateUserAuthCache(req.params.id);
    logAudit(req, { action: 'student.enroll_remove', targetType: 'User', targetId: req.params.id, details: { courseId: req.params.courseId } });
    const updated = await User.findById(req.params.id)
      .select('-password')
      .populate('enrolledCourses', 'courseCode courseName _id credits year semester prerequisites')
      .lean();
    res.json(updated);
  } catch (error) {
    return sendError(res, 500, 'Error removing course', error);
  }
});

// Reset student password (superadmin only — restricted strictly to student role)
router.post('/:id/reset-password', auth, requireSuperAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid student ID' });
    }
    const bcrypt = require('bcryptjs');
    const supplied = typeof req.body.password === 'string' ? req.body.password.trim() : '';
    const newPassword = supplied || `${crypto.randomBytes(9).toString('base64url')}A1!`;
    if (newPassword.length < 8) {
      return res.status(400).json({ message: 'Password must be at least 8 characters' });
    }
    const hashed = await bcrypt.hash(newPassword, 10);
    const student = await User.findOneAndUpdate(
      { _id: req.params.id, role: 'student' },
      { $set: { password: hashed, passwordChangedAt: new Date() }, $inc: { tokenVersion: 1 } },
      { new: true }
    ).select('-password');
    if (!student) return res.status(404).json({ message: 'Student not found' });
    await RefreshSession.updateMany({ userId: req.params.id, revokedAt: null }, { $set: { revokedAt: new Date() } });
    invalidateUserAuthCache(req.params.id);
    logAudit(req, { action: 'student.reset_password', targetType: 'User', targetId: req.params.id });
    res.json({ message: `Password reset to "${newPassword}" successfully` });
  } catch (error) {
    return sendError(res, 500, 'Error resetting password', error);
  }
});

module.exports = router;

