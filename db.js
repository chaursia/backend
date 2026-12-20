const { createClient } = require('@libsql/client');
const { createClient: createSupabaseClient } = require('@supabase/supabase-js');

const url = process.env.TURSO_DB_URL;
const authToken = process.env.TURSO_AUTH_TOKEN;

// Logging for deployment debugging
if (url) {
  console.log('✅ Found TURSO_DB_URL');
} else {
  console.warn('⚠️ TURSO_DB_URL is MISSING from environment variables.');
}

const db = createClient({
  url: url || 'file:local.db',
  authToken: authToken,
});


/**
 * Initialize the database schema.
 *
 * Every table is created first with its full column set; only afterwards are
 * legacy ALTER TABLE migrations applied (for databases created by older
 * versions). The previous version ran the ALTERs before the CREATEs and
 * swallowed every error, so on a fresh database the columns belonging to
 * tables that did not exist yet were silently never added. The social tables
 * were not created at all.
 */
async function initDb() {
  try {
    // ── Core tables ──────────────────────────────────────────────
    await db.execute(`
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        college_id TEXT UNIQUE NOT NULL,
        name TEXT,
        roll_no TEXT,
        course TEXT,
        branch TEXT,
        semester INTEGER,
        section TEXT,
        email TEXT,
        phone TEXT,
        profile_image TEXT,
        barcode_id TEXT,
        profile_complete BOOLEAN DEFAULT 0,
        last_active_at DATETIME,
        verify_badge INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);

    await db.execute(`
      CREATE TABLE IF NOT EXISTS faculty (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        employee_id TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        designation TEXT,
        department TEXT,
        email TEXT,
        phone TEXT,
        qualification TEXT,
        specialization TEXT,
        profile_image TEXT,
        is_active BOOLEAN DEFAULT 1,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);

    await db.execute(`
      CREATE TABLE IF NOT EXISTS calendar_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        date TEXT NOT NULL,
        description TEXT,
        type TEXT DEFAULT 'general',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);

    await db.execute(`
      CREATE TABLE IF NOT EXISTS app_config (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // ── Chat ────────────────────────────────────────────────────
    await db.execute(`
      CREATE TABLE IF NOT EXISTS chat_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        roll_no TEXT,
        profile_image TEXT,
        message TEXT,
        parent_id INTEGER,
        mentions TEXT DEFAULT '[]',
        reactions TEXT DEFAULT '{}',
        message_type TEXT DEFAULT 'text',
        gif_url TEXT,
        sticker_url TEXT,
        voice_url TEXT,
        is_deleted INTEGER DEFAULT 0,
        is_pinned INTEGER DEFAULT 0,
        semester INTEGER,
        section TEXT,
        verify_badge INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);

    await db.execute(`
      CREATE TABLE IF NOT EXISTS chat_bans (
        user_id INTEGER PRIMARY KEY,
        banned_by INTEGER,
        reason TEXT,
        is_active INTEGER DEFAULT 1,
        expires_at DATETIME,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // ── Library ─────────────────────────────────────────────────
    await db.execute(`
      CREATE TABLE IF NOT EXISTS library_documents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        user_name TEXT NOT NULL,
        caption TEXT NOT NULL,
        b2_file_name TEXT NOT NULL,
        b2_file_id TEXT,
        mime_type TEXT DEFAULT 'application/octet-stream',
        file_size INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // ── Social feed ─────────────────────────────────────────────
    await db.execute(`
      CREATE TABLE IF NOT EXISTS social_posts (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL,
        content TEXT,
        media_url TEXT,
        media_type TEXT,
        video_url TEXT,
        video_file_id TEXT,
        video_thumbnail TEXT,
        b2_file_id TEXT,
        b2_file_name TEXT,
        b2_all_files TEXT,
        original_post_id TEXT,
        is_repost INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);

    await db.execute(`
      CREATE TABLE IF NOT EXISTS post_likes (
        post_id TEXT NOT NULL,
        user_id INTEGER NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (post_id, user_id)
      );
    `);

    await db.execute(`
      CREATE TABLE IF NOT EXISTS post_comments (
        id TEXT PRIMARY KEY,
        post_id TEXT NOT NULL,
        user_id INTEGER NOT NULL,
        content TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);

    await db.execute(`
      CREATE TABLE IF NOT EXISTS post_reports (
        id TEXT PRIMARY KEY,
        post_id TEXT NOT NULL,
        user_id INTEGER NOT NULL,
        reason TEXT,
        status TEXT DEFAULT 'pending',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // ── Social mutes (blocks writes, not viewing) ───────────────
    await db.execute(`
      CREATE TABLE IF NOT EXISTS social_mutes (
        user_id INTEGER PRIMARY KEY,
        muted_by TEXT,
        reason TEXT,
        expires_at DATETIME,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // ── Bug reports (submitted from the app) ────────────────────
    await db.execute(`
      CREATE TABLE IF NOT EXISTS bug_reports (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        status TEXT DEFAULT 'open',
        admin_note TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // ── Legacy column migrations (existing databases only) ──────
    // Each statement is expected to fail with "duplicate column name" on an
    // up-to-date database, so failures are intentionally ignored.
    const columns = [
      "ALTER TABLE users ADD COLUMN barcode_id TEXT",
      "ALTER TABLE users ADD COLUMN profile_complete BOOLEAN DEFAULT 0",
      "ALTER TABLE users ADD COLUMN profile_image TEXT",
      "ALTER TABLE users ADD COLUMN last_active_at DATETIME",
      "ALTER TABLE users ADD COLUMN verify_badge INTEGER DEFAULT 0",
      "ALTER TABLE faculty ADD COLUMN profile_image TEXT",
      "ALTER TABLE chat_messages ADD COLUMN is_pinned INTEGER DEFAULT 0",
      "ALTER TABLE chat_messages ADD COLUMN semester INTEGER",
      "ALTER TABLE chat_messages ADD COLUMN section TEXT",
      "ALTER TABLE chat_messages ADD COLUMN verify_badge INTEGER DEFAULT 0",
      "ALTER TABLE chat_messages ADD COLUMN voice_url TEXT",
      "ALTER TABLE chat_bans ADD COLUMN is_active INTEGER DEFAULT 1",
      "ALTER TABLE chat_bans ADD COLUMN expires_at DATETIME",
      "ALTER TABLE social_posts ADD COLUMN video_url TEXT",
      "ALTER TABLE social_posts ADD COLUMN video_file_id TEXT",
      "ALTER TABLE social_posts ADD COLUMN video_thumbnail TEXT",
      "ALTER TABLE social_posts ADD COLUMN b2_file_id TEXT",
      "ALTER TABLE social_posts ADD COLUMN b2_file_name TEXT",
      "ALTER TABLE social_posts ADD COLUMN b2_all_files TEXT",
      "ALTER TABLE social_posts ADD COLUMN original_post_id TEXT",
      "ALTER TABLE social_posts ADD COLUMN is_repost INTEGER DEFAULT 0",
    ];

    for (const sql of columns) {
      try {
        await db.execute(sql);
      } catch (e) {
        // Column already exists (or table is locked): nothing to do.
      }
    }

    // ── Indexes ────────────────────────────────────────────────
    // The barcode index backs the lookup performed by /id/scanQR; without it
    // every physical-barcode scan was a full table scan of users.
    const indexes = [
      'CREATE INDEX IF NOT EXISTS idx_users_barcode_id ON users(barcode_id)',
      'CREATE INDEX IF NOT EXISTS idx_users_last_active ON users(last_active_at)',
      'CREATE INDEX IF NOT EXISTS idx_users_created ON users(created_at)',
      'CREATE INDEX IF NOT EXISTS idx_chat_messages_created ON chat_messages(created_at)',
      'CREATE INDEX IF NOT EXISTS idx_social_posts_created ON social_posts(created_at)',
      'CREATE INDEX IF NOT EXISTS idx_post_likes_post ON post_likes(post_id)',
      'CREATE INDEX IF NOT EXISTS idx_post_comments_post ON post_comments(post_id)',
      'CREATE INDEX IF NOT EXISTS idx_post_reports_post_status ON post_reports(post_id, status)',
      'CREATE INDEX IF NOT EXISTS idx_bug_reports_status ON bug_reports(status, created_at)',
    ];
    for (const sql of indexes) {
      try {
        await db.execute(sql);
      } catch (e) {
        // Index already exists.
      }
    }

    console.log('✅ Database initialized successfully');
  } catch (error) {
    console.error('❌ Database initialization failed:', error);
  }
}

/**
 * Test the database connection.
 */
async function checkConnection() {
  try {
    await db.execute("SELECT 1");
    return { status: "connected", message: "Successfully connected to Turso" };
  } catch (error) {
    return { status: "error", message: error.message };
  }
}

// Supabase configuration for Admin Auth and Admin DB
const supabaseUrl = process.env.SUPABASE_URL || 'https://placeholder.supabase.co';
const supabaseKey = process.env.SUPABASE_SERVICE_KEY || 'placeholder';
const supabase = createSupabaseClient(supabaseUrl, supabaseKey);

// Startup diagnostics: surface the two mistakes that later show up as
// confusing "permission denied" / "invalid API key" errors, without ever
// printing a key. 1) the service key is actually an anon key, 2) the URL and
// key belong to different Supabase projects.
(function checkSupabaseConfig() {
    try {
        const urlRef = (supabaseUrl.match(/^https:\/\/([a-z0-9]+)\.supabase\.co/) || [])[1];

        if (/^sb_secret_/.test(supabaseKey)) {
            console.log('✅ SUPABASE_SERVICE_KEY looks like a secret API key');
            return;
        }
        if (!supabaseKey.includes('.')) {
            console.warn('⚠️ SUPABASE_SERVICE_KEY is not set to a service key.');
            return;
        }

        const claims = JSON.parse(Buffer.from(supabaseKey.split('.')[1], 'base64url').toString('utf8'));
        if (claims.role !== 'service_role') {
            console.warn(`⚠️ SUPABASE_SERVICE_KEY has role "${claims.role}" (expected "service_role"). Admin DB queries will be denied.`);
        } else {
            console.log('✅ SUPABASE_SERVICE_KEY is a service_role key');
        }
        if (urlRef && claims.ref && urlRef !== claims.ref) {
            console.warn(`⚠️ SUPABASE_URL (${urlRef}) and SUPABASE_SERVICE_KEY (${claims.ref}) belong to DIFFERENT projects.`);
        }
    } catch (e) { /* diagnostics only */ }
})();

// Fixup: ensure existing bans have is_active set (legacy records before column default)
async function fixupBans() {
    try {
        const { error } = await supabase
            .from('user_bans')
            .update({ is_active: true })
            .is('is_active', null);
        if (error) throw error;
        console.log('✅ Fixed existing bans (is_active = null → true)');
    } catch (e) {
        // Silently skip if table/column doesn't exist yet
    }
}

// Automatically init DB on start
initDb();
fixupBans();

module.exports = { db, checkConnection, supabase, initDb };
