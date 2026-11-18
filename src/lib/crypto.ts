/**
 * Password hashing + token helpers.
 *
 * Workers has no Argon2, so we use PBKDF2-SHA256 — the portable WebCrypto choice.
 * Format: `$pbkdf2-sha256$i=<iterations>$<salt-hex>$<hash-hex>`.
 *
 * Iteration count: workerd's WebCrypto hard-caps PBKDF2 at 100000 iterations
 * (verified on deployed Workers; 600000 throws "iteration counts above 100000
 * are not supported"). We use the platform maximum. This is a deliberate
 * deviation from the Go version's Argon2id and from the 600k we used in dev —
 * the count is encoded in the hash so it can be rehashed if the platform relaxes.
 */
import { hex, randomBytes, constantTimeEqual } from "./util";

// workerd WebCrypto limit is 100000; 600000 only worked in local miniflare.
const PBKDF2_ITERATIONS = 100_000;
const SALT_BYTES = 16;
const KEY_BITS = 256;
const KEY_CACHE_MAX = 8;
const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

const hmacKeyCache = new Map<string, Promise<CryptoKey>>();
const hkdfKeyCache = new Map<string, Promise<CryptoKey>>();

function getCachedCryptoKey(
  cache: Map<string, Promise<CryptoKey>>,
  secret: Uint8Array,
  loader: () => Promise<CryptoKey>,
): Promise<CryptoKey> {
  const key = hex(secret);
  const hit = cache.get(key);
  if (hit) return hit;
  if (cache.size >= KEY_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  const promise = loader().catch((err) => {
    cache.delete(key);
    throw err;
  });
  cache.set(key, promise);
  return promise;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const key = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
  return `$pbkdf2-sha256$i=${PBKDF2_ITERATIONS}$${hex(salt)}$${hex(key)}`;
}

export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const parts = encoded.split("$");
  // ["", "pbkdf2-sha256", "i=100000", saltHex, hashHex]
  if (parts.length !== 5 || parts[1] !== "pbkdf2-sha256") return false;
  const iterMatch = /^i=(\d+)$/.exec(parts[2]);
  if (!iterMatch) return false;
  const iterations = Number(iterMatch[1]);
  if (!Number.isInteger(iterations) || iterations < 1) return false;
  const salt = hexToBytesSafe(parts[3]);
  const expected = parts[4];
  if (!salt || !expected) return false;
  const actual = await pbkdf2(password, salt, iterations);
  return constantTimeEqual(hex(actual), expected);
}

/** A dummy hash for constant-time behavior when the user doesn't exist. */
let dummyHashPromise: Promise<string> | null = null;
export function dummyPasswordHash(): Promise<string> {
  if (!dummyHashPromise) dummyHashPromise = hashPassword("not-a-real-password-" + Math.random());
  return dummyHashPromise;
}

async function pbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const baseKey = await crypto.subtle.importKey(
    "raw",
    ENCODER.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: salt as BufferSource, iterations, hash: "SHA-256" },
    baseKey,
    KEY_BITS,
  );
  return new Uint8Array(bits);
}

function hexToBytesSafe(s: string): Uint8Array | null {
  if (s.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(s)) return null;
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Generate a session/device token: prefix + base64url(32 random bytes). */
export function generateToken(prefix: string): string {
  return prefix + base64urlBytes(randomBytes(32));
}

function base64urlBytes(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** HMAC via WebCrypto, hex output. Used for CSRF and artifact signatures. */
export async function hmacHex(secret: Uint8Array, message: string): Promise<string> {
  const key = await getCachedCryptoKey(hmacKeyCache, secret, () =>
    crypto.subtle.importKey("raw", secret as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]),
  );
  const sig = await crypto.subtle.sign("HMAC", key, ENCODER.encode(message));
  return hex(new Uint8Array(sig));
}

/** Derive a symmetric AES-GCM key from the master secret + a label. */
export async function deriveKey(master: Uint8Array, label: string): Promise<CryptoKey> {
  const base = await getCachedCryptoKey(hkdfKeyCache, master, () =>
    crypto.subtle.importKey("raw", master as BufferSource, "HKDF", false, ["deriveKey"]),
  );
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: ENCODER.encode(label), info: ENCODER.encode("nexusdock-backup") },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** AES-GCM encrypt -> base64(version byte + nonce + ciphertext). */
export async function encryptBackup(master: Uint8Array, label: string, plaintext: string): Promise<string> {
  const key = await deriveKey(master, label);
  const nonce = randomBytes(12);
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce as BufferSource }, key, ENCODER.encode(plaintext));
  const combined = new Uint8Array(1 + nonce.length + new Uint8Array(ct).length);
  combined[0] = 1;
  combined.set(nonce, 1);
  combined.set(new Uint8Array(ct), 1 + nonce.length);
  return base64urlBytes(combined);
}

export async function decryptBackup(master: Uint8Array, label: string, encoded: string): Promise<string> {
  const combined = bytesFromBase64url(encoded);
  if (combined[0] !== 1) throw new Error("unsupported backup version");
  const key = await deriveKey(master, label);
  const nonce = combined.slice(1, 13);
  const ct = combined.slice(13);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce as BufferSource }, key, ct as BufferSource);
  return DECODER.decode(plain);
}

function bytesFromBase64url(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
