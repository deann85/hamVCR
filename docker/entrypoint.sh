#!/bin/bash
# Container supervisor: renders DVSwitch settings, runs the programs the settings need plus the
# recorder, and restarts them when the Settings page asks for an apply (no systemd in here).
set -u
DATA=${HAMVCR_DATA:-/var/lib/hamvcr}
CONF=${HAMVCR_CONFIG:-/etc/hamvcr/hamvcr.json}
REQ=$DATA/apply.request
mkdir -p "$DATA" "$(dirname "$CONF")"
[ -s "$CONF" ] || echo '{}' >"$CONF"
chown -R hamvcr:hamvcr "$DATA" "$(dirname "$CONF")"
chmod 0600 "$CONF"

PIDS=()
log() { echo "$(date -u +%FT%TZ) [supervisor] $*"; }
setting() { node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const v=process.argv[2].split(".").reduce((o,k)=>o==null?o:o[k],c);process.stdout.write(v==null?"":String(v))' "$CONF" "$1" 2>/dev/null; }
# run DIR PROGRAM ARGS: DVSwitch programs find their other .ini files in their own folder
run() { local dir=$1; shift; (cd "$dir" && exec "$@") & PIDS+=("$!"); log "started $1 (pid $!)"; }

start_all() { # start_all [render]: render = bring the .ini files in line with the settings first
  PIDS=()
  if [ -x /opt/Analog_Bridge/Analog_Bridge ] && [ "$(setting source)" = dvswitch ] && [ -n "$(setting call)" ]; then
    [ "${1:-}" = render ] && HAMVCR_DATA=/tmp node /opt/hamvcr/recorder/apply.mjs --render-only >/dev/null
    mode=$(setting mode)
    case "$mode" in
      YSF)  run /opt/YSFGateway /opt/YSFGateway/YSFGateway /opt/YSFGateway/YSFGateway.ini ;;
      P25)  run /opt/P25Gateway /opt/P25Gateway/P25Gateway /opt/P25Gateway/P25Gateway.ini ;;
      NXDN) run /opt/NXDNGateway /opt/NXDNGateway/NXDNGateway /opt/NXDNGateway/NXDNGateway.ini ;;
      DSTAR) mkdir -p /var/log/ircddbgateway; run / /usr/bin/ircddbgatewayd -logdir:/var/log/ircddbgateway ;;
    esac
    [ "$(setting decoder.type)" = md380 ] && [ -x /opt/md380-emu/md380-emu ] && run /opt/md380-emu /opt/md380-emu/qemu-arm-static /opt/md380-emu/md380-emu -S 2470
    run /opt/MMDVM_Bridge /opt/MMDVM_Bridge/MMDVM_Bridge /opt/MMDVM_Bridge/MMDVM_Bridge.ini
    run /opt/Analog_Bridge /opt/Analog_Bridge/Analog_Bridge /opt/Analog_Bridge/Analog_Bridge.ini
  fi
  # the recorder last; it drops root
  setpriv --reuid=hamvcr --regid=hamvcr --init-groups node /opt/hamvcr/recorder/hamvcr.mjs &
  REC=$!; PIDS+=("$REC"); log "started recorder (pid $REC)"
}
stop_all() {
  for p in "${PIDS[@]}"; do kill "$p" 2>/dev/null; done
  for p in "${PIDS[@]}"; do wait "$p" 2>/dev/null; done
  PIDS=()
}
trap 'log stopping; stop_all; exit 0' TERM INT

# Refresh DVSwitch's DMR ID / host lists once a week (they ship with the image).
if [ -x /usr/local/sbin/DVSM_Update.sh ] && [ -n "$(find /var/lib/dvswitch/subscriber_ids.csv -mtime +7 2>/dev/null)" ]; then
  /usr/local/sbin/DVSM_Update.sh >/dev/null 2>&1 &
fi

start_all render
while true; do
  sleep 2 & wait $!
  if [ -e "$REQ" ]; then
    log "settings changed: applying"
    node /opt/hamvcr/recorder/apply.mjs --render-only   # writes apply.result, removes the request
    stop_all; start_all
  elif ! kill -0 "$REC" 2>/dev/null; then
    log "recorder exited; restarting everything"; stop_all; sleep 3; start_all render
  fi
done
