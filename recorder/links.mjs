// Link state from the network programs' logs (kept apart from hamvcr.mjs so it can be tested).

/**
 * D-STAR: ircDDBGateway makes the reflector link, so its log decides. Its lines look like
 * "D-Plus link to REF058 C established", "DCS link to XLX307 D has failed, relinking",
 * "D-Plus link to REF001 C was refused", "D-Plus NAK message received from REF001 C".
 */
export function dstarLinkFrom(text) {
  const lines = String(text).split('\n').slice(-400).reverse();
  for (const l of lines) {
    if (/(D-Plus|DCS|DExtra) link to .+ established/.test(l)) return { link: 'online' };
    if (/(D-Plus|DCS|DExtra) (link to .+ was refused|NAK message received)/.test(l)) {
      const ref = /D-Plus/.test(l);
      return { link: 'refused', linkNote: ref ? 'REF reflectors only take call signs registered with a D-STAR gateway (regist.dstargateway.org), and turn one away that is already linked from another gateway' : 'the reflector refused the link' };
    }
    if (/(D-Plus|DCS|DExtra) link to .+ has failed|Unlinking from/.test(l)) return { link: 'offline' };
    // A newer link attempt (startup, a new reflector) than any result: still connecting.
    if (/Linking .+ to |Relinking /.test(l)) return { link: 'linking' };
    // The gateway (re)started after any result: whatever an older line or yesterday's log says is stale.
    if (/Starting the ircDDB Gateway thread/.test(l)) return { link: 'linking' };
  }
  return { link: 'unknown' };
}
