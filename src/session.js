// Wave Sync — room session logic: leader election, presence, state sync, queue actions.
// Transport-injectable (any object with addEventListener/removeEventListener/connect/publish/disconnect).

import { randomId } from './crypto.js';
import { createInitialState, effectivePosition, normalizeState, trackId, validateTrackUrl } from './protocol.js';
import { RoomSync } from './sync.js';

const TICK_MS = 100;
const PEER_NICK_MAX = 40;

function makeError(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

function cloneTrack(t) {
  return { id: t.id, title: t.title, artist: t.artist, url: t.url };
}

function cloneState(s) {
  return {
    queue: s.queue.map(cloneTrack),
    index: s.index,
    isPlaying: s.isPlaying,
    position: s.position,
    positionAt: s.positionAt,
    rev: s.rev,
    origin: s.origin,
  };
}

function sanitizeNickname(value) {
  const text = String(value ?? '').trim().slice(0, PEER_NICK_MAX);
  return text || 'Guest';
}

function isValidTime(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function deriveTitleFromUrl(url) {
  try {
    const parsed = new URL(url);
    const segment = parsed.pathname.split('/').filter(Boolean).pop() || '';
    let name = segment;
    try {
      name = decodeURIComponent(segment);
    } catch {
      /* keep raw segment */
    }
    const withoutExt = name.replace(/\.[a-z0-9]{1,5}$/i, '');
    const cleaned = withoutExt.replace(/_+/g, ' ').trim();
    return cleaned || 'Untitled';
  } catch {
    return 'Untitled';
  }
}

function parseTrackInput(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const url = typeof raw.url === 'string' ? raw.url.trim() : '';
  if (!validateTrackUrl(url)) {
    throw makeError('INVALID_URL', `Track URL must be http(s): ${String(raw.url ?? '')}`);
  }
  const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : deriveTitleFromUrl(url);
  const artist = typeof raw.artist === 'string' && raw.artist.trim() ? raw.artist.trim() : 'Unknown artist';
  return { id: trackId(), title, artist, url };
}

export class RoomSession extends EventTarget {
  constructor({
    roomId,
    password,
    nickname = '',
    clientId = randomId('p_'),
    sync = null,
    now = () => Date.now(),
    presenceIntervalMs = 3000,
    presenceTtlMs = 10000,
    heartbeatMs = 2000,
    heartbeatPausedMs = 5000,
  } = {}) {
    super();
    this._cid = clientId;
    this._roomId = roomId;
    this._nickname = sanitizeNickname(nickname);
    this._now = now;
    this._presenceIntervalMs = presenceIntervalMs;
    this._presenceTtlMs = presenceTtlMs;
    this._heartbeatMs = heartbeatMs;
    this._heartbeatPausedMs = heartbeatPausedMs;
    this._sync = sync || new RoomSync({ roomId, password, nickname: this._nickname, clientId });

    this._state = createInitialState();
    this._localRev = 0;
    this._peers = new Map(); // id -> { id, nickname, joinedAt, lastSeen }
    this._joinedAt = this._now();

    this._connected = false;
    this._disconnected = false;
    this._listenersAttached = false;
    this._tickTimer = null;
    this._lastPresenceAt = 0;
    this._lastHeartbeatAt = 0;
    this._wasLeader = false;
    this._lastPeersSig = null;

    this._syncListeners = [
      ['message', (event) => this._onSyncMessage(event?.detail)],
      ['status', (event) => this._onSyncStatus(event?.detail)],
      ['error', (event) => this._onSyncError(event?.detail)],
      ['decrypt-error', (event) => this._onSyncDecryptError(event?.detail)],
    ];
  }

  // ---------------------------------------------------------------- getters

  get clientId() {
    return this._cid;
  }

  get state() {
    return cloneState(this._state);
  }

  get isLeader() {
    return this._computeOnline(this._now())[0].id === this._cid;
  }

  get peers() {
    return this._buildPeers(this._now());
  }

  // ---------------------------------------------------------------- events

  _emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  _attachSyncListeners() {
    if (this._listenersAttached) return;
    for (const [type, fn] of this._syncListeners) this._sync.addEventListener(type, fn);
    this._listenersAttached = true;
  }

  _detachSyncListeners() {
    if (!this._listenersAttached) return;
    for (const [type, fn] of this._syncListeners) {
      this._sync.removeEventListener(type, fn);
    }
    this._listenersAttached = false;
  }

  _onSyncMessage(envelope) {
    if (this._disconnected) return;
    this._handleEnvelope(envelope);
  }

  _onSyncStatus(detail) {
    if (this._disconnected) return;
    const status = detail && typeof detail.status === 'string' ? detail.status : 'offline';
    const out = { status };
    if (detail && detail.brokerUrl) out.brokerUrl = detail.brokerUrl;
    this._emit('status', out);
    if (status === 'online' && this._connected) {
      // Transport came back after a reconnect: re-announce ourselves.
      const now = this._now();
      this._lastPresenceAt = now;
      this._publishQuiet('presence', { nickname: this._nickname, joinedAt: this._joinedAt });
      if (this._isLeaderNow(now) && this._hasCurrentTrack()) this._sendStateSnapshot(now);
    }
  }

  _onSyncError(detail) {
    const d = detail && typeof detail === 'object' ? detail : {};
    this._emit('error', {
      code: d.code || 'ERROR',
      message: d.message || String(detail ?? 'Unknown transport error'),
    });
  }

  _onSyncDecryptError(detail) {
    const error = detail && detail.error ? detail.error : new Error('Decryption failed');
    this._emit('decrypt-error', { error });
  }

  // ---------------------------------------------------------------- presence / leader

  _computeOnline(now) {
    const self = { id: this._cid, nickname: this._nickname, joinedAt: this._joinedAt, lastSeen: now, isSelf: true };
    const online = [self];
    for (const peer of this._peers.values()) {
      if (now - peer.lastSeen <= this._presenceTtlMs) {
        online.push({ id: peer.id, nickname: peer.nickname, joinedAt: peer.joinedAt, lastSeen: peer.lastSeen, isSelf: false });
      }
    }
    online.sort((a, b) => {
      if (a.joinedAt !== b.joinedAt) return a.joinedAt - b.joinedAt;
      if (a.id < b.id) return -1;
      if (a.id > b.id) return 1;
      return 0;
    });
    return online;
  }

  _isLeaderNow(now) {
    return this._computeOnline(now)[0].id === this._cid;
  }

  _buildPeers(now) {
    const online = this._computeOnline(now);
    const leaderId = online[0].id;
    return online.map((p) => ({
      id: p.id,
      nickname: p.nickname,
      joinedAt: p.joinedAt,
      isLeader: p.id === leaderId,
      isSelf: p.isSelf,
    }));
  }

  _refreshPeers(now = this._now()) {
    const peers = this._buildPeers(now);
    const sig = JSON.stringify(peers);
    if (sig === this._lastPeersSig) return false;
    this._lastPeersSig = sig;
    this._emit('peers', { peers });
    return true;
  }

  _pruneExpired(now) {
    let removed = 0;
    for (const [id, peer] of this._peers) {
      if (now - peer.lastSeen > this._presenceTtlMs) {
        this._peers.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  /** Recompute leader; when leadership transitions to self, send a snapshot immediately. Returns true if we just became leader. */
  _recomputeLeadership(now = this._now()) {
    const online = this._computeOnline(now);
    const isLeader = online[0].id === this._cid;
    const wasLeader = this._wasLeader;
    this._wasLeader = isLeader;
    if (isLeader && !wasLeader && this._connected) {
      this._lastHeartbeatAt = now;
      if (online.length > 1) this._sendStateSnapshot(now);
      return true;
    }
    return false;
  }

  _afterPeerChange(now = this._now()) {
    this._refreshPeers(now);
    this._recomputeLeadership(now);
  }

  _touchPeer(id, nickname, joinedAt, now) {
    let peer = this._peers.get(id);
    const cleanNick = typeof nickname === 'string' && nickname.trim()
      ? nickname.trim().slice(0, PEER_NICK_MAX)
      : (peer ? peer.nickname : 'Guest');
    const cleanJoined = isValidTime(joinedAt) ? joinedAt : (peer ? peer.joinedAt : now);
    if (!peer) {
      peer = { id, nickname: cleanNick, joinedAt: cleanJoined, lastSeen: now };
      this._peers.set(id, peer);
    } else {
      peer.nickname = cleanNick;
      peer.joinedAt = cleanJoined;
      peer.lastSeen = now;
    }
    return peer;
  }

  // ---------------------------------------------------------------- transport helpers

  _publishQuiet(type, data) {
    try {
      const result = this._sync.publish(type, data);
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch {
      /* best effort */
    }
  }

  _publishAction(type, data) {
    try {
      const result = this._sync.publish(type, data);
      if (result && typeof result.catch === 'function') {
        result.catch((err) => this._emit('error', { code: 'PUBLISH_FAILED', message: err?.message || String(err) }));
      }
    } catch (err) {
      this._emit('error', { code: 'PUBLISH_FAILED', message: err?.message || String(err) });
    }
  }

  _hasCurrentTrack() {
    return this._state.index >= 0 && this._state.index < this._state.queue.length;
  }

  /** Publish a state snapshot with position advanced to `now`; same rev/origin (not a new action). */
  _sendStateSnapshot(now = this._now()) {
    if (!this._connected) return;
    this._lastHeartbeatAt = now;
    const snapshot = cloneState(this._state);
    snapshot.position = effectivePosition(this._state, now);
    snapshot.positionAt = now;
    this._publishQuiet('state', { state: snapshot, sentAt: now });
  }

  // ---------------------------------------------------------------- lifecycle

  async connect() {
    if (this._connected) return;
    if (this._disconnected) throw makeError('SESSION_CLOSED', 'Session has been disconnected');
    this._attachSyncListeners();
    try {
      await this._sync.connect();
    } catch (err) {
      this._detachSyncListeners();
      this._emit('error', {
        code: err?.code || 'CONNECT_FAILED',
        message: err?.message || String(err),
      });
      throw err;
    }
    if (this._disconnected) return;

    this._connected = true;
    const now = this._now();
    this._lastPresenceAt = now;
    this._lastHeartbeatAt = now;
    this._lastPeersSig = null;
    this._pruneExpired(now);
    this._wasLeader = this._isLeaderNow(now); // initial; do not treat as a leadership transition
    this._startTick();

    // Let the UI render immediately with the initial (possibly empty) state.
    this._emit('state', { state: cloneState(this._state), local: false, kind: 'init' });
    this._refreshPeers(now);
    // Announce ourselves; existing peers reply with presence and (if leader) a state snapshot.
    this._publishQuiet('hello', { nickname: this._nickname, joinedAt: this._joinedAt });
  }

  disconnect() {
    if (this._disconnected) return;
    this._disconnected = true;
    this._connected = false;
    this._stopTick();
    if (this._hasCurrentTrack() || this._lastPeersSig !== null) {
      // Announce departure before tearing the transport down (best effort).
      this._publishQuiet('bye', {});
    }
    try {
      this._sync.disconnect();
    } catch {
      /* ignore */
    }
    this._detachSyncListeners();
    this._peers.clear();
  }

  _startTick() {
    this._stopTick();
    this._tickTimer = setInterval(() => this._tick(), TICK_MS);
    if (typeof this._tickTimer.unref === 'function') this._tickTimer.unref();
  }

  _stopTick() {
    if (this._tickTimer) {
      clearInterval(this._tickTimer);
      this._tickTimer = null;
    }
  }

  _tick() {
    if (!this._connected || this._disconnected) return;
    const now = this._now();

    const removed = this._pruneExpired(now);
    if (removed > 0) {
      this._refreshPeers(now);
      this._recomputeLeadership(now);
    }

    if (now - this._lastPresenceAt >= this._presenceIntervalMs) {
      this._lastPresenceAt = now;
      this._publishQuiet('presence', { nickname: this._nickname, joinedAt: this._joinedAt });
    }

    if (this._isLeaderNow(now) && this._hasCurrentTrack()) {
      const interval = this._state.isPlaying ? this._heartbeatMs : this._heartbeatPausedMs;
      if (now - this._lastHeartbeatAt >= interval) {
        this._sendStateSnapshot(now);
      }
    }
  }

  // ---------------------------------------------------------------- incoming envelopes

  _handleEnvelope(env) {
    if (!env || typeof env !== 'object') return;
    const from = env.from;
    if (typeof from !== 'string' || from.length === 0 || from === this._cid) return;
    switch (env.t) {
      case 'hello':
        this._handleHello(from, env);
        break;
      case 'presence':
        this._handlePresence(from, env);
        break;
      case 'state':
        this._handleRemoteState(from, env);
        break;
      case 'bye':
        this._handleBye(from);
        break;
      default:
        break;
    }
  }

  _handleHello(from, env) {
    const now = this._now();
    this._touchPeer(from, env.nickname, env.joinedAt, now);
    this._refreshPeers(now);
    const becameLeader = this._recomputeLeadership(now);
    // Reply so the newcomer learns about us.
    this._lastPresenceAt = now;
    this._publishQuiet('presence', { nickname: this._nickname, joinedAt: this._joinedAt });
    // If we are the leader, give the newcomer the current state immediately.
    // If we are not the leader but hold state (possible when clock skew elects the newcomer),
    // still offer it: revision rules make every peer converge on the highest rev.
    // The leader always sends a snapshot. A non-leader that holds state also offers it when the
    // newcomer itself was elected leader (clock skew): revision rules pick the highest rev, so
    // the room still converges instead of the new leader sitting on an empty queue.
    const leaderId = this._computeOnline(now)[0].id;
    const newcomerIsLeader = leaderId === from;
    if (!becameLeader && (leaderId === this._cid || (newcomerIsLeader && (this._state.rev > 0 || this._hasCurrentTrack())))) {
      this._sendStateSnapshot(now);
    }
  }

  _handlePresence(from, env) {
    const now = this._now();
    this._touchPeer(from, env.nickname, env.joinedAt, now);
    this._afterPeerChange(now);
  }

  _handleBye(from) {
    if (!this._peers.delete(from)) return;
    this._afterPeerChange(this._now());
  }

  _handleRemoteState(from, env) {
    const now = this._now();
    let incoming;
    try {
      incoming = normalizeState(env.state);
    } catch (err) {
      this._emit('error', { code: 'INVALID_STATE', message: err?.message || 'Invalid remote state' });
      return;
    }

    // Any valid state from a known peer proves it is still alive.
    const peer = this._peers.get(from);
    if (peer) {
      peer.lastSeen = now;
      this._refreshPeers(now);
    }

    const local = this._state;
    const localRev = local.rev;
    const localOrigin = typeof local.origin === 'string' ? local.origin : '';
    const acceptNew = incoming.rev > localRev;
    const acceptSame = incoming.rev === localRev && (incoming.origin === localOrigin || incoming.origin > localOrigin);
    if (!acceptNew && !acceptSame) return;

    this._state = incoming;
    if (incoming.rev > this._localRev) this._localRev = incoming.rev;
    this._emit('state', {
      state: cloneState(incoming),
      local: false,
      kind: acceptNew ? 'remote' : 'heartbeat',
    });
  }

  // ---------------------------------------------------------------- local actions

  _commit(next, now) {
    next.rev = Math.max(this._localRev, this._state.rev) + 1;
    next.origin = this._cid;
    next.positionAt = now;
    this._state = next;
    this._localRev = next.rev;
    this._emit('state', { state: cloneState(next), local: true, kind: 'action' });
    this._publishAction('state', { state: cloneState(next), sentAt: now });
  }

  _addTracksInternal(tracks) {
    const now = this._now();
    const next = cloneState(this._state);
    const firstNew = next.queue.length;
    for (const t of tracks) next.queue.push(cloneTrack(t));
    if (next.index === -1) {
      next.index = firstNew;
      next.position = 0;
      next.isPlaying = false;
    }
    this._commit(next, now);
  }

  addTrack(input) {
    const track = parseTrackInput(input);
    this._addTracksInternal([track]);
    return cloneTrack(track);
  }

  addTracks(tracks) {
    if (!Array.isArray(tracks)) throw new TypeError('addTracks expects an array of tracks');
    const parsed = tracks.map(parseTrackInput);
    if (parsed.length === 0) return [];
    this._addTracksInternal(parsed);
    return parsed.map(cloneTrack);
  }

  removeTrack(id) {
    const prev = this._state;
    const idx = prev.queue.findIndex((t) => t && t.id === id);
    if (idx < 0) return;
    const now = this._now();
    const next = cloneState(prev);
    const wasPlaying = next.isPlaying;
    next.queue.splice(idx, 1);
    const len = next.queue.length;
    if (len === 0) {
      next.index = -1;
      next.position = 0;
      next.isPlaying = false;
    } else if (idx === prev.index) {
      // Removing the current track selects the track now at that slot (or the new last one).
      next.index = Math.min(idx, len - 1);
      next.position = 0;
      next.isPlaying = wasPlaying;
    } else if (idx < prev.index) {
      next.index = prev.index - 1;
    }
    this._commit(next, now);
  }

  playTrack(id) {
    const prev = this._state;
    const idx = prev.queue.findIndex((t) => t && t.id === id);
    if (idx < 0) return;
    const next = cloneState(prev);
    next.index = idx;
    next.isPlaying = true;
    next.position = 0;
    this._commit(next, this._now());
  }

  play(currentTime) {
    const prev = this._state;
    if (prev.index < 0 || prev.index >= prev.queue.length) return;
    const next = cloneState(prev);
    next.isPlaying = true;
    if (typeof currentTime === 'number' && Number.isFinite(currentTime) && currentTime >= 0) {
      next.position = currentTime;
    }
    this._commit(next, this._now());
  }

  pause(currentTime) {
    const prev = this._state;
    const now = this._now();
    const hasCurrent = prev.index >= 0 && prev.index < prev.queue.length;
    const hasTime = typeof currentTime === 'number' && Number.isFinite(currentTime) && currentTime >= 0;
    if (!hasCurrent) {
      if (prev.isPlaying) {
        const next = cloneState(prev);
        next.isPlaying = false;
        this._commit(next, now);
      }
      return;
    }
    if (!prev.isPlaying && !hasTime) return;
    const next = cloneState(prev);
    next.position = hasTime ? currentTime : effectivePosition(prev, now);
    next.isPlaying = false;
    this._commit(next, now);
  }

  seek(seconds) {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return;
    const prev = this._state;
    if (prev.index < 0 || prev.index >= prev.queue.length) return;
    const next = cloneState(prev);
    next.position = Math.max(0, seconds);
    this._commit(next, this._now());
  }

  next() {
    const prev = this._state;
    const len = prev.queue.length;
    if (len === 0) return;
    const next = cloneState(prev);
    next.index = prev.index < 0 || prev.index >= len ? 0 : (prev.index + 1) % len;
    next.position = 0;
    next.isPlaying = true;
    this._commit(next, this._now());
  }

  prev() {
    const prev = this._state;
    const len = prev.queue.length;
    if (len === 0) return;
    const now = this._now();
    const next = cloneState(prev);
    const current = prev.index >= 0 && prev.index < len ? prev.index : -1;
    if (current >= 0 && effectivePosition(prev, now) > 3) {
      // Restart the current track, keeping the play/pause state.
      next.position = 0;
    } else {
      next.index = current <= 0 ? len - 1 : current - 1;
      next.position = 0;
      next.isPlaying = true;
    }
    this._commit(next, now);
  }
}
