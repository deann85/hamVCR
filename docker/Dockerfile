# hamVCR in Docker (any Linux, Windows or Mac with Docker). Build it on your own computer:
#   docker compose up -d --build        (from this folder)
# DVSWITCH=1 (default) adds DMR, System Fusion, P25 and NXDN through DVSwitch from dvswitch.org;
# DVSWITCH=0 makes a small M17-only image. The image is built locally and never published,
# because DVSwitch's programs are not ours to redistribute.
FROM debian:bookworm-slim

ARG DVSWITCH=1
ARG MD380=0
ENV DEBIAN_FRONTEND=noninteractive \
    HAMVCR_DATA=/var/lib/hamvcr \
    HAMVCR_CONFIG=/etc/hamvcr/hamvcr.json

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl gnupg nodejs opus-tools codec2 procps tini \
 && rm -rf /var/lib/apt/lists/*

# DVSwitch repository: key checked against its full fingerprint before use. Their install scripts
# call systemctl, which a container does not have: a do-nothing stand-in is used during the install.
RUN if [ "$DVSWITCH" = 1 ]; then \
      set -e; \
      curl -fsSL https://dvswitch.org/DVSwitch_Repository/dvswitch-keyring.gpg -o /tmp/dvs.gpg; \
      fpr=$(gpg --show-keys --with-colons /tmp/dvs.gpg | awk -F: '$1=="fpr"{print $10; exit}'); \
      [ "$fpr" = 6DDFC33CD5FC678659642DF572147EC1E788D4C3 ] || { echo "DVSwitch key mismatch: $fpr"; exit 1; }; \
      install -m 0644 /tmp/dvs.gpg /usr/share/keyrings/dvswitch-keyring.gpg; rm /tmp/dvs.gpg; \
      echo "deb [signed-by=/usr/share/keyrings/dvswitch-keyring.gpg] http://dvswitch.org/DVSwitch_Repository bookworm hamradio" > /etc/apt/sources.list.d/dvswitch.list; \
      apt-get update; \
      test ! -e /usr/bin/systemctl; printf '#!/bin/sh\nexit 0\n' > /usr/bin/systemctl; chmod +x /usr/bin/systemctl; \
      pkgs="dvswitch-base mmdvm-bridge analog-bridge ysfgateway p25gateway nxdngateway ircddbgateway"; \
      [ "$MD380" = 1 ] && pkgs="$pkgs md380-emu"; \
      apt-get install -y --no-install-recommends $pkgs; \
      rm /usr/bin/systemctl; \
      test -x /opt/Analog_Bridge/Analog_Bridge && test -x /opt/MMDVM_Bridge/MMDVM_Bridge; \
      mkdir -p /var/log/mmdvm /var/log/dvswitch; \
      /usr/local/sbin/DVSM_Update.sh >/dev/null 2>&1 || true; test -s /var/lib/mmdvm/DMRIds.dat; \
      rm -rf /var/lib/apt/lists/*; \
    fi

RUN useradd --system --home-dir /var/lib/hamvcr --no-create-home hamvcr
COPY recorder/ /opt/hamvcr/recorder/
COPY packaging/hamvcr-apply /usr/sbin/hamvcr-apply
COPY docker/entrypoint.sh /usr/local/bin/hamvcr-entrypoint
RUN chmod 0755 /usr/sbin/hamvcr-apply /usr/local/bin/hamvcr-entrypoint

VOLUME ["/var/lib/hamvcr", "/etc/hamvcr"]
EXPOSE 8073
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/hamvcr-entrypoint"]
