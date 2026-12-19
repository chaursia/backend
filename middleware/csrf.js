const crypto = require('crypto');

const COOKIE_NAME = 'csrf_token';

const COOKIE_OPTIONS = {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/'
};

/** Paths that manage their own protection (the login form has no session yet). */
const EXEMPT_PATHS = new Set(['/login']);

/**
 * Double-submit CSRF protection for the admin panel.
 *
 * A random token is kept in a cookie and echoed back either as a hidden
 * `_csrf` form field or an `x-csrf-token` header. Both must match for any
 * state-changing request. This complements (not replaces) the SameSite=Lax
 * cookie on the Supabase session.
 */
function csrfProtection(req, res, next) {
    if (EXEMPT_PATHS.has(req.path || '')) return next();

    let token = req.cookies ? req.cookies[COOKIE_NAME] : null;
    if (!token || typeof token !== 'string' || token.length < 32) {
        token = crypto.randomBytes(32).toString('hex');
        res.cookie(COOKIE_NAME, token, COOKIE_OPTIONS);
    }
    res.locals.csrfToken = token;

    const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
    if (SAFE_METHODS.has(req.method)) return next();

    const provided = (req.body && req.body._csrf) || req.get('x-csrf-token') || req.get('x-xsrf-token');
    const a = Buffer.from(String(provided || ''));
    const b = Buffer.from(token);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return res.status(403).send('Invalid or missing CSRF token. Reload the page and try again.');
    }

    next();
}

module.exports = { csrfProtection };
