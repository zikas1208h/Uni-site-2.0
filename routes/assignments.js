const express = require('express');
const router = express.Router();
const multer = require('multer');
const Assignment = require('../models/Assignment');
const Course = require('../models/Course');
const User = require('../models/User');
const Grade = require('../models/Grade');
const Notification = require('../models/Notification');
const { auth, isAdmin, isSuperAdmin } = require('../middleware/auth');
const { sendError } = require('../utils/errorResponse');
const sc = require('../utils/serverCache');
const notificationHub = require('../utils/notificationHub');
const { uploadToCloudinary, deleteFromCloudinary, isCloudinaryConfigured, assertStorageAvailable } = require('../utils/cloudinary');

const ALLOWED_EXT_RE = /\.(pdf|doc|docx|ppt|pptx|xls|xlsx|txt|csv|zip|png|jpe?g|webp)$/i;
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
  'image/png',
  'image/jpeg',
  'image/webp',
]);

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
    return cb(new Error('Unsupported attachment file type'));
  },
});

const extractId = (c) => (c._id || c).toString();
const canAccessCourse = (user, courseId) => {
  if (isSuperAdmin(user)) return true;
  const assigned = (user.assignedCourses || []).map(extractId);
  return assigned.includes(courseId?.toString());
};

// Can this user (student or staff) view a given course's assignment/file?
const canViewCourse = async (user, userId, courseId) => {
  const cid = (courseId?._id || courseId)?.toString();
  if (!cid) return false;
  if (isSuperAdmin(user)) return true;
  if (['admin', 'doctor', 'assistant'].includes(user.role)) return canAccessCourse(user, cid);
  const enrolled = (user.enrolledCourses || []).map(id => id.toString()).includes(cid);
  if (enrolled) return true;
  return !!(await Grade.exists({ student: userId, course: cid }));
};

// Collect all student IDs who are enrolled in or have grade records for a course
const getStudentsForCourse = async (courseId) => {
  const [enrolledUsers, grades, courseDoc] = await Promise.all([
    User.find({ role: 'student', enrolledCourses: courseId }, { _id: 1 }).lean(),
    Grade.find({ course: courseId }, { student: 1 }).lean(),
    Course.findById(courseId).select('enrolledStudents').lean(),
  ]);

  const idSet = new Set();
  enrolledUsers.forEach(u => idSet.add(u._id.toString()));
  grades.forEach(g => idSet.add(g.student.toString()));
  (courseDoc?.enrolledStudents || []).forEach(id => idSet.add(id.toString()));
  return Array.from(idSet);
};

// Fan-out notifications
const notifyEnrolledStudents = async ({ courseId, type, title, message, assignmentId = null, materialId = null }) => {
  try {
    const studentIds = await getStudentsForCourse(courseId);
    if (!studentIds.length) return;

    const docs = studentIds.map(id => ({
      recipient: id, type, title, message,
      course: courseId,
      assignment: assignmentId || null,
      material: materialId || null,
    }));
    await notificationHub.createAndBroadcastNotifications(docs);
  } catch (e) {
    console.error('Notification fan-out error:', e.message);
  }
};

// ── GET /assignments/course/:courseId/components ─────────────────────────────
router.get('/course/:courseId/components', auth, isAdmin, async (req, res) => {
  try {
    if (!canAccessCourse(req.user, req.params.courseId)) {
      return res.status(403).json({ message: 'You do not have access to this course' });
    }
    const assignments = await Assignment.find({ course: req.params.courseId })
      .select('_id title examType isAnnouncement totalMarks deadline semester year studentScores')
      .sort({ deadline: 1 })
      .lean();
    const components = assignments.map(a => ({
      assignmentId: a._id,
      name: a.title,
      type: a.examType !== 'none' ? a.examType : 'assignment',
      maxScore: a.totalMarks || 100,
      weight: a.totalMarks || 100,
      deadline: a.deadline,
      semester: a.semester,
      year: a.year,
      studentScores: a.studentScores || {},
    }));
    res.json(components);
  } catch (e) {
    return sendError(res, 500, 'Error fetching course components', e);
  }
});

// ── PATCH /assignments/:id/grade-student ─────────────────────────────────────
router.patch('/:id/grade-student', auth, isAdmin, async (req, res) => {
  try {
    const { studentId, score } = req.body;
    if (!studentId || score == null) return res.status(400).json({ message: 'studentId and score are required' });

    const assignment = await Assignment.findById(req.params.id);
    if (!assignment) return res.status(404).json({ message: 'Assignment not found' });
    if (!canAccessCourse(req.user, assignment.course))
      return res.status(403).json({ message: 'You do not have access to this course' });
    const numScore = Number(score);
    if (Number.isNaN(numScore) || numScore < 0 || numScore > assignment.totalMarks)
      return res.status(400).json({ message: `Score must be between 0 and ${assignment.totalMarks}` });

    if (!assignment.studentScores) assignment.studentScores = new Map();
    assignment.studentScores.set(studentId, {
      score: numScore,
      gradedAt: new Date(),
      gradedBy: req.userId,
    });
    await assignment.save();

    // Keep Grade.classwork synced with Assignment.studentScores (non-fatal)
    try {
      const gradeDoc = await Grade.findOne({ student: studentId, 'classwork.assignmentId': assignment._id });
      if (gradeDoc) {
        const entry = gradeDoc.classwork.find(e => e.assignmentId?.toString() === assignment._id.toString());
        if (entry) {
          entry.score = numScore;
          entry.isGraded = true;
          entry.gradedAt = new Date();
          entry.gradedBy = req.userId;
          gradeDoc.markModified('classwork');
          await gradeDoc.save();
        }
      }
    } catch (syncErr) {
      console.warn('Classwork sync warning:', syncErr.message);
    }

    try {
      await notificationHub.createAndBroadcastOne({
        recipient: studentId,
        type: 'grade',
        title: `Graded: ${assignment.title}`,
        message: `You scored ${numScore} / ${assignment.totalMarks}.`,
        course: assignment.course,
        assignment: assignment._id,
      });
    } catch (notifErr) {
      console.warn('Grade notification warning:', notifErr.message);
    }

    res.json({ message: 'Score saved', assignmentId: assignment._id, studentId, score: numScore });
  } catch (e) {
    return sendError(res, 500, 'Error grading student', e);
  }
});

// ── GET /assignments/my ──────────────────────────────────────────────────────
router.get('/my', auth, async (req, res) => {
  try {
    const user = await User.findById(req.userId).select('enrolledCourses').lean();
    const grades = await Grade.find({ student: req.userId }, { course: 1 }).lean();
    const courseIdSet = new Set([
      ...(user?.enrolledCourses || []).map(id => id.toString()),
      ...grades.map(g => g.course.toString()),
    ]);

    if (!courseIdSet.size) return res.json([]);

    const assignments = await Assignment.find({ course: { $in: Array.from(courseIdSet) } })
      .populate('course', 'courseCode courseName')
      .sort({ deadline: 1 })
      .lean();

    const safe = assignments.map(({ fileData, ...rest }) => rest);
    res.json(safe);
  } catch (e) {
    return sendError(res, 500, 'Error fetching assignments', e);
  }
});

// ── GET /assignments/staff ───────────────────────────────────────────────────
router.get('/staff', auth, isAdmin, async (req, res) => {
  try {
    const isPaginated = req.query.page !== undefined || req.query.paginated === '1';
    let query = {};
    if (!isSuperAdmin(req.user)) {
      const assigned = (req.user.assignedCourses || []).map(extractId);
      if (!assigned.length) {
        return res.json(isPaginated ? { items: [], total: 0, page: 1, limit: 25, totalPages: 1 } : []);
      }
      query.course = { $in: assigned };
    }
    if (req.query.courseId && req.query.courseId !== 'all') {
      query.course = req.query.courseId;
    }
    if (req.query.q && String(req.query.q).trim()) {
      const esc = String(req.query.q).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const rx = new RegExp(esc, 'i');
      query.$or = [{ title: rx }, { description: rx }];
    }

    if (!isPaginated) {
      const assignments = await Assignment.find(query)
        .select('-fileData')
        .populate('course', 'courseCode courseName')
        .sort({ deadline: 1 })
        .lean();
      return res.json(assignments);
    }

    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));
    const [items, total] = await Promise.all([
      Assignment.find(query).select('-fileData').populate('course', 'courseCode courseName').sort({ deadline: 1 }).skip((page - 1) * limit).limit(limit).lean(),
      Assignment.countDocuments(query),
    ]);
    return res.json({ items, total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) });
  } catch (e) {
    return sendError(res, 500, 'Error fetching assignments', e);
  }
});

// ── GET /assignments/download/:id ────────────────────────────────────────────
router.get('/download/:id', auth, async (req, res) => {
  try {
    const assignment = await Assignment.findById(req.params.id);
    if (!assignment) return res.status(404).json({ message: 'Assignment not found' });
    if (!(await canViewCourse(req.user, req.userId, assignment.course))) {
      return res.status(403).json({ message: 'You do not have access to this course' });
    }

    if (req.query.resolve === '1') {
      if (assignment.fileUrl && assignment.fileUrl.startsWith('http')) {
        return res.json({ url: assignment.fileUrl, fileName: assignment.fileName || 'attachment' });
      }
      if (!assignment.fileData) return res.status(404).json({ message: 'No file attached to this assignment' });
      return res.json({ useBlob: true, fileName: assignment.fileName || 'attachment' });
    }

    if (assignment.fileUrl && assignment.fileUrl.startsWith('http')) {
      return res.redirect(302, assignment.fileUrl);
    }
    if (!assignment.fileData) return res.status(404).json({ message: 'No file attached to this assignment' });
    const buffer = Buffer.from(assignment.fileData, 'base64');
    res.setHeader('Content-Type', assignment.fileMimeType || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(assignment.fileName)}"`);
    res.setHeader('Content-Length', buffer.length);
    res.send(buffer);
  } catch (e) {
    return sendError(res, 500, 'Error downloading file', e);
  }
});

// ── GET /assignments/:id ─────────────────────────────────────────────────────
router.get('/:id', auth, async (req, res) => {
  try {
    const assignment = await Assignment.findById(req.params.id).populate('course', 'courseCode courseName').lean();
    if (!assignment) return res.status(404).json({ message: 'Assignment not found' });
    if (!(await canViewCourse(req.user, req.userId, assignment.course))) {
      return res.status(403).json({ message: 'You do not have access to this course' });
    }
    const { fileData, ...safe } = assignment;
    res.json(safe);
  } catch (e) {
    return sendError(res, 500, 'Error fetching assignment', e);
  }
});

// ── POST /assignments ────────────────────────────────────────────────────────
router.post('/', auth, isAdmin, upload.single('file'), async (req, res) => {
  try {
    const {
      course, title, description, submissionType, submissionDetails,
      submissionLink, deadline, totalMarks, semester, year,
      examType, materialsCovered, examDuration, examLocation, isAnnouncement,
    } = req.body;

    if (!canAccessCourse(req.user, course))
      return res.status(403).json({ message: 'You do not have access to this course' });

    const courseDoc = await Course.findById(course).select('courseCode courseName').lean();
    if (!courseDoc) return res.status(404).json({ message: 'Course not found' });

    const assignmentData = {
      course, title, description,
      submissionType: submissionType || 'none',
      submissionDetails: submissionDetails || '',
      submissionLink: submissionLink || '',
      deadline: new Date(deadline),
      totalMarks: totalMarks ? Number(totalMarks) : 100,
      uploadedBy: req.userId,
      semester: semester || 'Spring',
      year: year ? Number(year) : new Date().getFullYear(),
      examType: examType || 'none',
      materialsCovered: materialsCovered || '',
      examDuration: examDuration ? Number(examDuration) : null,
      examLocation: examLocation || '',
      isAnnouncement: isAnnouncement === 'true' || isAnnouncement === true,
    };

    if (req.file) {
      if (isCloudinaryConfigured()) {
        const result = await uploadToCloudinary(req.file.buffer, {
          folder: 'assignments',
          filename: req.file.originalname,
          mimetype: req.file.mimetype,
        });
        assignmentData.fileName    = req.file.originalname;
        assignmentData.filePath    = result.url;
        assignmentData.fileUrl     = result.url;
        assignmentData.cloudinaryPublicId = result.publicId;
        assignmentData.fileSize    = req.file.size;
        assignmentData.fileMimeType = req.file.mimetype;
      } else {
        assertStorageAvailable();
        assignmentData.fileName    = req.file.originalname;
        assignmentData.filePath    = `assignments/${Date.now()}-${req.file.originalname}`;
        assignmentData.fileSize    = req.file.size;
        assignmentData.fileData    = req.file.buffer.toString('base64');
        assignmentData.fileMimeType = req.file.mimetype;
      }
    }

    const assignment = await Assignment.create(assignmentData);

    const deadlineStr = new Date(deadline).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
    const isExamAnnouncement = assignmentData.isAnnouncement;
    const notifTitle = isExamAnnouncement
      ? `📅 ${examType !== 'none' ? examType.charAt(0).toUpperCase() + examType.slice(1) : 'Exam'} Announcement: ${title}`
      : `📝 New Assignment: ${title}`;
    const notifMessage = isExamAnnouncement
      ? `${courseDoc.courseCode} — ${courseDoc.courseName}: ${title} on ${deadlineStr}${materialsCovered ? `. Covers: ${materialsCovered}` : ''}`
      : `New assignment posted for ${courseDoc.courseCode} — ${courseDoc.courseName}. Deadline: ${deadlineStr}`;

    await notifyEnrolledStudents({
      courseId: course,
      type: isExamAnnouncement ? 'announcement' : 'assignment',
      title: notifTitle,
      message: notifMessage,
      assignmentId: assignment._id,
    });

    const { fileData: _, ...safeAssignment } = assignment.toObject();

    const examT = assignmentData.examType || 'none';
    const isClassworkType = examT !== 'final';

    if (isClassworkType) {
      try {
        const entryType = examT === 'quiz'    ? 'quiz'
                        : examT === 'midterm' ? 'midterm'
                        : 'assignment';

        const studentIds = await getStudentsForCourse(course);
        if (studentIds.length) {
          const courseDoc2 = await Course.findById(course).select('semester year').lean();
          await Promise.all(studentIds.map(async (sId) => {
            const existing = await Grade.findOne({ student: sId, course });
            if (existing) {
              const alreadyAdded = existing.classwork.some(e => e.assignmentId?.toString() === assignment._id.toString());
              if (!alreadyAdded) {
                existing.classwork.push({
                  assignmentId: assignment._id,
                  name:     assignment.title,
                  type:     entryType,
                  maxScore: assignment.totalMarks || 100,
                  score:    null,
                  isGraded: false,
                });
                existing.markModified('classwork');
                await existing.save();
              }
            } else {
              await Grade.create({
                student:  sId,
                course,
                semester: assignmentData.semester || courseDoc2?.semester || 'Spring',
                year:     assignmentData.year     || courseDoc2?.year     || new Date().getFullYear(),
                classwork: [{
                  assignmentId: assignment._id,
                  name:     assignment.title,
                  type:     entryType,
                  maxScore: assignment.totalMarks || 100,
                  score:    null,
                  isGraded: false,
                }],
              });
            }
          }));
        }
      } catch (classworkErr) {
        console.error('Classwork auto-add error (non-fatal):', classworkErr.message);
      }
    }

    res.status(201).json(safeAssignment);
  } catch (e) {
    return sendError(res, 500, 'Error creating assignment', e);
  }
});

// ── PUT /assignments/:id ─────────────────────────────────────────────────────
router.put('/:id', auth, isAdmin, upload.single('file'), async (req, res) => {
  try {
    const assignment = await Assignment.findById(req.params.id);
    if (!assignment) return res.status(404).json({ message: 'Assignment not found' });
    if (!canAccessCourse(req.user, assignment.course))
      return res.status(403).json({ message: 'You do not have access to this course' });

    const fields = ['title', 'description', 'submissionType', 'submissionDetails', 'submissionLink', 'deadline', 'totalMarks', 'semester', 'year'];
    fields.forEach(f => { if (req.body[f] !== undefined) assignment[f] = req.body[f]; });

    if (req.file) {
      if (isCloudinaryConfigured()) {
        if (assignment.cloudinaryPublicId) await deleteFromCloudinary(assignment.cloudinaryPublicId, assignment.fileMimeType);
        const result = await uploadToCloudinary(req.file.buffer, {
          folder: 'assignments', filename: req.file.originalname, mimetype: req.file.mimetype,
        });
        assignment.fileName = req.file.originalname;
        assignment.filePath = result.url;
        assignment.fileUrl  = result.url;
        assignment.cloudinaryPublicId = result.publicId;
        assignment.fileSize = req.file.size;
        assignment.fileMimeType = req.file.mimetype;
        assignment.fileData = null;
      } else {
        assertStorageAvailable();
        assignment.fileName = req.file.originalname;
        assignment.filePath = `assignments/${Date.now()}-${req.file.originalname}`;
        assignment.fileSize = req.file.size;
        assignment.fileData = req.file.buffer.toString('base64');
        assignment.fileMimeType = req.file.mimetype;
      }
    }
    await assignment.save();
    const { fileData: _, ...safe } = assignment.toObject();
    res.json(safe);
  } catch (e) {
    return sendError(res, 500, 'Error updating assignment', e);
  }
});

// ── DELETE /assignments/:id ──────────────────────────────────────────────────
router.delete('/:id', auth, isAdmin, async (req, res) => {
  try {
    const assignment = await Assignment.findById(req.params.id);
    if (!assignment) return res.status(404).json({ message: 'Assignment not found' });
    if (!canAccessCourse(req.user, assignment.course))
      return res.status(403).json({ message: 'You do not have access to this course' });

    await Assignment.findByIdAndDelete(req.params.id);
    if (assignment.cloudinaryPublicId) {
      await deleteFromCloudinary(assignment.cloudinaryPublicId, assignment.fileMimeType);
    }
    res.json({ message: 'Assignment deleted' });
  } catch (e) {
    return sendError(res, 500, 'Error deleting assignment', e);
  }
});

router.notifyEnrolledStudents = notifyEnrolledStudents;
module.exports = router;
