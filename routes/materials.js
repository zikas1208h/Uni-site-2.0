const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const multer = require('multer');
const Material = require('../models/Material');
const Course = require('../models/Course');
const User = require('../models/User');
const Notification = require('../models/Notification');
const { auth, isAdmin, isSuperAdmin, isAnyAdmin, getEffectiveCourseIds } = require('../middleware/auth');
const { sendError } = require('../utils/errorResponse');
const sc = require('../utils/serverCache');
const notificationHub = require('../utils/notificationHub');
const { uploadToCloudinary, deleteFromCloudinary, isCloudinaryConfigured, assertStorageAvailable } = require('../utils/cloudinary');

const ALLOWED_EXT_RE = /\.(pdf|doc|docx|ppt|pptx|xls|xlsx|txt|csv|zip|mp4|webm|mov|avi|png|jpe?g|webp)$/i;
const BLOCKED_EXT_RE = /\.(html?|svg|js|mjs|cjs|exe|bat|cmd|sh|ps1|php|dll)$/i;
const ALLOWED_MIMES = new Set([
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/plain',
  'text/csv',
  'application/zip',
  'application/x-zip-compressed',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/x-msvideo',
  'image/png',
  'image/jpeg',
  'image/webp',
]);

// Configure multer for memory storage (works on Vercel serverless)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const name = file.originalname || '';
    if (BLOCKED_EXT_RE.test(name)) {
      return cb(new Error('File type not permitted for security reasons'));
    }
    if (ALLOWED_MIMES.has(file.mimetype) || ALLOWED_EXT_RE.test(name)) {
      return cb(null, true);
    }
    return cb(new Error('Unsupported material file type'));
  },
});

const canAccessCourse = (req, courseId) => {
  if (isSuperAdmin(req.user)) return true;
  const ids = getEffectiveCourseIds(req.user).map(id => id.toString());
  return ids.includes((courseId?._id || courseId)?.toString());
};

// ── All materials (admin/staff) ──────────────────────────────────────────────
router.get('/all', auth, isAdmin, async (req, res) => {
  try {
    const isPaginated = req.query.page !== undefined || req.query.paginated === '1';
    let query = {};
    if (!isSuperAdmin(req.user)) {
      const ids = getEffectiveCourseIds(req.user);
      if (ids.length === 0) {
        return res.json(isPaginated ? { items: [], total: 0, page: 1, limit: 25, totalPages: 1 } : []);
      }
      query.course = { $in: ids };
    }
    if (req.query.courseId && req.query.courseId !== 'all' && mongoose.Types.ObjectId.isValid(req.query.courseId)) {
      query.course = req.query.courseId;
    }
    if (req.query.type && req.query.type !== 'all') {
      query.type = String(req.query.type).trim();
    }
    if (req.query.q && String(req.query.q).trim()) {
      const esc = String(req.query.q).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const rx = new RegExp(esc, 'i');
      query.$or = [{ title: rx }, { description: rx }, { fileName: rx }];
    }

    if (!isPaginated) {
      const materials = await Material.find(query)
        .select('-fileData')
        .populate('course', 'courseCode courseName')
        .populate('uploadedBy', 'firstName lastName email')
        .sort({ createdAt: -1 })
        .lean();
      return res.json(materials);
    }

    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));
    const [items, total] = await Promise.all([
      Material.find(query)
        .select('-fileData')
        .populate('course', 'courseCode courseName')
        .populate('uploadedBy', 'firstName lastName email')
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      Material.countDocuments(query),
    ]);
    return res.json({ items, total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) });
  } catch (error) {
    return sendError(res, 500, 'Error fetching materials', error);
  }
});

// ── Materials for a course (enrolled students + assigned staff) ─────────────
router.get('/course/:courseId', auth, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.courseId)) {
      return res.status(400).json({ message: 'Invalid course ID' });
    }
    if (isAnyAdmin(req.user)) {
      if (!canAccessCourse(req, req.params.courseId)) {
        return res.status(403).json({ message: 'You do not have access to this course' });
      }
    } else {
      const isEnrolled = (req.user.enrolledCourses || []).some(id => id.toString() === req.params.courseId);
      const hasGrade = isEnrolled ? true : Boolean(await require('../models/Grade').exists({ student: req.userId, course: req.params.courseId }));
      if (!hasGrade) {
        return res.status(403).json({ message: 'Not enrolled in this course' });
      }
    }

    const materials = await Material.find({ course: req.params.courseId })
      .select('-fileData')
      .populate('course', 'courseCode courseName')
      .sort({ createdAt: -1 })
      .lean();

    res.json(materials);
  } catch (error) {
    return sendError(res, 500, 'Error fetching materials', error);
  }
});

// ── My materials (student) ───────────────────────────────────────────────────
router.get('/my-materials', auth, async (req, res) => {
  try {
    const Grade = require('../models/Grade');
    const grades = await Grade.find({ student: req.userId }, { course: 1 }).lean();
    const courseIds = new Set([
      ...(req.user?.enrolledCourses || []).map(id => id.toString()),
      ...grades.map(g => g.course.toString()),
    ]);
    if (!courseIds.size) return res.json([]);
    const materials = await Material.find({ course: { $in: Array.from(courseIds) } })
      .select('-fileData')
      .populate('course', 'courseCode courseName')
      .sort({ createdAt: -1 })
      .lean();
    res.json(materials);
  } catch (error) {
    return sendError(res, 500, 'Error fetching materials', error);
  }
});

// ── Download material — JSON resolve (?resolve=1), Cloudinary redirect, or legacy base64 ─
router.get('/download/:id', auth, async (req, res) => {
  try {
    const material = await Material.findById(req.params.id)
      .select('+fileData +fileMimeType +fileName +fileUrl cloudinaryPublicId course');
    if (!material) return res.status(404).json({ message: 'Material not found' });

    const courseId = (material.course?._id || material.course)?.toString();
    if (!isSuperAdmin(req.user)) {
      const roles = ['admin', 'superadmin', 'doctor', 'assistant'];
      if (roles.includes(req.user.role)) {
        if (!canAccessCourse(req, courseId)) {
          return res.status(403).json({ message: 'You do not have access to this course' });
        }
      } else {
        const enrolled = (req.user.enrolledCourses || []).map(id => id.toString()).includes(courseId);
        const graded = enrolled ? true : await require('../models/Grade').exists({ student: req.userId, course: courseId });
        if (!enrolled && !graded) {
          return res.status(403).json({ message: 'Not enrolled in this course' });
        }
      }
    }

    if (req.query.resolve === '1') {
      if (material.fileUrl && material.fileUrl.startsWith('http')) {
        return res.json({ url: material.fileUrl, fileName: material.fileName || 'download' });
      }
      if (!material.fileData) return res.status(404).json({ message: 'File data not found.' });
      return res.json({ useBlob: true, fileName: material.fileName || 'download' });
    }

    if (material.fileUrl && material.fileUrl.startsWith('http')) {
      return res.redirect(302, material.fileUrl);
    }
    if (!material.fileData) return res.status(404).json({ message: 'File data not found.' });
    const buffer = Buffer.from(material.fileData, 'base64');
    res.setHeader('Content-Type', material.fileMimeType || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(material.fileName || 'download')}"`);
    res.setHeader('Content-Length', buffer.length);
    res.send(buffer);
  } catch (error) {
    return sendError(res, 500, 'Error downloading file', error);
  }
});

// ── Material by ID ───────────────────────────────────────────────────────────
router.get('/:id', auth, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid material ID' });
    }
    const material = await Material.findById(req.params.id).select('-fileData').populate('course', '-enrolledStudents').lean();
    if (!material) return res.status(404).json({ message: 'Material not found' });

    const courseId = (material.course?._id || material.course)?.toString();
    if (isAnyAdmin(req.user)) {
      if (!canAccessCourse(req, courseId)) {
        return res.status(403).json({ message: 'You do not have access to this course' });
      }
    } else {
      const isEnrolled = (req.user.enrolledCourses || []).some(id => id.toString() === courseId);
      const hasGrade = isEnrolled ? true : Boolean(await require('../models/Grade').exists({ student: req.userId, course: courseId }));
      if (!hasGrade) {
        return res.status(403).json({ message: 'Not enrolled in this course' });
      }
    }

    res.json(material);
  } catch (error) {
    return sendError(res, 500, 'Error fetching material', error);
  }
});

// ── Upload material (doctor/assistant/superadmin — only assigned courses) ─────
router.post('/', auth, isAdmin, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ message: 'No file uploaded' });

    const { course, title, description, type } = req.body;

    if (!isSuperAdmin(req.user) && req.user.permissions?.canUploadMaterials === false) {
      return res.status(403).json({ message: 'You do not have permission to upload materials' });
    }

    if (!canAccessCourse(req, course)) {
      return res.status(403).json({ message: 'You do not have access to this course' });
    }

    let fileUrl = null, cloudinaryPublicId = null, fileData = null;
    if (isCloudinaryConfigured()) {
      const result = await uploadToCloudinary(req.file.buffer, {
        folder: 'materials',
        filename: req.file.originalname,
        mimetype: req.file.mimetype,
      });
      fileUrl = result.url;
      cloudinaryPublicId = result.publicId;
    } else {
      assertStorageAvailable();
      fileData = req.file.buffer.toString('base64');
    }

    const material = new Material({
      course,
      title,
      description,
      type,
      fileName:           req.file.originalname,
      filePath:           fileUrl || `uploads/${Date.now()}-${req.file.originalname}`,
      fileUrl:            fileUrl,
      cloudinaryPublicId: cloudinaryPublicId,
      fileSize:           req.file.size,
      fileData:           fileData,
      fileMimeType:       req.file.mimetype,
      uploadedBy:         req.userId,
    });
    await material.save();

    // Fan-out notification to enrolled students
    try {
      const courseDoc = await Course.findById(course).select('courseCode courseName enrolledStudents').lean();
      const Grade = require('../models/Grade');
      const [enrolledUsers, grades] = await Promise.all([
        User.find({ role: 'student', enrolledCourses: course }, { _id: 1 }).lean(),
        Grade.find({ course }, { student: 1 }).lean(),
      ]);
      const idSet = new Set();
      enrolledUsers.forEach(u => idSet.add(u._id.toString()));
      grades.forEach(g => idSet.add(g.student.toString()));
      (courseDoc?.enrolledStudents || []).forEach(id => idSet.add(id.toString()));

      if (idSet.size && courseDoc) {
        const typeLbl = type === 'assignment' ? '📝 Assignment' : type === 'video' ? '🎥 Video' : '📄 Material';
        const docs = Array.from(idSet).map(id => ({
          recipient: id,
          type: 'material',
          title: `${typeLbl} uploaded: ${title}`,
          message: `New ${type} material was uploaded for ${courseDoc.courseCode} — ${courseDoc.courseName}.`,
          course: course,
          material: material._id,
        }));
        await notificationHub.createAndBroadcastNotifications(docs);
      }
    } catch (ne) { console.error('Material notification error:', ne.message); }

    const { fileData: _, ...obj } = material.toObject();
    res.status(201).json(obj);
  } catch (error) {
    return sendError(res, 500, 'Error uploading material', error);
  }
});

// ── Update material (whitelisted metadata fields only) ──────────────────────
router.put('/:id', auth, isAdmin, async (req, res) => {
  try {
    const material = await Material.findById(req.params.id);
    if (!material) return res.status(404).json({ message: 'Material not found' });
    if (!canAccessCourse(req, material.course)) {
      return res.status(403).json({ message: 'You do not have access to this course' });
    }

    const updates = {};
    if (req.body.title !== undefined) updates.title = req.body.title;
    if (req.body.description !== undefined) updates.description = req.body.description;
    if (req.body.type !== undefined) updates.type = req.body.type;

    const updated = await Material.findByIdAndUpdate(req.params.id, updates, { new: true }).select('-fileData');
    res.json(updated);
  } catch (error) {
    return sendError(res, 500, 'Error updating material', error);
  }
});

// ── Delete material (doctor — own courses; superadmin — all) ─────────────────
router.delete('/:id', auth, isAdmin, async (req, res) => {
  try {
    const material = await Material.findById(req.params.id);
    if (!material) return res.status(404).json({ message: 'Material not found' });
    if (!canAccessCourse(req, material.course)) {
      return res.status(403).json({ message: 'You do not have access to this course' });
    }

    await Material.findByIdAndDelete(req.params.id);
    if (material.cloudinaryPublicId) {
      await deleteFromCloudinary(material.cloudinaryPublicId, material.fileMimeType);
    }
    res.json({ message: 'Material deleted successfully' });
  } catch (error) {
    return sendError(res, 500, 'Error deleting material', error);
  }
});

module.exports = router;
