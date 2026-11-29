const express = require('express');
const path = require('path');
const router = express.Router();
const multer = require('multer');
const Submission = require('../models/Submission');
const Assignment = require('../models/Assignment');
const Grade = require('../models/Grade');
const { auth, isAdmin, isSuperAdmin, isAnyAdmin } = require('../middleware/auth');
const { sendError } = require('../utils/errorResponse');
const sc = require('../utils/serverCache');
const { uploadToCloudinary, isCloudinaryConfigured, assertStorageAvailable } = require('../utils/cloudinary');
const { isAllowedSubmissionFile, isTrustedCloudinaryUrl } = require('../utils/fileValidation');
const notificationHub = require('../utils/notificationHub');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (isAllowedSubmissionFile(file.originalname, file.mimetype)) cb(null, true);
    else cb(new Error('Only safe PDF, DOC, DOCX, or ZIP files are allowed'));
  },
});

const extractId = (c) => (c._id || c).toString();
const canAccessCourse = (user, courseId) => {
  if (isSuperAdmin(user)) return true;
  const assigned = (user.assignedCourses || []).map(extractId);
  return assigned.includes(courseId?.toString());
};

// ── POST /submissions — student submits a file ───────────────────────────────
router.post('/', auth, upload.single('file'), async (req, res) => {
  try {
    if (req.user.role !== 'student') {
      return res.status(403).json({ message: 'Only students can submit assignment files' });
    }
    if (!req.file) return res.status(400).json({ message: 'No file uploaded' });

    const { assignmentId } = req.body;
    if (!assignmentId) return res.status(400).json({ message: 'assignmentId is required' });

    const assignment = await Assignment.findById(assignmentId).lean();
    if (!assignment) return res.status(404).json({ message: 'Assignment not found' });

    const courseIdStr = assignment.course?.toString();
    const isEnrolled = (req.user.enrolledCourses || []).some((id) => id.toString() === courseIdStr);
    const hasGrade = isEnrolled || Boolean(await Grade.exists({ student: req.userId, course: assignment.course }));
    if (!hasGrade) {
      return res.status(403).json({ message: 'You are not enrolled in this course' });
    }

    if (assignment.submissionType !== 'upload') {
      return res.status(400).json({ message: 'This assignment does not accept file uploads' });
    }

    if (new Date() > new Date(assignment.deadline)) {
      return res.status(400).json({ message: 'The submission deadline has passed' });
    }

    const safeOriginalName = path.basename(req.file.originalname || 'submission.pdf').replace(/[\r\n]/g, '_');

    let fileData = null, fileUrl = null, cloudinaryPublicId = null;
    if (isCloudinaryConfigured()) {
      const result = await uploadToCloudinary(req.file.buffer, {
        folder: 'submissions',
        filename: safeOriginalName,
        mimetype: req.file.mimetype,
      });
      fileUrl = result.url;
      cloudinaryPublicId = result.publicId;
    } else {
      assertStorageAvailable();
      fileData = req.file.buffer.toString('base64');
    }

    const submission = await Submission.findOneAndUpdate(
      { assignment: assignmentId, student: req.userId },
      {
        assignment: assignmentId,
        student: req.userId,
        course: assignment.course,
        fileName:           safeOriginalName,
        fileSize:           req.file.size,
        fileData:           fileData,
        fileUrl:            fileUrl,
        cloudinaryPublicId: cloudinaryPublicId,
        fileMimeType:       req.file.mimetype,
        status:             'submitted',
        submittedAt:        new Date(),
      },
      { upsert: true, new: true }
    );

    const { fileData: _, ...safe } = submission.toObject();
    res.status(201).json(safe);
  } catch (e) {
    if (e.code === 11000) {
      return res.status(409).json({ message: 'You already submitted — resubmit to replace' });
    }
    return sendError(res, 500, 'Error submitting', e);
  }
});

// ── GET /submissions/my/:assignmentId ────────────────────────────────────────
router.get('/my/:assignmentId', auth, async (req, res) => {
  try {
    const sub = await Submission.findOne({
      assignment: req.params.assignmentId,
      student: req.userId,
    }).select('-fileData').lean();
    if (!sub) return res.status(404).json({ message: 'No submission found' });
    res.json(sub);
  } catch (e) {
    return sendError(res, 500, 'Error fetching submission', e);
  }
});

// ── GET /submissions/assignment/:assignmentId ────────────────────────────────
router.get('/assignment/:assignmentId', auth, isAdmin, async (req, res) => {
  try {
    const assignment = await Assignment.findById(req.params.assignmentId).lean();
    if (!assignment) return res.status(404).json({ message: 'Assignment not found' });

    if (!canAccessCourse(req.user, assignment.course)) {
      return res.status(403).json({ message: 'Access denied' });
    }

    const submissions = await Submission.find({ assignment: req.params.assignmentId })
      .select('-fileData')
      .populate('student', 'firstName lastName studentId email')
      .sort({ submittedAt: -1 })
      .lean();

    res.json(submissions);
  } catch (e) {
    return sendError(res, 500, 'Error fetching submissions', e);
  }
});

// ── GET /submissions/download/:id ────────────────────────────────────────────
router.get('/download/:id', auth, async (req, res) => {
  try {
    const sub = await Submission.findById(req.params.id);
    if (!sub) return res.status(404).json({ message: 'Submission not found' });

    const isOwner = sub.student.toString() === req.userId.toString();
    if (!isOwner) {
      if (!isAnyAdmin(req.user)) {
        return res.status(403).json({ message: 'Access denied' });
      }
      const assignment = await Assignment.findById(sub.assignment).lean();
      if (!canAccessCourse(req.user, assignment?.course)) {
        return res.status(403).json({ message: 'Access denied' });
      }
    }

    if (req.query.resolve === '1') {
      if (sub.fileUrl && sub.fileUrl.startsWith('http')) {
        return res.json({ url: sub.fileUrl, fileName: sub.fileName || 'submission' });
      }
      if (!sub.fileData) return res.status(404).json({ message: 'File not found' });
      return res.json({ useBlob: true, fileName: sub.fileName || 'submission' });
    }

    if (sub.fileUrl && sub.fileUrl.startsWith('http')) {
      return res.redirect(302, sub.fileUrl);
    }
    if (!sub.fileData) return res.status(404).json({ message: 'File not found' });
    const buffer = Buffer.from(sub.fileData, 'base64');
    res.setHeader('Content-Type', sub.fileMimeType || 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(sub.fileName)}"`);
    res.setHeader('Content-Length', buffer.length);
    res.send(buffer);
  } catch (e) {
    return sendError(res, 500, 'Error downloading', e);
  }
});

// ── PATCH /submissions/:id/feedback ──────────────────────────────────────────
router.patch('/:id/feedback', auth, isAdmin, async (req, res) => {
  try {
    if (req.user.permissions?.canManageGrades === false) {
      return res.status(403).json({ message: 'No permission to grade submissions' });
    }
    const { feedback, marks } = req.body;
    const sub = await Submission.findById(req.params.id);
    if (!sub) return res.status(404).json({ message: 'Submission not found' });

    const assignment = await Assignment.findById(sub.assignment).lean();
    if (!canAccessCourse(req.user, assignment?.course)) {
      return res.status(403).json({ message: 'Access denied' });
    }

    let numMarks = null;
    if (marks !== undefined && marks !== null && marks !== '') {
      numMarks = Number(marks);
      const maxMarks = assignment?.totalMarks ?? 100;
      if (!Number.isFinite(numMarks) || numMarks < 0 || numMarks > maxMarks) {
        return res.status(400).json({ message: `Marks must be between 0 and ${maxMarks}` });
      }
      sub.marks = numMarks;
    } else if (marks === null) {
      sub.marks = null;
    }

    if (feedback !== undefined) sub.feedback = String(feedback);
    sub.status = sub.marks != null ? 'graded' : 'reviewed';
    await sub.save();

    // Sync marks into Grade.classwork if present (non-fatal)
    if (numMarks != null) {
      try {
        const gradeDoc = await Grade.findOne({ student: sub.student, 'classwork.assignmentId': sub.assignment });
        if (gradeDoc) {
          const entry = gradeDoc.classwork.find(e => e.assignmentId?.toString() === sub.assignment.toString());
          if (entry) {
            entry.score = numMarks;
            entry.isGraded = true;
            entry.gradedAt = new Date();
            entry.gradedBy = req.userId;
            gradeDoc.markModified('classwork');
            await gradeDoc.save();
          }
        }
        sc.del(`gpa:${sub.student.toString()}`);
        sc.del(`dashboard:student:${sub.student.toString()}`);
        sc.del('stats:my-courses:');
      } catch (syncErr) {
        console.warn('Submission grade sync warning:', syncErr.message);
      }
    }

    const { fileData: _, ...safe } = sub.toObject();
    if (sub.marks != null || feedback) {
      try {
        await notificationHub.createAndBroadcastOne({
          recipient: sub.student,
          type: 'grade',
          title: `Submission Graded: ${assignment?.title || 'Assignment'}`,
          message: sub.marks != null
            ? `You received ${sub.marks}${assignment?.totalMarks ? ` / ${assignment.totalMarks}` : ''}${feedback ? ` — ${String(feedback).slice(0, 120)}` : ''}.`
            : `Feedback posted: ${String(feedback).slice(0, 160)}`,
          course: assignment?.course || sub.course || null,
          assignment: sub.assignment || null,
        });
      } catch (notifErr) {
        console.warn('Submission notification warning:', notifErr.message);
      }
    }
    res.json(safe);
  } catch (e) {
    return sendError(res, 500, 'Error saving feedback', e);
  }
});

// ── GET /submissions/assignment/:assignmentId/download-all ───────────────────
router.get('/assignment/:assignmentId/download-all', auth, isAdmin, async (req, res) => {
  try {
    const assignment = await Assignment.findById(req.params.assignmentId)
      .populate('course', 'courseCode courseName').lean();
    if (!assignment) return res.status(404).json({ message: 'Assignment not found' });

    if (!canAccessCourse(req.user, assignment.course?._id || assignment.course)) {
      return res.status(403).json({ message: 'Access denied' });
    }

    if (new Date() < new Date(assignment.deadline)) {
      return res.status(400).json({ message: 'Deadline has not passed yet. Download available after deadline.' });
    }

    const submissions = await Submission.find({ assignment: req.params.assignmentId })
      .populate('student', 'firstName lastName studentId')
      .lean();

    if (!submissions.length) {
      return res.status(404).json({ message: 'No submissions found for this assignment' });
    }

    const safeTitle = (assignment.title || 'assignment').replace(/[^a-zA-Z0-9_\-]/g, '_').slice(0, 40);
    const courseCode = (assignment.course?.courseCode || 'COURSE').replace(/[^a-zA-Z0-9]/g, '_');
    const zipName = `${courseCode}_${safeTitle}_submissions.zip`;

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${zipName}"`);

    const archiver = require('archiver');
    const archive = archiver('zip', { zlib: { level: 6 } });
    archive.on('error', (err) => { if (!res.headersSent) res.status(500).json({ message: err.message }); });
    archive.pipe(res);

    for (const sub of submissions) {
      const sName = sub.student
        ? `${sub.student.studentId || 'unknown'}_${sub.student.firstName || ''}_${sub.student.lastName || ''}`
        : 'unknown_student';
      const safeSName = sName.replace(/[^a-zA-Z0-9_\-]/g, '_');
      const ext = sub.fileName ? sub.fileName.split('.').pop() : 'bin';

      if (isTrustedCloudinaryUrl(sub.fileUrl)) {
        try {
          const https = require('https');
          const buf = await new Promise((resolve, reject) => {
            https.get(sub.fileUrl, (r) => {
              const chunks = [];
              r.on('data', c => chunks.push(c));
              r.on('end', () => resolve(Buffer.concat(chunks)));
              r.on('error', reject);
            }).on('error', reject);
          });
          archive.append(buf, { name: `${safeSName}.${ext}` });
        } catch { /* skip this submission if fetch fails */ }
        continue;
      }
      if (!sub.fileData) continue;
      const buf = Buffer.from(sub.fileData, 'base64');
      archive.append(buf, { name: `${safeSName}.${ext}` });
    }

    await archive.finalize();
  } catch (e) {
    if (!res.headersSent) return sendError(res, 500, 'Error creating archive', e);
  }
});

// ── PATCH /submissions/assignment/:assignmentId/grade-all ────────────────────
router.patch('/assignment/:assignmentId/grade-all', auth, isAdmin, async (req, res) => {
  try {
    const assignment = await Assignment.findById(req.params.assignmentId).lean();
    if (!assignment) return res.status(404).json({ message: 'Assignment not found' });

    if (!canAccessCourse(req.user, assignment.course)) {
      return res.status(403).json({ message: 'Access denied' });
    }

    if (new Date() < new Date(assignment.deadline)) {
      return res.status(400).json({ message: 'Deadline has not passed yet.' });
    }

    const result = await Submission.updateMany(
      { assignment: req.params.assignmentId, status: 'submitted' },
      { $set: { status: 'reviewed' } }
    );

    res.json({ message: `Marked ${result.modifiedCount} submission(s) as reviewed.`, modifiedCount: result.modifiedCount });
  } catch (e) {
    return sendError(res, 500, 'Error marking submissions', e);
  }
});

module.exports = router;
