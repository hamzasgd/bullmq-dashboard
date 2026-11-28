import dotenv from 'dotenv';

dotenv.config();

// Known insecure values shipped in the repo (README, .env.example, and earlier
// versions of .env.example). Anyone can read these, so a server running with
// one of them has forgeable JWTs / decryptable stored credentials.
const DEFAULT_JWT_SECRET = 'your-super-secret-jwt-key-change-this-in-production';
const DEFAULT_ENCRYPTION_KEY = 'your-32-character-encryption-key-please-change-this';
export const KNOWN_INSECURE_JWT_SECRETS = new Set([
    DEFAULT_JWT_SECRET,
    'change-me',
    'your-production-secret',
]);
export const KNOWN_INSECURE_ENCRYPTION_KEYS = new Set([
    DEFAULT_ENCRYPTION_KEY,
    '0123456789abcdef0123456789abcdef',
    'change-me-to-32-random-characters',
]);

const isProduction = process.env.NODE_ENV === 'production';

// Exported values used across the app. In development we fall back to the
// defaults so the app still runs; in production we refuse to start with them
// (see validateSecrets()).
export const JWT_SECRET = process.env.JWT_SECRET || DEFAULT_JWT_SECRET;
export const ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || DEFAULT_ENCRYPTION_KEY;

/**
 * Validate security-critical configuration at startup.
 * - In production: throws if secrets are missing/default or the encryption key
 *   is not exactly 32 bytes. This prevents shipping forgeable JWTs or
 *   decryptable credentials.
 * - In development: logs warnings but allows the app to run.
 */
export function validateSecrets() {
    const errors = [];
    const warnings = [];

    if (!process.env.JWT_SECRET || KNOWN_INSECURE_JWT_SECRETS.has(process.env.JWT_SECRET)) {
        (isProduction ? errors : warnings).push(
            'JWT_SECRET is missing or set to a value published in this repo.'
        );
    }

    if (!process.env.ENCRYPTION_KEY || KNOWN_INSECURE_ENCRYPTION_KEYS.has(process.env.ENCRYPTION_KEY)) {
        (isProduction ? errors : warnings).push(
            'ENCRYPTION_KEY is missing or set to a value published in this repo.'
        );
    }

    // The encryption key must be exactly 32 bytes for AES-256, regardless of env.
    if (Buffer.from(ENCRYPTION_KEY).length !== 32) {
        errors.push('ENCRYPTION_KEY must be exactly 32 characters (bytes) for AES-256.');
    }

    warnings.forEach((w) => console.warn(`⚠️  Security warning: ${w}`));

    if (errors.length > 0) {
        errors.forEach((e) => console.error(`❌ Security error: ${e}`));
        throw new Error(
            'Refusing to start with an insecure security configuration. ' +
            'Set JWT_SECRET and a 32-character ENCRYPTION_KEY in your environment.'
        );
    }
}
