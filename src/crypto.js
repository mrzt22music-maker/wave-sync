// Wave Sync — client-side cryptography (Web Crypto only; works in browsers and Node 24+).
// All payloads are encrypted locally with AES-256-GCM; the password never leaves the device.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const PBKDF2_ITERATIONS = 210000;
const IV_BYTES = 12;
const TOKEN_VERSION = 'v1';
const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

const B64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < B64_ALPHABET.length; i += 1) table[B64_ALPHABET.charCodeAt(i)] = i;
  return table;
})();

function subtle() {
  const c = globalThis.crypto;
  if (!c || !c.subtle) throw new Error('Web Crypto API is not available');
  return c.subtle;
}

function randomBytes(length) {
  const c = globalThis.crypto;
  if (!c || typeof c.getRandomValues !== 'function') throw new Error('crypto.getRandomValues is not available');
  const out = new Uint8Array(length);
  c.getRandomValues(out);
  return out;
}

function toUint8Array(input) {
  if (input instanceof Uint8Array) return input;
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  throw new TypeError('Expected bytes');
}

function makeDecryptError(message = 'Decryption failed') {
  const err = new Error(message);
  err.code = 'DECRYPT_FAILED';
  return err;
}

/**
 * Normalize a room id: trim, uppercase, collapse inner whitespace runs into a single '-',
 * strip anything outside [A-Z0-9_-].
 */
export function normalizeRoomId(roomId) {
  if (roomId === null || roomId === undefined) return '';
  return String(roomId)
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '-')
    .replace(/[^A-Z0-9_-]/g, '');
}

/** Base64url encode bytes (no padding), browser-safe (no Buffer). */
export function bytesToBase64Url(bytes) {
  const u8 = toUint8Array(bytes);
  let out = '';
  const len = u8.length;
  for (let i = 0; i < len; i += 3) {
    const b0 = u8[i];
    const has1 = i + 1 < len;
    const has2 = i + 2 < len;
    const b1 = has1 ? u8[i + 1] : 0;
    const b2 = has2 ? u8[i + 2] : 0;
    out += B64_ALPHABET[b0 >> 2];
    out += B64_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)];
    if (has1) out += B64_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)];
    if (has2) out += B64_ALPHABET[b2 & 0x3f];
  }
  return out;
}

/** Base64url decode a string into a Uint8Array. Throws on malformed input. */
export function base64UrlToBytes(str) {
  if (typeof str !== 'string') throw new TypeError('Expected a base64url string');
  // Tolerate trailing '=' padding, but nothing else outside the alphabet.
  const clean = str.replace(/=+$/, '');
  if (clean.length % 4 === 1) throw new Error('Invalid base64url length');
  const outLen = Math.floor((clean.length * 3) / 4);
  const out = new Uint8Array(outLen);
  let acc = 0;
  let bits = 0;
  let pos = 0;
  for (let i = 0; i < clean.length; i += 1) {
    const code = clean.charCodeAt(i);
    const val = code < 128 ? B64_LOOKUP[code] : -1;
    if (val < 0) throw new Error('Invalid base64url characters');
    acc = ((acc << 6) | val) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[pos] = (acc >> bits) & 0xff;
      pos += 1;
    }
  }
  return out;
}

/** SHA-256 of the UTF-8 text, encoded as unpadded base64url. */
export async function sha256Base64Url(text) {
  const digest = await subtle().digest('SHA-256', encoder.encode(String(text)));
  return bytesToBase64Url(new Uint8Array(digest));
}

/**
 * Derive the room's AES-GCM 256 key (non-extractable) from the room id + password.
 * Salt = SHA-256("wavesync:v1:salt:" + normalizeRoomId(roomId)); PBKDF2-SHA256, 210000 iterations.
 */
export async function deriveRoomKey(roomId, password) {
  const normalized = normalizeRoomId(roomId);
  const salt = new Uint8Array(await subtle().digest('SHA-256', encoder.encode(`wavesync:v1:salt:${normalized}`)));
  const material = await subtle().importKey('raw', encoder.encode(String(password ?? '')), 'PBKDF2', false, ['deriveKey']);
  return subtle().deriveKey(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/** Encrypt a JSON-serializable value. Returns "v1.<b64url iv>.<b64url ciphertext+tag>". */
export async function encryptJSON(key, value, aad = '') {
  const iv = randomBytes(IV_BYTES);
  const plaintext = encoder.encode(JSON.stringify(value));
  const params = { name: 'AES-GCM', iv, tagLength: 128, additionalData: encoder.encode(String(aad ?? '')) };
  const cipher = new Uint8Array(await subtle().encrypt(params, key, plaintext));
  return `${TOKEN_VERSION}.${bytesToBase64Url(iv)}.${bytesToBase64Url(cipher)}`;
}

/** Decrypt a token produced by encryptJSON. Throws Error with .code = 'DECRYPT_FAILED' on any failure. */
export async function decryptJSON(key, token, aad = '') {
  try {
    if (!key) throw new Error('Missing key');
    if (typeof token !== 'string') throw new Error('Invalid token');
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== TOKEN_VERSION) throw new Error('Invalid token format');
    const [, ivPart, dataPart] = parts;
    if (!ivPart || !dataPart) throw new Error('Invalid token parts');
    const iv = base64UrlToBytes(ivPart);
    const data = base64UrlToBytes(dataPart);
    if (iv.length !== IV_BYTES || data.length === 0) throw new Error('Invalid token sizes');
    const params = { name: 'AES-GCM', iv, tagLength: 128, additionalData: encoder.encode(String(aad ?? '')) };
    const plain = await subtle().decrypt(params, key, data);
    return JSON.parse(decoder.decode(new Uint8Array(plain)));
  } catch (cause) {
    throw makeDecryptError(cause && cause.message ? `Decryption failed: ${cause.message}` : 'Decryption failed');
  }
}

/** Cryptographically random url-safe id (~16 chars) with an optional prefix. */
export function randomId(prefix = '') {
  return `${prefix}${bytesToBase64Url(randomBytes(12))}`;
}
