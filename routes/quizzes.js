const express = require('express');
const crypto = require('crypto');
const mongoose = require('mongoose');
const router = express.Router();
const Quiz = require('../models/Quiz');
const QuizAttempt = require('../models/QuizAttempt');
const Course = require('../models/Course');
const User = require('../models/User');
const Grade = require('../models/Grade');
const { auth, isAdmin, isSuperAdmin } = require('../middleware/auth');
const { sendError } = require('../utils/errorResponse');
const sc = require('../utils/serverCache');
const notificationHub = require('../utils/notificationHub');
const {
  computeAttemptExpiry,
  isAttemptExpired,
  buildAttemptOrdering,
  buildSanitizedQuestions,
  gradeQuizAttempt,
} = require('../utils/quizHelpers');

const ALLOWED_VIOLATION_TYPES = new Set([
  'tab_switch',
  'window_blur',
  'fullscreen_exit',
  'copy_attempt',
  'paste_attempt',
  'context_menu',
  'devtools_shortcut',
  'multiple_session',
]);

const extractId = (c) => (c?._id || c)?.toString();

const canAccessCourse = (user, courseId) => {
  if (isSuperAdmin(user)) return true;
  const assigned = (user.assignedCourses || []).map(extractId);
  return assigned.includes(courseId?.toString());
};

const getStudentsForCourse = async (courseId) => {
  const [enrolledUsers, grades, courseDoc] = await Promise.all([
    User.find({ role: 'student', enrolledCourses: courseId }, { _id: 1 }).lean(),
    Grade.find({ course: courseId }, { student: 1 }).lean(),
    Course.findById(courseId).select('enrolledStudents').lean(),
  ]);
  const idSet = new Set();
  enrolledUsers.forEach((u) => idSet.add(u._id.toString()));
  grades.forEach((g) => idSet.add(g.student.toString()));
  (courseDoc?.enrolledStudents || []).forEach((id) => idSet.add(id.toString()));
  return Array.from(idSet);
};

const syncQuizGradeAndNotify = async ({ quiz, studentId, graded, status }) => {
  try {
    const courseDoc = await Course.findById(quiz.course).select('courseCode courseName semester year').lean();
    let gradeDoc = await Grade.findOne({ student: studentId, course: quiz.course });
    if (!gradeDoc) {
      gradeDoc = new Grade({
        student: studentId,
        course: quiz.course,
        semester: quiz.semester || courseDoc?.semester || 'Spring',
        year: quiz.year || courseDoc?.year || new Date().getFullYear(),
      });
    }

    const existingEntry = gradeDoc.classwork.find(
      (e) => e.name === quiz.title && e.type === 'quiz'
    );
    if (existingEntry) {
      existingEntry.score = graded.score;
      existingEntry.maxScore = graded.maxScore;
      existingEntry.isGraded = true;
      existingEntry.gradedAt = new Date();
    } else {
      gradeDoc.classwork.push({
        assignmentId: null,
        name: quiz.title,
        type: 'quiz',
        maxScore: graded.maxScore,
        score: graded.score,
        isGraded: true,
        gradedAt: new Date(),
      });
    }
    gradeDoc.markModified('classwork');
    await gradeDoc.save();

    sc.del(`gpa:${studentId.toString()}`);
    sc.del(`dashboard:student:${studentId.toString()}`);

    const statusTag = status === 'flagged_auto_submitted'
      ? ' (Auto-submitted: anti-cheat limit)'
      : status === 'timed_out'
      ? ' (Auto-submitted: time expired)'
      : '';
    await notificationHub.createAndBroadcastOne({
      recipient: studentId,
      type: 'grade',
      title: `📊 Quiz Graded: ${quiz.title}`,
      message: `${courseDoc?.courseCode || 'Course'}: You scored ${graded.score}/${graded.maxScore} (${graded.percentage}%)${statusTag}`,
      course: quiz.course,
      quiz: quiz._id,
    }, courseDoc ? { _id: courseDoc._id, courseCode: courseDoc.courseCode, courseName: courseDoc.courseName } : null);
  } catch (syncErr) {
    console.warn('Quiz grade sync/notify warning:', syncErr.message);
  }
};

const finalizeAttempt = async ({ quiz, attempt, status, answersToGrade = null, syncGrade = true }) => {
  if (answersToGrade) {
    attempt.answers = answersToGrade;
  }
  const graded = gradeQuizAttempt(quiz, attempt, attempt.answers);
  attempt.status = status;
  attempt.submittedAt = new Date();
  attempt.score = graded.score;
  attempt.maxScore = graded.maxScore;
  attempt.percentage = graded.percentage;
  if (status === 'flagged_auto_submitted') {
    attempt.flagged = true;
  }
  await attempt.save();

  if (syncGrade) {
    await syncQuizGradeAndNotify({
      quiz,
      studentId: attempt.student,
      graded,
      status,
    });
  }

  return graded;
};

// ── STAFF: POST /api/quizzes — Create timed interactive quiz & notify ────────
router.post('/', auth, isAdmin, async (req, res) => {
  try {
    const {
      course,
      title,
      description,
      questions,
      timeLimitMinutes,
      startTime,
      endTime,
      maxAttempts,
      shuffleQuestions,
      shuffleOptions,
      showResultImmediately,
      antiCheat,
      isPublished,
      semester,
      year,
    } = req.body;

    if (!course || !mongoose.Types.ObjectId.isValid(course)) {
      return res.status(400).json({ message: 'Valid course ID is required' });
    }
    if (!canAccessCourse(req.user, course)) {
      return res.status(403).json({ message: 'You do not have access to this course' });
    }
    if (!title || typeof title !== 'string' || !title.trim()) {
      return res.status(400).json({ message: 'Quiz title is required' });
    }
    const mins = Number(timeLimitMinutes);
    if (!Number.isFinite(mins) || mins < 1 || mins > 240) {
      return res.status(400).json({ message: 'Time limit must be between 1 and 240 minutes' });
    }
    if (!endTime || Number.isNaN(new Date(endTime).getTime())) {
      return res.status(400).json({ message: 'Valid endTime deadline is required' });
    }
    if (!Array.isArray(questions) || questions.length === 0) {
      return res.status(400).json({ message: 'At least one question is required' });
    }

    const normalizedQuestions = questions.map((q) => {
      const qType = ['mcq', 'true_false', 'short'].includes(q.type) ? q.type : 'mcq';
      const options = qType === 'true_false'
        ? (Array.isArray(q.options) && q.options.length === 2 ? q.options : ['True', 'False'])
        : qType === 'mcq'
        ? (Array.isArray(q.options) ? q.options.map((o) => String(o).trim()).filter(Boolean) : [])
        : [];
      return {
        prompt: String(q.prompt || '').trim(),
        type: qType,
        options,
        correctOptionIndex: qType === 'short' ? null : Number(q.correctOptionIndex ?? 0),
        correctAnswerText: qType === 'short' ? String(q.correctAnswerText || '').trim() : '',
        points: Number(q.points) > 0 ? Number(q.points) : 1,
      };
    });

    const invalidQ = normalizedQuestions.find((q) =>
      !q.prompt ||
      (q.type !== 'short' && (q.options.length < 2 || q.correctOptionIndex < 0 || q.correctOptionIndex >= q.options.length)) ||
      (q.type === 'short' && !q.correctAnswerText)
    );
    if (invalidQ) {
      return res.status(400).json({ message: 'Every question requires a prompt, valid options/answer, and correct answer key' });
    }

    const courseDoc = await Course.findById(course).select('courseCode courseName semester year').lean();
    if (!courseDoc) return res.status(404).json({ message: 'Course not found' });

    const quiz = await Quiz.create({
      course,
      title: title.trim(),
      description: String(description || '').trim(),
      questions: normalizedQuestions,
      timeLimitMinutes: mins,
      startTime: startTime ? new Date(startTime) : new Date(),
      endTime: new Date(endTime),
      maxAttempts: Number(maxAttempts) > 0 ? Number(maxAttempts) : 1,
      shuffleQuestions: shuffleQuestions !== false,
      shuffleOptions: shuffleOptions !== false,
      showResultImmediately: showResultImmediately !== false,
      antiCheat: {
        requireFullscreen: antiCheat?.requireFullscreen !== false,
        maxViolations: Number(antiCheat?.maxViolations) > 0 ? Number(antiCheat.maxViolations) : 3,
        blockCopyPaste: antiCheat?.blockCopyPaste !== false,
        trackTabSwitch: antiCheat?.trackTabSwitch !== false,
        autoSubmitOnViolationLimit: antiCheat?.autoSubmitOnViolationLimit !== false,
      },
      isPublished: isPublished !== false,
      createdBy: req.userId,
      semester: semester || courseDoc.semester || 'Spring',
      year: year ? Number(year) : (courseDoc.year || new Date().getFullYear()),
    });

    if (quiz.isPublished) {
      try {
        const studentIds = await getStudentsForCourse(course);
        if (studentIds.length > 0) {
          const docs = studentIds.map((id) => ({
            recipient: id,
            type: 'quiz',
            title: `⏱️ Live Quiz: ${quiz.title}`,
            message: `${courseDoc.courseCode} — ${courseDoc.courseName} · ${quiz.timeLimitMinutes} min time limit (proctored).`,
            course,
            quiz: quiz._id,
          }));
          await notificationHub.createAndBroadcastNotifications(docs, {
            _id: courseDoc._id,
            courseCode: courseDoc.courseCode,
            courseName: courseDoc.courseName,
          });
        }
      } catch (ne) {
        console.error('Quiz notification fan-out error:', ne.message);
      }
    }

    res.status(201).json(quiz);
  } catch (e) {
    return sendError(res, 500, 'Error creating quiz', e);
  }
});

// ── STAFF: GET /api/quizzes/staff ───────────────────────────────────────────
router.get('/staff', auth, isAdmin, async (req, res) => {
  try {
    let query = {};
    if (!isSuperAdmin(req.user)) {
      const assignedIds = (req.user.assignedCourses || []).map((c) => c._id || c);
      if (!assignedIds.length) return res.json([]);
      query = { course: { $in: assignedIds } };
    }

    const quizzes = await Quiz.find(query)
      .populate('course', 'courseCode courseName')
      .sort({ createdAt: -1 })
      .lean();

    const quizIds = quizzes.map((q) => q._id);
    const attemptStats = quizIds.length
      ? await QuizAttempt.aggregate([
          { $match: { quiz: { $in: quizIds } } },
          {
            $group: {
              _id: '$quiz',
              attemptCount: { $sum: 1 },
              completedCount: {
                $sum: { $cond: [{ $ne: ['$status', 'in_progress'] }, 1, 0] },
              },
              flaggedCount: {
                $sum: { $cond: ['$flagged', 1, 0] },
              },
            },
          },
        ])
      : [];

    const statsMap = new Map(attemptStats.map((s) => [s._id.toString(), s]));
    const enriched = quizzes.map((q) => {
      const st = statsMap.get(q._id.toString()) || { attemptCount: 0, completedCount: 0, flaggedCount: 0 };
      return {
        ...q,
        questionCount: (q.questions || []).length,
        attemptCount: st.attemptCount,
        completedCount: st.completedCount,
        flaggedCount: st.flaggedCount,
      };
    });

    res.json(enriched);
  } catch (e) {
    return sendError(res, 500, 'Error fetching staff quizzes', e);
  }
});

// ── STUDENT: GET /api/quizzes/my ─────────────────────────────────────────────
router.get('/my', auth, async (req, res) => {
  try {
    const grades = await Grade.find({ student: req.userId }, { course: 1 }).lean();
    const courseIds = Array.from(
      new Set([
        ...(req.user?.enrolledCourses || []).map((id) => id.toString()),
        ...grades.map((g) => g.course.toString()),
      ])
    );

    if (!courseIds.length) {
      return res.json({ quizzes: [], serverNow: new Date().toISOString() });
    }

    const now = new Date();
    const quizzes = await Quiz.find({ course: { $in: courseIds }, isPublished: true })
      .select('-questions.correctOptionIndex -questions.correctAnswerText')
      .populate('course', 'courseCode courseName')
      .sort({ endTime: 1 })
      .lean();

    const quizIds = quizzes.map((q) => q._id);
    const attempts = quizIds.length
      ? await QuizAttempt.find({ quiz: { $in: quizIds }, student: req.userId })
          .sort({ attemptNumber: -1 })
          .lean()
      : [];

    const byQuiz = new Map();
    attempts.forEach((a) => {
      const qId = a.quiz.toString();
      if (!byQuiz.has(qId)) byQuiz.set(qId, []);
      byQuiz.get(qId).push(a);
    });

    const formatted = quizzes.map((q) => {
      const list = byQuiz.get(q._id.toString()) || [];
      const active = list.find((a) => a.status === 'in_progress' && !isAttemptExpired(a.expiresAt, now));
      const completed = list.filter((a) => a.status !== 'in_progress');
      const latestCompleted = completed[0] || null;
      const bestScore = completed.reduce((best, a) => (a.score != null && (best === null || a.score > best) ? a.score : best), null);
      const isOpen = now >= new Date(q.startTime) && now < new Date(q.endTime);
      const canStart = Boolean(active) || (isOpen && list.length < q.maxAttempts);

      return {
        _id: q._id,
        course: q.course,
        title: q.title,
        description: q.description,
        questionCount: (q.questions || []).length,
        timeLimitMinutes: q.timeLimitMinutes,
        startTime: q.startTime,
        endTime: q.endTime,
        totalPoints: q.totalPoints,
        maxAttempts: q.maxAttempts,
        antiCheat: q.antiCheat,
        showResultImmediately: q.showResultImmediately,
        attemptCount: list.length,
        activeAttemptId: active?._id || null,
        activeExpiresAt: active?.expiresAt || null,
        bestScore,
        lastStatus: latestCompleted?.status || (active ? 'in_progress' : null),
        lastFlagged: latestCompleted?.flagged || false,
        canStart,
        isOpen,
      };
    });

    res.json({ quizzes: formatted, serverNow: now.toISOString() });
  } catch (e) {
    return sendError(res, 500, 'Error fetching quizzes', e);
  }
});

// ── STAFF: GET /api/quizzes/:id/attempts ────────────────────────────────────
router.get('/:id/attempts', auth, isAdmin, async (req, res) => {
  try {
    const quiz = await Quiz.findById(req.params.id).populate('course', 'courseCode courseName').lean();
    if (!quiz) return res.status(404).json({ message: 'Quiz not found' });
    if (!canAccessCourse(req.user, quiz.course?._id || quiz.course)) {
      return res.status(403).json({ message: 'You do not have access to this course' });
    }

    const attempts = await QuizAttempt.find({ quiz: quiz._id })
      .populate('student', 'firstName lastName studentId email')
      .sort({ flagged: -1, submittedAt: -1, startedAt: -1 })
      .lean();

    res.json({ quiz, attempts });
  } catch (e) {
    return sendError(res, 500, 'Error fetching quiz attempts', e);
  }
});

// ── STUDENT: POST /api/quizzes/:id/start ────────────────────────────────────
router.post('/:id/start', auth, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid quiz ID' });
    }
    if (req.user.role !== 'student' && !isSuperAdmin(req.user)) {
      return res.status(403).json({ message: 'Only students can start quiz attempts' });
    }
    const quiz = await Quiz.findById(req.params.id).populate('course', 'courseCode courseName');
    if (!quiz || !quiz.isPublished) {
      return res.status(404).json({ message: 'Quiz not found' });
    }

    const courseIdStr = (quiz.course?._id || quiz.course).toString();
    const enrolled = (req.user?.enrolledCourses || []).map((id) => id.toString()).includes(courseIdStr);
    const hasGrade = enrolled || Boolean(await Grade.exists({ student: req.userId, course: courseIdStr }));
    if (!hasGrade && !isSuperAdmin(req.user)) {
      return res.status(403).json({ message: 'You are not enrolled in this course' });
    }

    const now = new Date();
    if (now < new Date(quiz.startTime)) {
      return res.status(400).json({ message: 'Quiz has not opened yet' });
    }

    const existingAttempts = await QuizAttempt.find({ quiz: quiz._id, student: req.userId }).sort({ attemptNumber: 1 });

    // Auto-finalize any stale expired in_progress attempt first
    for (const att of existingAttempts) {
      if (att.status === 'in_progress' && isAttemptExpired(att.expiresAt, now)) {
        await finalizeAttempt({ quiz, attempt: att, status: 'timed_out' });
      }
    }

    // Check if an active non-expired in_progress attempt exists (resume without extending expiresAt)
    const activeAttempt = existingAttempts.find((a) => a.status === 'in_progress' && !isAttemptExpired(a.expiresAt, now));
    if (activeAttempt) {
      const newSessionToken = crypto.randomUUID();
      if (now.getTime() - new Date(activeAttempt.startedAt).getTime() > 2000) {
        activeAttempt.violations.push({
          type: 'multiple_session',
          timestamp: now,
          details: 'Attempt resumed or opened in another tab/window',
        });
        activeAttempt.violationCount = activeAttempt.violations.length;
      }
      activeAttempt.sessionToken = newSessionToken;
      await activeAttempt.save();

      return res.json({
        attemptId: activeAttempt._id,
        sessionToken: activeAttempt.sessionToken,
        startedAt: activeAttempt.startedAt,
        expiresAt: activeAttempt.expiresAt,
        serverNow: now.toISOString(),
        resumed: true,
        quiz: {
          _id: quiz._id,
          title: quiz.title,
          description: quiz.description,
          course: quiz.course,
          timeLimitMinutes: quiz.timeLimitMinutes,
          totalPoints: quiz.totalPoints,
          antiCheat: quiz.antiCheat,
          showResultImmediately: quiz.showResultImmediately,
        },
        questions: buildSanitizedQuestions(quiz, activeAttempt),
        savedAnswers: activeAttempt.answers || [],
        violationCount: activeAttempt.violationCount || 0,
      });
    }

    if (now >= new Date(quiz.endTime)) {
      return res.status(400).json({ message: 'Quiz availability window has closed' });
    }

    if (existingAttempts.length >= quiz.maxAttempts) {
      return res.status(400).json({ message: `Maximum attempts (${quiz.maxAttempts}) reached` });
    }

    const { questionOrder, optionOrders } = buildAttemptOrdering(quiz);
    const expiresAt = computeAttemptExpiry(now, quiz.timeLimitMinutes, quiz.endTime);

    const attempt = await QuizAttempt.create({
      quiz: quiz._id,
      student: req.userId,
      course: quiz.course?._id || quiz.course,
      attemptNumber: existingAttempts.length + 1,
      status: 'in_progress',
      startedAt: now,
      expiresAt,
      questionOrder,
      optionOrders,
      answers: [],
      maxScore: quiz.totalPoints,
      sessionToken: crypto.randomUUID(),
      ipAddress: req.ip || '',
      userAgent: (req.header('User-Agent') || '').slice(0, 200),
    });

    res.status(201).json({
      attemptId: attempt._id,
      sessionToken: attempt.sessionToken,
      startedAt: attempt.startedAt,
      expiresAt: attempt.expiresAt,
      serverNow: now.toISOString(),
      resumed: false,
      quiz: {
        _id: quiz._id,
        title: quiz.title,
        description: quiz.description,
        course: quiz.course,
        timeLimitMinutes: quiz.timeLimitMinutes,
        totalPoints: quiz.totalPoints,
        antiCheat: quiz.antiCheat,
        showResultImmediately: quiz.showResultImmediately,
      },
      questions: buildSanitizedQuestions(quiz, attempt),
      savedAnswers: [],
      violationCount: 0,
    });
  } catch (e) {
    return sendError(res, 500, 'Error starting quiz attempt', e);
  }
});

// ── STUDENT: PATCH /api/quizzes/attempts/:attemptId/autosave ────────────────
router.patch('/attempts/:attemptId/autosave', auth, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.attemptId)) {
      return res.status(400).json({ message: 'Invalid attempt ID' });
    }
    const attempt = await QuizAttempt.findById(req.params.attemptId);
    if (!attempt || attempt.student.toString() !== req.userId.toString()) {
      return res.status(404).json({ message: 'Quiz attempt not found' });
    }

    const quiz = await Quiz.findById(attempt.quiz);
    if (!quiz) return res.status(404).json({ message: 'Quiz not found' });

    if (attempt.status !== 'in_progress') {
      return res.status(400).json({ message: 'Attempt already submitted', status: attempt.status });
    }

    const { sessionToken, answers } = req.body;
    if (attempt.sessionToken && (!sessionToken || attempt.sessionToken !== sessionToken)) {
      return res.status(409).json({ message: 'Quiz is open in another active window/tab' });
    }

    const now = new Date();
    if (isAttemptExpired(attempt.expiresAt, now, 3000)) {
      const result = await finalizeAttempt({ quiz, attempt, status: 'timed_out' });
      return res.json({ expired: true, status: 'timed_out', result });
    }

    if (Array.isArray(answers)) {
      attempt.answers = answers.map((a) => ({
        questionId: String(a.questionId),
        selectedIndex: a.selectedIndex !== undefined && a.selectedIndex !== null ? Number(a.selectedIndex) : null,
        textAnswer: String(a.textAnswer || ''),
        answeredAt: now,
      }));
      await attempt.save();
    }

    res.json({
      saved: true,
      remainingMs: Math.max(0, new Date(attempt.expiresAt).getTime() - now.getTime()),
    });
  } catch (e) {
    return sendError(res, 500, 'Error saving quiz answers', e);
  }
});

// ── STUDENT: POST /api/quizzes/attempts/:attemptId/violation ────────────────
router.post('/attempts/:attemptId/violation', auth, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.attemptId)) {
      return res.status(400).json({ message: 'Invalid attempt ID' });
    }
    const attempt = await QuizAttempt.findById(req.params.attemptId);
    if (!attempt || attempt.student.toString() !== req.userId.toString()) {
      return res.status(404).json({ message: 'Quiz attempt not found' });
    }
    const quiz = await Quiz.findById(attempt.quiz);
    if (!quiz) return res.status(404).json({ message: 'Quiz not found' });

    if (attempt.status !== 'in_progress') {
      return res.json({
        autoSubmitted: true,
        status: attempt.status,
        violationCount: attempt.violationCount,
        maxViolations: quiz.antiCheat?.maxViolations || 3,
      });
    }

    const { type, details, sessionToken, answers } = req.body;
    if (attempt.sessionToken && (!sessionToken || attempt.sessionToken !== sessionToken)) {
      return res.status(409).json({ message: 'Session superseded by another window' });
    }

    const vType = ALLOWED_VIOLATION_TYPES.has(type) ? type : 'tab_switch';
    const now = new Date();

    if (Array.isArray(answers)) {
      attempt.answers = answers.map((a) => ({
        questionId: String(a.questionId),
        selectedIndex: a.selectedIndex !== undefined && a.selectedIndex !== null ? Number(a.selectedIndex) : null,
        textAnswer: String(a.textAnswer || ''),
        answeredAt: now,
      }));
    }

    attempt.violations.push({
      type: vType,
      timestamp: now,
      details: String(details || '').slice(0, 200),
    });
    attempt.violationCount = attempt.violations.length;

    const maxViolations = quiz.antiCheat?.maxViolations || 3;
    const shouldAutoSubmit =
      Boolean(quiz.antiCheat?.autoSubmitOnViolationLimit) && attempt.violationCount >= maxViolations;

    if (shouldAutoSubmit) {
      const result = await finalizeAttempt({
        quiz,
        attempt,
        status: 'flagged_auto_submitted',
      });
      return res.json({
        autoSubmitted: true,
        status: attempt.status,
        violationCount: attempt.violationCount,
        maxViolations,
        flagged: true,
        result,
      });
    }

    await attempt.save();
    res.json({
      autoSubmitted: false,
      violationCount: attempt.violationCount,
      maxViolations,
    });
  } catch (e) {
    return sendError(res, 500, 'Error recording violation', e);
  }
});

// ── STUDENT: POST /api/quizzes/attempts/:attemptId/submit ───────────────────
router.post('/attempts/:attemptId/submit', auth, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.attemptId)) {
      return res.status(400).json({ message: 'Invalid attempt ID' });
    }
    const attempt = await QuizAttempt.findById(req.params.attemptId);
    if (!attempt || attempt.student.toString() !== req.userId.toString()) {
      return res.status(404).json({ message: 'Quiz attempt not found' });
    }
    const quiz = await Quiz.findById(attempt.quiz);
    if (!quiz) return res.status(404).json({ message: 'Quiz not found' });

    if (attempt.status !== 'in_progress') {
      return res.json({
        score: quiz.showResultImmediately ? attempt.score : null,
        maxScore: attempt.maxScore,
        percentage: quiz.showResultImmediately ? attempt.percentage : null,
        status: attempt.status,
        violationCount: attempt.violationCount,
        flagged: attempt.flagged,
        submittedAt: attempt.submittedAt,
        showResultImmediately: quiz.showResultImmediately,
      });
    }

    const { answers, sessionToken } = req.body;
    if (attempt.sessionToken && (!sessionToken || attempt.sessionToken !== sessionToken)) {
      return res.status(409).json({ message: 'Session superseded by another window' });
    }

    const now = new Date();
    const expiredBeyondGrace = isAttemptExpired(attempt.expiresAt, now, 5000);

    let sanitizedIncoming = null;
    if (!expiredBeyondGrace && Array.isArray(answers)) {
      sanitizedIncoming = answers.map((a) => ({
        questionId: String(a.questionId),
        selectedIndex: a.selectedIndex !== undefined && a.selectedIndex !== null ? Number(a.selectedIndex) : null,
        textAnswer: String(a.textAnswer || ''),
        answeredAt: now,
      }));
    }

    const result = await finalizeAttempt({
      quiz,
      attempt,
      status: expiredBeyondGrace ? 'timed_out' : 'submitted',
      answersToGrade: sanitizedIncoming,
    });

    res.json({
      score: quiz.showResultImmediately ? result.score : null,
      maxScore: result.maxScore,
      percentage: quiz.showResultImmediately ? result.percentage : null,
      status: attempt.status,
      violationCount: attempt.violationCount,
      flagged: attempt.flagged,
      submittedAt: attempt.submittedAt,
      showResultImmediately: quiz.showResultImmediately,
    });
  } catch (e) {
    return sendError(res, 500, 'Error submitting quiz', e);
  }
});

// ── STAFF: PUT /api/quizzes/:id ──────────────────────────────────────────────
router.put('/:id', auth, isAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid quiz ID' });
    }
    const quiz = await Quiz.findById(req.params.id);
    if (!quiz) return res.status(404).json({ message: 'Quiz not found' });
    if (!canAccessCourse(req.user, quiz.course)) {
      return res.status(403).json({ message: 'You do not have access to this course' });
    }

    if (req.body.timeLimitMinutes !== undefined) {
      const m = Number(req.body.timeLimitMinutes);
      if (!Number.isFinite(m) || m < 1 || m > 300) {
        return res.status(400).json({ message: 'timeLimitMinutes must be between 1 and 300' });
      }
      quiz.timeLimitMinutes = m;
    }
    if (req.body.maxAttempts !== undefined) {
      const a = Number(req.body.maxAttempts);
      if (!Number.isInteger(a) || a < 1 || a > 10) {
        return res.status(400).json({ message: 'maxAttempts must be an integer between 1 and 10' });
      }
      quiz.maxAttempts = a;
    }
    if (req.body.antiCheat !== undefined && typeof req.body.antiCheat === 'object') {
      const mv = req.body.antiCheat.maxViolations;
      if (mv !== undefined) {
        const mvNum = Number(mv);
        if (!Number.isInteger(mvNum) || mvNum < 1 || mvNum > 20) {
          return res.status(400).json({ message: 'antiCheat.maxViolations must be between 1 and 20' });
        }
      }
      quiz.antiCheat = { ...quiz.antiCheat, ...req.body.antiCheat };
    }

    const editable = ['title', 'description', 'startTime', 'endTime', 'shuffleQuestions', 'shuffleOptions', 'showResultImmediately', 'isPublished'];
    editable.forEach((f) => {
      if (req.body[f] !== undefined) quiz[f] = req.body[f];
    });
    await quiz.save();
    res.json(quiz);
  } catch (e) {
    return sendError(res, 500, 'Error updating quiz', e);
  }
});

// ── STAFF: DELETE /api/quizzes/:id ───────────────────────────────────────────
router.delete('/:id', auth, isAdmin, async (req, res) => {
  try {
    const quiz = await Quiz.findById(req.params.id);
    if (!quiz) return res.status(404).json({ message: 'Quiz not found' });
    if (!canAccessCourse(req.user, quiz.course)) {
      return res.status(403).json({ message: 'You do not have access to this course' });
    }

    await Promise.all([
      QuizAttempt.deleteMany({ quiz: quiz._id }),
      Quiz.findByIdAndDelete(quiz._id),
    ]);
    res.json({ message: 'Quiz deleted' });
  } catch (e) {
    return sendError(res, 500, 'Error deleting quiz', e);
  }
});

module.exports = router;
