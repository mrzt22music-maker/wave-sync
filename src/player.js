/**
 * AudioEngine — playback + clock reconciliation for one room.
 *
 * Why a plain <audio> element and no Web Audio analyser?
 * Tracks are arbitrary third-party URLs. Routing them through
 * createMediaElementSource() would silence every source that does not send
 * CORS headers, so we keep the element untouched (no crossOrigin attribute)
 * and drive the circular visualizer with synthetic reactivity instead.
 */
import { effectivePosition } from './protocol.js';

const DRIFT_HEARTBEAT = 0.35; // seconds of drift tolerated before re-seeking to a remote clock
const DRIFT_RECONCILE = 0.3; // local self-reconciliation threshold against the room clock
const DRIFT_LOCAL = 0.05; // local actions are exact, so correct even small drift
const DRIFT_PAUSED = 0.05;

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function escapeXml(str) {
  return String(str).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
}

let artworkCache = { key: '', url: '' };

/** Generated 512x512 gradient artwork (inline SVG data URL, no network). */
function artworkDataUrl(track) {
  const title = track?.title || 'Untitled track';
  const artist = track?.artist || 'Unknown artist';
  const key = `${title}\u0000${artist}`;
  if (artworkCache.key === key) return artworkCache.url;

  const initials = title
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join('') || 'W';

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
<defs>
<linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ff3d9a"/><stop offset=".45" stop-color="#7c5cff"/><stop offset=".8" stop-color="#35e0ff"/><stop offset="1" stop-color="#ff8a3d"/></linearGradient>
<radialGradient id="b" cx=".5" cy=".42" r=".7"><stop offset="0" stop-color="#241a55"/><stop offset=".55" stop-color="#0d0820"/><stop offset="1" stop-color="#05040c"/></radialGradient>
</defs>
<rect width="512" height="512" fill="url(#b)"/>
<circle cx="256" cy="256" r="196" fill="none" stroke="url(#g)" stroke-width="6" opacity=".9"/>
<circle cx="256" cy="256" r="164" fill="none" stroke="url(#g)" stroke-width="16" opacity=".18"/>
<circle cx="256" cy="256" r="140" fill="#0b0719" opacity=".85"/>
<path d="M96 266c40-78 72-78 112 0s72 78 112 0 58-52 96-16" fill="none" stroke="url(#g)" stroke-width="14" stroke-linecap="round"/>
<text x="256" y="300" text-anchor="middle" font-family="Segoe UI, Arial, sans-serif" font-size="104" font-weight="800" fill="#ffffff" opacity=".92">${escapeXml(initials)}</text>
<text x="256" y="470" text-anchor="middle" font-family="Segoe UI, Arial, sans-serif" font-size="24" font-weight="700" letter-spacing="6" fill="#ffffff" opacity=".55">WAVE SYNC</text>
</svg>`;

  const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  artworkCache = { key, url };
  return url;
}

export class AudioEngine extends EventTarget {
  /**
   * @param {HTMLAudioElement} audioEl
   * @param {{onPlay?:Function,onPause?:Function,onSeek?:Function,onNext?:Function,onPrev?:Function}} handlers
   */
  constructor(audioEl, handlers = {}) {
    super();
    if (!audioEl) throw new Error('AudioEngine needs an <audio> element');
    this.audio = audioEl;
    this._cb = {
      onPlay: handlers.onPlay,
      onPause: handlers.onPause,
      onSeek: handlers.onSeek,
      onNext: handlers.onNext,
      onPrev: handlers.onPrev,
    };

    this._destroyed = false;
    this._wantPlaying = false;
    this._pendingPlay = false; // autoplay was blocked; resume() retries
    this._suppressPause = false; // ignore the pause event fired while swapping sources
    this._trackKey = '';
    this._currentTrack = null;
    this._state = null;
    this._target = 0;
    this._loadToken = 0;
    this._pendingLoad = null;
    this._cancelWait = null;
    this._raf = 0;
    this._lastPosAt = 0;
    this._volume = 1;

    if (!audioEl.getAttribute('preload')) audioEl.setAttribute('preload', 'metadata');

    this._onPlaying = () => {
      this._pendingPlay = false;
      this._startTick();
      this._emit('playing', {});
      this._updatePositionState(true);
      this._updatePlaybackState();
    };
    this._onPause = () => {
      if (this.audio.ended) return;
      if (this._suppressPause) return;
      this._stopTick();
      this._pendingPlay = false;
      this._emit('paused', {});
      this._updatePositionState(true);
      this._updatePlaybackState();
    };
    this._onEnded = () => {
      this._stopTick();
      this._pendingPlay = false;
      this._emit('ended', {});
    };
    this._onError = () => {
      if (this._destroyed) return;
      // Clearing src (empty queue / leave) fires no meaningful error.
      if (!this.audio.getAttribute('src')) return;
      const err = this.audio.error;
      const messages = {
        1: 'Playback was aborted.',
        2: 'A network error interrupted the stream.',
        3: 'This audio file could not be decoded.',
        4: 'This audio source is unavailable or its format is not supported.',
      };
      this._emit('error', {
        message: (err && messages[err.code]) || 'This track could not be loaded.',
        code: err ? err.code : 0,
        track: this._currentTrack,
      });
    };
    this._onTimeUpdate = () => {
      if (this.audio.paused) this._emitTime();
    };
    this._onMetadata = () => {
      if (this._currentTrack) this._emitMeta();
    };
    this._onSeeked = () => this._emitTime();

    audioEl.addEventListener('playing', this._onPlaying);
    audioEl.addEventListener('pause', this._onPause);
    audioEl.addEventListener('ended', this._onEnded);
    audioEl.addEventListener('error', this._onError);
    audioEl.addEventListener('timeupdate', this._onTimeUpdate);
    audioEl.addEventListener('durationchange', this._onMetadata);
    audioEl.addEventListener('seeked', this._onSeeked);

    this._bindMediaSession();
  }

  /* --------------------------------- getters -------------------------------- */

  get currentTime() {
    const t = this.audio.currentTime;
    return Number.isFinite(t) ? t : 0;
  }

  get duration() {
    const d = this.audio.duration;
    if (Number.isFinite(d)) return d;
    return d === Infinity ? Infinity : NaN;
  }

  get isLive() {
    const d = this.audio.duration;
    if (d === Infinity) return true;
    if (Number.isFinite(d)) return false;
    // NaN: metadata is in but there is no finite length -> treat as a live stream.
    return !!this._currentTrack && this.audio.readyState >= 1;
  }

  get paused() {
    return this.audio.paused;
  }

  get volume() {
    return this._volume;
  }

  /* ------------------------------- public API ------------------------------- */

  setVolume(v) {
    const n = Number(v);
    const value = Number.isFinite(n) ? clamp(n, 0, 1) : 1;
    this._volume = value;
    try {
      this.audio.volume = value;
    } catch {
      /* ignore */
    }
    return value;
  }

  /**
   * Reconcile the audio element with a room state snapshot.
   * @param {object} state
   * @param {{kind?: 'action'|'remote'|'heartbeat'|'init', local?: boolean}} [meta]
   */
  async syncTo(state, { kind = 'action', local = false } = {}) {
    if (!state || this._destroyed) return;
    this._state = state;

    const queue = Array.isArray(state.queue) ? state.queue : [];
    const idx = Number.isInteger(state.index) ? state.index : -1;
    const track = idx >= 0 && idx < queue.length ? queue[idx] : null;
    const audio = this.audio;

    if (!track) {
      this._cancelPendingWait();
      this._loadToken++;
      this._wantPlaying = false;
      this._pendingPlay = false;
      this._pendingLoad = null;
      this._trackKey = '';
      this._currentTrack = null;
      this._stopTick();
      if (!audio.paused) {
        this._suppressPause = true;
        audio.pause();
        this._suppressPause = false;
      }
      if (audio.getAttribute('src')) {
        audio.removeAttribute('src');
        try {
          audio.load();
        } catch {
          /* ignore */
        }
      }
      this._emitMeta();
      this._emitTime();
      this._emit('paused', {});
      return;
    }

    // Local actions carry the exact position; remote snapshots and heartbeats
    // are extrapolated from positionAt to "now".
    const raw = local && kind === 'action' ? Number(state.position) : effectivePosition(state, Date.now());
    const target = Number.isFinite(raw) ? Math.max(0, raw) : 0;
    const wantPlaying = !!state.isPlaying;
    this._wantPlaying = wantPlaying;
    this._target = target;

    const key = `${track.id}|${track.url}`;
    if (key !== this._trackKey) {
      await this._loadTrack(track, key, target, wantPlaying);
      return;
    }

    // Same track, load still in flight: update the intent it will apply on ready.
    if (this._pendingLoad && audio.readyState < 1) {
      this._pendingLoad.target = target;
      this._pendingLoad.wantPlaying = wantPlaying;
      return;
    }
    if (audio.readyState < 1) return; // source failed / nothing to control yet

    if (wantPlaying) {
      if (!audio.paused) {
        const threshold = local && kind === 'action' ? DRIFT_LOCAL : DRIFT_HEARTBEAT;
        if (Math.abs(audio.currentTime - target) > threshold) this._seek(target);
        if (this._pendingPlay) this._pendingPlay = false;
      } else if (!this._pendingPlay || (local && kind === 'action')) {
        // A local action is triggered by the user (button, media-session play, ...), so retry
        // playback even if a previous remote-triggered play was blocked by autoplay policy.
        if (Math.abs(audio.currentTime - target) > 0.08) this._seek(target);
        await this._tryPlay(target);
      } else {
        // Still waiting for a user gesture after an autoplay block.
        if (Math.abs(audio.currentTime - target) > 0.08) this._seek(target);
      }
    } else {
      this._pendingPlay = false;
      const wasPaused = audio.paused;
      if (!wasPaused) {
        audio.pause(); // 'pause' listener emits 'paused'
      }
      if (audio.readyState >= 1 && Math.abs(audio.currentTime - target) > DRIFT_PAUSED) this._seek(target);
      if (wasPaused) this._emit('paused', {});
      this._updatePlaybackState();
      this._updatePositionState(true);
    }
  }

  /**
   * Retry playback after an autoplay block. Call from a user gesture.
   */
  async resume() {
    if (this._destroyed || !this._currentTrack) return;
    const audio = this.audio;
    if (audio.readyState < 1) return;

    let target = this._target;
    if (this._state) {
      const computed = effectivePosition(this._state, Date.now());
      if (Number.isFinite(computed)) target = Math.max(0, computed);
    }
    this._wantPlaying = true;
    this._pendingPlay = false;
    this._target = target;
    if (Math.abs(audio.currentTime - target) > 0.08) this._seek(target);
    this._updatePlaybackState();
    await this._tryPlay(target);
  }

  /**
   * Re-check local playback against the room clock while playing. A slow media pipeline
   * (cold codec, buffering, tab throttling) can leave this device behind the shared
   * position even though it never paused, so every peer — including the leader, which
   * never receives its own heartbeats — nudges itself back onto the clock.
   * @param {number} [now]
   * @returns {number} seconds of drift corrected (0 when nothing was needed)
   */
  reconcile(now = Date.now()) {
    if (this._destroyed) return 0;
    const state = this._state;
    const audio = this.audio;
    if (!state || !state.isPlaying || !this._wantPlaying) return 0;
    if (this._pendingLoad || this._pendingPlay) return 0;
    if (audio.paused || audio.ended || this.isLive) return 0;
    if (audio.readyState < 2) return 0; // no usable media yet; initial load handles anchoring
    const target = effectivePosition(state, now);
    if (!Number.isFinite(target)) return 0;
    const drift = audio.currentTime - target;
    if (Math.abs(drift) <= DRIFT_RECONCILE) return 0;
    this._seek(Math.max(0, target));
    return -drift;
  }

  /** Internal: stop playback and release the current source (used when leaving a room). */
  stop() {
    this._cancelPendingWait();
    this._loadToken++;
    this._wantPlaying = false;
    this._pendingPlay = false;
    this._pendingLoad = null;
    this._trackKey = '';
    this._currentTrack = null;
    this._state = null;
    this._stopTick();
    const audio = this.audio;
    if (audio) {
      if (!audio.paused) {
        this._suppressPause = true;
        audio.pause();
        this._suppressPause = false;
      }
      if (audio.getAttribute('src')) {
        audio.removeAttribute('src');
        try {
          audio.load();
        } catch {
          /* ignore */
        }
      }
    }
    this._emitMeta();
    this._emitTime();
    this._emit('paused', {});
  }

  destroy() {
    if (this._destroyed) return;
    this.stop();
    this._destroyed = true;
    const a = this.audio;
    a.removeEventListener('playing', this._onPlaying);
    a.removeEventListener('pause', this._onPause);
    a.removeEventListener('ended', this._onEnded);
    a.removeEventListener('error', this._onError);
    a.removeEventListener('timeupdate', this._onTimeUpdate);
    a.removeEventListener('durationchange', this._onMetadata);
    a.removeEventListener('seeked', this._onSeeked);
    this._unbindMediaSession();
  }

  /* ------------------------------- load pipeline ---------------------------- */

  _cancelPendingWait() {
    const cancel = this._cancelWait;
    this._cancelWait = null;
    if (cancel) cancel();
  }

  async _loadTrack(track, key, target, wantPlaying) {
    const audio = this.audio;
    this._cancelPendingWait();
    const loadId = ++this._loadToken;

    this._trackKey = key;
    this._currentTrack = track;
    this._pendingPlay = false;
    this._pendingLoad = { loadId, target, wantPlaying };
    this._stopTick();
    this._lastPosAt = 0;

    // Track info is shown immediately; duration arrives with metadata.
    this._emitMeta();
    this._emitTime();

    if (!audio.paused) {
      this._suppressPause = true;
      audio.pause();
      this._suppressPause = false;
    }
    audio.src = track.url;
    try {
      audio.load();
    } catch {
      /* ignore */
    }

    const ok = await this._waitForMetadata(loadId);
    if (!ok || this._destroyed || loadId !== this._loadToken) return;

    const pending = this._pendingLoad;
    this._pendingLoad = null;
    this._emitMeta();

    const want = pending ? pending.wantPlaying : wantPlaying;
    let t = pending ? pending.target : target;
    // Media loading can take seconds (slow network, cold codec init). Anchor a playing
    // track to the room clock when it is actually ready, not when the action was sent.
    if (want && this._state && this._state.isPlaying && !this.isLive) {
      const fresh = effectivePosition(this._state, Date.now());
      if (Number.isFinite(fresh)) t = fresh;
    }
    const dur = audio.duration;
    let seekTo = Math.max(0, Number.isFinite(t) ? t : 0);
    if (Number.isFinite(dur) && dur > 0) seekTo = Math.min(seekTo, want ? Math.max(0, dur - 0.05) : dur);
    try {
      audio.currentTime = seekTo;
    } catch {
      /* ignore */
    }
    this._target = seekTo;
    if (!want) {
      this._emitTime();
      this._emit('paused', {});
      this._updatePlaybackState();
      return;
    }
    this._emitTime();
    await this._tryPlay(seekTo);
  }

  _waitForMetadata(loadId) {
    return new Promise((resolve) => {
      const audio = this.audio;
      if (loadId !== this._loadToken) return resolve(false);
      if (audio.readyState >= 1) return resolve(true);
      if (audio.error) return resolve(false);

      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        audio.removeEventListener('loadedmetadata', onMeta);
        audio.removeEventListener('error', onErr);
        if (this._cancelWait === cancel) this._cancelWait = null;
        resolve(value && loadId === this._loadToken);
      };
      const onMeta = () => finish(true);
      const onErr = () => finish(false);
      const cancel = () => finish(false);
      this._cancelWait = cancel;
      audio.addEventListener('loadedmetadata', onMeta);
      audio.addEventListener('error', onErr);
    });
  }

  async _tryPlay(target) {
    const audio = this.audio;
    const loadId = this._loadToken;
    try {
      await audio.play();
      if (this._destroyed || !this._wantPlaying || loadId !== this._loadToken) return;
      this._pendingPlay = false;
      // `audio.play()` can resolve seconds after the action was issued (buffering / codec
      // startup). Catch up to the room clock so a slow-loading peer does not drag behind.
      let want = Number.isFinite(this._target) ? this._target : target;
      if (this._state && this._state.isPlaying && this._wantPlaying && !this.isLive) {
        const fresh = effectivePosition(this._state, Date.now());
        if (Number.isFinite(fresh)) want = fresh;
      }
      if (Number.isFinite(want) && Math.abs(audio.currentTime - want) > DRIFT_HEARTBEAT) {
        this._seek(want);
      }
    } catch (err) {
      if (this._destroyed) return;
      if (err && err.name === 'AbortError') return; // interrupted by pause/load — expected
      if (loadId !== this._loadToken || !this._wantPlaying) return;
      if (err && (err.name === 'NotAllowedError' || /gesture|not allowed|autoplay/i.test(String(err.message || '')))) {
        this._pendingPlay = true;
        this._emit('blocked', {});
        return;
      }
      // NotSupportedError and friends; the element's own error event may also fire.
      this._emit('error', {
        message: (err && err.message) || 'Playback could not start.',
        track: this._currentTrack,
      });
    }
  }

  _seek(target) {
    const audio = this.audio;
    if (audio.readyState < 1) return;
    let t = Math.max(0, Number.isFinite(target) ? target : 0);
    const dur = audio.duration;
    if (Number.isFinite(dur) && dur > 0) {
      // While playing, stop just shy of the end so the 'ended' event can fire naturally.
      t = Math.min(t, this._wantPlaying ? Math.max(0, dur - 0.05) : dur);
    }
    try {
      audio.currentTime = t;
    } catch {
      /* ignore */
    }
    this._lastPosAt = 0;
    this._updatePositionState(false);
  }

  /* --------------------------------- emitters ------------------------------- */

  _emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  _emitTime() {
    const a = this.audio;
    const live = this.isLive;
    const duration = live ? Infinity : Number.isFinite(a.duration) ? a.duration : 0;
    const time = Number.isFinite(a.currentTime) ? a.currentTime : 0;
    this._emit('time', { time, duration, live });
    this._updatePositionState(false);
  }

  _emitMeta() {
    const track = this._currentTrack;
    if (!track) {
      this._emit('meta', { track: null, duration: 0, live: false });
    } else {
      const live = this.isLive;
      const d = this.audio.duration;
      const duration = live ? Infinity : Number.isFinite(d) && this.audio.readyState >= 1 ? d : NaN;
      this._emit('meta', { track, duration, live });
    }
    this._updateMetadata();
    this._updatePlaybackState();
  }

  _startTick() {
    if (this._raf || typeof requestAnimationFrame !== 'function') return;
    const loop = () => {
      this._raf = 0;
      if (this._destroyed) return;
      if (this.audio.paused || this.audio.ended) return;
      this._emitTime();
      this._raf = requestAnimationFrame(loop);
    };
    this._raf = requestAnimationFrame(loop);
  }

  _stopTick() {
    if (this._raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this._raf);
    this._raf = 0;
  }

  /* ------------------------------- media session ---------------------------- */

  _mediaSession() {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return null;
    return navigator.mediaSession || null;
  }

  _bindMediaSession() {
    const ms = this._mediaSession();
    if (!ms || typeof ms.setActionHandler !== 'function') return;
    const set = (action, fn) => {
      try {
        ms.setActionHandler(action, fn);
      } catch {
        /* unsupported action — ignore */
      }
    };
    const cb = this._cb;
    set('play', () => cb.onPlay && cb.onPlay());
    set('pause', () => cb.onPause && cb.onPause());
    set('stop', () => cb.onPause && cb.onPause());
    set('seekto', (details) => {
      if (details && Number.isFinite(details.seekTime) && cb.onSeek) cb.onSeek(Math.max(0, details.seekTime));
    });
    set('seekbackward', (details) => {
      if (cb.onSeek) cb.onSeek(Math.max(0, this.currentTime - ((details && details.seekOffset) || 10)));
    });
    set('seekforward', (details) => {
      if (!cb.onSeek) return;
      const d = this.audio.duration;
      const next = this.currentTime + ((details && details.seekOffset) || 10);
      cb.onSeek(Number.isFinite(d) && d > 0 ? Math.min(d - 0.1, next) : next);
    });
    set('nexttrack', () => cb.onNext && cb.onNext());
    set('previoustrack', () => cb.onPrev && cb.onPrev());
  }

  _unbindMediaSession() {
    const ms = this._mediaSession();
    if (!ms) return;
    try {
      ms.metadata = null;
    } catch {
      /* ignore */
    }
    try {
      ms.playbackState = 'none';
    } catch {
      /* ignore */
    }
  }

  _updateMetadata() {
    const ms = this._mediaSession();
    if (!ms) return;
    try {
      if (typeof MediaMetadata === 'function' && this._currentTrack) {
        const track = this._currentTrack;
        ms.metadata = new MediaMetadata({
          title: track.title || 'Untitled track',
          artist: track.artist || 'Unknown artist',
          album: 'Wave Sync',
          artwork: [{ src: artworkDataUrl(track), sizes: '512x512', type: 'image/svg+xml' }],
        });
      } else {
        ms.metadata = null;
      }
    } catch {
      /* ignore */
    }
  }

  _updatePlaybackState() {
    const ms = this._mediaSession();
    if (!ms) return;
    try {
      ms.playbackState = !this._currentTrack ? 'none' : this._wantPlaying && !this.audio.paused ? 'playing' : 'paused';
    } catch {
      /* ignore */
    }
  }

  _updatePositionState(force = false) {
    const ms = this._mediaSession();
    if (!ms || typeof ms.setPositionState !== 'function' || !this._currentTrack) return;
    const dur = this.audio.duration;
    if (!Number.isFinite(dur) || dur <= 0) return; // live / unknown length: not supported
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (!force && now - this._lastPosAt < 850) return;
    this._lastPosAt = now;
    try {
      ms.setPositionState({
        duration: dur,
        playbackRate: 1,
        position: clamp(this.currentTime, 0, dur),
      });
    } catch {
      /* ignore */
    }
  }
}

export default AudioEngine;
