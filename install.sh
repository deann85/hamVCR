#!/bin/bash
# hamVCR installer for Raspberry Pi OS, Debian and Ubuntu (Pi 3/4/5 and x86 PCs).
#
#   curl -fsSL https://hamvcr.com/install.sh | sudo bash
#
# Options (after "bash -s --" when piping):
#   --dvswitch      also install DVSwitch for DMR, System Fusion, P25 and NXDN (asked if not given)
#   --no-dvswitch   M17 only (Codec 2, nothing else needed)
#   --md380         also install md380-emu (an extra AMBE decoder; pulls in qemu, about 100 MB)
#   --deb FILE      install this hamvcr .deb (the hamvcr.com repository is still added, for updates)
#   --yes           do not ask questions
#
# hamVCR comes from the signed apt repository at hamvcr.com/apt, so `apt upgrade` keeps it current.
# hamVCR runs next to allstarVCR / AllStarLink 3 without conflicts (its dashboard is on port 8073).
set -euo pipefail

BASE=${HAMVCR_BASE:-https://hamvcr.com}
HV_FPR=1DA25571E190F63E72D8257C8B84479659E58858
HV_KEYRING=/usr/share/keyrings/hamvcr-archive-keyring.gpg
DVS_KEY_URL=https://dvswitch.org/DVSwitch_Repository/dvswitch-keyring.gpg
DVS_FPR=6DDFC33CD5FC678659642DF572147EC1E788D4C3
DVS_KEYRING=/usr/share/keyrings/dvswitch-keyring.gpg

DVS="" MD380=no DEB="" YES=no
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dvswitch) DVS=yes ;;
    --no-dvswitch) DVS=no ;;
    --md380) MD380=yes ;;
    --deb) DEB=$2; shift ;;
    --yes|-y) YES=yes ;;
    -h|--help) sed -n 2,14p "$0"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

say() { printf '\033[1;36m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33mNote:\033[0m %s\n' "$*"; }
die() { printf '\033[1;31mError:\033[0m %s\n' "$*" >&2; exit 1; }
ask() { # ask "question" default(y/n)
  local def=$2 a
  [[ $YES == yes || ! -r /dev/tty ]] && { [[ $def == y ]]; return; }
  read -r -p "$1 [$([[ $def == y ]] && echo Y/n || echo y/N)] " a </dev/tty || a=""
  a=${a:-$def}; [[ $a =~ ^[Yy] ]]
}

[[ $(id -u) -eq 0 ]] || die "run as root: curl -fsSL ... | sudo bash"
[[ -r /etc/os-release ]] || die "unknown operating system"
. /etc/os-release
ARCH=$(dpkg --print-architecture 2>/dev/null) || die "this installer needs a Debian-based system (Raspberry Pi OS, Debian, Ubuntu)"
CODENAME=${VERSION_CODENAME:-}
say "hamVCR installer: ${PRETTY_NAME:-$ID} ($ARCH)"

# DVSwitch publishes Debian packages for bookworm (its trixie repo is still empty, and the
# bookworm build runs on trixie). Ubuntu is not supported by DVSwitch: use Docker or M17 there.
DVS_OK=no
if [[ $ID == debian || $ID == raspbian || ${ID_LIKE:-} == *debian* && $ID != ubuntu && ${ID_LIKE:-} != *ubuntu* ]]; then
  case "$CODENAME" in bookworm|trixie) [[ $ARCH =~ ^(amd64|arm64|armhf)$ ]] && DVS_OK=yes ;; esac
fi
if [[ -z $DVS ]]; then
  if [[ $DVS_OK == yes ]] && ask "Install DVSwitch too, to record DMR, System Fusion, P25 and NXDN? (No = M17 only)" y; then DVS=yes; else DVS=no; fi
fi
if [[ $DVS == yes && $DVS_OK != yes ]]; then
  die "DVSwitch has no packages for ${PRETTY_NAME:-this system} ($ARCH). Use --no-dvswitch for M17, or the Docker setup (docker/README.md)."
fi

export DEBIAN_FRONTEND=noninteractive
say "Installing Node.js, Opus tools and Codec 2"
apt-get update -qq
apt-get install -y -qq ca-certificates curl gnupg nodejs opus-tools codec2 >/dev/null
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
(( NODE_MAJOR >= 18 )) || die "Node.js 18 or newer is needed (this system has $(node -v 2>/dev/null || echo none)). Install a newer Node.js (e.g. from nodesource.com) and run this again."

if [[ $DVS == yes ]]; then
  say "Adding the DVSwitch package repository (dvswitch.org)"
  tmp=$(mktemp)
  curl -fsSL "$DVS_KEY_URL" -o "$tmp"
  got=$(gpg --show-keys --with-colons "$tmp" 2>/dev/null | awk -F: '$1=="fpr"{print $10; exit}')
  [[ $got == "$DVS_FPR" ]] || { rm -f "$tmp"; die "the DVSwitch signing key did not match (got ${got:-nothing}). Not adding the repository."; }
  if grep -q 'BEGIN PGP' "$tmp"; then gpg --dearmor <"$tmp" >"$DVS_KEYRING"; else install -m 0644 "$tmp" "$DVS_KEYRING"; fi
  rm -f "$tmp"; chmod 0644 "$DVS_KEYRING"
  echo "deb [signed-by=$DVS_KEYRING] http://dvswitch.org/DVSwitch_Repository bookworm hamradio" >/etc/apt/sources.list.d/dvswitch.list
  [[ $CODENAME == trixie ]] && warn "using DVSwitch's bookworm packages on trixie (they have not published trixie builds yet)"
  apt-get update -qq
  pkgs=(dvswitch-base mmdvm-bridge analog-bridge ysfgateway p25gateway nxdngateway)
  [[ $MD380 == yes ]] && pkgs+=(md380-emu)
  say "Installing DVSwitch: ${pkgs[*]}"
  fresh=no; [[ -f /opt/Analog_Bridge/Analog_Bridge.ini ]] || fresh=yes
  apt-get install -y -qq "${pkgs[@]}" >/dev/null
  if [[ $fresh == yes ]]; then
    # Nothing should log in to a network as N0CALL: hamVCR starts the right services once you save Settings.
    systemctl disable --now mmdvm_bridge analog_bridge ysfgateway p25gateway nxdngateway md380-emu >/dev/null 2>&1 || true
  fi
fi

say "Adding the hamVCR package repository ($BASE/apt)"
tmp=$(mktemp)
curl -fsSL "$BASE/hamvcr-archive-keyring.gpg" -o "$tmp" || die "could not download the hamVCR signing key from $BASE"
got=$(gpg --show-keys --with-colons "$tmp" 2>/dev/null | awk -F: '$1=="fpr"{print $10; exit}')
[[ $got == "$HV_FPR" ]] || { rm -f "$tmp"; die "the hamVCR signing key did not match (got ${got:-nothing}). Not adding the repository."; }
install -m 0644 "$tmp" "$HV_KEYRING"; rm -f "$tmp"
cat >/etc/apt/sources.list.d/hamvcr.sources <<SRC
Types: deb
URIs: $BASE/apt
Suites: stable
Components: main
Signed-By: $HV_KEYRING
SRC
apt-get update -qq

say "Installing hamVCR"
if [[ -n $DEB ]]; then
  chmod 0644 "$DEB"
  apt-get install -y -qq "$(readlink -f "$DEB")" >/dev/null
else
  apt-get install -y -qq hamvcr >/dev/null
fi

PORT=$(sed -n 's/.*"httpPort"[^0-9]*\([0-9]*\).*/\1/p' /etc/hamvcr/hamvcr.json); PORT=${PORT:-8073}
IP=$(hostname -I 2>/dev/null | awk '{print $1}')
if command -v ufw >/dev/null && grep -q "Status: active" <<<"$(ufw status 2>/dev/null)"; then
  if ask "Open port $PORT/tcp in the firewall (ufw) for the dashboard?" y; then ufw allow "$PORT/tcp" comment "hamVCR dashboard" >/dev/null; fi
fi
[[ -d /opt/allstarvcr ]] && say "allstarVCR found on this computer: hamVCR (port 8073) runs next to it and links to it."
echo
say "Done. Open  http://${IP:-this-computer}:$PORT/settings  to choose what to record."
[[ $DVS == no ]] && echo "    (M17 only. To add DMR/Fusion/P25/NXDN later, run this again with --dvswitch.)"
exit 0
