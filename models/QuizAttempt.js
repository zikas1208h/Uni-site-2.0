const mongoose = require('mongoose');

const answerSchema = new mongoose.Schema({
  questionId: { type: String, required: true },
  selectedIndex: { type: Number, default: null }, // index in displayed (possibly shuffled) order
  textAnswer: { type: String, default: '' },
  answeredAt: { type: Date, default: Date.now },
}, { _id: false });

const violationSchema = new mongoose.Schema({
  type: {
    type: String,
    enum: [
      'tab_switch',
      'window_blur',
      'fullscreen_exit',
      'copy_attempt',
      'paste_attempt',
      'context_menu',
      'devtools_shortcut',
      'multiple_session',
    ],
    required: true,
  },
  timestamp: { type: Date, default: Date.now },
  details: { type: String, default: '' },
}, { _id: false });

const quizAttemptSchema = new mongoose.Schema({
  quiz: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Quiz',
    required: true,
  },
  student: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
  course: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Course',
    required: true,
  },
  attemptNumber: { type: Number, default: 1 },
  status: {
    type: String,
    enum: ['in_progress', 'submitted', 'timed_out', 'flagged_auto_submitted'],
    default: 'in_progress',
  },
  startedAt: { type: Date, required: true, immutable: true },
  expiresAt: { type: Date, required: true, immutable: true },
  submittedAt: { type: Date, default: null },
  questionOrder: { type: [String], default: [] },
  optionOrders: {
    type: Map,
    of: [Number],
    default: {},
  },
  answers: { type: [answerSchema], default: [] },
  score: { type: Number, default: null },
  maxScore: { type: Number, default: 0 },
  percentage: { type: Number, default: null },
  violations: { type: [violationSchema], default: [] },
  violationCount: { type: Number, default: 0 },
  flagged: { type: Boolean, default: false },
  sessionToken: { type: String, required: true },
  ipAddress: { type: String, default: '' },
  userAgent: { type: String, default: '' },
}, { timestamps: true });

quizAttemptSchema.index({ quiz: 1, student: 1, attemptNumber: 1 }, { unique: true });
quizAttemptSchema.index({ quiz: 1, status: 1 });
quizAttemptSchema.index({ student: 1, quiz: 1 });

module.exports = mongoose.model('QuizAttempt', quizAttemptSchema);
