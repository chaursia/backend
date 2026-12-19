const crypto = require('crypto');

// A stable secret for encryption/decryption.
// In production the fallback must never be used: the session token contains
// the student's ERP credentials, so a known default secret would make every
// token decryptable. Fail closed instead of silently using it.
const SECRET = process.env.SESSION_SECRET;
if (!SECRET && process.env.NODE_ENV === 'production') {
    throw new Error('SESSION_SECRET must be set in production.');
}
const effectiveSecret = SECRET || 'fallback-secure-secret-key-32-chars!@';
const key = crypto.scryptSync(effectiveSecret, 'salt', 32);

// Current format: AES-256-GCM, "iv:tag:ciphertext" (hex).
// Legacy tokens were AES-256-CBC, "iv:ciphertext"; they remain readable so
// existing sessions survive the upgrade.
module.exports = {
    encrypt: (data) => {
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
        let encrypted = cipher.update(JSON.stringify(data), 'utf8', 'hex');
        encrypted += cipher.final('hex');
        const tag = cipher.getAuthTag().toString('hex');
        return `${iv.toString('hex')}:${tag}:${encrypted}`;
    },
    decrypt: (encryptedString) => {
        if (!encryptedString || typeof encryptedString !== 'string') return null;
        const parts = encryptedString.split(':');
        try {
            if (parts.length === 3) {
                const [ivHex, tagHex, encryptedHex] = parts;
                const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
                decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
                let decrypted = decipher.update(encryptedHex, 'hex', 'utf8');
                decrypted += decipher.final('utf8');
                return JSON.parse(decrypted);
            }
            if (parts.length === 2) {
                // Legacy AES-256-CBC token.
                const [ivHex, encryptedHex] = parts;
                const decipher = crypto.createDecipheriv('aes-256-cbc', key, Buffer.from(ivHex, 'hex'));
                let decrypted = decipher.update(encryptedHex, 'hex', 'utf8');
                decrypted += decipher.final('utf8');
                return JSON.parse(decrypted);
            }
            return null;
        } catch (e) {
            return null;
        }
    }
};
