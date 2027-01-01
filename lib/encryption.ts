import crypto from "crypto";

const ALGORITHM = "aes-256-cbc";
const KEY_LENGTH = 32;
const IV_LENGTH = 16;

// SHA-256 of example and placeholder keys. Never accepted as ENCRYPTION_KEY.
// ENCRYPTION_KEY_PREVIOUS may still list one, so that older rows can be re-encrypted.
const EXAMPLE_KEY_HASHES = new Set([
  "84e0c0eafaa95a34c293f278ac52e45ce537bab5e752a00e6959a13ae103b65a",
  "00d6cc4f321cfcc5ce6c78c4400edc9806c628e19b0173df797e959d5701d0a0",
  "182885e3b604582d5e4f6645d150bfb07ecc286cefa442bc1bc0a6ab3d481465",
  "3bf3e93701921a6629451eed5e62776bff6993a3d53c34585e0657e949800a69",
]);

export class EncryptionConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EncryptionConfigError";
  }
}

// Same derivation as before, so keys that are already in use keep working.
function toKeyBytes(key: string): Buffer {
  return Buffer.from(key.padEnd(KEY_LENGTH, "0").slice(0, KEY_LENGTH), "utf8");
}

/** The key that encrypts everything new. Throws when it is missing or unsafe. */
function getCurrentKey(): Buffer {
  const key = process.env.ENCRYPTION_KEY ?? "";
  if (!key.trim()) throw new EncryptionConfigError("ENCRYPTION_KEY is not set");
  if (key.trim().length < KEY_LENGTH)
    throw new EncryptionConfigError(`ENCRYPTION_KEY must be at least ${KEY_LENGTH} characters`);

  const bytes = toKeyBytes(key);
  if (bytes.length !== KEY_LENGTH)
    throw new EncryptionConfigError("ENCRYPTION_KEY must use plain ASCII characters");
  if (EXAMPLE_KEY_HASHES.has(crypto.createHash("sha256").update(bytes).digest("hex")))
    throw new EncryptionConfigError("ENCRYPTION_KEY is an example value, generate your own");
  return bytes;
}

/** Retired keys, comma-separated. Read only: nothing is ever encrypted with them. */
function getPreviousKeys(): Buffer[] {
  return (process.env.ENCRYPTION_KEY_PREVIOUS ?? "")
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean)
    .map(toKeyBytes)
    .filter((k) => k.length === KEY_LENGTH);
}

/** Call before saving, so a misconfigured server refuses instead of storing. */
export function assertEncryptionConfigured(): void {
  getCurrentKey();
}

export function encrypt(text: string): string {
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, getCurrentKey(), iv);
  const encrypted = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return iv.toString("hex") + ":" + encrypted.toString("hex");
}

function tryDecrypt(encryptedText: string, key: Buffer, last4: string): string | null {
  try {
    const [ivHex, encryptedHex] = encryptedText.split(":");
    const decipher = crypto.createDecipheriv(ALGORITHM, key, Buffer.from(ivHex, "hex"));
    const text = Buffer.concat([
      decipher.update(Buffer.from(encryptedHex, "hex")),
      decipher.final(),
    ]).toString("utf8");
    // CBC can "succeed" with the wrong key, so check against the stored last 4 characters.
    return last4 && text.endsWith(last4) ? text : null;
  } catch {
    return null;
  }
}

/**
 * Decrypts a saved provider key. `last4` is ApiKey.keyHash.
 * `usedPrevious` is true when the row still needs to be re-encrypted.
 */
export function decryptWithInfo(
  encryptedText: string,
  last4: string
): { text: string; usedPrevious: boolean } {
  const current = tryDecrypt(encryptedText, getCurrentKey(), last4);
  if (current !== null) return { text: current, usedPrevious: false };
  for (const key of getPreviousKeys()) {
    const text = tryDecrypt(encryptedText, key, last4);
    if (text !== null) return { text, usedPrevious: true };
  }
  throw new Error("Saved key cannot be decrypted with ENCRYPTION_KEY or ENCRYPTION_KEY_PREVIOUS");
}

export function decrypt(encryptedText: string, last4: string): string {
  return decryptWithInfo(encryptedText, last4).text;
}

export function generateProxyKey(): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let result = "lsh_";
  const bytes = crypto.randomBytes(24);
  for (let i = 0; i < 24; i++) {
    result += chars[bytes[i] % chars.length];
  }
  return result;
}
