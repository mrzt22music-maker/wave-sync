import './style.css';
import { RoomSession } from './session.js';
import { makeRoomCode, validateRoomId, effectivePosition, validateTrackUrl } from './protocol.js';
import { normalizeRoomId } from './crypto.js';
import { AudioEngine } from './player.js';
import { WaveVisualizer } from './visualizer.js';

/* -------------------------------------------------------------------------- */
/*  Constants & tiny helpers                                                  */
/* -------------------------------------------------------------------------- */

const $ = (id) => document.getElementById(id);

const DEMO_URL = new URL('./demo/wave-demo.mp3', location.href).href;
const DEMO_TRACK = { title: 'Neon Tide', artist: 'Wave Sync Demo', url: DEMO_URL };

const STORE = {
  nick: 'wavesync:nickname',
  code: 'wavesync:room',
  volume: 'wavesync:volume',
  muted: 'wavesync:muted',
};

const DEFAULT_VOLUME = 0.8;
const EMPTY_TITLE = 'Nothing playing yet';
const EMPTY_ARTIST = 'Add a track to start the wave';
const DEFAULT_DOC_TITLE = 'Wave Sync — One wave. Every device.';

const STATUS = {
  online: { label: 'Encrypted', key: 'online' },
  connecting: { label: 'Connecting…', key: 'connecting' },
  reconnecting: { label: 'Reconnecting…', key: 'reconnecting' },
  offline: { label: 'Offline', key: 'offline' },
};

const PEER_GRADIENTS = [
  ['#ff3d9a', '#7c5cff'],
  ['#35e0ff', '#7c5cff'],
  ['#ff8a3d', '#ff3d9a'],
  ['#7c5cff', '#35e0ff'],
  ['#ff5fa2', '#ff9a4a'],
];

const ICONS = {
  info: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 7.6v.2"/></svg>',
  success: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m8 12.3 2.7 2.7L16 9.6"/></svg>',
  warn: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4 2.9 19.2a1 1 0 0 0 .9 1.5h16.4a1 1 0 0 0 .9-1.5L12 4Z"/><path d="M12 10v4.5M12 17.4v.2"/></svg>',
  error: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m9 9 6 6M15 9l-6 6"/></svg>',
};

const TRASH_SVG =
  '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 7h15M9.5 7V5.2A1.2 1.2 0 0 1 10.7 4h2.6a1.2 1.2 0 0 1 1.2 1.2V7M6.5 7l.8 11.4A1.7 1.7 0 0 0 9 20h6a1.7 1.7 0 0 0 1.7-1.6L17.5 7M10 11v5M14 11v5"/></svg>';
const CROWN_SVG =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 8.2 7.8 12 12 5.5 16.2 12l4.3-3.8-1.6 9.3H5.1L3.5 8.2ZM7.2 19.5h9.6" fill="currentColor" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/></svg>';
const QUEUE_EMPTY_HTML = `
  <div class="queue-empty">
    <span class="queue-empty__icon" aria-hidden="true">
      <svg viewBox="0 0 24 24"><path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/></svg>
    </span>
    <p class="queue-empty__title">The queue is empty</p>
    <p class="queue-empty__text">Add a track with a direct audio URL, or try the demo to hear the wave.</p>
  </div>`;

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

function fmtTime(sec) {
  let s = Number(sec);
  if (!Number.isFinite(s) || s < 0) s = 0;
  s = Math.floor(s);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
}

function readSetting(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function saveSetting(key, value) {
  try {
    if (value === null || value === undefined) localStorage.removeItem(key);
    else localStorage.setItem(key, String(value));
  } catch {
    /* storage may be unavailable (private mode) */
  }
}

function sanitizeRoomInput(raw) {
  return String(raw || '')
    .toUpperCase()
    .replace(/\s+/g, '-')
    .replace(/[^A-Z0-9_-]/g, '')
    .slice(0, 32);
}

function hostnameOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '') || 'audio';
  } catch {
    return 'audio';
  }
}

function deriveTitle(url) {
  try {
    const u = new URL(url);
    const seg = u.pathname.split('/').filter(Boolean).pop() || '';
    let name = seg;
    try {
      name = decodeURIComponent(seg);
    } catch {
      /* keep raw */
    }
    name = name
      .replace(/\.[a-z0-9]{1,5}$/i, '')
      .replace(/[_+]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (name) return name.slice(0, 80);
    return u.hostname.replace(/^www\./, '') || 'Untitled track';
  } catch {
    return 'Untitled track';
  }
}

function isValidTrackUrl(url) {
  if (!url) return false;
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  } catch {
    return false;
  }
  try {
    return Boolean(validateTrackUrl(url));
  } catch {
    return false;
  }
}

function initialsOf(name) {
  const parts = String(name || 'Guest')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!parts.length) return 'G';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function hashString(str) {
  let h = 2166136261 >>> 0;
  const s = String(str ?? '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/* -------------------------------------------------------------------------- */
/*  Element references                                                        */
/* -------------------------------------------------------------------------- */

const el = {
  audio: $('audio'),
  onboardingView: $('onboarding-view'),
  roomView: $('room-view'),
  onboardingCanvas: $('onboarding-canvas'),
  roomCanvas: $('room-canvas'),

  authForm: $('auth-form'),
  authTitle: $('auth-title'),
  authSub: $('auth-sub'),
  nicknameInput: $('nickname-input'),
  roomIdInput: $('room-id-input'),
  passwordInput: $('password-input'),
  passwordToggle: $('password-toggle'),
  roomError: $('room-error'),
  passwordError: $('password-error'),
  formError: $('form-error'),
  createBtn: $('create-room-btn'),
  joinBtn: $('join-room-btn'),
  createLabel: document.querySelector('#create-room-btn .btn__label'),
  joinLabel: document.querySelector('#join-room-btn .btn__label'),

  roomBrand: $('room-brand'),
  copyInviteBtn: $('copy-invite-btn'),
  roomCode: $('room-code'),
  peersList: $('peers-list'),
  peerCount: $('peer-count'),
  presence: $('presence'),
  statusPill: $('status-pill'),
  statusLabel: $('status-label'),
  queueToggleBtn: $('queue-toggle-btn'),
  queueBadge: $('queue-badge'),
  leaveBtn: $('leave-btn'),

  stage: $('stage'),
  emptyCta: $('empty-cta'),
  emptyAddBtn: $('empty-add-btn'),
  heroDemoBtn: $('hero-demo-btn'),
  nowEyebrow: $('now-eyebrow'),
  trackTitle: $('track-title'),
  trackArtist: $('track-artist'),
  timeCurrent: $('time-current'),
  timeDuration: $('time-duration'),
  seekSlider: $('seek-slider'),
  prevBtn: $('prev-btn'),
  playPauseBtn: $('play-pause-btn'),
  nextBtn: $('next-btn'),
  muteBtn: $('mute-btn'),
  volumeSlider: $('volume-slider'),
  roomOrb: $('room-orb'),
  orbCenter: $('orb-center'),

  queuePanel: $('queue-panel'),
  queueCloseBtn: $('queue-close-btn'),
  queueBackdrop: $('queue-backdrop'),
  queueCount: $('queue-count'),
  queueList: $('queue-list'),
  addTrackBtn: $('add-track-btn'),
  panelDemoBtn: $('panel-demo-btn'),

  trackModal: $('track-modal'),
  trackForm: $('track-form'),
  trackUrlInput: $('track-url-input'),
  trackTitleInput: $('track-title-input'),
  trackArtistInput: $('track-artist-input'),
  trackUrlError: $('track-url-error'),

  blockedOverlay: $('blocked-overlay'),
  blockedResumeBtn: $('blocked-resume-btn'),
  blockedDismissBtn: $('blocked-dismiss-btn'),

  toasts: $('toasts'),
};

/* -------------------------------------------------------------------------- */
/*  App state                                                                 */
/* -------------------------------------------------------------------------- */

let session = null; // active session (room view is open)
let pendingSess = null; // session currently connecting
let connectAttempt = 0;
let connecting = false;
let connectingMode = null;
let engine = null;
let reconcileTimer = 0;
const RECONCILE_INTERVAL_MS = 500;
let onboardingViz = null;
let roomViz = null;
let roomKey = ''; // normalized room code of the active room
let sessionNickname = 'Guest';

let currentState = null;
let currentTrackId = null;
let currentVisKey = '';
let queueSig = '';
let duration = 0; // finite duration of the current track (seconds), 0 when unknown
let isLive = false;
let seeking = false;
let seekCommitAt = 0;
let lastSeek = { value: -1, at: 0 };
let lastTime = 0;
let decryptWarnAt = 0;
let errorToastAt = 0;
let volume = DEFAULT_VOLUME;
let muted = false;
let roomCodeAuto = false; // room field holds a generated code
let lastToast = { text: '', at: 0 };
let modalOpen = false;
let modalReturnFocus = null;

const mobileQuery = window.matchMedia('(max-width: 980px)');
const isMobileViewport = () => mobileQuery.matches;

/* -------------------------------------------------------------------------- */
/*  Toasts                                                                    */
/* -------------------------------------------------------------------------- */

function toast(message, kind = 'info', ttl = 3600) {
  const now = Date.now();
  if (message === lastToast.text && now - lastToast.at < 1200) return;
  lastToast = { text: message, at: now };

  while (el.toasts.children.length >= 4) el.toasts.firstElementChild.remove();

  const node = document.createElement('div');
  node.className = `toast toast--${kind}`;
  node.setAttribute('role', kind === 'error' || kind === 'warn' ? 'alert' : 'status');

  const icon = document.createElement('span');
  icon.className = 'toast__icon';
  icon.innerHTML = ICONS[kind] || ICONS.info;

  const text = document.createElement('span');
  text.className = 'toast__text';
  text.textContent = message;

  node.append(icon, text);
  el.toasts.append(node);

  setTimeout(() => {
    node.classList.add('is-leaving');
    setTimeout(() => node.remove(), 280);
  }, ttl);
}

/* -------------------------------------------------------------------------- */
/*  Generic UI helpers                                                        */
/* -------------------------------------------------------------------------- */

function setSliderFill(input, ratio) {
  const r = Number.isFinite(ratio) ? clamp(ratio, 0, 1) : 0;
  input.style.setProperty('--fill', `${(r * 100).toFixed(2)}%`);
}

function setFieldError(input, errorEl, message) {
  const field = input.closest('.field');
  if (message) {
    errorEl.textContent = message;
    errorEl.hidden = false;
    input.setAttribute('aria-invalid', 'true');
    if (field) field.classList.add('has-error');
  } else {
    errorEl.textContent = '';
    errorEl.hidden = true;
    input.removeAttribute('aria-invalid');
    if (field) field.classList.remove('has-error');
  }
}

function clearAuthErrors() {
  setFieldError(el.roomIdInput, el.roomError, '');
  setFieldError(el.passwordInput, el.passwordError, '');
  el.formError.textContent = '';
  el.formError.hidden = true;
}

function showFormError(message) {
  el.formError.textContent = message;
  el.formError.hidden = false;
}

function setConnectingUI(mode) {
  const busy = Boolean(mode);
  el.createBtn.disabled = busy;
  el.joinBtn.disabled = busy;
  el.createBtn.classList.toggle('is-loading', mode === 'create');
  el.joinBtn.classList.toggle('is-loading', mode === 'join');
  el.createBtn.setAttribute('aria-busy', String(mode === 'create'));
  el.joinBtn.setAttribute('aria-busy', String(mode === 'join'));
  el.createLabel.textContent = mode === 'create' ? 'Creating room…' : 'Create room';
  el.joinLabel.textContent = mode === 'join' ? 'Joining room…' : 'Join room';
  el.authForm.classList.toggle('is-busy', busy);
}

function clearTrackErrors() {
  setFieldError(el.trackUrlInput, el.trackUrlError, '');
}

/* -------------------------------------------------------------------------- */
/*  Blocked-autoplay overlay                                                  */
/* -------------------------------------------------------------------------- */

function showBlockedOverlay() {
  if (!el.blockedOverlay.hidden) return;
  el.blockedOverlay.hidden = false;
  requestAnimationFrame(() => {
    if (!el.blockedOverlay.hidden) {
      try {
        el.blockedResumeBtn.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
    }
  });
}

function hideBlockedOverlay() {
  if (el.blockedOverlay.hidden) return;
  el.blockedOverlay.hidden = true;
}

/* -------------------------------------------------------------------------- */
/*  Add-track modal                                                           */
/* -------------------------------------------------------------------------- */

function openTrackModal() {
  if (!session) return;
  modalReturnFocus = document.activeElement;
  modalOpen = true;
  el.trackModal.hidden = false;
  document.body.classList.add('modal-open');
  el.trackForm.reset();
  clearTrackErrors();
  requestAnimationFrame(() => el.trackModal.classList.add('is-open'));
  try {
    el.trackUrlInput.focus({ preventScroll: true });
  } catch {
    /* ignore */
  }
}

function closeTrackModal(immediate = false) {
  if (!modalOpen) return;
  modalOpen = false;
  el.trackModal.hidden = true;
  el.trackModal.classList.remove('is-open');
  document.body.classList.remove('modal-open');
  const target = modalReturnFocus;
  modalReturnFocus = null;
  if (!immediate && target && typeof target.focus === 'function' && document.contains(target)) {
    try {
      target.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

/* -------------------------------------------------------------------------- */
/*  Queue drawer (mobile) + queue panel toggle (desktop)                      */
/* -------------------------------------------------------------------------- */

let backdropTimer = 0;

function openQueueDrawer() {
  clearTimeout(backdropTimer);
  el.roomView.classList.add('room--queue-open');
  el.queueBackdrop.hidden = false;
  requestAnimationFrame(() => el.queueBackdrop.classList.add('is-visible'));
  el.queueToggleBtn.setAttribute('aria-expanded', 'true');
  document.body.classList.add('drawer-open');
}

function closeQueueDrawer(immediate = false) {
  const wasOpen = el.roomView.classList.contains('room--queue-open');
  el.roomView.classList.remove('room--queue-open');
  el.queueBackdrop.classList.remove('is-visible');
  document.body.classList.remove('drawer-open');
  el.queueToggleBtn.setAttribute('aria-expanded', 'false');
  clearTimeout(backdropTimer);
  if (immediate) {
    el.queueBackdrop.hidden = true;
  } else {
    backdropTimer = setTimeout(() => {
      if (!el.roomView.classList.contains('room--queue-open')) el.queueBackdrop.hidden = true;
    }, 280);
  }
  if (!immediate && wasOpen) {
    try {
      el.queueToggleBtn.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

function syncQueueForViewport() {
  if (isMobileViewport()) {
    el.roomView.classList.remove('room--queue-collapsed');
    closeQueueDrawer(true);
  } else {
    clearTimeout(backdropTimer);
    el.roomView.classList.remove('room--queue-open');
    el.queueBackdrop.classList.remove('is-visible');
    el.queueBackdrop.hidden = true;
    document.body.classList.remove('drawer-open');
    el.queueToggleBtn.setAttribute('aria-expanded', String(!el.roomView.classList.contains('room--queue-collapsed')));
  }
}

function closeQueuePanel() {
  if (isMobileViewport()) {
    closeQueueDrawer();
  } else {
    el.roomView.classList.add('room--queue-collapsed');
    el.queueToggleBtn.setAttribute('aria-expanded', 'false');
  }
}

/* -------------------------------------------------------------------------- */
/*  Status pill, peers, now-playing, queue                                    */
/* -------------------------------------------------------------------------- */

function setStatus(status, brokerUrl) {
  const info = STATUS[status] || STATUS.offline;
  el.statusPill.dataset.status = info.key;
  el.statusLabel.textContent = info.label;
  if (status === 'online') {
    el.statusPill.title = `End-to-end encrypted${brokerUrl ? ` · relay ${brokerUrl}` : ''}`;
  } else {
    el.statusPill.title = `Connection: ${info.label}`;
  }
}

function defaultPeers() {
  if (!session) return [];
  return [
    {
      id: session.clientId || 'self',
      nickname: sessionNickname || 'Guest',
      isSelf: true,
      isLeader: true,
      joinedAt: 0,
    },
  ];
}

function renderPeers(peers) {
  const list = Array.isArray(peers) && peers.length ? peers.slice() : defaultPeers();
  list.sort((a, b) => Number(b.isSelf ? 1 : 0) - Number(a.isSelf ? 1 : 0));

  el.peersList.replaceChildren();
  const max = 5;
  const shown = list.slice(0, max);

  for (const p of shown) {
    const name = String(p.nickname || 'Guest').trim() || 'Guest';
    const wrap = document.createElement('span');
    wrap.className = `peer${p.isSelf ? ' peer--self' : ''}${p.isLeader ? ' peer--leader' : ''}`;
    wrap.dataset.peerId = p.id || '';
    wrap.tabIndex = 0;
    wrap.setAttribute('role', 'img');
    wrap.setAttribute(
      'aria-label',
      `${name}${p.isSelf ? ' (you)' : ''}${p.isLeader ? ', host' : ''}`
    );

    const pair = PEER_GRADIENTS[hashString(p.id || name) % PEER_GRADIENTS.length];
    wrap.style.setProperty('--peer-a', pair[0]);
    wrap.style.setProperty('--peer-b', pair[1]);

    const avatar = document.createElement('span');
    avatar.className = 'peer__avatar';
    avatar.textContent = initialsOf(name);
    wrap.append(avatar);

    if (p.isLeader) {
      const crown = document.createElement('span');
      crown.className = 'peer__crown';
      crown.innerHTML = CROWN_SVG;
      wrap.append(crown);
    }
    if (p.isSelf) {
      const you = document.createElement('span');
      you.className = 'peer__you';
      you.textContent = 'you';
      wrap.append(you);
    }

    const tip = document.createElement('span');
    tip.className = 'peer__tip';
    tip.textContent = `${name}${p.isSelf ? ' (you)' : ''}${p.isLeader ? ' · host' : ''}`;
    wrap.append(tip);

    el.peersList.append(wrap);
  }

  if (list.length > max) {
    const more = document.createElement('span');
    more.className = 'peer peer--more';
    more.textContent = `+${list.length - max}`;
    more.title = `${list.length - max} more in the room`;
    el.peersList.append(more);
  }

  el.peerCount.textContent = String(list.length);
  el.presence.setAttribute(
    'aria-label',
    `${list.length} ${list.length === 1 ? 'person' : 'people'} in this room`
  );
}

function renderNowPlaying(track, state) {
  const empty = !track;
  el.trackTitle.textContent = empty ? EMPTY_TITLE : track.title || 'Untitled track';
  el.trackArtist.textContent = empty ? EMPTY_ARTIST : track.artist || 'Unknown artist';
  el.trackTitle.classList.toggle('is-empty', empty);
  el.trackArtist.classList.toggle('is-empty', empty);
  el.emptyCta.hidden = !empty;
  el.stage.dataset.empty = String(empty);

  const total = state && Array.isArray(state.queue) ? state.queue.length : 0;
  const idx = state ? state.index : -1;
  if (empty) {
    el.nowEyebrow.textContent = 'The room is quiet';
  } else if (state.isPlaying) {
    el.nowEyebrow.textContent = `Now playing · ${idx + 1} of ${total}`;
  } else {
    el.nowEyebrow.textContent = `Paused · ${idx + 1} of ${total}`;
  }

  document.title = empty ? DEFAULT_DOC_TITLE : `${track.title || 'Untitled track'} · Wave Sync`;

  const key = empty ? '' : `${track.id}|${track.url}`;
  if (empty) {
    if (currentVisKey !== '') {
      currentVisKey = '';
      roomViz?.setTrackKey('idle');
    }
  } else if (key !== currentVisKey) {
    currentVisKey = key;
    roomViz?.setTrackKey(key);
  }
}

function renderQueue(queue, state) {
  const sig =
    queue.map((t) => `${t.id}:${t.title}:${t.artist}:${t.url}`).join('|') +
    '#' +
    state.index +
    (state.isPlaying ? 'P' : 'S');
  const wasPlaying = el.queueList.classList.contains('is-playing');
  if (wasPlaying !== Boolean(state.isPlaying)) el.queueList.classList.toggle('is-playing', Boolean(state.isPlaying));
  el.queueCount.textContent = `(${queue.length})`;
  el.queueBadge.textContent = String(queue.length);
  el.queueToggleBtn.setAttribute(
    'aria-label',
    queue.length
      ? `Toggle queue, ${queue.length} ${queue.length === 1 ? 'track' : 'tracks'}`
      : 'Toggle queue, empty'
  );
  if (sig === queueSig) return;
  queueSig = sig;

  el.queueList.replaceChildren();
  if (!queue.length) {
    const empty = document.createElement('div');
    empty.className = 'queue-empty-wrap';
    empty.innerHTML = QUEUE_EMPTY_HTML;
    el.queueList.append(empty);
    return;
  }

  const frag = document.createDocumentFragment();
  queue.forEach((track, i) => {
    const isCurrent = i === state.index;
    const title = track.title || 'Untitled track';
    const artist = track.artist || 'Unknown artist';

    const item = document.createElement('div');
    item.className = `queue-item${isCurrent ? ' is-current' : ''}`;
    item.dataset.trackId = track.id;
    item.dataset.testid = 'queue-item';
    item.setAttribute('role', 'listitem');
    if (isCurrent) item.setAttribute('aria-current', 'true');

    const play = document.createElement('button');
    play.type = 'button';
    play.className = 'queue-item__main';
    play.dataset.action = 'play';
    play.setAttribute('aria-label', `${isCurrent ? 'Restart' : 'Play'} ${title} by ${artist}`);

    const index = document.createElement('span');
    index.className = 'queue-item__index';
    index.setAttribute('aria-hidden', 'true');
    const num = document.createElement('span');
    num.className = 'queue-item__num';
    num.textContent = String(i + 1);
    const eq = document.createElement('span');
    eq.className = 'queue-item__eq';
    eq.innerHTML = '<i></i><i></i><i></i><i></i>';
    index.append(num, eq);

    const text = document.createElement('span');
    text.className = 'queue-item__text';
    const t = document.createElement('span');
    t.className = 'queue-item__title';
    t.textContent = title;
    const meta = document.createElement('span');
    meta.className = 'queue-item__meta';
    const a = document.createElement('span');
    a.className = 'queue-item__artist';
    a.textContent = artist;
    const h = document.createElement('span');
    h.className = 'queue-item__host';
    h.textContent = hostnameOf(track.url);
    meta.append(a, h);
    text.append(t, meta);
    play.append(index, text);

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'queue-item__remove';
    remove.dataset.action = 'remove';
    remove.setAttribute('aria-label', `Remove ${title} from queue`);
    remove.title = 'Remove from queue';
    remove.innerHTML = TRASH_SVG;

    item.append(play, remove);
    frag.append(item);
  });
  el.queueList.append(frag);
}

function updateControls(track, state) {
  const empty = !track;
  el.prevBtn.disabled = empty;
  el.nextBtn.disabled = empty;
  el.playPauseBtn.disabled = empty;
  setPlayUI(Boolean(state && state.isPlaying) && !empty);
}

function setPlayUI(playing) {
  const on = Boolean(playing);
  el.playPauseBtn.classList.toggle('is-playing', on);
  el.playPauseBtn.setAttribute('aria-label', on ? 'Pause' : 'Play');
  el.playPauseBtn.title = on ? 'Pause' : 'Play';
  el.roomOrb.dataset.playing = String(on);
  el.orbCenter.dataset.playing = String(on);
  el.stage.classList.toggle('is-playing', on);
  roomViz?.setPlaying(on);
}

/* -------------------------------------------------------------------------- */
/*  Progress & volume                                                         */
/* -------------------------------------------------------------------------- */

function renderProgress(time) {
  const t = Math.max(0, Number.isFinite(time) ? time : 0);
  el.timeCurrent.textContent = fmtTime(t);
  el.seekSlider.disabled = !currentTrackId || isLive || !(duration > 0);

  if (isLive) {
    el.timeDuration.textContent = 'LIVE';
    el.timeDuration.classList.add('is-live');
    el.seekSlider.value = '0';
    setSliderFill(el.seekSlider, 0);
    roomViz?.setProgress(0);
    return;
  }

  el.timeDuration.classList.remove('is-live');
  el.timeDuration.textContent = duration > 0 ? fmtTime(duration) : '0:00';

  if (duration > 0) {
    const v = Math.min(duration, t);
    el.seekSlider.max = String(duration);
    if (!seeking) el.seekSlider.value = String(v);
    setSliderFill(el.seekSlider, v / duration);
    if (!seeking) roomViz?.setProgress(v / duration);
  } else {
    el.seekSlider.max = '100';
    el.seekSlider.value = '0';
    setSliderFill(el.seekSlider, 0);
    roomViz?.setProgress(0);
  }
}

function commitSeek(value) {
  if (!session) return;
  const max = Number(el.seekSlider.max) || 0;
  let v = Number(value);
  if (!Number.isFinite(v)) return;
  v = clamp(v, 0, max > 0 ? max : v);
  seeking = false;

  const now = Date.now();
  if (Math.abs(v - lastSeek.value) < 0.02 && now - lastSeek.at < 220) {
    renderProgress(v);
    return;
  }
  lastSeek = { value: v, at: now };
  seekCommitAt = now;
  lastTime = v;
  renderProgress(v);
  session.seek(v);
}

function applyVolume(persist = true) {
  const effective = muted ? 0 : volume;
  if (engine) engine.setVolume(effective);

  const shown = muted ? 0 : volume;
  el.volumeSlider.value = String(shown);
  setSliderFill(el.volumeSlider, shown);

  const silent = shown <= 0.0001;
  el.muteBtn.classList.toggle('is-muted', silent);
  el.muteBtn.setAttribute('aria-pressed', String(silent));
  el.muteBtn.setAttribute('aria-label', silent ? 'Unmute' : 'Mute');
  el.muteBtn.title = silent ? 'Unmute' : 'Mute';

  if (persist) {
    saveSetting(STORE.volume, String(volume));
    saveSetting(STORE.muted, muted ? '1' : '0');
  }
}

/* -------------------------------------------------------------------------- */
/*  AudioEngine wiring                                                        */
/* -------------------------------------------------------------------------- */

function ensureEngine() {
  if (engine) return engine;
  engine = new AudioEngine(el.audio, {
    onPlay: () => {
      if (session) session.play(engine.currentTime);
    },
    onPause: () => {
      if (session) session.pause(engine.currentTime);
    },
    onSeek: (seconds) => {
      if (session) session.seek(seconds);
    },
    onNext: () => {
      if (session) session.next();
    },
    onPrev: () => {
      if (session) session.prev();
    },
  });

  engine.addEventListener('time', handleEngineTime);
  engine.addEventListener('meta', handleEngineMeta);
  engine.addEventListener('playing', handleEnginePlaying);
  engine.addEventListener('paused', handleEnginePaused);
  engine.addEventListener('ended', handleEngineEnded);
  engine.addEventListener('error', handleEngineError);
  engine.addEventListener('blocked', handleEngineBlocked);

  engine.setVolume(muted ? 0 : volume);

  // Keep this device (leader included) on the shared room clock while a track is playing.
  if (!reconcileTimer) {
    reconcileTimer = setInterval(() => {
      if (!engine || !session || !currentState || !currentState.isPlaying) return;
      if (seeking) return; // user is dragging the seek bar; commitSeek owns the position
      engine.reconcile();
    }, RECONCILE_INTERVAL_MS);
  }
  return engine;
}

function handleEngineTime(e) {
  const detail = e.detail || {};
  if (seeking) return;
  if (Date.now() - seekCommitAt < 180) return; // let the seek land before trusting audio time
  if (detail.live && !isLive) isLive = true;
  if (typeof detail.time === 'number' && Number.isFinite(detail.time)) {
    lastTime = detail.time;
    renderProgress(detail.time);
  }
}

function handleEngineMeta(e) {
  const detail = e.detail || {};
  const track = detail.track;
  if (!track) {
    if (!currentTrackId) {
      duration = 0;
      isLive = false;
      renderProgress(0);
    }
    return;
  }
  if (currentTrackId && track.id !== currentTrackId) return; // stale load

  isLive = !!detail.live;
  duration = !isLive && Number.isFinite(detail.duration) && detail.duration > 0 ? detail.duration : 0;
  const t = engine ? engine.currentTime : lastTime;
  renderProgress(seeking ? lastTime : t);
}

function handleEnginePlaying() {
  hideBlockedOverlay();
  if (currentState && currentTrackId) setPlayUI(true);
}

function handleEnginePaused() {
  setPlayUI(false);
}

function handleEngineEnded() {
  if (!session) return;
  if (currentState && currentState.isPlaying && currentTrackId) session.next();
}

function handleEngineError(e) {
  const now = Date.now();
  if (now - errorToastAt < 1500) return;
  errorToastAt = now;
  const msg = (e.detail && e.detail.message) || 'This track could not be loaded.';
  toast(`Playback issue: ${msg}`, 'error', 5200);
}

function handleEngineBlocked() {
  showBlockedOverlay();
}

/* -------------------------------------------------------------------------- */
/*  Session events                                                            */
/* -------------------------------------------------------------------------- */

function attachSession(sess) {
  sess.addEventListener('state', handleSessionState);
  sess.addEventListener('peers', handleSessionPeers);
  sess.addEventListener('status', handleSessionStatus);
  sess.addEventListener('decrypt-error', handleSessionDecryptError);
  sess.addEventListener('error', handleSessionError);
}

function detachSession(sess) {
  sess.removeEventListener('state', handleSessionState);
  sess.removeEventListener('peers', handleSessionPeers);
  sess.removeEventListener('status', handleSessionStatus);
  sess.removeEventListener('decrypt-error', handleSessionDecryptError);
  sess.removeEventListener('error', handleSessionError);
}

function handleSessionState(e) {
  if (e.currentTarget !== session) return; // pre-room events are applied on entry
  applyState(e.detail || {});
}

function handleSessionPeers(e) {
  if (e.currentTarget !== session) return;
  renderPeers(e.detail && e.detail.peers);
}

function handleSessionStatus(e) {
  const sess = e.currentTarget;
  if (sess !== session) return;
  const detail = e.detail || {};
  setStatus(detail.status, detail.brokerUrl);
}

function handleSessionDecryptError(e) {
  if (e.currentTarget !== session) return;
  const now = Date.now();
  if (now - decryptWarnAt < 2500) return;
  decryptWarnAt = now;
  toast("Couldn't decrypt a peer's message — check the room password", 'warn', 4600);
}

function handleSessionError(e) {
  const sess = e.currentTarget;
  if (sess !== session && sess !== pendingSess) return;
  const detail = e.detail || {};
  const msg = detail.message || 'The connection hit a snag.';
  if (sess === pendingSess) return; // a failed connect is reported by connectToRoom itself
  toast(`Connection issue: ${msg}`, 'error', 4600);
}

function applyState(detail) {
  if (!detail || !detail.state) return;
  const state = detail.state;
  const kind = detail.kind || 'action';
  const local = Boolean(detail.local);
  currentState = state;

  const queue = Array.isArray(state.queue) ? state.queue : [];
  const track =
    Number.isInteger(state.index) && state.index >= 0 && state.index < queue.length ? queue[state.index] : null;
  const newId = track ? track.id : null;

  if (newId !== currentTrackId) {
    currentTrackId = newId;
    duration = 0;
    isLive = false;
    seeking = false;
    el.timeDuration.textContent = '0:00';
    el.timeDuration.classList.remove('is-live');
  }

  renderNowPlaying(track, state);
  renderQueue(queue, state);
  updateControls(track, state);

  const pos = track ? Math.max(0, effectivePosition(state, Date.now())) : 0;
  if (!seeking) {
    lastTime = pos;
    renderProgress(pos);
  }

  if (engine) engine.syncTo(state, { kind, local });

  if (!state.isPlaying) hideBlockedOverlay();
}

/* -------------------------------------------------------------------------- */
/*  Room lifecycle                                                            */
/* -------------------------------------------------------------------------- */

function resetRoomUI() {
  currentState = null;
  currentTrackId = null;
  currentVisKey = '';
  queueSig = '';
  duration = 0;
  isLive = false;
  seeking = false;
  lastTime = 0;
  lastSeek = { value: -1, at: 0 };

  el.peersList.replaceChildren();
  el.peerCount.textContent = '0';
  el.queueCount.textContent = '(0)';
  el.queueBadge.textContent = '0';
  el.queueList.replaceChildren();

  renderNowPlaying(null, null);
  renderQueue([], { index: -1 });
  updateControls(null, null);

  el.timeCurrent.textContent = '0:00';
  el.timeDuration.textContent = '0:00';
  el.timeDuration.classList.remove('is-live');
  el.seekSlider.max = '100';
  el.seekSlider.value = '0';
  el.seekSlider.disabled = true;
  setSliderFill(el.seekSlider, 0);

  roomViz?.setTrackKey('idle');
  roomViz?.setProgress(0);
}

function updateInviteParam(code) {
  try {
    const url = new URL(location.href);
    if (code) url.searchParams.set('room', code);
    else url.searchParams.delete('room');
    history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  } catch {
    /* history may be unavailable on file:// */
  }
}

function enterRoom() {
  pendingSess = null;
  el.onboardingView.hidden = true;
  el.roomView.hidden = false;
  document.body.classList.add('in-room');

  onboardingViz?.stop();
  resetRoomUI();
  el.roomCode.textContent = roomKey;

  const eng = ensureEngine();
  eng.setVolume(muted ? 0 : volume);

  syncQueueForViewport();
  roomViz?.start();

  renderPeers((session && session.peers) || []);
  setStatus('online');
  if (session && session.state) {
    applyState({ state: session.state, local: false, kind: 'init' });
  }
  try {
    window.scrollTo(0, 0);
  } catch {
    /* ignore */
  }
}

function leaveRoom() {
  if (connecting) {
    connectAttempt++;
    connecting = false;
    connectingMode = null;
    setConnectingUI(null);
  }
  hideBlockedOverlay();
  closeTrackModal(true);

  const s = session;
  session = null;
  pendingSess = null;
  if (s) {
    detachSession(s);
    try {
      s.disconnect();
    } catch {
      /* ignore */
    }
  }
  if (engine) engine.stop();

  roomViz?.stop();
  resetRoomUI();

  el.roomView.hidden = true;
  el.roomView.classList.remove('room--queue-open', 'room--queue-collapsed');
  clearTimeout(backdropTimer);
  el.queueBackdrop.hidden = true;
  el.queueBackdrop.classList.remove('is-visible');
  document.body.classList.remove('drawer-open', 'modal-open', 'in-room');

  el.onboardingView.hidden = false;
  document.title = DEFAULT_DOC_TITLE;

  // Keep the code handy in the field; the password is never persisted.
  if (roomKey) {
    el.roomIdInput.value = roomKey;
    roomCodeAuto = false;
    saveSetting(STORE.code, roomKey);
  }
  updateInviteParam('');

  el.authTitle.textContent = 'Start a wave';
  el.authSub.textContent = 'Create a new room or join one with a code and password.';
  clearAuthErrors();
  setConnectingUI(null);

  onboardingViz?.start();
  try {
    window.scrollTo(0, 0);
  } catch {
    /* ignore */
  }
}

async function connectToRoom({ mode, roomId, password, nickname }) {
  connecting = true;
  connectingMode = mode;
  const attempt = ++connectAttempt;
  setConnectingUI(mode);

  let sess;
  try {
    sess = new RoomSession({ roomId, password, nickname });
  } catch {
    connecting = false;
    connectingMode = null;
    setConnectingUI(null);
    showFormError('Could not start the room session. Please try again.');
    return;
  }

  pendingSess = sess;
  attachSession(sess);

  try {
    await sess.connect();
  } catch {
    if (pendingSess === sess) pendingSess = null;
    detachSession(sess);
    try {
      sess.disconnect();
    } catch {
      /* ignore */
    }
    if (attempt !== connectAttempt) return;
    connecting = false;
    connectingMode = null;
    setConnectingUI(null);
    const msg = "Couldn't reach the encrypted relay. Check your connection and try again.";
    showFormError(msg);
    toast(msg, 'error', 4800);
    return;
  }

  if (attempt !== connectAttempt || pendingSess !== sess) {
    detachSession(sess);
    try {
      sess.disconnect();
    } catch {
      /* ignore */
    }
    return;
  }

  connecting = false;
  connectingMode = null;
  setConnectingUI(null);

  session = sess;
  sessionNickname = nickname;
  try {
    roomKey = normalizeRoomId(roomId);
  } catch {
    roomKey = roomId;
  }
  el.roomIdInput.value = roomKey;
  roomCodeAuto = false;
  saveSetting(STORE.nick, nickname);
  saveSetting(STORE.code, roomKey);
  updateInviteParam(roomKey);
  enterRoom();
}

/* -------------------------------------------------------------------------- */
/*  Onboarding form                                                           */
/* -------------------------------------------------------------------------- */

function readForm() {
  const nickname = (el.nicknameInput.value || '').trim().slice(0, 24) || 'Guest';
  const password = el.passwordInput.value || '';
  return { nickname, password };
}

async function handleCreate() {
  if (connecting) return;
  clearAuthErrors();
  const { nickname, password } = readForm();
  const rawRoom = el.roomIdInput.value.trim();

  let roomId;
  if (!rawRoom || roomCodeAuto) {
    roomId = makeRoomCode();
    el.roomIdInput.value = roomId;
    roomCodeAuto = true;
  } else {
    roomId = sanitizeRoomInput(rawRoom);
  }

  let ok = true;
  let firstInvalid = null;
  if (!validateRoomId(roomId)) {
    setFieldError(
      el.roomIdInput,
      el.roomError,
      'Room codes are 4–32 characters: letters, numbers, dashes or underscores.'
    );
    ok = false;
    firstInvalid = el.roomIdInput;
  }
  if (password.length < 4) {
    setFieldError(el.passwordInput, el.passwordError, 'Use at least 4 characters so the room key has some muscle.');
    ok = false;
    firstInvalid = firstInvalid || el.passwordInput;
  }
  if (!ok) {
    if (firstInvalid) firstInvalid.focus();
    return;
  }
  await connectToRoom({ mode: 'create', roomId, password, nickname });
}

async function handleJoin(event) {
  if (event) event.preventDefault();
  if (connecting) return;
  clearAuthErrors();
  const { nickname, password } = readForm();
  const roomId = sanitizeRoomInput(el.roomIdInput.value);

  let ok = true;
  let firstInvalid = null;
  if (!roomId) {
    setFieldError(
      el.roomIdInput,
      el.roomError,
      'Enter a room code to join — or hit “Create room” to start a new one.'
    );
    ok = false;
    firstInvalid = el.roomIdInput;
  } else if (!validateRoomId(roomId)) {
    setFieldError(
      el.roomIdInput,
      el.roomError,
      'That doesn’t look like a room code. Use 4–32 letters, numbers, dashes or underscores.'
    );
    ok = false;
    firstInvalid = el.roomIdInput;
  }
  if (password.length < 4) {
    setFieldError(el.passwordInput, el.passwordError, 'The room password needs at least 4 characters.');
    ok = false;
    firstInvalid = firstInvalid || el.passwordInput;
  }
  if (!ok) {
    if (firstInvalid) firstInvalid.focus();
    return;
  }
  await connectToRoom({ mode: 'join', roomId, password, nickname });
}

function initOnboarding() {
  const savedNick = readSetting(STORE.nick) || '';
  const savedCode = readSetting(STORE.code) || '';
  if (savedNick) el.nicknameInput.value = savedNick.slice(0, 24);

  let invited = '';
  try {
    invited = new URLSearchParams(location.search).get('room') || '';
  } catch {
    invited = '';
  }
  const cleanInvite = sanitizeRoomInput(invited);

  if (cleanInvite) {
    el.roomIdInput.value = cleanInvite;
    roomCodeAuto = false;
    el.authTitle.textContent = 'You’re invited to a wave';
    el.authSub.textContent = 'Type the room password you were given to join. No account needed.';
    requestAnimationFrame(() => {
      try {
        el.passwordInput.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
    });
  } else if (savedCode) {
    el.roomIdInput.value = sanitizeRoomInput(savedCode);
    roomCodeAuto = false;
  }
}

/* -------------------------------------------------------------------------- */
/*  Room actions                                                              */
/* -------------------------------------------------------------------------- */

async function copyInvite() {
  if (!roomKey) return;
  const link = `${location.origin}${location.pathname}?room=${encodeURIComponent(roomKey)}`;
  let ok = false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(link);
      ok = true;
    }
  } catch {
    ok = false;
  }
  if (!ok) {
    try {
      const ta = document.createElement('textarea');
      ta.value = link;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '0';
      ta.style.left = '0';
      ta.style.opacity = '0';
      document.body.append(ta);
      ta.select();
      ok = document.execCommand('copy');
      ta.remove();
    } catch {
      ok = false;
    }
  }
  if (ok) toast('Invite link copied — share the password separately', 'success');
  else toast('Couldn’t copy automatically — copy the room code instead', 'warn');
}

function addDemoTrack() {
  if (!session) return;
  const queue = (currentState && currentState.queue) || [];
  const existing = queue.find((t) => t.url === DEMO_URL);
  if (existing) {
    session.playTrack(existing.id);
    toast('Playing the demo — “Neon Tide” by Wave Sync Demo', 'info');
    return;
  }
  const added = session.addTrack({ ...DEMO_TRACK });
  const id = (added && added.id) || (session.state && session.state.queue.slice(-1)[0]?.id);
  if (id) session.playTrack(id);
  toast('Demo track added — now playing “Neon Tide”', 'success');
}

function handleQueueClick(event) {
  const btn = event.target.closest('[data-action]');
  if (!btn || !session) return;
  const item = btn.closest('.queue-item');
  const id = item && item.dataset.trackId;
  if (!id) return;
  if (btn.dataset.action === 'play') {
    session.playTrack(id);
    if (isMobileViewport()) closeQueueDrawer();
  } else if (btn.dataset.action === 'remove') {
    session.removeTrack(id);
  }
}

function handleTrackSubmit(event) {
  event.preventDefault();
  if (!session) return;
  const url = el.trackUrlInput.value.trim();
  const title = el.trackTitleInput.value.trim();
  const artist = el.trackArtistInput.value.trim();

  if (!isValidTrackUrl(url)) {
    setFieldError(
      el.trackUrlInput,
      el.trackUrlError,
      url
        ? 'Enter a valid http(s) URL — e.g. https://example.com/song.mp3'
        : 'Paste a direct audio URL to add a track.'
    );
    el.trackUrlInput.focus();
    return;
  }
  clearTrackErrors();
  session.addTrack({
    title: title || deriveTitle(url),
    artist: artist || 'Unknown artist',
    url,
  });
  closeTrackModal();
  toast('Added to queue', 'success');
}

/* -------------------------------------------------------------------------- */
/*  Sliders                                                                   */
/* -------------------------------------------------------------------------- */

function bindSliders() {
  el.seekSlider.addEventListener('input', () => {
    const max = Number(el.seekSlider.max) || 0;
    if (el.seekSlider.disabled || !(max > 0)) return;
    const v = Number(el.seekSlider.value);
    if (!Number.isFinite(v)) return;
    seeking = true;
    el.timeCurrent.textContent = fmtTime(v);
    setSliderFill(el.seekSlider, v / max);
    roomViz?.setProgress(v / max);
  });

  el.seekSlider.addEventListener('change', () => {
    if (el.seekSlider.disabled) return;
    commitSeek(el.seekSlider.value);
  });

  const endScrub = () => {
    if (seeking && !el.seekSlider.disabled) commitSeek(el.seekSlider.value);
  };
  el.seekSlider.addEventListener('pointerup', endScrub);
  el.seekSlider.addEventListener('pointercancel', endScrub);
  el.seekSlider.addEventListener('touchend', endScrub, { passive: true });

  el.seekSlider.addEventListener('keydown', (e) => {
    if (el.seekSlider.disabled) return;
    const max = Number(el.seekSlider.max) || 0;
    if (!(max > 0)) return;
    let delta = 0;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') delta = -5;
    else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') delta = 5;
    else if (e.key === 'PageDown') delta = -15;
    else if (e.key === 'PageUp') delta = 15;
    if (!delta) return;
    e.preventDefault();
    const step = e.shiftKey ? delta * 3 : delta;
    const base = Number(el.seekSlider.value) || 0;
    const v = clamp(base + step, 0, max);
    seeking = false;
    el.seekSlider.value = String(v);
    commitSeek(v);
  });

  el.volumeSlider.addEventListener('input', () => {
    const v = Number(el.volumeSlider.value);
    if (!Number.isFinite(v)) return;
    volume = clamp(v, 0, 1);
    muted = volume <= 0.0001;
    applyVolume();
  });

  el.muteBtn.addEventListener('click', () => {
    if (muted || volume <= 0.001) {
      muted = false;
      if (volume <= 0.001) volume = DEFAULT_VOLUME;
    } else {
      muted = true;
    }
    applyVolume();
  });

  setSliderFill(el.volumeSlider, muted ? 0 : volume);
}

/* -------------------------------------------------------------------------- */
/*  Event wiring                                                              */
/* -------------------------------------------------------------------------- */

function onKeydown(event) {
  if (event.key === 'Escape') {
    if (modalOpen) {
      event.preventDefault();
      closeTrackModal();
      return;
    }
    if (!el.roomView.hidden && isMobileViewport() && el.roomView.classList.contains('room--queue-open')) {
      event.preventDefault();
      closeQueueDrawer();
      return;
    }
    return;
  }

  // Space toggles playback inside a room (unless typing / focused on a control).
  if (event.code !== 'Space' || event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
  if (el.roomView.hidden || modalOpen || !el.blockedOverlay.hidden) return;
  const target = event.target;
  const tag = target && target.tagName ? target.tagName.toLowerCase() : '';
  if (['input', 'textarea', 'select', 'button', 'a', 'summary', 'audio', 'video'].includes(tag)) return;
  if (target && target.isContentEditable) return;
  event.preventDefault();
  el.playPauseBtn.click();
}

function bindEvents() {
  /* ---- onboarding ---- */
  el.authForm.addEventListener('submit', handleJoin);
  el.createBtn.addEventListener('click', handleCreate);

  el.roomIdInput.addEventListener('input', () => {
    const clean = sanitizeRoomInput(el.roomIdInput.value);
    if (clean !== el.roomIdInput.value) el.roomIdInput.value = clean;
    roomCodeAuto = false;
    setFieldError(el.roomIdInput, el.roomError, '');
    el.formError.hidden = true;
  });

  el.passwordInput.addEventListener('input', () => {
    if (el.passwordInput.value.length >= 4) setFieldError(el.passwordInput, el.passwordError, '');
    el.formError.hidden = true;
  });

  el.nicknameInput.addEventListener('input', () => {
    el.formError.hidden = true;
  });

  el.passwordToggle.addEventListener('click', () => {
    const show = el.passwordInput.type === 'password';
    el.passwordInput.type = show ? 'text' : 'password';
    el.passwordToggle.setAttribute('aria-pressed', String(show));
    el.passwordToggle.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
    el.passwordToggle.title = show ? 'Hide password' : 'Show password';
    try {
      el.passwordInput.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  });

  /* ---- top bar ---- */
  el.copyInviteBtn.addEventListener('click', copyInvite);
  el.leaveBtn.addEventListener('click', leaveRoom);
  el.roomBrand.addEventListener('click', (e) => {
    e.preventDefault();
    leaveRoom();
  });

  el.queueToggleBtn.addEventListener('click', () => {
    if (isMobileViewport()) {
      if (el.roomView.classList.contains('room--queue-open')) closeQueueDrawer();
      else openQueueDrawer();
    } else {
      const collapsed = el.roomView.classList.toggle('room--queue-collapsed');
      el.queueToggleBtn.setAttribute('aria-expanded', String(!collapsed));
    }
  });
  el.queueCloseBtn.addEventListener('click', closeQueuePanel);
  el.queueBackdrop.addEventListener('click', () => closeQueueDrawer());

  if (mobileQuery.addEventListener) mobileQuery.addEventListener('change', syncQueueForViewport);
  else if (mobileQuery.addListener) mobileQuery.addListener(syncQueueForViewport);

  /* ---- transport ---- */
  el.playPauseBtn.addEventListener('click', () => {
    if (!session || !engine || !currentTrackId) return;
    if (currentState && currentState.isPlaying) session.pause(engine.currentTime);
    else session.play(engine.currentTime);
  });
  el.prevBtn.addEventListener('click', () => {
    if (session && currentTrackId) session.prev();
  });
  el.nextBtn.addEventListener('click', () => {
    if (session && currentTrackId) session.next();
  });

  /* ---- queue + modals ---- */
  el.queueList.addEventListener('click', handleQueueClick);
  el.addTrackBtn.addEventListener('click', openTrackModal);
  el.emptyAddBtn.addEventListener('click', openTrackModal);
  el.heroDemoBtn.addEventListener('click', addDemoTrack);
  el.panelDemoBtn.addEventListener('click', addDemoTrack);

  el.trackModal.addEventListener('click', (e) => {
    if (e.target.closest('[data-close-modal]')) closeTrackModal();
  });
  el.trackForm.addEventListener('submit', handleTrackSubmit);
  el.trackUrlInput.addEventListener('input', () => {
    if (el.trackUrlInput.getAttribute('aria-invalid') === 'true') clearTrackErrors();
  });
  el.trackModal.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    const focusables = Array.from(
      el.trackModal.querySelectorAll(
        'button:not([disabled]), input:not([disabled]), [href], select, textarea, [tabindex]:not([tabindex="-1"])'
      )
    ).filter((n) => n.offsetParent !== null);
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  });

  /* ---- blocked autoplay overlay ---- */
  el.blockedResumeBtn.addEventListener('click', async () => {
    hideBlockedOverlay();
    if (!engine) return;
    try {
      await engine.resume();
    } catch {
      /* 'blocked' will re-open the overlay if needed */
    }
  });
  el.blockedDismissBtn.addEventListener('click', () => {
    hideBlockedOverlay();
    if (session && engine && currentState && currentState.isPlaying) session.pause(engine.currentTime);
  });

  /* ---- global ---- */
  document.addEventListener('keydown', onKeydown);
  window.addEventListener('pagehide', () => {
    if (session) {
      try {
        session.disconnect();
      } catch {
        /* ignore */
      }
    }
  });

  bindSliders();
}

/* -------------------------------------------------------------------------- */
/*  Boot                                                                      */
/* -------------------------------------------------------------------------- */

function init() {
  roomViz = new WaveVisualizer(el.roomCanvas);
  roomViz.setTrackKey('idle');
  onboardingViz = new WaveVisualizer(el.onboardingCanvas);
  onboardingViz.setTrackKey('onboarding');
  onboardingViz.start();

  const storedVol = parseFloat(readSetting(STORE.volume));
  volume = Number.isFinite(storedVol) ? clamp(storedVol, 0, 1) : DEFAULT_VOLUME;
  muted = readSetting(STORE.muted) === '1';
  applyVolume(false);

  initOnboarding();
  bindEvents();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
else init();
