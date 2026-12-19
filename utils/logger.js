const util = require('util');

const MAX_LOGS = 2000;
const logs = [];

// Store original console methods
const originalLog = console.log;
const originalError = console.error;
const originalWarn = console.warn;
const originalInfo = console.info;

/**
 * Capture logs into an in-memory buffer
 */
function captureLog(type, args) {
    const message = util.format.apply(null, args);
    const timestamp = new Date();
    
    logs.unshift({ timestamp, type, message }); // prepend for newest first
    
    // Maintain maximum buffer size
    if (logs.length > MAX_LOGS) {
        logs.pop();
    }

    // Also persist errors: on serverless the in-memory buffer is per-instance
    // and disappears with the instance, so errors are written to Supabase.
    if (type === 'ERROR') persistError(message);
}

// De-duplicate repeated errors so a failing request loop cannot flood the DB.
const recentPersisted = new Map(); // message -> timestamp
const PERSIST_WINDOW_MS = 10 * 1000;

function persistError(message) {
    const now = Date.now();
    const last = recentPersisted.get(message);
    if (last && now - last < PERSIST_WINDOW_MS) return;
    recentPersisted.set(message, now);
    if (recentPersisted.size > 500) recentPersisted.clear();

    // Lazy require avoids a load-time cycle with db.js, which itself may log.
    setImmediate(async () => {
        try {
            const { supabase } = require('../db');
            const { error } = await supabase
                .from('server_logs')
                .insert({ level: 'ERROR', message: String(message).slice(0, 4000) });
            if (error) throw error;
        } catch (e) {
            // Never throw from the logger: that would recurse into itself.
        }
    });
}

// Override console.log
console.log = function() {
    captureLog('INFO', arguments);
    originalLog.apply(console, arguments);
};

// Override console.error
console.error = function() {
    captureLog('ERROR', arguments);
    originalError.apply(console, arguments);
};

// Override console.warn
console.warn = function() {
    captureLog('WARN', arguments);
    originalWarn.apply(console, arguments);
};

// Override console.info
console.info = function() {
    captureLog('INFO', arguments);
    originalInfo.apply(console, arguments);
};

module.exports = {
    getLogs: () => logs,
    clearLogs: () => { logs.length = 0; }
};
