const express  = require('express');
const router   = express.Router();
const multer   = require('multer');
const bcrypt   = require('bcryptjs');

const User               = require('../models/User');
const Course             = require('../models/Course');
const Notification       = require('../models/Notification');
const { auth, requireSuperAdmin } = require('../middleware/auth');
const { sendError } = require('../utils/errorResponse');
const { logAudit } = require('../utils/auditLogger');
const sc = require('../utils/serverCache');
const notificationHub = require('../utils/notificationHub');

const parsePDF = async (buffer) => {
  const { PDFParse } = require('pdf-parse');
  const parser = new PDFParse({ data: buffer });
  try {
    const result = await parser.getText();
    return { text: result?.text || '' };
  } finally {
    if (typeof parser.destroy === 'function') {
      await parser.destroy().catch(() => {});
    }
  }
};

const cellToText = (val) => {
  if (val === null || val === undefined) return '';
  if (val instanceof Date) return val.toISOString().split('T')[0];
  if (typeof val === 'object') {
    if (Array.isArray(val.richText)) return val.richText.map((r) => r.text || '').join('');
    if (val.result !== undefined) return cellToText(val.result);
    if (val.text !== undefined) return String(val.text);
    if (val.hyperlink !== undefined) return String(val.text || val.hyperlink);
    return '';
  }
  return String(val);
};

const parseExcel = async (buffer) => {
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  const sheet = wb.worksheets[0];
  if (!sheet) return { text: '', rows: [], sheetName: '', totalRows: 0 };

  const rows = [];
  sheet.eachRow({ includeEmpty: false }, (row) => {
    const vals = row.values;
    const cells = [];
    for (let i = 1; i < vals.length; i++) {
      cells.push(cellToText(vals[i]));
    }
    rows.push(cells);
  });

  const text = rows.map((r) => r.join('\t')).join('\n');
  const structured = rows
    .map((r) => r.map((c) => String(c).trim()).filter(Boolean))
    .filter((r) => r.length > 0);
  return { text, rows: structured, sheetName: sheet.name, totalRows: rows.length };
};

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = [
      'application/pdf',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.ms-excel',
    ];
    if (allowed.includes(file.mimetype) || file.originalname.match(/\.(pdf|xlsx|xls)$/i)) {
      cb(null, true);
    } else {
      cb(new Error('Only PDF and Excel files are allowed'));
    }
  },
});

const norm = (s) => (s || '').toString().trim().toLowerCase();

const detectType = (text) => {
  const t = norm(text);
  if (/إعلان|منشور|circular|announcement|notice|memo|بلاغ/i.test(t))                              return 'announcement';
  if (/واجب|تسليم|assignment|homework|task|submit|deadline|due.?date/i.test(t))                   return 'assignment';
  if (/gpa|cgpa|معدل|grade.?point|transcript|academic.?standing|النتيجة/i.test(t))               return 'gpa_report';
  if (/امتحان|exam|midterm|final.?exam|quiz|جدول الاختبار/i.test(t))                             return 'exam';
  if (/طالب جديد|new.?student|admission|student.?list|student.?id|رقم الطالب|كشف الطلاب/i.test(t)) return 'students';
  if (/تغيير تخصص|major.?change|department.?transfer|نقل/i.test(t))                               return 'major_change';
  if (/مادة|مقرر|course|subject|curriculum|syllabus|credit.?hour|ساعات/i.test(t))                return 'courses';
  const hasStudentIds = (t.match(/\b\d{8,12}\b/g) || []).length >= 3;
  const hasCourseCode = /\b[a-z]{2,4}\d{3,4}\b/i.test(t);
  const hasGPAs       = (t.match(/\b[0-4]\.\d{1,2}\b/g) || []).length >= 2;
  if (hasGPAs && hasStudentIds) return 'gpa_report';
  if (hasStudentIds)            return 'students';
  if (hasCourseCode)            return 'courses';
  return 'unknown';
};

const COLUMN_ALIASES = {
  studentId:  ['student id','student_id','id','رقم الطالب','رقم','الرقم','code','student no','no','serial','رقم القيد','كود الطالب'],
  firstName:  ['first name','firstname','first','الاسم الأول','اسم','given name'],
  lastName:   ['last name','lastname','surname','family','اسم العائلة','الكنية','اللقب'],
  fullName:   ['full name','fullname','name','الاسم الكامل','الاسم بالكامل','student name','اسم الطالب','الاسم'],
  email:      ['email','e-mail','mail','البريد الإلكتروني','البريد'],
  major:      ['major','department','dept','التخصص','القسم','program','البرنامج'],
  year:       ['year','academic year','السنة','المستوى','level','year of study'],
  semester:   ['semester','term','الفصل','الترم','الفصل الدراسي'],
  gpa:        ['gpa','cgpa','grade point','average','المعدل','المعدل التراكمي','grade','الدرجة','النتيجة'],
  courseCode: ['course code','code','كود المادة','رمز المادة','course id','subject code','رمز'],
  courseName: ['course name','subject','اسم المادة','المادة','المقرر','subject name'],
  credits:    ['credits','credit hours','hours','ساعات','الساعات','credit','units'],
  instructor: ['instructor','doctor','lecturer','professor','دكتور','المدرس','المحاضر'],
};

const findColIndex = (headers, field) => {
  const aliases = COLUMN_ALIASES[field] || [];
  for (let i = 0; i < headers.length; i++) {
    const h = norm(headers[i]);
    if (!h) continue;
    for (const alias of aliases) {
      if (h === alias || h.includes(alias) || alias.includes(h)) return i;
    }
  }
  return -1;
};

const buildColMap = (headers) => {
  const map = {};
  for (const field of Object.keys(COLUMN_ALIASES)) {
    const idx = findColIndex(headers, field);
    if (idx !== -1) map[field] = idx;
  }
  return map;
};

const getCell = (row, map, field) => {
  if (map[field] === undefined) return '';
  return String(row[map[field]] || '').trim();
};

const findHeaderRow = (rows) => {
  for (let i = 0; i < Math.min(rows.length, 10); i++) {
    const row = rows[i];
    if (!row || row.length < 2) continue;
    const recognized = row.filter(cell => {
      const c = norm(cell);
      return Object.values(COLUMN_ALIASES).some(aliases =>
        aliases.some(a => c === a || c.includes(a) || a.includes(c))
      );
    });
    if (recognized.length >= 2) return i;
  }
  return 0;
};

const extractStudentId = (row) => {
  for (const cell of row) {
    const s = String(cell).trim();
    if (/^\d{8,12}$/.test(s)) return s;
    const m = s.match(/\b(\d{8,12})\b/);
    if (m) return m[1];
  }
  return null;
};

const extractGPA = (row) => {
  for (const cell of row) {
    const s = String(cell).trim();
    const n = parseFloat(s);
    if (!isNaN(n) && n >= 0 && n <= 4.0 && s.includes('.')) return s;
  }
  return null;
};

const MAJOR_MAP = {
  'data science': 'Data Science',
  'ds': 'Data Science',
  'علم البيانات': 'Data Science',
  'multimedia': 'Multimedia',
  'mm': 'Multimedia',
  'الوسائط المتعددة': 'Multimedia',
  'robotics & ai': 'Robotics & AI',
  'robotics and ai': 'Robotics & AI',
  'robotics': 'Robotics & AI',
  'ai': 'Robotics & AI',
  'الذكاء الاصطناعي': 'Robotics & AI',
  'cs': 'CS', 'computer science': 'CS', 'علوم الحاسب': 'CS', 'علوم حاسب': 'CS',
  'ce': 'CE', 'computer engineering': 'CE', 'هندسة الحاسب': 'CE',
  'is': 'IS', 'information systems': 'IS', 'نظم المعلومات': 'IS',
  'it': 'IT', 'information technology': 'IT', 'تقنية المعلومات': 'IT',
  'se': 'SE', 'software engineering': 'SE', 'هندسة البرمجيات': 'SE',
  'ee': 'EE', 'electrical': 'EE', 'الهندسة الكهربائية': 'EE',
  'mis': 'MIS', 'management': 'MIS',
  'shared': 'Shared', 'مشترك': 'Shared',
};

const inferMajor = (text) => {
  if (!text) return 'CS';
  const t = norm(text);
  for (const [k, v] of Object.entries(MAJOR_MAP)) {
    if (t === k || t.includes(k)) return v;
  }
  const upper = text.toUpperCase().trim();
  if (/^(CS|CE|IS|IT|SE|EE|MIS|ECE)$/.test(upper)) return upper;
  return text.trim() || 'CS';
};

const normalizeSemester = (raw) => {
  const s = norm(raw);
  if (s.includes('spring') || s === '2' || s === '4' || s === '6' || s === '8' || s.includes('ربيع')) return 'Spring';
  if (s.includes('summer') || s.includes('صيف')) return 'Summer';
  return 'Fall';
};

// ── Main route (superadmin only) ─────────────────────────────────────────────
router.post('/', auth, requireSuperAdmin, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ message: 'No file uploaded' });

    const isExcel = /\.(xlsx|xls)$/i.test(req.file.originalname) ||
      req.file.mimetype.includes('spreadsheet') || req.file.mimetype.includes('excel');

    let fileText = '';
    let rows     = [];

    if (isExcel) {
      try {
        const parsed = await parseExcel(req.file.buffer);
        fileText = parsed.text;
        rows     = parsed.rows;
      } catch (e) {
        return res.status(422).json({ message: 'Could not parse Excel file. Make sure it is a valid .xlsx or .xls file.' });
      }
    } else {
      try {
        const parsed = await parsePDF(req.file.buffer);
        fileText = parsed.text || '';
        rows = fileText.split('\n')
          .map(l => l.trim())
          .filter(l => l.length > 3)
          .map(l => l.split(/\s{2,}|\t/).map(c => c.trim()).filter(Boolean));
      } catch (e) {
        return res.status(422).json({ message: 'Could not extract text from PDF. Make sure it is a text-based (not scanned) PDF.' });
      }
    }

    if (!fileText.trim()) {
      return res.status(422).json({ message: 'File appears to be empty or contains only images.' });
    }

    const overrideType = req.body.docType || null;
    const detectedType = overrideType || detectType(fileText);
    const lines = fileText.split('\n').map(l => l.trim()).filter(Boolean);

    const result = { type: detectedType, processed: 0, skipped: 0, errors: [], details: [] };

    if (detectedType === 'announcement') {
      const title = lines[0] || 'Announcement';
      const body  = lines.slice(1).join('\n').slice(0, 1000) || fileText.slice(0, 1000);

      const students = await User.find({ role: 'student' }, { _id: 1 }).lean();
      const notifs = students.map(s => ({
        recipient: s._id,
        type: 'announcement',
        title,
        message: body,
        isRead: false,
      }));
      if (notifs.length > 0) {
        await notificationHub.createAndBroadcastNotifications(notifs);
      }

      result.processed = students.length;
      result.details.push({ action: 'Announcement sent', title, recipients: students.length });
    } else if (detectedType === 'assignment') {
      const codeMatch = fileText.match(/\b([A-Z]{2,4}\d{3,4}[A-Z]?)\b/);
      const courseCode = codeMatch ? codeMatch[1] : null;
      const deadlineMatch = fileText.match(/\b(\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}|\d{4}-\d{2}-\d{2})\b/);
      const deadline = deadlineMatch ? new Date(deadlineMatch[1]) : new Date(Date.now() + 7 * 86400000);
      const title = lines[0] || 'Assignment';
      const description = lines.slice(1, 6).join(' ');

      result.processed = 1;
      result.details.push({
        action: 'Assignment data extracted — save via Assignments page',
        title,
        description,
        courseCode,
        deadline: deadline.toISOString().slice(0, 10),
        note: 'Use the extracted data to create the assignment in the Assignments tab.',
      });
    } else if (detectedType === 'gpa_report') {
      const headerRowIdx = findHeaderRow(rows);
      const colMap       = buildColMap(rows[headerRowIdx] || []);
      const dataRows     = rows.slice(headerRowIdx + 1);
      const updated = [];

      for (const row of dataRows) {
        if (row.length < 2) continue;
        const studentId = (getCell(row, colMap, 'studentId') || extractStudentId(row) || '').replace(/\D/g, '');
        const gpa       = getCell(row, colMap, 'gpa') || extractGPA(row);
        if (!studentId || !gpa) continue;

        const student = await User.findOne({ studentId, role: 'student' }).lean();
        if (!student) { result.skipped++; result.errors.push(`Student ${studentId} not found`); continue; }

        await notificationHub.createAndBroadcastOne({
          recipient: student._id, type: 'grade',
          title: 'GPA Update',
          message: `Your updated CGPA from the imported report: ${gpa}`,
          isRead: false,
        });
        updated.push({ studentId, gpa });
        result.processed++;
      }
      result.details = updated;
    } else if (detectedType === 'exam') {
      const examRows = [];
      for (const row of rows) {
        if (row.length < 2) continue;
        const codeCell = row.find(c => /^[A-Z]{2,4}\d{3,4}[A-Z]?$/.test(c));
        const dateCell = row.find(c => /\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}/.test(c));
        if (!codeCell) continue;
        examRows.push({ courseCode: codeCell, date: dateCell || '—', row: row.join(' | ') });
      }

      if (examRows.length > 0) {
        let notifCount = 0;
        for (const exam of examRows) {
          const course = await Course.findOne({ courseCode: exam.courseCode }).lean();
          if (!course) continue;
          const enrolledUsers = await User.find({ role: 'student', enrolledCourses: course._id }, { _id: 1 }).lean();
          const notifs = enrolledUsers.map(u => ({
            recipient: u._id, type: 'exam',
            title: `Exam Scheduled: ${exam.courseCode}`,
            message: `Your exam for ${exam.courseCode} is scheduled on ${exam.date}. Details: ${exam.row}`,
            isRead: false,
          }));
          if (notifs.length > 0) {
        await notificationHub.createAndBroadcastNotifications(notifs);
      }
          notifCount += notifs.length;
          result.processed++;
        }
        result.details = examRows;
        result.details.push({ notificationsSent: notifCount });
      } else {
        result.details.push({ note: 'No course codes found. Check PDF format.' });
      }
    } else if (detectedType === 'students') {
      const headerRowIdx = findHeaderRow(rows);
      const headerRow    = rows[headerRowIdx] || [];
      const colMap       = buildColMap(headerRow);
      const dataRows     = rows.slice(headerRowIdx + 1);
      const defaultHashedPwd = await bcrypt.hash('student123', 10);

      for (const row of dataRows) {
        if (row.length < 2) continue;

        let studentId = getCell(row, colMap, 'studentId') || extractStudentId(row);
        if (!studentId) { result.skipped++; continue; }

        studentId = studentId.replace(/\D/g, '');
        if (studentId.length < 6) { result.skipped++; continue; }

        const exists = await User.findOne({ studentId }).lean();
        if (exists) { result.skipped++; continue; }

        let firstName = '', lastName = '';
        const fullName = getCell(row, colMap, 'fullName');
        if (fullName) {
          const parts = fullName.trim().split(/\s+/);
          firstName = parts[0] || 'Student';
          lastName  = parts.slice(1).join(' ') || '';
        } else {
          firstName = getCell(row, colMap, 'firstName');
          lastName  = getCell(row, colMap, 'lastName');
          if (!firstName) {
            const nameCells = row.filter(c => !/^\d/.test(c) && !/@/.test(c) && c.length > 1 && !/^[A-Z]{2,4}\d{3}/.test(c));
            firstName = nameCells[0] || 'Student';
            lastName  = nameCells[1] || '';
          }
        }

        const email     = (getCell(row, colMap, 'email') || row.find(c => /@/.test(c)) || `${studentId}@hnu.edu.eg`).trim().toLowerCase();
        const majorRaw  = getCell(row, colMap, 'major') || row.find(c => /Data Science|Multimedia|Robotics|CS|CE|EE|IS|IT|MIS|SE/i.test(c)) || 'CS';
        const majorCode = inferMajor(majorRaw);
        const yearRaw   = getCell(row, colMap, 'year') || row.find(c => /^[1-4]$/.test(String(c))) || '1';
        const year      = parseInt(yearRaw, 10) || 1;

        try {
          await User.create({
            studentId,
            firstName,
            lastName,
            email,
            password: defaultHashedPwd,
            role: 'student',
            major: majorCode,
            year,
          });
          result.processed++;
          result.details.push({ action: 'Created', studentId, name: `${firstName} ${lastName}`, email, major: majorCode, year });
        } catch (e) {
          result.skipped++;
          result.errors.push(`${studentId}: ${e.message}`);
        }
      }
    } else if (detectedType === 'major_change') {
      for (const row of rows) {
        if (row.length < 2) continue;
        const idCell    = row.find(c => /^\d{8,12}$/.test(c));
        const majorCell = row.find(c => /^(Data Science|Multimedia|Robotics & AI|CS|CE|EE|IS|IT|MIS|SE|ECE)$/i.test(c));
        if (!idCell || !majorCell) continue;

        const student = await User.findOne({ studentId: idCell, role: 'student' });
        if (!student) { result.skipped++; result.errors.push(`${idCell} not found`); continue; }

        const oldMajor = student.major;
        const newMajor = inferMajor(majorCell);
        student.major = newMajor;
        await student.save();

        await notificationHub.createAndBroadcastOne({
          recipient: student._id, type: 'announcement',
          title: 'Major Change Approved',
          message: `Your major has been changed from ${oldMajor} to ${newMajor} as per the academic office decision.`,
          isRead: false,
        });
        result.processed++;
        result.details.push({ studentId: idCell, from: oldMajor, to: newMajor });
      }
    } else if (detectedType === 'courses') {
      const headerRowIdx = findHeaderRow(rows);
      const colMap       = buildColMap(rows[headerRowIdx] || []);
      const dataRows     = rows.slice(headerRowIdx + 1);

      for (const row of dataRows) {
        if (row.length < 2) continue;

        let courseCode = getCell(row, colMap, 'courseCode');
        if (!courseCode) {
          const found = row.find(c => /^[A-Z]{2,4}\d{3,4}[A-Z]?$/i.test(String(c).trim()));
          courseCode = found ? String(found).trim().toUpperCase() : null;
        }
        if (!courseCode) { result.skipped++; continue; }
        courseCode = courseCode.toUpperCase();

        const exists = await Course.findOne({ courseCode }).lean();
        if (exists) { result.skipped++; continue; }

        const courseName = getCell(row, colMap, 'courseName') ||
          row.filter(c => c !== courseCode && !/^\d+$/.test(c) && String(c).length > 3)
             .map(c => String(c)).join(' ').slice(0, 80) || courseCode;

        const creditsRaw    = getCell(row, colMap, 'credits') || row.find(c => /^[1-6]$/.test(String(c))) || '3';
        const majorRaw      = getCell(row, colMap, 'major') || row.find(c => /Data Science|Multimedia|Robotics|Shared|CS|CE|EE|IS|IT|MIS|SE/i.test(String(c))) || 'Shared';
        const yearRaw       = getCell(row, colMap, 'year') || '1';
        const semRaw        = getCell(row, colMap, 'semester') || 'Fall';
        const instructorRaw = getCell(row, colMap, 'instructor') || 'TBA';

        try {
          await Course.create({
            courseCode,
            courseName,
            description: courseName,
            instructor: instructorRaw,
            credits:  parseInt(creditsRaw, 10) || 3,
            major:    inferMajor(majorRaw),
            year:     parseInt(yearRaw, 10) || 1,
            semester: normalizeSemester(semRaw),
            status: 'active',
          });
          result.processed++;
          result.details.push({ action: 'Course created', courseCode, courseName });
        } catch (e) {
          result.skipped++;
          result.errors.push(`${courseCode}: ${e.message}`);
        }
      }
    } else {
      result.details.push({
        note: 'Could not determine document type automatically.',
        hint: 'Use the "Document Type" override dropdown and re-upload.',
        preview: fileText.slice(0, 500),
      });
    }

    logAudit(req, {
      action: 'import.commit',
      targetType: detectedType,
      details: { fileName: req.file.originalname, processed: result.processed, skipped: result.skipped },
    });
    res.json({
      success: true,
      fileName: req.file.originalname,
      detectedType,
      overridden: !!overrideType,
      textLength: fileText.length,
      ...result,
    });
  } catch (error) {
    return sendError(res, 500, 'Import failed', error);
  }
});

// ── Preview only (superadmin only) ───────────────────────────────────────────
router.post('/preview', auth, requireSuperAdmin, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ message: 'No file' });

    const isExcel = /\.(xlsx|xls)$/i.test(req.file.originalname) ||
      req.file.mimetype.includes('spreadsheet') || req.file.mimetype.includes('excel');

    let text = '', rawRows = [], fileInfo = {};

    if (isExcel) {
      const parsed = await parseExcel(req.file.buffer);
      text     = parsed.text;
      rawRows  = parsed.rows;
      fileInfo = { fileType: 'excel', sheetName: parsed.sheetName, totalRows: parsed.totalRows };
    } else {
      const parsed = await parsePDF(req.file.buffer);
      text    = parsed.text || '';
      rawRows = text.split('\n')
        .map(l => l.trim().split(/\s{2,}|\t/).map(c => c.trim()).filter(Boolean))
        .filter(r => r.length);
      fileInfo = { fileType: 'pdf' };
    }

    const detectedType = detectType(text);
    const lines        = text.split('\n').map(l => l.trim()).filter(Boolean);
    const headerRowIdx = findHeaderRow(rawRows);
    const colMap       = buildColMap(rawRows[headerRowIdx] || []);
    const detectedCols = Object.entries(colMap).map(([field, idx]) => ({
      field, column: idx,
      header: (rawRows[headerRowIdx] || [])[idx] || '',
    }));

    res.json({
      detectedType,
      lineCount: lines.length,
      preview: lines.slice(0, 30).join('\n'),
      headerRow: headerRowIdx,
      detectedColumns: detectedCols,
      ...fileInfo,
    });
  } catch (e) {
    res.status(422).json({ message: 'Could not parse file: ' + e.message });
  }
});

module.exports = router;
