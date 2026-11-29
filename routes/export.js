const express = require('express');
const router = express.Router();

const User = require('../models/User');
const Course = require('../models/Course');
const Grade = require('../models/Grade');
const Quiz = require('../models/Quiz');
const QuizAttempt = require('../models/QuizAttempt');
const Assignment = require('../models/Assignment');
const Submission = require('../models/Submission');
const { MasterSchedule } = require('../models/Schedule');
const {
  auth,
  requireStaff,
  isSuperAdmin,
  getEffectiveCourseIds,
} = require('../middleware/auth');
const { sendError } = require('../utils/errorResponse');
const { logAudit } = require('../utils/auditLogger');
const {
  getAllowedDatasets,
  filterColumns,
  toCSV,
  buildExcelBuffer,
} = require('../utils/exportHelpers');

const MAX_ROWS = 10000;

const getStanding = (cgpa) => {
  if (cgpa >= 3.4) return 'Good Standing';
  if (cgpa >= 3.0) return 'Satisfactory';
  if (cgpa >= 2.0) return 'Pass';
  if (cgpa >= 1.0) return 'Below Average';
  return 'Probation';
};

const DATASET_DEFS = {
  students: {
    key: 'students',
    icon: '🎓',
    title: 'Students & Academic Standing',
    description: 'Student roster, majors, groups, credits, CGPA & standing',
    columns: [
      { key: 'studentId', label: 'Student ID' },
      { key: 'fullName', label: 'Full Name' },
      { key: 'email', label: 'Email' },
      { key: 'major', label: 'Major' },
      { key: 'year', label: 'Year' },
      { key: 'groupSection', label: 'Group / Section' },
      { key: 'enrolledCount', label: 'Enrolled Courses' },
      { key: 'earnedCredits', label: 'Earned Credits' },
      { key: 'cgpa', label: 'CGPA' },
      { key: 'standing', label: 'Standing' },
    ],
  },
  courses: {
    key: 'courses',
    icon: '📚',
    title: 'Courses Directory',
    description: 'Course catalog, credits, enrollment counts & prerequisites',
    columns: [
      { key: 'courseCode', label: 'Code' },
      { key: 'courseName', label: 'Course Name' },
      { key: 'major', label: 'Major' },
      { key: 'year', label: 'Year' },
      { key: 'semester', label: 'Semester' },
      { key: 'credits', label: 'Credits' },
      { key: 'instructor', label: 'Instructor' },
      { key: 'hasPractical', label: 'Practical' },
      { key: 'enrolledCount', label: 'Enrolled Students' },
      { key: 'prerequisites', label: 'Prerequisites' },
      { key: 'status', label: 'Status' },
    ],
  },
  grades: {
    key: 'grades',
    icon: '📊',
    title: 'Grades & Transcripts',
    description: 'Final, practical, total scores, letter grades & GPA points',
    columns: [
      { key: 'studentId', label: 'Student ID' },
      { key: 'studentName', label: 'Student Name' },
      { key: 'major', label: 'Major' },
      { key: 'courseCode', label: 'Course Code' },
      { key: 'courseName', label: 'Course Name' },
      { key: 'semester', label: 'Semester' },
      { key: 'year', label: 'Year' },
      { key: 'finalScore', label: 'Final Score' },
      { key: 'practicalScore', label: 'Practical Score' },
      { key: 'totalScore', label: 'Total Score' },
      { key: 'grade', label: 'Letter Grade' },
      { key: 'gradePoint', label: 'Grade Point' },
      { key: 'isRetake', label: 'Retake' },
      { key: 'isFinalized', label: 'Finalized' },
    ],
  },
  quizzes: {
    key: 'quizzes',
    icon: '🛡️',
    title: 'Timed Quizzes & Anti-Cheat Logs',
    description: 'Quiz scores, status, violation counts & flagged flags',
    columns: [
      { key: 'courseCode', label: 'Course' },
      { key: 'quizTitle', label: 'Quiz Title' },
      { key: 'studentId', label: 'Student ID' },
      { key: 'studentName', label: 'Student Name' },
      { key: 'attemptNumber', label: 'Attempt #' },
      { key: 'status', label: 'Status' },
      { key: 'score', label: 'Score' },
      { key: 'maxScore', label: 'Max Score' },
      { key: 'percentage', label: 'Percentage %' },
      { key: 'violationCount', label: 'Violations' },
      { key: 'flagged', label: 'Flagged' },
      { key: 'violationTypes', label: 'Violation Events' },
      { key: 'submittedAt', label: 'Submitted At' },
    ],
  },
  assignments: {
    key: 'assignments',
    icon: '📝',
    title: 'Assignments & Submissions',
    description: 'Deadlines, submission methods, totals & graded counts',
    columns: [
      { key: 'courseCode', label: 'Course' },
      { key: 'title', label: 'Title' },
      { key: 'type', label: 'Type' },
      { key: 'submissionType', label: 'Method' },
      { key: 'semester', label: 'Semester' },
      { key: 'year', label: 'Year' },
      { key: 'totalMarks', label: 'Total Marks' },
      { key: 'deadline', label: 'Deadline' },
      { key: 'totalSubmissions', label: 'Submissions' },
      { key: 'gradedSubmissions', label: 'Graded' },
    ],
  },
  schedule: {
    key: 'schedule',
    icon: '📅',
    title: 'Master Timetable Slots',
    description: 'Weekly lectures, sections, venues, instructors & groups',
    columns: [
      { key: 'day', label: 'Day' },
      { key: 'startTime', label: 'Start' },
      { key: 'endTime', label: 'End' },
      { key: 'courseCode', label: 'Course' },
      { key: 'courseName', label: 'Course Name' },
      { key: 'type', label: 'Type' },
      { key: 'venue', label: 'Venue' },
      { key: 'staffName', label: 'Staff' },
      { key: 'group', label: 'Group' },
      { key: 'section', label: 'Section' },
    ],
  },
  staff: {
    key: 'staff',
    icon: '👥',
    title: 'Staff Directory & Permissions',
    description: 'Doctors, assistants, superadmins, assigned courses & access',
    columns: [
      { key: 'staffId', label: 'Staff ID' },
      { key: 'fullName', label: 'Full Name' },
      { key: 'email', label: 'Email' },
      { key: 'role', label: 'Role' },
      { key: 'assignedCourses', label: 'Assigned Courses' },
      { key: 'permissions', label: 'Permissions' },
    ],
  },
  full_backup: {
    key: 'full_backup',
    icon: '🗄️',
    title: 'Full Institutional Snapshot',
    description: 'Multi-sheet workbook combining Students, Courses, Grades, Quizzes & Staff',
    columns: [
      { key: 'sheet', label: 'Sheet / Domain' },
      { key: 'records', label: 'Total Records' },
      { key: 'highlights', label: 'Executive Highlights' },
    ],
  },
};

const formatFiltersSummary = (filters = {}) => {
  const parts = [];
  if (filters.major && filters.major !== 'all') parts.push(`Major: ${filters.major}`);
  if (filters.year && filters.year !== 'all') parts.push(`Year: ${filters.year}`);
  if (filters.semester && filters.semester !== 'all') parts.push(`Semester: ${filters.semester}`);
  if (filters.group && filters.group !== 'all') parts.push(`Group: ${filters.group}`);
  if (filters.status && filters.status !== 'all') parts.push(`Status: ${filters.status}`);
  if (filters.courseId && filters.courseId !== 'all') parts.push(`Course Filtered`);
  if (filters.search) parts.push(`Search: "${filters.search}"`);
  return parts.length > 0 ? parts.join(' | ') : 'All Records';
};

async function buildDataset(reqUser, dataset, filters = {}) {
  const superAdmin = isSuperAdmin(reqUser);
  const courseIds = superAdmin ? null : getEffectiveCourseIds(reqUser);
  const search = (filters.search || '').trim().toLowerCase();

  if (dataset === 'students') {
    const query = { role: 'student' };
    if (filters.major && filters.major !== 'all') query.major = filters.major;
    if (filters.year && filters.year !== 'all') query.year = Number(filters.year);
    if (filters.group && filters.group !== 'all') query.lectureGroup = Number(filters.group);
    if (filters.courseId && filters.courseId !== 'all') {
      query.enrolledCourses = filters.courseId;
    } else if (!superAdmin && !reqUser.permissions?.canViewAllStudents) {
      query.enrolledCourses = { $in: courseIds };
    }

    const students = await User.find(query)
      .select('studentId firstName lastName email major year lectureGroup section enrolledCourses')
      .limit(MAX_ROWS)
      .lean();

    const studentIds = students.map((s) => s._id);
    const finalizedGrades = studentIds.length
      ? await Grade.find({
          student: { $in: studentIds },
          'semesterGrade.isFinalized': true,
        })
          .populate('course', 'credits')
          .select('student semesterGrade.gradePoint isRetake course')
          .lean()
      : [];

    const statsByStudent = new Map();
    for (const g of finalizedGrades) {
      const sid = g.student.toString();
      if (!statsByStudent.has(sid)) statsByStudent.set(sid, { pts: 0, cr: 0 });
      const st = statsByStudent.get(sid);
      const credits = g.course?.credits || 0;
      const gp = g.semesterGrade?.gradePoint ?? 0;
      if (credits > 0) {
        st.pts += gp * credits;
        if (gp > 0 || !g.isRetake) st.cr += credits;
      }
    }

    let rows = students.map((s) => {
      const st = statsByStudent.get(s._id.toString()) || { pts: 0, cr: 0 };
      const cgpa = st.cr > 0 ? Number((st.pts / st.cr).toFixed(2)) : 0;
      return {
        studentId: s.studentId,
        fullName: `${s.firstName} ${s.lastName}`.trim(),
        email: s.email,
        major: s.major,
        year: s.year,
        groupSection: s.lectureGroup ? `G${s.lectureGroup}${s.section ? `-S${s.section}` : ''}` : '—',
        enrolledCount: (s.enrolledCourses || []).length,
        earnedCredits: st.cr,
        cgpa,
        standing: st.cr > 0 ? getStanding(cgpa) : 'No Final Grades',
      };
    });

    if (search) {
      rows = rows.filter((r) =>
        `${r.studentId} ${r.fullName} ${r.email} ${r.major}`.toLowerCase().includes(search)
      );
    }

    const withGpa = rows.filter((r) => r.earnedCredits > 0);
    const avgCgpa = withGpa.length
      ? (withGpa.reduce((a, b) => a + b.cgpa, 0) / withGpa.length).toFixed(2)
      : '0.00';

    return {
      title: DATASET_DEFS.students.title,
      columns: DATASET_DEFS.students.columns,
      rows,
      summary: [
        { label: 'Total Students', value: rows.length },
        { label: 'Students with GPA', value: withGpa.length },
        { label: 'Average CGPA', value: avgCgpa },
        { label: 'Avg Enrolled Courses', value: rows.length ? (rows.reduce((a, b) => a + b.enrolledCount, 0) / rows.length).toFixed(1) : '0.0' },
      ],
    };
  }

  if (dataset === 'courses') {
    const query = {};
    if (!superAdmin) query._id = { $in: courseIds };
    if (filters.major && filters.major !== 'all') query.major = filters.major;
    if (filters.year && filters.year !== 'all') query.year = Number(filters.year);
    if (filters.semester && filters.semester !== 'all') query.semester = filters.semester;
    if (filters.status && filters.status !== 'all') query.status = filters.status;

    const courses = await Course.find(query).sort({ year: 1, courseCode: 1 }).limit(MAX_ROWS).lean();
    let rows = courses.map((c) => ({
      courseCode: c.courseCode,
      courseName: c.courseName,
      major: c.major || 'Shared',
      year: c.year,
      semester: c.semester,
      credits: c.credits,
      instructor: c.instructor,
      hasPractical: c.hasPractical ? 'Yes' : 'No',
      enrolledCount: (c.enrolledStudents || []).length,
      prerequisites: (c.prerequisites || []).length ? c.prerequisites.join(', ') : 'None',
      status: c.status,
    }));

    if (search) {
      rows = rows.filter((r) =>
        `${r.courseCode} ${r.courseName} ${r.instructor} ${r.major}`.toLowerCase().includes(search)
      );
    }

    return {
      title: DATASET_DEFS.courses.title,
      columns: DATASET_DEFS.courses.columns,
      rows,
      summary: [
        { label: 'Total Courses', value: rows.length },
        { label: 'Active Courses', value: rows.filter((r) => r.status === 'active').length },
        { label: 'Completed Courses', value: rows.filter((r) => r.status === 'completed').length },
        { label: 'Total Seat Enrollments', value: rows.reduce((a, b) => a + b.enrolledCount, 0) },
      ],
    };
  }

  if (dataset === 'grades') {
    const query = {};
    if (filters.semester && filters.semester !== 'all') query.semester = filters.semester;
    if (filters.year && filters.year !== 'all') query.year = Number(filters.year);
    if (filters.courseId && filters.courseId !== 'all') {
      if (!superAdmin && !courseIds.some((id) => id.toString() === filters.courseId)) {
        return { title: DATASET_DEFS.grades.title, columns: DATASET_DEFS.grades.columns, rows: [], summary: [] };
      }
      query.course = filters.courseId;
    } else if (!superAdmin) {
      query.course = { $in: courseIds };
    }

    const grades = await Grade.find(query)
      .populate('student', 'studentId firstName lastName major')
      .populate('course', 'courseCode courseName')
      .limit(MAX_ROWS)
      .lean();

    let rows = grades
      .filter((g) => g.student && g.course)
      .filter((g) => !filters.major || filters.major === 'all' || g.student.major === filters.major)
      .map((g) => {
        const sg = g.semesterGrade || {};
        return {
          studentId: g.student.studentId,
          studentName: `${g.student.firstName} ${g.student.lastName}`.trim(),
          major: g.student.major,
          courseCode: g.course.courseCode,
          courseName: g.course.courseName,
          semester: g.semester,
          year: g.year,
          finalScore: sg.finalScore ?? '—',
          practicalScore: g.hasPractical ? (sg.practicalScore ?? '—') : 'N/A',
          totalScore: sg.totalScore ?? '—',
          grade: sg.grade || 'Pending',
          gradePoint: sg.gradePoint ?? '—',
          isRetake: g.isRetake ? 'Yes' : 'No',
          isFinalized: sg.isFinalized ? 'Yes' : 'No',
        };
      });

    if (search) {
      rows = rows.filter((r) =>
        `${r.studentId} ${r.studentName} ${r.courseCode} ${r.courseName}`.toLowerCase().includes(search)
      );
    }

    const finalized = rows.filter((r) => r.isFinalized === 'Yes' && typeof r.gradePoint === 'number');
    const passCount = finalized.filter((r) => r.gradePoint >= 1.0).length;

    return {
      title: DATASET_DEFS.grades.title,
      columns: DATASET_DEFS.grades.columns,
      rows,
      summary: [
        { label: 'Total Grade Records', value: rows.length },
        { label: 'Finalized Grades', value: finalized.length },
        { label: 'Average GPA Point', value: finalized.length ? (finalized.reduce((a, b) => a + b.gradePoint, 0) / finalized.length).toFixed(2) : '0.00' },
        { label: 'Pass Rate', value: finalized.length ? `${((passCount / finalized.length) * 100).toFixed(1)}%` : '0%' },
      ],
    };
  }

  if (dataset === 'quizzes') {
    const query = {};
    if (filters.status && filters.status !== 'all') query.status = filters.status;
    if (filters.courseId && filters.courseId !== 'all') {
      if (!superAdmin && !courseIds.some((id) => id.toString() === filters.courseId)) {
        return { title: DATASET_DEFS.quizzes.title, columns: DATASET_DEFS.quizzes.columns, rows: [], summary: [] };
      }
      query.course = filters.courseId;
    } else if (!superAdmin) {
      query.course = { $in: courseIds };
    }

    const attempts = await QuizAttempt.find(query)
      .populate('quiz', 'title')
      .populate('course', 'courseCode')
      .populate('student', 'studentId firstName lastName')
      .sort({ createdAt: -1 })
      .limit(MAX_ROWS)
      .lean();

    let rows = attempts.map((a) => ({
      courseCode: a.course?.courseCode || '—',
      quizTitle: a.quiz?.title || '—',
      studentId: a.student?.studentId || '—',
      studentName: a.student ? `${a.student.firstName} ${a.student.lastName}`.trim() : '—',
      attemptNumber: a.attemptNumber,
      status: a.status,
      score: a.score ?? '—',
      maxScore: a.maxScore ?? 0,
      percentage: a.percentage != null ? Number(a.percentage.toFixed(1)) : '—',
      violationCount: a.violationCount || 0,
      flagged: a.flagged ? 'YES' : 'No',
      violationTypes: (a.violations || []).map((v) => v.type).filter(Boolean).join(', ') || 'None',
      submittedAt: a.submittedAt ? new Date(a.submittedAt).toISOString().slice(0, 16).replace('T', ' ') : 'In Progress',
    }));

    if (search) {
      rows = rows.filter((r) =>
        `${r.courseCode} ${r.quizTitle} ${r.studentId} ${r.studentName}`.toLowerCase().includes(search)
      );
    }

    const flaggedCount = rows.filter((r) => r.flagged === 'YES').length;
    const totalViolations = rows.reduce((a, b) => a + (b.violationCount || 0), 0);

    return {
      title: DATASET_DEFS.quizzes.title,
      columns: DATASET_DEFS.quizzes.columns,
      rows,
      summary: [
        { label: 'Quiz Attempts', value: rows.length },
        { label: 'Flagged Attempts', value: flaggedCount },
        { label: 'Total Violations', value: totalViolations },
        { label: 'Submitted Attempts', value: rows.filter((r) => r.status !== 'in_progress').length },
      ],
    };
  }

  if (dataset === 'assignments') {
    const query = {};
    if (filters.semester && filters.semester !== 'all') query.semester = filters.semester;
    if (filters.year && filters.year !== 'all') query.year = Number(filters.year);
    if (filters.courseId && filters.courseId !== 'all') {
      if (!superAdmin && !courseIds.some((id) => id.toString() === filters.courseId)) {
        return { title: DATASET_DEFS.assignments.title, columns: DATASET_DEFS.assignments.columns, rows: [], summary: [] };
      }
      query.course = filters.courseId;
    } else if (!superAdmin) {
      query.course = { $in: courseIds };
    }

    const assigns = await Assignment.find(query)
      .populate('course', 'courseCode')
      .sort({ deadline: -1 })
      .limit(MAX_ROWS)
      .lean();

    const assignIds = assigns.map((a) => a._id);
    const subCounts = assignIds.length
      ? await Submission.aggregate([
          { $match: { assignment: { $in: assignIds } } },
          {
            $group: {
              _id: '$assignment',
              total: { $sum: 1 },
              graded: { $sum: { $cond: [{ $eq: ['$status', 'graded'] }, 1, 0] } },
            },
          },
        ])
      : [];
    const subMap = new Map(subCounts.map((s) => [s._id.toString(), s]));

    let rows = assigns.map((a) => {
      const sc = subMap.get(a._id.toString()) || { total: 0, graded: 0 };
      return {
        courseCode: a.course?.courseCode || '—',
        title: a.title,
        type: a.isAnnouncement ? `Announcement (${a.examType})` : 'Assignment',
        submissionType: a.submissionType,
        semester: a.semester,
        year: a.year,
        totalMarks: a.totalMarks,
        deadline: a.deadline ? new Date(a.deadline).toISOString().slice(0, 10) : '—',
        totalSubmissions: sc.total,
        gradedSubmissions: sc.graded,
      };
    });

    if (search) {
      rows = rows.filter((r) => `${r.courseCode} ${r.title}`.toLowerCase().includes(search));
    }

    return {
      title: DATASET_DEFS.assignments.title,
      columns: DATASET_DEFS.assignments.columns,
      rows,
      summary: [
        { label: 'Total Items', value: rows.length },
        { label: 'File Upload Tasks', value: rows.filter((r) => r.submissionType === 'upload').length },
        { label: 'Total Submissions', value: rows.reduce((a, b) => a + b.totalSubmissions, 0) },
        { label: 'Graded Submissions', value: rows.reduce((a, b) => a + b.gradedSubmissions, 0) },
      ],
    };
  }

  if (dataset === 'schedule') {
    const master = await MasterSchedule.findOne().sort({ generatedAt: -1 }).lean();
    let slots = master?.slots || [];
    if (!superAdmin) {
      const myCourseIds = new Set(courseIds.map((id) => id.toString()));
      const myId = reqUser._id.toString();
      slots = slots.filter((s) => s.staffId === myId || (s.courseId && myCourseIds.has(s.courseId.toString())));
    }
    if (filters.group && filters.group !== 'all') {
      slots = slots.filter((s) => String(s.group) === String(filters.group));
    }
    if (filters.courseId && filters.courseId !== 'all') {
      slots = slots.filter((s) => s.courseId && s.courseId.toString() === String(filters.courseId));
    }

    let rows = slots.slice(0, MAX_ROWS).map((s) => ({
      day: s.day,
      startTime: s.startTime,
      endTime: s.endTime,
      courseCode: s.courseCode || '—',
      courseName: s.courseName || '—',
      type: s.type,
      venue: s.venue || '—',
      staffName: s.staffName || '—',
      group: s.group ?? '—',
      section: s.type === 'lecture' ? 'All' : (s.section ?? '—'),
    }));

    if (search) {
      rows = rows.filter((r) =>
        `${r.day} ${r.courseCode} ${r.courseName} ${r.venue} ${r.staffName}`.toLowerCase().includes(search)
      );
    }

    return {
      title: DATASET_DEFS.schedule.title,
      columns: DATASET_DEFS.schedule.columns,
      rows,
      summary: [
        { label: 'Timetable Slots', value: rows.length },
        { label: 'Lectures', value: rows.filter((r) => r.type === 'lecture').length },
        { label: 'Sections / Labs', value: rows.filter((r) => r.type !== 'lecture').length },
        { label: 'Active Venues', value: new Set(rows.map((r) => r.venue).filter((v) => v !== '—')).size },
      ],
    };
  }

  if (dataset === 'staff') {
    const staffUsers = await User.find({
      role: { $in: ['superadmin', 'admin', 'doctor', 'assistant'] },
    })
      .populate('assignedCourses', 'courseCode')
      .populate('extraCourses', 'courseCode')
      .select('studentId firstName lastName email role assignedCourses extraCourses permissions')
      .limit(MAX_ROWS)
      .lean();

    let rows = staffUsers.map((u) => {
      const codes = new Set([
        ...(u.assignedCourses || []).map((c) => c.courseCode),
        ...(u.extraCourses || []).map((c) => c.courseCode),
      ]);
      const perms = u.role === 'superadmin' || u.role === 'admin'
        ? 'Full Access'
        : Object.entries(u.permissions || {})
            .filter(([, enabled]) => enabled)
            .map(([k]) => k.replace(/^can/, ''))
            .join(', ') || 'Default';
      return {
        staffId: u.studentId,
        fullName: `${u.firstName} ${u.lastName}`.trim(),
        email: u.email,
        role: u.role,
        assignedCourses: codes.size ? [...codes].join(', ') : (u.role === 'superadmin' ? 'All' : 'None'),
        permissions: perms,
      };
    });

    if (search) {
      rows = rows.filter((r) =>
        `${r.staffId} ${r.fullName} ${r.email} ${r.role}`.toLowerCase().includes(search)
      );
    }

    return {
      title: DATASET_DEFS.staff.title,
      columns: DATASET_DEFS.staff.columns,
      rows,
      summary: [
        { label: 'Total Staff', value: rows.length },
        { label: 'Doctors', value: rows.filter((r) => r.role === 'doctor').length },
        { label: 'Assistants', value: rows.filter((r) => r.role === 'assistant').length },
        { label: 'Super Admins', value: rows.filter((r) => r.role === 'superadmin' || r.role === 'admin').length },
      ],
    };
  }

  // full_backup (SuperAdmin only)
  const [stuData, crsData, grdData, qzData, staffData] = await Promise.all([
    buildDataset(reqUser, 'students', filters),
    buildDataset(reqUser, 'courses', filters),
    buildDataset(reqUser, 'grades', filters),
    buildDataset(reqUser, 'quizzes', filters),
    buildDataset(reqUser, 'staff', filters),
  ]);

  const rows = [
    { sheet: 'Students', records: stuData.rows.length, highlights: `Avg CGPA: ${stuData.summary[2]?.value || '0.00'}` },
    { sheet: 'Courses', records: crsData.rows.length, highlights: `Active: ${crsData.summary[1]?.value || 0}` },
    { sheet: 'Grades', records: grdData.rows.length, highlights: `Pass Rate: ${grdData.summary[3]?.value || '0%'}` },
    { sheet: 'Quizzes_AntiCheat', records: qzData.rows.length, highlights: `Flagged: ${qzData.summary[1]?.value || 0}` },
    { sheet: 'Staff', records: staffData.rows.length, highlights: `Doctors: ${staffData.summary[1]?.value || 0}` },
  ];

  return {
    title: DATASET_DEFS.full_backup.title,
    columns: DATASET_DEFS.full_backup.columns,
    rows,
    summary: [
      { label: 'Total Students', value: stuData.rows.length },
      { label: 'Total Courses', value: crsData.rows.length },
      { label: 'Total Grade Records', value: grdData.rows.length },
      { label: 'Quiz Attempts Logged', value: qzData.rows.length },
    ],
    sheets: [
      { name: 'Students', title: stuData.title, columns: stuData.columns, rows: stuData.rows },
      { name: 'Courses', title: crsData.title, columns: crsData.columns, rows: crsData.rows },
      { name: 'Grades', title: grdData.title, columns: grdData.columns, rows: grdData.rows },
      { name: 'Quizzes_AntiCheat', title: qzData.title, columns: qzData.columns, rows: qzData.rows },
      { name: 'Staff', title: staffData.title, columns: staffData.columns, rows: staffData.rows },
    ],
  };
}

// GET /api/export/meta — dataset catalog + live counts + filter options
router.get('/meta', auth, requireStaff, async (req, res) => {
  try {
    const allowed = getAllowedDatasets(req.user.role);
    const superAdmin = isSuperAdmin(req.user);
    const courseIds = superAdmin ? null : getEffectiveCourseIds(req.user);

    const courseFilter = superAdmin ? {} : { _id: { $in: courseIds } };
    const studentFilter = superAdmin || req.user.permissions?.canViewAllStudents
      ? { role: 'student' }
      : { role: 'student', enrolledCourses: { $in: courseIds } };

    const [
      coursesList,
      majorsRaw,
      studentCount,
      gradeCount,
      quizAttemptCount,
      assignmentCount,
      masterSched,
      staffCount,
    ] = await Promise.all([
      Course.find(courseFilter).select('_id courseCode courseName semester year').sort({ courseCode: 1 }).lean(),
      User.distinct('major', { role: 'student' }),
      User.countDocuments(studentFilter),
      Grade.countDocuments(superAdmin ? {} : { course: { $in: courseIds } }),
      QuizAttempt.countDocuments(superAdmin ? {} : { course: { $in: courseIds } }),
      Assignment.countDocuments(superAdmin ? {} : { course: { $in: courseIds } }),
      MasterSchedule.findOne().sort({ generatedAt: -1 }).select('slots').lean(),
      superAdmin ? User.countDocuments({ role: { $in: ['superadmin', 'admin', 'doctor', 'assistant'] } }) : Promise.resolve(0),
    ]);

    const myId = req.user._id.toString();
    const myCourseSet = new Set((courseIds || []).map((id) => id.toString()));
    const schedSlots = masterSched?.slots || [];
    const schedCount = superAdmin
      ? schedSlots.length
      : schedSlots.filter((s) => s.staffId === myId || (s.courseId && myCourseSet.has(s.courseId.toString()))).length;

    const counts = {
      students: studentCount,
      courses: coursesList.length,
      grades: gradeCount,
      quizzes: quizAttemptCount,
      assignments: assignmentCount,
      schedule: schedCount,
      staff: staffCount,
      full_backup: studentCount + coursesList.length + gradeCount + quizAttemptCount + staffCount,
    };

    const datasets = allowed.map((key) => ({
      ...DATASET_DEFS[key],
      count: counts[key] ?? 0,
    }));

    const years = [...new Set(coursesList.map((c) => c.year).filter(Boolean))].sort((a, b) => a - b);

    res.json({
      datasets,
      filters: {
        majors: majorsRaw.filter(Boolean).sort(),
        years: years.length ? years : [1, 2, 3, 4],
        semesters: ['Fall', 'Spring', 'Summer'],
        courses: coursesList.map((c) => ({ _id: c._id, courseCode: c.courseCode, courseName: c.courseName })),
      },
    });
  } catch (err) {
    return sendError(res, 500, 'Failed to load export metadata', err);
  }
});

// Shared RBAC validator
const validateDatasetAccess = (req, res) => {
  const dataset = String(req.query.dataset || '').trim();
  if (!DATASET_DEFS[dataset]) {
    res.status(400).json({ message: 'Invalid export dataset' });
    return null;
  }
  const allowed = getAllowedDatasets(req.user.role);
  if (!allowed.includes(dataset)) {
    res.status(403).json({ message: 'You do not have permission to export this dataset' });
    return null;
  }
  return dataset;
};

// GET /api/export/preview
router.get('/preview', auth, requireStaff, async (req, res) => {
  try {
    const dataset = validateDatasetAccess(req, res);
    if (!dataset) return;

    const limit = Math.min(200, Math.max(1, Number(req.query.limit || 50)));
    const selectedCols = req.query.columns ? String(req.query.columns).split(',') : [];
    const result = await buildDataset(req.user, dataset, req.query);
    const activeColumns = filterColumns(result.columns, selectedCols);

    res.json({
      dataset,
      title: result.title,
      columns: result.columns,
      activeColumns,
      summary: result.summary,
      rows: result.rows.slice(0, limit),
      totalCount: result.rows.length,
      generatedAt: new Date().toISOString(),
      generatedBy: `${req.user.firstName} ${req.user.lastName} (${req.user.role})`,
      filtersSummary: formatFiltersSummary(req.query),
    });
  } catch (err) {
    return sendError(res, 500, 'Failed to generate export preview', err);
  }
});

// GET /api/export/data — full payload for Executive PDF generation
router.get('/data', auth, requireStaff, async (req, res) => {
  try {
    const dataset = validateDatasetAccess(req, res);
    if (!dataset) return;

    const selectedCols = req.query.columns ? String(req.query.columns).split(',') : [];
    const result = await buildDataset(req.user, dataset, req.query);
    const activeColumns = dataset === 'full_backup'
      ? result.columns
      : filterColumns(result.columns, selectedCols);

    res.json({
      dataset,
      title: result.title,
      columns: activeColumns,
      rows: result.rows,
      sheets: result.sheets || null,
      summary: result.summary,
      totalCount: result.rows.length,
      generatedAt: new Date().toISOString(),
      generatedBy: `${req.user.firstName} ${req.user.lastName} (${req.user.role})`,
      filtersSummary: formatFiltersSummary(req.query),
    });
  } catch (err) {
    return sendError(res, 500, 'Failed to fetch export data', err);
  }
});

// GET /api/export/download — xlsx | csv | json
router.get('/download', auth, requireStaff, async (req, res) => {
  try {
    const dataset = validateDatasetAccess(req, res);
    if (!dataset) return;

    const format = String(req.query.format || 'xlsx').toLowerCase();
    if (!['xlsx', 'csv', 'json'].includes(format)) {
      return res.status(400).json({ message: 'Unsupported export format (use xlsx, csv, or json)' });
    }

    const selectedCols = req.query.columns ? String(req.query.columns).split(',') : [];
    const result = await buildDataset(req.user, dataset, req.query);
    const activeColumns = dataset === 'full_backup'
      ? result.columns
      : filterColumns(result.columns, selectedCols);

    const dateStr = new Date().toISOString().slice(0, 10);
    const filename = `HNU_${dataset}_${dateStr}.${format}`;
    const generatedAt = new Date().toISOString();
    const generatedBy = `${req.user.firstName} ${req.user.lastName} (${req.user.role})`;
    const filtersSummary = formatFiltersSummary(req.query);

    res.set('Access-Control-Expose-Headers', 'Content-Disposition');
    res.set('Content-Disposition', `attachment; filename="${filename}"`);
    logAudit(req, { action: 'export.download', targetType: dataset, details: { format, rowCount: result.rows.length } });

    if (format === 'json') {
      const payload = dataset === 'full_backup'
        ? {
            portal: 'HNU University Portal',
            dataset,
            title: result.title,
            generatedAt,
            generatedBy,
            filtersSummary,
            summary: result.summary,
            sheets: result.sheets,
          }
        : {
            portal: 'HNU University Portal',
            dataset,
            title: result.title,
            generatedAt,
            generatedBy,
            filtersSummary,
            totalCount: result.rows.length,
            summary: result.summary,
            columns: activeColumns,
            rows: result.rows.map((r) => {
              const obj = {};
              activeColumns.forEach((c) => { obj[c.key] = r[c.key]; });
              return obj;
            }),
          };
      res.set('Content-Type', 'application/json; charset=utf-8');
      return res.send(JSON.stringify(payload, null, 2));
    }

    if (format === 'csv') {
      const csvString = toCSV(activeColumns, result.rows);
      res.set('Content-Type', 'text/csv; charset=utf-8');
      return res.send(Buffer.from(csvString, 'utf8'));
    }

    const sheets = dataset === 'full_backup' && result.sheets
      ? result.sheets
      : [{ name: dataset, title: result.title, columns: activeColumns, rows: result.rows }];

    const buffer = await buildExcelBuffer({
      title: result.title,
      generatedAt,
      generatedBy,
      filtersSummary,
      summary: result.summary,
      sheets,
      isRTL: req.query.lang === 'ar',
    });

    res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    return res.send(buffer);
  } catch (err) {
    return sendError(res, 500, 'Failed to download export', err);
  }
});

module.exports = router;
