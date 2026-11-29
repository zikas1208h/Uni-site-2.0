const test = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const {
  getAllowedDatasets,
  filterColumns,
  toCSV,
  buildExcelBuffer,
} = require('../utils/exportHelpers');

test('getAllowedDatasets enforces superadmin vs doctor/assistant vs student RBAC', () => {
  const sa = getAllowedDatasets('superadmin');
  assert.ok(sa.includes('staff'));
  assert.ok(sa.includes('full_backup'));
  assert.ok(sa.includes('students'));

  const doc = getAllowedDatasets('doctor');
  assert.ok(doc.includes('students'));
  assert.ok(doc.includes('quizzes'));
  assert.ok(!doc.includes('staff'));
  assert.ok(!doc.includes('full_backup'));

  const asst = getAllowedDatasets('assistant');
  assert.deepEqual(asst, doc);

  assert.deepEqual(getAllowedDatasets('student'), []);
});

test('filterColumns preserves order and falls back safely when selection is empty', () => {
  const cols = [
    { key: 'a', label: 'A' },
    { key: 'b', label: 'B' },
    { key: 'c', label: 'C' },
  ];
  assert.deepEqual(filterColumns(cols, ['a', 'c']), [
    { key: 'a', label: 'A' },
    { key: 'c', label: 'C' },
  ]);
  assert.deepEqual(filterColumns(cols, []), cols);
  assert.deepEqual(filterColumns(cols, ['nonexistent']), cols);
});

test('toCSV includes UTF-8 BOM, RFC-4180 quoting, formula neutralization, and Arabic text', () => {
  const cols = [
    { key: 'id', label: 'ID' },
    { key: 'name', label: 'Name' },
    { key: 'note', label: 'Note' },
  ];
  const rows = [
    { id: '2026001', name: 'أحمد محمد', note: 'Hello, "World"' },
    { id: '2026002', name: 'Sara', note: '=SUM(A1:A2)' },
  ];
  const csv = toCSV(cols, rows);
  assert.ok(csv.startsWith('\uFEFFID,Name,Note\r\n'));
  assert.ok(csv.includes('"Hello, ""World"""'));
  assert.ok(csv.includes('أحمد محمد'));
  assert.ok(csv.includes("'=SUM(A1:A2)"));
});

test('buildExcelBuffer produces valid multi-sheet XLSX workbook with Executive Summary via ExcelJS', async () => {
  const buf = await buildExcelBuffer({
    title: 'Students Report',
    generatedBy: 'Admin (superadmin)',
    filtersSummary: 'Year: 2',
    summary: [{ label: 'Total Students', value: 1 }],
    isRTL: true,
    sheets: [
      {
        name: 'students',
        title: 'Students Report',
        columns: [
          { key: 'studentId', label: 'Student ID' },
          { key: 'fullName', label: 'Full Name' },
        ],
        rows: [{ studentId: 'S001', fullName: 'Mazen' }],
      },
    ],
  });

  assert.ok(Buffer.isBuffer(buf));
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf);
  const names = wb.worksheets.map((w) => w.name);
  assert.ok(names.includes('Executive Summary'));
  assert.ok(names.includes('students'));
  const summarySheet = wb.getWorksheet('Executive Summary');
  assert.equal(summarySheet.getRow(1).getCell(1).value, 'HNU University Portal — Official Data Export');
  assert.equal(summarySheet.views[0]?.rightToLeft, true);
});
