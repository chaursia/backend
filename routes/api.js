const express = require('express');
const { secureFetch } = require('../services/apiService');
const { loadAcademicSession } = require('../config/appConfig');

const router = express.Router();

const { db, supabase } = require('../db');
const sessionStore = require('../utils/sessionStore');

// Helper to determine status code
const handleError = (res, error) => {
    if (error.message.includes('Session expired') || error.message.includes('Invalid')) {
        return res.status(401).json({ error: error.message });
    }
    return res.status(500).json({ error: error.message });
};

// Middleware: Extract and enforce valid session footprint for all /api endpoints
router.use(async (req, res, next) => {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) {
        return res.status(401).json({ error: 'Unauthorized: Missing x-session-id header.' });
    }
    req.sessionId = sessionId; 

    try {
        const session = sessionStore.decrypt(sessionId);
        if (!session || !session.user_id) {
            return res.status(401).json({ error: 'Invalid or malformed session footprint.' });
        }
        req.userId = session.user_id;

        // 1. Check Turso DB & Update DAU
        // Use RETURNING to capture their college_id efficiently in one swoop.
        const userRes = await db.execute({
            sql: "UPDATE users SET last_active_at = CURRENT_TIMESTAMP WHERE id = ? RETURNING college_id",
            args: [session.user_id]
        });

        if (userRes.rows.length === 0) {
            // User was deleted entirely via the Admin Panel User Management
            return res.status(403).json({ error: 'Your account has been deleted by an administrator.' });
        }

        const collegeId = userRes.rows[0].college_id;

        // 2. Parallel check: Admin bans & Global Maintenance Mode
        const [settingsRes, banRes] = await Promise.all([
            supabase.from('feature_settings').select('maintenance_mode, maintenance_message').eq('id', 1).single(),
            supabase.from('user_bans').select('reason').eq('college_id', collegeId).eq('is_active', true).maybeSingle()
        ]);

        if (settingsRes.data && settingsRes.data.maintenance_mode) {
            return res.status(503).json({ error: settingsRes.data.maintenance_message || 'System is currently under maintenance.' });
        }

        if (banRes.data) {
            return res.status(403).json({ error: 'Your account is suspended.', reason: banRes.data.reason });
        }

    } catch(err) {
        console.error('API Verification Error:', err.message);
        return res.status(401).json({ error: 'Session verification failed.' });
    }
    
    next();
});

// GET /api/profile
router.get('/profile', async (req, res) => {
    try {
        const data = await secureFetch('/profile', req.sessionId, res);
        
        // --- Merge Local Profile Data (Turso) ---
        // The upstream API often lacks profile pictures. We inject our own Turso/Cloudinary images.
        try {
            const session = sessionStore.decrypt(req.sessionId);
            if (session && session.user_id) {
                const localUser = await db.execute({
                    sql: "SELECT profile_image FROM users WHERE id = ?",
                    args: [session.user_id]
                });
                
                if (localUser.rows.length > 0 && localUser.rows[0].profile_image) {
                    // Upstream response can be { data: { ... } } or { ... }
                    if (data.data) {
                        data.data.picture = localUser.rows[0].profile_image;
                    } else {
                        data.picture = localUser.rows[0].profile_image;
                    }
                }
            }
        } catch (dbErr) {
            console.warn('⚠️ profile_image merge failed:', dbErr.message);
        }

        res.json(data);
    } catch (error) { handleError(res, error); }
});

// GET /api/attendance/overall
router.get('/attendance/overall', async (req, res) => {
    try {
        const data = await secureFetch('/my/final/attendances', req.sessionId, res);
        res.json(data);
    } catch (error) { handleError(res, error); }
});

// GET /api/attendance/monthly
router.get('/attendance/monthly', async (req, res) => {
    try {
        const { month } = req.query;
        if (!month) {
            return res.status(400).json({ error: 'Missing required query parameter "month".' });
        }
        // The app only sends `month`, so the session must be resolved server-side.
        // It was hardcoded to "2025-2026", which had expired; the college API
        // returns no rows for a stale academic year, so the app rendered
        // "No history for this month." with no error anywhere.
        const session = await loadAcademicSession(req.query.session);
        const data = await secureFetch(
            `/my/attendances?month=${encodeURIComponent(month)}&session=${encodeURIComponent(session)}`,
            req.sessionId, res
        );
        res.json(data);
    } catch (error) { handleError(res, error); }
});

// GET /api/notifications
router.get('/notifications', async (req, res) => {
    try {
        const data = await secureFetch('/notifications', req.sessionId, res);
        res.json(data);
    } catch (error) { handleError(res, error); }
});

// GET /api/information
router.get('/information', async (req, res) => {
    try {
        const data = await secureFetch('/college/information', req.sessionId, res);
        res.json(data);
    } catch (error) { handleError(res, error); }
});

// GET /api/timetable
router.get('/timetable', async (req, res) => {
    try {
        // Same stale-session problem as /attendance/monthly: timetable data is
        // keyed by academic year, so "2025-2026" returned nothing.
        const session = await loadAcademicSession(req.query.session);
        const { id = "14" } = req.query;
        const data = await secureFetch(
            `/student/timetables/${encodeURIComponent(session)}/${encodeURIComponent(id)}`,
            req.sessionId, res
        );
        res.json(data);
    } catch (error) { handleError(res, error); }
});

// GET /api/calendar
router.get('/calendar', async (req, res) => {
    try {
        // Read the saved calendar source from app_config (set in admin panel)
        let source = 'proxied';
        try {
            const cfg = await db.execute({ sql: "SELECT value FROM app_config WHERE key = 'calendar_source'", args: [] });
            if (cfg.rows.length > 0 && cfg.rows[0].value) source = cfg.rows[0].value;
        } catch (_) {}

        if (source === 'custom') {
            const eventsRes = await db.execute({
                sql: 'SELECT * FROM calendar_events ORDER BY date ASC, id ASC',
                args: []
            });
            return res.json({ source: 'custom', events: eventsRes.rows });
        }

        const session = await loadAcademicSession(req.query.session);
        const title = req.query.title || "";
        const data = await secureFetch(
            `/student/calendardayslist/${encodeURIComponent(session)}?title=${encodeURIComponent(title)}`,
            req.sessionId, res
        );
        data.source = 'proxied';
        res.json(data);
    } catch (error) { handleError(res, error); }
});

// GET /api/class
router.get('/class', async (req, res) => {
    try {
        const session = sessionStore.decrypt(req.sessionId);
        if (!session || !session.user_id) {
            return res.status(401).json({ error: 'Invalid session' });
        }

        const userRes = await db.execute({
            sql: 'SELECT section, semester FROM users WHERE id = ?',
            args: [session.user_id]
        });

        if (userRes.rows.length === 0) {
            return res.status(404).json({ error: 'User not found' });
        }

        const { section, semester } = userRes.rows[0];
        if (!section) {
            return res.status(400).json({ error: 'No section assigned to your account' });
        }

        const students = await db.execute({
            sql: 'SELECT name, roll_no, profile_image, phone FROM users WHERE section = ? AND semester = ? ORDER BY roll_no ASC',
            args: [section, semester]
        });

        res.json({
            section,
            semester,
            total: students.rows.length,
            students: students.rows
        });
    } catch (error) { handleError(res, error); }
});

// POST /api/bug-reports
// Submit a bug report: { "title": "...", "message": "..." }
router.post('/bug-reports', async (req, res) => {
    try {
        const { title, message } = req.body || {};
        const cleanTitle = typeof title === 'string' ? title.trim() : '';
        const cleanMessage = typeof message === 'string' ? message.trim() : '';

        if (!cleanTitle || !cleanMessage) {
            return res.status(400).json({ error: 'Both title and message are required.' });
        }
        if (cleanTitle.length > 200) {
            return res.status(400).json({ error: 'Title is too long (max 200 characters).' });
        }
        if (cleanMessage.length > 5000) {
            return res.status(400).json({ error: 'Message is too long (max 5000 characters).' });
        }

        // Abuse guard: cap how many unreviewed reports one account can pile up.
        const openRes = await db.execute({
            sql: "SELECT COUNT(*) as count FROM bug_reports WHERE user_id = ? AND status = 'open'",
            args: [req.userId]
        });
        if ((openRes.rows[0]?.count || 0) >= 10) {
            return res.status(429).json({ error: 'Too many open bug reports. Please wait for them to be reviewed.' });
        }

        const result = await db.execute({
            sql: 'INSERT INTO bug_reports (user_id, title, message) VALUES (?, ?, ?)',
            args: [req.userId, cleanTitle, cleanMessage]
        });

        res.status(201).json({
            success: true,
            id: Number(result.lastInsertRowid),
            message: 'Bug report submitted. Thank you!'
        });
    } catch (error) { handleError(res, error); }
});

// GET /api/bug-reports
// The caller's own reports and their status.
router.get('/bug-reports', async (req, res) => {
    try {
        const result = await db.execute({
            sql: `SELECT id, title, status, created_at, updated_at
                  FROM bug_reports WHERE user_id = ?
                  ORDER BY id DESC LIMIT 50`,
            args: [req.userId]
        });
        res.json({ reports: result.rows });
    } catch (error) { handleError(res, error); }
});

module.exports = router;
