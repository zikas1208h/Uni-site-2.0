/**
 * Shared Grade & CGPA Calculation Helpers
 *
 * Handles both current nested `semesterGrade` documents and legacy top-level
 * grade documents consistently across courses, dashboard, and grades routes.
 */

/**
 * Extract effective finalization status, letter grade, and gradePoint from a Grade doc.
 */
const getEffectiveGrade = (g) => {
  if (!g) return { isFinalized: false, grade: null, gradePoint: null };
  const sg = g.semesterGrade;

  if (sg) {
    if (sg.isFinalized === true) {
      return {
        isFinalized: true,
        grade: sg.grade ?? null,
        gradePoint: Number(sg.gradePoint ?? 0),
      };
    }
    if (
      sg.isFinalized === false &&
      (sg.finalScore != null ||
        sg.practicalScore != null ||
        (Array.isArray(g.classwork) && g.classwork.length > 0) ||
        g.grade == null)
    ) {
      return { isFinalized: false, grade: null, gradePoint: null };
    }
  }

  // Legacy top-level grade fields (pre-semesterGrade schema)
  if (g.grade != null && (!sg || sg.grade == null)) {
    return {
      isFinalized: true,
      grade: g.grade,
      gradePoint: Number(g.gradePoint ?? 0),
    };
  }

  return { isFinalized: false, grade: null, gradePoint: null };
};

/**
 * True when a grade doc represents an active failed retake in progress
 * (student failed previously with F and re-enrolled).
 */
const isActiveFailedRetake = (g, eff = getEffectiveGrade(g)) =>
  Boolean(g?.isRetake && eff.gradePoint === 0 && eff.grade === 'F');

/**
 * Compute student CGPA, earned/attempted credits, and finalized course set.
 */
const computeStudentCGPA = (grades = []) => {
  let totalPoints = 0;
  let totalCredits = 0;
  let pendingCount = 0;
  let finalizedGradeCount = 0;
  const finalizedCourseIds = new Set();

  (grades || []).forEach(g => {
    const eff = getEffectiveGrade(g);
    const activeRetakeF = isActiveFailedRetake(g, eff);

    if (eff.isFinalized && !activeRetakeF) {
      finalizedGradeCount++;
      const cid = (g.course?._id || g.course)?.toString();
      if (cid) finalizedCourseIds.add(cid);
    }

    if (!g.course?.credits) return;
    if (activeRetakeF) return;
    if (!eff.isFinalized) {
      pendingCount++;
      return;
    }

    totalPoints += eff.gradePoint * g.course.credits;
    totalCredits += g.course.credits;
  });

  const cgpa = totalCredits > 0 ? parseFloat((totalPoints / totalCredits).toFixed(2)) : 0;
  return {
    cgpa,
    totalCredits,
    pendingCount,
    finalizedCourseIds,
    realGradeCount: finalizedGradeCount,
  };
};

/**
 * Credit hours eligibility limit based on CGPA.
 * First-term students with no finalized grades get 21 credit hours.
 */
const getCreditHoursLimit = (cgpa, hasNoGrades = false) => {
  if (hasNoGrades) return 21;
  if (cgpa >= 3.0) return 21;
  if (cgpa >= 2.0) return 15;
  if (cgpa >= 1.0) return 12;
  return 9;
};

const getAcademicStanding = (cgpa, hasNoGrades = false) => {
  if (hasNoGrades) return 'First Term';
  if (cgpa >= 3.4) return 'Good Standing';
  if (cgpa >= 3.0) return 'Satisfactory';
  if (cgpa >= 2.0) return 'Pass';
  if (cgpa >= 1.0) return 'Below Average';
  return 'Probation';
};

module.exports = {
  getEffectiveGrade,
  isActiveFailedRetake,
  computeStudentCGPA,
  getCreditHoursLimit,
  getAcademicStanding,
};
