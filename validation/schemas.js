const { z } = require('zod');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const loginSchema = z.object({
  email: z.string({ required_error: 'Email and password are required' }).trim().min(1, 'Email and password are required'),
  password: z.string({ required_error: 'Email and password are required' }).min(1, 'Email and password are required'),
}).passthrough();

const registerSchema = z.object({
  studentId: z.string().trim().min(1, 'Student ID is required'),
  email: z.string().trim().regex(EMAIL_RE, 'A valid email address is required'),
  password: z.string().min(8, 'Password must be at least 8 characters'),
  firstName: z.string().trim().min(1, 'First name and last name are required'),
  lastName: z.string().trim().min(1, 'First name and last name are required'),
  major: z.string().trim().min(1, 'Major is required'),
  year: z.coerce.number().int('Year must be between 1 and 4').min(1, 'Year must be between 1 and 4').max(4, 'Year must be between 1 and 4'),
}).passthrough();

const createStaffSchema = z.object({
  studentId: z.string().trim().min(1, 'Staff ID is required'),
  email: z.string().trim().regex(EMAIL_RE, 'Valid email is required'),
  password: z.string().optional(),
  firstName: z.string().trim().min(1, 'First name is required'),
  lastName: z.string().trim().min(1, 'Last name is required'),
  role: z.enum(['doctor', 'assistant', 'superadmin'], {
    errorMap: () => ({ message: 'Invalid staff role. Use doctor, assistant, or superadmin.' }),
  }),
}).passthrough();

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Current and new password are required'),
  newPassword: z.string().min(8, 'New password must be at least 8 characters'),
}).passthrough();

const updateStudentSchema = z.object({
  firstName: z.string().trim().min(1).optional(),
  lastName: z.string().trim().min(1).optional(),
  lectureGroup: z.union([
    z.null(),
    z.literal(''),
    z.coerce.number().int().min(1, 'lectureGroup must be an integer between 1 and 6').max(6, 'lectureGroup must be an integer between 1 and 6'),
  ]).optional(),
  section: z.union([
    z.null(),
    z.literal(''),
    z.coerce.number().int().min(1, 'section must be 1 or 2').max(2, 'section must be 1 or 2'),
  ]).optional(),
}).passthrough();

const semesterGradeSchema = z.object({
  student: z.string().min(1, 'student and course are required'),
  course: z.string().min(1, 'student and course are required'),
  semester: z.string().optional(),
  year: z.coerce.number().optional(),
  finalScore: z.union([z.null(), z.coerce.number().min(0)]).optional(),
  finalMaxScore: z.coerce.number().positive().optional(),
  practicalScore: z.union([z.null(), z.coerce.number().min(0)]).optional(),
  practicalMaxScore: z.coerce.number().positive().optional(),
}).passthrough();

const createCourseSchema = z.object({
  courseCode: z.string().trim().min(1, 'Course code is required'),
  courseName: z.string().trim().min(1, 'Course name is required'),
  credits: z.coerce.number().min(0.5, 'Credits must be positive').max(12),
}).passthrough();

const createRegistrationSchema = z.object({
  name: z.string().trim().min(1, 'Missing required fields'),
  semester: z.string().trim().min(1, 'Missing required fields'),
  academicYear: z.string().trim().min(1, 'Missing required fields'),
  startDate: z.string().min(1, 'Missing required fields'),
  endDate: z.string().min(1, 'Missing required fields'),
}).passthrough();

const forgotPasswordSchema = z.object({
  email: z.string().trim().regex(EMAIL_RE, 'A valid email address is required'),
}).passthrough();

const resetPasswordSchema = z.object({
  email: z.string().trim().regex(EMAIL_RE, 'A valid email address is required'),
  otp: z.string().trim().min(6, '6-digit verification code is required').max(12),
  newPassword: z.string().min(8, 'Password must be at least 8 characters'),
}).passthrough();

module.exports = {
  loginSchema,
  registerSchema,
  createStaffSchema,
  changePasswordSchema,
  updateStudentSchema,
  semesterGradeSchema,
  createCourseSchema,
  createRegistrationSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
};
