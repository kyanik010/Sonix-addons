import crypto from 'crypto';

const CIPHER_ALGO = 'aes-256-gcm';
const KEY_SALT = 'sonix-addons-aes256gcm-salt-v1';
const IV_LENGTH = 12;

let cachedKey: any = null;
let ephemeralKey: any = null;
let warnedMissingSecret = false;

export interface SecretStatus {
  configured: boolean;
  persistent: boolean;
  keyLengthOk: boolean;
  warning?: string;
}

export function getSecretStatus(): SecretStatus {
  const raw = (process.env.CONFIG_SECRET || '').trim();
  if (raw.length >= 32) {
    return { configured: true, persistent: true, keyLengthOk: true };
  }
  if (raw.length > 0) {
    return {
      configured: true,
      persistent: true,
      keyLengthOk: false,
      warning: 'CONFIG_SECRET is shorter than 32 characters; use a >= 32-char random secret in production.',
    };
  }
  return {
    configured: false,
    persistent: false,
    keyLengthOk: false,
    warning: 'CONFIG_SECRET is not set. Using ephemeral in-memory encryption key (encrypted proxy credentials will NOT persist across restarts).',
  };
}

function getEncryptionKey(): any {
  const raw = (process.env.CONFIG_SECRET || '').trim();
  if (raw.length > 0) {
    if (!cachedKey) {
      cachedKey = crypto.scryptSync(raw, KEY_SALT, 32);
    }
    return cachedKey;
  }
  if (!ephemeralKey) {
    ephemeralKey = crypto.randomBytes(32);
    if (!warnedMissingSecret) {
      warnedMissingSecret = true;
      console.warn('[SONIX][SECURITY] WARNING: CONFIG_SECRET is not set. Generated ephemeral in-memory AES-256-GCM key; proxy secrets will not decrypt after restart.');
    }
  }
  return ephemeralKey;
}

export function encryptSecret(plaintext: string): string {
  const value = String(plaintext || '');
  if (!value) return '';
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(CIPHER_ALGO, key, iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `v1:${iv.toString('base64url')}:${authTag.toString('base64url')}:${encrypted.toString('base64url')}`;
}

export function decryptSecret(payload: string): string {
  const raw = String(payload || '').trim();
  if (!raw) return '';
  const parts = raw.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Unsupported or malformed encrypted payload format');
  }
  const [, ivB64, tagB64, dataB64] = parts;
  const key = getEncryptionKey();
  const iv = Buffer.from(ivB64, 'base64url');
  const authTag = Buffer.from(tagB64, 'base64url');
  const encrypted = Buffer.from(dataB64, 'base64url');
  if (iv.length !== IV_LENGTH || authTag.length !== 16) {
    throw new Error('Invalid AES-256-GCM parameters');
  }
  const decipher = crypto.createDecipheriv(CIPHER_ALGO, key, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  return decrypted.toString('utf8');
}

export function generateClientId(): string {
  return `snx_${crypto.randomBytes(9).toString('base64url')}`;
}

export function generateEditToken(): string {
  return crypto.randomBytes(24).toString('base64url');
}

export function hashEditToken(token: string): string {
  return crypto.createHash('sha256').update(String(token || ''), 'utf8').digest('hex');
}

export function verifyEditToken(token: string, expectedHash: string): boolean {
  if (!token || !expectedHash) return false;
  const candidate = hashEditToken(token);
  const a = Buffer.from(candidate, 'hex');
  const b = Buffer.from(expectedHash, 'hex');
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

// Test helper: resets cached derived key if CONFIG_SECRET changes during isolated tests
export function __resetCryptoCacheForTest(): void {
  cachedKey = null;
}
