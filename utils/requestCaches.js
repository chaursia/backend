/**
 * Small in-process caches for hot, rarely-changing reads.
 *
 * Every authenticated request used to hit Supabase twice (feature settings and
 * bans) and write to Turso (last_active_at). On Vercel each round trip costs
 * 100-500 ms, so a trivial endpoint answered in 1-3 s mostly waited on the
 * middleware. These caches turn that into a local lookup after the first call.
 *
 * TTLs are deliberately short so admin actions (maintenance mode, bans) still
 * take effect within half a minute.
 */

const SETTINGS_TTL_MS = 30_000;
const BAN_TTL_MS = 30_000;
const USER_TTL_MS = 60_000;
const ACTIVE_WRITE_INTERVAL_MS = 5 * 60_000;
const MAX_CACHE_ENTRIES = 5_000;

let settingsCache = { data: null, at: 0 };
const banCache = new Map(); // college_id -> { ban, at }
const userCache = new Map(); // `${id}:${columns}` -> { row, at }
const lastActiveWrites = new Map(); // user_id -> timestamp

function capSize(map) {
    if (map.size > MAX_CACHE_ENTRIES) map.clear();
}

async function getFeatureSettings(supabase) {
    const now = Date.now();
    if (settingsCache.data && now - settingsCache.at < SETTINGS_TTL_MS) {
        return settingsCache.data;
    }
    const { data } = await supabase
        .from('feature_settings')
        .select('qr_enabled, barcode_enabled, login_enabled, maintenance_mode, maintenance_message')
        .eq('id', 1)
        .single();
    if (data) settingsCache = { data, at: now };
    return data || null;
}

async function getActiveBan(supabase, collegeId) {
    if (!collegeId) return null;
    const now = Date.now();
    const hit = banCache.get(collegeId);
    if (hit && now - hit.at < BAN_TTL_MS) return hit.ban;

    const { data } = await supabase
        .from('user_bans')
        .select('reason')
        .eq('college_id', collegeId)
        .eq('is_active', true)
        .maybeSingle();

    const ban = data || null;
    banCache.set(collegeId, { ban, at: now });
    capSize(banCache);
    return ban;
}

/**
 * Cached user row lookup. [columns] is part of the key, so call sites asking
 * for different projections do not poison each other.
 */
async function getCachedUser(db, userId, columns = 'id, college_id') {
    const key = `${userId}:${columns}`;
    const now = Date.now();
    const hit = userCache.get(key);
    if (hit && now - hit.at < USER_TTL_MS) return hit.row;

    const res = await db.execute({
        sql: `SELECT ${columns} FROM users WHERE id = ?`,
        args: [userId]
    });
    const row = res.rows[0] || null;
    userCache.set(key, { row, at: now });
    capSize(userCache);
    return row;
}

/**
 * Records the DAU timestamp at most once per user per 5 minutes.
 *
 * Fire-and-forget: the response never waits for the write. Previously this was
 * an awaited `UPDATE ... RETURNING` on every single request.
 */
function touchLastActive(db, userId) {
    const now = Date.now();
    const last = lastActiveWrites.get(userId) || 0;
    if (now - last < ACTIVE_WRITE_INTERVAL_MS) return;
    lastActiveWrites.set(userId, now);
    capSize(lastActiveWrites);
    db.execute({
        sql: 'UPDATE users SET last_active_at = CURRENT_TIMESTAMP WHERE id = ?',
        args: [userId]
    }).catch(() => {});
}

/** Drops every cache (handy in tests or after a local admin change). */
function clearRequestCaches() {
    settingsCache = { data: null, at: 0 };
    banCache.clear();
    userCache.clear();
}

module.exports = {
    getFeatureSettings,
    getActiveBan,
    getCachedUser,
    touchLastActive,
    clearRequestCaches
};
