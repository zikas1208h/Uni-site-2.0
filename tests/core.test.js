const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

const {
  getEffectiveGrade,
  isActiveFailedRetake,
  computeStudentCGPA,
  getCreditHoursLimit,
  getAcademicStanding,
} = require('../utils/gradeHelpers');

const {
  generateMasterSchedule,
  buildTimeSlots,
} = require('../utils/scheduleGenerator');

const { buildCorsOriginValidator, buildAuthRateLimitKey } = require('../app');
const { buildHtml, escapeHtml } = require('../utils/mailer');
const { auth, invalidateUserAuthCache } = require('../middleware/auth');
const sc = require('../utils/serverCache');
const notificationHub = require('../utils/notificationHub');
const {
  computeAttemptExpiry,
  isAttemptExpired,
  buildSanitizedQuestions,
  gradeQuizAttempt,
} = require('../utils/quizHelpers');

// ── 1. gradeHelpers tests ─────────────────────────────────────────────────────
test('getEffectiveGrade reads nested semesterGrade and handles legacy fallback', () => {
  assert.deepEqual(
    getEffectiveGrade({ semesterGrade: { isFinalized: true, grade: 'A', gradePoint: 3.7 } }),
    { isFinalized: true, grade: 'A', gradePoint: 3.7 }
  );

  assert.deepEqual(
    getEffectiveGrade({ semesterGrade: { isFinalized: false, finalScore: null, practicalScore: 80 }, classwork: [{ name: 'Q1' }] }),
    { isFinalized: false, grade: null, gradePoint: null }
  );

  // Legacy top-level record
  assert.deepEqual(
    getEffectiveGrade({ grade: 'B+', gradePoint: 3.2 }),
    { isFinalized: true, grade: 'B+', gradePoint: 3.2 }
  );
});

test('computeStudentCGPA ignores unfinalized grades and active failed retakes', () => {
  const grades = [
    { course: { _id: 'c1', credits: 3 }, semesterGrade: { isFinalized: true, grade: 'A', gradePoint: 3.7 } },
    { course: { _id: 'c2', credits: 3 }, semesterGrade: { isFinalized: true, grade: 'B', gradePoint: 3.0 } },
    // Pending practical (unfinalized) — must NOT count in CGPA or finalizedCourseIds
    { course: { _id: 'c3', credits: 3 }, semesterGrade: { isFinalized: false, finalScore: 90, grade: null, gradePoint: null } },
    // Active failed retake — excluded from CGPA
    { course: { _id: 'c4', credits: 3 }, isRetake: true, semesterGrade: { isFinalized: true, grade: 'F', gradePoint: 0 } },
  ];

  const res = computeStudentCGPA(grades);
  assert.equal(res.cgpa, 3.35);
  assert.equal(res.totalCredits, 6);
  assert.equal(res.pendingCount, 1);
  assert.equal(res.realGradeCount, 2);
  assert.ok(res.finalizedCourseIds.has('c1'));
  assert.ok(res.finalizedCourseIds.has('c2'));
  assert.ok(!res.finalizedCourseIds.has('c3'));
  assert.equal(isActiveFailedRetake(grades[3]), true);
});

test('getCreditHoursLimit and getAcademicStanding match policy rules', () => {
  assert.equal(getCreditHoursLimit(0, true), 21);
  assert.equal(getAcademicStanding(0, true), 'First Term');

  assert.equal(getCreditHoursLimit(3.5, false), 21);
  assert.equal(getAcademicStanding(3.5, false), 'Good Standing');

  assert.equal(getCreditHoursLimit(2.4, false), 15);
  assert.equal(getAcademicStanding(2.4, false), 'Pass');

  assert.equal(getCreditHoursLimit(1.5, false), 12);
  assert.equal(getAcademicStanding(1.5, false), 'Below Average');

  assert.equal(getCreditHoursLimit(0.5, false), 9);
  assert.equal(getAcademicStanding(0.5, false), 'Probation');
});

// ── 2. scheduleGenerator tests ────────────────────────────────────────────────
test('scheduleGenerator honors custom ScheduleConfig days, times, breaks, and rooms', () => {
  const slots = buildTimeSlots('09:00', '14:00', 90, 15);
  // 09:00-10:30, 10:45-12:15, 12:30-14:00 -> 3 slots
  assert.equal(slots.length, 3);
  assert.deepEqual(slots[0], { start: 540, end: 630 });
  assert.deepEqual(slots[1], { start: 645, end: 735 });
  assert.deepEqual(slots[2], { start: 750, end: 840 });

  const config = {
    workingDays: ['Monday', 'Wednesday'],
    dayStartTime: '09:00',
    dayEndTime: '14:00',
    lectureDuration: 90,
    sectionDuration: 90,
    breakBetweenSlots: 15,
    maxLecturesPerDay: 4,
    maxSectionsPerDay: 6,
    rooms: [
      { name: 'Custom Amph 1', type: 'amphitheatre', capacity: 150 },
      { name: 'Custom Amph 2', type: 'amphitheatre', capacity: 150 },
      { name: 'Custom Lab 1', type: 'lab', capacity: 40 },
      { name: 'Custom Lab 2', type: 'lab', capacity: 40 },
      { name: 'Custom Room 1', type: 'room', capacity: 40 },
    ],
  };

  const courses = [
    {
      _id: 'course1',
      year: 1,
      courseCode: 'CS101',
      courseName: 'Intro CS',
      doctors: [{ _id: 'doc1', firstName: 'Jane', lastName: 'Doe' }],
      assistants: [
        { _id: 'asst1', firstName: 'Ali', lastName: 'Hassan' },
        { _id: 'asst2', firstName: 'Sara', lastName: 'Nour' },
      ],
    },
  ];

  const { slots: generated } = generateMasterSchedule(courses, config);
  assert.ok(generated.length > 0);
  for (const s of generated) {
    assert.ok(['Monday', 'Wednesday'].includes(s.day), `Unexpected day ${s.day}`);
    assert.ok(['09:00', '10:45', '12:30'].includes(s.startTime), `Unexpected startTime ${s.startTime}`);
    assert.ok(s.venue.startsWith('Custom '), `Unexpected venue ${s.venue}`);
  }
});

test('scheduleGenerator separates student groups across different academic years', () => {
  // With only 1 working day and 1 time slot, Year 1 Group 1 and Year 2 Group 1
  // have distinct doctors/assistants/venues and MUST both schedule without group collision!
  const config = {
    workingDays: ['Sunday'],
    dayStartTime: '08:00',
    dayEndTime: '10:00',
    lectureDuration: 120,
    sectionDuration: 120,
    breakBetweenSlots: 0,
    maxLecturesPerDay: 2,
    maxSectionsPerDay: 2,
    rooms: [
      { name: 'Amph A', type: 'amphitheatre' },
      { name: 'Amph B', type: 'amphitheatre' },
      { name: 'Lab A', type: 'lab' },
    ],
  };

  const courses = [
    {
      _id: 'y1c1',
      year: 1,
      courseCode: 'CS101',
      courseName: 'Year 1 Course',
      doctors: [{ _id: 'docY1', firstName: 'Doc', lastName: 'One' }],
      assistants: [],
    },
    {
      _id: 'y2c1',
      year: 2,
      courseCode: 'CS201',
      courseName: 'Year 2 Course',
      doctors: [{ _id: 'docY2', firstName: 'Doc', lastName: 'Two' }],
      assistants: [],
    },
  ];

  const { slots } = generateMasterSchedule(courses, config);
  const y1g1 = slots.find(s => s.courseCode === 'CS101' && s.group === 1);
  const y2g1 = slots.find(s => s.courseCode === 'CS201' && s.group === 1);
  assert.ok(y1g1, 'Year 1 Group 1 lecture should be scheduled');
  assert.ok(y2g1, 'Year 2 Group 1 lecture should be scheduled in same slot without colliding with Year 1 Group 1');
});

// ── 3. CORS validator tests ───────────────────────────────────────────────────
test('buildCorsOriginValidator allows configured origins and rejects arbitrary vercel subdomains', () => {
  const prevFrontend = process.env.FRONTEND_URL;
  const prevSlug = process.env.VERCEL_PROJECT_SLUG;
  const prevAllowed = process.env.ALLOWED_ORIGINS;

  process.env.FRONTEND_URL = 'https://portal.hnu.edu.eg';
  process.env.VERCEL_PROJECT_SLUG = 'hnu-portal';
  process.env.ALLOWED_ORIGINS = 'https://staging.hnu.edu.eg';

  try {
    const check = buildCorsOriginValidator();
    const run = (origin) => new Promise((resolve) => check(origin, (err, ok) => resolve({ err, ok })));

    return Promise.all([
      run(undefined),
      run('http://localhost:3000'),
      run('https://portal.hnu.edu.eg'),
      run('https://staging.hnu.edu.eg'),
      run('https://hnu-portal-git-main.vercel.app'),
      run('https://evil-attacker.vercel.app'),
      run('https://evil.example.com'),
    ]).then(([noOrig, local, prod, staging, ownPreview, evilVercel, evilOther]) => {
      assert.equal(noOrig.ok, true);
      assert.equal(local.ok, true);
      assert.equal(prod.ok, true);
      assert.equal(staging.ok, true);
      assert.equal(ownPreview.ok, true);
      assert.equal(evilVercel.ok, false);
      assert.equal(evilOther.ok, false);
    });
  } finally {
    process.env.FRONTEND_URL = prevFrontend;
    process.env.VERCEL_PROJECT_SLUG = prevSlug;
    process.env.ALLOWED_ORIGINS = prevAllowed;
  }
});

// ── 4. Mailer HTML escaping & Auth query-token rejection tests ────────────────
test('mailer escapes HTML in recipient name and OTP', () => {
  assert.equal(escapeHtml('<script>alert(1)</script>'), '&lt;script&gt;alert(1)&lt;/script&gt;');
  const html = buildHtml('<img src=x onerror=alert(1)>', '123456');
  assert.ok(!html.includes('<img src=x'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
});

test('auth middleware rejects JWT passed only in query string', async () => {
  const prevSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'test-secret-123';
  try {
    const token = jwt.sign({ userId: '507f1f77bcf86cd799439011', role: 'student' }, process.env.JWT_SECRET);
    const req = {
      header: () => undefined,
      query: { token },
    };
    let statusCode = null;
    let body = null;
    const res = {
      status(code) { statusCode = code; return this; },
      json(payload) { body = payload; return this; },
    };
    let nextCalled = false;
    await auth(req, res, () => { nextCalled = true; });
    assert.equal(nextCalled, false);
    assert.equal(statusCode, 401);
    assert.equal(body.message, 'Authentication required');
  } finally {
    process.env.JWT_SECRET = prevSecret;
  }
});

// ── 5. Peak-hour scalability tests (NAT-safe keys + auth cache) ──────────────
test('buildAuthRateLimitKey isolates distinct users sharing a campus NAT IP', () => {
  const keyA = buildAuthRateLimitKey({
    ip: '::ffff:196.200.1.10',
    body: { email: 'Student.One@HNU.edu.eg ' },
  });
  const keyB = buildAuthRateLimitKey({
    ip: '::ffff:196.200.1.10',
    body: { email: 'student.two@hnu.edu.eg' },
  });
  const keyNoEmail = buildAuthRateLimitKey({
    ip: '196.200.1.10',
    body: {},
  });

  assert.equal(keyA, '196.200.1.10:student.one@hnu.edu.eg');
  assert.equal(keyB, '196.200.1.10:student.two@hnu.edu.eg');
  assert.notEqual(keyA, keyB);
  assert.equal(keyNoEmail, '196.200.1.10');
});

test('serverCache exposes peak-hour TTLs and invalidateUserAuthCache evicts targeted user', () => {
  assert.ok(sc.TTL.AUTH_USER > 0);
  assert.ok(sc.TTL.REGISTRATION > 0);
  assert.ok(sc.TTL.UNREAD_COUNT > 0);

  sc._cache.set('auth:user:u1', { _id: 'u1', role: 'student' }, sc.TTL.AUTH_USER);
  sc._cache.set('auth:user:u2', { _id: 'u2', role: 'student' }, sc.TTL.AUTH_USER);

  invalidateUserAuthCache('u1');
  assert.equal(sc._cache.get('auth:user:u1'), undefined);
  assert.deepEqual(sc._cache.get('auth:user:u2'), { _id: 'u2', role: 'student' });

  invalidateUserAuthCache();
  assert.equal(sc._cache.get('auth:user:u2'), undefined);
});

// ── 6. Simultaneous SSE notification hub tests ───────────────────────────────
test('notificationHub fans out live SSE frames simultaneously to all open streams and cleans up on close', () => {
  const { EventEmitter } = require('node:events');
  const makeStreamRes = () => {
    const res = new EventEmitter();
    res.writableEnded = false;
    res.destroyed = false;
    res.chunks = [];
    res.write = (chunk) => res.chunks.push(chunk);
    res.flush = () => {};
    return res;
  };

  const tabA = makeStreamRes();
  const tabB = makeStreamRes();
  const c1 = notificationHub.addClient('stu-sse-1', tabA);
  const c2 = notificationHub.addClient('stu-sse-1', tabB);

  const delivered = notificationHub.emitToUser('stu-sse-1', 'notification', {
    _id: 'n1',
    type: 'quiz',
    title: 'Quiz Published',
  });

  assert.equal(delivered, 2);
  assert.ok(tabA.chunks[0].includes('event: notification'));
  assert.ok(tabB.chunks[0].includes('"title":"Quiz Published"'));

  tabA.emit('close');
  const afterOneClosed = notificationHub.emitToUser('stu-sse-1', 'sync', { action: 'read_all' });
  assert.equal(afterOneClosed, 1);

  c1();
  c2();
});

// ── 7. Quiz timer & anti-cheat grading tests ─────────────────────────────────
test('quizHelpers strips answer keys, scores shuffled options, and enforces strict expiry caps', () => {
  const start = new Date('2026-11-26T10:00:00.000Z');
  const quizEnd = new Date('2026-11-26T10:08:00.000Z');
  const capped = computeAttemptExpiry(start, 20, quizEnd);
  assert.equal(capped.toISOString(), quizEnd.toISOString());

  assert.equal(isAttemptExpired(capped, new Date('2026-11-26T10:08:02.000Z'), 0), true);
  assert.equal(isAttemptExpired(capped, new Date('2026-11-26T10:08:02.000Z'), 5000), false);

  const quiz = {
    shuffleQuestions: true,
    shuffleOptions: true,
    questions: [
      { _id: 'q1', type: 'mcq', prompt: 'Pick B', options: ['A', 'B', 'C'], correctOptionIndex: 1, points: 2 },
      { _id: 'q2', type: 'short', prompt: 'Keyword', correctAnswerText: 'def', points: 3 },
    ],
  };

  // Displayed order reverses questions and rotates q1 options: index 0 -> orig 2 ('C'), index 1 -> orig 0 ('A'), index 2 -> orig 1 ('B')
  const attempt = {
    questionOrder: ['q2', 'q1'],
    optionOrders: { q1: [2, 0, 1] },
  };

  const sanitized = buildSanitizedQuestions(quiz, attempt);
  assert.equal(sanitized[0]._id, 'q2');
  assert.equal(sanitized[1]._id, 'q1');
  assert.deepEqual(sanitized[1].options, ['C', 'A', 'B']);
  assert.equal('correctOptionIndex' in sanitized[1], false);
  assert.equal('correctAnswerText' in sanitized[0], false);

  const graded = gradeQuizAttempt(quiz, attempt, [
    { questionId: 'q1', selectedIndex: 2 }, // displayed index 2 maps back to orig index 1 ('B')
    { questionId: 'q2', textAnswer: ' DEF ' },
  ]);
  assert.equal(graded.score, 5);
  assert.equal(graded.maxScore, 5);
  assert.equal(graded.percentage, 100);
});
