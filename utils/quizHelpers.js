/**
 * Pure Quiz Helpers — shuffling, strict server-side timer & grading
 */

const shuffleArray = (items, rng = Math.random) => {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
};

const computeAttemptExpiry = (startedAt, timeLimitMinutes, quizEndTime) => {
  const startMs = new Date(startedAt).getTime();
  const durationEndMs = startMs + Number(timeLimitMinutes || 1) * 60_000;
  const quizEndMs = quizEndTime ? new Date(quizEndTime).getTime() : durationEndMs;
  return new Date(Math.min(durationEndMs, quizEndMs));
};

const isAttemptExpired = (expiresAt, now = new Date(), graceMs = 0) => {
  return new Date(now).getTime() > new Date(expiresAt).getTime() + graceMs;
};

const buildAttemptOrdering = (quiz, rng = Math.random) => {
  const questions = quiz?.questions || [];
  const rawIds = questions.map((q) => (q._id || q.id).toString());
  const questionOrder = quiz?.shuffleQuestions ? shuffleArray(rawIds, rng) : rawIds;

  const optionOrders = {};
  questions.forEach((q) => {
    const qId = (q._id || q.id).toString();
    const opts = Array.isArray(q.options) ? q.options : [];
    const baseIndices = opts.map((_, idx) => idx);
    optionOrders[qId] =
      quiz?.shuffleOptions && q.type === 'mcq' && baseIndices.length > 1
        ? shuffleArray(baseIndices, rng)
        : baseIndices;
  });

  return { questionOrder, optionOrders };
};

const getOrderForQuestion = (optionOrders, qId) => {
  if (!optionOrders) return null;
  if (typeof optionOrders.get === 'function') return optionOrders.get(qId);
  return optionOrders[qId];
};

// Strips correctOptionIndex and correctAnswerText completely before sending to students
const buildSanitizedQuestions = (quiz, attempt) => {
  const qMap = new Map();
  (quiz?.questions || []).forEach((q) => {
    const id = (q._id || q.id).toString();
    qMap.set(id, q);
  });

  const order = Array.isArray(attempt?.questionOrder) && attempt.questionOrder.length
    ? attempt.questionOrder
    : Array.from(qMap.keys());

  return order
    .map((qId) => {
      const q = qMap.get(qId.toString());
      if (!q) return null;

      const rawOptions = Array.isArray(q.options) ? q.options : [];
      const optOrder = getOrderForQuestion(attempt?.optionOrders, qId.toString());
      const displayedOptions = Array.isArray(optOrder) && optOrder.length === rawOptions.length
        ? optOrder.map((origIdx) => rawOptions[origIdx])
        : rawOptions;

      return {
        _id: qId.toString(),
        prompt: q.prompt,
        type: q.type || 'mcq',
        options: displayedOptions,
        points: Number(q.points) || 1,
      };
    })
    .filter(Boolean);
};

const gradeQuizAttempt = (quiz, attempt, incomingAnswers = null) => {
  const answersList = Array.isArray(incomingAnswers) ? incomingAnswers : (attempt?.answers || []);
  const answerMap = new Map();
  answersList.forEach((a) => {
    if (a && a.questionId) {
      answerMap.set(a.questionId.toString(), a);
    }
  });

  let score = 0;
  let maxScore = 0;
  let gradedCount = 0;

  (quiz?.questions || []).forEach((q) => {
    const qId = (q._id || q.id).toString();
    const pts = Number(q.points) || 1;
    maxScore += pts;

    const ans = answerMap.get(qId);
    if (!ans) return;

    const type = q.type || 'mcq';
    if (type === 'short') {
      const expected = String(q.correctAnswerText || '').trim().toLowerCase();
      const actual = String(ans.textAnswer || '').trim().toLowerCase();
      if (actual) gradedCount += 1;
      if (expected && actual && expected === actual) {
        score += pts;
      }
      return;
    }

    if (ans.selectedIndex !== null && ans.selectedIndex !== undefined && ans.selectedIndex !== '') {
      gradedCount += 1;
      const dispIdx = Number(ans.selectedIndex);
      const optOrder = getOrderForQuestion(attempt?.optionOrders, qId);
      const originalIndex = Array.isArray(optOrder) && dispIdx >= 0 && dispIdx < optOrder.length
        ? optOrder[dispIdx]
        : dispIdx;

      if (q.correctOptionIndex !== null && q.correctOptionIndex !== undefined && originalIndex === Number(q.correctOptionIndex)) {
        score += pts;
      }
    }
  });

  const roundedScore = Math.round(score * 100) / 100;
  const roundedMax = Math.round(maxScore * 100) / 100;
  const percentage = roundedMax > 0 ? Math.round((roundedScore / roundedMax) * 1000) / 10 : 0;

  return {
    score: roundedScore,
    maxScore: roundedMax,
    percentage,
    gradedCount,
  };
};

module.exports = {
  shuffleArray,
  computeAttemptExpiry,
  isAttemptExpired,
  buildAttemptOrdering,
  buildSanitizedQuestions,
  gradeQuizAttempt,
};
