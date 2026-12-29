import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from "crypto";

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 16;
const AUTH_TAG_LENGTH = 16;
const SALT_LENGTH = 32;

function getKey(): Buffer {
  const keyEnv = process.env.PHI_ENCRYPTION_KEY;
  if (!keyEnv) {
    throw new Error("PHI_ENCRYPTION_KEY environment variable is required");
  }
  return Buffer.from(keyEnv, "base64");
}

/**
 * scrypt is deliberately slow (about 30 ms) and blocks the server, so derive
 * each key once per process. A list of requests needs several per request.
 */
const MAX_DERIVED_KEYS = 5000;
const derivedKeys = new Map<string, Buffer>();

function deriveKey(key: Buffer, salt: Buffer): Buffer {
  const id = createHash("sha256").update(key).update(salt).digest("base64");
  const cached = derivedKeys.get(id);
  if (cached) return cached;

  const derived = scryptSync(key, salt, 32);
  if (derivedKeys.size >= MAX_DERIVED_KEYS) {
    derivedKeys.delete(derivedKeys.keys().next().value!);
  }
  derivedKeys.set(id, derived);
  return derived;
}

/**
 * New values share one salt, so they share one derived key. Salts protect
 * guessable passwords; a full-length random key doesn't need a different one per
 * value. Each value still gets its own random IV. The salt is stored with the
 * value as before, so values written with random salts stay readable.
 */
const SHARED_SALT = createHash("sha256").update("gorepyo:phi:shared-salt:v1").digest();

function saltFor(key: Buffer): Buffer {
  return key.length >= 32 ? SHARED_SALT : randomBytes(SALT_LENGTH);
}

export function encryptPHI(plaintext: string): string {
  const key = getKey();
  const salt = saltFor(key);
  const iv = randomBytes(IV_LENGTH);
  const derivedKey = deriveKey(key, salt);
  const cipher = createCipheriv(ALGORITHM, derivedKey, iv);

  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();

  return Buffer.concat([salt, iv, authTag, encrypted]).toString("base64");
}

export function decryptPHI(ciphertext: string): string {
  try {
    const key = getKey();
    const combined = Buffer.from(ciphertext, "base64");

    const salt = combined.subarray(0, SALT_LENGTH);
    const iv = combined.subarray(SALT_LENGTH, SALT_LENGTH + IV_LENGTH);
    const authTag = combined.subarray(
      SALT_LENGTH + IV_LENGTH,
      SALT_LENGTH + IV_LENGTH + AUTH_TAG_LENGTH
    );
    const encrypted = combined.subarray(
      SALT_LENGTH + IV_LENGTH + AUTH_TAG_LENGTH
    );

    const derivedKey = deriveKey(key, salt);
    const decipher = createDecipheriv(ALGORITHM, derivedKey, iv);
    decipher.setAuthTag(authTag);

    return Buffer.concat([
      decipher.update(encrypted),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    return "[encrypted]";
  }
}

export function encryptDate(date: Date): string {
  return encryptPHI(date.toISOString());
}

export function decryptDate(ciphertext: string): Date {
  const iso = decryptPHI(ciphertext);
  if (iso === "[encrypted]") return new Date(0);
  return new Date(iso);
}
