// hamVCR room browser: one searchable list per mode, from /api/rooms. Used by the Rooms page and by
// the Settings page's "Browse" buttons (with onPick). Plain script: window.hamvcrRooms.
(function () {
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const cache = new Map();
  const SHOW = 300; // rows drawn at once; search narrows the rest

  async function load(list) {
    if (!cache.has(list)) {
      cache.set(list, fetch(`/api/rooms?list=${encodeURIComponent(list)}`, { cache: 'no-store' })
        .then(async (r) => { const j = await r.json(); if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`); return j; })
        .catch((e) => { cache.delete(list); throw e; }));
    }
    return cache.get(list);
  }

  /**
   * Draws the browser into el. opts: lists [[key, label]], start (key), onPick(list, row), pickLabel,
   * onShow(list) when a tab opens, isCurrent(list, row) to mark the room being listened to.
   */
  function browser(el, { lists, start, onPick, pickLabel = 'Use', onShow, isCurrent }) {
    el.innerHTML = `
      <div class="rb-tabs" role="tablist"></div>
      <div class="rb-tools"><input type="search" class="rb-q" placeholder="Search name, number, description or address" aria-label="Search rooms" autocomplete="off" spellcheck="false"><span class="rb-count dim small"></span></div>
      <p class="rb-note small" hidden></p>
      <div class="rb-list" role="list"></div>
      <p class="rb-meta dim small"></p>`;
    const $ = (s) => el.querySelector(s);
    let cur = null;
    let data = null;

    $('.rb-tabs').innerHTML = lists.map(([k, label]) => `<button type="button" class="rb-tab" role="tab" data-k="${esc(k)}">${esc(label)}</button>`).join('');
    $('.rb-tabs').hidden = lists.length < 2;
    $('.rb-tabs').addEventListener('click', (e) => { const b = e.target.closest('.rb-tab'); if (b) show(b.dataset.k); });
    $('.rb-q').addEventListener('input', draw);
    $('.rb-list').addEventListener('click', (e) => {
      const b = e.target.closest('[data-i]');
      if (b && onPick && data) onPick(cur, data.items[+b.dataset.i]);
    });

    function draw() {
      if (!data) return;
      const q = $('.rb-q').value.trim().toLowerCase();
      const hits = [];
      data.items.forEach((r, i) => { if (!q || `${r.name} ${r.desc} ${r.host}`.toLowerCase().includes(q)) hits.push(i); });
      if (isCurrent) hits.sort((a, b) => isCurrent(cur, data.items[b]) - isCurrent(cur, data.items[a])); // the room you're on first
      $('.rb-count').textContent = `${hits.length.toLocaleString()} of ${data.items.length.toLocaleString()}`;
      $('.rb-list').innerHTML = hits.slice(0, SHOW).map((i) => {
        const r = data.items[i];
        const where = r.host ? `${r.host}${r.port ? ':' + r.port : ''}` : '';
        const now = isCurrent && isCurrent(cur, r);
        return `<div class="rb-row${now ? ' rb-now' : ''}" role="listitem">
          <span class="rb-name mono">${esc(r.name)}${now ? ' <span class="rb-badge">listening</span>' : ''}</span>
          <span class="rb-desc">${esc(r.desc)}</span>
          <span class="rb-host mono dim small">${esc(where)}</span>
          ${onPick ? `<button type="button" class="rb-pick" data-i="${i}">${esc(pickLabel)}</button>` : ''}
        </div>`;
      }).join('') + (hits.length > SHOW ? `<p class="dim small rb-more">${(hits.length - SHOW).toLocaleString()} more: type to narrow the list.</p>` : '') +
        (!hits.length ? '<p class="dim small rb-more">Nothing matches.</p>' : '');
    }

    async function show(k) {
      cur = k;
      data = null;
      el.querySelectorAll('.rb-tab').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.k === k)));
      $('.rb-list').innerHTML = '<p class="dim small rb-more">Loading…</p>';
      $('.rb-note').hidden = true;
      $('.rb-meta').textContent = '';
      $('.rb-count').textContent = '';
      if (onShow) onShow(k);
      try {
        const d = await load(k);
        if (cur !== k) return;
        data = d;
        $('.rb-note').hidden = !d.note;
        $('.rb-note').textContent = d.note || '';
        $('.rb-meta').textContent = `From ${d.source}${d.updated ? `, updated ${new Date(d.updated).toLocaleString()}` : ''}.`;
        draw();
      } catch (e) {
        if (cur === k) $('.rb-list').innerHTML = `<p class="rb-note small">${esc(e.message)}</p>`;
      }
    }
    show(start || lists[0][0]);
    return { focus: () => $('.rb-q').focus(), redraw: draw, list: () => cur };
  }

  window.hamvcrRooms = { browser };
})();
