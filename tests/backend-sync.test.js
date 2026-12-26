import { describe, it, expect } from 'vitest';
import { RoomSync } from '../src/sync.js';
import { deriveRoomKey, encryptJSON, sha256Base64Url } from '../src/crypto.js';
import { RELAY_URLS, roomTopic } from '../src/protocol.js';

const AAD = 'wavesync:v1:WAVE-ROOM';

function collect(sync) {
  const events = [];
  for (const type of ['status', 'message', 'decrypt-error', 'error']) {
    sync.addEventListener(type, (e) => events.push({ type, detail: e.detail }));
  }
  return events;
}

/** Prepare a RoomSync for offline envelope tests without touching the network. */
async function prepareOfflineSync({ roomId, password, clientId }) {
  const sync = new RoomSync({ roomId, password, nickname: clientId, clientId });
  sync._key = await deriveRoomKey(roomId, password);
  // force a reconnect-free offline context by deriving the topic manually
  sync._closed = false;
  return sync;
}

function setTopic(sync, normalizedHash, aadRoom) {
  sync.roomHash = normalizedHash;
  sync.topic = roomTopic(normalizedHash);
  sync._aad = `wavesync:v1:${aadRoom}`;
}

describe('RoomSync: construction (offline)', () => {
  it('exposes documented properties and normalizes the room for AAD/topic derivation', () => {
    const sync = new RoomSync({ roomId: '  wave   room ', password: 'pw', nickname: 'Nick' });
    expect(sync.clientId).toMatch(/^p_[A-Za-z0-9_-]{16}$/);
    expect(sync.roomHash).toBeNull();
    expect(sync.topic).toBeNull();
    expect(sync.brokerUrl).toBeNull();
    expect(sync.connected).toBe(false);
    expect(sync._aad).toBe('wavesync:v1:WAVE-ROOM');
    expect(RELAY_URLS).toEqual([
      'wss://nos.lol',
      'wss://relay.nostr.net',
      'wss://relay.nostr.com',
      'wss://relay.snort.social',
      'wss://nostr.mom',
    ]);
    expect(sync._relayUrls).toEqual(RELAY_URLS);

    const custom = new RoomSync({
      roomId: 'WAVE-ROOM',
      password: 'pw',
      clientId: 'p_custom',
      relayUrls: ['wss://a.test', 'wss://b.test'],
    });
    expect(custom.clientId).toBe('p_custom');
    expect(custom._relayUrls).toEqual(['wss://a.test', 'wss://b.test']);
    expect(custom._aad).toBe(AAD);
  });

  it('is an EventTarget', () => {
    const sync = new RoomSync({ roomId: 'WAVE-ROOM', password: 'pw' });
    expect(sync).toBeInstanceOf(EventTarget);
  });
});

describe('RoomSync: encrypted envelope pipeline (offline, real crypto)', () => {
  it('encrypts with the room AAD + hash topic, decrypts for peers, and filters own/invalid envelopes', async () => {
    const hash = await sha256Base64Url('wavesync:room:WAVE-ROOM');

    const a = await prepareOfflineSync({ roomId: 'wave room', password: 'secret-pw', clientId: 'p_a' });
    const b = await prepareOfflineSync({ roomId: 'WAVE-ROOM', password: 'secret-pw', clientId: 'p_b' });
    const c = await prepareOfflineSync({ roomId: 'WAVE-ROOM', password: 'WRONG-pw', clientId: 'p_c' });
    for (const s of [a, b, c]) setTopic(s, hash, 'WAVE-ROOM');

    const eventsA = collect(a);
    const eventsB = collect(b);
    const eventsC = collect(c);

    // Mock relay client that captures publishes.
    const captured = [];
    const fakeClient = {
      connected: true,
      publish(topic, payload, opts, cb) {
        captured.push({ topic, payload, opts });
        cb();
      },
    };

    await a._publishWithClient(fakeClient, 'hello', { nickname: 'Alice', joinedAt: 111 });
    expect(captured).toHaveLength(1);
    const { topic, payload, opts } = captured[0];
    expect(topic).toBe(`wavesync/v1/${hash}`);
    expect(topic).toBe(a.topic);
    expect(opts).toEqual({});
    expect(payload).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    // Ciphertext must not leak plaintext fields.
    expect(payload).not.toContain('Alice');
    expect(payload).not.toContain('hello');

    // Peer B decrypts and receives the envelope.
    b._handleMessage(b.topic, Buffer.from(payload, 'utf8'));
    await b._rxQueue;
    expect(eventsB).toEqual([
      {
        type: 'message',
        detail: { v: 1, t: 'hello', from: 'p_a', nickname: 'Alice', joinedAt: 111 },
      },
    ]);

    // Own message is ignored.
    a._handleMessage(a.topic, payload);
    await a._rxQueue;
    expect(eventsA).toEqual([]);

    // Wrong password / wrong room key → decrypt-error (not a throw).
    c._handleMessage(c.topic, payload);
    await c._rxQueue;
    expect(eventsC.filter((e) => e.type === 'message')).toEqual([]);
    expect(eventsC.filter((e) => e.type === 'decrypt-error')).toHaveLength(1);
    expect(eventsC[0].detail.error).toBeInstanceOf(Error);
    expect(eventsC[0].detail.error.code).toBe('DECRYPT_FAILED');

    // Tampered ciphertext → decrypt-error.
    const [ver, iv, data] = payload.split('.');
    const tampered = `${ver}.${iv}.${data[0] === 'A' ? 'B' : 'A'}${data.slice(1)}`;
    eventsB.length = 0;
    b._handleMessage(b.topic, tampered);
    await b._rxQueue;
    expect(eventsB).toHaveLength(1);
    expect(eventsB[0].type).toBe('decrypt-error');
    expect(eventsB[0].detail.error.code).toBe('DECRYPT_FAILED');

    // Garbage / empty payloads → decrypt-error.
    eventsB.length = 0;
    b._handleMessage(b.topic, 'not-a-token');
    b._handleMessage(b.topic, '');
    await b._rxQueue;
    expect(eventsB.map((e) => e.type)).toEqual(['decrypt-error', 'decrypt-error']);

    // Topic mismatch is ignored entirely.
    eventsB.length = 0;
    b._handleMessage('wavesync/v1/some-other-hash', payload);
    await b._rxQueue;
    expect(eventsB).toEqual([]);

    // Same ciphertext encrypted under a different AAD fails.
    const wrongAad = await encryptJSON(b._key, { v: 1, t: 'hello', from: 'p_a' }, 'wavesync:v1:OTHER-ROOM');
    b._handleMessage(b.topic, wrongAad);
    await b._rxQueue;
    expect(eventsB.map((e) => e.type)).toEqual(['decrypt-error']);

    // Decryptable but invalid envelopes are silently ignored (wrong v, missing t, own from).
    eventsB.length = 0;
    const enc = (value) => encryptJSON(b._key, value, AAD);
    for (const bad of [
      { v: 2, t: 'hello', from: 'p_x' },
      { v: 1, from: 'p_x' },
      { v: 1, t: '', from: 'p_x' },
      { v: 1, t: 'hello', from: 'p_b' }, // own clientId
      { t: 'hello', from: 'p_x' }, // missing v
    ]) {
      b._handleMessage(b.topic, await enc(bad));
    }
    await b._rxQueue;
    expect(eventsB).toEqual([]);

    // A valid envelope still gets through afterwards (ordered delivery).
    const order = [];
    b.addEventListener('message', (e) => order.push(e.detail.n));
    b._handleMessage(b.topic, await enc({ v: 1, t: 'state', from: 'p_x', n: 1 }));
    b._handleMessage(b.topic, await enc({ v: 1, t: 'presence', from: 'p_x', n: 2 }));
    b._handleMessage(b.topic, await enc({ v: 1, t: 'presence', from: 'p_x', n: 3 }));
    await b._rxQueue;
    expect(order).toEqual([1, 2, 3]);
  });

  it('rejects publish when not connected and still allows best-effort bye on disconnect', async () => {
    const a = await prepareOfflineSync({ roomId: 'WAVE-ROOM', password: 'secret-pw', clientId: 'p_a' });
    a.topic = 'wavesync/v1/test';
    a._aad = AAD;
    await expect(a.publish('hello', {})).rejects.toMatchObject({ code: 'NOT_CONNECTED' });

    // disconnect is idempotent and emits offline once
    const events = collect(a);
    a.disconnect();
    a.disconnect();
    const offline = events.filter((e) => e.type === 'status' && e.detail.status === 'offline');
    expect(offline).toHaveLength(1);
    expect(offline[0].detail).toEqual({ status: 'offline' });
  });
});

describe('RoomSync: relay fallback (offline / local closed port)', () => {
  it('tries relays in parallel, rejects with CONNECT_FAILED when none work, and stays disconnected', async () => {
    // 127.0.0.1:1 refuses connections immediately; no public network is touched.
    const sync = new RoomSync({
      roomId: 'WAVE-OFFLINE',
      password: 'pw',
      nickname: 'Off',
      clientId: 'p_off',
      relayUrls: ['wss://127.0.0.1:1', 'wss://127.0.0.1:2'],
      connectTimeoutMs: 700,
    });
    const events = collect(sync);

    const err = await sync.connect().then(
      () => null,
      (e) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe('CONNECT_FAILED');
    expect(err.message).toContain('127.0.0.1:1');
    expect(err.message).toContain('127.0.0.1:2');
    expect(sync.connected).toBe(false);
    expect(sync.brokerUrl).toBeNull();
    expect(sync.roomHash).toBe(await sha256Base64Url('wavesync:room:WAVE-OFFLINE'));
    expect(sync.topic).toBe(`wavesync/v1/${sync.roomHash}`);
    expect(sync.topic).toBe(roomTopic(sync.roomHash));

    const statuses = events.filter((e) => e.type === 'status').map((e) => e.detail);
    expect(statuses[0]).toEqual({ status: 'connecting' });
    expect(statuses[statuses.length - 1]).toEqual({ status: 'offline' });
    // No relay acknowledged a subscription, so there must be no "online" status.
    expect(statuses.some((s) => s.status === 'online')).toBe(false);

    await expect(sync.publish('hello', {})).rejects.toMatchObject({ code: 'NOT_CONNECTED' });

    // disconnect after a failed connect is safe and does not duplicate offline.
    const before = events.length;
    sync.disconnect();
    sync.disconnect();
    expect(events.slice(before).filter((e) => e.type === 'status')).toEqual([]);
  });
});
