const { createSupabaseServerClient } = require('../utils/supabaseServer');

/**
 * Emails permitted to use the admin panel.
 *
 * Admin accounts are Supabase Auth users (Dashboard → Authentication → Users
 * → "Add user"). ADMIN_EMAILS (comma-separated) is an optional extra
 * allowlist: when set, only those emails are accepted; when unset, any
 * authenticated Supabase account is treated as an admin.
 *
 * There are deliberately no hard-coded fallback emails.
 */
function getAuthorizedAdminEmails() {
    const fromEnv = process.env.ADMIN_EMAILS;
    if (!fromEnv) return [];
    return fromEnv
        .split(',')
        .map(e => e.trim().toLowerCase())
        .filter(Boolean);
}

/** True when a Supabase-authenticated email may use the admin panel. */
function isAuthorizedAdminEmail(email) {
    const allowlist = getAuthorizedAdminEmails();
    if (allowlist.length === 0) return true; // admins are managed in Supabase
    return allowlist.includes(String(email || '').toLowerCase());
}

const ROLES = ['viewer', 'moderator', 'super_admin'];
const ROLE_CACHE_TTL_MS = 60 * 1000;
const roleCache = new Map(); // email -> { role, at }

/**
 * Resolves an admin's role from the Supabase `admin_users` table.
 *
 * A missing table or row defaults to super_admin, so an incomplete setup never
 * locks the owner out. Roles: viewer (read-only), moderator (day-to-day
 * actions), super_admin (everything, including settings and account deletion).
 */
async function getAdminRole(email) {
    const normalized = String(email || '').toLowerCase();
    if (!normalized) return 'viewer';

    const cached = roleCache.get(normalized);
    if (cached && Date.now() - cached.at < ROLE_CACHE_TTL_MS) return cached.role;

    let role = 'super_admin';
    try {
        const { supabase } = require('../db');
        const { data, error } = await supabase
            .from('admin_users')
            .select('role')
            .eq('email', normalized)
            .maybeSingle();
        if (!error && data && ROLES.includes(data.role)) role = data.role;
    } catch (e) {
        // Table not created yet: keep the default.
    }

    roleCache.set(normalized, { role, at: Date.now() });
    return role;
}

if (!process.env.ADMIN_EMAILS) {
    console.warn('[adminAuth] ADMIN_EMAILS is not set: any Supabase-authenticated user can access /admin. Disable public sign-ups in Supabase, or set ADMIN_EMAILS to restrict.');
}

/** Exact-match allowlist of paths that do not require a session. */
const PUBLIC_PATHS = new Set(['/login']);

/**
 * Middleware protecting all /admin/* routes.
 *
 * Authentication is handled by Supabase Auth (email + password sign-in issues
 * the session cookie). This middleware only verifies that a valid session exists
 * and that the account is allowed by isAuthorizedAdminEmail().
 */
async function requireAdmin(req, res, next) {
    // Exact-match. This previously used `path.includes(...)`, which matches any
    // path containing those substrings in an attacker-controlled position:
    // inside router.use() req.path is router-relative, so substituting a `:id`
    // parameter with "login" bypassed authentication on 17 handlers
    // (e.g. POST /users/:id/action, POST /social/post/:id/delete).
    const path = req.path || '';
    if (PUBLIC_PATHS.has(path)) return next();

    try {
        const supabaseServer = createSupabaseServerClient(req, res);
        const { data: { user }, error } = await supabaseServer.auth.getUser();

        if (error || !user) {
            console.log('[requireAdmin] No valid session, redirecting to /admin/login');
            return res.redirect('/admin/login?error=' +
                encodeURIComponent('Please log in using your Admin account to continue.'));
        }

        const userEmail = (user.email || '').toLowerCase();
        if (!isAuthorizedAdminEmail(userEmail)) {
            console.warn(`[requireAdmin] Access Denied: Email ${userEmail}`);
            // Clear the session so a rejected account cannot retry.
            await supabaseServer.auth.signOut();
            return res.redirect('/admin/login?error=' + encodeURIComponent(
                'Access denied. Your account is not authorized for this action.'
            ));
        }

        req.adminUser = user;
        req.adminRole = await getAdminRole(userEmail);
        res.locals.adminRole = req.adminRole;
        next();
    } catch (err) {
        console.error('Admin auth error:', err.message);
        res.redirect('/admin/login?error=' + encodeURIComponent('Middleware Auth Error: ' + err.message));
    }
}

module.exports = { requireAdmin, getAuthorizedAdminEmails, isAuthorizedAdminEmail, getAdminRole, ROLES };
