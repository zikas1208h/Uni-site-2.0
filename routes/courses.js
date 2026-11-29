const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const Course = require('../models/Course');
const User = require('../models/User');
const Grade = require('../models/Grade');
const RegistrationPeriod = require('../models/RegistrationPeriod');
const { auth, isAdmin, requireSuperAdmin, isSuperAdmin, invalidateUserAuthCache } = require('../middleware/auth');
const { validateBody } = require('../middleware/validate');
const { createCourseSchema } = require('../validation/schemas');
const { sendError } = require('../utils/errorResponse');
const sc = require('../utils/serverCache');
const {
  getEffectiveGrade,
  computeStudentCGPA,
  getCreditHoursLimit,
  getAcademicStanding,
} = require('../utils/gradeHelpers');

const pickFields = (obj, allowed) => {
  const out = {};
  allowed.forEach(k => {
    if (obj[k] !== undefined) out[k] = obj[k];
  });
  return out;
};

// Calculate CGPA + enrolled credits in one parallel query pass
const getStudentCreditInfo = async (studentId) => {
  const [grades, user] = await Promise.all([
    Grade.find({ student: studentId })
      .select('semesterGrade gradePoint grade course isRetake classwork')
      .populate('course', 'credits')
      .lean(),
    User.findById(studentId)
      .select('enrolledCourses')
      .populate('enrolledCourses', '_id credits')
      .lean(),
  ]);

  const { cgpa, finalizedCourseIds, realGradeCount } = computeStudentCGPA(grades);

  let currentCredits = 0;
  (user?.enrolledCourses || []).forEach(c => {
    if (!finalizedCourseIds.has(c._id.toString())) {
      currentCredits += (c.credits || 0);
    }
  });

  return { cgpa, currentCredits, hasNoGrades: realGradeCount === 0 };
};

// Get student's credit hours eligibility
router.get('/eligibility/credit-hours', auth, async (req, res) => {
  try {
    const { cgpa, currentCredits, hasNoGrades } = await getStudentCreditInfo(req.userId);
    const creditLimit = getCreditHoursLimit(cgpa, hasNoGrades);
    const status = getAcademicStanding(cgpa, hasNoGrades);

    res.json({
      cgpa,
      status,
      creditLimit,
      currentCredits,
      availableCredits: creditLimit - currentCredits,
      canEnroll: currentCredits < creditLimit,
      eligibilityRules: {
        'First Term (no grades yet)': 21,
        'Good Standing (CGPA ≥ 3.4)': 21,
        'Satisfactory (CGPA ≥ 3.0)': 21,
        'Pass (CGPA ≥ 2.0)': 15,
        'Below Average (CGPA ≥ 1.0)': 12,
        'Probation (CGPA < 1.0)': 9,
      },
    });
  } catch (error) {
    return sendError(res, 500, 'Error fetching credit hours eligibility', error);
  }
});

// Get all courses — students only see Shared + their major; admins see all (cached per role/major)
router.get('/', auth, async (req, res) => {
  try {
    const isStudent = req.user?.role === 'student';
    const cacheKey = isStudent
      ? `courses:list:student:${req.user?.major || 'none'}`
      : 'courses:list:admin';

    const courses = await sc.getOrSet(cacheKey, async () => {
      let filter = {};
      if (isStudent) {
        filter = {
          status: { $ne: 'completed' },
          $or: [{ major: 'Shared' }, { major: req.user?.major }, { major: null }, { major: '' }],
        };
      }
      const query = Course.find(filter);
      if (isStudent) query.select('-enrolledStudents');
      return query.lean();
    }, sc.TTL.COURSES);

    res.json(courses);
  } catch (error) {
    return sendError(res, 500, 'Error fetching courses', error);
  }
});

// Get student's enrolled courses
router.get('/enrolled', auth, async (req, res) => {
  try {
    const user = await User.findById(req.userId)
      .select('enrolledCourses')
      .populate({ path: 'enrolledCourses', select: '-enrolledStudents' })
      .lean();
    res.json(user?.enrolledCourses || []);
  } catch (error) {
    return sendError(res, 500, 'Error fetching enrolled courses', error);
  }
});

// Get course by ID
router.get('/:id', auth, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid course ID' });
    }
    const query = Course.findById(req.params.id);
    if (req.user?.role === 'student') query.select('-enrolledStudents');
    const course = await query.lean();
    if (!course) {
      return res.status(404).json({ message: 'Course not found' });
    }
    res.json(course);
  } catch (error) {
    return sendError(res, 500, 'Error fetching course', error);
  }
});

// Create course (superadmin only)
router.post('/', auth, requireSuperAdmin, validateBody(createCourseSchema), async (req, res) => {
  try {
    const data = pickFields(req.body, [
      'courseCode', 'courseName', 'description', 'credits', 'instructor',
      'major', 'prerequisites', 'semester', 'year', 'schedule', 'hasPractical', 'status',
    ]);
    const course = new Course(data);
    await course.save();
    sc.del('courses:');
    res.status(201).json(course);
  } catch (error) {
    return sendError(res, 500, 'Error creating course', error);
  }
});

// Enroll in course (students only; enforces active registration period, year eligibility, major, credits, prerequisites)
router.post('/:id/enroll', auth, async (req, res) => {
  try {
    if (req.user?.role !== 'student') {
      return res.status(403).json({ message: 'Only student accounts can self-enroll in courses.' });
    }
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid course ID' });
    }
    const now = new Date();
    const [course, user, existingGrade, allGrades, activePeriod] = await Promise.all([
      Course.findById(req.params.id).lean(),
      User.findById(req.userId).populate('enrolledCourses', '_id credits'),
      Grade.findOne({ student: req.userId, course: req.params.id }),
      Grade.find({ student: req.userId })
        .select('semesterGrade gradePoint grade course isRetake classwork')
        .populate('course', 'credits courseName courseCode')
        .lean(),
      RegistrationPeriod.findOne({
        isActive: true,
        startDate: { $lte: now },
        endDate: { $gte: now },
      }).lean(),
    ]);

    if (!activePeriod) {
      return res.status(403).json({ message: 'Course registration is currently closed.' });
    }
    if (
      Array.isArray(activePeriod.allowedYears) &&
      activePeriod.allowedYears.length > 0 &&
      !activePeriod.allowedYears.includes(Number(user?.year))
    ) {
      return res.status(403).json({
        message: `Course registration is not open for Year ${user?.year} students during "${activePeriod.name}".`,
      });
    }

    if (!course) return res.status(404).json({ message: 'Course not found' });
    if (course.status === 'completed') {
      return res.status(400).json({ message: 'This course has been completed and is no longer open for enrollment.' });
    }

    const courseIsShared = !course.major || course.major === 'Shared' || course.major === 'shared';
    if (!courseIsShared && course.major !== user.major) {
      return res.status(403).json({ message: `This course is only available for ${course.major} students.` });
    }

    const alreadyEnrolled = user.enrolledCourses.some(c => c._id.toString() === req.params.id);
    if (alreadyEnrolled) return res.status(400).json({ message: 'Already enrolled in this course' });

    // Calculate CGPA and credit usage using unified gradeHelpers
    const { cgpa, finalizedCourseIds, realGradeCount } = computeStudentCGPA(allGrades);
    const hasNoGrades = realGradeCount === 0;
    const creditLimit = getCreditHoursLimit(cgpa, hasNoGrades);

    let currentCredits = 0;
    user.enrolledCourses.forEach(c => {
      if (!finalizedCourseIds.has(c._id.toString())) currentCredits += (c.credits || 0);
    });

    if (currentCredits + course.credits > creditLimit) {
      return res.status(400).json({
        message: 'Cannot enroll: Credit hours limit exceeded',
        details: {
          cgpa,
          creditLimit,
          currentCredits,
          courseCredits: course.credits,
          wouldBe: currentCredits + course.credits,
          available: creditLimit - currentCredits,
        },
      });
    }

    const existingEff = getEffectiveGrade(existingGrade);
    if (existingGrade && existingEff.isFinalized && existingEff.gradePoint >= 2.0) {
      return res.status(400).json({
        message: 'You have already completed this course',
        grade: existingEff.grade,
      });
    }

    const isRetake = Boolean(existingGrade && existingEff.isFinalized && existingEff.grade === 'F');
    if (isRetake) {
      existingGrade.isRetake = true;
      existingGrade.previousGrade = existingEff.grade;
      existingGrade.retakeAttempt = (existingGrade.retakeAttempt || 1) + 1;
      existingGrade.semesterGrade = {
        finalScore: null,
        finalMaxScore: 100,
        practicalScore: null,
        practicalMaxScore: 100,
        totalScore: null,
        grade: null,
        gradePoint: null,
        isFinalized: false,
      };
      existingGrade.classwork = [];
      await existingGrade.save();
    }

    // Check prerequisites using unified effective grade (supports both nested and legacy)
    if (course.prerequisites && course.prerequisites.length > 0) {
      const passedNames = [];
      const passedCodes = [];
      allGrades.forEach(g => {
        const eff = getEffectiveGrade(g);
        if (eff.isFinalized && eff.gradePoint >= 1.0) {
          if (g.course?.courseName) passedNames.push(g.course.courseName.toLowerCase().trim());
          if (g.course?.courseCode) passedCodes.push(g.course.courseCode.toLowerCase().trim());
        }
      });

      const unmet = course.prerequisites.filter(p => {
        const lower = p.toLowerCase().trim();
        if (lower.includes('level') || lower.includes('credit') || lower.includes('completed')) return false;
        return !passedNames.includes(lower) && !passedCodes.includes(lower);
      });
      if (unmet.length > 0) {
        return res.status(400).json({ message: 'Prerequisites not met', unmetPrerequisites: unmet });
      }
    }

    // Save enrollment atomically (guards against concurrent double-enrollment clicks)
    const userUpdate = await User.updateOne(
      { _id: req.userId, enrolledCourses: { $ne: course._id } },
      { $addToSet: { enrolledCourses: course._id } }
    );
    if (userUpdate.modifiedCount === 0) {
      return res.status(400).json({ message: 'Already enrolled in this course' });
    }
    await Course.updateOne(
      { _id: req.params.id },
      { $addToSet: { enrolledStudents: req.userId } }
    );

    // Auto-add practical classwork slot if course hasPractical
    if (course.hasPractical) {
      try {
        let gradeDoc = await Grade.findOne({ student: req.userId, course: course._id });
        if (!gradeDoc) {
          gradeDoc = new Grade({
            student: req.userId,
            course: course._id,
            semester: course.semester,
            year: course.year,
            hasPractical: true,
          });
        } else {
          gradeDoc.hasPractical = true;
        }
        const alreadyHasPractical = gradeDoc.classwork.some(e => e.type === 'practical');
        if (!alreadyHasPractical) {
          gradeDoc.classwork.push({
            name: 'Practical Exam',
            type: 'practical',
            maxScore: 100,
            score: null,
            isGraded: false,
          });
          gradeDoc.markModified('classwork');
          await gradeDoc.save();
        }
      } catch (practicalErr) {
        console.error('Practical auto-add error (non-fatal):', practicalErr.message);
      }
    }

    sc.del(`gpa:${req.userId.toString()}`);
    sc.del(`dashboard:student:${req.userId.toString()}`);
    invalidateUserAuthCache(req.userId);

    const newTotal = currentCredits + course.credits;
    res.json({
      message: isRetake
        ? `Re-enrolled in ${course.courseName}. Note: maximum grade is capped at 83 (B).`
        : 'Successfully enrolled in course',
      isRetake,
      courseDetails: { courseName: course.courseName, credits: course.credits },
      creditStatus: {
        cgpa,
        creditLimit,
        currentCredits: newTotal,
        remaining: creditLimit - newTotal,
      },
    });
  } catch (error) {
    return sendError(res, 500, 'Error enrolling in course', error);
  }
});

// Sync practical exam slot for all students (when hasPractical toggled after enrollment)
router.post('/:id/sync-practical', auth, isAdmin, async (req, res) => {
  try {
    const course = await Course.findById(req.params.id).lean();
    if (!course) return res.status(404).json({ message: 'Course not found' });

    if (!course.hasPractical) {
      return res.status(400).json({ message: 'This course does not have hasPractical enabled.' });
    }

    const [enrolledUsers, grades] = await Promise.all([
      User.find({ role: 'student', enrolledCourses: course._id }, { _id: 1 }).lean(),
      Grade.find({ course: course._id }, { student: 1 }).lean(),
    ]);
    const studentIds = [...new Set([
      ...enrolledUsers.map(u => u._id.toString()),
      ...grades.map(g => g.student.toString()),
    ])];

    let added = 0;
    await Promise.all(studentIds.map(async (sId) => {
      let gradeDoc = await Grade.findOne({ student: sId, course: course._id });
      if (!gradeDoc) {
        gradeDoc = new Grade({
          student: sId,
          course: course._id,
          semester: course.semester,
          year: course.year,
          hasPractical: true,
        });
      } else {
        gradeDoc.hasPractical = true;
      }
      const alreadyHasPractical = gradeDoc.classwork.some(e => e.type === 'practical');
      if (!alreadyHasPractical) {
        gradeDoc.classwork.push({
          name: 'Practical Exam',
          type: 'practical',
          maxScore: 100,
          score: null,
          isGraded: false,
        });
        gradeDoc.markModified('classwork');
        await gradeDoc.save();
        added++;
      }
    }));

    res.json({ message: `Practical exam slot added to ${added} student(s).`, total: studentIds.length, added });
  } catch (e) {
    return sendError(res, 500, 'Error syncing practical exam', e);
  }
});

// Mark course as ended / reactivate (superadmin or doctor with canMarkCourseStatus permission)
router.patch('/:id/status', auth, isAdmin, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) {
      if (req.user.permissions?.canMarkCourseStatus === false) {
        return res.status(403).json({ message: 'You do not have permission to change course status' });
      }
      const assigned = (req.user.assignedCourses || []).map(c => (c._id || c).toString());
      if (!assigned.includes(req.params.id)) {
        return res.status(403).json({ message: 'You do not have access to this course' });
      }
    }
    const { status } = req.body;
    if (!['active', 'completed'].includes(status)) {
      return res.status(400).json({ message: 'Status must be "active" or "completed"' });
    }
    const course = await Course.findByIdAndUpdate(req.params.id, { status }, { new: true });
    if (!course) return res.status(404).json({ message: 'Course not found' });
    sc.del('courses:');
    res.json({ message: `Course marked as ${status}`, course });
  } catch (error) {
    return sendError(res, 500, 'Error updating course status', error);
  }
});

// Update course (superadmin: whitelisted course fields; doctor/assistant: safe content fields on own assigned courses)
router.put('/:id', auth, isAdmin, async (req, res) => {
  try {
    const isSA = isSuperAdmin(req.user);
    if (!isSA) {
      if (req.user.permissions?.canEditCourse === false) {
        return res.status(403).json({ message: 'You do not have permission to edit courses' });
      }
      const assigned = (req.user.assignedCourses || []).map(c => (c._id || c).toString());
      if (!assigned.includes(req.params.id)) {
        return res.status(403).json({ message: 'You do not have access to this course' });
      }
    }

    const allowedFields = isSA
      ? [
          'courseCode', 'courseName', 'description', 'credits', 'instructor',
          'major', 'prerequisites', 'semester', 'year', 'schedule', 'hasPractical', 'status',
        ]
      : ['courseName', 'description', 'instructor', 'schedule', 'hasPractical', 'prerequisites'];

    const updates = pickFields(req.body, allowedFields);
    const course = await Course.findByIdAndUpdate(req.params.id, updates, { new: true });
    if (!course) return res.status(404).json({ message: 'Course not found' });
    sc.del('courses:');
    res.json(course);
  } catch (error) {
    return sendError(res, 500, 'Error updating course', error);
  }
});

// Delete course (superadmin only)
router.delete('/:id', auth, requireSuperAdmin, async (req, res) => {
  try {
    const course = await Course.findByIdAndDelete(req.params.id);
    if (!course) {
      return res.status(404).json({ message: 'Course not found' });
    }
    sc.del('courses:');
    res.json({ message: 'Course deleted successfully' });
  } catch (error) {
    return sendError(res, 500, 'Error deleting course', error);
  }
});

module.exports = router;
