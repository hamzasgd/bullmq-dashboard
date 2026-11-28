import crypto from 'crypto';
import { ENCRYPTION_KEY } from '../config/secrets.js';

const GCM_ALGORITHM = 'aes-256-gcm';
const CBC_ALGORITHM = 'aes-256-cbc';
const GCM_IV_LENGTH = 12; // recommended IV size for GCM
const GCM_PREFIX = 'gcm';

// Ensure the key is exactly 32 bytes (AES-256).
const getKey = () => {
    const key = Buffer.from(ENCRYPTION_KEY);
    if (key.length !== 32) {
        throw new Error('Encryption key must be exactly 32 characters');
    }
    return key;
};

/**
 * Encrypt using AES-256-GCM (authenticated encryption).
 * Output format: gcm:<ivHex>:<authTagHex>:<cipherHex>
 */
export const encrypt = (text) => {
    const iv = crypto.randomBytes(GCM_IV_LENGTH);
    const cipher = crypto.createCipheriv(GCM_ALGORITHM, getKey(), iv);
    let encrypted = cipher.update(text, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const authTag = cipher.getAuthTag().toString('hex');
    return `${GCM_PREFIX}:${iv.toString('hex')}:${authTag}:${encrypted}`;
};

/**
 * Decrypt values produced by encrypt().
 * Supports the new GCM format and the legacy AES-256-CBC format
 * (<ivHex>:<cipherHex>) for values stored before the upgrade.
 */
export const decrypt = (text) => {
    const parts = text.split(':');

    // New authenticated GCM format.
    if (parts[0] === GCM_PREFIX) {
        const iv = Buffer.from(parts[1], 'hex');
        const authTag = Buffer.from(parts[2], 'hex');
        const encryptedText = parts.slice(3).join(':');
        const decipher = crypto.createDecipheriv(GCM_ALGORITHM, getKey(), iv);
        decipher.setAuthTag(authTag);
        let decrypted = decipher.update(encryptedText, 'hex', 'utf8');
        decrypted += decipher.final('utf8');
        return decrypted;
    }

    // Legacy CBC format: <ivHex>:<cipherHex>
    const iv = Buffer.from(parts.shift(), 'hex');
    const encryptedText = parts.join(':');
    const decipher = crypto.createDecipheriv(CBC_ALGORITHM, getKey(), iv);
    let decrypted = decipher.update(encryptedText, 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    return decrypted;
};
