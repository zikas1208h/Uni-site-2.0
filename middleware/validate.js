/**
 * Centralized Zod request validation middleware.
 */
const validateBody = (schema) => (req, res, next) => {
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues?.[0];
    const field = firstIssue?.path?.join('.');
    const message = firstIssue
      ? (field ? `${field}: ${firstIssue.message}` : firstIssue.message)
      : 'Invalid request payload';
    return res.status(400).json({
      success: false,
      message,
      errors: parsed.error.issues.map((i) => ({
        path: i.path.join('.'),
        message: i.message,
      })),
    });
  }
  req.body = parsed.data;
  next();
};

module.exports = { validateBody };
