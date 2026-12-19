/**
 * In-memory login rate limiting.
 *
 * NOTE: on serverless each instance keeps its own counters, so this raises the
 * cost of brute-forcing but is not a hard guarantee. A shared store (e.g. a
 * Supabase table) would be needed for that.
 */

const WINDOW_MS = 15 * 60 * 1000; // attempts are counted within 15 minutes
const MAX_ATTEMPTS = 5;
const BLOCK_MS = 15 * 60 * 1000;
const MAX_KEYS = 5000; // bound memory use

const attempts = new Map(); // key -> { count, firstAt, blockedUntil }

function keyFor(req) {
    return req.ip || req.socket?.remoteAddress || 'unknown';
}

function prune(now) {
    for (const [key, entry] of attempts) {
        const stale = entry.blockedUntil
            ? entry.blockedUntil < now
            : entry.firstAt + WINDOW_MS < now;
        if (stale) attempts.delete(key);
    }
    // If an attacker sprays many IPs, drop the oldest entries rather than grow.
    while (attempts.size > MAX_KEYS) {
        attempts.delete(attempts.keys().next().value);
    }
}

/** Reject requests while the caller is locked out. */
function loginLimiter(req, res, next) {
    const now = Date.now();
    if (attempts.size > 0) prune(now);

    const entry = attempts.get(keyFor(req));
    if (entry && entry.blockedUntil && entry.blockedUntil > now) {
        const retryAfter = Math.ceil((entry.blockedUntil - now) / 1000);
        res.set('Retry-After', String(retryAfter));
        return res.status(429).send(`Too many login attempts. Try again in ${Math.ceil(retryAfter / 60)} minute(s).`);
    }
    next();
}

/** Count a failed attempt; block after MAX_ATTEMPTS within the window. */
function recordLoginFailure(req) {
    const now = Date.now();
    const key = keyFor(req);
    let entry = attempts.get(key);

    if (!entry || entry.firstAt + WINDOW_MS < now) {
        entry = { count: 0, firstAt: now, blockedUntil: 0 };
    }
    entry.count += 1;
    if (entry.count >= MAX_ATTEMPTS) {
        entry.blockedUntil = now + BLOCK_MS;
        entry.count = 0;
        entry.firstAt = now;
    }
    attempts.set(key, entry);
}

/** Clear counters after a successful login. */
function clearLoginFailures(req) {
    attempts.delete(keyFor(req));
}

module.exports = { loginLimiter, recordLoginFailure, clearLoginFailures };
