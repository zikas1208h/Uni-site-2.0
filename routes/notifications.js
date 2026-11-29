const express = require('express');
const router = express.Router();
const Notification = require('../models/Notification');
const { auth } = require('../middleware/auth');
const { sendError } = require('../utils/errorResponse');
const sc = require('../utils/serverCache');
const notificationHub = require('../utils/notificationHub');

// ── GET /notifications/stream — Authenticated simultaneous SSE stream ────────
router.get('/stream', auth, async (req, res) => {
  try {
    if (process.env.VERCEL) {
      res.setHeader('X-Realtime-Mode', 'polling');
      return res.status(204).end();
    }
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }

    const unreadCount = await Notification.countDocuments({
      recipient: req.userId,
      isRead: false,
    });

    res.write(`event: init\ndata: ${JSON.stringify({ unreadCount, serverTime: new Date().toISOString() })}\n\n`);
    if (typeof res.flush === 'function') res.flush();

    notificationHub.addClient(req.userId.toString(), res);
  } catch (e) {
    if (!res.headersSent) {
      return sendError(res, 500, 'Error opening notification stream', e);
    }
  }
});

// ── GET /notifications — current user's notifications ────────────────────────
router.get('/', auth, async (req, res) => {
  try {
    const notifications = await Notification.find({ recipient: req.userId })
      .populate('course', 'courseCode courseName')
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();
    const unreadCount = await Notification.countDocuments({ recipient: req.userId, isRead: false });
    res.json({ notifications, unreadCount });
  } catch (e) {
    return sendError(res, 500, 'Error fetching notifications', e);
  }
});

// ── GET /notifications/unread-count — fast cached badge count ─────────────────
router.get('/unread-count', auth, async (req, res) => {
  try {
    const cacheKey = `notif:unread:${req.userId}`;
    const count = await sc.getOrSet(
      cacheKey,
      () => Notification.countDocuments({ recipient: req.userId, isRead: false }),
      sc.TTL.UNREAD_COUNT
    );
    res.json({ count });
  } catch (e) {
    return sendError(res, 500, 'Error fetching notification count', e);
  }
});

// ── PATCH /notifications/read-all — mark all as read ─────────────────────────
router.patch('/read-all', auth, async (req, res) => {
  try {
    await Notification.updateMany({ recipient: req.userId, isRead: false }, { isRead: true });
    sc.del(`notif:unread:${req.userId}`);
    notificationHub.emitToUser(req.userId.toString(), 'sync', { action: 'read_all' });
    res.json({ success: true });
  } catch (e) {
    return sendError(res, 500, 'Error marking all as read', e);
  }
});

// ── PATCH /notifications/:id/read — mark one as read ──────────────────────────
router.patch('/:id/read', auth, async (req, res) => {
  try {
    await Notification.findOneAndUpdate(
      { _id: req.params.id, recipient: req.userId },
      { isRead: true }
    );
    sc.del(`notif:unread:${req.userId}`);
    notificationHub.emitToUser(req.userId.toString(), 'sync', { action: 'read', id: req.params.id });
    res.json({ success: true });
  } catch (e) {
    return sendError(res, 500, 'Error marking notification as read', e);
  }
});

// ── DELETE /notifications/:id — delete one ────────────────────────────────────
router.delete('/:id', auth, async (req, res) => {
  try {
    await Notification.findOneAndDelete({ _id: req.params.id, recipient: req.userId });
    sc.del(`notif:unread:${req.userId}`);
    notificationHub.emitToUser(req.userId.toString(), 'sync', { action: 'delete', id: req.params.id });
    res.json({ success: true });
  } catch (e) {
    return sendError(res, 500, 'Error deleting notification', e);
  }
});

module.exports = router;
