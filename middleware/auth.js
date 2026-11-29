const jwt = require('jsonwebtoken');
const User = require('../models/User');
const sc = require('../utils/serverCache');
const { getAccessSecret } = require('../utils/tokenCookies');

const ADMIN_ROLES = ['admin', 'superadmin', 'doctor', 'assistant'];

const invalidateUserAuthCache = (userId) => {
  sc.del(userId ? `auth:user:${userId.toString()}` : 'auth:user:');
};

const isSuperAdmin = (user) => user.role === 'superadmin' || user.role === 'admin';
const isDoctor     = (user) => user.role === 'doctor';
const isAssistant  = (user) => user.role === 'assistant';
const isAnyAdmin   = (user) => ADMIN_ROLES.includes(user.role);

// Extract effective course ObjectIds from already-populated req.user
const getEffectiveCourseIds = (user) => {
  const { Types } = require('mongoose');
  const map = new Map();
  if (user.role === 'assistant') {
    (user.linkedDoctors || []).forEach(doc =>
      (doc.assignedCourses || []).forEach(c => {
        const id = c._id || c;
        map.set(id.toString(), new Types.ObjectId(id.toString()));
      })
    );
    (user.extraCourses || []).forEach(c => {
      const id = c._id || c;
      map.set(id.toString(), new Types.ObjectId(id.toString()));
    });
  } else {
    (user.assignedCourses || []).forEach(c => {
      const id = c._id || c;
      map.set(id.toString(), new Types.ObjectId(id.toString()));
    });
  }
  return Array.from(map.values());
};

// Core auth — Authorization Bearer header only (never accept tokens via query string)
const auth = async (req, res, next) => {
  try {
    const authHeader = req.header('Authorization');
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
    if (!token) return res.status(401).json({ message: 'Authentication required' });

    const decoded = jwt.verify(token, getAccessSecret());
    if ((decoded.type && decoded.type !== 'access') || decoded.otpVerified === true || !decoded.userId) {
      return res.status(401).json({ message: 'Invalid token type' });
    }
    const cacheKey = `auth:user:${decoded.userId}`;
    let user = sc._cache.get(cacheKey);

    if (user === undefined) {
      user = await User.findById(decoded.userId).select('-password').lean();
      if (!user) return res.status(401).json({ message: 'User not found' });

      // Only populate course/doctor relations for staff roles
      if (ADMIN_ROLES.includes(user.role)) {
        user = await User.findById(decoded.userId)
          .select('-password')
          .populate('assignedCourses', '_id courseCode courseName status credits year semester')
          .populate('extraCourses',    '_id courseCode courseName status credits year semester')
          .populate({
            path: 'linkedDoctors',
            select: 'firstName lastName assignedCourses',
            populate: { path: 'assignedCourses', select: '_id courseCode courseName status credits year semester' },
          })
          .lean();

        if (!user) return res.status(401).json({ message: 'User not found' });

        if (user.role === 'assistant') {
          const doctorCourseMap = new Map();
          (user.linkedDoctors || []).forEach(doc => {
            (doc.assignedCourses || []).forEach(c => doctorCourseMap.set(c._id.toString(), c));
          });
          (user.extraCourses || []).forEach(c => doctorCourseMap.set(c._id.toString(), c));
          user.assignedCourses = Array.from(doctorCourseMap.values());
        }
      }

      sc.set(cacheKey, user, sc.TTL.AUTH_USER);
    }

    // Immediate JWT revocation on password change / reset
    const currentTv = user.tokenVersion || 0;
    const tokenTv = decoded.tv || 0;
    if (tokenTv !== currentTv) {
      return res.status(401).json({ message: 'Session expired. Please log in again.' });
    }

    req.user = user;
    req.userId = decoded.userId;
    next();
  } catch (error) {
    res.status(401).json({ message: 'Invalid token' });
  }
};

// Any admin role
const isAdmin = (req, res, next) => {
  if (!isAnyAdmin(req.user)) {
    return res.status(403).json({ message: 'Admin access required' });
  }
  next();
};

// Superadmin only
const requireSuperAdmin = (req, res, next) => {
  if (!isSuperAdmin(req.user)) {
    return res.status(403).json({ message: 'Super admin access required' });
  }
  next();
};

// Doctor or superadmin
const requireDoctorOrAbove = (req, res, next) => {
  if (isSuperAdmin(req.user) || isDoctor(req.user)) return next();
  return res.status(403).json({ message: 'Doctor or higher access required' });
};

// Any staff
const requireStaff = (req, res, next) => {
  if (isAnyAdmin(req.user)) return next();
  return res.status(403).json({ message: 'Staff access required' });
};

// Doctor/assistant course-level access check
const requireCourseAccess = async (req, res, next) => {
  try {
    if (isSuperAdmin(req.user)) return next();
    const courseId = req.params.courseId || req.params.id || req.body.course;
    if (!courseId) return res.status(400).json({ message: 'Course ID required' });
    const assigned = (req.user.assignedCourses || []).map(c => (c._id || c).toString());
    if (!assigned.includes(courseId.toString())) {
      return res.status(403).json({ message: 'You do not have access to this course' });
    }
    next();
  } catch (err) {
    res.status(500).json({ message: 'An error occurred' });
  }
};

module.exports = {
  auth,
  isAdmin,
  requireSuperAdmin,
  requireDoctorOrAbove,
  requireStaff,
  requireCourseAccess,
  isSuperAdmin,
  isDoctor,
  isAssistant,
  isAnyAdmin,
  getEffectiveCourseIds,
  invalidateUserAuthCache,
};
