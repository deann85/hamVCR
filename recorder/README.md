# hamVCR recorder (prototype)

Listen-only recorder for digital voice networks, built on **DVSwitch**:

```
network (FreeDMR / TGIF / BrandMeister STFU / YSF / P25 / NXDN / D-STAR)
  -> MMDVM_Bridge (+ YSFGateway / P25Gateway / NXDNGateway / ircDDBGateway)
  -> Analog_Bridge (AMBE -> PCM: md380-emu, a DVSI stick, or an AMBEserver)
  -> USRP audio + metadata on UDP 127.0.0.1:40001
  -> hamvcr.mjs: one Opus clip per transmission (call sign, name, talkgroup) + live dashboard on :8080
```

hamVCR itself ships no vocoder. DVSwitch is installed from DVSwitch's own apt repository
(`https://dvswitch.org/bookworm` adds it), and each operator chooses the decoder.

## Run

Needs Node 18+ and ffmpeg with libopus. `deploy/hamvcr.service` runs it as user `hamvcr`, data in `/var/lib/hamvcr`
(`recordings/YYYY-MM-DD/HHMMSS-CALL-TGnnn.ogg` + `index.jsonl`).

Analog_Bridge.ini `[USRP]`: `txPort = 40001`, `rxPort = 40002` (hamVCR never sends audio back: listen-only).

## API

- `GET /api/status` network, talkgroups, link state, who is on air
- `GET /api/recordings?day=YYYY-MM-DD&q=` list + day stats
- `GET /api/events` server-sent events: `talk`, `level`, `end`, `recording`, `status`
- `GET /api/live` raw 8 kHz s16le PCM stream (the dashboard plays it with Web Audio)
- `GET /rec/<file>` recordings (Range supported)
