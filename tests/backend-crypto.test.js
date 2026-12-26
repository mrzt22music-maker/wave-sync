import { describe, it, expect, beforeAll } from 'vitest';
import {
  deriveRoomKey,
  encryptJSON,
  decryptJSON,
  sha256Base64Url,
  normalizeRoomId,
  randomId,
  bytesToBase64Url,
  base64UrlToBytes,
} from '../src/crypto.js';

const AAD = 'wavesync:v1:WAVE-CRYPTO-ROOM';

describe('crypto: helpers', () => {
  it('normalizeRoomId trims, uppercases, collapses whitespace and strips invalid chars', () => {
    expect(normalizeRoomId('  wave room  ')).toBe('WAVE-ROOM');
    expect(normalizeRoomId('my\t\n cool   room')).toBe('MY-COOL-ROOM');
    expect(normalizeRoomId('wave-123_ok')).toBe('WAVE-123_OK');
    expect(normalizeRoomId('w@a#v$e!')).toBe('WAVE');
    // Non-ASCII letters are stripped after whitespace collapse; '-' stays (it is allowed).
    expect(normalizeRoomId('привет room')).toBe('-ROOM');
    expect(normalizeRoomId('  wave   room!!  ')).toBe('WAVE-ROOM');
    expect(normalizeRoomId('')).toBe('');
    expect(normalizeRoomId(null)).toBe('');
    expect(normalizeRoomId(undefined)).toBe('');
  });

  it('sha256Base64Url matches the known SHA-256("abc") vector', async () => {
    expect(await sha256Base64Url('abc')).toBe('ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0');
    expect(await sha256Base64Url('')).toBe('47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU');
  });

  it('bytesToBase64Url / base64UrlToBytes roundtrip and reject malformed input', () => {
    expect(bytesToBase64Url(new Uint8Array([]))).toBe('');
    expect(bytesToBase64Url(new Uint8Array([0xfb, 0xff]))).toBe('-_8');
    expect(bytesToBase64Url(new Uint8Array([0x66, 0x6f, 0x6f]))).toBe('Zm9v');
    expect(Array.from(base64UrlToBytes('-_8'))).toEqual([0xfb, 0xff]);
    expect(new TextDecoder().decode(base64UrlToBytes('Zm9v'))).toBe('foo');

    for (let len = 0; len < 40; len += 1) {
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i += 1) bytes[i] = (i * 37 + len * 11) & 0xff;
      const encoded = bytesToBase64Url(bytes);
      expect(encoded).toMatch(/^[A-Za-z0-9_-]*$/);
      expect(Array.from(base64UrlToBytes(encoded))).toEqual(Array.from(bytes));
    }

    expect(() => base64UrlToBytes('a+b/')).toThrow();
    expect(() => base64UrlToBytes('abcde')).toThrow(); // length % 4 === 1
    expect(() => base64UrlToBytes(123)).toThrow();
  });

  it('randomId uses prefix, ~16 url-safe random chars and is unique', () => {
    const ids = new Set();
    for (let i = 0; i < 200; i += 1) ids.add(randomId('p_'));
    expect(ids.size).toBe(200);
    for (const id of ids) {
      expect(id.startsWith('p_')).toBe(true);
      expect(id.slice(2)).toMatch(/^[A-Za-z0-9_-]{16}$/);
    }
    const plain = randomId();
    expect(plain).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(randomId()).not.toBe(plain);
  });
});

describe('crypto: AES-GCM envelopes', () => {
  let key;
  let wrongKey;
  let altKey;

  beforeAll(async () => {
    key = await deriveRoomKey('WAVE-CRYPTO-ROOM', 'correct horse battery staple');
    wrongKey = await deriveRoomKey('WAVE-CRYPTO-ROOM', 'wrong password');
    altKey = await deriveRoomKey('Crypto Room', 'correct horse battery staple'); // same normalized id
  });

  it('deriveRoomKey produces a non-extractable AES-GCM 256 key and normalizes the room id', async () => {
    expect(key).toBeInstanceOf(CryptoKey);
    expect(key.extractable).toBe(false);
    expect(key.algorithm.name).toBe('AES-GCM');
    expect(key.algorithm.length).toBe(256);
    expect(key.usages.slice().sort()).toEqual(['decrypt', 'encrypt']);
    // 'Crypto Room' normalizes to CRYPTO-ROOM → same salt as 'WAVE-CRYPTO-ROOM'? No: different room id.
    const viaVariant = await deriveRoomKey('  crypto   ROOM ', 'correct horse battery staple');
    const token = await encryptJSON(altKey, { ok: true }, AAD);
    await expect(decryptJSON(viaVariant, token, AAD)).resolves.toEqual({ ok: true });
  });

  it('encryptJSON -> compact v1.<iv>.<ct> token and roundtrips JSON with AAD', async () => {
    const value = { v: 1, t: 'state', from: 'p_x', nested: { a: [1, 2, 3] }, text: 'привет 🎵', n: null, b: true };
    const token = await encryptJSON(key, value, AAD);
    expect(typeof token).toBe('string');
    const parts = token.split('.');
    expect(parts).toHaveLength(3);
    expect(parts[0]).toBe('v1');
    expect(parts[1]).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(parts[2]).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(base64UrlToBytes(parts[1]).length).toBe(12);
    // ciphertext + 16-byte tag
    expect(base64UrlToBytes(parts[2]).length).toBeGreaterThanOrEqual(16);
    expect(token).not.toContain('state');

    await expect(decryptJSON(key, token, AAD)).resolves.toEqual(value);
    await expect(decryptJSON(await deriveRoomKey('  wave   crypto-room ', 'correct horse battery staple'), token, AAD)).resolves.toEqual(value);
  });

  it('uses a fresh random IV for every encryption', async () => {
    const a = await encryptJSON(key, { n: 1 }, AAD);
    const b = await encryptJSON(key, { n: 1 }, AAD);
    expect(a).not.toBe(b);
    expect(a.split('.')[1]).not.toBe(b.split('.')[1]);
    await expect(decryptJSON(key, a, AAD)).resolves.toEqual({ n: 1 });
    await expect(decryptJSON(key, b, AAD)).resolves.toEqual({ n: 1 });
  });

  it('fails with DECRYPT_FAILED on wrong key', async () => {
    const token = await encryptJSON(key, { secret: 'payload' }, AAD);
    const err = await decryptJSON(wrongKey, token, AAD).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe('DECRYPT_FAILED');
    expect(err.message).toBeTruthy();
  });

  it('fails with DECRYPT_FAILED on wrong or missing AAD', async () => {
    const token = await encryptJSON(key, { secret: 'payload' }, AAD);
    await expect(decryptJSON(key, token, 'wavesync:v1:OTHER-ROOM')).rejects.toMatchObject({ code: 'DECRYPT_FAILED' });
    await expect(decryptJSON(key, token, '')).rejects.toMatchObject({ code: 'DECRYPT_FAILED' });
    await expect(decryptJSON(key, token)).rejects.toMatchObject({ code: 'DECRYPT_FAILED' });
  });

  it('fails with DECRYPT_FAILED on tampered ciphertext, tag or IV', async () => {
    const token = await encryptJSON(key, { secret: 'payload' }, AAD);
    const [ver, iv, ct] = token.split('.');

    const flip = (part, index) => {
      const chars = part.split('');
      chars[index] = chars[index] === 'A' ? 'B' : 'A';
      return chars.join('');
    };

    const badCt = `${ver}.${iv}.${flip(ct, 0)}`;
    const badTag = `${ver}.${iv}.${flip(ct, ct.length - 1)}`;
    const badIv = `${ver}.${flip(iv, 0)}.${ct}`;
    await expect(decryptJSON(key, badCt, AAD)).rejects.toMatchObject({ code: 'DECRYPT_FAILED' });
    await expect(decryptJSON(key, badTag, AAD)).rejects.toMatchObject({ code: 'DECRYPT_FAILED' });
    await expect(decryptJSON(key, badIv, AAD)).rejects.toMatchObject({ code: 'DECRYPT_FAILED' });
  });

  it('fails with DECRYPT_FAILED on malformed tokens and non-string input', async () => {
    const token = await encryptJSON(key, { ok: 1 }, AAD);
    const [, iv, ct] = token.split('.');
    const cases = [
      '',
      'garbage',
      `v2.${iv}.${ct}`,
      `v1.${iv}`,
      `v1.${iv}.${ct}.extra`,
      `v1..${ct}`,
      `v1.${iv}.`,
      `v1.${iv}.!!!`,
      `v1.${iv}.${ct.slice(0, 10)}`,
      `v1.${bytesToBase64Url(new Uint8Array(8))}.${ct}`,
      null,
      undefined,
      42,
      {},
    ];
    for (const bad of cases) {
      const err = await decryptJSON(key, bad, AAD).catch((e) => e);
      expect(err, `case ${String(bad)}`).toBeInstanceOf(Error);
      expect(err.code, `case ${String(bad)}`).toBe('DECRYPT_FAILED');
    }
    // Missing key also maps to DECRYPT_FAILED
    await expect(decryptJSON(null, token, AAD)).rejects.toMatchObject({ code: 'DECRYPT_FAILED' });
  });
});
