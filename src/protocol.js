// Wave Sync — protocol constants, room codes and state validation helpers.

import { normalizeRoomId, randomId } from './crypto.js';

export const PROTOCOL_VERSION = 1;
export const TOPIC_PREFIX = 'wavesync/v1/';

// Public Nostr relays (WSS) used as an ephemeral, permissionless pub/sub layer. Verified for
// subscribe + publish (with NIP-20 OK acknowledgements) from a real browser/Node client.
// Ephemeral kind-20001 events are broadcast by relays but not stored. Override the list at build
// time with VITE_RELAY_URLS (comma-separated wss:// URLs).
const DEFAULT_RELAY_URLS = [
  'wss://nos.lol',
  'wss://relay.nostr.net',
  'wss://relay.nostr.com',
  'wss://relay.snort.social',
  'wss://nostr.mom',
];

function readEnvRelayUrls() {
  if (typeof import.meta === 'undefined' || !import.meta.env) return [];
  const raw = import.meta.env.VITE_RELAY_URLS;
  if (typeof raw !== 'string') return [];
  const urls = [];
  for (const part of raw.split(',')) {
    const value = part.trim();
    if (!value) continue;
    try {
      const parsed = new URL(value);
      if ((parsed.protocol === 'wss:' || parsed.protocol === 'ws:') && !urls.includes(value)) urls.push(value);
    } catch {
      /* ignore malformed override entry */
    }
  }
  return urls;
}

const ENV_RELAY_URLS = readEnvRelayUrls();
export const RELAY_URLS = ENV_RELAY_URLS.length > 0 ? ENV_RELAY_URLS : DEFAULT_RELAY_URLS;

// Unambiguous room-code alphabet: no 0, O, 1, I, L.
const ROOM_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const ROOM_CODE_LENGTH = 8;

function randomIndexes(count, alphabetSize) {
  const limit = 256 - (256 % alphabetSize); // rejection sampling to avoid modulo bias
  const out = [];
  const buf = new Uint8Array(Math.max(16, count * 2));
  while (out.length < count) {
    globalThis.crypto.getRandomValues(buf);
    for (let i = 0; i < buf.length && out.length < count; i += 1) {
      if (buf[i] < limit) out.push(buf[i] % alphabetSize);
    }
  }
  return out;
}

/** Room code like "WAVE-XXXX-XXXX" (unambiguous alphabet). */
export function makeRoomCode() {
  const idx = randomIndexes(ROOM_CODE_LENGTH, ROOM_CODE_ALPHABET.length);
  const chars = idx.map((i) => ROOM_CODE_ALPHABET[i]);
  return `WAVE-${chars.slice(0, 4).join('')}-${chars.slice(4, 8).join('')}`;
}

/** A room id is valid when its normalized form is 4..32 chars long. */
export function validateRoomId(id) {
  if (typeof id !== 'string') return false;
  const normalized = normalizeRoomId(id);
  return normalized.length >= 4 && normalized.length <= 32;
}

/** Only http(s) URLs are accepted for tracks. */
export function validateTrackUrl(url) {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export function createInitialState() {
  return {
    queue: [],
    index: -1,
    isPlaying: false,
    position: 0,
    positionAt: 0,
    rev: 0,
    origin: '',
  };
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeTrack(raw, i) {
  if (!isPlainObject(raw)) throw new TypeError(`state.queue[${i}] must be an object`);
  if (typeof raw.url !== 'string' || !validateTrackUrl(raw.url)) {
    throw new TypeError(`state.queue[${i}].url must be an http(s) URL`);
  }
  if (typeof raw.title !== 'string') throw new TypeError(`state.queue[${i}].title must be a string`);
  if (typeof raw.artist !== 'string') throw new TypeError(`state.queue[${i}].artist must be a string`);
  if (typeof raw.id !== 'string' || raw.id.length === 0) {
    throw new TypeError(`state.queue[${i}].id must be a non-empty string`);
  }
  return { id: raw.id, title: raw.title, artist: raw.artist, url: raw.url.trim() };
}

/**
 * Validate/sanitize an arbitrary state-like object.
 * Unknown fields are dropped. Throws TypeError on invalid shape.
 * - queue entries: valid http(s) url, string title/artist, non-empty string id
 * - index clamped to [-1, queue.length - 1]
 * - position >= 0 finite, positionAt >= 0 finite, rev non-negative integer, origin string
 */
export function normalizeState(raw) {
  if (!isPlainObject(raw)) throw new TypeError('state must be an object');
  if (!Array.isArray(raw.queue)) throw new TypeError('state.queue must be an array');
  if (typeof raw.isPlaying !== 'boolean') throw new TypeError('state.isPlaying must be a boolean');
  if (typeof raw.origin !== 'string') throw new TypeError('state.origin must be a string');

  if (typeof raw.index !== 'number' || !Number.isFinite(raw.index) || !Number.isInteger(raw.index)) {
    throw new TypeError('state.index must be an integer');
  }
  if (typeof raw.position !== 'number' || !Number.isFinite(raw.position)) {
    throw new TypeError('state.position must be a finite number');
  }
  if (typeof raw.positionAt !== 'number' || !Number.isFinite(raw.positionAt)) {
    throw new TypeError('state.positionAt must be a finite number');
  }
  if (typeof raw.rev !== 'number' || !Number.isFinite(raw.rev) || !Number.isInteger(raw.rev) || raw.rev < 0) {
    throw new TypeError('state.rev must be a non-negative integer');
  }

  const queue = raw.queue.map(normalizeTrack);
  const maxIndex = queue.length - 1;
  const index = Math.min(Math.max(raw.index, -1), maxIndex);

  return {
    queue,
    index,
    isPlaying: raw.isPlaying,
    position: Math.max(0, raw.position),
    positionAt: Math.max(0, raw.positionAt),
    rev: raw.rev,
    origin: raw.origin,
  };
}

/** Playback position in seconds at `now` (ms), accounting for elapsed play time when playing. */
export function effectivePosition(state, now) {
  const base = state && typeof state.position === 'number' && Number.isFinite(state.position) ? Math.max(0, state.position) : 0;
  if (!state || !state.isPlaying) return base;
  const nowMs = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
  const at = typeof state.positionAt === 'number' && Number.isFinite(state.positionAt) ? state.positionAt : 0;
  return Math.max(0, base + (nowMs - at) / 1000);
}

export function roomTopic(roomHash) {
  return `${TOPIC_PREFIX}${roomHash}`;
}

export function trackId() {
  return randomId('t_');
}
