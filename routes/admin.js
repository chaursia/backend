const express = require('express');
const { db, supabase } = require('../db');
const { requireAdmin, isAuthorizedAdminEmail } = require('../middleware/adminAuth');
const { csrfProtection } = require('../middleware/csrf');
const { loginLimiter, recordLoginFailure, clearLoginFailures } = require('../middleware/rateLimit');
const { createSupabaseServerClient } = require('../utils/supabaseServer');
const sysLogger = require('../utils/logger');
const { logActivity } = require('../utils/activityLogger');
const {
    loadAcademicSession,
    deriveAcademicSession,
    invalidateAcademicSession,
    ACADEMIC_SESSION_KEY,
    isValidAcademicSession
} = require('../config/appConfig');
const { sendBulkEmail, sendPersonalizedEmail, checkSmtpConnection } = require('../utils/mailer');
const multer = require('multer');
const fs = require('fs');
const crypto = require('crypto');
const { uploadToCloudinary, deleteFromCloudinary } = require('../services/cloudinaryService');
const { getApiKey: getByseApiKey } = require('../services/byseService');
const { deleteFile: deleteFromB2 } = require('../services/b2Service');

// Configure Multer for email attachments
// NOTE: Use /tmp for Vercel serverless compatibility (read-only filesystem)
const upload = multer({ 
    dest: '/tmp/mail-temp/',
    limits: { fileSize: 5 * 1024 * 1024 } // 5MB limit per file
});

// Configure Multer for social uploads (Memory storage)
const socialUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 500 * 1024 * 1024 } // 500MB limit (videos can be large)
});

const libraryUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 50 * 1024 * 1024 } // 50MB limit for library docs
});

// Banner images for announcements
const bannerUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
    fileFilter: (req, file, cb) => {
        if (file.mimetype.startsWith('image/')) cb(null, true);
        else cb(new Error('Only image files are allowed for the banner.'), false);
    }
});

const router = express.Router();

// NOTE: getOAuthRedirectUrl() was removed with the Discord/GitHub OAuth flow.
// Admin login is now email + password, so there is no redirect URL to build and
// no reliance on the client-supplied Host header (which had allowed a crafted
// Host to send the OAuth redirect at an attacker's domain).
// APP_URL is no longer required for admin login.

// Dual AJAX / redirect response helper
function respondOrRedirect(req, res, redirectUrl, data, err) {
    if (err) {
        const msg = typeof err === 'string' ? err : (err.message || JSON.stringify(err));
        if (req.xhr || req.get('Accept')?.includes('json'))
            return res.status(500).json({ error: msg });
        return res.status(500).send(msg);
    }
    if (req.xhr || req.get('Accept')?.includes('json'))
        return res.json({ success: true, ...data });
    res.redirect(redirectUrl);
}

// Apply admin protection to all routes in this file
router.use(requireAdmin);

// CSRF protection for every state-changing request (login is exempt inside).
router.use(csrfProtection);

// Role enforcement.
//   viewer      → read-only (except logout)
//   moderator   → day-to-day actions, but no settings or account deletion
//   super_admin → everything
const isSafeMethod = (m) => ['GET', 'HEAD', 'OPTIONS'].includes(m);
router.use((req, res, next) => {
    const path = req.path || '';
    if (path === '/login' || path === '/logout') return next();

    if (req.adminRole === 'viewer' && !isSafeMethod(req.method)) {
        return res.status(403).send('Your admin role is read-only (viewer).');
    }

    if (req.adminRole !== 'super_admin') {
        const restricted =
            path.startsWith('/app-settings') ||
            path.startsWith('/app-update') ||
            path.startsWith('/media-settings');
        const deletingUser =
            /^\/users\/[^/]+\/action$/.test(path) && req.body && req.body._action === 'delete';

        if (restricted || deletingUser) {
            return res.status(403).send('This action requires the super admin role.');
        }
    }

    next();
});

// Keep the UI honest: a mutation invalidates the cached dashboard/sidebar
// aggregates immediately instead of waiting for the TTL, and admin responses
// are never served from the browser cache.
router.use((req, res, next) => {
    if (!isSafeMethod(req.method)) {
        dashboardCache = { data: null, at: 0 };
        sidebarCountsCache = { banned: 0, pendingReports: 0, openBugReports: 0, at: 0 };
    } else {
        res.set('Cache-Control', 'no-store');
    }
    next();
});

// Sidebar badge counts.
// These were two remote queries executed SEQUENTIALLY on every admin request -
// the biggest per-page latency cost, paid even by JSON polling endpoints that
// never render the sidebar. Now fetched in parallel, cached briefly, and only
// for actual HTML page loads.
let sidebarCountsCache = { banned: 0, pendingReports: 0, openBugReports: 0, at: 0 };
const SIDEBAR_COUNTS_TTL_MS = 30 * 1000;

async function getSidebarCounts() {
    if (Date.now() - sidebarCountsCache.at < SIDEBAR_COUNTS_TTL_MS) return sidebarCountsCache;

    const [bansRes, reportsRes, bugsRes] = await Promise.allSettled([
        supabase.from('user_bans').select('id', { count: 'exact' }).eq('is_active', true),
        db.execute("SELECT COUNT(*) as count FROM post_reports WHERE status = 'pending'"),
        db.execute("SELECT COUNT(*) as count FROM bug_reports WHERE status = 'open'")
    ]);

    sidebarCountsCache = {
        banned: bansRes.status === 'fulfilled' && !bansRes.value.error
            ? (bansRes.value.count || 0)
            : sidebarCountsCache.banned,
        pendingReports: reportsRes.status === 'fulfilled'
            ? (reportsRes.value.rows[0]?.count || 0)
            : sidebarCountsCache.pendingReports,
        openBugReports: bugsRes.status === 'fulfilled'
            ? (bugsRes.value.rows[0]?.count || 0)
            : sidebarCountsCache.openBugReports,
        at: Date.now()
    };
    return sidebarCountsCache;
}

// Add Template Globals (Sidebar helpers)
router.use(async (req, res, next) => {
    res.locals.currentPath = req.path;
    res.locals.adminUser = req.adminUser;
    
    // Pass public Supabase config to frontend for Realtime
    res.locals.supabaseConfig = {
        url: process.env.SUPABASE_URL,
        anonKey: process.env.SUPABASE_ANON_KEY
    };

    res.locals.bannedCount = 0;
    res.locals.pendingReportsCount = 0;
    res.locals.openBugReportsCount = 0;

    // Browser navigations send Accept: text/html; fetch/XHR calls do not.
    const wantsHtml = req.method === 'GET' && (req.get('Accept') || '').includes('text/html');
    if (wantsHtml) {
        const counts = await getSidebarCounts();
        res.locals.bannedCount = counts.banned;
        res.locals.pendingReportsCount = counts.pendingReports;
        res.locals.openBugReportsCount = counts.openBugReports;
    }

    next();
});

// ─────────────────────────────────────────────
//  LIVE ACTIVITY
// ─────────────────────────────────────────────

router.get('/activity', async (req, res) => {
    try {
        const { data: history } = await supabase
            .from('activity_feed')
            .select('*')
            .order('created_at', { ascending: false })
            .limit(20);

        res.render('live-activity', { 
            history: history || []
        });
    } catch (err) {
        res.status(500).send('Error loading activity feed');
    }
});

// ─────────────────────────────────────────────
//  HELPERS
// ─────────────────────────────────────────────

async function logAudit(adminUser, action, targetType, targetId, metadata = {}) {
    try {
        await supabase.from('admin_audit_logs').insert({
            admin_id: adminUser?.id,
            admin_email: adminUser?.email,
            action,
            target_type: targetType,
            target_id: String(targetId),
            metadata
        });
    } catch (e) {
        console.error('Audit log failed:', e.message);
    }
}

async function getAppSettings() {
    try {
        const { data, error } = await supabase
            .from('app_settings')
            .select('*')
            .eq('is_current', true)
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle();
        
        if (error) throw error;
        // Strict database priority. Fallback to a safe minimum if DB is empty.
        return data || { version: '1.0.0', force: false, message: 'Settings initialized.', download_url: '#' };
    } catch (e) {
        console.error('Critical: Failed to fetch App Settings from Supabase:', e.message);
        return { version: '0.0.0', force: false, message: 'System error fetching settings.', download_url: '#' };
    }
}

/**
 * Ensures the SYSTEM_ADMIN user exists in Turso for social posting.
 */
async function ensureAdminUser() {
    try {
        const adminRes = await db.execute({
            sql: "SELECT id FROM users WHERE college_id = 'SYSTEM_ADMIN'",
            args: []
        });

        if (adminRes.rows.length === 0) {
            console.log('[Admin] Initializing SYSTEM_ADMIN record...');
            await db.execute({
                sql: "INSERT INTO users (college_id, name, profile_image, profile_complete) VALUES ('SYSTEM_ADMIN', 'Official Admin', '', 1)",
                args: []
            });
            return await ensureAdminUser(); // Recursive call to get the new ID
        }
        return adminRes.rows[0].id;
    } catch (e) {
        console.error('[Admin] Failed to ensure admin user:', e.message);
        return null;
    }
}

// ─────────────────────────────────────────────
//  AUTHENTICATION (Public)
// ─────────────────────────────────────────────

router.get('/login', (req, res) => {
    res.render('login', {
        error: req.query.error || null,
        email: req.query.email || '',
        next: typeof req.query.next === 'string' && req.query.next.startsWith('/admin')
            ? req.query.next
            : null
    });
});

/**
 * POST /login — email + password sign-in.
 *
 * Replaces the previous Discord/GitHub OAuth flow. Authentication is delegated
 * to Supabase Auth so the existing cookie-based session and the allowlist in
 * requireAdmin keep working unchanged; only the credential exchange moved from
 * an OAuth redirect to a form post.
 */
router.post('/login', loginLimiter, async (req, res) => {
    // JSON clients (e.g. the mobile app or a script) get JSON back instead of
    // a redirect, matching respondOrRedirect's convention elsewhere.
    const wantsJson = req.xhr || (req.get('Accept') || '').includes('json');
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');

    if (!email || !password) {
        const msg = 'Email and password are required.';
        return wantsJson
            ? res.status(400).json({ error: msg })
            : res.redirect('/admin/login?error=' + encodeURIComponent(msg));
    }

    try {
        const supabaseServer = createSupabaseServerClient(req, res);
        const { data, error } = await supabaseServer.auth.signInWithPassword({
            email,
            password
        });

        if (error || !data?.user) {
            // Deliberately vague: do not reveal whether the email exists or the
            // password was merely wrong.
            recordLoginFailure(req);
            console.warn(`[admin/login] Failed sign-in attempt for ${email}: ${error?.message}`);
            const msg = 'Invalid email or password.';
            return wantsJson
                ? res.status(401).json({ error: msg })
                : res.redirect('/admin/login?error=' + encodeURIComponent(msg) +
                    '&email=' + encodeURIComponent(email));
        }

        // Reject disallowed accounts here rather than letting them in and
        // bouncing them out on the next request.
        if (!isAuthorizedAdminEmail(data.user.email)) {
            await supabaseServer.auth.signOut();
            recordLoginFailure(req);
            console.warn(`[admin/login] Access Denied: ${data.user.email}`);
            const msg = 'Access denied. This account is not authorized for the admin panel.';
            return wantsJson
                ? res.status(403).json({ error: msg })
                : res.redirect('/admin/login?error=' + encodeURIComponent(msg));
        }

        clearLoginFailures(req);

        logActivity('admin_login', 'Admin Login', `${data.user.email} signed in to the admin panel.`, {
            icon: 'shield',
            color: 'indigo',
            metadata: { email: data.user.email }
        }).catch(() => {});

        await logAudit({ id: data.user.id, email: data.user.email }, 'admin_login', 'admin', data.user.id);

        return wantsJson
            ? res.json({ success: true })
            : res.redirect('/admin');
    } catch (err) {
        console.error('Admin login error:', err.message);
        const msg = 'Login failed. Please try again.';
        return wantsJson
            ? res.status(500).json({ error: msg })
            : res.redirect('/admin/login?error=' + encodeURIComponent(msg));
    }
});

// NOTE: a duplicate `GET /logout` used to be declared here as well. Logout is
// state-changing, and SameSite=Lax still sends cookies on top-level GET
// navigation, so a GET logout is trivially triggerable cross-site (an <img> or
// window.open). Only the POST handler below exists now, and the sidebar posts
// to it from a form.

// ─────────────────────────────────────────────
//  DASHBOARD
// ─────────────────────────────────────────────

// Short-lived cache for the dashboard aggregates: COUNT(*) over several tables
// on every page load is needless load when the numbers barely change.
let dashboardCache = { data: null, at: 0 };
const DASHBOARD_CACHE_MS = 30 * 1000;

router.get('/', async (req, res) => {
    try {
        if (dashboardCache.data && Date.now() - dashboardCache.at < DASHBOARD_CACHE_MS) {
            return res.render('dashboard', dashboardCache.data);
        }

        const [
            usersCountRes, profilesCompletedRes, recentUsersRes, activeTodayRes, bansRes,
            facultyRes, eventsRes, postsRes
        ] = await Promise.all([
            db.execute('SELECT COUNT(*) as count FROM users'),
            db.execute('SELECT COUNT(*) as count FROM users WHERE profile_complete = 1'),
            db.execute('SELECT name, roll_no, email, course, semester, section, created_at FROM users ORDER BY id DESC LIMIT 6'),
            db.execute("SELECT COUNT(*) as count FROM users WHERE last_active_at >= datetime('now', '-1 day')"),
            supabase.from('user_bans').select('id', { count: 'exact' }).eq('is_active', true),
            db.execute('SELECT COUNT(*) as count FROM faculty'),
            db.execute('SELECT COUNT(*) as count FROM calendar_events'),
            db.execute('SELECT COUNT(*) as count FROM social_posts'),
        ]);

        const appSettings = await getAppSettings();

        const totalUsers = usersCountRes.rows[0].count;
        const profilesDone = profilesCompletedRes.rows[0].count;

        const viewData = {
            stats: {
                totalUsers,
                profilesCompleted: profilesDone,
                profileRate: totalUsers > 0 ? Math.round((profilesDone / totalUsers) * 100) : 0,
                dau:              activeTodayRes.rows[0].count,
                activeBans:       bansRes.count || 0,
                totalFaculty:     facultyRes.rows[0].count,
                totalEvents:      eventsRes.rows[0].count,
                totalPosts:       postsRes.rows[0].count,
            },
            recentUsers: recentUsersRes.rows,
            appVersion:  appSettings.version,
            appForce:    appSettings.force,
        };

        dashboardCache = { data: viewData, at: Date.now() };
        res.render('dashboard', viewData);
    } catch (err) {
        console.error('Dashboard Error:', err);
        res.status(500).send('Internal Server Error');
    }
});

// NOTE: a byte-identical `GET /logout` was previously declared twice in this
// file (the first registration always won). Only one remains. It is a
// state-changing GET, so the logout link should be a POST — see below.

// POST /logout — state-changing logout that cannot be triggered by a
// cross-site link or an <img> tag (SameSite=Lax still permits top-level GET
// navigation with cookies).
router.post('/logout', async (req, res) => {
    const supabaseServer = createSupabaseServerClient(req, res);
    await supabaseServer.auth.signOut();
    res.redirect('/admin/login');
});

// ─────────────────────────────────────────────
//  USERS MANAGEMENT
// ─────────────────────────────────────────────

router.get('/users', async (req, res) => {
    const page = parseInt(req.query.page) || 1;
    const limit = 15;
    const offset = (page - 1) * limit;
    const search = req.query.q || '';
    const status = req.query.status || ''; // 'complete', 'incomplete'

    try {
        // Build query
        let sql = 'SELECT * FROM users WHERE 1=1';
        let countSql = 'SELECT COUNT(*) as count FROM users WHERE 1=1';
        const args = [];

        if (search) {
            const pattern = `%${search}%`;
            sql += ' AND (name LIKE ? OR email LIKE ? OR roll_no LIKE ? OR college_id LIKE ?)';
            countSql += ' AND (name LIKE ? OR email LIKE ? OR roll_no LIKE ? OR college_id LIKE ?)';
            args.push(pattern, pattern, pattern, pattern);
        }

        if (status === 'complete') {
            sql += ' AND profile_complete = 1';
            countSql += ' AND profile_complete = 1';
        } else if (status === 'incomplete') {
            sql += ' AND (profile_complete = 0 OR profile_complete IS NULL)';
            countSql += ' AND (profile_complete = 0 OR profile_complete IS NULL)';
        }

        sql += ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
        const queryArgs = [...args, limit, offset];

        const [usersRes, countRes] = await Promise.all([
            db.execute({ sql, args: queryArgs }),
            db.execute({ sql: countSql, args })
        ]);

        const totalUsers = countRes.rows[0].count;
        const totalPages = Math.ceil(totalUsers / limit);

        res.render('users', {
            users: usersRes.rows,
            page,
            totalPages,
            totalUsers,
            search,
            status
        });
    } catch (err) {
        res.status(500).send('Error loading users: ' + err.message);
    }
});

router.get('/users/export-csv', async (req, res) => {
    try {
        const { rows } = await db.execute('SELECT * FROM users ORDER BY created_at DESC');
        if (rows.length === 0) return res.status(404).send('No users found to export.');

        const headers = ['id', 'college_id', 'roll_no', 'name', 'email', 'course', 'branch', 'semester', 'section', 'phone', 'barcode_id', 'profile_complete', 'created_at'];
        const csv = [headers.join(',')];
        for (const u of rows) {
            csv.push(headers.map(h => {
                const val = u[h] != null ? String(u[h]).replace(/"/g, '""') : '';
                return `"${val}"`;
            }).join(','));
        }

        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', 'attachment; filename="users-export.csv"');
        res.send(csv.join('\n'));
    } catch (err) {
        res.status(500).send('Export failed: ' + err.message);
    }
});

router.get('/users/:id', async (req, res) => {
    try {
        const userRes = await db.execute({
            sql: 'SELECT * FROM users WHERE id = ?',
            args: [req.params.id]
        });

        if (userRes.rows.length === 0) return res.status(404).send('User not found');
        const user = userRes.rows[0];

        // Current ban + full ban history for this student
        const [{ data: ban }, { data: banHistory }] = await Promise.all([
            supabase
                .from('user_bans')
                .select('*')
                .eq('college_id', user.college_id)
                .eq('is_active', true)
                .maybeSingle(),
            supabase
                .from('user_bans')
                .select('*')
                .eq('college_id', user.college_id)
                .order('created_at', { ascending: false })
                .limit(20)
        ]);

        res.render('user-detail', {
            user,
            ban,
            banHistory: banHistory || [],
            flash: req.query.banned ? { type: 'success', message: 'User has been banned.' } :
                   req.query.unbanned ? { type: 'success', message: 'Ban has been lifted.' } :
                   req.query.saved ? { type: 'success', message: 'Profile updated successfully.' } : null
        });
    } catch (err) {
        res.status(500).send('Error: ' + err.message);
    }
});

router.get('/users/:id/edit', async (req, res) => {
    try {
        const userRes = await db.execute({
            sql: 'SELECT * FROM users WHERE id = ?',
            args: [req.params.id]
        });
        if (userRes.rows.length === 0) return res.status(404).send('User not found');
        res.render('user-edit', { user: userRes.rows[0], success: req.query.saved || null });
    } catch (err) {
        res.status(500).send('Error: ' + err.message);
    }
});

router.post('/users/:id/edit', async (req, res) => {
    const { name, roll_no, email, phone, course, branch, semester, section, barcode_id, profile_image, profile_complete } = req.body;
    try {
        // Every field the edit form submits is persisted. Previously section,
        // phone, profile_image and profile_complete were silently dropped.
        await db.execute({
            sql: `UPDATE users SET
                    name = ?, roll_no = ?, email = ?, phone = ?, course = ?, branch = ?,
                    semester = ?, section = ?, barcode_id = ?, profile_image = ?,
                    profile_complete = ?, updated_at = CURRENT_TIMESTAMP
                  WHERE id = ?`,
            args: [
                name, roll_no, email, phone, course, branch,
                semester ? parseInt(semester, 10) : null,
                section, barcode_id, profile_image || null,
                profile_complete === '1' ? 1 : 0,
                req.params.id
            ]
        });

        await logAudit(req.adminUser, 'edit_user', 'user', req.params.id, { name, roll_no });
        respondOrRedirect(req, res, `/admin/users/${req.params.id}?saved=1`);
    } catch (err) {
        respondOrRedirect(req, res, null, null, err);
    }
});

router.post('/users/:id/action', async (req, res) => {
    const { _action, reason, expires_at } = req.body;
    const userId = req.params.id;

    try {
        const userRes = await db.execute({ sql: 'SELECT * FROM users WHERE id = ?', args: [userId] });
        if (userRes.rows.length === 0) return res.status(404).send('User not found');
        const user = userRes.rows[0];

        if (_action === 'ban') {
            // Check if already banned
            const { data: existingBan } = await supabase
                .from('user_bans')
                .select('id')
                .eq('college_id', user.college_id)
                .eq('is_active', true)
                .maybeSingle();
            if (existingBan) {
                return respondOrRedirect(req, res, null, null, new Error('User is already banned.'));
            }
            const { error } = await supabase.from('user_bans').insert({
                college_id: user.college_id,
                user_name: user.name,
                reason: reason || 'Violation of terms',
                banned_by: req.adminUser?.id,
                expires_at: expires_at || null,
                is_active: true
            });
            if (error) throw error;
            await logAudit(req.adminUser, 'ban_user', 'user', userId, { reason });
            return respondOrRedirect(req, res, `/admin/users/${userId}?banned=1`);
        } else if (_action === 'unban') {
            const { error } = await supabase
                .from('user_bans')
                .update({ is_active: false, updated_at: new Date() })
                .eq('college_id', user.college_id)
                .eq('is_active', true);
            if (error) throw error;
            await logAudit(req.adminUser, 'unban_user', 'user', userId);
            return respondOrRedirect(req, res, `/admin/users/${userId}?unbanned=1`);
        } else if (_action === 'delete') {
            await db.execute({ sql: 'DELETE FROM users WHERE id = ?', args: [userId] });
            await logAudit(req.adminUser, 'delete_user', 'user', userId, { name: user.name });
            return respondOrRedirect(req, res, '/admin/users');
        }

        respondOrRedirect(req, res, `/admin/users/${userId}`);
    } catch (err) {
        respondOrRedirect(req, res, null, null, err);
    }
});

// ─────────────────────────────────────────────
//  BANS
// ─────────────────────────────────────────────

router.get('/bans', async (req, res) => {
    const search = (req.query.q || '').trim();
    const status = ['active', 'inactive', 'all'].includes(req.query.status) ? req.query.status : 'active';
    try {
        let query = supabase
            .from('user_bans')
            .select('*')
            .order('created_at', { ascending: false })
            .limit(200);

        if (status !== 'all') {
            query = query.eq('is_active', status === 'active');
        }
        if (search) {
            // PostgREST `or` uses commas/parentheses as syntax: strip them.
            const term = search.replace(/[,()]/g, ' ').trim();
            if (term) {
                query = query.or(`college_id.ilike.%${term}%,user_name.ilike.%${term}%,reason.ilike.%${term}%`);
            }
        }

        const { data: bans, error } = await query;
        if (error) throw error;

        res.render('bans', { bans: bans || [], search, status });
    } catch (err) {
        res.status(500).send('Error: ' + err.message);
    }
});

router.post('/bans/:id/unban', async (req, res) => {
    try {
        const { data: banRecord } = await supabase
            .from('user_bans')
            .select('user_name, college_id')
            .eq('id', req.params.id)
            .single();

        const { error } = await supabase
            .from('user_bans')
            .update({ is_active: false })
            .eq('id', req.params.id);

        if (error) throw error;
        await logAudit(req.adminUser, 'unban_user', 'ban_record', req.params.id);
        
        // Log to Activity Feed
        if (banRecord) {
            logActivity('unban', 'User Unbanned', `${banRecord.user_name || banRecord.college_id} has been unsuspended.`, {
                icon: 'unlock',
                color: 'green'
            }).catch(() => {});
        }

        respondOrRedirect(req, res, '/admin/bans');
    } catch (err) {
        respondOrRedirect(req, res, null, null, err);
    }
});

// Re-apply a previously lifted ban (permanent).
router.post('/bans/:id/reactivate', async (req, res) => {
    try {
        const { error } = await supabase
            .from('user_bans')
            .update({ is_active: true, expires_at: null, updated_at: new Date() })
            .eq('id', req.params.id);

        if (error) throw error;
        await logAudit(req.adminUser, 'reactivate_ban', 'ban_record', req.params.id);
        respondOrRedirect(req, res, '/admin/bans');
    } catch (err) {
        respondOrRedirect(req, res, null, null, err);
    }
});

// ─────────────────────────────────────────────
//  APP UPDATES (VERSIONING)
// ─────────────────────────────────────────────

router.get('/app-update', async (req, res) => {
    try {
        const currentVersion = await getAppSettings();
        const { data: history } = await supabase
            .from('app_settings')
            .select('*')
            .order('created_at', { ascending: false })
            .limit(10);

        res.render('app-update', { 
            currentVersion, 
            history: history || [],
            flash: req.query.success ? { type: 'success', message: 'New update published successfully' } : null
        });
    } catch (err) {
        console.error('Update Page Error:', err);
        res.status(500).send('Error loading update management');
    }
});

router.post('/app-update', async (req, res) => {
    const { version, message, download_url, release_notes, force } = req.body;
    try {
        // Mark old current as false
        await supabase.from('app_settings').update({ is_current: false }).eq('is_current', true);

        const { error } = await supabase.from('app_settings').insert({
            version,
            message,
            download_url,
            release_notes: release_notes || '',
            force: force === 'on',
            published_by: req.adminUser?.id,
            is_current: true,
        });

        if (error) throw error;
        await logAudit(req.adminUser, 'publish_app_update', 'system', version, { download_url });
        
        // Log to Activity Feed
        logActivity('update', 'App Update Published', `Version v${version} is now live!`, {
            icon: 'upload',
            color: 'blue'
        }).catch(() => {});

        respondOrRedirect(req, res, '/admin/app-update?success=1');
    } catch (err) {
        console.error('Publish Update Error:', err);
        respondOrRedirect(req, res, null, null, err);
    }
});

// ─────────────────────────────────────────────
//  ANNOUNCEMENTS
// ─────────────────────────────────────────────

router.get('/announcements', async (req, res) => {
    try {
        const { data: announcements } = await supabase
            .from('announcements')
            .select('*')
            .order('created_at', { ascending: false });

        res.render('announcements', { announcements: announcements || [] });
    } catch (err) {
        res.status(500).send('Error: ' + err.message);
    }
});

router.get('/announcements/new', (req, res) => {
    res.render('announcement-form', { announcement: null });
});

/**
 * Shared by the create/edit announcement handlers.
 * Returns the record to write, or null after responding with an error.
 */
async function buildAnnouncementRecord(req, res, existing = null) {
    const { title, body, link_url, target_course, target_branch, target_semester, publish_at } = req.body || {};
    const type = req.body && req.body.type === 'banner' ? 'banner' : 'text';

    if (!title || !String(title).trim()) {
        respondOrRedirect(req, res, null, null, new Error('Title is required.'));
        return null;
    }
    if (type === 'text' && (!body || !String(body).trim())) {
        respondOrRedirect(req, res, null, null, new Error('Message is required for a text announcement.'));
        return null;
    }

    let bannerUrl = existing?.banner_url || null;
    let bannerPublicId = existing?.banner_public_id || null;

    if (req.file) {
        const uploaded = await uploadToCloudinary(req.file.buffer, req.file.mimetype, 'announcement_banners');
        // Replace the old banner image if there was one.
        if (bannerPublicId) await deleteFromCloudinary(bannerPublicId).catch(() => {});
        bannerUrl = uploaded.url;
        bannerPublicId = uploaded.public_id;
    }

    if (type === 'banner' && !bannerUrl) {
        respondOrRedirect(req, res, null, null, new Error('Banner image is required for a banner announcement.'));
        return null;
    }

    // Optional action link (e.g. a form to fill): must be an absolute http(s) URL.
    const cleanLink = typeof link_url === 'string' ? link_url.trim() : '';
    if (cleanLink) {
        if (cleanLink.length > 2000) {
            respondOrRedirect(req, res, null, null, new Error('Link URL is too long (max 2000 characters).'));
            return null;
        }
        let parsed = null;
        try { parsed = new URL(cleanLink); } catch (e) { parsed = null; }
        if (!parsed || !['http:', 'https:'].includes(parsed.protocol)) {
            respondOrRedirect(req, res, null, null, new Error('Link URL must be a valid http(s) URL.'));
            return null;
        }
    }

    return {
        title: String(title).trim(),
        body: body || '',
        type,
        banner_url: bannerUrl,
        banner_public_id: bannerPublicId,
        link_url: cleanLink || null,
        target_course: target_course || null,
        target_branch: target_branch || null,
        target_semester: target_semester ? parseInt(target_semester) : null,
        publish_at: publish_at || null,
    };
}

router.post('/announcements', bannerUpload.single('banner'), async (req, res) => {
    try {
        const record = await buildAnnouncementRecord(req, res);
        if (!record) return; // an error response was already sent

        if (!record.publish_at) record.publish_at = new Date().toISOString();
        record.created_by = req.adminUser?.id;

        const { error } = await supabase.from('announcements').insert(record);
        if (error) throw error;

        await logAudit(req.adminUser, 'create_announcement', 'announcement', record.title, { type: record.type });
        respondOrRedirect(req, res, '/admin/announcements');
    } catch (err) {
        respondOrRedirect(req, res, null, null, err);
    }
});

// The announcements list links here and announcement-form.ejs posts here, but
// neither handler existed, so editing an announcement was a dead end.
router.get('/announcements/:id/edit', async (req, res) => {
    try {
        const { data: announcement, error } = await supabase
            .from('announcements')
            .select('*')
            .eq('id', req.params.id)
            .single();

        if (error || !announcement) return res.status(404).send('Announcement not found');
        res.render('announcement-form', { announcement });
    } catch (err) {
        res.status(500).send('Error: ' + err.message);
    }
});

router.post('/announcements/:id/edit', bannerUpload.single('banner'), async (req, res) => {
    try {
        const { data: existing } = await supabase
            .from('announcements')
            .select('banner_url, banner_public_id')
            .eq('id', req.params.id)
            .maybeSingle();

        const record = await buildAnnouncementRecord(req, res, existing || null);
        if (!record) return; // an error response was already sent

        const { error } = await supabase
            .from('announcements')
            .update(record)
            .eq('id', req.params.id);

        if (error) throw error;
        await logAudit(req.adminUser, 'edit_announcement', 'announcement', req.params.id, { title: record.title, type: record.type });
        respondOrRedirect(req, res, '/admin/announcements');
    } catch (err) {
        respondOrRedirect(req, res, null, null, err);
    }
});

router.post('/announcements/:id/delete', async (req, res) => {
    try {
        // Fetch the banner id first so the Cloudinary asset can be cleaned up.
        const { data: announcement } = await supabase
            .from('announcements')
            .select('banner_public_id')
            .eq('id', req.params.id)
            .maybeSingle();

        const { error } = await supabase.from('announcements').delete().eq('id', req.params.id);
        if (error) throw error;

        if (announcement?.banner_public_id) {
            await deleteFromCloudinary(announcement.banner_public_id).catch(() => {});
        }

        await logAudit(req.adminUser, 'delete_announcement', 'announcement', req.params.id);
        respondOrRedirect(req, res, '/admin/announcements');
    } catch (err) {
        respondOrRedirect(req, res, null, null, err);
    }
});

// ─────────────────────────────────────────────
//  MAIL TEMPLATES
// ─────────────────────────────────────────────

router.get('/mail/templates', async (req, res) => {
    try {
        const { data: templates } = await supabase
            .from('admin_mail_templates')
            .select('*')
            .order('created_at', { ascending: false });

        res.render('mail-templates', { templates: templates || [] });
    } catch (err) {
        res.status(500).send('Error loading templates: ' + err.message);
    }
});

router.get('/mail/templates/new', (req, res) => {
    res.render('mail-template-form', { template: null });
});

router.post('/mail/templates', async (req, res) => {
    const { name, subject, body } = req.body;
    try {
        const { error } = await supabase.from('admin_mail_templates').insert({
            name, subject, body,
            created_by: req.adminUser?.id
        });
        if (error) throw error;
        await logAudit(req.adminUser, 'create_template', 'mail_template', name);
        respondOrRedirect(req, res, '/admin/mail/templates');
    } catch (err) {
        respondOrRedirect(req, res, null, null, err);
    }
});

router.get('/mail/templates/:id/edit', async (req, res) => {
    try {
        const { data: template } = await supabase
            .from('admin_mail_templates')
            .select('*')
            .eq('id', req.params.id)
            .single();

        if (!template) return res.status(404).send('Template not found');
        res.render('mail-template-form', { template });
    } catch (err) {
        res.status(500).send('Error: ' + err.message);
    }
});

router.post('/mail/templates/:id', async (req, res) => {
    const { name, subject, body } = req.body;
    try {
        const { error } = await supabase
            .from('admin_mail_templates')
            .update({ name, subject, body })
            .eq('id', req.params.id);

        if (error) throw error;
        await logAudit(req.adminUser, 'edit_template', 'mail_template', name);
        res.redirect('/admin/mail/templates');
    } catch (err) {
        res.status(500).send('Update failed: ' + err.message);
    }
});

router.post('/mail/templates/:id/delete', async (req, res) => {
    try {
        const { error } = await supabase
            .from('admin_mail_templates')
            .delete()
            .eq('id', req.params.id);

        if (error) throw error;
        await logAudit(req.adminUser, 'delete_template', 'mail_template', req.params.id);
        res.redirect('/admin/mail/templates');
    } catch (err) {
        res.status(500).send('Delete failed');
    }
});

// ─────────────────────────────────────────────
//  MAILING SYSTEM
// ─────────────────────────────────────────────

router.get('/mail', async (req, res) => {
    try {
        const { data: mailings } = await supabase
            .from('admin_mailings')
            .select('*')
            .order('created_at', { ascending: false })
            .limit(200);

        res.render('mail-history', { mailings: mailings || [] });
    } catch (err) {
        res.status(500).send('Error: ' + err.message);
    }
});

router.get('/mail/compose', async (req, res) => {
    try {
        console.log('--- Fetching Broadcast Audience Props ---');
        const [templatesRes, branchesRes, semestersRes, sectionsRes] = await Promise.all([
            supabase.from('admin_mail_templates').select('*').order('name', { ascending: true }),
            db.execute('SELECT DISTINCT branch FROM users ORDER BY branch ASC'),
            db.execute('SELECT DISTINCT semester FROM users ORDER BY semester ASC'),
            db.execute('SELECT DISTINCT section FROM users ORDER BY section ASC')
        ]);
        
        const getUniqueValues = (rows, key) => {
            if (!rows || !Array.isArray(rows)) return [];
            return [...new Set(rows.map(r => {
                if (typeof r === 'object' && r !== null) {
                    // Try exact key, then lowercase, then uppercase
                    return r[key] || r[key.toLowerCase()] || r[key.toUpperCase()] || null;
                }
                return null;
            }))].filter(v => v !== null && v !== undefined && String(v).trim() !== '').sort();
        };

        const branches = getUniqueValues(branchesRes.rows, 'branch');
        const semesters = getUniqueValues(semestersRes.rows, 'semester');
        const sections = getUniqueValues(sectionsRes.rows, 'section');

        console.log(`--- Broadcast Filters ---`);
        console.log('Raw Branches Sample:', (branchesRes.rows || []).slice(0, 2));
        console.log(`Final Lists -> Br: ${branches.length}, Sem: ${semesters.length}, Sec: ${sections.length}`);

        // Resend support: prefill the composer from a past mailing.
        let prefill = null;
        if (req.query.mailId) {
            const { data: mailing } = await supabase
                .from('admin_mailings')
                .select('subject, body, target_criteria')
                .eq('id', req.query.mailId)
                .maybeSingle();
            if (mailing) {
                prefill = {
                    subject: mailing.subject || '',
                    body: mailing.body || '',
                    target: mailing.target_criteria || {}
                };
            }
        }

        res.render('mail-compose', { 
            templates: templatesRes.data || [],
            branches,
            semesters,
            sections,
            prefill
        });
    } catch (err) {
        console.error('Compose Error:', err);
        res.render('mail-compose', { 
            templates: [], branches: [], semesters: [], sections: [], prefill: null
        });
    }
});

router.post('/mail/send', upload.array('attachments', 3), async (req, res) => {
    const { subject, body, target_branch, target_semester, target_section, target_individual, content_type } = req.body;
    const files = req.files || [];
    const isHtml = content_type !== 'plain';

    try {
        // Get all student data for personalization
        let sql = 'SELECT * FROM users WHERE email IS NOT NULL';
        const args = [];
        
        // Handle Individual Targeting (Overrides groups)
        if (target_individual && target_individual.trim() !== '') {
            sql += ' AND (email = ? OR roll_no = ?)';
            args.push(target_individual.trim());
            args.push(target_individual.trim());
        } else {
            // Handle Group Targeting
            if (target_branch) { 
                sql += ' AND branch = ?'; 
                args.push(target_branch); 
            }
            if (target_semester) { 
                sql += ' AND semester = ?'; 
                args.push(parseInt(target_semester)); 
            }
            if (target_section) { 
                sql += ' AND section = ?'; 
                args.push(target_section); 
            }
        }

        const studentRes = await db.execute({ sql, args });
        const students = studentRes.rows;

        if (students.length === 0) {
            // Cleanup files if no recipients
            files.forEach(f => { try { fs.unlinkSync(f.path); } catch (e) {} });
            return respondOrRedirect(req, res, null, null, new Error('No student found matching criteria'));
        }

        // Send in small concurrent batches. A fully sequential loop over a big
        // audience easily exceeds the serverless function timeout.
        const BATCH_SIZE = 10;
        const MAX_RECIPIENTS = 500;
        if (students.length > MAX_RECIPIENTS) {
            files.forEach(f => { try { fs.unlinkSync(f.path); } catch (e) {} });
            return respondOrRedirect(req, res, null, null, new Error(`Too many recipients (${students.length}). Narrow the audience to ${MAX_RECIPIENTS} or fewer.`));
        }

        let sentCount = 0;
        let skipCount = 0;
        const failures = [];

        for (let i = 0; i < students.length; i += BATCH_SIZE) {
            const batch = students.slice(i, i + BATCH_SIZE);
            const results = await Promise.allSettled(batch.map(student =>
                sendPersonalizedEmail(student, subject, body, {
                    attachments: files,
                    isHtml: isHtml
                })
            ));
            results.forEach((result, idx) => {
                if (result.status === 'fulfilled') {
                    sentCount++;
                } else {
                    skipCount++;
                    failures.push(`${batch[idx].email}: ${result.reason?.message || result.reason}`);
                    console.error(`Failed to send mail to ${batch[idx].email}:`, result.reason?.message);
                }
            });
        }

        // Cleanup temporary files
        files.forEach(f => {
            try { fs.unlinkSync(f.path); } catch(e) {}
        });

        await supabase.from('admin_mailings').insert({
            subject, body,
            target_criteria: { 
                branch: target_branch, 
                semester: target_semester, 
                section: target_section,
                individual: target_individual || null,
                attachments: files.length,
                format: isHtml ? 'html' : 'plain'
            },
            recipient_count: sentCount,
            status: skipCount === 0 ? 'sent' : 'partially_failed',
            error_message: failures.length ? failures.slice(0, 20).join('; ') : null,
            sent_by: req.adminUser?.id
        });

        await logAudit(req.adminUser, 'send_mail_broadcast', 'system', subject, { 
            recipients: sentCount,
            format: isHtml ? 'html' : 'plain',
            files: files.length
        });
        respondOrRedirect(req, res, '/admin/mail?success=1');
    } catch (err) {
        respondOrRedirect(req, res, null, null, err);
    }
});

// ─────────────────────────────────────────────
//  SYSTEM MONITORING
// ─────────────────────────────────────────────

// Shared filter builder for the audit log page and its CSV export.
function auditQueryFilters(query, filters) {
    if (filters.action) query = query.ilike('action', `%${filters.action}%`);
    if (filters.admin) query = query.ilike('admin_email', `%${filters.admin}%`);
    if (filters.from) query = query.gte('created_at', filters.from);
    if (filters.to) query = query.lte('created_at', `${filters.to}T23:59:59`);
    return query;
}

function auditFiltersFromQuery(query) {
    return {
        action: (query.action || '').trim(),
        admin: (query.admin || '').trim(),
        from: (query.from || '').trim(),
        to: (query.to || '').trim(),
    };
}

router.get('/audit-logs', async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = 20;
    const offset = (page - 1) * limit;
    const filters = auditFiltersFromQuery(req.query);

    try {
        const [logsRes, countRes] = await Promise.all([
            auditQueryFilters(supabase.from('admin_audit_logs').select('*'), filters)
                .order('created_at', { ascending: false })
                .range(offset, offset + limit - 1),
            auditQueryFilters(supabase.from('admin_audit_logs').select('id', { count: 'exact', head: true }), filters)
        ]);

        if (logsRes.error) throw logsRes.error;

        const totalLogs = countRes.count || 0;
        const totalPages = Math.ceil(totalLogs / limit);

        res.render('audit-logs', {
            logs: logsRes.data || [],
            page,
            totalPages,
            filters
        });
    } catch (err) {
        res.status(500).send('Error loading audit logs: ' + err.message);
    }
});

router.get('/audit-logs/export', async (req, res) => {
    const filters = auditFiltersFromQuery(req.query);
    try {
        const { data, error } = await auditQueryFilters(supabase.from('admin_audit_logs').select('*'), filters)
            .order('created_at', { ascending: false })
            .limit(5000);
        if (error) throw error;

        const headers = ['id', 'created_at', 'admin_email', 'action', 'target_type', 'target_id', 'metadata'];
        const csv = [headers.join(',')];
        for (const row of data || []) {
            csv.push(headers.map(h => {
                let v = row[h];
                if (v == null) v = '';
                else if (typeof v === 'object') v = JSON.stringify(v);
                return `"${String(v).replace(/"/g, '""')}"`;
            }).join(','));
        }

        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', 'attachment; filename="audit-logs.csv"');
        res.send(csv.join('\n'));
    } catch (err) {
        res.status(500).send('Audit log export failed: ' + err.message);
    }
});

router.get('/server-logs', async (req, res) => {
    let persisted = [];
    try {
        const { data } = await supabase
            .from('server_logs')
            .select('*')
            .order('created_at', { ascending: false })
            .limit(100);
        persisted = data || [];
    } catch (e) { /* table may not exist yet */ }

    res.render('server-logs', { logs: sysLogger.getLogs(), persisted });
});

router.get('/server-logs/data', (req, res) => {
    const logs = sysLogger.getLogs().map(l => ({
        timestamp: l.timestamp.toISOString(),
        type: l.type,
        message: l.message,
    }));
    res.json({ logs });
});

router.post('/server-logs/clear', (req, res) => {
    sysLogger.clearLogs();
    res.json({ success: true });
});

const cloudinarySdk = require('cloudinary').v2;
const API_BASE = 'https://itsapi.aperptech.com/api';
async function checkEndpoint(url, timeout = 5000) {
    try {
        const controller = new AbortController();
        const id = setTimeout(() => controller.abort(), timeout);
        const res = await fetch(url, { method: 'HEAD', signal: controller.signal });
        clearTimeout(id);
        return { status: res.ok ? 'reachable' : 'error', code: res.status };
    } catch (e) {
        return { status: e.name === 'AbortError' ? 'timeout' : 'unreachable', code: null };
    }
}

async function checkCloudinary() {
    try {
        if (!process.env.CLOUDINARY_URL && !process.env.CLOUDINARY_CLOUD_NAME) return { status: 'unconfigured', code: null };
        const res = await cloudinarySdk.api.ping();
        return { status: 'connected', code: res?.status || 200 };
    } catch (e) {
        return { status: 'error', code: e?.http_code || null };
    }
}

async function checkByse() {
    try {
        const key = await getByseApiKey();
        if (!key) return { status: 'unconfigured' };
        return { status: 'configured' };
    } catch (e) {
        return { status: 'error', message: e.message };
    }
}

async function checkB2() {
    try {
        const res = await db.execute({ sql: "SELECT value FROM app_config WHERE key = 'b2_application_key_id'" });
        if (!res.rows[0]?.value) return { status: 'unconfigured' };
        return { status: 'configured' };
    } catch (e) {
        return { status: 'error', message: e.message };
    }
}

router.get('/health', async (req, res) => {
    const ms = process.memoryUsage();
    const uptimeSec = process.uptime();

    const results = await Promise.allSettled([
        db.execute('SELECT 1').then(() => 'connected').catch(() => 'error'),
        supabase.from('app_settings').select('id').limit(1).then(r => r.error ? 'error' : 'connected').catch(() => 'error'),
        checkSmtpConnection(),
        db.execute('SELECT COUNT(*) as count FROM users').then(r => r.rows[0].count).catch(() => '?'),
        db.execute('SELECT COUNT(*) as count FROM faculty').then(r => r.rows[0].count).catch(() => '?'),
        db.execute('SELECT COUNT(*) as count FROM calendar_events').then(r => r.rows[0].count).catch(() => '?'),
        db.execute('SELECT COUNT(*) as count FROM social_posts').then(r => r.rows[0].count).catch(() => '?'),
        checkEndpoint(API_BASE),
        checkEndpoint(`${API_BASE}/college/information`),
        checkCloudinary(),
        checkByse(),
        checkB2(),
    ]);

    const get = (i, def) => results[i]?.status === 'fulfilled' ? results[i].value : def;

    res.render('health', {
        health: {
            turso: get(0, 'error'),
            supabase: get(1, 'error'),
            smtp: get(2, { status: 'unconfigured', message: '' }).status,
            smtpMessage: get(2, { status: 'unconfigured', message: '' }).message,
            uptime: `${Math.floor(uptimeSec / 3600)}h ${Math.floor((uptimeSec % 3600) / 60)}m`,
            nodeVersion: process.version,
            env: process.env.NODE_ENV || 'development',
            platform: process.platform,
            totalUsers: get(3, '?'),
            totalFaculty: get(4, '?'),
            totalCalendarEvents: get(5, '?'),
            totalSocialPosts: get(6, '?'),
            memoryUsage: `${Math.round(ms.heapUsed / 1024 / 1024)} MB`,
            checkedAt: new Date().toLocaleString('en-IN'),
            collegeApi: get(7, { status: 'unreachable', code: null }),
            collegeInfo: get(8, { status: 'unreachable', code: null }),
            cloudinary: get(9, { status: 'unreachable', code: null }),
            byse: get(10, { status: 'unreachable' }),
            b2: get(11, { status: 'unreachable' }),
        }
    });
});

// ─────────────────────────────────────────────
//  ADMIN PROFILE & SOCIAL HUB
// ─────────────────────────────────────────────

router.get('/profile', async (req, res) => {
    try {
        await ensureAdminUser();
        const adminRes = await db.execute("SELECT * FROM users WHERE college_id = 'SYSTEM_ADMIN'");
        res.render('admin-profile', { 
            adminItem: adminRes.rows[0],
            flash: req.query.success ? { type: 'success', message: 'Profile updated successfully' } : null
        });
    } catch (err) {
        res.status(500).send('Error loading admin profile');
    }
});

router.post('/profile', socialUpload.single('profileImage'), async (req, res) => {
    const { name } = req.body;
    try {
        let profileImageUrl = null;
        if (req.file) {
            const uploadResult = await uploadToCloudinary(req.file.buffer, req.file.mimetype);
            profileImageUrl = uploadResult.url;
        }

        if (profileImageUrl) {
            await db.execute({
                sql: "UPDATE users SET name = ?, profile_image = ? WHERE college_id = 'SYSTEM_ADMIN'",
                args: [name, profileImageUrl]
            });
        } else {
            await db.execute({
                sql: "UPDATE users SET name = ? WHERE college_id = 'SYSTEM_ADMIN'",
                args: [name]
            });
        }

        await logAudit(req.adminUser, 'update_admin_profile', 'system', 'SYSTEM_ADMIN', { name });
        respondOrRedirect(req, res, '/admin/social');
    } catch (err) {
        respondOrRedirect(req, res, null, null, err);
    }
});

router.post('/social/post', (req, res, next) => {
    socialUpload.fields([{ name: 'media', maxCount: 1 }, { name: 'video', maxCount: 1 }, { name: 'document', maxCount: 1 }])(req, res, (err) => {
        if (err) {
            if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE')
                return respondOrRedirect(req, res, null, null, 'File too large. Max 10MB.');
            return respondOrRedirect(req, res, null, null, err);
        }
        next();
    });
}, async (req, res) => {
    const { content } = req.body;
    try {
        const adminUserId = await ensureAdminUser();
        if (!adminUserId) throw new Error('Could not identify system admin user.');

        let mediaUrl = null;
        let mediaType = null;
        let publicId = null;
        let b2FileId = null;
        let b2FileName = null;
        let videoUrl = null;
        let videoFileId = null;

        // Image upload (media field)
        if (req.files?.media?.[0]) {
            const file = req.files.media[0];
            const uploadResult = await uploadToCloudinary(file.buffer, file.mimetype);
            mediaUrl = `${uploadResult.url}|${uploadResult.public_id}`;
            mediaType = 'image';
            publicId = uploadResult.public_id;
        }

        // Document upload (document field) → B2
        if (req.files?.document?.[0]) {
            const file = req.files.document[0];
            const { uploadFile: uploadToB2 } = require('../services/b2Service');
            const result = await uploadToB2(file.buffer, file.originalname, file.mimetype);
            const dlBase = `${req.protocol}://${req.get('host')}/social/download/document`;
            mediaUrl = `${dlBase}/${result.fileName}|${result.fileId}|${file.originalname}`;
            mediaType = 'document';
            b2FileId = result.fileId;
            b2FileName = result.fileName;
        }

        // Video upload (video field → Byse.sx, or pre-uploaded URL from client-side direct upload)
        if (req.files?.video?.[0]) {
            const { uploadVideo } = require('../services/byseService');
            const result = await uploadVideo(req.files.video[0].buffer, req.files.video[0].originalname, req.files.video[0].mimetype);
            videoUrl = result.url;
            videoFileId = result.fileId;
            mediaType = 'video';
        } else if (req.body.video_url && req.body.video_file_id) {
            videoUrl = req.body.video_url;
            videoFileId = req.body.video_file_id;
            mediaType = 'video';
        }

        const postId = crypto.randomUUID();
        await db.execute({
            sql: `INSERT INTO social_posts (id, user_id, content, media_url, media_type, video_url, video_file_id, b2_file_id, b2_file_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            args: [postId, adminUserId, content || '', mediaUrl, mediaType, videoUrl, videoFileId, b2FileId, b2FileName]
        });

        await logAudit(req.adminUser, 'admin_social_post', 'post', postId, { content: (content || '').substring(0, 50) });
        
        // Log to Activity Feed
        logActivity('social', 'Official Admin Post', 'A new official update has been posted to the Social Hub.', {
            icon: 'message-square',
            color: 'purple'
        }).catch(() => {});

        respondOrRedirect(req, res, '/admin/social/post?success=1');
    } catch (err) {
        console.error('Admin Post Error:', err);
        respondOrRedirect(req, res, null, null, err);
    }
});

// ─────────────────────────────────────────────
//  SOCIAL MODERATION
// ─────────────────────────────────────────────

router.get('/social', async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = 25;
    const offset = (page - 1) * limit;
    try {
        const [postsRes, reportsRes, adminRes, countRes] = await Promise.all([
            db.execute({
                sql: `
                SELECT p.*, u.name as author_name, u.semester, u.section, u.verify_badge, u.profile_image as author_avatar,
                (SELECT COUNT(*) FROM post_reports WHERE post_id = p.id AND status = 'pending') as report_count,
                (SELECT COUNT(*) FROM post_comments WHERE post_id = p.id) as comments_count
                FROM social_posts p 
                JOIN users u ON p.user_id = u.id 
                ORDER BY p.created_at DESC LIMIT ? OFFSET ?
            `,
                args: [limit, offset]
            }),
            db.execute(`
                SELECT r.*, p.content, u.name as reporter_name
                FROM post_reports r
                JOIN social_posts p ON r.post_id = p.id
                JOIN users u ON r.user_id = u.id
                WHERE r.status = 'pending'
                ORDER BY r.created_at DESC
                LIMIT 100
            `),
            db.execute("SELECT * FROM users WHERE college_id = 'SYSTEM_ADMIN'"),
            db.execute('SELECT COUNT(*) as count FROM social_posts')
        ]);

        const totalPosts = countRes.rows[0].count;
        const totalPages = Math.max(1, Math.ceil(totalPosts / limit));

        // media_url is either a legacy "url|publicId" string or a JSON array of
        // such entries. The view used split('|')[0] unconditionally, which
        // produced a broken URL for the JSON format.
        const firstMediaUrl = (mediaUrl) => {
            if (!mediaUrl) return null;
            try {
                const parsed = JSON.parse(mediaUrl);
                if (Array.isArray(parsed) && parsed.length > 0) return String(parsed[0]).split('|')[0];
            } catch (e) { /* legacy format, fall through */ }
            return String(mediaUrl).split('|')[0];
        };

        res.render('admin-social', {
            posts: (postsRes.rows || []).map(p => Object.assign({}, p, { media_first_url: firstMediaUrl(p.media_url) })),
            reports: reportsRes.rows || [],
            adminItem: adminRes.rows[0] || null,
            flash: null,
            page,
            totalPages,
            totalPosts
        });
    } catch (err) {
        res.status(500).send('Error loading social moderation: ' + err.message);
    }
});

router.post('/social/post/:id/delete', async (req, res) => {
    try {
        const { deleteFromCloudinary } = require('../services/cloudinaryService');
        const { deleteVideo } = require('../services/byseService');
        const postRes = await db.execute({ sql: `SELECT media_url, media_type, video_file_id, b2_file_id, b2_file_name FROM social_posts WHERE id = ?`, args: [req.params.id]});
        
        if (postRes.rows.length > 0) {
            const post = postRes.rows[0];
            if (post.media_url && post.media_type === 'image') {
                const parts = post.media_url.split('|');
                if (parts.length > 1) {
                    await deleteFromCloudinary(parts[1]).catch(() => {});
                }
            }
            if (post.b2_file_id && post.b2_file_name) {
                await deleteFromB2(post.b2_file_id, post.b2_file_name);
            }
            if (post.video_file_id) {
                await deleteVideo(post.video_file_id);
            }
        }

        await db.execute({ sql: `DELETE FROM social_posts WHERE id = ?`, args: [req.params.id]});
        await logAudit(req.adminUser, 'delete_social_post', 'post', req.params.id);
        respondOrRedirect(req, res, '/admin/social?success=1');
    } catch (err) {
        respondOrRedirect(req, res, null, null, err);
    }
});

router.post('/social/report/:id/dismiss', async (req, res) => {
    try {
        await db.execute({ sql: `UPDATE post_reports SET status = 'dismissed' WHERE id = ?`, args: [req.params.id]});
        await logAudit(req.adminUser, 'dismiss_report', 'post_report', req.params.id);
        respondOrRedirect(req, res, '/admin/social?success=1');
    } catch (err) {
        respondOrRedirect(req, res, null, null, err);
    }
});

// ── Comment moderation ─────────────────────────────────────────
router.get('/social/post/:id/comments', async (req, res) => {
    try {
        const comments = await db.execute({
            sql: `SELECT c.id, c.content, c.created_at, c.user_id, u.name as author_name
                  FROM post_comments c
                  LEFT JOIN users u ON c.user_id = u.id
                  WHERE c.post_id = ?
                  ORDER BY c.created_at ASC
                  LIMIT 500`,
            args: [req.params.id]
        });
        res.json(comments.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/social/comment/:id/delete', async (req, res) => {
    try {
        await db.execute({ sql: 'DELETE FROM post_comments WHERE id = ?', args: [req.params.id] });
        await logAudit(req.adminUser, 'delete_social_comment', 'post_comment', req.params.id);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── Mute (blocks social writes without banning the account) ────
router.post('/social/user/:id/mute', async (req, res) => {
    try {
        const hours = Math.min(720, Math.max(1, parseInt(req.body.hours, 10) || 24));
        const expiresAt = new Date(Date.now() + hours * 3600 * 1000).toISOString();
        await db.execute({
            sql: `INSERT OR REPLACE INTO social_mutes (user_id, muted_by, reason, expires_at)
                  VALUES (?, ?, ?, ?)`,
            args: [
                req.params.id,
                req.adminUser?.id ? String(req.adminUser.id) : null,
                req.body.reason || 'Muted by admin',
                expiresAt
            ]
        });
        await logAudit(req.adminUser, 'mute_social_user', 'user', req.params.id, { hours });
        respondOrRedirect(req, res, '/admin/social?success=1');
    } catch (err) {
        respondOrRedirect(req, res, null, null, err);
    }
});

router.post('/social/user/:id/unmute', async (req, res) => {
    try {
        await db.execute({ sql: 'DELETE FROM social_mutes WHERE user_id = ?', args: [req.params.id] });
        await logAudit(req.adminUser, 'unmute_social_user', 'user', req.params.id);
        respondOrRedirect(req, res, '/admin/social?success=1');
    } catch (err) {
        respondOrRedirect(req, res, null, null, err);
    }
});

// ─────────────────────────────────────────────
//  BUG REPORTS
// ─────────────────────────────────────────────

router.get('/bug-reports', async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = 20;
    const offset = (page - 1) * limit;
    const status = ['open', 'resolved', 'all'].includes(req.query.status) ? req.query.status : 'open';
    const search = (req.query.q || '').trim();

    try {
        let where = ' WHERE 1=1';
        const args = [];
        if (status !== 'all') {
            where += ' AND b.status = ?';
            args.push(status);
        }
        if (search) {
            where += ' AND (b.title LIKE ? OR b.message LIKE ? OR u.name LIKE ? OR u.roll_no LIKE ?)';
            const pattern = `%${search}%`;
            args.push(pattern, pattern, pattern, pattern);
        }

        const [reportsRes, countRes] = await Promise.all([
            db.execute({
                sql: `SELECT b.*, u.name as user_name, u.roll_no as user_roll
                      FROM bug_reports b LEFT JOIN users u ON b.user_id = u.id
                      ${where}
                      ORDER BY b.created_at DESC LIMIT ? OFFSET ?`,
                args: [...args, limit, offset]
            }),
            db.execute({
                sql: `SELECT COUNT(*) as count FROM bug_reports b LEFT JOIN users u ON b.user_id = u.id ${where}`,
                args
            })
        ]);

        const total = countRes.rows[0].count;
        res.render('bug-reports', {
            reports: reportsRes.rows,
            page,
            totalPages: Math.max(1, Math.ceil(total / limit)),
            total,
            status,
            search
        });
    } catch (err) {
        res.status(500).send('Error loading bug reports: ' + err.message);
    }
});

router.post('/bug-reports/:id/resolve', async (req, res) => {
    try {
        await db.execute({
            sql: "UPDATE bug_reports SET status = 'resolved', updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            args: [req.params.id]
        });
        await logAudit(req.adminUser, 'resolve_bug_report', 'bug_report', req.params.id);
        respondOrRedirect(req, res, '/admin/bug-reports');
    } catch (err) {
        respondOrRedirect(req, res, null, null, err);
    }
});

router.post('/bug-reports/:id/reopen', async (req, res) => {
    try {
        await db.execute({
            sql: "UPDATE bug_reports SET status = 'open', updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            args: [req.params.id]
        });
        await logAudit(req.adminUser, 'reopen_bug_report', 'bug_report', req.params.id);
        respondOrRedirect(req, res, '/admin/bug-reports');
    } catch (err) {
        respondOrRedirect(req, res, null, null, err);
    }
});

router.post('/bug-reports/:id/delete', async (req, res) => {
    try {
        await db.execute({ sql: 'DELETE FROM bug_reports WHERE id = ?', args: [req.params.id] });
        await logAudit(req.adminUser, 'delete_bug_report', 'bug_report', req.params.id);
        respondOrRedirect(req, res, '/admin/bug-reports');
    } catch (err) {
        respondOrRedirect(req, res, null, null, err);
    }
});

// ─────────────────────────────────────────────
//  APP SETTINGS (FEATURE TOGGLES)
// ─────────────────────────────────────────────

router.get('/app-settings', async (req, res) => {
    try {
        const [settingsRes, sessionRes] = await Promise.all([
            supabase.from('feature_settings').select('*').eq('id', 1).single(),
            db.execute({
                sql: 'SELECT value FROM app_config WHERE key = ?',
                args: [ACADEMIC_SESSION_KEY]
            })
        ]);

        if (settingsRes.error) throw settingsRes.error;

        // Always show a usable value: the saved one if present, otherwise the
        // currently-derived session so the field is never blank.
        const savedSession = sessionRes.rows[0]?.value || '';
        const activeSession = isValidAcademicSession(savedSession)
            ? savedSession.trim()
            : deriveAcademicSession();

        res.render('app-settings', {
            settings: settingsRes.data || {},
            academicSession: activeSession,
            flash: req.query.success ? { type: 'success', message: 'Settings updated successfully' } : null
        });
    } catch (err) {
        console.error('Settings Fetch Error:', err);
        res.status(500).send('Error loading settings');
    }
});

router.post('/app-settings', async (req, res) => {
    const {
        qr_enabled,
        barcode_enabled,
        login_enabled,
        maintenance_mode,
        maintenance_message,
        academic_session
    } = req.body;
    
    try {
        const updateData = {
            qr_enabled: qr_enabled === 'on',
            barcode_enabled: barcode_enabled === 'on',
            login_enabled: login_enabled === 'on',
            maintenance_mode: maintenance_mode === 'on',
            maintenance_message,
            updated_at: new Date(),
            updated_by: req.adminUser?.id
        };

        const { error } = await supabase
            .from('feature_settings')
            .update(updateData)
            .eq('id', 1);

        if (error) throw error;

        // Persist the academic session so it can be changed from this panel
        // instead of requiring an env-var redeploy. Validated before writing: a
        // malformed value would silently break attendance, timetable and
        // calendar lookups, which is exactly the failure this setting exists to
        // prevent.
        if (academic_session != null && String(academic_session).trim() !== '') {
            if (!isValidAcademicSession(academic_session)) {
                const msg = 'Invalid academic session. Use the format YYYY-YYYY, e.g. 2026-2027.';
                if (req.xhr || req.get('Accept')?.includes('json')) {
                    return res.status(400).json({ error: msg });
                }
                return res.status(400).send(msg);
            }

            const value = String(academic_session).trim();
            await db.execute({
                sql: 'INSERT OR REPLACE INTO app_config (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)',
                args: [ACADEMIC_SESSION_KEY, value]
            });

            // Drop the in-memory cache so the change applies to the very next
            // request rather than after the TTL.
            invalidateAcademicSession();

            await logAudit(req.adminUser, 'update_academic_session', 'system', 'app_config', {
                academic_session: value
            });
        }

        await logAudit(req.adminUser, 'update_app_settings', 'system', '1', updateData);

        respondOrRedirect(req, res, '/admin/app-settings?success=1');
    } catch (err) {
        console.error('Settings Update Error:', err);
        respondOrRedirect(req, res, null, null, err);
    }
});

// ─────────────────────────────────────────────
//  MEDIA SETTINGS (Byse.sx)
// ─────────────────────────────────────────────

router.get('/media-settings', async (req, res) => {
    try {
        const [byseRes, b2IdRes, b2KeyRes, b2BucketRes, b2NameRes, libAdminsRes] = await Promise.all([
            db.execute({ sql: "SELECT value FROM app_config WHERE key = 'byse_api_key'" }),
            db.execute({ sql: "SELECT value FROM app_config WHERE key = 'b2_application_key_id'" }),
            db.execute({ sql: "SELECT value FROM app_config WHERE key = 'b2_application_key'" }),
            db.execute({ sql: "SELECT value FROM app_config WHERE key = 'b2_bucket_id'" }),
            db.execute({ sql: "SELECT value FROM app_config WHERE key = 'b2_bucket_name'" }),
            db.execute({ sql: "SELECT value FROM app_config WHERE key = 'library_admins'" })
        ]);
        res.render('media-settings', {
            byseApiKey: byseRes.rows[0]?.value || '',
            b2ApplicationKeyId: b2IdRes.rows[0]?.value || '',
            b2ApplicationKey: b2KeyRes.rows[0]?.value || '',
            b2BucketId: b2BucketRes.rows[0]?.value || '',
            b2BucketName: b2NameRes.rows[0]?.value || '',
            libraryAdmins: libAdminsRes.rows[0]?.value || '',
            flash: null
        });
    } catch (err) {
        res.status(500).send('Error: ' + err.message);
    }
});

router.post('/media-settings', async (req, res) => {
    try {
        const { byse_api_key } = req.body;
        if (byse_api_key) {
            await db.execute({
                sql: 'INSERT OR REPLACE INTO app_config (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)',
                args: ['byse_api_key', byse_api_key]
            });
        }

        await logAudit(req.adminUser, 'update_media_settings', 'system', 'byse');
        respondOrRedirect(req, res, '/admin/media-settings?saved=1');
    } catch (err) {
        respondOrRedirect(req, res, null, null, err);
    }
});

router.post('/media-settings/library', async (req, res) => {
    try {
        const { library_admins } = req.body;
        await db.execute({
            sql: 'INSERT OR REPLACE INTO app_config (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)',
            args: ['library_admins', library_admins || '']
        });
        await logAudit(req.adminUser, 'update_library_settings', 'system', 'library');
        respondOrRedirect(req, res, '/admin/media-settings?saved=1');
    } catch (err) {
        respondOrRedirect(req, res, null, null, err);
    }
});

// ─────────────────────────────────────────────
//  LIBRARY MANAGEMENT
// ─────────────────────────────────────────────

router.get('/library', async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = 24;
    const offset = (page - 1) * limit;
    try {
        const search = (req.query.q || '').trim();
        let where = '';
        const filterArgs = [];
        if (search) {
            where = ` WHERE ld.caption LIKE ? OR ld.mime_type LIKE ?`;
            filterArgs.push(`%${search}%`, `%${search}%`);
        }

        const [docsRes, countRes] = await Promise.all([
            db.execute({
                sql: `SELECT ld.*, u.profile_image as uploader_image
                      FROM library_documents ld
                      LEFT JOIN users u ON ld.user_id = u.id${where}
                      ORDER BY ld.created_at DESC LIMIT ? OFFSET ?`,
                args: [...filterArgs, limit, offset]
            }),
            db.execute({
                sql: `SELECT COUNT(*) as count FROM library_documents ld${where}`,
                args: filterArgs
            })
        ]);
        let documents = docsRes.rows || [];
        const totalDocuments = countRes.rows[0].count;
        const totalPages = Math.max(1, Math.ceil(totalDocuments / limit));

        res.render('admin-library', {
            documents,
            search,
            viewMode: req.query.view || 'grid',
            page,
            totalPages,
            totalDocuments,
            flash: req.query.success ? { type: 'success', message: 'Document uploaded successfully' } :
                   req.query.deleted ? { type: 'success', message: 'Document deleted successfully' } :
                   req.query.error ? { type: 'error', message: req.query.error } : null
        });
    } catch (err) {
        res.status(500).send('Error loading library: ' + err.message);
    }
});

router.post('/library/upload', libraryUpload.single('document'), async (req, res) => {
    try {
        const { caption } = req.body;
        if (!caption || !caption.trim()) {
            return respondOrRedirect(req, res, '/admin/library?error=' + encodeURIComponent('Caption is required'), null, new Error('Caption is required'));
        }
        if (!req.file) {
            return respondOrRedirect(req, res, '/admin/library?error=' + encodeURIComponent('File is required'), null, new Error('File is required'));
        }

        const { uploadFile: uploadToB2 } = require('../services/b2Service');
        const result = await uploadToB2(req.file.buffer, req.file.originalname, req.file.mimetype, 'library_documents/');

        await db.execute({
            sql: `INSERT INTO library_documents (user_id, user_name, caption, b2_file_name, b2_file_id, mime_type, file_size)
                  VALUES (?, ?, ?, ?, ?, ?, ?)`,
            args: [
                0, 'Admin',
                caption.trim(), result.fileName, result.fileId,
                req.file.mimetype, req.file.buffer.length
            ]
        });

        await logAudit(req.adminUser, 'upload_library_doc', 'library', result.fileName, { caption });
        respondOrRedirect(req, res, '/admin/library?success=1');
    } catch (err) {
        respondOrRedirect(req, res, null, null, err);
    }
});

router.get('/library/download/:id', async (req, res) => {
    try {
        const docRes = await db.execute({
            sql: 'SELECT b2_file_name, b2_file_id, caption FROM library_documents WHERE id = ?',
            args: [req.params.id]
        });
        if (docRes.rows.length === 0) return res.status(404).send('Document not found');
        const doc = docRes.rows[0];
        const { getDownloadUrl } = require('../services/b2Service');
        const url = await getDownloadUrl(doc.b2_file_name);
        res.redirect(url);
    } catch (err) {
        res.status(500).send('Download failed: ' + err.message);
    }
});

router.post('/library/:id/delete', async (req, res) => {
    try {
        const docRes = await db.execute({
            sql: 'SELECT id, b2_file_name, b2_file_id FROM library_documents WHERE id = ?',
            args: [req.params.id]
        });
        if (docRes.rows.length === 0) {
            return res.status(404).send('Document not found');
        }
        const doc = docRes.rows[0];
        if (doc.b2_file_id && doc.b2_file_name) {
            await deleteFromB2(doc.b2_file_id, doc.b2_file_name).catch(e => console.error('B2 delete failed:', e.message));
        }
        await db.execute({ sql: 'DELETE FROM library_documents WHERE id = ?', args: [req.params.id] });
        await logAudit(req.adminUser, 'delete_library_doc', 'library', req.params.id);
        respondOrRedirect(req, res, '/admin/library?deleted=1');
    } catch (err) {
        respondOrRedirect(req, res, null, null, err);
    }
});

router.post('/media-settings/b2', async (req, res) => {
    try {
        const { b2_application_key_id, b2_application_key, b2_bucket_id, b2_bucket_name } = req.body;
        const updates = [
            ['b2_application_key_id', b2_application_key_id],
            ['b2_application_key', b2_application_key],
            ['b2_bucket_id', b2_bucket_id],
            ['b2_bucket_name', b2_bucket_name]
        ];
        for (const [key, value] of updates) {
            if (value) {
                await db.execute({
                    sql: 'INSERT OR REPLACE INTO app_config (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)',
                    args: [key, value]
                });
            }
        }
        await logAudit(req.adminUser, 'update_media_settings', 'system', 'b2');
        respondOrRedirect(req, res, '/admin/media-settings?saved=1');
    } catch (err) {
        respondOrRedirect(req, res, null, null, err);
    }
});



// ─────────────────────────────────────────────
//  FACULTY MANAGEMENT
// ─────────────────────────────────────────────

router.get('/faculty', async (req, res) => {
    const page = parseInt(req.query.page) || 1;
    const limit = 30;
    const offset = (page - 1) * limit;
    const search = req.query.q || '';

    try {
        let sql = 'SELECT * FROM faculty WHERE 1=1';
        let countSql = 'SELECT COUNT(*) as count FROM faculty WHERE 1=1';
        const args = [];

        if (search) {
            const pattern = `%${search}%`;
            sql += ' AND (name LIKE ? OR employee_id LIKE ? OR designation LIKE ? OR department LIKE ?)';
            countSql += ' AND (name LIKE ? OR employee_id LIKE ? OR designation LIKE ? OR department LIKE ?)';
            args.push(pattern, pattern, pattern, pattern);
        }

        sql += ' ORDER BY name ASC LIMIT ? OFFSET ?';
        const queryArgs = [...args, limit, offset];

        const [facultyRes, countRes] = await Promise.all([
            db.execute({ sql, args: queryArgs }),
            db.execute({ sql: countSql, args })
        ]);

        const totalFaculty = countRes.rows[0].count;
        const totalPages = Math.ceil(totalFaculty / limit);

        res.render('faculty', {
            faculty: facultyRes.rows,
            page,
            totalPages,
            totalFaculty,
            search,
            flash: req.query.success ? { type: 'success', message: 'Faculty created successfully' } :
                   req.query.saved ? { type: 'success', message: 'Faculty updated successfully' } :
                   req.query.deleted ? { type: 'success', message: 'Faculty deleted successfully' } : null
        });
    } catch (err) {
        res.status(500).send('Error loading faculty: ' + err.message);
    }
});

router.get('/faculty/new', (req, res) => {
    res.render('faculty-form', { faculty: null });
});

router.get('/faculty/:id/edit', async (req, res) => {
    try {
        const facultyRes = await db.execute({ sql: 'SELECT * FROM faculty WHERE id = ?', args: [req.params.id] });

        if (facultyRes.rows.length === 0) return res.status(404).send('Faculty not found');

        res.render('faculty-form', {
            faculty: facultyRes.rows[0]
        });
    } catch (err) {
        res.status(500).send('Error: ' + err.message);
    }
});

router.post('/faculty', async (req, res) => {
    try {
        const body = req.body || {};
        const { employee_id, name, designation, department, email, phone, qualification, specialization, profile_image, is_active } = body;
        if (!employee_id || !name) return res.status(400).send('employee_id and name are required');
        await db.execute({
            sql: `INSERT INTO faculty (employee_id, name, designation, department, email, phone, qualification, specialization, profile_image, is_active)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            args: [employee_id, name, designation, department, email, phone, qualification, specialization, profile_image || null, is_active === 'on' ? 1 : 0]
        });
        await logAudit(req.adminUser, 'create_faculty', 'faculty', employee_id, { name, department });
        respondOrRedirect(req, res, '/admin/faculty?success=1');
    } catch (err) {
        respondOrRedirect(req, res, null, null, err);
    }
});

const importUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

router.get('/faculty/import', (req, res) => {
    res.render('faculty-import', { flash: req.query.success ? { type: 'success', message: 'Faculty imported successfully' } : null });
});

router.post('/faculty/import', importUpload.single('jsonFile'), async (req, res) => {
    try {
        const body = req.body || {};
        let rawJson;
        if (req.file) {
            rawJson = req.file.buffer.toString('utf-8');
        } else if (body.jsonData && body.jsonData.trim()) {
            rawJson = body.jsonData;
        } else {
            return res.status(400).send('Please upload a JSON file or paste JSON data.');
        }

        let facultyArray;
        try {
            facultyArray = JSON.parse(rawJson);
        } catch (e) {
            return res.status(400).send('Invalid JSON format');
        }

        if (!Array.isArray(facultyArray)) {
            return res.status(400).send('JSON must be an array of faculty objects');
        }

        const totalInFile = facultyArray.length;
        let created = 0;
        let updated = 0;
        let errors = [];

        for (const f of facultyArray) {
            try {
                if (!f.employee_id || !f.name) {
                    errors.push(`Missing employee_id or name for: ${JSON.stringify(f)}`);
                    continue;
                }

                const existing = await db.execute({
                    sql: 'SELECT id FROM faculty WHERE employee_id = ?',
                    args: [f.employee_id]
                });

                if (existing.rows.length > 0) {
                    await db.execute({
                        sql: `UPDATE faculty SET
                              name = ?, designation = ?, department = ?, email = ?,
                              phone = ?, qualification = ?, specialization = ?,
                              profile_image = ?, is_active = ?, updated_at = CURRENT_TIMESTAMP
                              WHERE employee_id = ?`,
                        args: [
                            f.name, f.designation || null, f.department || null, f.email || null,
                            f.phone || null, f.qualification || null, f.specialization || null,
                            f.profile_image || null, f.is_active !== undefined ? (f.is_active ? 1 : 0) : 1,
                            f.employee_id
                        ]
                    });
                    updated++;
                } else {
                    await db.execute({
                        sql: `INSERT INTO faculty (employee_id, name, designation, department, email, phone, qualification, specialization, profile_image, is_active)
                              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                        args: [
                            f.employee_id, f.name, f.designation || null, f.department || null,
                            f.email || null, f.phone || null, f.qualification || null,
                            f.specialization || null, f.profile_image || null, f.is_active !== undefined ? (f.is_active ? 1 : 0) : 1
                        ]
                    });
                    created++;
                }
            } catch (e) {
                errors.push(`${f.employee_id || 'unknown'}: ${e.message}`);
            }
        }

        await logAudit(req.adminUser, 'import_faculty', 'faculty', 'bulk', { created, updated, errors: errors.length });

        const flash = { type: 'success', message: `Import complete: ${created} created, ${updated} updated (${totalInFile} records in file)` };
        if (errors.length) flash.message += `, ${errors.length} errors`;

        if (req.xhr || req.get('Accept')?.includes('json')) {
            res.json({ success: true, message: flash.message });
        } else {
            res.render('faculty-import', { flash });
        }
    } catch (err) {
        res.status(500).send('Import failed: ' + err.message);
    }
});

router.post('/faculty/:id', async (req, res) => {
    try {
        const body = req.body || {};
        const { employee_id, name, designation, department, email, phone, qualification, specialization, profile_image, is_active } = body;
        if (!employee_id || !name) return res.status(400).send('employee_id and name are required');
        await db.execute({
            sql: `UPDATE faculty SET
                  employee_id = ?, name = ?, designation = ?, department = ?,
                  email = ?, phone = ?, qualification = ?, specialization = ?,
                  profile_image = ?, is_active = ?, updated_at = CURRENT_TIMESTAMP
                  WHERE id = ?`,
            args: [employee_id, name, designation, department, email, phone, qualification, specialization, profile_image || null, is_active === 'on' ? 1 : 0, req.params.id]
        });
        await logAudit(req.adminUser, 'update_faculty', 'faculty', req.params.id, { name, department });
        respondOrRedirect(req, res, `/admin/faculty/${req.params.id}/edit?saved=1`);
    } catch (err) {
        respondOrRedirect(req, res, null, null, err);
    }
});

router.post('/faculty/:id/delete', async (req, res) => {
    try {
        await db.execute({ sql: 'DELETE FROM faculty WHERE id = ?', args: [req.params.id] });
        await logAudit(req.adminUser, 'delete_faculty', 'faculty', req.params.id);
        respondOrRedirect(req, res, '/admin/faculty?deleted=1');
    } catch (err) {
        respondOrRedirect(req, res, null, null, err);
    }
});

// ─────────────────────────────────────────────
//  CALENDAR MANAGEMENT
// ─────────────────────────────────────────────

router.get('/calendar', async (req, res) => {
    const search = req.query.q || '';

    try {
        let calSource = 'custom';
        try {
            const cfg = await db.execute({ sql: "SELECT value FROM app_config WHERE key = 'calendar_source'", args: [] });
            if (cfg.rows.length > 0 && cfg.rows[0].value) calSource = cfg.rows[0].value;
        } catch (_) {}

        let proxiedData = null;
        let proxiedError = null;

        if (calSource === 'proxied') {
            try {
                // Was hardcoded to 2025-2026, so the admin calendar proxy returned
                // nothing once that session ended.
                const session = await loadAcademicSession();
                const proxiedRes = await fetch(`${API_BASE}/student/calendardayslist/${encodeURIComponent(session)}?title=${encodeURIComponent(search)}`, {
                    headers: { 'Content-Type': 'application/json' }
                });
                if (proxiedRes.ok) {
                    proxiedData = await proxiedRes.json();
                } else {
                    proxiedError = `College API returned status ${proxiedRes.status}`;
                }
            } catch (e) {
                proxiedError = e.message;
            }
        }

        let events = [];
        let totalEvents = 0;

        if (calSource === 'custom') {
            let sql = 'SELECT * FROM calendar_events WHERE 1=1';
            let countSql = 'SELECT COUNT(*) as count FROM calendar_events WHERE 1=1';
            const args = [];

            if (search) {
                const pattern = `%${search}%`;
                sql += ' AND (title LIKE ? OR description LIKE ?)';
                countSql += ' AND (title LIKE ? OR description LIKE ?)';
                args.push(pattern, pattern);
            }

            sql += ' ORDER BY date ASC, id ASC';

            const [eventsRes, countRes] = await Promise.all([
                db.execute({ sql, args }),
                db.execute({ sql: countSql, args })
            ]);

            events = eventsRes.rows;
            totalEvents = countRes.rows[0].count;
        }

        res.render('calendar', {
            calSource,
            search,
            proxiedData,
            proxiedError,
            events,
            totalEvents,
            flash: req.query.success ? { type: 'success', message: 'Calendar imported successfully' } :
                   req.query.deleted ? { type: 'success', message: 'Calendar event deleted' } :
                   req.query.cleared ? { type: 'success', message: 'All custom events cleared' } : null
        });
    } catch (err) {
        res.status(500).send('Error loading calendar: ' + err.message);
    }
});

router.post('/calendar/source', async (req, res) => {
    try {
        const { source } = req.body;
        if (source !== 'proxied' && source !== 'custom') {
            return res.status(400).send('Invalid source. Must be "proxied" or "custom".');
        }
        await db.execute({
            sql: "INSERT INTO app_config (key, value, updated_at) VALUES ('calendar_source', ?, CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value = ?, updated_at = CURRENT_TIMESTAMP",
            args: [source, source]
        });
        await logAudit(req.adminUser, 'update_calendar_source', 'system', '1', { source });
        respondOrRedirect(req, res, '/admin/calendar');
    } catch (err) {
        respondOrRedirect(req, res, null, null, err);
    }
});

router.get('/calendar/import', (req, res) => {
    res.render('calendar-import', {
        flash: req.query.success ? { type: 'success', message: 'Calendar imported successfully' } : null
    });
});

router.post('/calendar/import', async (req, res) => {
    try {
        const { jsonData } = req.body;
        if (!jsonData || !jsonData.trim()) {
            return res.status(400).send('JSON data is required');
        }

        let eventsArray;
        try {
            eventsArray = JSON.parse(jsonData);
        } catch (e) {
            return res.status(400).send('Invalid JSON format');
        }

        if (!Array.isArray(eventsArray)) {
            return res.status(400).send('JSON must be an array of event objects');
        }

        let imported = 0;
        let errors = [];

        for (const ev of eventsArray) {
            try {
                if (!ev.title || !ev.date) {
                    errors.push(`Missing title or date for: ${JSON.stringify(ev).substring(0, 50)}`);
                    continue;
                }

                await db.execute({
                    sql: `INSERT INTO calendar_events (title, date, description, type) VALUES (?, ?, ?, ?)`,
                    args: [ev.title, ev.date, ev.description || null, ev.type || 'general']
                });
                imported++;
            } catch (e) {
                errors.push(`${ev.title}: ${e.message}`);
            }
        }

        await logAudit(req.adminUser, 'import_calendar', 'calendar', 'bulk', { imported, errors: errors.length });

        const flash = { type: 'success', message: `Import complete: ${imported} events imported` };
        if (errors.length) flash.message += `, ${errors.length} errors`;

        if (req.xhr || req.get('Accept')?.includes('json')) {
            res.json({ success: true, message: flash.message });
        } else {
            res.render('calendar-import', { flash });
        }
    } catch (err) {
        res.status(500).send('Import failed: ' + err.message);
    }
});

router.post('/calendar/events/:id/delete', async (req, res) => {
    try {
        await db.execute({ sql: 'DELETE FROM calendar_events WHERE id = ?', args: [req.params.id] });
        await logAudit(req.adminUser, 'delete_calendar_event', 'calendar', req.params.id);
        respondOrRedirect(req, res, '/admin/calendar?deleted=1');
    } catch (err) {
        respondOrRedirect(req, res, null, null, err);
    }
});

router.post('/calendar/clear', async (req, res) => {
    try {
        await db.execute('DELETE FROM calendar_events');
        await logAudit(req.adminUser, 'clear_calendar', 'calendar', 'all');
        respondOrRedirect(req, res, '/admin/calendar?cleared=1');
    } catch (err) {
        respondOrRedirect(req, res, null, null, err);
    }
});

// ─────────────────────────────────────────────
//  CHAT CONTROL
// ─────────────────────────────────────────────

router.get('/chat', async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = 100;
    const offset = (page - 1) * limit;
    try {
        const [messagesRes, bansRes, countRes] = await Promise.all([
            db.execute({
                sql: 'SELECT * FROM chat_messages ORDER BY is_pinned DESC, created_at DESC LIMIT ? OFFSET ?',
                args: [limit, offset]
            }),
            db.execute({ sql: 'SELECT cb.*, u.name as user_name FROM chat_bans cb LEFT JOIN users u ON cb.user_id = u.id ORDER BY cb.created_at DESC LIMIT 200' }),
            db.execute('SELECT COUNT(*) as count FROM chat_messages')
        ]);

        const total = countRes.rows[0].count;
        const totalPages = Math.max(1, Math.ceil(total / limit));

        // Malformed JSON in either column used to 500 the whole admin chat page.
        const safeParse = (raw, fallback) => {
            try {
                const parsed = JSON.parse(raw || '');
                return parsed ?? fallback;
            } catch (e) {
                return fallback;
            }
        };

        const messages = messagesRes.rows.map(m => ({
            ...m,
            mentions: safeParse(m.mentions, []),
            reactions: safeParse(m.reactions, {}),
        }));

        res.render('chat', { messages, bans: bansRes.rows, flash: null, page, totalPages, total });
    } catch (err) {
        res.status(500).send('Error: ' + err.message);
    }
});

router.post('/chat/delete', async (req, res) => {
    try {
        const ids = req.body.ids;
        if (!ids || (Array.isArray(ids) && ids.length === 0)) {
            return res.status(400).send('No message IDs provided.');
        }
        const idList = Array.isArray(ids) ? ids : [ids];
        await db.execute({
            sql: `UPDATE chat_messages SET is_deleted = 1, message = NULL, gif_url = NULL, sticker_url = NULL WHERE id IN (${idList.map(() => '?').join(',')})`,
            args: idList
        });
        await logAudit(req.adminUser, 'delete_chat_messages', 'chat', 'bulk', { count: idList.length });
        respondOrRedirect(req, res, '/admin/chat?deleted=1');
    } catch (err) {
        respondOrRedirect(req, res, null, null, err);
    }
});

router.post('/chat/ban', async (req, res) => {
    try {
        const { user_id, reason } = req.body;
        if (!user_id || !reason) return respondOrRedirect(req, res, null, null, new Error('User ID and reason required.'));
        await db.execute({
            sql: 'INSERT OR REPLACE INTO chat_bans (user_id, banned_by, reason) VALUES (?, ?, ?)',
            args: [user_id, req.adminUser?.id, reason]
        });
        await logAudit(req.adminUser, 'ban_chat_user', 'chat', user_id, { reason });
        respondOrRedirect(req, res, '/admin/chat?banned=1');
    } catch (err) {
        respondOrRedirect(req, res, null, null, err);
    }
});

router.post('/chat/unban', async (req, res) => {
    try {
        const { user_id } = req.body;
        await db.execute({ sql: 'DELETE FROM chat_bans WHERE user_id = ?', args: [user_id] });
        await logAudit(req.adminUser, 'unban_chat_user', 'chat', user_id);
        respondOrRedirect(req, res, '/admin/chat?unbanned=1');
    } catch (err) {
        respondOrRedirect(req, res, null, null, err);
    }
});

router.post('/chat/pin/:id', async (req, res) => {
    try {
        await db.execute({
            sql: 'UPDATE chat_messages SET is_pinned = 1 WHERE id = ?',
            args: [req.params.id]
        });
        await logAudit(req.adminUser, 'pin_chat_message', 'chat', req.params.id);
        respondOrRedirect(req, res, '/admin/chat');
    } catch (err) {
        respondOrRedirect(req, res, null, null, err);
    }
});

router.post('/chat/unpin/:id', async (req, res) => {
    try {
        await db.execute({
            sql: 'UPDATE chat_messages SET is_pinned = 0 WHERE id = ?',
            args: [req.params.id]
        });
        await logAudit(req.adminUser, 'unpin_chat_message', 'chat', req.params.id);
        respondOrRedirect(req, res, '/admin/chat');
    } catch (err) {
        respondOrRedirect(req, res, null, null, err);
    }
});

router.post('/chat/send', async (req, res) => {
    try {
        const { message, parent_id } = req.body;
        if (!message || !message.trim()) return respondOrRedirect(req, res, null, null, new Error('Message is required.'));

        await db.execute({
            sql: `INSERT INTO chat_messages (user_id, name, message, parent_id, message_type, verify_badge)
                  VALUES (-1, 'Moderator', ?, ?, 'text', 1)`,
            args: [message.trim(), parent_id || null]
        });

        await logAudit(req.adminUser, 'send_chat_message', 'chat', 'moderator');
        respondOrRedirect(req, res, '/admin/chat');
    } catch (err) {
        respondOrRedirect(req, res, null, null, err);
    }
});

module.exports = router;
