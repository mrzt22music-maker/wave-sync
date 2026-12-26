// Wave Sync — encrypted pub/sub transport over public Nostr relays (NIP-01 ephemeral events).
//
// Why Nostr relays? The app needs a zero-maintenance, browser-native (WSS) broadcast channel.
// Public MQTT-over-WSS brokers were unreliable from real client networks, while public Nostr
// relays are an open, permissionless WebSocket pub/sub network. Each message is a signed
// kind-20001 ephemeral event (relays broadcast it but do not store it), tagged with the room's
// opaque topic hash. The event content is already AES-256-GCM ciphertext from RoomSync, so
// relays only ever see the topic tag, timing, size and ciphertext.

import { generateSecretKey, getPublicKey, finalizeEvent } from 'nostr-tools/pure';

export const EPHEMERAL_EVENT_KIND = 20001;

const MAX_SEEN_EVENTS = 1500;
const READY_FALLBACK_MS = 2500;

function normalizeRelayUrls(urls) {
  const out = [];
  for (const raw of Array.isArray(urls) ? urls : []) {
    if (typeof raw !== 'string') continue;
    const url = raw.trim();
    if (!url || out.includes(url)) continue;
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'wss:' || parsed.protocol === 'ws:') out.push(url);
    } catch {
      /* skip malformed relay url */
    }
  }
  return out;
}

function randomSubId() {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  let id = 'ws';
  for (const byte of bytes) id += byte.toString(16).padStart(2, '0');
  return id;
}

export class RelayClient {
  /**
   * @param {string[]} urls  relay WebSocket URLs (wss://...)
   * @param {{connectTimeout?: number, reconnectPeriod?: number, maxReconnectPeriod?: number, publishTimeout?: number}} [options]
   */
  constructor(
    urls,
    { connectTimeout = 8000, reconnectPeriod = 1200, maxReconnectPeriod = 10000, publishTimeout = 5000 } = {},
  ) {
    const list = normalizeRelayUrls(urls);
    if (list.length === 0) throw new Error('No relay URLs configured');
    this.urls = list;
    this.connectTimeout = connectTimeout > 0 ? connectTimeout : 8000;
    this.reconnectPeriod = reconnectPeriod >= 0 ? reconnectPeriod : 1200;
    this.maxReconnectPeriod = maxReconnectPeriod >= 0 ? maxReconnectPeriod : 10000;
    this.publishTimeout = publishTimeout > 0 ? publishTimeout : 5000;

    this._listeners = new Map();
    this._ended = false;
    this._topic = null;
    this._subId = randomSubId();
    this._subCb = null;
    this._initialSettled = false;
    this._announcedOnline = false;

    this._secretKey = generateSecretKey();
    this._pubkey = getPublicKey(this._secretKey);

    this._relays = this.urls.map((url, index) => ({
      url,
      index,
      ws: null,
      open: false,
      ready: false,
      reqSent: false,
      everReady: false,
      firstAttemptDone: false,
      lastError: '',
      attempt: 0,
      connectTimer: null,
      readyTimer: null,
      reconnectTimer: null,
    }));

    this._seen = new Set();
    this._seenOrder = [];
    this._pending = new Map(); // event id -> { id, cb, timer, waiting:Set<url>, reasons:string[], done }
  }

  /* ------------------------------ events ------------------------------ */

  on(event, handler) {
    if (!this._listeners.has(event)) this._listeners.set(event, new Set());
    this._listeners.get(event).add(handler);
    return this;
  }

  off(event, handler) {
    this._listeners.get(event)?.delete(handler);
    return this;
  }

  _emit(event, ...args) {
    const set = this._listeners.get(event);
    if (!set) return;
    for (const handler of [...set]) {
      try {
        handler(...args);
      } catch {
        /* listener errors must not break the transport loop */
      }
    }
  }

  /* ------------------------------ public API ------------------------------ */

  /** True while at least one relay has an acknowledged subscription. */
  get connected() {
    return !this._ended && this._relays.some((r) => r.ready);
  }

  get readyUrls() {
    return this._relays.filter((r) => r.ready).map((r) => r.url);
  }

  /**
   * Subscribe to a room topic on every relay. The callback fires once: with null as soon as
   * any relay is ready, or with an Error after every relay's first attempt has failed.
   */
  subscribe(topic, _options, callback) {
    const cb = typeof _options === 'function' ? _options : callback;
    if (this._ended) {
      if (typeof cb === 'function') cb(new Error('Relay client ended'));
      return;
    }
    if (typeof topic !== 'string' || !topic) {
      this._initialSettled = true;
      if (typeof cb === 'function') cb(new Error('A non-empty topic is required'));
      return;
    }
    if (this._topic && this._topic !== topic) {
      if (typeof cb === 'function') cb(new Error('Relay client is already subscribed to another topic'));
      return;
    }
    this._topic = topic;
    this._subCb = typeof cb === 'function' ? cb : null;

    for (const relay of this._relays) {
      if (this._ended) return;
      if (relay.ws) {
        if (relay.open && !relay.reqSent) this._sendReq(relay);
      } else if (!relay.reconnectTimer) {
        this._connectRelay(relay);
      }
    }
    if (this.connected) {
      this._settleInitial(null);
    } else {
      this._checkInitialSubscribe();
    }
  }

  publish(topic, payload, _options, callback) {
    const cb = typeof _options === 'function' ? _options : callback;
    const done = (err) => {
      if (typeof cb === 'function') cb(err || null);
    };
    if (this._ended) {
      done(new Error('Relay client ended'));
      return;
    }
    if (topic !== this._topic) {
      done(new Error('Topic is not subscribed'));
      return;
    }
    const readyRelays = this._relays.filter((r) => r.ready && r.open && r.ws);
    if (readyRelays.length === 0) {
      done(new Error('Not connected to any relay'));
      return;
    }

    let event;
    try {
      event = finalizeEvent(
        {
          kind: EPHEMERAL_EVENT_KIND,
          created_at: Math.floor(Date.now() / 1000),
          tags: [['t', topic]],
          content: String(payload ?? ''),
        },
        this._secretKey,
      );
    } catch (err) {
      done(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    const pending = {
      id: event.id,
      cb: done,
      done: false,
      waiting: new Set(readyRelays.map((r) => r.url)),
      reasons: [],
      timer: null,
    };
    pending.timer = setTimeout(() => {
      this._finishPending(pending, new Error(`Publish timeout after ${this.publishTimeout}ms`));
    }, this.publishTimeout);
    if (typeof pending.timer.unref === 'function') pending.timer.unref();
    this._pending.set(event.id, pending);

    let frame;
    try {
      frame = JSON.stringify(['EVENT', event]);
    } catch (err) {
      this._finishPending(pending, err instanceof Error ? err : new Error(String(err)));
      return;
    }

    for (const relay of readyRelays) {
      try {
        relay.ws.send(frame);
      } catch (err) {
        this._onPublishRelayFailure(pending, relay.url, err?.message || 'send failed');
      }
    }
  }

  end(_force = false) {
    if (this._ended) return;
    this._ended = true;

    for (const relay of this._relays) {
      this._clearRelayTimers(relay);
      const ws = relay.ws;
      relay.ws = null;
      relay.open = false;
      relay.ready = false;
      relay.reqSent = false;
      if (ws) {
        try {
          ws.onopen = null;
          ws.onmessage = null;
          ws.onerror = null;
          ws.onclose = null;
        } catch {
          /* ignore */
        }
        try {
          ws.close();
        } catch {
          /* ignore */
        }
      }
    }

    for (const pending of [...this._pending.values()]) {
      this._finishPending(pending, new Error('Relay client ended'));
    }

    const cb = this._subCb;
    this._subCb = null;
    if (!this._initialSettled) {
      this._initialSettled = true;
      if (cb) {
        try {
          cb(new Error('Relay client ended'));
        } catch {
          /* ignore */
        }
      }
    }
    this._announcedOnline = false;
    this._emit('close');
  }

  /* ------------------------------ relay connection lifecycle ------------------------------ */

  _connectRelay(relay) {
    if (this._ended || relay.ws) return;
    relay.reconnectTimer = null;
    if (typeof globalThis.WebSocket !== 'function') {
      this._relayLost(relay, new Error('WebSocket is not available in this environment'));
      return;
    }
    let ws;
    try {
      ws = new globalThis.WebSocket(relay.url);
    } catch (err) {
      this._relayLost(relay, err instanceof Error ? err : new Error(String(err)));
      return;
    }
    relay.ws = ws;
    relay.open = false;
    relay.ready = false;
    relay.reqSent = false;

    relay.connectTimer = setTimeout(() => {
      if (relay.ws === ws && !relay.ready) {
        this._abandonRelay(relay, ws, new Error('connection timeout'));
      }
    }, this.connectTimeout);
    if (typeof relay.connectTimer.unref === 'function') relay.connectTimer.unref();

    ws.onopen = () => {
      if (relay.ws !== ws || this._ended) return;
      relay.open = true;
      relay.reqSent = false;
      if (this._topic) this._sendReq(relay);
    };

    ws.onmessage = (event) => {
      if (relay.ws !== ws || this._ended) return;
      this._onSocketMessage(relay, event.data);
    };

    ws.onerror = () => {
      /* The close event that follows drives failure handling. */
    };

    ws.onclose = () => {
      if (relay.ws !== ws) return;
      this._abandonRelay(relay, ws, new Error('connection closed'));
    };
  }

  _sendReq(relay) {
    const ws = relay.ws;
    if (!ws || !relay.open || !this._topic || relay.reqSent || this._ended) return;
    try {
      ws.send(
        JSON.stringify([
          'REQ',
          this._subId,
          { kinds: [EPHEMERAL_EVENT_KIND], '#t': [this._topic] },
        ]),
      );
      relay.reqSent = true;
    } catch (err) {
      this._abandonRelay(relay, ws, err instanceof Error ? err : new Error(String(err)));
      return;
    }
    if (!relay.readyTimer) {
      const fallbackMs = Math.min(READY_FALLBACK_MS, Math.max(200, Math.floor(this.connectTimeout * 0.5)));
      relay.readyTimer = setTimeout(() => {
        relay.readyTimer = null;
        if (relay.ws === ws && relay.open && relay.reqSent && !relay.ready && !this._ended) {
          // Some relays accept a REQ without sending EOSE. An open, subscribed socket is usable.
          this._markReady(relay);
        }
      }, fallbackMs);
      if (typeof relay.readyTimer.unref === 'function') relay.readyTimer.unref();
    }
  }

  _abandonRelay(relay, ws, err) {
    if (relay.ws !== ws) return;
    try {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
    } catch {
      /* ignore */
    }
    try {
      ws.close();
    } catch {
      /* ignore */
    }
    relay.ws = null;
    relay.open = false;
    relay.reqSent = false;
    this._relayLost(relay, err);
  }

  _relayLost(relay, err) {
    this._clearAttemptTimers(relay);
    const wasReady = relay.ready;
    relay.open = false;
    relay.ready = false;
    relay.reqSent = false;
    const message = err?.message || String(err || 'connection lost');

    if (!relay.everReady) {
      relay.firstAttemptDone = true;
      relay.lastError = message;
    }
    if (wasReady) {
      this._removeRelayFromPending(relay.url, `connection lost (${message})`);
    }

    if (this._ended) return;

    if (this._initialSettled) {
      if (this._announcedOnline && !this.connected) {
        this._announcedOnline = false;
        this._emit('down');
      }
    } else {
      this._checkInitialSubscribe();
    }
    this._scheduleReconnect(relay);
  }

  _markReady(relay) {
    if (this._ended || !relay.ws || !relay.open || !relay.reqSent || relay.ready) return;
    const wasAnyReady = this.connected;
    this._clearAttemptTimers(relay);
    relay.ready = true;
    relay.everReady = true;
    relay.firstAttemptDone = true;
    relay.lastError = '';
    relay.attempt = 0;

    if (!this._initialSettled) {
      this._settleInitial(null);
      return;
    }
    if (!wasAnyReady) {
      this._announcedOnline = true;
      this._emit('up');
    }
  }

  _settleInitial(err) {
    if (this._initialSettled) return;
    this._initialSettled = true;
    const cb = this._subCb;
    this._subCb = null;
    if (err) {
      this._announcedOnline = false;
      if (cb) {
        try {
          cb(err);
        } catch {
          /* ignore */
        }
      }
      return;
    }
    this._announcedOnline = true;
    if (cb) {
      try {
        cb(null);
      } catch {
        /* ignore */
      }
    }
  }

  _checkInitialSubscribe() {
    if (this._initialSettled || this._ended) return;
    if (this._relays.some((r) => r.ready)) {
      this._settleInitial(null);
      return;
    }
    if (!this._relays.every((r) => r.firstAttemptDone)) return;
    const details = this._relays.map((r) => `${r.url} (${r.lastError || 'unavailable'})`);
    this._settleInitial(new Error(`Failed to connect to any relay: ${details.join('; ')}`));
  }

  _scheduleReconnect(relay) {
    if (this._ended || relay.reconnectTimer || this.reconnectPeriod <= 0) return;
    const delay = Math.min(this.maxReconnectPeriod, this.reconnectPeriod * 2 ** Math.min(relay.attempt, 4));
    relay.attempt += 1;
    relay.reconnectTimer = setTimeout(() => {
      relay.reconnectTimer = null;
      if (this._ended) return;
      this._connectRelay(relay);
    }, delay);
    if (typeof relay.reconnectTimer.unref === 'function') relay.reconnectTimer.unref();
  }

  _clearAttemptTimers(relay) {
    if (relay.connectTimer) {
      clearTimeout(relay.connectTimer);
      relay.connectTimer = null;
    }
    if (relay.readyTimer) {
      clearTimeout(relay.readyTimer);
      relay.readyTimer = null;
    }
  }

  _clearRelayTimers(relay) {
    this._clearAttemptTimers(relay);
    if (relay.reconnectTimer) {
      clearTimeout(relay.reconnectTimer);
      relay.reconnectTimer = null;
    }
  }

  /* ------------------------------ inbound frames ------------------------------ */

  _onSocketMessage(relay, data) {
    if (typeof data !== 'string' || !data) return;
    let message;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    if (!Array.isArray(message) || message.length < 2) return;
    const type = message[0];

    if (type === 'EOSE') {
      if (message[1] === this._subId) this._markReady(relay);
      return;
    }

    if (type === 'EVENT') {
      if (message[1] !== this._subId) return;
      const event = message[2];
      if (!event || typeof event !== 'object') return;
      if (event.kind !== EPHEMERAL_EVENT_KIND) return;
      if (typeof event.id !== 'string' || typeof event.content !== 'string') return;
      if (event.pubkey === this._pubkey) return; // own echo
      if (this._seen.has(event.id)) return;
      this._seen.add(event.id);
      this._seenOrder.push(event.id);
      if (this._seenOrder.length > MAX_SEEN_EVENTS) {
        const oldest = this._seenOrder.shift();
        this._seen.delete(oldest);
      }
      this._emit('message', this._topic, event.content);
      return;
    }

    if (type === 'OK') {
      // Standard NIP-20: ["OK", <event_id>, <true|false>, <message>].
      let id = message[1];
      let ok = message[2];
      let note = message[3];
      if (typeof id === 'boolean' && typeof ok === 'string') {
        // A few relays invert the first two fields; tolerate both shapes.
        [id, ok] = [ok, id];
        note = message[3];
      }
      if (typeof id === 'string') this._onPublishOk(relay, id, ok === true, typeof note === 'string' ? note : '');
      return;
    }

    if (type === 'CLOSED') {
      if (message[1] === this._subId) {
        const ws = relay.ws;
        if (ws) this._abandonRelay(relay, ws, new Error(`subscription closed: ${message[2] || 'rejected'}`));
      }
      return;
    }

    // AUTH / NOTICE / other relay-specific frames are safe to ignore for this ephemeral use.
  }

  /* ------------------------------ publish acknowledgements ------------------------------ */

  _onPublishOk(relay, id, ok, note) {
    const pending = this._pending.get(id);
    if (!pending || pending.done) return;
    if (ok) {
      this._finishPending(pending, null);
      return;
    }
    this._onPublishRelayFailure(pending, relay.url, note || 'rejected');
  }

  _onPublishRelayFailure(pending, url, reason) {
    if (pending.done) return;
    if (!pending.waiting.delete(url)) return;
    pending.reasons.push(`${url}: ${reason}`);
    if (pending.waiting.size === 0) {
      this._finishPending(pending, new Error(`Publish failed: ${pending.reasons.join('; ')}`));
    }
  }

  _removeRelayFromPending(url, reason) {
    for (const pending of [...this._pending.values()]) {
      if (pending.done) continue;
      if (!pending.waiting.delete(url)) continue;
      pending.reasons.push(`${url}: ${reason}`);
      if (pending.waiting.size === 0) {
        this._finishPending(pending, new Error(`Publish failed: ${pending.reasons.join('; ')}`));
      }
    }
  }

  _finishPending(pending, err) {
    if (pending.done) return;
    pending.done = true;
    if (pending.timer) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }
    this._pending.delete(pending.id);
    try {
      pending.cb(err || null);
    } catch {
      /* listener errors must not break the transport loop */
    }
  }
}

export default RelayClient;
