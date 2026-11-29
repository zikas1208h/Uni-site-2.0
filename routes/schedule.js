const express = require('express');
const router  = express.Router();
const mongoose = require('mongoose');
const { Schedule, MasterSchedule } = require('../models/Schedule');
const ScheduleConfig = require('../models/ScheduleConfig');
const Course         = require('../models/Course');
const User           = require('../models/User');
const { auth, isAdmin, requireSuperAdmin, isAnyAdmin, isSuperAdmin, getEffectiveCourseIds } = require('../middleware/auth');
const { sendError } = require('../utils/errorResponse');
const {
  generateMasterSchedule,
  generateSchedule,
  buildTimeSlots,
  DEFAULT_VENUES,
  DEFAULT_WORKING_DAYS,
  toTime,
} = require('../utils/scheduleGenerator');
const sc = require('../utils/serverCache');

const SCHED_MASTER_KEY  = 'schedule:master';
const SCHED_VENUES_KEY  = 'schedule:venues';
const schedStaffKey = (id) => `schedule:staff:${id}`;
const invalidateScheduleCache = () => {
  sc.del(SCHED_MASTER_KEY);
  sc.del(SCHED_VENUES_KEY);
  sc.del('schedule:staff:');
  sc.del('schedule:student:');
};

const getOrCreateConfig = async () => {
  let cfg = await ScheduleConfig.findOne();
  if (!cfg) cfg = await ScheduleConfig.create({});
  return cfg;
};

// ══════════════════════════════════════════════════════════════════════════════
// CONFIG
// ══════════════════════════════════════════════════════════════════════════════
router.get('/config', auth, isAdmin, async (req, res) => {
  try { res.json(await getOrCreateConfig()); }
  catch (e) { return sendError(res, 500, 'An error occurred', e); }
});

router.put('/config', auth, requireSuperAdmin, async (req, res) => {
  try {
    let cfg = await ScheduleConfig.findOne();
    const fields = [
      'workingDays', 'dayStartTime', 'dayEndTime', 'breakBetweenSlots',
      'lectureDuration', 'sectionDuration', 'labDuration', 'maxLecturesPerDay',
      'maxSectionsPerDay', 'maxSlotsPerStudentPerDay', 'rooms', 'semester', 'year',
    ];
    if (!cfg) {
      cfg = new ScheduleConfig(req.body);
    } else {
      fields.forEach(f => { if (req.body[f] !== undefined) cfg[f] = req.body[f]; });
      cfg.version = (cfg.version || 1) + 1;
    }
    await cfg.save();
    invalidateScheduleCache();
    res.json(cfg);
  } catch (e) { return sendError(res, 500, 'An error occurred', e); }
});

// ══════════════════════════════════════════════════════════════════════════════
// COURSE STAFF ASSIGNMENT
// ══════════════════════════════════════════════════════════════════════════════
router.get('/course-staff', auth, isAdmin, async (req, res) => {
  try {
    const courses = await Course.find()
      .populate('scheduleDoctors',    'firstName lastName email role')
      .populate('scheduleAssistants', 'firstName lastName email role')
      .lean();
    res.json(courses);
  } catch (e) { return sendError(res, 500, 'An error occurred', e); }
});

router.put('/course-staff/:courseId', auth, requireSuperAdmin, async (req, res) => {
  try {
    const { doctors, assistants } = req.body;
    const update = {};
    if (doctors    !== undefined) update.scheduleDoctors    = doctors;
    if (assistants !== undefined) update.scheduleAssistants = assistants;
    const course = await Course.findByIdAndUpdate(req.params.courseId, update, { new: true })
      .populate('scheduleDoctors',    'firstName lastName email role')
      .populate('scheduleAssistants', 'firstName lastName email role');
    if (!course) return res.status(404).json({ message: 'Course not found' });
    res.json(course);
  } catch (e) { return sendError(res, 500, 'An error occurred', e); }
});

// ══════════════════════════════════════════════════════════════════════════════
// MASTER SCHEDULE GENERATION (superadmin)
// ══════════════════════════════════════════════════════════════════════════════
router.post('/generate-master', auth, requireSuperAdmin, async (req, res) => {
  try {
    const cfg = await getOrCreateConfig();

    const { filterYear, filterSemester } = req.body || {};
    const courseQuery = { status: 'active' };
    if (filterYear     !== undefined && filterYear     !== null && filterYear     !== '')
      courseQuery.year     = Number(filterYear);
    if (filterSemester !== undefined && filterSemester !== null && filterSemester !== '')
      courseQuery.semester = filterSemester;

    const allCourses = await Course.find(courseQuery)
      .populate('scheduleDoctors',    '_id firstName lastName')
      .populate('scheduleAssistants', '_id firstName lastName')
      .lean();

    const courses = allCourses
      .filter(c => (c.scheduleDoctors?.length > 0) || (c.scheduleAssistants?.length > 0))
      .map(c => ({
        _id:        c._id,
        year:       c.year,
        courseCode: c.courseCode,
        courseName: c.courseName,
        doctors:    c.scheduleDoctors    || [],
        assistants: c.scheduleAssistants || [],
      }));

    if (!courses.length) {
      const scope = filterYear ? ` for Year ${filterYear}${filterSemester ? ` / ${filterSemester}` : ''}` : '';
      return res.status(400).json({
        message: `No active courses with staff assigned found${scope}. Please assign staff to courses first.`,
      });
    }

    const { slots, warnings } = generateMasterSchedule(courses, cfg);

    const storedSemester = filterSemester || cfg.semester;
    const storedYear     = filterYear     ? Number(filterYear) : cfg.year;

    const master = await MasterSchedule.findOneAndUpdate(
      { semester: storedSemester, year: storedYear },
      { semester: storedSemester, year: storedYear, slots, warnings, configVersion: cfg.version, generatedAt: new Date() },
      { upsert: true, new: true }
    );

    const scope = filterYear
      ? ` (Year ${filterYear}${filterSemester ? ` · ${filterSemester}` : ''} — ${courses.length} courses)`
      : ` (${courses.length} courses)`;

    invalidateScheduleCache();

    res.json({
      message: `Master schedule generated${scope}: ${slots.length} slots, ${warnings.length} warnings.`,
      master,
      warnings,
      coursesIncluded: courses.length,
      filterApplied: { year: filterYear || null, semester: filterSemester || null },
    });
  } catch (e) { return sendError(res, 500, 'An error occurred', e); }
});

router.get('/master', auth, isAdmin, async (req, res) => {
  try {
    const master = await sc.getOrSet(SCHED_MASTER_KEY, async () => {
      return await MasterSchedule.findOne().sort({ generatedAt: -1 }).lean();
    }, sc.TTL.SCHEDULE);
    if (!master) return res.status(404).json({ message: 'No master schedule generated yet.' });
    res.json(master);
  } catch (e) { return sendError(res, 500, 'An error occurred', e); }
});

router.delete('/master', auth, requireSuperAdmin, async (req, res) => {
  try {
    const deleted = await MasterSchedule.findOneAndDelete({}, { sort: { generatedAt: -1 } });
    if (!deleted) return res.status(404).json({ message: 'No master schedule found to delete.' });
    await Schedule.deleteMany({});
    invalidateScheduleCache();
    res.json({ message: `Master schedule (${deleted.semester} ${deleted.year}) deleted. All student schedules cleared.` });
  } catch (e) { return sendError(res, 500, 'An error occurred', e); }
});

router.get('/venues', auth, isAdmin, async (req, res) => {
  try {
    const cached = sc._cache.get(SCHED_VENUES_KEY);
    if (cached !== undefined) return res.json(cached);

    const [master, cfg] = await Promise.all([
      MasterSchedule.findOne().sort({ generatedAt: -1 }).lean(),
      getOrCreateConfig(),
    ]);

    const TIME_SLOTS = buildTimeSlots(
      cfg?.dayStartTime || '08:00',
      cfg?.dayEndTime   || '18:00',
      cfg?.lectureDuration || 120,
      cfg?.breakBetweenSlots || 0
    ).map(s => ({ start: toTime(s.start), end: toTime(s.end) }));

    const DAYS = (Array.isArray(cfg?.workingDays) && cfg.workingDays.length > 0)
      ? cfg.workingDays
      : DEFAULT_WORKING_DAYS;

    const ALL_VENUES = (Array.isArray(cfg?.rooms) && cfg.rooms.length > 0)
      ? cfg.rooms.map(r => ({ name: r.name, type: r.type || 'room' }))
      : DEFAULT_VENUES;

    const occupied = new Set();
    const slotInfo = {};
    (master?.slots || []).forEach(s => {
      const key = `${s.venue}|${s.day}|${s.startTime}`;
      occupied.add(key);
      slotInfo[key] = { courseCode: s.courseCode, courseName: s.courseName, type: s.type, staffName: s.staffName };
    });

    const venues = ALL_VENUES.map(v => {
      const days = {};
      DAYS.forEach(day => {
        days[day] = TIME_SLOTS.map(ts => {
          const key = `${v.name}|${day}|${ts.start}`;
          const busy = occupied.has(key);
          return {
            start: ts.start,
            end:   ts.end,
            free:  !busy,
            ...(busy ? slotInfo[key] : {}),
          };
        });
      });
      return { name: v.name, type: v.type, days };
    });

    const payload = { venues, generatedAt: master?.generatedAt || null };
    sc._cache.set(SCHED_VENUES_KEY, payload, sc.TTL.SCHEDULE);
    res.json(payload);
  } catch (e) { return sendError(res, 500, 'An error occurred', e); }
});

// ══════════════════════════════════════════════════════════════════════════════
// PER-STUDENT SCHEDULE (generated from master)
// ══════════════════════════════════════════════════════════════════════════════
router.post('/generate/me', auth, async (req, res) => {
  try {
    const master = await MasterSchedule.findOne().sort({ generatedAt: -1 }).lean();
    if (!master) return res.status(400).json({ message: 'Master schedule not generated yet. Ask admin to generate it first.' });

    const student = await User.findById(req.userId)
      .populate('enrolledCourses', 'courseCode courseName _id').lean();
    if (!student) return res.status(404).json({ message: 'Student not found' });
    if (!student.lectureGroup || !student.section)
      return res.status(400).json({ message: 'Your group and section are not set. Please contact admin.' });

    const slots = generateSchedule(student, student.enrolledCourses || [], { _masterSlots: master.slots });
    const schedule = await Schedule.findOneAndUpdate(
      { student: req.userId },
      { student: req.userId, semester: master.semester, year: master.year, slots, generatedAt: new Date() },
      { upsert: true, new: true }
    );
    sc.del(`schedule:student:${req.userId.toString()}`);
    res.json(schedule);
  } catch (e) { return sendError(res, 500, 'An error occurred', e); }
});

router.post('/generate/:studentId', auth, isAdmin, async (req, res) => {
  try {
    const master = await MasterSchedule.findOne().sort({ generatedAt: -1 }).lean();
    if (!master) return res.status(400).json({ message: 'Master schedule not generated yet.' });

    const student = await User.findById(req.params.studentId)
      .populate('enrolledCourses', 'courseCode courseName _id').lean();
    if (!student) return res.status(404).json({ message: 'Student not found' });

    const slots = generateSchedule(student, student.enrolledCourses || [], { _masterSlots: master.slots });
    const schedule = await Schedule.findOneAndUpdate(
      { student: req.params.studentId },
      { student: req.params.studentId, semester: master.semester, year: master.year, slots, generatedAt: new Date() },
      { upsert: true, new: true }
    );
    sc.del(`schedule:student:${req.params.studentId}`);
    res.json(schedule);
  } catch (e) { return sendError(res, 500, 'An error occurred', e); }
});

// POST /schedule/generate-all — bulk generate for all students using bulkWrite
router.post('/generate-all', auth, requireSuperAdmin, async (req, res) => {
  try {
    const master = await MasterSchedule.findOne().sort({ generatedAt: -1 }).lean();
    if (!master) return res.status(400).json({ message: 'Generate the master schedule first.' });

    const students = await User.find({ role: 'student' })
      .populate('enrolledCourses', 'courseCode courseName _id').lean();

    const now = new Date();
    const ops = [];
    for (const student of students) {
      if (!student.enrolledCourses?.length || !student.lectureGroup || !student.section) continue;
      const slots = generateSchedule(student, student.enrolledCourses, { _masterSlots: master.slots });
      ops.push({
        updateOne: {
          filter: { student: student._id },
          update: {
            $set: {
              student: student._id,
              semester: master.semester,
              year: master.year,
              slots,
              generatedAt: now,
            },
          },
          upsert: true,
        },
      });
    }

    if (ops.length > 0) await Schedule.bulkWrite(ops);
    sc.del('schedule:student:');
    res.json({ message: `Schedules generated for ${ops.length} students.`, generated: ops.length });
  } catch (e) { return sendError(res, 500, 'An error occurred', e); }
});

// GET /schedule/group/:group/:section
router.get('/group/:group/:section', auth, isAdmin, async (req, res) => {
  try {
    const master = await MasterSchedule.findOne().sort({ generatedAt: -1 }).lean();
    if (!master) return res.status(404).json({ message: 'No master schedule found.' });

    const group   = Number(req.params.group);
    const section = Number(req.params.section);

    const slots = (master.slots || []).filter(s =>
      s.group === group &&
      (s.type === 'lecture' || (s.type === 'section' && s.section === section))
    );

    res.json({ group, section, slots, semester: master.semester, year: master.year, totalSlots: slots.length });
  } catch (e) { return sendError(res, 500, 'An error occurred', e); }
});

// POST /schedule/force-group/:group/:section — push group schedule using bulkWrite
router.post('/force-group/:group/:section', auth, requireSuperAdmin, async (req, res) => {
  try {
    const master = await MasterSchedule.findOne().sort({ generatedAt: -1 }).lean();
    if (!master) return res.status(400).json({ message: 'Generate the master schedule first.' });

    const group   = Number(req.params.group);
    const section = Number(req.params.section);

    const groupSlots = (master.slots || []).filter(s =>
      s.group === group &&
      (s.type === 'lecture' || (s.type === 'section' && s.section === section))
    );

    const students = await User.find({ role: 'student', lectureGroup: group, section }).select('_id').lean();
    if (!students.length)
      return res.status(404).json({ message: `No students found in Group ${group} Section ${section}.` });

    const now = new Date();
    const ops = students.map(student => ({
      updateOne: {
        filter: { student: student._id },
        update: {
          $set: {
            student: student._id,
            semester: master.semester,
            year: master.year,
            slots: groupSlots,
            generatedAt: now,
          },
        },
        upsert: true,
      },
    }));

    await Schedule.bulkWrite(ops);
    sc.del('schedule:student:');

    res.json({
      message: `Schedule forced on ${students.length} student(s) in Group ${group} Section ${section}.`,
      pushed: students.length,
      group,
      section,
      slotsPerStudent: groupSlots.length,
    });
  } catch (e) { return sendError(res, 500, 'An error occurred', e); }
});

// ══════════════════════════════════════════════════════════════════════════════
// STAFF PERSONAL SCHEDULES
// ══════════════════════════════════════════════════════════════════════════════
router.get('/staff-list', auth, isAdmin, async (req, res) => {
  try {
    const master = await MasterSchedule.findOne().sort({ generatedAt: -1 }).lean();
    const slotCounts = {};
    (master?.slots || []).forEach(s => {
      if (s.staffId) {
        const id = String(s.staffId);
        slotCounts[id] = (slotCounts[id] || 0) + 1;
      }
    });
    const staff = await User.find({ role: { $in: ['doctor', 'assistant'] } })
      .select('_id firstName lastName role email').lean();
    const result = staff.map(s => ({
      _id:       s._id,
      name:      `${s.firstName} ${s.lastName}`,
      role:      s.role,
      email:     s.email,
      slotCount: slotCounts[String(s._id)] || 0,
    }));
    res.json(result);
  } catch (e) { return sendError(res, 500, 'An error occurred', e); }
});

router.get('/staff/me', auth, async (req, res) => {
  try {
    if (!isAnyAdmin(req.user)) {
      return res.status(403).json({ message: 'Staff access required' });
    }
    const myId = String(req.userId);
    const result = await sc.getOrSet(schedStaffKey(myId), async () => {
      const master = await MasterSchedule.findOne().sort({ generatedAt: -1 }).lean();
      if (!master) return null;
      const slots = (master.slots || []).filter(s => String(s.staffId) === myId);
      return { slots, semester: master.semester, year: master.year, totalSlots: slots.length, generatedAt: master.generatedAt };
    }, sc.TTL.SCHEDULE);
    if (!result) return res.status(404).json({ message: 'No master schedule generated yet.' });
    res.json(result);
  } catch (e) { return sendError(res, 500, 'An error occurred', e); }
});

router.get('/staff/:staffId', auth, isAdmin, async (req, res) => {
  try {
    const staffId = String(req.params.staffId);
    const result = await sc.getOrSet(schedStaffKey(staffId), async () => {
      const master = await MasterSchedule.findOne().sort({ generatedAt: -1 }).lean();
      if (!master) return null;
      const slots = (master.slots || []).filter(s => String(s.staffId) === staffId);
      const staff = await User.findById(staffId).select('firstName lastName role email').lean();
      return { slots, staff, semester: master.semester, year: master.year, totalSlots: slots.length };
    }, sc.TTL.SCHEDULE);
    if (!result) return res.status(404).json({ message: 'No master schedule generated yet.' });
    res.json(result);
  } catch (e) { return sendError(res, 500, 'An error occurred', e); }
});

router.post('/force-staff-all', auth, requireSuperAdmin, async (req, res) => {
  try {
    const master = await MasterSchedule.findOne().sort({ generatedAt: -1 }).lean();
    if (!master) return res.status(400).json({ message: 'Generate the master schedule first.' });

    const staffIdSet = new Set((master.slots || []).map(s => String(s.staffId)).filter(Boolean));
    const now = new Date();
    const ops = Array.from(staffIdSet).map(staffId => {
      const mySlots = master.slots.filter(s => String(s.staffId) === staffId);
      return {
        updateOne: {
          filter: { student: staffId },
          update: {
            $set: {
              student: staffId,
              semester: master.semester,
              year: master.year,
              slots: mySlots,
              generatedAt: now,
            },
          },
          upsert: true,
        },
      };
    });

    if (ops.length > 0) await Schedule.bulkWrite(ops);
    sc.del('schedule:staff:');
    res.json({ message: `Schedule pushed to ${ops.length} staff member(s).`, pushed: ops.length });
  } catch (e) { return sendError(res, 500, 'An error occurred', e); }
});

// ══════════════════════════════════════════════════════════════════════════════
// READ
// ══════════════════════════════════════════════════════════════════════════════
router.get('/me', auth, async (req, res) => {
  try {
    const s = await sc.getOrSet(
      `schedule:student:${req.userId.toString()}`,
      () => Schedule.findOne({ student: req.userId }).lean(),
      sc.TTL.SCHEDULE
    );
    if (!s) return res.status(404).json({ message: 'No schedule yet. Generate it first.' });
    res.json(s);
  } catch (e) { return sendError(res, 500, 'An error occurred', e); }
});

router.get('/:studentId', auth, isAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.studentId)) {
      return res.status(400).json({ message: 'Invalid student ID' });
    }
    if (!isSuperAdmin(req.user) && req.user.permissions?.canViewAllStudents !== true) {
      const assignedIds = getEffectiveCourseIds(req.user).map(id => id.toString());
      const stu = await User.findById(req.params.studentId).select('enrolledCourses').lean();
      if (!stu) return res.status(404).json({ message: 'Student not found' });
      const enrolled = (stu.enrolledCourses || []).map(id => id.toString());
      if (!enrolled.some(cid => assignedIds.includes(cid))) {
        return res.status(403).json({ message: 'You do not have access to this student' });
      }
    }
    const s = await Schedule.findOne({ student: req.params.studentId }).lean();
    if (!s) return res.status(404).json({ message: 'No schedule found.' });
    res.json(s);
  } catch (e) { return sendError(res, 500, 'An error occurred', e); }
});

module.exports = router;
