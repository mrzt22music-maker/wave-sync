# Wave Sync

**One wave. Every device.** An end-to-end encrypted, real-time synchronized web player with a circular neon visualizer and background media controls.

> Inspired by the mood of circular music visualizers (like Yandex My Wave). Original branding, design and code — not affiliated with or endorsed by Yandex.

**Live app:** https://mrzt22music-maker.github.io/wave-sync/ — create a room, then share the invite link (`?room=CODE`) and the password separately.

---

## Features

- **Encrypted rooms** — create or join with a room code + password. The password never leaves your device.
- **Real-time sync** — play, pause, seek, next/previous, queue changes and track selection are mirrored to everyone in the room in well under a second. Any participant can control playback.
- **Works with any direct audio URL** — MP3, AAC, OGG, or a continuous stream URL. Playlist queue with titles and artists.
- **Circular wave visualizer** — canvas-rendered neon rings and radial waves that react to playback state and progress.
- **Background playback & lock-screen controls** — Media Session API metadata and handlers (play, pause, seek, next, previous). See [limitations](#known-limitations).
- **Zero-maintenance backend** — no server to deploy: encrypted payloads travel as signed, ephemeral ([NIP-01](https://github.com/nostr-protocol/nips/blob/master/01.md) kind `20001`) events over five public Nostr relays (WSS). Relays broadcast the events but do not store them. No API keys or accounts are baked in.
- **Responsive, dark neon UI** — desktop side queue, mobile slide-over queue, keyboard-accessible controls, reduced-motion support.
- **Bundled demo track** — try it without sourcing your own audio.

## How it works

```
 Device A                      Public Nostr relays (WSS)                      Device B
┌──────────────────────┐    kind 20001, tag ["t","wavesync/v1/<hash>"]   ┌──────────────────────┐
│ UI  ◄──► RoomSession │  ──────►   only ciphertext + opaque tag   ──────► │ RoomSession ◄──► UI  │
│          │           │            (ephemeral, never stored)             │          │           │
│  PBKDF2 + AES-256-GCM│  ◄──────   encrypted state / presence   ────────  │  AES-256-GCM decrypt │
│          ▼           │            signed with a throwaway key           │          ▼           │
│  AudioEngine + canvas│                                                   │  AudioEngine + canvas│
└──────────────────────┘                                                   └──────────────────────┘
```

- `src/crypto.js` — PBKDF2-SHA256 (210,000 iterations) derives an AES-256-GCM key from the password; every message gets a fresh 96-bit IV; the normalized room code is bound as additional authenticated data (AAD).
- `src/relay-client.js` — multi-relay Nostr transport: connects to all configured relays in parallel, subscribes with one `REQ` filter (`kinds: [20001]`, `#t: [topic]`), publishes a signed event to every ready relay, resolves on the first NIP-20 `OK true`, deduplicates events by id, and reconnects per relay with exponential backoff.
- `src/sync.js` — encrypted pub/sub layer on top of `RelayClient`: derive key → hash the room into a topic → encrypt/decrypt envelopes, serialized decryption, status events (`connecting` / `online` / `reconnecting` / `offline`), and a `bye` on leave.
- `src/protocol.js` — protocol constants, default relay list (`RELAY_URLS`), room codes, state shape and validation, `effectivePosition()`.
- `src/session.js` — room state machine: leader election (oldest present peer), presence heartbeats, state revision ordering, periodic playback heartbeats, queue operations.
- `src/player.js` — `AudioEngine` wrapper + Media Session integration + drift-corrected `syncTo(state)` and `reconcile()`.
- `src/visualizer.js` — synthetic canvas visualizer (see why below).
- `src/main.js`, `index.html`, `src/style.css` — UI and glue.

### Transport: public Nostr relays

The app ships with this ordered relay list (`DEFAULT_RELAY_URLS` in `src/protocol.js`):

```
wss://nos.lol  wss://relay.nostr.net  wss://relay.nostr.com  wss://relay.snort.social  wss://nostr.mom
```

Why relays? The browser needs a free, zero-maintenance, WSS pub/sub channel. Public MQTT-over-WSS brokers turned out to be unreliable for browser clients from real networks, while public Nostr relays are an open, permissionless WebSocket pub/sub layer with no signup or API key.

Wire format (no Nostr wallet, identity or signing UX is involved — the key is an implementation detail of the transport):

- Each client session generates a random Nostr keypair in memory (`nostr-tools/pure`). Events are signed as kind `20001` (**ephemeral**: relays broadcast them to current subscribers but are not supposed to store them; `ephemeral: will not be stored`).
- One tag carries the topic: `["t", "wavesync/v1/" + base64url(SHA-256("wavesync:room:" + roomId))]`. Relays index subscriptions by this tag. The event `content` is the same AES-GCM token described below.
- Subscriptions use `["REQ", subId, { kinds: [20001], "#t": [topic] }]`. A relay counts as ready on `EOSE` (or after a short fallback timer if a relay accepts a `REQ` without sending `EOSE`).
- Publishing sends the event to every ready relay and resolves as soon as **one** relay answers `["OK", eventId, true, ...]`; it fails only when all ready relays reject, time out, or close. Own-pubkey echoes and duplicate event ids are dropped.
- Known relays can be replaced at build time with a comma-separated list: `VITE_RELAY_URLS="wss://relay.example,wss://relay2.example" npm run build`.

### Sync model

State is a small snapshot: `{ queue, index, isPlaying, position, positionAt, rev, origin }`.

- Every control action (play, pause, seek, next, previous, add/remove/play track) bumps `rev`, stamps `origin`, and broadcasts the snapshot encrypted.
- The peer with the smallest `(joinedAt, id)` among recently seen peers is the **leader**. The leader re-broadcasts the snapshot every 2 s while playing (5 s while paused) so late joiners and drifting devices converge. Leadership automatically moves on if the leader disappears (presence TTL 10 s).
- Ties at the same revision resolve deterministically by origin id. Newer revisions always win; stale snapshots are ignored.
- The audio engine hard-seeks when a remote gap exceeds 0.35 s, so minor network jitter does not cause audible glitches.
- While a track is playing, every peer (including the leader, which never receives its own heartbeats) re-checks its local `<audio>` clock against the shared room clock twice a second and catches up when it is more than 0.3 s behind or ahead. This handles slow media pipelines (cold codec start, buffering, background-tab throttling) that would otherwise leave the leader quietly behind everyone else.

### Security & privacy model

| Property | Implementation |
| --- | --- |
| Key derivation | PBKDF2-SHA256, 210,000 iterations, salt = SHA-256(`wavesync:v1:salt:<roomId>`) |
| Cipher | AES-256-GCM, random 96-bit IV per message, 128-bit tag |
| Room binding | AAD = `wavesync:v1:<normalized room code>` |
| Topic privacy | Relay subscription tag `["t", "wavesync/v1/" + base64url(SHA-256("wavesync:room:<roomId>"))]` |
| Message authenticity | Event signed with a random per-session Nostr key (relay-level), on top of AES-GCM authentication (room-level) |
| Password storage | Never stored, never sent, never put in URLs or logs |
| Invite links | `?room=<code>` only — share the password through a separate channel |

**What the relays (and anyone watching them) can see:** a per-session random public key, the opaque topic tag, event timing, event sizes, and ciphertext. They cannot read track URLs, titles, queue contents, nicknames, or playback state, and they cannot forge or tamper with messages without detection (GCM tag + room AAD).

**Honest limitations:**

- This is a shared-secret room, not an identity system: anyone who knows the room code and password can control playback. There are no accounts or ACLs. The Nostr signature only proves that a message came from the same session key; room membership is proven by the AES-GCM tag.
- Room codes have limited entropy and the topic hash is deterministic, so a well-resourced observer could test guesses of common room codes. Use a non-obvious room code for sensitive use.
- Metadata (which public key is talking to which topic tag and when) is visible to every relay and network observer. Message sizes leak approximate queue size. Relays also see your IP address, as any server does.
- Public relays are best-effort and may rate-limit, reject, or drop events; the client retries a publish against other ready relays and reconnects, but delivery is not guaranteed. Use your own relays for heavy or long-term use (`VITE_RELAY_URLS`).
- Ephemeral events are not stored: state exists only while at least one peer is online. If everyone leaves, the queue is gone unless a peer kept the tab open.
- No password verification exists before peers talk: a wrong password is detected when the first encrypted message fails to decrypt. With nobody else online, any password "works" until another peer joins or traffic arrives.
- The demo uses public relays with no uptime guarantee — occasional reconnects are expected and handled automatically.

## Audio sources

Paste a direct `http(s)` URL to an audio file or continuous stream. The player uses a plain `<audio>` element (no `crossOrigin` attribute), so servers that do not send CORS headers still work.

- Seeking requires a seekable source (normal MP3/OGG/AAC files). Live streams with unknown/infinite duration are shown as **LIVE** and the seek bar is disabled.
- HTTPS pages may block `http://` audio URLs (mixed content). Prefer HTTPS sources.
- The server must allow hotlinking / direct playback; DRM-protected services will not work.

### Yandex Music integration

There is **no** real Yandex Music integration and **no** hardcoded keys, tokens, or scraping in this project. The "Yandex Music — coming soon" note in the add-track dialog is a placeholder for a future, properly licensed integration (e.g. your own backend using official APIs). The demo track is synthesized locally with `ffmpeg`.

### Why the visualizer is synthetic

Web Audio analysers require tapping the `<audio>` element with `createMediaElementSource`. For cross-origin audio without CORS headers, that makes the output **silent** (tainted media). Since arbitrary user-supplied URLs are a core feature, the visualizer renders a deterministic, track-seeded wave animation driven by real playback state, progress and time instead of live FFT data. It never breaks playback and has zero CORS requirements.

### Background playback & Media Session

- Metadata (title, artist, generated gradient artwork), playback state, position state and action handlers (play, pause, seek, next, previous, stop) are registered with the Media Session API. Supported browsers show lock-screen / notification / hardware-key controls.
- Playback continues when the tab is hidden or the screen is off, subject to browser policy.
- Browsers may block the very first remote `play()` until the page has received a user gesture. When that happens the UI shows a **"Tap to enable audio"** overlay; one tap unlocks playback at the correct synced position.

## Local development

Requirements: Node.js 20+ (tested on Node 24), npm.

```bash
npm install
npm run dev        # http://127.0.0.1:5173
npm test           # unit tests (crypto, protocol, session logic)
npm run build      # production build into dist/
npm run preview    # serve dist/ at http://127.0.0.1:4173
npm run test:e2e   # Playwright two-browser sync test (uses local Edge on Windows; on Linux/CI run `npx playwright install chromium` first)
```

The app needs no backend or environment variables to run. To try different relays locally:

```bash
VITE_RELAY_URLS="wss://relay.example,wss://relay2.example" npm run build
```

## Deploying (GitHub Pages)

The site is deployed from the `gh-pages` branch (static files only — no server and no CI required):

```bash
npm test
npm run deploy     # builds dist/ and force-pushes it to the gh-pages branch
```

One-time setup: the first `npm run deploy` creates the `gh-pages` branch; then set **Settings → Pages → Build and deployment → Source: Deploy from a branch → `gh-pages` / `root`** (or `gh api -X PUT repos/<owner>/wave-sync/pages -f build_type=legacy -F 'source[branch]=gh-pages' -F 'source[path]=/'`).

No base-path edits needed: Vite uses relative asset paths (`base: './'`), so the site works from `https://<owner>.github.io/wave-sync/`.

## Project structure

```
wave-sync/
├── index.html
├── src/
│   ├── main.js          # UI glue, routing between onboarding and room
│   ├── style.css        # neon glass UI
│   ├── visualizer.js    # canvas circular wave visualizer
│   ├── player.js        # AudioEngine + Media Session
│   ├── crypto.js        # PBKDF2 + AES-GCM helpers
│   ├── protocol.js      # constants, relay list, state shapes, validation
│   ├── relay-client.js  # multi-relay Nostr pub/sub transport (kind 20001)
│   ├── sync.js          # encrypted room sync layer over RelayClient
│   └── session.js       # room state machine (leader, presence, actions)
├── tests/               # vitest unit tests
├── e2e/                 # Playwright two-peer sync test
├── scripts/             # deploy-pages.mjs (publishes dist/ to gh-pages)
├── public/demo/         # synthesized demo track
└── package.json
```

## Troubleshooting

- **Stuck on "Connecting…"** — none of the public relays could be reached from your network, or the browser blocks WSS. Try another network, or build the app with your own relay list via `VITE_RELAY_URLS`.
- **"Couldn't decrypt a peer's message"** — someone online is using a different password or room code for the same room. Re-check the password.
- **No sound on mobile** — tap the "Tap to enable audio" overlay; check the silent switch and the local volume slider (volume is per-device and never synced).
- **Track won't play** — the URL likely blocks hotlinking, is HTTP on an HTTPS page, or is not a playable audio format. The error toast shows the failure.
