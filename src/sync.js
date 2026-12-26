// Wave Sync — encrypted relay transport (EventTarget).
// Public Nostr relays only ever see an opaque room-hash tag and AES-GCM ciphertext.

import { RelayClient } from './relay-client.js';
import { deriveRoomKey, encryptJSON, decryptJSON, normalizeRoomId, randomId, sha256Base64Url } from './crypto.js';
import { RELAY_URLS, roomTopic } from './protocol.js';

const textDecoder = new TextDecoder();

function makeError(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

function normalizeRelayList(relayUrls) {
  if (Array.isArray(relayUrls) && relayUrls.length > 0) return [...relayUrls];
  return [...RELAY_URLS];
}

export class RoomSync extends EventTarget {
  constructor({
    roomId,
    password,
    nickname = '',
    clientId = randomId('p_'),
    relayUrls = RELAY_URLS,
    connectTimeoutMs = 8000,
  } = {}) {
    super();
    this.roomId = roomId;
    this.password = password;
    this.nickname = nickname;
    this.clientId = clientId;
    this.normalizedRoomId = normalizeRoomId(roomId);
    this._aad = `wavesync:v1:${this.normalizedRoomId}`;
    this._relayUrls = normalizeRelayList(relayUrls);
    this.connectTimeoutMs = Number.isFinite(connectTimeoutMs) && connectTimeoutMs > 0 ? connectTimeoutMs : 8000;

    this.roomHash = null;
    this.topic = null;
    this.brokerUrl = null;
    this.connected = false;
    this.status = 'offline';

    this._key = null;
    this._client = null;
    this._connectPromise = null;
    this._rxQueue = Promise.resolve();
    this._closed = false;
    this._disconnected = false;
    this._statusKey = '';
    this._watchdog = null;
  }

  get relayUrls() {
    return this._relayUrls;
  }

  set relayUrls(urls) {
    this._relayUrls = normalizeRelayList(urls);
  }

  _emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  _emitStatus(status, brokerUrl) {
    const url = brokerUrl || '';
    const key = `${status}|${url}`;
    if (this._statusKey === key) return;
    this._statusKey = key;
    this.status = status;
    const detail = { status };
    if (url) detail.brokerUrl = url;
    this._emit('status', detail);
  }

  _startWatchdog() {
    this._stopWatchdog();
    this._watchdog = setInterval(() => {
      if (this._closed || !this._client) return;
      const live = this._client.connected !== false;
      if (!live && this.status !== 'reconnecting' && this.status !== 'offline') {
        this._emitStatus('reconnecting', this.brokerUrl);
      }
    }, 1500);
    if (typeof this._watchdog.unref === 'function') this._watchdog.unref();
  }

  _stopWatchdog() {
    if (this._watchdog) {
      clearInterval(this._watchdog);
      this._watchdog = null;
    }
  }

  _clearTimers() {
    this._stopWatchdog();
  }

  async connect() {
    if (this.connected) return;
    if (this._connectPromise) return this._connectPromise;
    this._connectPromise = this._doConnect().finally(() => {
      this._connectPromise = null;
    });
    return this._connectPromise;
  }

  async _doConnect() {
    this._closed = false;
    this._disconnected = false;
    this._emitStatus('connecting');
    try {
      if (!this._key) this._key = await deriveRoomKey(this.roomId, this.password);
      if (!this.roomHash) this.roomHash = await sha256Base64Url(`wavesync:room:${this.normalizedRoomId}`);
      if (!this.topic) this.topic = roomTopic(this.roomHash);
    } catch (err) {
      this._emitStatus('offline');
      throw makeError('CONNECT_FAILED', `Key derivation failed: ${err?.message || err}`);
    }

    let client;
    try {
      client = new RelayClient(this._relayUrls, {
        connectTimeout: this.connectTimeoutMs,
        reconnectPeriod: 1200,
        maxReconnectPeriod: 10000,
        publishTimeout: 5000,
      });
    } catch (err) {
      this.connected = false;
      this._emitStatus('offline');
      throw makeError('CONNECT_FAILED', err?.message || String(err));
    }
    this._client = client;

    client.on('message', (topic, payload) => {
      if (this._client !== client) return;
      this._handleMessage(topic, payload);
    });

    client.on('up', () => {
      if (this._closed || this._client !== client) return;
      this.connected = true;
      if (!this.brokerUrl) this.brokerUrl = client.readyUrls[0] || null;
      this._emitStatus('online', this.brokerUrl);
    });

    client.on('down', () => {
      if (this._closed || this._client !== client) return;
      this._emitStatus('reconnecting', this.brokerUrl);
    });

    try {
      await new Promise((resolve, reject) => {
        client.subscribe(this.topic, {}, (err) => (err ? reject(err) : resolve()));
      });
    } catch (err) {
      try {
        client.end(true);
      } catch {
        /* ignore */
      }
      if (this._client === client) this._client = null;
      this.connected = false;
      this._emitStatus('offline');
      if (this._closed) throw makeError('CLOSED', 'Connection attempt was cancelled');
      throw makeError('CONNECT_FAILED', err?.message || String(err));
    }

    if (this._closed || this._client !== client) {
      try {
        client.end(true);
      } catch {
        /* ignore */
      }
      if (this._client === client) this._client = null;
      this.connected = false;
      this._emitStatus('offline');
      throw makeError('CLOSED', 'Connection attempt was cancelled');
    }

    this.connected = true;
    this.brokerUrl = client.readyUrls[0] || null;
    this._startWatchdog();
    this._emitStatus('online', this.brokerUrl);
  }

  _handleMessage(topic, payload) {
    if (!this.topic || topic !== this.topic) return;
    let text;
    try {
      text = typeof payload === 'string' ? payload : textDecoder.decode(payload);
    } catch (error) {
      this._emit('decrypt-error', { error });
      return;
    }
    // Serialize decryption so messages are delivered in arrival order.
    this._rxQueue = this._rxQueue
      .then(() => this._dispatchPayload(text))
      .catch(() => {});
  }

  async _dispatchPayload(text) {
    if (this._closed) return;
    let envelope;
    try {
      envelope = await decryptJSON(this._key, text, this._aad);
    } catch (error) {
      const err = error instanceof Error ? error : new Error('Decryption failed');
      if (err.code !== 'DECRYPT_FAILED') err.code = 'DECRYPT_FAILED';
      this._emit('decrypt-error', { error: err });
      return;
    }
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return;
    if (envelope.v !== 1) return;
    if (typeof envelope.t !== 'string' || envelope.t.length === 0) return;
    if (envelope.from === this.clientId) return;
    this._emit('message', envelope);
  }

  async _publishWithClient(client, type, data = {}) {
    if (!this._key) throw makeError('NOT_CONNECTED', 'Encryption key is not ready');
    const envelope = { ...(data && typeof data === 'object' ? data : {}), v: 1, t: type, from: this.clientId };
    const token = await encryptJSON(this._key, envelope, this._aad);
    await new Promise((resolve, reject) => {
      if (!client || client.connected === false) {
        reject(makeError('NOT_CONNECTED', 'Not connected to a relay'));
        return;
      }
      try {
        client.publish(this.topic, token, {}, (err) => {
          if (err) reject(makeError('PUBLISH_FAILED', err?.message || String(err)));
          else resolve();
        });
      } catch (err) {
        reject(makeError('PUBLISH_FAILED', err?.message || String(err)));
      }
    });
  }

  async publish(type, data = {}) {
    const client = this._client;
    if (!client || !client.connected || this._closed) {
      throw makeError('NOT_CONNECTED', 'Not connected to a relay');
    }
    await this._publishWithClient(client, type, data);
  }

  disconnect() {
    if (this._disconnected) return;
    this._disconnected = true;
    this._closed = true;
    this._clearTimers();

    const client = this._client;
    this._client = null;
    this.connected = false;

    if (client) {
      let ended = false;
      const end = (force) => {
        if (ended) return;
        ended = true;
        try {
          client.end(force);
        } catch {
          /* ignore */
        }
      };
      if (client.connected) {
        // Fire-and-forget "bye", then close once at least one relay acknowledged it.
        this._publishWithClient(client, 'bye', {})
          .catch(() => {})
          .finally(() => end(false));
        const t = setTimeout(() => end(true), 400);
        if (typeof t.unref === 'function') t.unref();
      } else {
        end(true);
      }
    }
    this._emitStatus('offline');
  }
}
