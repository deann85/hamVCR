# hamVCR

**A recorder for digital voice ham radio, listen-only by default.** hamVCR joins a network the way a hotspot does,
records every transmission into a small Opus file tagged with the caller's call sign and name, and shows
them on a web dashboard where you can search, replay and listen live.

| Mode | Networks | Voice decoding |
|---|---|---|
| **M17** | M17 reflectors (mrefd) | Codec 2, open source: nothing to buy |
| **DMR** | BrandMeister, TGIF, FreeDMR, any MMDVM-protocol server | built-in software decoder, a USB AMBE stick, or an AMBEserver |
| **System Fusion** | YSF and FCS rooms | same as DMR |
| **NXDN** | NXDN reflectors | same as DMR |
| **D-STAR** | REF, XRF, DCS and XLX reflectors (ircDDBGateway) | a USB AMBE stick or an AMBEserver only, for now (the built-in decoder sounds robotic on D-STAR) |
| **P25** | P25 reflectors | built in (IMBE), nothing to buy |

hamVCR is **listen-only by default**; talking needs an AMBE stick or AMBEserver (see [Talk](#talk)). It is a sister project of [allstarVCR](https://github.com/deann85/allstarVCR),
which records AllStarLink nodes; the two run side by side on the same computer.

## Install

### Raspberry Pi or PC (Raspberry Pi OS, Debian 12/13, Ubuntu)

```sh
curl -fsSL https://hamvcr.com/install.sh | sudo bash
```

The installer asks whether to add DVSwitch (needed for DMR, Fusion, P25, NXDN and D-STAR; M17 works without it),
installs everything, and prints the address of the dashboard. Then open
`http://<your-pi>:8073/settings`, create a settings password, and pick what to record.

- Works on a Raspberry Pi 3, 4 or 5 (arm64 or armhf) and on x86 PCs.
- DVSwitch comes from [dvswitch.org](https://dvswitch.org)'s own package repository; hamVCR does not
  ship it. DVSwitch has no Ubuntu packages, so on Ubuntu use Docker or M17.
- Options: `--no-dvswitch` (M17 only), `--md380` (adds the md380-emu decoder), `--yes` (no questions).
  When piping, pass them like this: `curl … | sudo bash -s -- --no-dvswitch`.
- hamVCR itself comes from the signed apt repository at `https://hamvcr.com/apt`, so `sudo apt upgrade`
  keeps it up to date. Signing key fingerprint: `1DA2 5571 E190 F63E 72D8  257C 8B84 4796 59E5 8858`.

### AllStar all-in-one (allstarVCR + hamVCR)

On an AllStarLink 3 node that already runs allstarVCR, run the same installer. hamVCR uses port **8073**
(allstarVCR keeps 8080) and its dashboard shows an "AllStar" link to allstarVCR, so one box records your AllStar node and
a DMR/Fusion/M17 network. allstarVCR can also install it for you: **Settings → Add-ons → hamVCR → Install**.

The installer opens port 8073 in firewalld when firewalld is running (ASL3 uses it). `sudo hamvcr-setup firewall`
does the same by hand, and `sudo hamvcr-setup dvswitch` adds DVSwitch later if you installed M17 only.

### Who can open the dashboard

hamVCR answers only on your local network (home LAN, VPN ranges such as Tailscale, and the computer itself).
To reach it from the internet, tick **Allow access from outside my local network** in Settings. Set an owner
password first.

### Docker (Linux, Windows, macOS)

```sh
git clone https://github.com/deann85/hamVCR.git
cd hamVCR/docker
docker compose up -d --build
```

Open `http://localhost:8073/settings`. Recordings go to `docker/data`, settings to `docker/config`.
The image is built on your computer from Debian and DVSwitch's repository; it is not published
anywhere, because DVSwitch's programs are not ours to redistribute. For an M17-only image, set
`DVSWITCH: "0"` in `compose.yml`. To use a USB AMBE stick, uncomment the `devices:` lines.

## Voice decoders

DMR, System Fusion (DN) and NXDN carry AMBE+2 voice. Pick one in Settings:

- **Built in:** DVSwitch's software decoder. Nothing to buy; good for listening.
- **USB AMBE stick:** a DVSI-based stick such as the DVMEGA DVstick 30, ThumbDV or DV3000U. Plug it into
  the recorder and choose it from the list (460800 baud for current sticks).
- **AMBEserver:** a stick plugged into another computer on your network that shares it (UDP port 2460).
- **md380-emu:** an emulated radio firmware decoder (install with `--md380`).

D-STAR carries the older AMBE (2400 bit/s). For now hamVCR plays D-STAR only through a real AMBE chip
(a USB stick, or an AMBEserver): the built-in decoder makes it sound robotic, and md380-emu can't decode it.
A D-STAR setup without a stick is switched off when hamVCR updates. hamVCR links listen-only: the gateway sends no APRS beacon, and its
remote control, echo and info are off. REF reflectors (DPlus) need a call sign registered with a D-STAR
gateway; XRF, DCS and XLX take anyone. An install from before 0.1.2 gets the gateway with
`sudo hamvcr-setup dvswitch` (allstarVCR's nightly update does it for you).

M17 uses Codec 2 and P25 uses IMBE; both are decoded in software with no extra hardware.

## Rooms you can connect to

The **Rooms** page (`/rooms`, linked from the dashboard) lists everything hamVCR can listen to, with
search: System Fusion rooms, P25 and NXDN reflectors, D-STAR reflectors (REF, DCS, XRF, XLX), M17
reflectors, and DMR talkgroups on BrandMeister and TGIF. In Settings, the **Browse** button next to
each mode's room fills it in for you (for DMR it adds the talkgroup to your list).

To switch rooms, press **Listen** on any row (or a **Recent** room at the top). hamVCR asks for your
Settings password once, saves just the room (servers, passwords and the decoder stay as they are),
applies it, and shows when the link comes up. The room you're on is marked *listening* and kept at the
top of its list; for D-STAR and M17, choose the module first. Clicking the network pill on the
dashboard opens this page. A DMR talkgroup replaces your talkgroup list with that one talkgroup.
Behind it is `POST /api/settings/room` (signed in; same body as `/api/tune`, without `id`/`minutes`).

**Disconnect** at the top of the Rooms page leaves the room without changing your settings: the link
and its DVSwitch services stop until you press **Reconnect to …** (or a schedule tunes in). Behind it is
`POST /api/settings/link {"connect": false|true}` (signed in).

| Mode | Where the list comes from |
| --- | --- |
| Fusion, P25, NXDN, D-STAR | The host files DVSwitch keeps up to date in `/var/lib/mmdvm` (daily) |
| M17 | [M17 Project host file](https://github.com/M17-Project/hostfiles) (includes URF reflectors), downloaded once a day |
| DMR | [BrandMeister](https://brandmeister.network) and [TGIF](https://tgif.network) talkgroup lists, downloaded once a day |

Downloaded lists are kept in `/var/lib/hamvcr/rooms-*.cache`, so they still show when the internet
is down. The same lists are at `GET /api/rooms?list=YSF|P25|NXDN|DSTAR|M17|DMR-BM|DMR-TGIF`.

**Phone hotspots and IPv6.** DVSwitch only starts after its internet check. On some phone hotspots
and home internet routers (T-Mobile Home Internet, Verizon hotspots) the computer gets a public IPv6
address but IPv6 goes nowhere, and that check hangs. When IPv6 fails and IPv4 works, Save & apply
makes the computer prefer IPv4: it adds `precedence ::ffff:0:0/96  100` to `/etc/gai.conf`, keeping
the old file as `/etc/gai.conf.before-hamvcr`. Delete the added lines to undo it.

## Schedules (allstarVCR) and the tune API

allstarVCR's **Scheduler → Digital voice** switches hamVCR to a net's talkgroup, Fusion room, P25/NXDN
reflector, D-STAR reflector module or M17 module at set times, and back at the end. Your own settings are never changed: a tune
is a timed override in `/var/lib/hamvcr/tune.json` that `hamvcr-apply` lays over them, and it ends by
itself at its end time. Recordings made during a tune carry the net's name.

The API (`/api/tune`: GET, POST, DELETE) needs `Authorization: Bearer <token>`, the token in
`/etc/hamvcr/api-token` (root and the hamvcr user only). See `recorder/tune.mjs`. Tests: `node --test recorder/`.

## More streams: up to four rooms at once

Settings → **More streams** records up to three more rooms or talkgroups at the same time as the main
one (stream 1): DMR, System Fusion, P25, NXDN or M17, each with its own label. The dashboard shows a card
for each extra stream (on air, last heard, Listen), and every recording says which stream it came from;
pick a stream above the recordings list to see only that one.

- **How:** each extra DVSwitch stream is a full copy of the DVSwitch chain (MMDVM_Bridge, Analog_Bridge and the
  mode's gateway) run by the `hamvcr-dvs-*@1..3` services as the `hamvcr` user, from its own files in
  `/etc/hamvcr-dvs/<n>/`, with every port moved up by n×100 (its audio reaches the recorder on UDP 40101, 40201
  or 40301). An extra M17 stream is one more reflector client inside the recorder: no DVSwitch needed.
- **Decoder:** extra streams use the built-in software decoder. A USB AMBE stick can only serve one program,
  so it stays with stream 1, and so does D-STAR.
- **DMR:** each DMR stream signs in to the DMR server set up for stream 1 as its own hotspot: your DMR ID
  with 91, 92 or 93 on the end (or the hotspot number you pick), with the same password.
- **What stays with stream 1:** the Rooms page's Listen, allstarVCR's schedules (tunes) and "Play on the radio".
- **Memory:** about 130 MB per extra DVSwitch stream. Four streams fit on a 2 GB Raspberry Pi; a 1 GB one should
  run two at most.
- **Logs:** `/var/log/hamvcr-dvs/<n>/` (MMDVM_Bridge and gateway); `journalctl -u 'hamvcr-dvs-*'`.

## Where things are

| | |
|---|---|
| Dashboard | `http://<host>:8073/` (Settings at `/settings`) |
| Settings file | `/etc/hamvcr/hamvcr.json` |
| Recordings | `/var/lib/hamvcr/recordings/YYYY-MM-DD/HHMMSS-CALL.ogg`, listed in `/var/lib/hamvcr/index.jsonl` |
| Services | `hamvcr` (recorder, runs as user `hamvcr`), `hamvcr-apply.path` (applies Settings as root) |
| Apply by hand | `sudo hamvcr-apply` (`--print` shows what it would change) |
| Setup tool | `sudo hamvcr-setup dvswitch` (add DVSwitch, or what an older install is missing, e.g. D-STAR), `sudo hamvcr-setup firewall` (open the port in firewalld) |
| Scheduled tune | `/var/lib/hamvcr/tune.json` while a schedule has the receiver; API token `/etc/hamvcr/api-token` |
| D-STAR gateway | `/etc/ircddbgateway` (service `ircddbgatewayd`, only on while D-STAR is chosen) |
| Extra streams | `/etc/hamvcr-dvs/<n>/` (files), `/var/log/hamvcr-dvs/<n>/` (logs), services `hamvcr-dvs-mmdvm@<n>`, `hamvcr-dvs-ab@<n>`, `hamvcr-dvs-ysfgw@<n>` / `p25gw` / `nxdngw` |

When you save Settings, `hamvcr-apply` rewrites only the DVSwitch settings it manages (call sign, ID,
network, room, reflector, decoder), keeps a copy of each original file as `*.hamvcr-orig`, and starts only the
DVSwitch programs the chosen mode needs.

Uninstall with `sudo apt remove hamvcr` (or `purge` to drop the settings); it also stops the DVSwitch
services it was running. Your recordings stay in
`/var/lib/hamvcr` until you delete them.

## Build the package

```sh
packaging/build-deb.sh        # -> dist/hamvcr_<version>_all.deb (one package for Pi and PC)
packaging/make-repo.py dist/hamvcr_<version>_all.deb --out DIR   # signed apt repo + downloads
```

Releases are published to hamvcr.com with `publish.sh` on the web server (bump `VERSION` first).

## License

GPL-3.0. Copyright 2026 Jason Wills, KO4DDG.

## Talk

With a USB AMBE stick (ThumbDV, DVstick 30, DV3000U) or an AMBEserver chosen under Settings → Voice
decoder, the dashboard shows a **Talk** button: hold it (or Enter / the space bar) to transmit into the
room on DMR, Fusion, NXDN or D-STAR, with your call sign (and DMR ID). Not on M17 or P25 yet. On DMR,
talking needs exactly one talkgroup. The microphone needs the secure dashboard address,
`https://<node>:8074` (self-signed: the browser asks once). Talk waits while someone else is talking,
stops after 3 minutes, and only works signed in from the home network.

Settings → **Talk** switches it off, to keep hamVCR listen-only. Schedules and tunes (allstarVCR's
Scheduler → Digital voice) never transmit, and Talk is off while one is running.

An AMBEserver has no password: keep it on your home network or inside a tunnel, never open its port to
the internet.

## Playing on an AllStar node's radio (opt-in)

hamVCR never transmits by itself. allstarVCR's **Play on the radio** (Dashboard → Digital voice) can
turn on `POST /api/air {"enabled": true, "port": 34001}` (API token required): hamVCR then also sends
what it hears, at a radio-friendly level, as USRP audio to `127.0.0.1:<port>`, where a private AllStar
node with AllStarLink's USRP interface takes it. Each transmission keys up and unkeys at its end; one
longer than 3 minutes is cut off. One way only: nothing is sent into the digital network.
`{"enabled": false}` stops it. The dashboard shows "Also on the radio" while it is on.

