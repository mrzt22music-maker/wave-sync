/**
 * WaveVisualizer — circular neon wave orb rendered with Canvas 2D.
 *
 * Purely synthetic: it reacts to playing state, progress and a per-track seed.
 * (No Web Audio analyser here on purpose — see the comment in player.js about
 * non-CORS streams.)
 *
 * API: new WaveVisualizer(canvas)
 *   setPlaying(bool) · setProgress(0..1) · setTrackKey(string) · start() · stop() · destroy()
 */

const TAU = Math.PI * 2;

const C = {
  magenta: [255, 61, 154],
  violet: [124, 92, 255],
  cyan: [53, 224, 255],
  orange: [255, 138, 61],
  warm: [255, 214, 190],
};

const CONIC_STOPS = [
  [0.0, C.magenta],
  [0.2, C.violet],
  [0.4, C.cyan],
  [0.54, C.cyan],
  [0.65, C.warm],
  [0.76, C.orange],
  [0.89, C.magenta],
  [1.0, C.magenta],
];

const STAR_COLORS = [C.cyan, C.warm, C.magenta, C.violet, C.orange];

const RINGS = [
  { base: 0.8, amp: 0.026, k: 3, k2: 5, s1: 0.85, s2: -0.55, lw: 1.7, alpha: 0.62 },
  { base: 0.88, amp: 0.032, k: 2, k2: 7, s1: -0.7, s2: 0.5, lw: 1.35, alpha: 0.46 },
  { base: 0.96, amp: 0.02, k: 4, k2: 3, s1: 0.55, s2: -0.9, lw: 1.15, alpha: 0.34 },
];

function rgba(c, a) {
  return `rgba(${c[0]},${c[1]},${c[2]},${a})`;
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

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class WaveVisualizer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas ? canvas.getContext('2d') : null;

    this.w = 0;
    this.h = 0;
    this.dpr = 1;
    this._running = false;
    this._destroyed = false;
    this._raf = 0;
    this._last = 0;

    this.time = 0;
    this._phase = 0;
    this._playing = false;
    this._reduced = false;
    this._energy = 0.14;
    this._progress = 0;
    this._shownProgress = 0;
    this._seed = 1;

    this._harm = [0, 1, 2, 3, 4, 5, 6, 7];
    this._ringPhases = [0, 2, 4];
    this._stars = [];

    this._frame = this._frame.bind(this);
    this._onVisibility = this._onVisibility.bind(this);
    this._onResize = () => this._measure();
    this._onMotionChange = () => this._readMotionPreference();

    this._motionQuery =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;
    this._readMotionPreference();

    if (this.ctx) {
      this.setTrackKey('wavesync');
      this._measure();
      if (typeof ResizeObserver === 'function' && this.canvas) {
        this._ro = new ResizeObserver(() => this._measure());
        this._ro.observe(this.canvas);
      }
      if (typeof window !== 'undefined') {
        window.addEventListener('resize', this._onResize, { passive: true });
        document.addEventListener('visibilitychange', this._onVisibility);
      }
      if (this._motionQuery) {
        if (this._motionQuery.addEventListener) this._motionQuery.addEventListener('change', this._onMotionChange);
        else if (this._motionQuery.addListener) this._motionQuery.addListener(this._onMotionChange);
      }
    }
  }

  /* ------------------------------- public API ------------------------------ */

  setPlaying(playing) {
    this._playing = !!playing;
  }

  setProgress(progress) {
    const p = Number(progress);
    this._progress = Number.isFinite(p) ? Math.min(1, Math.max(0, p)) : 0;
  }

  setTrackKey(key) {
    const k = String(key ?? '');
    if (k === this._trackKey) return;
    this._trackKey = k;
    const seed = hashString(k || 'wavesync');
    this._seed = seed;
    const rnd = mulberry32(seed);
    this._phase = rnd() * 8;
    this._harm = Array.from({ length: 8 }, () => rnd() * TAU);
    this._ringPhases = [rnd() * TAU, rnd() * TAU, rnd() * TAU];
    const count = 46;
    this._stars = Array.from({ length: count }, () => ({
      a: rnd() * TAU,
      d: 0.6 + rnd() * 0.48,
      size: 0.55 + rnd() * 1.55,
      speed: 0.02 + rnd() * 0.075,
      ph: rnd() * TAU,
      tw: 0.7 + rnd() * 2.1,
      color: STAR_COLORS[Math.floor(rnd() * STAR_COLORS.length)],
    }));
  }

  start() {
    if (!this.ctx || this._destroyed) return;
    this._running = true;
    this._measure();
    if (this._raf || typeof requestAnimationFrame !== 'function') return;
    if (typeof document !== 'undefined' && document.hidden) return;
    this._last = 0;
    this._raf = requestAnimationFrame(this._frame);
  }

  stop() {
    this._running = false;
    if (this._raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this._raf);
    this._raf = 0;
    this._last = 0;
  }

  destroy() {
    this.stop();
    this._destroyed = true;
    if (this._ro) this._ro.disconnect();
    if (typeof window !== 'undefined') window.removeEventListener('resize', this._onResize);
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this._onVisibility);
    if (this._motionQuery) {
      if (this._motionQuery.removeEventListener) this._motionQuery.removeEventListener('change', this._onMotionChange);
      else if (this._motionQuery.removeListener) this._motionQuery.removeListener(this._onMotionChange);
    }
  }

  /* -------------------------------- internals ------------------------------- */

  _readMotionPreference() {
    this._reduced = !!(this._motionQuery && this._motionQuery.matches);
  }

  _onVisibility() {
    if (!this._running || this._destroyed) return;
    if (document.hidden) {
      if (this._raf) cancelAnimationFrame(this._raf);
      this._raf = 0;
    } else if (!this._raf && typeof requestAnimationFrame === 'function') {
      this._last = 0;
      this._raf = requestAnimationFrame(this._frame);
    }
  }

  _measure() {
    if (!this.canvas || !this.ctx) return;
    const rect = this.canvas.getBoundingClientRect();
    const w = Math.round(rect.width);
    const h = Math.round(rect.height);
    const dpr = Math.min(2, Math.max(1, (typeof window !== 'undefined' && window.devicePixelRatio) || 1));
    if (w < 2 || h < 2) {
      this.w = 0;
      this.h = 0;
      return;
    }
    const bw = Math.round(w * dpr);
    const bh = Math.round(h * dpr);
    if (this.canvas.width !== bw || this.canvas.height !== bh) {
      this.canvas.width = bw;
      this.canvas.height = bh;
    }
    this.w = w;
    this.h = h;
    this.dpr = dpr;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  _frame(now) {
    this._raf = 0;
    if (!this._running || this._destroyed) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    this._draw(now);
    if (this._running) this._raf = requestAnimationFrame(this._frame);
  }

  _conic(ctx, cx, cy, radius, offset, alpha) {
    let g;
    if (typeof ctx.createConicGradient === 'function') {
      g = ctx.createConicGradient(offset, cx, cy);
      for (let i = 0; i < CONIC_STOPS.length; i++) {
        g.addColorStop(CONIC_STOPS[i][0], rgba(CONIC_STOPS[i][1], alpha));
      }
    } else {
      g = ctx.createLinearGradient(cx - radius, cy - radius, cx + radius, cy + radius);
      for (let i = 0; i < CONIC_STOPS.length; i++) {
        g.addColorStop(CONIC_STOPS[i][0], rgba(CONIC_STOPS[i][1], alpha));
      }
    }
    return g;
  }

  _draw(now) {
    const ctx = this.ctx;
    if (!ctx) return;
    if (this.w < 2 || this.h < 2) {
      this._measure();
      if (this.w < 2 || this.h < 2) return;
    }

    if (!this._last) this._last = now;
    const dt = Math.min(0.05, Math.max(0.001, (now - this._last) / 1000));
    this._last = now;

    // Smoothly approach the target energy: full while playing, calm drift when idle.
    const targetEnergy = this._playing ? (this._reduced ? 0.58 : 1) : this._reduced ? 0.06 : 0.2;
    this._energy += (targetEnergy - this._energy) * (1 - Math.exp(-dt * (this._playing ? 3.4 : 2.1)));
    const e = this._energy;

    const speed = (this._playing ? 1 : 0.42) * (this._reduced ? 0.22 : 1);
    this.time += dt * speed;
    const t = this.time + this._phase;

    const progTarget = this._progress;
    this._shownProgress += (progTarget - this._shownProgress) * (1 - Math.exp(-dt * 8));

    const w = this.w;
    const h = this.h;
    const cx = w / 2;
    const cy = h / 2;
    const R = Math.min(w, h) / 2;
    const u = R / 230;

    ctx.clearRect(0, 0, w, h);

    /* 1. Ambient glow behind everything */
    const amb = ctx.createRadialGradient(cx, cy, R * 0.15, cx, cy, R);
    amb.addColorStop(0, `rgba(124,92,255,${0.2 + 0.16 * e})`);
    amb.addColorStop(0.48, `rgba(255,61,154,${0.05 + 0.08 * e})`);
    amb.addColorStop(0.8, 'rgba(53,224,255,0.025)');
    amb.addColorStop(1, 'rgba(6,5,13,0)');
    ctx.fillStyle = amb;
    ctx.fillRect(0, 0, w, h);

    /* 2. Drifting particles */
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    for (let i = 0; i < this._stars.length; i++) {
      const s = this._stars[i];
      const ang = s.a + t * s.speed * (0.55 + 0.7 * e);
      const d = (s.d + Math.sin(t * 0.6 + s.ph) * 0.012) * R;
      const x = cx + Math.cos(ang) * d;
      const y = cy + Math.sin(ang) * d;
      const tw = 0.5 + 0.5 * Math.sin(t * s.tw + s.ph);
      ctx.fillStyle = rgba(s.color, (0.1 + 0.55 * tw) * (0.4 + 0.6 * e));
      ctx.beginPath();
      ctx.arc(x, y, s.size * u * (0.8 + 0.35 * tw), 0, TAU);
      ctx.fill();
    }
    ctx.restore();

    /* 3. Outer wavy neon rings */
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.lineJoin = 'round';
    for (let r = 0; r < RINGS.length; r++) {
      const def = RINGS[r];
      const phase = this._ringPhases[r];
      const segs = 150;
      ctx.beginPath();
      for (let j = 0; j <= segs; j++) {
        const th = (j / segs) * TAU;
        const wob =
          Math.sin(def.k * th + t * def.s1 + phase) * 0.62 +
          Math.sin(def.k2 * th - t * def.s2 + phase * 1.37) * 0.38;
        const rr = R * (def.base + def.amp * wob * (0.4 + 0.95 * e));
        const x = cx + Math.cos(th) * rr;
        const y = cy + Math.sin(th) * rr;
        if (j === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
      const grad = this._conic(ctx, cx, cy, R, -t * 0.16 + r * 1.15, 1);
      const alpha = Math.min(0.9, def.alpha * (0.62 + 0.55 * e));
      // Soft bloom pass underneath, then crisp line.
      ctx.globalAlpha = alpha * 0.2;
      ctx.lineWidth = def.lw * u * 7;
      ctx.strokeStyle = grad;
      ctx.stroke();
      ctx.globalAlpha = alpha;
      ctx.lineWidth = def.lw * u * (0.85 + 0.3 * e);
      ctx.stroke();
    }
    ctx.restore();

    /* 4. Radial spectrum bars (synthetic reactivity) */
    const discR = R * 0.555;
    const barCount = 84;
    const inner = R * 0.588;
    const maxLen = R * 0.086;
    const barW = ((TAU * inner) / barCount) * 0.46;
    const ts = t;
    const barGrad = this._conic(ctx, cx, cy, R, t * 0.2, 1);

    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.lineCap = 'round';
    ctx.strokeStyle = barGrad;
    for (let i = 0; i < barCount; i++) {
      const th = (i / barCount) * TAU + t * 0.24;
      const synth =
        0.42 * (0.5 + 0.5 * Math.sin(i * 0.55 + ts * 4.3 + this._harm[0])) +
        0.34 * (0.5 + 0.5 * Math.sin(i * 0.23 - ts * 2.9 + this._harm[1])) +
        0.24 * (0.5 + 0.5 * Math.sin(i * 1.31 + ts * 6.6 + this._harm[2]));
      const beat = Math.pow(0.5 + 0.5 * Math.sin(ts * 5.8 + this._harm[3]), 5);
      const shape = 0.72 + 0.28 * Math.sin(th * 2 + this._harm[4]);
      const amp = 0.05 + e * (0.2 + 0.8 * synth) * shape + e * beat * 0.22;
      const len = Math.max(1.3 * u, maxLen * Math.min(1.12, amp));
      const ca = Math.cos(th);
      const sa = Math.sin(th);
      ctx.globalAlpha = 0.4 + 0.55 * Math.min(1, amp);
      ctx.lineWidth = barW * (0.7 + 0.25 * (0.5 + 0.5 * Math.sin(th * 3 + ts * 1.5)));
      ctx.beginPath();
      ctx.moveTo(cx + ca * inner, cy + sa * inner);
      ctx.lineTo(cx + ca * (inner + len), cy + sa * (inner + len));
      ctx.stroke();
    }
    ctx.restore();

    /* 5. Progress ring */
    const pr = R * 0.706;
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.lineCap = 'round';
    ctx.strokeStyle = 'rgba(255,255,255,0.09)';
    ctx.lineWidth = 2.2 * u;
    ctx.beginPath();
    ctx.arc(cx, cy, pr, 0, TAU);
    ctx.stroke();

    const shown = Math.max(0, Math.min(1, this._shownProgress));
    if (shown > 0.003) {
      const start = -Math.PI / 2;
      const end = start + TAU * shown;
      const pg = ctx.createLinearGradient(cx - pr, cy - pr, cx + pr, cy + pr);
      pg.addColorStop(0, '#35e0ff');
      pg.addColorStop(0.5, '#a78bfa');
      pg.addColorStop(1, '#ff3d9a');
      ctx.strokeStyle = pg;
      ctx.lineWidth = 3.1 * u;
      ctx.shadowColor = 'rgba(124,92,255,0.95)';
      ctx.shadowBlur = 12 * this.dpr;
      ctx.beginPath();
      ctx.arc(cx, cy, pr, start, end);
      ctx.stroke();
      ctx.shadowBlur = 0;
      ctx.shadowColor = 'transparent';

      const hx = cx + Math.cos(end) * pr;
      const hy = cy + Math.sin(end) * pr;
      const hr = 9 * u;
      const dg = ctx.createRadialGradient(hx, hy, 0, hx, hy, hr);
      dg.addColorStop(0, 'rgba(255,255,255,0.95)');
      dg.addColorStop(0.32, 'rgba(255,255,255,0.5)');
      dg.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = dg;
      ctx.beginPath();
      ctx.arc(hx, hy, hr, 0, TAU);
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(hx, hy, 2.2 * u, 0, TAU);
      ctx.fill();
    }
    ctx.restore();

    /* 6. Central dark glass disc */
    ctx.save();
    const fill = ctx.createRadialGradient(cx - discR * 0.26, cy - discR * 0.34, discR * 0.04, cx, cy, discR);
    fill.addColorStop(0, '#251a55');
    fill.addColorStop(0.36, '#150f33');
    fill.addColorStop(0.74, '#0b0719');
    fill.addColorStop(1, '#05040c');
    ctx.fillStyle = fill;
    ctx.beginPath();
    ctx.arc(cx, cy, discR - 1.4 * u, 0, TAU);
    ctx.fill();

    // Glossy highlight + inner colour bounce, clipped to the disc.
    ctx.beginPath();
    ctx.arc(cx, cy, discR - 1.4 * u, 0, TAU);
    ctx.clip();
    const hl = ctx.createRadialGradient(
      cx - discR * 0.42,
      cy - discR * 0.5,
      0,
      cx - discR * 0.42,
      cy - discR * 0.5,
      discR * 1.08
    );
    hl.addColorStop(0, `rgba(180,160,255,${0.2 + 0.1 * e})`);
    hl.addColorStop(0.5, 'rgba(120,100,255,0.05)');
    hl.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = hl;
    ctx.fillRect(cx - discR, cy - discR, discR * 2, discR * 2);

    const bl = ctx.createRadialGradient(
      cx + discR * 0.12,
      cy + discR * 0.74,
      0,
      cx + discR * 0.12,
      cy + discR * 0.74,
      discR * 0.95
    );
    bl.addColorStop(0, `rgba(255,61,154,${0.15 + 0.11 * e})`);
    bl.addColorStop(1, 'rgba(255,61,154,0)');
    ctx.fillStyle = bl;
    ctx.fillRect(cx - discR, cy - discR, discR * 2, discR * 2);

    const bl2 = ctx.createRadialGradient(
      cx - discR * 0.72,
      cy + discR * 0.24,
      0,
      cx - discR * 0.72,
      cy + discR * 0.24,
      discR * 0.8
    );
    bl2.addColorStop(0, `rgba(53,224,255,${0.08 + 0.08 * e})`);
    bl2.addColorStop(1, 'rgba(53,224,255,0)');
    ctx.fillStyle = bl2;
    ctx.fillRect(cx - discR, cy - discR, discR * 2, discR * 2);

    // Inner glass contour
    ctx.strokeStyle = 'rgba(255,255,255,0.055)';
    ctx.lineWidth = 1 * u;
    ctx.beginPath();
    ctx.arc(cx, cy, discR * 0.84, 0, TAU);
    ctx.stroke();
    ctx.restore();

    // Rim bloom + crisp neon rim
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    const rimGrad = this._conic(ctx, cx, cy, R, -t * 0.1, 1);
    ctx.strokeStyle = rimGrad;
    ctx.beginPath();
    ctx.arc(cx, cy, discR - 1 * u, 0, TAU);
    ctx.globalAlpha = 0.14 + 0.08 * e;
    ctx.lineWidth = 12 * u;
    ctx.stroke();
    ctx.globalAlpha = 0.28 + 0.12 * e;
    ctx.lineWidth = 5.5 * u;
    ctx.stroke();
    ctx.globalAlpha = 0.92;
    ctx.lineWidth = 1.9 * u;
    ctx.stroke();
    ctx.restore();
  }
}

export default WaveVisualizer;
