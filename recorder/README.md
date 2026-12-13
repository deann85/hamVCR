# hamVCR recorder

Listen-only recorder for digital voice networks. Two sources, chosen in Settings (`source` in
`/etc/hamvcr/hamvcr.json`):

**M17** (`m17.mjs`): joins a reflector module listen-only (`LSTN`), answers its `PING`s, and decodes the
Codec 2 stream frames with `c2dec` from the codec2 package. No AMBE, no DVSwitch.

**DVSwitch** (DMR, System Fusion, P25, NXDN, D-STAR):

```
network (FreeDMR / TGIF / BrandMeister STFU / YSF / P25 / NXDN / D-STAR)
  -> MMDVM_Bridge (+ YSFGateway / P25Gateway / NXDNGateway / ircDDBGateway)
  -> Analog_Bridge (AMBE -> PCM: md380-emu, a DVSI stick, or an AMBEserver)
  -> USRP audio + metadata on UDP 127.0.0.1:40001
  -> hamvcr.mjs: one Opus clip per transmission (call sign, name, talkgroup) + live dashboard on :8073
```

hamVCR itself ships no vocoder. DVSwitch is installed from DVSwitch's own apt repository
(`https://dvswitch.org/bookworm` adds it), and each operator chooses the decoder.

## Files

- `hamvcr.mjs` recorder + dashboard server (Node 18+, no npm packages)
- `m17.mjs` M17 reflector client
- `settings.mjs` Settings API: owner password (scrypt), sessions, saves `/etc/hamvcr/hamvcr.json`
- `apply.mjs` run as root by `hamvcr-apply`: validates the settings, edits the DVSwitch `.ini` files in
  place, starts/stops DVSwitch services. The recorder asks for it by creating `<data>/apply.request`
  (watched by `hamvcr-apply.path`), so the recorder itself never needs root.

Encoding uses `opusenc` (opus-tools) with a 150 Hz-3.6 kHz voice filter, or ffmpeg if opus-tools is
missing. Data in `/var/lib/hamvcr` (`recordings/YYYY-MM-DD/HHMMSS-CALL.ogg` + `index.jsonl`).

Analog_Bridge.ini `[USRP]`: `txPort = 40001`, `rxPort = 40002` (hamVCR never sends audio back: listen-only).

## API

- `GET /api/status` network, talkgroups, link state, who is on air
- `GET /api/recordings?day=YYYY-MM-DD&q=` list + day stats
- `GET /api/events` server-sent events: `talk`, `level`, `end`, `recording`, `status`
- `GET /api/live` raw 8 kHz s16le PCM stream (the dashboard plays it with Web Audio)
- `GET /rec/<file>` recordings (Range supported)
- `GET /api/settings` whether a password exists / you are signed in; settings without secrets
- `POST /api/settings/password`, `/api/login`, `/api/logout`, `POST /api/settings` (JSON; signed in)
