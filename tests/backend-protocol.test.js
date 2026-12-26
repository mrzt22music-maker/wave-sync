import { describe, it, expect } from 'vitest';
import {
  PROTOCOL_VERSION,
  TOPIC_PREFIX,
  RELAY_URLS,
  makeRoomCode,
  validateRoomId,
  validateTrackUrl,
  createInitialState,
  normalizeState,
  effectivePosition,
  roomTopic,
  trackId,
} from '../src/protocol.js';

const sampleTrack = (over = {}) => ({
  id: 't_1',
  title: 'Song',
  artist: 'Artist',
  url: 'https://example.com/song.mp3',
  ...over,
});

const sampleState = (over = {}) => ({
  queue: [sampleTrack(), sampleTrack({ id: 't_2', url: 'http://example.com/two.ogg' })],
  index: 0,
  isPlaying: true,
  position: 12.5,
  positionAt: 1_000_000,
  rev: 3,
  origin: 'p_abc',
  ...over,
});

describe('protocol: constants', () => {
  it('exports protocol version, topic prefix and verified relay URLs', () => {
    expect(PROTOCOL_VERSION).toBe(1);
    expect(TOPIC_PREFIX).toBe('wavesync/v1/');
    expect(Array.isArray(RELAY_URLS)).toBe(true);
    expect(RELAY_URLS.length).toBeGreaterThanOrEqual(3);
    expect(new Set(RELAY_URLS).size).toBe(RELAY_URLS.length);
    for (const url of RELAY_URLS) {
      expect(url).toMatch(/^wss:\/\/[^\s/]+/);
      expect(() => new URL(url)).not.toThrow();
    }
    expect(RELAY_URLS[0]).toBe('wss://nos.lol');
  });

  it('roomTopic prefixes the hash and trackId is unique with a t_ prefix', () => {
    expect(roomTopic('abcDEF')).toBe('wavesync/v1/abcDEF');
    const ids = new Set();
    for (let i = 0; i < 100; i += 1) {
      const id = trackId();
      expect(id.startsWith('t_')).toBe(true);
      ids.add(id);
    }
    expect(ids.size).toBe(100);
  });
});

describe('protocol: makeRoomCode', () => {
  it('creates WAVE-XXXX-XXXX codes from an unambiguous alphabet', () => {
    const seen = new Set();
    for (let i = 0; i < 100; i += 1) {
      const code = makeRoomCode();
      expect(code).toMatch(/^WAVE-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
      const body = code.slice(5).replace('-', '');
      expect(body).not.toMatch(/[01OIL]/);
      expect(validateRoomId(code)).toBe(true);
      expect(normalizeState).toBeDefined();
      seen.add(code);
    }
    expect(seen.size).toBeGreaterThan(95);
  });
});

describe('protocol: validateRoomId', () => {
  it('accepts normalized lengths 4..32 and rejects everything else', () => {
    expect(validateRoomId('ABCD')).toBe(true);
    expect(validateRoomId('  wave room  ')).toBe(true);
    expect(validateRoomId('WAVE-ABCD-EFGH')).toBe(true);
    expect(validateRoomId('a'.repeat(32))).toBe(true);
    expect(validateRoomId('abc')).toBe(false);
    expect(validateRoomId('a'.repeat(33))).toBe(false);
    expect(validateRoomId('!@#$')).toBe(false);
    expect(validateRoomId('   ')).toBe(false);
    expect(validateRoomId('')).toBe(false);
    expect(validateRoomId(null)).toBe(false);
    expect(validateRoomId(undefined)).toBe(false);
    expect(validateRoomId(1234)).toBe(false);
    expect(validateRoomId({})).toBe(false);
    // normalization strips invalid chars before measuring length
    expect(validateRoomId('a!b@c#d$')).toBe(true); // -> ABCD
    expect(validateRoomId('a!b@c#')).toBe(false); // -> ABC
  });
});

describe('protocol: validateTrackUrl', () => {
  it('accepts only http(s) URLs', () => {
    expect(validateTrackUrl('http://example.com/a.mp3')).toBe(true);
    expect(validateTrackUrl('https://example.com/a.mp3?x=1#t')).toBe(true);
    expect(validateTrackUrl('HTTPS://EXAMPLE.COM/a.mp3')).toBe(true);
    expect(validateTrackUrl('  https://example.com/a.mp3  ')).toBe(true);
    expect(validateTrackUrl('https://localhost:8080/a')).toBe(true);
  });

  it('rejects unsafe schemes, relative paths, empty and non-string values', () => {
    for (const bad of [
      'javascript:alert(1)',
      'JavaScript:alert(1)',
      'data:audio/mp3;base64,AAAA',
      'ftp://example.com/a.mp3',
      'file:///etc/passwd',
      'blob:https://example.com/x',
      '//example.com/a.mp3',
      '/relative/path.mp3',
      'example.com/a.mp3',
      'https://',
      'http://',
      '',
      '   ',
      null,
      undefined,
      123,
      {},
    ]) {
      expect(validateTrackUrl(bad), `expected reject: ${String(bad)}`).toBe(false);
    }
  });
});

describe('protocol: createInitialState', () => {
  it('returns the documented initial state as fresh objects', () => {
    const s = createInitialState();
    expect(s).toEqual({ queue: [], index: -1, isPlaying: false, position: 0, positionAt: 0, rev: 0, origin: '' });
    const s2 = createInitialState();
    s.queue.push(sampleTrack());
    expect(s2.queue).toEqual([]);
  });
});

describe('protocol: normalizeState', () => {
  it('keeps valid state and drops unknown fields from state and tracks', () => {
    const raw = sampleState({
      extra: 'drop me',
      queue: [
        { ...sampleTrack(), extra: 'drop me', duration: 123 },
        { ...sampleTrack({ id: 't_2', url: 'http://example.com/two.ogg' }), extra: 'x' },
      ],
    });
    const normalized = normalizeState(raw);
    expect(normalized).toEqual(sampleState());
    expect(Object.keys(normalized).sort()).toEqual(['index', 'isPlaying', 'origin', 'position', 'positionAt', 'queue', 'rev']);
    expect(Object.keys(normalized.queue[0]).sort()).toEqual(['artist', 'id', 'title', 'url']);
    expect(normalized).not.toBe(raw);
    expect(normalized.queue).not.toBe(raw.queue);
    expect(normalized.queue[0]).not.toBe(raw.queue[0]);
    // mutating the normalized copy does not affect the input
    normalized.queue[0].title = 'changed';
    expect(raw.queue[0].title).toBe('Song');
  });

  it('clamps index to [-1, queue.length - 1] and negative positions to 0', () => {
    expect(normalizeState(sampleState({ index: 99 })).index).toBe(1);
    expect(normalizeState(sampleState({ index: -5 })).index).toBe(-1);
    expect(normalizeState(sampleState({ index: 1 })).index).toBe(1);
    expect(normalizeState(sampleState({ index: -1 })).index).toBe(-1);
    expect(normalizeState(sampleState({ queue: [], index: 3 })).index).toBe(-1);
    expect(normalizeState(sampleState({ position: -20 })).position).toBe(0);
    expect(normalizeState(sampleState({ positionAt: -1 })).positionAt).toBe(0);
    expect(normalizeState(sampleState({ position: 0, positionAt: 0, isPlaying: false }))).toMatchObject({ position: 0, positionAt: 0, isPlaying: false });
  });

  it('throws TypeError on invalid shape', () => {
    const badStates = [
      null,
      undefined,
      'state',
      42,
      [],
      {},
      { ...sampleState(), queue: 'nope' },
      { ...sampleState(), queue: null },
      sampleState({ queue: [null] }),
      sampleState({ queue: ['track'] }),
      sampleState({ queue: [sampleTrack({ url: 'javascript:alert(1)' })] }),
      sampleState({ queue: [sampleTrack({ url: 'ftp://example.com/a.mp3' })] }),
      sampleState({ queue: [sampleTrack({ url: '' })] }),
      sampleState({ queue: [sampleTrack({ url: 42 })] }),
      sampleState({ queue: [sampleTrack({ title: 42 })] }),
      sampleState({ queue: [sampleTrack({ artist: null })] }),
      sampleState({ queue: [sampleTrack({ id: '' })] }),
      sampleState({ queue: [sampleTrack({ id: 7 })] }),
      sampleState({ index: '0' }),
      sampleState({ index: 0.5 }),
      sampleState({ index: NaN }),
      sampleState({ index: Infinity }),
      sampleState({ isPlaying: 'true' }),
      sampleState({ isPlaying: 1 }),
      sampleState({ position: '10' }),
      sampleState({ position: NaN }),
      sampleState({ position: Infinity }),
      sampleState({ positionAt: '100' }),
      sampleState({ positionAt: NaN }),
      sampleState({ rev: -1 }),
      sampleState({ rev: 1.5 }),
      sampleState({ rev: '3' }),
      sampleState({ rev: NaN }),
      sampleState({ origin: null }),
      sampleState({ origin: 5 }),
    ];
    for (const bad of badStates) {
      expect(() => normalizeState(bad), JSON.stringify(bad)).toThrow(TypeError);
    }
  });
});

describe('protocol: effectivePosition', () => {
  it('returns the stored position when paused', () => {
    const s = sampleState({ isPlaying: false, position: 42.25, positionAt: 1000 });
    expect(effectivePosition(s, 999999)).toBe(42.25);
  });

  it('adds elapsed seconds when playing', () => {
    const s = sampleState({ isPlaying: true, position: 10, positionAt: 5000 });
    expect(effectivePosition(s, 5000)).toBe(10);
    expect(effectivePosition(s, 8000)).toBe(13);
    expect(effectivePosition(s, 6500)).toBe(11.5);
    expect(effectivePosition(s, 0)).toBe(5);
  });

  it('clamps to zero and tolerates malformed numbers', () => {
    const s = sampleState({ isPlaying: true, position: 0, positionAt: 5000 });
    expect(effectivePosition(s, 0)).toBe(0);
    expect(effectivePosition(s, -1000)).toBe(0);
    const weird = sampleState({ isPlaying: true, position: -5, positionAt: 5000 });
    expect(effectivePosition(weird, 5000)).toBe(0);
    // Malformed positionAt is treated as 0
    expect(effectivePosition(sampleState({ isPlaying: true, position: 2, positionAt: 'x' }), 5000)).toBe(7);
    expect(effectivePosition(sampleState({ isPlaying: false, position: NaN }), 5000)).toBe(0);
    expect(effectivePosition(null, 1000)).toBe(0);
    const s2 = sampleState({ isPlaying: true, position: 10, positionAt: 0 });
    expect(effectivePosition(s2, 0)).toBe(10);
  });
});
