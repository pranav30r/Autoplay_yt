# AutoMix (Local PWA + YouTube Playlist Extension)

Apple Music-style DJ transitions between songs in a playlist: tempo & beat matching, pitch-preserving time-stretching, Camelot key compatibility, 2-beat bass swap, highpass sweep, and silence trimming — running 100% locally in the browser with zero remote servers.

## Repository Layout

- `/core` — Framework-free TypeScript DSP & transition engine (`analyze`, `planTransition`, `renderTransition`, WSOLA `AudioWorklet`, file-hash cache).
- `/pwa` — Local-file PWA (`decodeAudioData`, Web Worker analysis, `Play mix`, `Preview first transition`, `Stop`, Apple-style silence-trimmed downbeat transitions, light/dark theme, WakeLock).
- `/extension` — Chrome Extension (Manifest V3) for YouTube `/watch?...&list=` playlists (Apple-style / Off toggle + experimental dual-player overlap via hidden `/embed/ID` iframe).
- `/tests` — Vitest unit tests using synthetic click tracks and fixture data.

## Quick Start

```bash
npm install
npm test
npm run build
```

### Run the Local PWA

```bash
npm run dev:pwa
```

### Install the Chrome Extension (Free)

Developer mode in Chrome is completely free (only publishing publicly to the Chrome Web Store costs a one-time registration fee).

1. Run `npm run build:ext` (included in `npm run build`).
2. Open `chrome://extensions` in Chrome.
3. Enable **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the root `YT AUTOPLAY EXTENSION` folder (where `manifest.json` lives).
5. Open any YouTube playlist (`/watch?v=...&list=...`). Use the bottom-left pill to toggle **Apple / Off** or **2x** (experimental overlap).

## Tradeoffs & Known Limitations

- **Single-stream YouTube limit**: YouTube provides one `<video>` element per watch page. Standard mode uses an `AudioWorklet` energy tape + 1.2 s highpass sweep exit + Apple-style silence-skipping entry rather than true overlap.
- **Experimental 2x overlap**: Uses a hidden `1x1` `/embed/ID` iframe. Many official music videos block embedding (YouTube errors `101`/`150`), in which case the extension silently falls back to single-stream mode.
- **On-device DSP vs. cloud pre-analysis**: Decoding and analyzing full local tracks happens in a Web Worker on your CPU; first-time analysis takes ~0.5–2 s per song and is cached by SHA-256 file hash.
