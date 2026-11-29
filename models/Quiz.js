const mongoose = require('mongoose');

const questionSchema = new mongoose.Schema({
  prompt: { type: String, required: true, trim: true },
  type: {
    type: String,
    enum: ['mcq', 'true_false', 'short'],
    default: 'mcq',
  },
  options: { type: [String], default: [] },
  correctOptionIndex: { type: Number, default: null },
  correctAnswerText: { type: String, default: '' },
  points: { type: Number, default: 1, min: 0.5 },
});

const quizSchema = new mongoose.Schema({
  course: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Course',
    required: true,
    index: true,
  },
  title: { type: String, required: true, trim: true },
  description: { type: String, default: '', trim: true },
  questions: {
    type: [questionSchema],
    validate: {
      validator: (arr) => Array.isArray(arr) && arr.length > 0,
      message: 'Quiz must contain at least one question',
    },
  },
  timeLimitMinutes: { type: Number, required: true, min: 1, max: 240 },
  startTime: { type: Date, default: Date.now },
  endTime: { type: Date, required: true },
  totalPoints: { type: Number, default: 0 },
  maxAttempts: { type: Number, default: 1, min: 1, max: 10 },
  shuffleQuestions: { type: Boolean, default: true },
  shuffleOptions: { type: Boolean, default: true },
  showResultImmediately: { type: Boolean, default: true },
  antiCheat: {
    requireFullscreen: { type: Boolean, default: true },
    maxViolations: { type: Number, default: 3, min: 1, max: 20 },
    blockCopyPaste: { type: Boolean, default: true },
    trackTabSwitch: { type: Boolean, default: true },
    autoSubmitOnViolationLimit: { type: Boolean, default: true },
  },
  isPublished: { type: Boolean, default: true },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  semester: { type: String, default: 'Spring' },
  year: { type: Number, default: () => new Date().getFullYear() },
}, { timestamps: true });

quizSchema.pre('validate', function computeTotalPoints(next) {
  if (Array.isArray(this.questions)) {
    this.totalPoints = this.questions.reduce((sum, q) => sum + (Number(q.points) || 1), 0);
  }
  next();
});

quizSchema.index({ course: 1, endTime: 1 });
quizSchema.index({ course: 1, createdAt: -1 });

module.exports = mongoose.model('Quiz', quizSchema);
