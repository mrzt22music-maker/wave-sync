import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { RoomSession } from '../src/session.js';
import { effectivePosition } from '../src/protocol.js';

// ------------------------------------------------------------------ fakes

class FakeBus {
  constructor() {
    this.clients = new Set();
    this.paused = false;
    this.held = [];
  }

  deliver(target, envelope) {
    const copy = JSON.parse(JSON.stringify(envelope));
    const run = () => {
      if (!target.connected) return;
      target.dispatchEvent(new CustomEvent('message', { detail: copy }));
    };
    if (this.paused) this.held.push(run);
    else queueMicrotask(run);
  }

  flushHeld() {
    const items = this.held.splice(0);
    for (const run of items) run();
  }

  release() {
    this.paused = false;
    this.flushHeld();
  }
}

class FakeSync extends EventTarget {
  constructor(bus, clientId) {
    super();
    this.bus = bus;
    this.clientId = clientId;
    this.connected = false;
    this.published = [];
    this.disconnectCount = 0;
    this.connectCount = 0;
    this.publishError = null;
    this.failConnect = null;
  }

  _emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  async connect() {
    this.connectCount += 1;
    if (this.failConnect) {
      this._emit('status', { status: 'offline' });
      throw this.failConnect;
    }
    this._emit('status', { status: 'connecting' });
    this.connected = true;
    this.bus.clients.add(this);
    this._emit('status', { status: 'online', brokerUrl: 'wss://fake.test/mqtt' });
  }

  async publish(type, data = {}) {
    if (this.publishError) throw this.publishError;
    if (!this.connected) {
      const err = new Error('FakeSync is not connected');
      err.code = 'NOT_CONNECTED';
      throw err;
    }
    const envelope = { v: 1, t: type, from: this.clientId, ...JSON.parse(JSON.stringify(data ?? {})) };
    this.published.push(envelope);
    for (const peer of [...this.bus.clients]) {
      if (peer !== this) this.bus.deliver(peer, envelope);
    }
  }

  disconnect() {
    this.disconnectCount += 1;
    const was = this.connected;
    this.connected = false;
    this.bus.clients.delete(this);
    if (was) this._emit('status', { status: 'offline' });
  }

  // Test helpers ------------------------------------------------------------
  emitMessage(envelope) {
    this._emit('message', envelope);
  }

  emit(type, detail) {
    this._emit(type, detail);
  }

  types() {
    return this.published.map((p) => p.t);
  }

  lastOfType(type) {
    const list = this.published.filter((p) => p.t === type);
    return list[list.length - 1];
  }
}

// ------------------------------------------------------------------ harness

let bus;
let clock;
const live = [];

function makeClock() {
  return {
    t: 1_700_000_000_000,
    now() {
      return this.t;
    },
    advance(ms) {
      this.t += ms;
    },
  };
}

async function flush(times = 40) {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

async function tick(ms = 100) {
  await vi.advanceTimersByTimeAsync(ms);
  await flush();
}

async function makeSession({ id, nickname = id, ...rest } = {}) {
  const sync = new FakeSync(bus, id);
  const session = new RoomSession({
    roomId: 'WAVE-UNIT-ROOM',
    password: 'unit-test-password',
    nickname,
    clientId: id,
    sync,
    now: () => clock.now(),
    presenceIntervalMs: 3000,
    presenceTtlMs: 10000,
    heartbeatMs: 2000,
    heartbeatPausedMs: 5000,
    ...rest,
  });
  const events = [];
  for (const type of ['state', 'peers', 'status', 'error', 'decrypt-error']) {
    session.addEventListener(type, (e) => events.push({ type, detail: e.detail }));
  }
  const entry = { id, session, sync, events };
  live.push(entry);
  return entry;
}

function stateEvents(entry, kind) {
  return entry.events.filter((e) => e.type === 'state' && (!kind || e.detail.kind === kind));
}

function peersEvents(entry) {
  return entry.events.filter((e) => e.type === 'peers');
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

/** Compare playback-equivalent state (heartbeat snapshots advance position/positionAt). */
function expectSamePlayback(a, b, at) {
  const sa = a.session.state;
  const sb = b.session.state;
  expect(sb.queue).toEqual(sa.queue);
  expect(sb.index).toBe(sa.index);
  expect(sb.isPlaying).toBe(sa.isPlaying);
  expect(sb.rev).toBe(sa.rev);
  expect(sb.origin).toBe(sa.origin);
  expect(effectivePosition(sb, at)).toBeCloseTo(effectivePosition(sa, at), 6);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
  bus = new FakeBus();
  clock = makeClock();
  live.length = 0;
});

afterEach(() => {
  for (const entry of live) {
    try {
      entry.session.disconnect();
    } catch {
      /* ignore */
    }
  }
  vi.clearAllTimers();
  vi.useRealTimers();
});

const track = (over = {}) => ({ title: 'Song', artist: 'Artist', url: 'https://example.com/song.mp3', ...over });

// ------------------------------------------------------------------ tests

describe('RoomSession: basics', () => {
  it('exposes clientId, initial state, peers, isLeader and forwards status + hello on connect', async () => {
    const a = await makeSession({ id: 'p_a', nickname: 'Alice' });
    expect(a.session.clientId).toBe('p_a');
    expect(a.session.state).toEqual({
      queue: [],
      index: -1,
      isPlaying: false,
      position: 0,
      positionAt: 0,
      rev: 0,
      origin: '',
    });
    expect(a.session.peers).toEqual([
      { id: 'p_a', nickname: 'Alice', joinedAt: clock.now(), isLeader: true, isSelf: true },
    ]);
    expect(a.session.isLeader).toBe(true);

    // getters return defensive copies
    const stateCopy = a.session.state;
    stateCopy.queue.push({ id: 'x', title: 'x', artist: 'x', url: 'https://x.test/x.mp3' });
    stateCopy.index = 0;
    expect(a.session.state.queue).toEqual([]);
    expect(a.session.state.index).toBe(-1);
    const peersCopy = a.session.peers;
    peersCopy[0].isLeader = false;
    peersCopy.push({ id: 'fake' });
    expect(a.session.peers).toHaveLength(1);
    expect(a.session.peers[0].isLeader).toBe(true);

    await a.session.connect();
    await flush();

    expect(a.events.filter((e) => e.type === 'status').map((e) => e.detail)).toEqual([
      { status: 'connecting' },
      { status: 'online', brokerUrl: 'wss://fake.test/mqtt' },
    ]);
    const initStates = stateEvents(a);
    expect(initStates).toHaveLength(1);
    expect(initStates[0].detail).toEqual({
      state: {
        queue: [],
        index: -1,
        isPlaying: false,
        position: 0,
        positionAt: 0,
        rev: 0,
        origin: '',
      },
      local: false,
      kind: 'init',
    });
    expect(peersEvents(a)).toHaveLength(1);
    expect(peersEvents(a)[0].detail.peers).toHaveLength(1);

    expect(a.sync.published).toHaveLength(1);
    expect(a.sync.published[0]).toEqual({
      v: 1,
      t: 'hello',
      from: 'p_a',
      nickname: 'Alice',
      joinedAt: clock.now(),
    });
  });

  it('publishes presence every presenceIntervalMs and does not heartbeat without a current track', async () => {
    const a = await makeSession({ id: 'p_a', nickname: 'Alice' });
    await a.session.connect();
    await flush();
    a.sync.published.length = 0;

    clock.advance(3000);
    await tick(100);
    expect(a.sync.types()).toEqual(['presence']);
    expect(a.sync.published[0]).toMatchObject({ v: 1, t: 'presence', from: 'p_a', nickname: 'Alice', joinedAt: a.session.peers[0].joinedAt });

    clock.advance(1000);
    await tick(100);
    expect(a.sync.types()).toEqual(['presence']);

    clock.advance(2000);
    await tick(100);
    expect(a.sync.types()).toEqual(['presence', 'presence']);

    // Leader with an empty queue must not emit heartbeats.
    clock.advance(60000);
    await tick(100);
    expect(a.sync.types().filter((t) => t === 'state')).toEqual([]);
  });

  it('re-starting connect or calling connect twice is harmless', async () => {
    const a = await makeSession({ id: 'p_a' });
    await a.session.connect();
    await a.session.connect();
    expect(a.sync.connectCount).toBe(1);
    expect(stateEvents(a)).toHaveLength(1);
  });
});

describe('RoomSession: handshake & presence', () => {
  it('two sessions discover each other, elect the earlier joiner, and avoid presence storms', async () => {
    const a = await makeSession({ id: 'p_a', nickname: 'Alice' });
    await a.session.connect();
    await flush();
    clock.advance(10);
    const b = await makeSession({ id: 'p_b', nickname: 'Bob' });
    await b.session.connect();
    await flush(60);

    expect(a.sync.types()).toEqual(['hello', 'presence', 'state']);
    expect(b.sync.types()).toEqual(['hello']); // B only announced itself; A's presence/state trigger no replies

    expect(a.session.isLeader).toBe(true);
    expect(b.session.isLeader).toBe(false);
    expect(a.session.peers.map((p) => [p.id, p.nickname, p.isLeader, p.isSelf])).toEqual([
      ['p_a', 'Alice', true, true],
      ['p_b', 'Bob', false, false],
    ]);
    expect(b.session.peers.map((p) => [p.id, p.isLeader, p.isSelf])).toEqual([
      ['p_a', true, false],
      ['p_b', false, true],
    ]);
    // B received A's leader snapshot as a same-rev update of the (still empty) initial state
    expect(stateEvents(b).map((e) => e.detail.kind)).toEqual(['init', 'heartbeat']);
    expect(stateEvents(b)[1].detail.local).toBe(false);
    expect(b.session.state).toEqual({
      queue: [],
      index: -1,
      isPlaying: false,
      position: 0,
      positionAt: clock.now(),
      rev: 0,
      origin: '',
    });
    expectSamePlayback(a, b, clock.now());
  });

  it('elects the smallest (joinedAt, id) peer; equal joinedAt ties break by id', async () => {
    const first = await makeSession({ id: 'p_z', nickname: 'Zed' });
    await first.session.connect();
    await flush();
    // same clock value → equal joinedAt
    const second = await makeSession({ id: 'p_a', nickname: 'Amy' });
    await second.session.connect();
    await flush(60);

    expect(first.session.peers[0].joinedAt).toBe(second.session.peers[0].joinedAt);
    expect(first.session.isLeader).toBe(false);
    expect(second.session.isLeader).toBe(true);
    for (const entry of [first, second]) {
      expect(entry.session.peers.map((p) => [p.id, p.isLeader])).toEqual([
        ['p_a', true],
        ['p_z', false],
      ]);
    }
  });

  it('presence refreshes keep peers online across the TTL', async () => {
    const a = await makeSession({ id: 'p_a', nickname: 'Alice' });
    await a.session.connect();
    await flush();
    clock.advance(10);
    const b = await makeSession({ id: 'p_b', nickname: 'Bob' });
    await b.session.connect();
    await flush(60);
    const peersEventCountBefore = peersEvents(b).length;
    a.events.length = 0;
    b.events.length = 0;

    for (let i = 0; i < 5; i += 1) {
      clock.advance(3000);
      await tick(3000);
    }
    expect(a.session.peers.map((p) => p.id)).toEqual(['p_a', 'p_b']);
    expect(b.session.peers.map((p) => p.id)).toEqual(['p_a', 'p_b']);
    // No peer-set changes while everyone keeps sending presence.
    expect(peersEvents(b).filter((e) => e.detail.peers.length !== 2)).toEqual([]);
    expect(peersEvents(b).length).toBeLessThanOrEqual(peersEventCountBefore + 1);
    expect(a.sync.types()).toContain('presence');
    expect(b.sync.types()).toContain('presence');
  });
});

describe('RoomSession: state synchronization', () => {
  async function twoPeers() {
    const a = await makeSession({ id: 'p_a', nickname: 'Alice' });
    await a.session.connect();
    await flush();
    clock.advance(10);
    const b = await makeSession({ id: 'p_b', nickname: 'Bob' });
    await b.session.connect();
    await flush(60);
    a.events.length = 0;
    b.events.length = 0;
    return { a, b };
  }

  it('converges after queue and playback actions (only the actor emits a local action event)', async () => {
    const { a, b } = await twoPeers();

    const t1 = a.session.addTrack(track({ title: 'One', artist: 'A1', url: 'https://example.com/one.mp3' }));
    expect(t1).toMatchObject({ title: 'One', artist: 'A1', url: 'https://example.com/one.mp3' });
    expect(t1.id).toMatch(/^t_/);
    expect(Object.keys(t1).sort()).toEqual(['artist', 'id', 'title', 'url']);
    await flush();
    expect(b.session.state).toEqual(a.session.state);
    expect(a.session.state).toMatchObject({ index: 0, isPlaying: false, position: 0, rev: 1, origin: 'p_a' });
    expect(stateEvents(a)).toHaveLength(1);
    expect(stateEvents(a)[0].detail).toEqual({ state: a.session.state, local: true, kind: 'action' });
    expect(stateEvents(b)).toHaveLength(1);
    expect(stateEvents(b)[0].detail).toEqual({ state: b.session.state, local: false, kind: 'remote' });

    const sequences = [
      (s) => s.play(10),
      (s) => s.seek(12.5),
      (s) => s.pause(),
      (s) => s.play(),
      (s) => s.pause(20),
      (s) => s.play(3),
      (s) => s.addTracks([
        track({ title: 'Two', artist: 'A2', url: 'https://example.com/two.mp3' }),
        track({ title: 'Three', artist: 'A3', url: 'https://example.com/three.mp3' }),
      ]),
      (s) => s.next(),
      (s) => s.next(),
      (s) => s.next(),
      (s) => s.prev(),
      (s) => s.seek(10),
      (s) => s.prev(),
      (s) => s.playTrack(t1.id),
      (s) => s.pause(5),
      (s) => s.prev(),
      (s) => s.prev(),
    ];

    let expectedRev = 1;
    for (const [i, run] of sequences.entries()) {
      const actor = i % 2 === 0 ? a : b;
      const follower = i % 2 === 0 ? b : a;
      const actorEventsBefore = stateEvents(actor).length;
      const followerEventsBefore = stateEvents(follower).length;
      run(actor.session);
      await flush();
      expectedRev += 1;
      expect(actor.session.state.rev, `step ${i} (${run})`).toBe(expectedRev);
      expect(actor.session.state.origin).toBe(actor.id);
      expect(stateEvents(actor).length).toBe(actorEventsBefore + 1);
      expect(stateEvents(actor)[stateEvents(actor).length - 1].detail).toEqual({
        state: actor.session.state,
        local: true,
        kind: 'action',
      });
      expect(stateEvents(follower).length).toBe(followerEventsBefore + 1);
      expect(stateEvents(follower)[stateEvents(follower).length - 1].detail).toEqual({
        state: follower.session.state,
        local: false,
        kind: 'remote',
      });
      expect(follower.session.state).toEqual(actor.session.state);
    }

    // Sanity-check the final playback values after the sequence above:
    // ...pause(5) → prev (restart current, paused) → prev (wrap to last track, playing).
    const finalState = a.session.state;
    expect(finalState.queue.map((t) => t.title)).toEqual(['One', 'Two', 'Three']);
    expect(finalState.index).toBe(2);
    expect(finalState.isPlaying).toBe(true);
    expect(finalState.position).toBe(0);
    expect(finalState.origin).toBe('p_a');
  });

  it('publishes each local action once with a state envelope and sentAt', async () => {
    const { a } = await twoPeers();
    a.sync.published.length = 0;
    clock.advance(250);
    a.session.addTrack(track({ title: 'Solo' }));
    await flush();
    expect(a.sync.published).toHaveLength(1);
    const envelope = a.sync.published[0];
    expect(envelope).toEqual({
      v: 1,
      t: 'state',
      from: 'p_a',
      state: a.session.state,
      sentAt: clock.now(),
    });
  });

  it('late joiner receives the current state from the leader after hello', async () => {
    const { a, b } = await twoPeers();
    a.session.addTrack(track({ title: 'Late', artist: 'Joiner', url: 'https://example.com/late.mp3' }));
    a.session.play(30);
    await flush();
    clock.advance(500);

    const c = await makeSession({ id: 'p_c', nickname: 'Cara' });
    await c.session.connect();
    await flush(80);

    expect(c.events.filter((e) => e.type === 'state').map((e) => e.detail.kind)).toEqual(['init', 'remote']);
    expect(stateEvents(c)[1].detail.local).toBe(false);
    expectSamePlayback(a, c, clock.now());
    expect(c.session.state.isPlaying).toBe(true);
    expect(effectivePosition(c.session.state, clock.now())).toBeCloseTo(30.5, 6);
    expect(c.session.peers.map((p) => p.id)).toEqual(['p_a', 'p_b', 'p_c']);
    expect(c.session.isLeader).toBe(false);
    expect(a.session.peers.map((p) => p.id)).toEqual(['p_a', 'p_b', 'p_c']);
    expect(b.session.peers.map((p) => p.id)).toEqual(['p_a', 'p_b', 'p_c']);

    // Late joiner's own actions now flow back to the original peers.
    c.session.pause(31);
    await flush();
    expect(a.session.state).toEqual(c.session.state);
    expect(b.session.state).toEqual(c.session.state);
    expect(a.session.state).toMatchObject({ isPlaying: false, position: 31, origin: 'p_c' });
  });

  it('late joiner does not override the leader when the snapshot rev is 0', async () => {
    const a = await makeSession({ id: 'p_a', nickname: 'Alice' });
    await a.session.connect();
    await flush();
    clock.advance(10);
    const b = await makeSession({ id: 'p_b', nickname: 'Bob' });
    await b.session.connect();
    await flush(80);
    expectSamePlayback(a, b, clock.now());
    expect(b.session.state).toMatchObject({ queue: [], index: -1, isPlaying: false, rev: 0, origin: '' });
    expect(b.session.peers).toHaveLength(2);
  });

  it('ignores remote state with a lower rev or losing tie-break, accepts heartbeat and higher origin', async () => {
    const { a, b } = await twoPeers();
    a.session.addTrack(track({ title: 'Base' }));
    await flush();
    expect(b.session.state).toMatchObject({ rev: 1, origin: 'p_a' });

    const base = b.session.state;

    // 1) lower rev from a known peer → ignored
    b.events.length = 0;
    b.sync.emitMessage({
      v: 1,
      t: 'state',
      from: 'p_a',
      state: { ...clone(base), rev: 0, queue: [], index: -1, origin: 'p_a', position: 99 },
      sentAt: clock.now(),
    });
    await flush();
    expect(b.session.state).toEqual(base);
    expect(stateEvents(b)).toHaveLength(0);

    // 2) same rev, same origin → accepted as heartbeat (position snapshot refresh)
    clock.advance(1000);
    b.sync.emitMessage({
      v: 1,
      t: 'state',
      from: 'p_a',
      state: { ...clone(base), position: 42, positionAt: clock.now(), isPlaying: true },
      sentAt: clock.now(),
    });
    await flush();
    expect(stateEvents(b).map((e) => e.detail.kind)).toEqual(['heartbeat']);
    expect(stateEvents(b)[0].detail.local).toBe(false);
    expect(b.session.state).toMatchObject({ rev: 1, origin: 'p_a', position: 42, positionAt: clock.now(), isPlaying: true });

    // 3) same rev, lower origin → ignored
    b.events.length = 0;
    b.sync.emitMessage({
      v: 1,
      t: 'state',
      from: 'p_a',
      state: { ...clone(b.session.state), origin: 'p_0', position: 1 },
      sentAt: clock.now(),
    });
    await flush();
    expect(stateEvents(b)).toHaveLength(0);
    expect(b.session.state.origin).toBe('p_a');

    // 4) same rev, higher origin → accepted (tie-break) with kind heartbeat
    b.sync.emitMessage({
      v: 1,
      t: 'state',
      from: 'p_a',
      state: { ...clone(b.session.state), origin: 'p_z', position: 7, positionAt: clock.now(), isPlaying: false },
      sentAt: clock.now(),
    });
    await flush();
    expect(stateEvents(b).map((e) => e.detail.kind)).toEqual(['heartbeat']);
    expect(b.session.state).toMatchObject({ rev: 1, origin: 'p_z', position: 7, isPlaying: false });

    // 5) higher rev → accepted as remote, local rev tracker follows
    b.events.length = 0;
    b.sync.emitMessage({
      v: 1,
      t: 'state',
      from: 'p_a',
      state: { ...clone(b.session.state), rev: 5, origin: 'p_a', position: 3 },
      sentAt: clock.now(),
    });
    await flush();
    expect(stateEvents(b).map((e) => e.detail.kind)).toEqual(['remote']);
    expect(b.session.state.rev).toBe(5);
    // Next local action bumps from the accepted rev.
    b.session.play();
    await flush();
    expect(b.session.state.rev).toBe(6);
  });

  it('concurrent same-rev actions converge deterministically to the higher origin', async () => {
    const { a, b } = await twoPeers();
    a.session.addTrack(track({ title: 'Base' }));
    await flush();
    expect(b.session.state.rev).toBe(1);

    bus.paused = true;
    a.session.addTrack(track({ title: 'Alpha', url: 'https://example.com/a.mp3' })); // rev 2 origin p_a
    b.session.addTrack(track({ title: 'Beta', url: 'https://example.com/b.mp3' })); // rev 2 origin p_b
    expect(a.session.state).toMatchObject({ rev: 2, origin: 'p_a' });
    expect(b.session.state).toMatchObject({ rev: 2, origin: 'p_b' });
    bus.release();
    await flush(80);

    expect(a.session.state).toEqual(b.session.state);
    expect(a.session.state.rev).toBe(2);
    expect(a.session.state.origin).toBe('p_b'); // 'p_b' > 'p_a'
    expect(a.session.state.queue.map((t) => t.title)).toEqual(['Base', 'Beta']);
  });

  it('rejects malformed remote state with INVALID_STATE and keeps running', async () => {
    const { a, b } = await twoPeers();
    const before = a.session.state;
    a.sync.emitMessage({ v: 1, t: 'state', from: 'p_b', state: { queue: 'nope' }, sentAt: clock.now() });
    await flush();
    expect(a.session.state).toEqual(before);
    const errors = a.events.filter((e) => e.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0].detail.code).toBe('INVALID_STATE');
    expect(typeof errors[0].detail.message).toBe('string');

    // Missing state entirely
    a.sync.emitMessage({ v: 1, t: 'state', from: 'p_b', sentAt: clock.now() });
    await flush();
    expect(a.events.filter((e) => e.type === 'error')).toHaveLength(2);

    // Session is still usable afterwards
    b.session.addTrack(track({ title: 'After Error' }));
    await flush();
    expect(a.session.state.queue.map((t) => t.title)).toEqual(['After Error']);
  });

  it('ignores unknown message types, missing from and own echoes', async () => {
    const { a, b } = await twoPeers();
    a.events.length = 0;
    a.sync.emitMessage({ v: 1, t: 'mystery', from: 'p_b', foo: 1 });
    a.sync.emitMessage({ v: 1, t: 'state', state: b.session.state, sentAt: clock.now() });
    a.sync.emitMessage({ v: 1, t: 'state', from: 'p_a', state: b.session.state, sentAt: clock.now() });
    a.sync.emitMessage(null);
    a.sync.emitMessage('nope');
    await flush();
    expect(a.events).toEqual([]);
    expect(a.session.state.rev).toBe(0);
    expect(a.session.peers).toHaveLength(2);
  });
});

describe('RoomSession: leader heartbeats & failover', () => {
  async function threePeers() {
    const a = await makeSession({ id: 'p_a', nickname: 'Alice' });
    await a.session.connect();
    await flush();
    clock.advance(10);
    const b = await makeSession({ id: 'p_b', nickname: 'Bob' });
    await b.session.connect();
    await flush(60);
    clock.advance(10);
    const c = await makeSession({ id: 'p_c', nickname: 'Cara' });
    await c.session.connect();
    await flush(80);
    for (const e of [a, b, c]) e.events.length = 0;
    return { a, b, c };
  }

  it('leader heartbeats every 2s while playing and every 5s while paused, without bumping rev', async () => {
    const { a, b } = await threePeers();
    expect(a.session.isLeader).toBe(true);
    expect(b.session.isLeader).toBe(false);

    a.session.addTrack(track({ title: 'Beat', url: 'https://example.com/beat.mp3' }));
    a.session.play(0);
    await flush(60);
    expect(b.session.state).toMatchObject({ rev: 2, isPlaying: true, position: 0 });

    // Reset heartbeat phase: send an action at a known time, then observe.
    const tPlay = clock.now();
    b.events.length = 0;
    b.sync.published.length = 0;

    // Follower never sends state heartbeats.
    clock.advance(2000);
    await tick(100);
    expect(b.sync.types().filter((t) => t === 'state')).toEqual([]);
    await flush(60);

    const hb1 = stateEvents(b, 'heartbeat');
    expect(hb1.length).toBeGreaterThanOrEqual(1);
    const snap1 = b.session.state;
    expect(snap1.rev).toBe(2);
    expect(snap1.origin).toBe('p_a');
    expect(snap1.isPlaying).toBe(true);
    expect(snap1.positionAt).toBe(clock.now());
    expect(snap1.position).toBeCloseTo(effectivePosition(a.session.state, clock.now()), 6);
    expect(snap1.position).toBeGreaterThanOrEqual(2); // ≈ tPlay→now elapsed playing time
    const countAfterFirst = hb1.length;

    // Not due again 1s later.
    clock.advance(1000);
    await tick(100);
    expect(stateEvents(b, 'heartbeat').length).toBe(countAfterFirst);
    expect(b.session.state).toEqual(snap1);

    // Due again at +2s → fresh position snapshot.
    clock.advance(1000);
    await tick(100);
    await flush(60);
    expect(stateEvents(b, 'heartbeat').length).toBe(countAfterFirst + 1);
    const snap2 = b.session.state;
    expect(snap2.rev).toBe(2);
    expect(snap2.positionAt).toBe(clock.now());
    expect(snap2.position - snap1.position).toBeCloseTo(2, 6);
    expect(snap2.position).toBeCloseTo(effectivePosition(a.session.state, clock.now()), 6);

    // Paused: interval becomes 5s; position stays put.
    a.session.pause(4.2);
    await flush(60);
    expect(b.session.state).toMatchObject({ rev: 3, isPlaying: false, position: 4.2, origin: 'p_a' });
    b.events.length = 0;

    clock.advance(3000);
    await tick(100);
    await flush(60);
    expect(stateEvents(b, 'heartbeat')).toHaveLength(0);

    clock.advance(2000);
    await tick(100);
    await flush(60);
    expect(stateEvents(b, 'heartbeat')).toHaveLength(1);
    expect(b.session.state.rev).toBe(3);
    expect(b.session.state.isPlaying).toBe(false);
    expect(b.session.state.position).toBe(4.2);
    expect(b.session.state.positionAt).toBe(clock.now());

    // A follower action also resets nothing about rev monotonicity.
    b.session.play();
    await flush(60);
    expect(a.session.state).toMatchObject({ rev: 4, origin: 'p_b', isPlaying: true });
  });

  it('leader failover on TTL expiry: peers drop the stale leader, new leader sends a snapshot and heartbeats', async () => {
    const { a, b, c } = await threePeers();
    a.session.addTrack(track({ title: 'Survive', artist: 'X', url: 'https://example.com/survive.mp3' }));
    a.session.play(0);
    await flush(80);
    expect(b.session.state).toEqual(a.session.state);
    expect(c.session.state).toEqual(a.session.state);

    // A goes silent without a bye (network drop).
    a.sync.disconnect();
    await flush(60);
    const lastSeenA = b.session._peers.get('p_a').lastSeen;
    expect(lastSeenA).toBeGreaterThan(0);

    // Advance to exactly TTL after A's last message: A is still considered online (<= TTL).
    clock.advance(lastSeenA + 10000 - clock.now());
    b.events.length = 0;
    c.events.length = 0;
    await tick(100);
    expect(b.session.peers.map((p) => p.id)).toEqual(['p_a', 'p_b', 'p_c']);
    expect(b.session.isLeader).toBe(false);
    expect(b.events.filter((e) => e.type === 'peers')).toHaveLength(0);

    // One millisecond past TTL → A expires, B becomes leader, peer sets update once.
    b.sync.published.length = 0;
    clock.advance(1);
    await tick(100);
    await flush(80);

    expect(b.session.peers.map((p) => [p.id, p.isLeader, p.isSelf])).toEqual([
      ['p_b', true, true],
      ['p_c', false, false],
    ]);
    expect(c.session.peers.map((p) => [p.id, p.isLeader, p.isSelf])).toEqual([
      ['p_b', true, false],
      ['p_c', false, true],
    ]);
    expect(b.session.isLeader).toBe(true);
    expect(c.session.isLeader).toBe(false);
    const bPeers = b.events.filter((e) => e.type === 'peers');
    expect(bPeers).toHaveLength(1);
    expect(bPeers[0].detail.peers.map((p) => p.id)).toEqual(['p_b', 'p_c']);

    // B (new leader) immediately published a snapshot with advanced position, same rev/origin.
    const failoverNow = clock.now();
    const snapshot = b.sync.published.filter((p) => p.t === 'state').pop();
    expect(snapshot).toBeTruthy();
    expect(snapshot.from).toBe('p_b');
    expect(snapshot.sentAt).toBe(failoverNow);
    expect(snapshot.state).toMatchObject({ rev: 2, origin: 'p_a', isPlaying: true, positionAt: failoverNow });
    expect(snapshot.state.position).toBeCloseTo(effectivePosition(b.session.state, failoverNow), 6);
    expect(snapshot.state.position).toBeGreaterThan(0);

    // C accepted it as a heartbeat with the fresh snapshot values.
    expect(c.session.state).toMatchObject({
      rev: 2,
      origin: 'p_a',
      isPlaying: true,
      position: snapshot.state.position,
      positionAt: failoverNow,
    });
    expect(stateEvents(c).map((e) => e.detail.kind)).toContain('heartbeat');

    // New leader keeps heartbeating on the playing interval.
    c.events.length = 0;
    clock.advance(2000);
    await tick(100);
    await flush(80);
    expect(stateEvents(c, 'heartbeat')).toHaveLength(1);
    expect(c.session.state.positionAt).toBe(clock.now());
    expect(c.session.state.position).toBeCloseTo(effectivePosition(b.session.state, clock.now()), 6);

    // A later tick with no changes does not re-emit peers.
    const bPeersCount = b.events.filter((e) => e.type === 'peers').length;
    clock.advance(1000);
    await tick(100);
    expect(b.events.filter((e) => e.type === 'peers')).toHaveLength(bPeersCount);
  });

  it('bye removes the peer immediately and triggers leader failover with a snapshot', async () => {
    const { a, b, c } = await threePeers();
    a.session.addTrack(track({ title: 'Bye', url: 'https://example.com/bye.mp3' }));
    a.session.play(0);
    await flush(80);
    b.events.length = 0;
    c.events.length = 0;
    a.sync.published.length = 0;

    const beforeLeave = clock.now();
    a.session.disconnect();
    await flush(100);

    expect(a.sync.published.map((p) => p.t)).toEqual(['bye']);
    expect(a.sync.disconnectCount).toBe(1);

    for (const entry of [b, c]) {
      expect(entry.session.peers.map((p) => [p.id, p.isLeader])).toEqual([
        ['p_b', true],
        ['p_c', false],
      ]);
    }
    expect(b.session.isLeader).toBe(true);
    expect(b.session.state).toMatchObject({ rev: 2, origin: 'p_a', isPlaying: true });
    const snap = b.sync.lastOfType('state');
    expect(snap).toBeTruthy();
    expect(snap.state.rev).toBe(2);
    expect(snap.state.positionAt).toBe(beforeLeave);
    expect(c.session.state).toEqual(snap.state);
    expect(c.session.state).toEqual(b.session.state);

    // Leaving a 2-peer room with no current track: follower becomes leader, remains functional.
    c.session.addTrack(track({ title: 'Cara track', url: 'https://example.com/c.mp3' }));
    await flush(60);
    expect(b.session.state.queue.map((t) => t.title)).toEqual(['Bye', 'Cara track']);
    b.session.next();
    await flush(60);
    expect(c.session.state).toMatchObject({ index: 1, isPlaying: true, origin: 'p_b' });
  });

  it('disconnect is idempotent, stops timers, publishes bye once and ignores later messages', async () => {
    const { a, b } = await threePeers();
    a.sync.published.length = 0;
    a.session.disconnect();
    a.session.disconnect();
    await flush(60);

    expect(a.sync.disconnectCount).toBe(1);
    expect(a.sync.types()).toEqual(['bye']);
    expect(a.sync.published[0]).toMatchObject({ v: 1, t: 'bye', from: 'p_a' });
    expect(stateEvents(a)).toHaveLength(0);

    // No timers keep publishing after disconnect.
    clock.advance(30000);
    await tick(3000);
    expect(a.sync.types()).toEqual(['bye']);

    // Messages arriving after disconnect are ignored.
    b.events.length = 0;
    b.session.addTrack(track({ title: 'After leave' }));
    await flush(60);
    expect(a.session.state.queue).toEqual([]);
    expect(b.session.state.queue.map((t) => t.title)).toEqual(['After leave']);
  });
});

describe('RoomSession: local action edge cases', () => {
  async function solo() {
    const a = await makeSession({ id: 'p_a', nickname: 'Alice' });
    await a.session.connect();
    await flush(20);
    a.events.length = 0;
    a.sync.published.length = 0;
    return a;
  }

  it('no-ops on empty queue / unknown ids / invalid input without bumping rev or emitting', async () => {
    const a = await solo();
    a.session.play();
    a.session.play(5);
    a.session.pause();
    a.session.pause(3);
    a.session.next();
    a.session.prev();
    a.session.seek(10);
    a.session.seek(-10);
    a.session.playTrack('missing');
    a.session.removeTrack('missing');
    await flush();
    expect(stateEvents(a)).toHaveLength(0);
    expect(a.sync.published).toHaveLength(0);
    expect(a.session.state.rev).toBe(0);

    for (const bad of [
      undefined,
      null,
      {},
      { url: '' },
      { url: 'javascript:alert(1)' },
      { url: 'data:audio/mp3;base64,AAAA' },
      { url: 'ftp://example.com/a.mp3' },
      { url: 'not a url' },
      { url: 123 },
    ]) {
      let err;
      try {
        a.session.addTrack(bad);
      } catch (e) {
        err = e;
      }
      expect(err, `expected throw for ${JSON.stringify(bad)}`).toBeInstanceOf(Error);
      expect(err.code).toBe('INVALID_URL');
    }
    expect(() => a.session.addTracks('nope')).toThrow(TypeError);
    expect(a.session.addTracks([])).toEqual([]);
    expect(() =>
      a.session.addTracks([
        track({ title: 'Good' }),
        { title: 'Bad', artist: 'Bad', url: 'javascript:alert(1)' },
      ]),
    ).toThrowError(/http/i);
    expect(a.session.state.queue).toEqual([]);
    expect(stateEvents(a)).toHaveLength(0);
    expect(a.sync.published).toHaveLength(0);
  });

  it('addTrack sanitizes fields, derives title/artist, selects the first track paused, and appends later', async () => {
    const a = await solo();
    const first = a.session.addTrack({ url: '  https://cdn.example.com/music/My%20Song.mp3  ', title: '  Real Title  ', artist: '  Real Artist  ', extra: 'drop' });
    expect(first).toEqual({ id: first.id, title: 'Real Title', artist: 'Real Artist', url: 'https://cdn.example.com/music/My%20Song.mp3' });
    expect(first).not.toHaveProperty('extra');
    await flush();
    expect(stateEvents(a)).toHaveLength(1);
    expect(stateEvents(a)[0].detail.kind).toBe('action');
    expect(a.session.state).toMatchObject({ index: 0, isPlaying: false, position: 0, positionAt: clock.now(), rev: 1, origin: 'p_a' });

    clock.advance(500);
    const second = a.session.addTrack({ url: 'https://cdn.example.com/path/wave_demo-track.ogg', title: '   ' });
    expect(second.title).toBe('wave demo-track');
    expect(second.artist).toBe('Unknown artist');
    await flush();
    expect(a.session.state).toMatchObject({ index: 0, isPlaying: false, position: 0, positionAt: clock.now(), rev: 2 });

    const third = a.session.addTrack({ url: 'https://example.com/', artist: 'Only Artist' });
    expect(third.title).toBe('Untitled');
    expect(third.artist).toBe('Only Artist');
    expect(a.session.state.queue.map((t) => t.id)).toEqual([first.id, second.id, third.id]);
    expect(new Set([first.id, second.id, third.id]).size).toBe(3);
    expect(a.session.state.index).toBe(0);
  });

  it('addTracks appends atomically in one rev and selects the first appended track when index is -1', async () => {
    const a = await solo();
    const added = a.session.addTracks([
      { title: 'A', artist: 'AA', url: 'https://example.com/a.mp3' },
      { title: 'B', artist: 'BB', url: 'https://example.com/b.mp3' },
    ]);
    expect(added.map((t) => t.title)).toEqual(['A', 'B']);
    await flush();
    expect(stateEvents(a)).toHaveLength(1);
    expect(a.session.state).toMatchObject({ index: 0, isPlaying: false, position: 0, rev: 1 });
    expect(a.session.state.queue).toHaveLength(2);

    a.session.addTracks([{ title: 'C', artist: 'CC', url: 'https://example.com/c.mp3' }]);
    await flush();
    expect(a.session.state).toMatchObject({ index: 0, rev: 2 });
    expect(a.session.state.queue.map((t) => t.title)).toEqual(['A', 'B', 'C']);
    expect(stateEvents(a)).toHaveLength(2);
  });

  it('play/pause/seek/playTrack/next/prev semantics with clamped positions and rev bumps', async () => {
    const a = await solo();
    const [t1, t2, t3] = a.session.addTracks([
      { title: 'One', artist: 'X', url: 'https://example.com/1.mp3' },
      { title: 'Two', artist: 'X', url: 'https://example.com/2.mp3' },
      { title: 'Three', artist: 'X', url: 'https://example.com/3.mp3' },
    ]);
    await flush();
    const rev = () => a.session.state.rev;

    // play on selected track keeps stored position; bump rev
    a.session.play();
    expect(a.session.state).toMatchObject({ index: 0, isPlaying: true, position: 0, rev: 2 });
    clock.advance(1500);
    a.session.play(7); // play with explicit currentTime acts as seek + play
    expect(a.session.state).toMatchObject({ isPlaying: true, position: 7, positionAt: clock.now(), rev: 3 });
    clock.advance(1000);
    a.session.play(); // already playing, no time → keeps stored position, still bumps & publishes
    expect(a.session.state).toMatchObject({ isPlaying: true, position: 7, rev: 4 });
    a.session.play(-3); // negative time ignored → keep stored position
    expect(a.session.state).toMatchObject({ isPlaying: true, position: 7, rev: 5 });
    a.session.play('abc');
    expect(a.session.state).toMatchObject({ isPlaying: true, position: 7, rev: 6 });

    // pause with explicit time
    clock.advance(2000); // effective should be 9 if not for explicit time
    a.session.pause(20);
    expect(a.session.state).toMatchObject({ isPlaying: false, position: 20, positionAt: clock.now(), rev: 7 });
    // pause while already paused without time is a no-op
    const pausedRev = rev();
    a.session.pause();
    expect(rev()).toBe(pausedRev);
    // pause while already paused with explicit time updates position and bumps rev
    clock.advance(1000);
    a.session.pause(15);
    expect(a.session.state).toMatchObject({ isPlaying: false, position: 15, positionAt: clock.now(), rev: pausedRev + 1 });

    // pause without time uses effectivePosition (playing case)
    a.session.play(10);
    clock.advance(1500);
    a.session.pause();
    expect(a.session.state).toMatchObject({ isPlaying: false, position: 11.5, positionAt: clock.now() });

    // pause with invalid time treats it as absent (effective position while playing)
    a.session.play(10);
    clock.advance(500);
    a.session.pause(-1);
    expect(a.session.state).toMatchObject({ isPlaying: false, position: 10.5 });

    // seek clamps to >= 0, ignores non-finite/non-number
    a.session.seek(30.25);
    expect(a.session.state).toMatchObject({ position: 30.25, isPlaying: false });
    a.session.seek(-10);
    expect(a.session.state).toMatchObject({ position: 0 });
    const beforeIgnored = rev();
    a.session.seek(NaN);
    a.session.seek(Infinity);
    a.session.seek('12');
    a.session.seek(undefined);
    expect(rev()).toBe(beforeIgnored);

    // playTrack selects + plays from 0; unknown id is a no-op
    a.session.playTrack(t3.id);
    expect(a.session.state).toMatchObject({ index: 2, isPlaying: true, position: 0 });
    const revBeforeBad = rev();
    a.session.playTrack('does-not-exist');
    expect(rev()).toBe(revBeforeBad);
    expect(a.session.state.index).toBe(2);

    // next wraps and starts playing
    a.session.next();
    expect(a.session.state).toMatchObject({ index: 0, isPlaying: true, position: 0 });
    clock.advance(4000);
    a.session.next();
    expect(a.session.state).toMatchObject({ index: 1, isPlaying: true, position: 0 });

    // prev: position > 3 → restart current keeping play state
    a.session.seek(10);
    a.session.prev();
    expect(a.session.state).toMatchObject({ index: 1, isPlaying: true, position: 0 });
    // prev: position <= 3 → previous track, plays
    a.session.pause(2);
    a.session.prev();
    expect(a.session.state).toMatchObject({ index: 0, isPlaying: true, position: 0 });
    // prev wraps from first track
    a.session.playTrack(t1.id);
    a.session.prev();
    expect(a.session.state).toMatchObject({ index: 2, isPlaying: true, position: 0 });
    // prev while paused and position > 3 keeps paused state
    a.session.pause(5);
    a.session.prev();
    expect(a.session.state).toMatchObject({ index: 2, isPlaying: false, position: 0 });
    // prev while paused and position <= 3 goes to previous and starts playing
    a.session.prev();
    expect(a.session.state).toMatchObject({ index: 1, isPlaying: true, position: 0 });
    // playTrack the same current track restarts it
    a.session.seek(9);
    a.session.playTrack(t2.id);
    expect(a.session.state).toMatchObject({ index: 1, isPlaying: true, position: 0 });
  });

  it('next from index -1 picks track 0; prev from index -1 wraps to the last track', async () => {
    const a = await solo();
    const [t1, t2] = a.session.addTracks([
      { title: 'One', artist: 'X', url: 'https://example.com/1.mp3' },
      { title: 'Two', artist: 'X', url: 'https://example.com/2.mp3' },
    ]);
    // Force index -1 via a crafted synthetic state (normalizeState allows index -1 with a non-empty queue).
    a.sync.emitMessage({
      v: 1,
      t: 'state',
      from: 'p_other',
      state: { queue: [t1, t2], index: -1, isPlaying: false, position: 4, positionAt: clock.now(), rev: 10, origin: 'p_other' },
      sentAt: clock.now(),
    });
    await flush();
    expect(a.session.state.index).toBe(-1);
    a.session.next();
    expect(a.session.state).toMatchObject({ index: 0, isPlaying: true, position: 0 });

    a.sync.emitMessage({
      v: 1,
      t: 'state',
      from: 'p_other',
      state: { queue: [t1, t2], index: -1, isPlaying: false, position: 4, positionAt: clock.now(), rev: 20, origin: 'p_other' },
      sentAt: clock.now(),
    });
    await flush();
    a.session.prev();
    expect(a.session.state).toMatchObject({ index: 1, isPlaying: true, position: 0 });
  });

  it('removeTrack adjusts the current index deterministically for every position', async () => {
    const a = await solo();
    const added = a.session.addTracks([
      { title: 'A', artist: 'X', url: 'https://example.com/a.mp3' },
      { title: 'B', artist: 'X', url: 'https://example.com/b.mp3' },
      { title: 'C', artist: 'X', url: 'https://example.com/c.mp3' },
      { title: 'D', artist: 'X', url: 'https://example.com/d.mp3' },
    ]);
    const [ta, tb, tc, td] = added;
    const titles = () => a.session.state.queue.map((t) => t.title);

    a.session.playTrack(tb.id);
    a.session.seek(12);
    await flush();
    a.events.length = 0;

    // remove after current: index and position unchanged, one rev bump, one action event
    let rev = a.session.state.rev;
    a.session.removeTrack(td.id);
    expect(a.session.state).toMatchObject({ index: 1, position: 12, isPlaying: true, positionAt: clock.now(), rev: rev + 1, origin: 'p_a' });
    expect(titles()).toEqual(['A', 'B', 'C']);
    await flush();
    expect(stateEvents(a)).toHaveLength(1);

    // remove before current: index decrements, position kept
    rev = a.session.state.rev;
    a.session.removeTrack(ta.id);
    expect(a.session.state).toMatchObject({ index: 0, position: 12, isPlaying: true, rev: rev + 1 });
    expect(titles()).toEqual(['B', 'C']);
    await flush();

    // remove current while playing: selects the track now at that slot and keeps playing from 0
    rev = a.session.state.rev;
    a.session.removeTrack(tb.id);
    expect(titles()).toEqual(['C']);
    expect(a.session.state).toMatchObject({ index: 0, isPlaying: true, position: 0, positionAt: clock.now(), rev: rev + 1 });
    await flush();

    // paused current removal to empty queue resets everything
    a.session.pause(5);
    await flush();
    rev = a.session.state.rev;
    a.session.removeTrack(tc.id);
    expect(titles()).toEqual([]);
    expect(a.session.state).toMatchObject({ index: -1, isPlaying: false, position: 0, rev: rev + 1 });
    await flush();

    // removing a missing id is a no-op
    const noopRev = a.session.state.rev;
    const eventsBefore = stateEvents(a).length;
    a.session.removeTrack('nope');
    await flush();
    expect(a.session.state.rev).toBe(noopRev);
    expect(stateEvents(a).length).toBe(eventsBefore);

    // removing current while paused selects the next at the same slot, paused
    const [e, f, g] = a.session.addTracks([
      { title: 'E', artist: 'X', url: 'https://example.com/e.mp3' },
      { title: 'F', artist: 'X', url: 'https://example.com/f.mp3' },
      { title: 'G', artist: 'X', url: 'https://example.com/g.mp3' },
    ]);
    a.session.playTrack(f.id);
    a.session.pause(0);
    a.session.removeTrack(f.id);
    expect(titles()).toEqual(['E', 'G']);
    expect(a.session.state).toMatchObject({ index: 1, isPlaying: false, position: 0 });
    expect(a.session.state.queue[1].id).toBe(g.id);
    await flush();

    // removing the last current track clamps to the new last one
    a.session.playTrack(g.id);
    a.session.pause(0);
    a.session.removeTrack(g.id);
    expect(titles()).toEqual(['E']);
    expect(a.session.state).toMatchObject({ index: 0, isPlaying: false, position: 0 });
    expect(a.session.state.queue[0].id).toBe(e.id);
    await flush();
  });
});

describe('RoomSession: transport events & errors', () => {
  it('forwards decrypt-error, error, and status from the transport', async () => {
    const a = await makeSession({ id: 'p_a', nickname: 'Alice' });
    await a.session.connect();
    await flush();
    a.events.length = 0;

    const err = Object.assign(new Error('bad ciphertext'), { code: 'DECRYPT_FAILED' });
    a.sync.emit('decrypt-error', { error: err });
    expect(a.events.pop()).toEqual({ type: 'decrypt-error', detail: { error: err } });

    a.sync.emit('error', { code: 'BROKER_ERROR', message: 'socket broke' });
    expect(a.events.pop()).toEqual({ type: 'error', detail: { code: 'BROKER_ERROR', message: 'socket broke' } });

    a.sync.emit('status', { status: 'reconnecting', brokerUrl: 'wss://fake.test/mqtt' });
    expect(a.events.pop()).toEqual({ type: 'status', detail: { status: 'reconnecting', brokerUrl: 'wss://fake.test/mqtt' } });
    a.sync.emit('status', { status: 'online', brokerUrl: 'wss://fake.test/mqtt' });
    expect(a.events.pop()).toEqual({ type: 'status', detail: { status: 'online', brokerUrl: 'wss://fake.test/mqtt' } });

    // Session survives all of it and still processes actions.
    a.session.addTrack(track({ title: 'Still alive' }));
    await flush();
    expect(stateEvents(a).map((e) => e.detail.kind)).toEqual(['action']);
    expect(a.session.state.queue.map((t) => t.title)).toEqual(['Still alive']);
  });

  it('re-announces presence when the transport reconnects', async () => {
    const a = await makeSession({ id: 'p_a', nickname: 'Alice' });
    await a.session.connect();
    await flush();
    a.sync.published.length = 0;
    a.sync.emit('status', { status: 'reconnecting', brokerUrl: 'wss://fake.test/mqtt' });
    a.sync.emit('status', { status: 'online', brokerUrl: 'wss://fake.test/mqtt' });
    await flush();
    expect(a.sync.types()).toEqual(['presence']);
    await tick(100);
    // Still connected and ticking after reconnect.
    clock.advance(3000);
    await tick(100);
    expect(a.sync.types()).toEqual(['presence', 'presence']);
  });

  it('emits PUBLISH_FAILED on a failed action publish but still applies the local action', async () => {
    const a = await makeSession({ id: 'p_a', nickname: 'Alice' });
    await a.session.connect();
    await flush();
    a.events.length = 0;

    a.sync.publishError = new Error('broker down');
    const t = a.session.addTrack(track({ title: 'Offline edit' }));
    await flush();
    expect(a.session.state.queue.map((x) => x.id)).toEqual([t.id]);
    expect(a.session.state.rev).toBe(1);
    expect(stateEvents(a)).toHaveLength(1);
    expect(stateEvents(a)[0].detail.kind).toBe('action');
    const errors = a.events.filter((e) => e.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0].detail).toEqual({ code: 'PUBLISH_FAILED', message: 'broker down' });

    // Synchronous throw from publish (e.g. not connected) is also handled.
    a.sync.publishError = null;
    a.sync.connected = false;
    a.events.length = 0;
    a.session.playTrack(t.id);
    await flush();
    expect(a.session.state).toMatchObject({ index: 0, isPlaying: true, position: 0, rev: 2 });
    expect(a.events.filter((e) => e.type === 'error').map((e) => e.detail.code)).toEqual(['PUBLISH_FAILED']);
    expect(a.events.filter((e) => e.type === 'state')).toHaveLength(1);
  });

  it('emits CONNECT_FAILED and rejects when the transport cannot connect', async () => {
    const a = await makeSession({ id: 'p_a', nickname: 'Alice' });
    a.sync.failConnect = Object.assign(new Error('no broker available'), { code: 'CONNECT_FAILED' });

    await expect(a.session.connect()).rejects.toMatchObject({ code: 'CONNECT_FAILED', message: 'no broker available' });
    expect(stateEvents(a)).toHaveLength(0);
    expect(a.session.peers).toHaveLength(1);
    expect(a.sync.types()).toEqual([]);
    const errors = a.events.filter((e) => e.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0].detail).toEqual({ code: 'CONNECT_FAILED', message: 'no broker available' });

    // A second attempt works once the transport recovers.
    a.sync.failConnect = null;
    a.events.length = 0;
    await a.session.connect();
    await flush();
    expect(stateEvents(a).map((e) => e.detail.kind)).toEqual(['init']);
    expect(a.sync.published[0].t).toBe('hello');
  });

  it('creates a RoomSync when no sync is injected', async () => {
    vi.useRealTimers();
    const session = new RoomSession({ roomId: 'WAVE-ROOM', password: 'pw', nickname: 'Solo', clientId: 'p_solo' });
    expect(session.clientId).toBe('p_solo');
    expect(session.isLeader).toBe(true);
    expect(session.state).toMatchObject({ queue: [], index: -1, rev: 0 });

    const events = [];
    for (const type of ['state', 'peers', 'error']) session.addEventListener(type, (e) => events.push({ type, detail: e.detail }));
    // Network-free: connect cannot succeed against an unreachable local port, but fails cleanly.
    session._sync._relayUrls = ['wss://127.0.0.1:1'];
    session._sync.connectTimeoutMs = 500;
    let err;
    try {
      await session.connect();
    } catch (e) {
      err = e;
    }
    // Either connection refused quickly or timeout; either way it must reject as CONNECT_FAILED.
    expect(err).toBeTruthy();
    expect(err.code).toBe('CONNECT_FAILED');
    expect(events.filter((e) => e.type === 'error').map((e) => e.detail.code)).toContain('CONNECT_FAILED');
    session.disconnect();
  });
});
