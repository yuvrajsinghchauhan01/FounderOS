/**
 * AES-256-GCM encryption/decryption utility for FounderOS.
 *
 * Used to encrypt OAuth tokens and API keys before storing them in PostgreSQL.
 * The encryption key is loaded from the ENCRYPTION_KEY environment variable
 * (local dev) or AWS Secrets Manager (production).
 *
 * Key format: 64 hex characters representing a 32-byte (256-bit) key.
 * Ciphertext format: `<iv_hex>:<authTag_hex>:<ciphertext_hex>`
 *
 * Requirements: 10.2
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12; // 96-bit IV — recommended for GCM
const AUTH_TAG_LENGTH = 16; // 128-bit authentication tag

/**
 * Load and validate the encryption key from the environment.
 * Returns the key as a Buffer.
 *
 * Throws if ENCRYPTION_KEY is missing or not exactly 64 hex characters.
 */
function loadEncryptionKey(): Buffer {
  const hexKey = process.env.ENCRYPTION_KEY;

  if (!hexKey) {
    throw new Error(
      'ENCRYPTION_KEY environment variable is required but not set. ' +
        'Provide a 64-character hex-encoded 32-byte key.',
    );
  }

  if (hexKey.length !== 64) {
    throw new Error(
      `ENCRYPTION_KEY must be exactly 64 hex characters (32 bytes), ` +
        `but got ${hexKey.length} characters.`,
    );
  }

  if (!/^[0-9a-fA-F]{64}$/.test(hexKey)) {
    throw new Error(
      'ENCRYPTION_KEY must contain only hexadecimal characters (0-9, a-f, A-F).',
    );
  }

  return Buffer.from(hexKey, 'hex');
}

/**
 * Encrypt a plaintext string using AES-256-GCM.
 *
 * A fresh random 96-bit IV is generated for every call, ensuring that
 * encrypting the same plaintext twice produces different ciphertexts.
 *
 * @param plaintext - The string to encrypt.
 * @returns A colon-delimited string: `<iv_hex>:<authTag_hex>:<ciphertext_hex>`
 */
export function encrypt(plaintext: string): string {
  const key = loadEncryptionKey();
  const iv = randomBytes(IV_LENGTH);

  const cipher = createCipheriv(ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_LENGTH,
  });

  const encrypted = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);

  const authTag = cipher.getAuthTag();

  return [iv.toString('hex'), authTag.toString('hex'), encrypted.toString('hex')].join(':');
}

/**
 * Decrypt a ciphertext string produced by {@link encrypt}.
 *
 * Verifies the GCM authentication tag before returning plaintext, so any
 * tampering with the ciphertext, IV, or auth tag will throw an error.
 *
 * @param ciphertext - A string in the format `<iv_hex>:<authTag_hex>:<ciphertext_hex>`
 * @returns The original plaintext string.
 * @throws If the format is invalid, the auth tag fails verification, or decryption fails.
 */
export function decrypt(ciphertext: string): string {
  const parts = ciphertext.split(':');

  if (parts.length !== 3) {
    throw new Error(
      'Invalid ciphertext format. Expected `<iv_hex>:<authTag_hex>:<ciphertext_hex>`.',
    );
  }

  const [ivHex, authTagHex, encryptedHex] = parts;

  const key = loadEncryptionKey();
  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(authTagHex, 'hex');
  const encryptedData = Buffer.from(encryptedHex, 'hex');

  if (iv.length !== IV_LENGTH) {
    throw new Error(`Invalid IV length: expected ${IV_LENGTH} bytes, got ${iv.length}.`);
  }

  if (authTag.length !== AUTH_TAG_LENGTH) {
    throw new Error(
      `Invalid auth tag length: expected ${AUTH_TAG_LENGTH} bytes, got ${authTag.length}.`,
    );
  }

  const decipher = createDecipheriv(ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_LENGTH,
  });

  decipher.setAuthTag(authTag);

  try {
    const decrypted = Buffer.concat([decipher.update(encryptedData), decipher.final()]);
    return decrypted.toString('utf8');
  } catch {
    throw new Error(
      'Decryption failed: authentication tag verification failed. ' +
        'The ciphertext may have been tampered with.',
    );
  }
}
