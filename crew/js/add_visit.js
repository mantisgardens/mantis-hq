/* =============================================================
   add_visit.js
   Mantis Gardens — "+ Add a client to this day" on the crew schedule.
   For work on a client who is not on the calendar that day: the crew
   member searches the client list, picks the client, and a card is
   added to that team's day. The card works like any other (client
   details, Historical Data, Create Work Record). Added Dec 17, 2026.

   Backend: POST /added-visits and /added-visits/:id/remove
   (mantis-backend/src/lib/addedVisits.js). Added visits are merged into
   the schedule the server sends, so the rest of the team sees the card
   on their next load, and so does the owner portal. Nothing is written
   to Google Calendar.

   Called from crew_render.js: addVisitButtonHtml(cid) draws the button
   under a team's job list; removeAddedVisit(id) is the Remove button on
   an added card that has no submitted work record.
   ============================================================= */
(function () {
  const TEAM_OF = { 't1-jobs': 't1', 't2-jobs': 't2', 't3-jobs': 't3', 'install-jobs': 'tInstall' };
  const TEAM_LABEL = { t1: 'Team 1', t2: 'Team 2', t3: 'Team 3', tInstall: 'Install' };
  const MAX_RESULTS = 40;

  let team = null, day = null, picked = null, busy = false;

  const $ = (id) => document.getElementById(id);
  const esc = (t) => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const base = () => (typeof SCRIPT_URL !== 'undefined' ? SCRIPT_URL : '');
  function idToken() {
    let t = sessionStorage.getItem('mg_id_token') || '';
    if (!t) {
      const ls = localStorage.getItem('mg_id_token') || '';
      if (ls && Date.now() < parseInt(localStorage.getItem('mg_id_token_expiry') || '0')) { sessionStorage.setItem('mg_id_token', ls); t = ls; }
    }
    return t;
  }
  async function post(path, body) {
    const res = await fetch(`${base()}${path}?id_token=${encodeURIComponent(idToken())}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
    });
    const json = await res.json().catch(() => ({}));
    if (res.status === 401) throw new Error('Your sign-in has expired. Reload the page and try again.');
    if (!res.ok || json.error) throw new Error(json.error || ('HTTP ' + res.status));
    return json;
  }
  const dayLabel = (d) => new Date(d + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  const toast = (m, ms) => { if (typeof showToast === 'function') showToast(m, ms); };

  // ── Button under each team's list ───────────────────────────
  window.addVisitButtonHtml = function (cid) {
    const t = TEAM_OF[cid];
    if (!t || typeof currentDay === 'undefined' || !currentDay) return '';
    return `<button class="av-add-btn" type="button" onclick="openAddVisit('${t}')">+ Add a client to this day</button>`;
  };

  // ── Popup ───────────────────────────────────────────────────
  function build() {
    if ($('av-overlay')) return;
    const o = document.createElement('div');
    o.id = 'av-overlay'; o.className = 'av-overlay';
    o.innerHTML = `
      <div class="av-box" role="dialog" aria-modal="true" aria-labelledby="av-title">
        <div class="av-title" id="av-title">Add a client to this day</div>
        <div class="av-sub" id="av-sub"></div>
        <div id="av-step-search">
          <input class="av-search" id="av-search" type="search" placeholder="Search by name or address" autocomplete="off"
                 oninput="AddVisit.search(this.value)">
          <div class="av-results" id="av-results"></div>
        </div>
        <div id="av-step-confirm" style="display:none">
          <div class="av-confirm" id="av-confirm"></div>
          <button class="av-btn av-primary" id="av-go" type="button" onclick="AddVisit.add()">Add visit</button>
          <button class="av-btn" type="button" onclick="AddVisit.back()">Back to search</button>
        </div>
        <div class="av-error" id="av-error" style="display:none"></div>
        <button class="av-btn av-ghost" type="button" onclick="AddVisit.close()">Cancel</button>
      </div>`;
    o.addEventListener('click', (e) => { if (e.target === o) close(); });
    document.body.appendChild(o);
  }

  function showError(m) { const e = $('av-error'); e.textContent = m || ''; e.style.display = m ? '' : 'none'; }

  window.openAddVisit = function (t) {
    build();
    team = t; day = currentDay; picked = null; busy = false;
    $('av-sub').textContent = `${TEAM_LABEL[team] || team} · ${dayLabel(day)}`;
    $('av-step-search').style.display = ''; $('av-step-confirm').style.display = 'none';
    showError('');
    $('av-search').value = '';
    search('');
    $('av-overlay').classList.add('open');
    setTimeout(() => $('av-search').focus(), 50);
  };

  function close() { const o = $('av-overlay'); if (o) o.classList.remove('open'); }

  // Every word typed must appear in the name or the address.
  function search(q) {
    const words = String(q || '').toLowerCase().split(/\s+/).filter(Boolean);
    const box = $('av-results');
    const all = (typeof sheetClients !== 'undefined' ? sheetClients : []).filter(c => (c['Name(s)'] || '').trim());
    if (!all.length) { box.innerHTML = '<div class="av-empty">The client list has not loaded yet. Reload the page and try again.</div>'; return; }
    if (!words.length) { box.innerHTML = '<div class="av-empty">Start typing a client name or address.</div>'; return; }
    const hits = all.filter(c => {
      const hay = ((c['Name(s)'] || '') + ' ' + (c['Address'] || '')).toLowerCase();
      return words.every(w => hay.includes(w));
    }).sort((a, b) => String(a['Name(s)']).localeCompare(String(b['Name(s)'])));
    if (!hits.length) { box.innerHTML = '<div class="av-empty">No client matches that.</div>'; return; }
    const onDay = new Set(((SCHEDULE[day] || {})[team] || []).map(j => String(j.client || '').toLowerCase()));
    box.innerHTML = hits.slice(0, MAX_RESULTS).map((c, i) => {
      const name = String(c['Name(s)']).trim();
      return `<button class="av-result" type="button" onclick="AddVisit.pick(${all.indexOf(c)})">
          <span class="av-name">${esc(name)}${onDay.has(name.toLowerCase()) ? ' <span class="av-note">already on this day</span>' : ''}</span>
          ${c['Address'] ? `<span class="av-addr">${esc(c['Address'])}</span>` : ''}
        </button>`;
    }).join('') + (hits.length > MAX_RESULTS ? `<div class="av-empty">${hits.length - MAX_RESULTS} more &mdash; type more of the name to narrow it down.</div>` : '');
  }

  function pick(i) {
    const c = sheetClients.filter(x => (x['Name(s)'] || '').trim())[i];
    if (!c) return;
    picked = { clientName: String(c['Name(s)']).trim(), addr: String(c['Address'] || '').trim() };
    $('av-confirm').innerHTML = `Add <b>${esc(picked.clientName)}</b>${picked.addr ? ` <span class="av-addr">${esc(picked.addr)}</span>` : ''}
      to <b>${esc(TEAM_LABEL[team] || team)}</b> on <b>${esc(dayLabel(day))}</b>?
      <div class="av-hint">The card will show for the whole team. It is not added to the Google Calendar.</div>`;
    $('av-step-search').style.display = 'none'; $('av-step-confirm').style.display = '';
    showError('');
  }

  function back() { $('av-step-search').style.display = ''; $('av-step-confirm').style.display = 'none'; showError(''); }

  async function add() {
    if (busy || !picked) return;
    if (navigator.onLine === false) { showError('Adding a client needs a connection. Try again when you have signal.'); return; }
    busy = true; $('av-go').disabled = true; $('av-go').textContent = 'Adding…'; showError('');
    try {
      const r = await post('/added-visits', { date: day, team, clientName: picked.clientName, addr: picked.addr });
      const ev = r.event;
      if (!SCHEDULE[day]) SCHEDULE[day] = { t1: [], t2: [], t3: [], tInstall: [] };
      const list = SCHEDULE[day][team] = SCHEDULE[day][team] || [];
      if (!list.some(j => j.id === ev.id)) list.push(ev);
      if (typeof expanded !== 'undefined') expanded[ev.id] = true;
      close();
      if (typeof render === 'function') render();
      toast(r.existing ? `${picked.clientName} was already added to this day.` : `${picked.clientName} added. Open the card to start the work record.`, 3500);
      const card = document.getElementById('wr-btn-' + ev.id);
      if (card) setTimeout(() => card.scrollIntoView({ behavior: 'smooth', block: 'center' }), 100);
    } catch (e) {
      showError('Could not add the visit: ' + e.message);
    } finally {
      busy = false; $('av-go').disabled = false; $('av-go').textContent = 'Add visit';
    }
  }

  // ── Remove (added cards without a submitted work record) ────
  window.removeAddedVisit = async function (id) {
    let job = null, where = null;
    Object.keys(SCHEDULE).forEach(d => ['t1', 't2', 't3', 'tInstall'].forEach(t => {
      const j = ((SCHEDULE[d] || {})[t] || []).find(x => x.id === id);
      if (j) { job = j; where = [d, t]; }
    }));
    if (!job) return;
    const draft = typeof savedRecords !== 'undefined' && savedRecords[id] && !savedRecords[id].submitted;
    const msg = `Remove the added visit for ${job.client}?` + (draft ? '\n\nIt has a saved (unsubmitted) work record, which will no longer be reachable from the schedule.' : '');
    if (!window.confirm(msg)) return;
    if (navigator.onLine === false) { toast('Removing needs a connection. Try again when you have signal.', 3500); return; }
    try {
      await post(`/added-visits/${encodeURIComponent(id)}/remove`);
      SCHEDULE[where[0]][where[1]] = SCHEDULE[where[0]][where[1]].filter(x => x.id !== id);
      if (typeof render === 'function') render();
      toast(`Removed ${job.client} from this day.`);
    } catch (e) {
      toast('Could not remove it: ' + e.message, 4000);
    }
  };

  window.AddVisit = { search, pick, back, add, close };
})();
