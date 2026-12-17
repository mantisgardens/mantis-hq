/* =============================================================
   owner_dashboard.js
   Mantis Gardens — Owner Portal Dashboard

   Sections:
     1.  Config & State
     2.  Auth Guard & Sign Out
     3.  API Layer
     4.  Tab Navigation
     5.  Schedule Tab
     6.  Clients Tab  (list, search, add, edit, profile)
     7.  Work Documents Tab
     8.  Morning Notes Tab
     9.  Utilities  (esc, toast, formatDate)
     10. Startup
   ============================================================= */

// =============================================================
// SECTION 1 — CONFIG & STATE
// =============================================================
const SCRIPT_URL = (typeof OWNER_CONFIG !== 'undefined') ? OWNER_CONFIG.SCRIPT_URL : '';

let allClients      = [];
let scheduleData    = {};
let schedWeekDelta  = 0;
let currentEditId   = null;  // Client ID being edited

// The Client DB sheet isn't necessarily in any particular order — new
// clients just get appended to the next empty row — so this is applied
// every time the list is loaded rather than relying on sheet order.
function _sortClientsByName(clients) {
  return clients.slice().sort((a, b) =>
    String(a['Name(s)'] || '').localeCompare(String(b['Name(s)'] || ''), undefined, { sensitivity: 'base' })
  );
}

// =============================================================
// SECTION 2 — AUTH GUARD & SIGN OUT
// =============================================================
if (sessionStorage.getItem('owner_auth') !== '1') {
  window.location.href = (typeof OWNER_CONFIG !== 'undefined')
    ? OWNER_CONFIG.LOGIN_URL : 'index.html';
}

document.getElementById('user-name').textContent =
  sessionStorage.getItem('owner_user_name') || '';

// Session timeout — 4 hours of inactivity for the owner portal (keep OWNER_PERSIST_MS in owner_login.js the same)
initSessionTimeout({
  timeoutMs:  4 * 60 * 60 * 1000,
  warningMs:  5 * 60 * 1000,
  sessionKey: 'owner_auth',
  loginUrl:   (typeof OWNER_CONFIG !== 'undefined') ? OWNER_CONFIG.LOGIN_URL : 'index.html',
  onSignOut:  doSignOut,
});

function doSignOut() {
  const email = sessionStorage.getItem('owner_user_email');
  if (email && typeof google !== 'undefined') {
    google.accounts.id.revoke(email, () => {});
  }
  sessionStorage.clear();
  // Also clear the persisted cross-tab-close session (owner_login.js's
  // OWNER_PERSIST_MS layer) — otherwise an explicit sign-out or an
  // inactivity-timeout sign-out (this function is session_timeout.js's
  // onSignOut) would still leave a valid persisted session behind, and
  // the owner would land back on the login page just to get silently
  // bounced straight back into the dashboard they were just signed out
  // of.
  localStorage.removeItem('owner_auth');
  localStorage.removeItem('owner_id_token');
  localStorage.removeItem('owner_user_email');
  localStorage.removeItem('owner_user_name');
  localStorage.removeItem('owner_auth_expiry');
  window.location.href = (typeof OWNER_CONFIG !== 'undefined')
    ? OWNER_CONFIG.LOGIN_URL : 'index.html';
}

// Only needed when invoice creation starts failing with a QuickBooks
// "token refresh failed" error (see routes/quickbooksOAuth.js on the
// backend). Opens in a new tab since it navigates through Intuit's
// own login/consent screen and back — losing the dashboard tab's
// state for that would be an annoying side effect of what's meant to
// be a quick, occasional fix.
function reconnectQuickBooks() {
  const base = (typeof OWNER_CONFIG !== 'undefined') ? OWNER_CONFIG.SCRIPT_URL : '';
  if (!base) { alert('SCRIPT_URL is not configured — cannot start QuickBooks reconnect.'); return; }
  const url = `${base}/owner/quickbooks/oauth-start?id_token=${encodeURIComponent(getIdToken())}`;
  window.open(url, '_blank');
}

// =============================================================
// SECTION 3 — API LAYER
// =============================================================
const CACHE_TTL = {
  ownerClients:  5 * 60 * 1000,
  ownerSchedule: 3 * 60 * 1000,
  ownerLoadAll:  3 * 60 * 1000,
};

function getIdToken() {
  return sessionStorage.getItem('owner_id_token') || '';
}

function clearOwnerCache() {
  Object.keys(sessionStorage)
    .filter(k => k.startsWith('oc_cache_'))
    .forEach(k => sessionStorage.removeItem(k));
}

// Cloud Run cutover: the "still warming up" banner
// (showWarmingBanner()/clearWarmingBanner()) that used to live here
// is gone -- this backend always does a live fetch on a cache miss
// (see build doc design decisions), so a response is always either
// real data or an error, never a known-stale warming placeholder.

// ── Slow-load banner ─────────────────────────────────────────────
// Same treatment as the crew panel's equivalent (crew_api.js). A load
// that's still going after SLOW_LOAD_MS — 
// _fetchJsonWithRetry() working through its retries after a transient
// serving glitch — gets a reassuring note instead of just sitting
// there looking frozen with no feedback at all, which is what a real
// report described happening here.
const SLOW_LOAD_MS = 6000;
let _slowLoadTimer = null;

function showSlowLoadBanner() {
  let banner = document.getElementById('slow-load-banner');
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'slow-load-banner';
    banner.className = 'offline-banner';
    const statusBar = document.querySelector('.status-bar');
    statusBar.parentNode.insertBefore(banner, statusBar);
  }
  banner.innerHTML =
    `<span class="offline-icon">&#8987;</span>` +
    `<span>Still loading — this can take longer than usual occasionally. Hang tight.</span>`;
}

function clearSlowLoadBanner() {
  clearTimeout(_slowLoadTimer);
  _slowLoadTimer = null;
  const b = document.getElementById('slow-load-banner');
  if (b) b.remove();
}

// ── Token refresh ─────────────────────────────────────────────
// Google ID tokens expire after 1 hour. The owner portal session
// is 2 hours, so tokens will expire mid-session. When ownerFetch/
// ownerPost receives an "Invalid token" error, _refreshOwnerToken()
// uses GIS to silently issue a new credential and retries the
// request — the owner sees nothing. Only if GIS silent refresh
// fails (rare) does it fall back to redirecting to the login page.
// The GIS script is loaded async on this page specifically to
// support this — it is separate from the session timeout.
//
// google.accounts.id.initialize() is only ever called ONCE per page
// life now (see _ensureOwnerGisInit()) even though a refresh can
// happen several times over a 2-hour session — this used to call
// initialize() fresh on every single refresh. Re-initializing while
// an earlier FedCM request might still be settling aborts it
// ("FedCM get() rejects with AbortError"), and enough of those trip
// Chrome's "FedCM was disabled...based on previous user action"
// cooldown for the site — which then makes the next sign-in fall back
// to GIS's much slower iframe-relay flow (the crew login page hit
// this exact bug; see gisInitialize() in mantis_landing.js). Since
// GIS's callback is fixed at initialize() time, the one stable
// callback registered here just dispatches to whichever
// _refreshOwnerToken() call is currently pending, instead of each
// call installing (and re-initializing for) its own callback.
let _tokenRefreshPromise = null;
let _ownerGisInitDone    = false;
let _pendingTokenResolve = null;
let _pendingTokenReject  = null;

function _ensureOwnerGisInit() {
  if (_ownerGisInitDone) return;
  google.accounts.id.initialize({
    client_id:   (typeof OWNER_CONFIG !== 'undefined') ? OWNER_CONFIG.GOOGLE_CLIENT_ID : '',
    auto_select: true,
    callback: (response) => {
      // Whether this came from the silent prompt or the owner clicking
      // the interactive re-auth button, either way the wait is over.
      _hideReauthPrompt_();
      const resolve = _pendingTokenResolve, reject = _pendingTokenReject;
      _pendingTokenResolve = _pendingTokenReject = null;
      _tokenRefreshPromise = null;
      if (response && response.credential) {
        sessionStorage.setItem('owner_id_token', response.credential);
        if (resolve) resolve(response.credential);
      } else {
        _handleTokenExpiry();
        if (reject) reject(new Error('No credential returned'));
      }
    },
  });
  _ownerGisInitDone = true;
}

// ── Interactive re-auth fallback ────────────────────────────────
// Silent refresh (google.accounts.id.prompt()) is increasingly blocked
// outright by browsers (Safari ITP, Chrome's FedCM restrictions) —
// this used to mean any owner who hit that immediately got their
// session wiped and redirected to a bare login page, losing whatever
// they were doing (a real report: adding a new client). A real user
// CLICK on a properly rendered Google Sign-In button isn't subject to
// that same silent-prompt blocking, since it's genuine user-initiated
// interaction, not an automatic background prompt. Showing that button
// inline — instead of immediately giving up — lets the owner
// re-authenticate in one tap without losing their place.
function _showReauthPrompt_() {
  const banner = document.getElementById('owner-reauth-banner');
  if (!banner) return;
  banner.style.display = 'block';
  try {
    google.accounts.id.renderButton(
      document.getElementById('owner-reauth-google-btn'),
      { theme: 'filled_blue', size: 'medium', text: 'signin', shape: 'pill' }
    );
  } catch(e) {
    console.warn('_showReauthPrompt_: renderButton failed', e);
  }
}

function _hideReauthPrompt_() {
  const banner = document.getElementById('owner-reauth-banner');
  if (banner) banner.style.display = 'none';
}

// Owner explicitly dismisses the banner rather than signing back in —
// rejects the still-pending refresh promise (so whatever action
// triggered it fails cleanly with a normal "Save failed" style
// message) without wiping the session or redirecting, so anything
// else already loaded keeps working and the failed action can just be
// retried once they're ready.
function _cancelReauthPrompt_() {
  _hideReauthPrompt_();
  const reject = _pendingTokenReject;
  _pendingTokenResolve = _pendingTokenReject = null;
  _tokenRefreshPromise = null;
  if (reject) reject(new Error('Sign-in cancelled'));
}

function _refreshOwnerToken() {
  if (_tokenRefreshPromise) return _tokenRefreshPromise;
  _tokenRefreshPromise = new Promise((resolve, reject) => {
    const tryRefresh = () => {
      if (typeof google === 'undefined' || !google.accounts) {
        _tokenRefreshPromise = null;
        reject(new Error('GIS not available'));
        return;
      }
      _pendingTokenResolve = resolve;
      _pendingTokenReject  = reject;
      _ensureOwnerGisInit();
      google.accounts.id.prompt((notification) => {
        if (notification.isNotDisplayed() || notification.isSkippedMoment()) {
          // Deliberately NOT rejecting or clearing _pendingTokenResolve/
          // _tokenRefreshPromise here — the promise stays pending, and
          // showing the interactive button below means the SAME GIS
          // callback in _ensureOwnerGisInit() resolves (or rejects) it
          // whichever way the owner's click goes. That means whatever
          // originally called _refreshOwnerToken() — ownerFetch()/
          // ownerPost()'s "await _refreshOwnerToken(); retry" pattern —
          // picks up and automatically retries on success, with no
          // separate retry plumbing needed here.
          _showReauthPrompt_();
        }
      });
    };

    // GIS script is loaded async — wait up to 3s for it if needed
    if (typeof google !== 'undefined' && google.accounts) {
      tryRefresh();
    } else {
      let waited = 0;
      const poll = setInterval(() => {
        waited += 100;
        if (typeof google !== 'undefined' && google.accounts) {
          clearInterval(poll);
          tryRefresh();
        } else if (waited >= 3000) {
          clearInterval(poll);
          _tokenRefreshPromise = null;
          _handleTokenExpiry();
          reject(new Error('GIS did not load in time'));
        }
      }, 100);
    }
  });
  return _tokenRefreshPromise;
}

function _handleTokenExpiry() {
  sessionStorage.removeItem('owner_auth');
  sessionStorage.removeItem('owner_id_token');
  sessionStorage.setItem('owner_token_expired', '1');
  // Also clear the persisted cross-tab-close session (see doSignOut's
  // comment) — this path means a real refresh attempt already failed
  // outright (GIS unavailable or no credential returned), not just a
  // routine expired-token retry. Without this, the login page's
  // persisted-session check would see a still-"valid" localStorage
  // session and silently redirect straight back to the dashboard,
  // which would immediately hit the same failure again — an infinite
  // redirect loop instead of landing on a normal, working login screen.
  localStorage.removeItem('owner_auth');
  localStorage.removeItem('owner_id_token');
  localStorage.removeItem('owner_user_email');
  localStorage.removeItem('owner_user_name');
  localStorage.removeItem('owner_auth_expiry');
  window.location.href = (typeof OWNER_CONFIG !== 'undefined')
    ? OWNER_CONFIG.LOGIN_URL : 'index.html';
}

function _isTokenError(err) {
  const msg = (err && err.message) || '';
  // 'Token expired' is Auth.gs's verifyGoogleToken() response for the
  // single most common, fully-expected failure — a Google ID token
  // past its own 1-hour expiry, which is exactly the case
  // _refreshOwnerToken() exists to recover from silently. It didn't
  // match any of the checks below, so this specific, very normal
  // failure skipped the refresh-and-retry path entirely and surfaced
  // as a raw "Save failed: Token expired" toast instead — a real
  // report from the owner hitting this on Save Client.
  return msg.includes('Invalid token') || msg.includes('Unauthorized') ||
         msg.includes('Token expired') ||
         msg.includes('HTTP 400')      || msg.includes('HTTP 401');
}

// Plain fetch() has NO built-in timeout — if a request stalls mid-
// flight (a dropped or degraded connection), the promise just sits
// pending forever, with no recovery but a manual page reload. A real
// report on the crew panel showed exactly that pattern (stuck on
// "still loading" indefinitely, resolved instantly by reloading —
// proving the backend wasn't the problem). AbortController forces a
// stalled request to actually fail after FETCH_TIMEOUT_MS, so
// _fetchJsonWithRetry() below treats it like any other failure.
// 7s — see the matching comment in crew_api.js. A HAR capture of a
// real slow load showed the actual failure mode: the initial /exec
// request always gets its redirect back in 1-2s, but the follow-up
// fetch of the redirect target (script.googleusercontent.com/macros/
// echo) can hang completely dead until aborted — at which point the
// existing retry below succeeds in under a second. There's no
// legitimate slow-but-progressing case a long timeout is protecting
// against here, so 30s was just making every dead connection sit that
// much longer before the retry (which reliably works) got a chance.
const FETCH_TIMEOUT_MS = 7000;
function _fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs === undefined ? FETCH_TIMEOUT_MS : timeoutMs);
  return fetch(url, { ...(options || {}), signal: controller.signal }).finally(() => clearTimeout(timer));
}

// Apps Script Web Apps intermittently fail the redirect they use to
// serve /exec responses (a 302 to script.googleusercontent.com/macros/
// echo, which occasionally 404s with an HTML page instead of the real
// JSON — a known Google-side serving glitch, not something this app's
// code controls). Same pattern as fetchJsonWithRetry() in crew_api.js,
// just also accepting fetch options so it covers ownerPost()'s POST
// requests too, not only GETs.
//
// 2 retries (not 1) — a real report showed this failing twice in a
// row on ownerLoadAll before recovering, meaning a single retry isn't
// always enough. Each retry re-runs the full live query, so this is a
// real tradeoff (worst case now 3x the load instead of 2x on a genuine
// failure) — accepted since the alternative is the owner dashboard
// visibly failing to load.
async function _fetchJsonWithRetry(url, options, retries, timeoutMs) {
  retries = retries === undefined ? 2 : retries;
  try {
    const res = await _fetchWithTimeout(url, options, timeoutMs);
    if (!res.ok) {
      // Keep "HTTP nnn" first (_isTokenError() matches on it) and add the
      // server's own reason when it sent one, instead of a bare "HTTP 500".
      let reason = '';
      try { const j = await res.json(); reason = (j && j.error) ? ': ' + j.error : ''; } catch(e) {}
      throw new Error(`HTTP ${res.status}${reason}`);
    }
    return await res.json();
  } catch(err) {
    if (retries > 0) {
      await new Promise(resolve => setTimeout(resolve, 700));
      return _fetchJsonWithRetry(url, options, retries - 1, timeoutMs);
    }
    throw err;
  }
}

// crew-cloud/owner-cloud REST-path translation instead of Apps
// Script's single-endpoint ?action= dispatch. Shared by both
// ownerFetch() (GET) and ownerPost() (POST) below, since both build
// their request URL from the same action name.
const OWNER_ACTION_PATHS = {
  ownerClients: '/owner/clients',
  ownerLoadAll: '/owner/load-all',
  ownerLoadAllFresh: '/owner/load-all', // force=1 appended below
  ownerGetLoginLog: '/owner/login-log',
  ownerClearLoginLog: '/owner/login-log/clear',
  ownerGetNotes: '/owner/notes',
  ownerSaveNotes: '/owner/notes',
  ownerGetScheduledNotes: '/owner/notes/scheduled',
  ownerCancelScheduledNotes: '/owner/notes/scheduled/cancel',
  ownerSaveClient: '/owner/clients',
  ownerDeleteClient: '/owner/clients/delete',
  ownerClientDocs: '/owner/clients/docs',
  ownerUploadClientDoc: '/owner/clients/docs',
  ownerDeleteClientDoc: '/owner/clients/docs/delete',
  ownerGetDocuments: '/owner/documents',
  ownerCrew: '/owner/crew',
  ownerSaveCrew: '/owner/crew',
  ownerDeleteCrew: '/owner/crew/delete',
  ownerTimecards: '/owner/timecards',
  ownerCorrectTimeCard: '/owner/timecards/correct',
  ownerDeleteTimeCard: '/owner/timecards/delete',
  ownerApproveTimeCard: '/owner/timecards/approve',
  ownerReviewTimeCard: '/owner/timecards/review',
  ownerRelinkNames: '/owner/timecards/relink-names',
  ownerOpenDays: '/owner/timecards/open-days',
  ownerCloseOpenDay: '/owner/timecards/close-open-day',
  ownerRebuildDay: '/owner/timecards/rebuild-day',
  ownerAddTimeCardDay: '/owner/timecards/add-day',
  ownerTimecardDay: '/owner/timecards/day',
  ownerTimecardToday: '/owner/timecards/today',
  ownerGustoExport: '/owner/timecards/gusto',
  ownerMissingWorkRecords: '/owner/missing-work-records',
  ownerVehicles: '/owner/vehicles',
  ownerClientEmails: '/owner/client-emails',
};
// The only *Fresh-style action on the owner side -- ownerLoadAllFresh
// maps to the same path as ownerLoadAll, just with force=1 added,
// matching the Cloud Run backend's query-param convention rather than
// a separate action/path per force level.
const OWNER_FORCE_ACTIONS = new Set(['ownerLoadAllFresh']);

async function ownerFetch(action, extra) {
  extra = extra || '';
  const cacheKey = `oc_cache_${action}${extra}`;
  const ttl      = CACHE_TTL[action];
  if (ttl) {
    try {
      const cached = sessionStorage.getItem(cacheKey);
      if (cached) {
        const { ts, data } = JSON.parse(cached);
        if (Date.now() - ts < ttl) return data;
      }
    } catch(e) {}
  }

  async function _fetch() {
    const idToken = encodeURIComponent(getIdToken());
    const path = OWNER_ACTION_PATHS[action] || ('/' + action);
    const forceParam = OWNER_FORCE_ACTIONS.has(action) ? '&force=1' : '';
    const data = await _fetchJsonWithRetry(`${SCRIPT_URL}${path}?id_token=${idToken}${forceParam}${extra}`);
    if (data.error) throw new Error(data.error);
    return data;
  }

  let data;
  try {
    data = await _fetch();
  } catch(err) {
    if (_isTokenError(err)) {
      await _refreshOwnerToken();
      data = await _fetch();
    } else {
      throw err;
    }
  }

  // No "is this a warming placeholder" check needed here anymore --
  // see crew_api.js's apiFetch() for the full reasoning (same backend,
  // same guarantee: always real data or a thrown error, never a
  // known-stale placeholder).
  if (ttl) {
    try {
      sessionStorage.setItem(cacheKey, JSON.stringify({ ts: Date.now(), data }));
    } catch(e) {}
  }
  return data;
}

// -- fetchOwnerLoadAllWithFallback --------------------------------
// owner-cloud/ simplification -- same reasoning as crew_api.js's
// fetchCrewLoadAllWithFallback(): Cloud Run has no GitHub-publish
// pipeline producing a static snapshot to check for, so checking for
// one here would only ever fail before falling through to the same
// live call anyway. Kept as its own named function purely so its one
// call site doesn't need to change.
async function fetchOwnerLoadAllWithFallback() {
  return ownerFetch('ownerLoadAll');
}

async function ownerPost(action, payload, timeoutMs) {
  async function _post() {
    const idToken = encodeURIComponent(getIdToken());
    // retries=0 — _fetchJsonWithRetry defaults to 2 automatic retries,
    // which is safe for a GET (ownerFetch) but not here: a stalled or
    // lost response to a create/save POST doesn't mean the request
    // never reached the server — Apps Script's serving layer is known
    // to occasionally lose the RESPONSE even after the server finishes
    // fine (documented extensively elsewhere in this codebase). Blindly
    // retrying a non-idempotent write like ownerSaveClient() — which
    // has no dedup/idempotency check at all — means each retry that
    // actually reaches the server creates ANOTHER new row. A real
    // report: the owner added one client, got "Save failed," and three
    // rows showed up in the Client Database — exactly 1 original + 2
    // retries, each one silently succeeding server-side while the
    // client kept timing out waiting on the response. _fetchWithTimeout
    // already hard-bounds this single attempt via AbortController, so
    // dropping the retry here doesn't reintroduce a hang — it just
    // stops after one attempt instead of silently trying three times.
    const path = OWNER_ACTION_PATHS[action] || ('/' + action);
    const data = await _fetchJsonWithRetry(`${SCRIPT_URL}${path}?id_token=${idToken}`, {
      method:  'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body:    JSON.stringify(payload),
    }, 0, timeoutMs);
    if (data.error) throw new Error(data.error);
    return data;
  }

  try {
    return await _post();
  } catch(err) {
    if (_isTokenError(err)) {
      await _refreshOwnerToken();
      return await _post();
    }
    throw err;
  }
}


function setStatus(id, state, msg) {
  const dot   = document.getElementById('sd-' + id);
  const label = document.getElementById('sl-' + id);
  if (dot)   dot.className = `sdot ${state}`;
  if (label) label.textContent = msg;
}

// forceFresh=true (used by the reload button) calls ownerLoadAllFresh
// instead of the normal ownerLoadAll — see Utilities.gs's doGet for
// what that changes server-side (forces a live schedule/manager_schedule
// refresh instead of reading the cache-only default). Same shape either
// way; everything below behaves identically.
async function loadAll(forceFresh) {
  document.querySelector('.reload-btn').disabled = true;
  setStatus('clients',  'loading', 'Clients: loading…');
  setStatus('schedule', 'loading', 'Schedule: loading…');
  setStatus('records',  'live',    'Documents: ready');

  // Fire a warm-up ping -- also tells us whether this signed-in user
  // is tech-allowlisted, to reveal the QuickBooks reconnect button.
  // Hidden by default in the HTML; this is the only place that ever
  // shows it, so a failed/slow ping just leaves it hidden rather than
  // flashing it visible first.
  fetch(`${SCRIPT_URL}/owner/ping?id_token=${encodeURIComponent(getIdToken())}`)
    .then(r => r.json())
    .then(data => {
      const btn = document.getElementById('qb-reconnect-btn');
      if (btn && data && data.isTech) btn.style.display = '';
      const fbtn = document.getElementById('folder-check-btn');
      if (fbtn && data && data.isTech) fbtn.style.display = '';
    })
    .catch(()=>{});

  // ── Single combined fetch ──────────────────────────────────
  // Was 3 separate round trips (ownerClients / ownerSchedule /
  // ownerManagerSchedule), each independently re-verifying the same
  // Google ID token against Google's tokeninfo endpoint. Now it's one
  // request — the backend verifies the token once and bundles all
  // three sections into a single response.
  // forceFresh (the reload button) goes through ownerLoadAllFresh
  // (force=1 on the backend), bypassing its cache for a genuinely
  // live Calendar/Sheets read. The normal load still goes through
  // fetchOwnerLoadAllWithFallback() -- a thin passthrough to
  // ownerFetch('ownerLoadAll') now, see that function's own comment.
  let bundle = null, bundleErr = null;
  _slowLoadTimer = setTimeout(showSlowLoadBanner, SLOW_LOAD_MS);
  try {
    bundle = forceFresh
      ? await ownerFetch('ownerLoadAllFresh')
      : await fetchOwnerLoadAllWithFallback();
  } catch(e) { bundleErr = e; }
  clearSlowLoadBanner();

  function toResult(section) {
    if (bundleErr) return { status: 'rejected', reason: bundleErr };
    const val = bundle ? bundle[section] : undefined;
    if (val && val.error) return { status: 'rejected', reason: new Error(val.error) };
    return { status: 'fulfilled', value: val === undefined ? null : val };
  }

  const clientsRes     = toResult('clients');
  const scheduleRes    = toResult('schedule');
  const mgrScheduleRes = toResult('manager_schedule');

  if (clientsRes.status === 'fulfilled') {
    allClients = _sortClientsByName(clientsRes.value.clients || []);
    setStatus('clients', 'live', `Clients: ${allClients.length} loaded`);
    renderClients('');
    populateClientFilter();
  } else {
    setStatus('clients', 'error', `Clients: ${clientsRes.reason.message}`);
  }

  if (scheduleRes.status === 'fulfilled') {
    scheduleData = scheduleRes.value.days || {};
    // Merge manager schedule into scheduleData under a 'managers' key per day
    if (mgrScheduleRes.status === 'fulfilled') {
      const mgrDays = mgrScheduleRes.value.days || {};
      Object.keys(mgrDays).forEach(dk => {
        if (!scheduleData[dk]) scheduleData[dk] = {};
        const d = mgrDays[dk];
        // Flat sorted array for any code that needs all manager events
        scheduleData[dk].managers = [
          ...(d.ashley || []),
          ...(d.brooke || []),
          ...(d.mgr    || []),
        ].sort((a, b) => a.startMs - b.startMs);
        // Keep streams separate so the day-card can label Ashley / Brooke / General
        scheduleData[dk]._mgrStreams = {
          ashley: d.ashley || [],
          brooke: d.brooke || [],
          mgr:    d.mgr    || [],
        };
      });
    }
    setStatus('schedule', 'live', `Schedule: loaded`);
    renderSchedule();
  } else {
    setStatus('schedule', 'error', `Schedule: ${scheduleRes.reason.message}`);
  }

  // The bundle above only ever covered Clients/Schedule/Manager
  // Schedule. Crew, Time Cards, Login Log, and Notes are each loaded
  // lazily on first tab visit (see switchTab()) and, once loaded,
  // never re-fetch on their own -- without this, clicking Refresh
  // while looking at any of those tabs does nothing visible at all,
  // despite the button implying it refreshes the whole dashboard.
  // Only forces the one tab actually being looked at, not all four,
  // so Refresh doesn't fire needless requests for tabs the owner
  // isn't even on.
  if (forceFresh) {
    const activeTab = document.querySelector('.nav-tab.active');
    const tab = activeTab && activeTab.dataset.tab;
    if (tab === 'crew')      { crewLoaded = false; loadCrew(); }
    if (tab === 'timecards') { timeCardsLoaded = false; loadTimeCards(); }
    if (tab === 'logins')    { loginsLoaded = false; loadLoginLog(); }
    if (tab === 'notes')     { notesData = null; loadNotes(); }
  }

  document.querySelector('.reload-btn').disabled = false;
}

// =============================================================
// SECTION 4 — TAB NAVIGATION
// =============================================================
function switchTab(tab) {
  // If leaving the Notes tab with unsaved changes, discard them and
  // restore the last-loaded/saved state. The owner explicitly did not
  // click Save, so returning to this tab later should show the real
  // saved notes, not a lingering edit that only ever existed in memory.
  const leavingNotesDirty = tab !== 'notes'
    && document.getElementById('tab-notes').classList.contains('active')
    && notesDirty;
  if (leavingNotesDirty) discardUnsavedNotes();

  document.querySelectorAll('.nav-tab').forEach(t => t.classList.remove('active'));
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
  document.querySelector(`[data-tab="${tab}"]`).classList.add('active');
  document.getElementById(`tab-${tab}`).classList.add('active');
  // Lazy-load on first visit
  if (tab === 'notes'   && !notesData)    loadNotes();
  if (tab === 'logins'  && !loginsLoaded) loadLoginLog();
  if (tab === 'crew'    && !crewLoaded)   loadCrew();
  if (tab === 'timecards' && !timeCardsLoaded) loadTimeCards();
  if (tab === 'timecards') { tcApplyTodayCollapsed(); loadTodayBoard(); }
  if (tab === 'scheduler' && typeof schedInit === 'function') schedInit();
}

function discardUnsavedNotes() {
  if (notesPristine) notesData = JSON.parse(JSON.stringify(notesPristine));
  notesDirty = false;
  notesUndoReset();
  const btn = document.getElementById('notes-save-btn');
  if (btn) btn.classList.remove('unsaved');
  if (currentTeam === 'leads') renderLeadsEditor(); else renderNotesEditor();
}

// =============================================================
// SECTION 5 — SCHEDULE TAB
// =============================================================
function schedWeekOffset(delta) {
  schedWeekDelta += delta;
  renderSchedule();
}

function getWeekDates(delta) {
  const now  = new Date();
  const dow  = now.getDay();
  const monday = new Date(now);
  monday.setDate(now.getDate() - (dow === 0 ? 6 : dow - 1) + delta * 7);
  const days = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(monday);
    d.setDate(monday.getDate() + i);
    days.push(d);
  }
  return days;
}

function dateKey(d) {
  // Use local date components — toISOString() returns UTC which is off-by-one
  // for US timezones, causing Monday to appear as Sunday in the schedule.
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}

function renderSchedule() {
  const days  = getWeekDates(schedWeekDelta);
  const today = dateKey(new Date());

  // Week label
  const start = days[0].toLocaleDateString('en-US', { month:'short', day:'numeric' });
  const end   = days[6].toLocaleDateString('en-US', { month:'short', day:'numeric', year:'numeric' });
  document.getElementById('sched-week-label').textContent = `${start} – ${end}`;

  const grid = document.getElementById('schedule-grid');

  // ── Day-card layout ───────────────────────────────────────
  // Each weekday gets its own card. Inside each card the four
  // teams are stacked as labeled rows. Works on phone (single
  // column) and desktop (2-column card grid).
  const teams = [
    { key: 't1',       label: 'Maintenance — Team 1', cls: 't1' },
    { key: 't2',       label: 'Maintenance — Team 2', cls: 't2' },
    { key: 't3',       label: 'Maintenance — Team 3', cls: 't3' },
    { key: 'tInstall', label: 'Install Team',         cls: 'install' },
    { key: 'managers', label: 'Managers',             cls: 'mgr' },
  ];

  // Only weekdays (Mon–Fri)
  const weekdays = days.filter(d => d.getDay() !== 0 && d.getDay() !== 6);

  let html = '<div class="day-card-grid">';

  weekdays.forEach(day => {
    const dk      = dateKey(day);
    const dayData = scheduleData[dk] || {};
    const isToday = dk === today;
    const dayLabel = day.toLocaleDateString('en-US', { weekday:'long', month:'short', day:'numeric' });

    html += `<div class="day-card${isToday ? ' day-card-today' : ''}">
      <div class="day-card-header">
        <span class="day-card-name">${dayLabel}</span>
        ${isToday ? '<span class="today-badge">today</span>' : ''}
      </div>`;

    teams.forEach(t => {
      const jobs = dayData[t.key] || [];

      // For managers, group by stream (ashley / brooke / mgr general)
      // For other teams, flat list
      let teamHtml = '';
      if (t.key === 'managers') {
        const mgrDay = (scheduleData[dk] || {})._mgrStreams;
        const streams = [
          { label: 'Ashley',       events: (scheduleData[dk]?._mgrStreams?.ashley || []) },
          { label: 'Brooke',       events: (scheduleData[dk]?._mgrStreams?.brooke || []) },
          { label: 'All Managers', events: (scheduleData[dk]?._mgrStreams?.mgr    || []) },
        ];
        // Only render streams with events, unless all are empty
        const hasAny = streams.some(s => s.events.length);
        if (!hasAny) {
          teamHtml = '<div class="dc-empty">—</div>';
        } else {
          streams.forEach(s => {
            if (!s.events.length) return;
            teamHtml += `<div class="dc-stream-label">${s.label}</div>`;
            s.events.forEach(j => {
              const hrs = j.dur ? `<span class="sched-dur">${esc(j.dur)}</span>` : '';
              teamHtml += `<div class="sched-job mgr">
                <div class="sched-job-client">${esc(j.title || '—')}</div>
                <div class="sched-job-meta">${j.allDay ? 'All day' : esc(j.time)} ${hrs}</div>
              </div>`;
            });
          });
        }
      } else {
        if (!jobs.length) {
          teamHtml = '<div class="dc-empty">—</div>';
        } else {
          jobs.forEach(j => {
            const hrs = j.dur ? `<span class="sched-dur">${esc(j.dur)}</span>` : '';
            teamHtml += `<div class="sched-job">
              <div class="sched-job-client">${esc(j.client || j.title || '—')}</div>
              <div class="sched-job-meta">${j.allDay ? 'All day' : esc(j.time)} ${hrs}</div>
            </div>`;
          });
        }
      }

      html += `<div class="dc-team dc-${t.cls}">
        <div class="dc-team-label ${t.cls}">${t.label}</div>
        <div class="dc-team-jobs">${teamHtml}</div>
      </div>`;
    });

    html += `</div>`; // close day-card
  });

  html += '</div>'; // close day-card-grid
  grid.innerHTML = html;
}

// =============================================================
// SECTION 6 — CLIENTS TAB
// =============================================================
let _clientSortOrder = 'name'; // 'name' | 'active' | 'interval'

// Not alphabetical -- "Annual, Bi-Monthly, Monthly, Quarterly" isn't a
// meaningful order for a human scanning by visit frequency. Ranked
// most-to-least frequent instead; anything unrecognized (blank, a
// typo, "Install") sorts after all the known ones, alphabetically
// among themselves so it's still predictable rather than random.
const VISIT_INTERVAL_RANK = { 'monthly': 0, 'bi-monthly': 1, 'quarterly': 2, 'annual': 3, 'install': 4 };

function setClientSortOrder(order) {
  _clientSortOrder = order;
  renderClients(document.getElementById('client-search').value);
}

function sortClients(list, order) {
  const byName = (a, b) => (a['Name(s)'] || '').localeCompare(b['Name(s)'] || '');
  const sorted = [...list];

  if (order === 'active') {
    sorted.sort((a, b) => {
      const aActive = a['Active'] === '\u2713' ? 0 : 1;
      const bActive = b['Active'] === '\u2713' ? 0 : 1;
      return aActive !== bActive ? aActive - bActive : byName(a, b);
    });
  } else if (order === 'interval') {
    sorted.sort((a, b) => {
      const aRank = VISIT_INTERVAL_RANK[(a['Visit Interval'] || '').trim().toLowerCase()];
      const bRank = VISIT_INTERVAL_RANK[(b['Visit Interval'] || '').trim().toLowerCase()];
      const aR = aRank === undefined ? 99 : aRank;
      const bR = bRank === undefined ? 99 : bRank;
      return aR !== bR ? aR - bR : byName(a, b);
    });
  } else {
    sorted.sort(byName);
  }
  return sorted;
}

// Group header shown above the first card of each group when sorted
// by Active or Visit Interval -- makes the grouping visible rather
// than just implicit in the ordering. No header for plain name sort,
// where grouping doesn't apply.
function clientGroupLabel(c, order) {
  if (order === 'active') return c['Active'] === '\u2713' ? 'Active' : 'Inactive';
  if (order === 'interval') return (c['Visit Interval'] || '').trim() || 'No interval set';
  return null;
}

function renderClients(query) {
  const list = document.getElementById('client-list');
  const q    = (query || '').toLowerCase().trim();

  const filtered = q
    ? allClients.filter(c =>
        (c['Name(s)']||'').toLowerCase().includes(q) ||
        (c['Address']||'').toLowerCase().includes(q) ||
        (c['Phone']||'').toLowerCase().includes(q))
    : allClients;

  const sorted = sortClients(filtered, _clientSortOrder);

  if (!sorted.length) {
    list.innerHTML = `<div class="empty-state">No clients found</div>`;
    return;
  }

  let lastGroup = undefined;
  list.innerHTML = sorted.map(c => {
    const active = c['Active'] === '✓';
    const name   = c['Name(s)'] || '—';
    const addr   = c['Address'] || '';
    const phone  = c['Phone']   || '';
    const notes  = c['General Service Notes'] || '';
    const cid    = c['Client ID'] || '';

    const group = clientGroupLabel(c, _clientSortOrder);
    const groupHtml = (group !== null && group !== lastGroup)
      ? `<div class="client-group-header">${esc(group)}</div>`
      : '';
    lastGroup = group;

    return `${groupHtml}<div class="client-row" onclick="openProfile('${esc(cid)}')">
      <div class="client-row-main">
        <div class="client-row-name">${esc(name)}</div>
        <div class="client-row-meta">
          ${addr  ? `<span>&#128205; ${esc(addr)}</span>` : ''}
          ${phone ? `<span>&#128222; ${esc(phone)}</span>` : ''}
        </div>
        ${notes ? `<div class="client-row-notes">${esc(notes.slice(0,100))}${notes.length>100?'…':''}</div>` : ''}
      </div>
      <div class="client-row-right">
        ${cid ? `<span class="client-id-badge">${esc(cid)}</span>` : ''}
        <span class="active-badge ${active?'active':'inactive'}">${active?'Active':'Inactive'}</span>
      </div>
    </div>`;
  }).join('');
}

function filterClients(q) {
  renderClients(q);
}

// One-click Google Maps link for a client's address — same approach as
// the crew panel's renderAddressLink() (crew_render.js). The
// "?api=1&query=" search-URL form needs no API key and works with a
// raw human-typed address string, no geocoding needed.
function renderAddressLink(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  const mapsUrl = 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(text);
  return `<a class="addr-a" href="${mapsUrl}" target="_blank" rel="noopener">${esc(text)}</a>`;
}

// Tap-to-call phone links — same pattern/regex as the crew panel's
// renderPhoneLinks() (crew_render.js), since the client Phone field is
// just as human-entered here: multiple numbers, name labels,
// extensions, en dashes instead of hyphens, etc.
const PHONE_PATTERN = /\(?\d{3}\)?[-.\s–—]?\d{3}[-.\s–—]?\d{4}(?:\s*(?:x|ext\.?)\s*\d+)?/gi;
function renderPhoneLinks(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  return esc(text).replace(PHONE_PATTERN, m => {
    const stripped = m.replace(/\s*(?:x|ext\.?)\s*\d+\s*$/i, '');
    const dialable = stripped.replace(/[^\d+]/g, '');
    return `<a class="phone-a" href="tel:${dialable}">${m}</a>`;
  });
}

// ── Client Profile Modal ───────────────────────────────────
function openProfile(clientId) {
  const c = allClients.find(x => x['Client ID'] === clientId);
  if (!c) return;
  currentEditId = clientId;

  document.getElementById('profile-modal-title').textContent = c['Name(s)'] || 'Client Profile';

  const fields = [
    ['Client ID',            c['Client ID']],
    ['Address',              c['Address']],
    ['Phone',                c['Phone']],
    ['Email',                c['Email']],
    ['Visit Interval',       c['Visit Interval']],
    ['Labor Hours',          c['Labor Hours']],
    ['Scheduling Notes',     c['Scheduling Notes']],
    ['General Service Notes',c['General Service Notes']],
    ['Gate / Access',        c['Gate / Access']],
    ['Irrigation Notes',     c['Irrigation Notes']],
    ['Dogs / Animals',       c['Dogs / Animals']],
    ['Billing Notes',        c['Billing Notes']],
  ];

  let body = `<div class="profile-fields">`;
  fields.forEach(([label, val]) => {
    if (!val && label !== 'Email') return;
    let display;
    if (label === 'Email') {
      display = val
        ? `<a href="mailto:${esc(val)}" style="color:var(--g)">${esc(val)}</a>`
        : `<span style="color:var(--ink3);font-style:italic">not on file</span>`;
    } else if (label === 'Address') {
      display = renderAddressLink(val);
    } else if (label === 'Phone') {
      display = renderPhoneLinks(val);
    } else {
      display = esc(val);
    }
    body += `<div class="profile-row">
      <span class="profile-label">${esc(label)}</span>
      <span class="profile-val">${display}</span>
    </div>`;
  });
  // Reference files (Client Docs): row stays hidden until the live list
  // arrives, and is only shown if the client has any.
  body += `<div class="profile-row" id="profile-docs-row" style="display:none">
      <span class="profile-label">Reference Files</span>
      <span class="profile-val" id="profile-docs-list"></span>
    </div>`;
  body += `</div>`;

  document.getElementById('profile-modal-body').innerHTML = body;
  document.getElementById('profile-modal').classList.add('open');
  document.body.style.overflow = 'hidden';
  loadProfileReferenceFiles(clientId);
}

async function loadProfileReferenceFiles(clientId) {
  try {
    const r = await ownerFetch('ownerClientDocs', '&clientId=' + encodeURIComponent(clientId));
    if (currentEditId !== clientId) return;            // another client was opened meanwhile
    const row = document.getElementById('profile-docs-row');
    const list = document.getElementById('profile-docs-list');
    const files = r.files || [];
    if (!row || !list || !files.length) return;
    list.innerHTML = files.map(f => {
      const url = `${SCRIPT_URL}/owner/clients/docs/file/${encodeURIComponent(f.id)}?id_token=${encodeURIComponent(getIdToken())}`;
      return `<div><a href="${esc(url)}" target="_blank" rel="noopener" style="color:var(--g)">${esc(f.name)}</a>` +
             ` <span style="color:var(--ink3);font-size:var(--fs-small)">${esc(_cfSizeLabel(f.size || 0))}</span></div>`;
    }).join('');
    row.style.display = '';
  } catch (e) {
    console.warn('Reference files unavailable:', e.message);   // profile still works without them
  }
}

// ── Modal overlay click-to-dismiss ──────────────────────────────
// A plain onclick="if (e.target === overlay) close()" check isn't
// enough on its own: per the DOM click-event spec, "click" fires on
// the deepest common ancestor of the mousedown target and the mouseup
// target — so starting a text selection inside a modal's content
// (e.g. dragging to select text in the Morning Notes editor) and
// releasing the mouse past the overlay backdrop computes e.target as
// the OVERLAY itself (the common ancestor of "deep inside the
// content" and "the backdrop"), even though the user never intended
// to dismiss the modal, just to select text. Tracking whether the
// MOUSEDOWN itself started on the backdrop (not inside the modal's
// content) closes that gap: dismissal now requires the whole
// gesture — both the mousedown and the resulting click — to
// originate on the backdrop, not just end up computing that way.
// Shared across all three modals (client, profile, note editor),
// which each wire onmousedown="_modalOverlayMouseDown(event)" +
// onclick="closeXModal(event)" on their overlay div.
let _modalOverlayMouseDownOnBackdrop = false;

function _modalOverlayMouseDown(event) {
  _modalOverlayMouseDownOnBackdrop = (event.target === event.currentTarget);
}

function closeProfileModal(e) {
  if (e && (e.target !== document.getElementById('profile-modal') || !_modalOverlayMouseDownOnBackdrop)) return;
  document.getElementById('profile-modal').classList.remove('open');
  document.body.style.overflow = '';
}

// ── Add / Edit Client Modal ────────────────────────────────
function openAddClient() {
  currentEditId = null;
  document.getElementById('client-modal-title').textContent = 'Add Client';
  clearClientForm();
  cfDocsReset(null);
  document.getElementById('cf-delete-btn').style.display = 'none';
  document.getElementById('client-modal').classList.add('open');
  document.body.style.overflow = 'hidden';
  document.getElementById('cf-name').focus();
}

function editCurrentClient() {
  const c = allClients.find(x => x['Client ID'] === currentEditId);
  if (!c) return;
  closeProfileModal();

  document.getElementById('client-modal-title').textContent = 'Edit Client — ' + (c['Name(s)']||'');
  document.getElementById('cf-name').value         = c['Name(s)']              || '';
  document.getElementById('cf-address').value      = c['Address']              || '';
  document.getElementById('cf-phone').value        = c['Phone']                || '';
  document.getElementById('cf-email').value        = c['Email']                || '';
  document.getElementById('cf-interval').value     = c['Visit Interval']       || '';
  document.getElementById('cf-hours').value        = c['Labor Hours']          || '';
  document.getElementById('cf-active').value       = c['Active']               || '';
  document.getElementById('cf-service-notes').value= c['General Service Notes']|| '';
  document.getElementById('cf-gate').value         = c['Gate / Access']        || '';
  document.getElementById('cf-irrigation').value   = c['Irrigation Notes']     || '';
  document.getElementById('cf-dogs').value         = c['Dogs / Animals']       || '';
  document.getElementById('cf-scheduling').value   = c['Scheduling Notes']     || '';
  document.getElementById('cf-billing').value      = c['Billing Notes']        || '';

  cfDocsReset(currentEditId);
  document.getElementById('cf-delete-btn').style.display = 'inline-block';
  document.getElementById('client-modal').classList.add('open');
  document.body.style.overflow = 'hidden';
}

function closeClientModal(e) {
  if (e && (e.target !== document.getElementById('client-modal') || !_modalOverlayMouseDownOnBackdrop)) return;
  document.getElementById('client-modal').classList.remove('open');
  document.body.style.overflow = '';
}

function clearClientForm() {
  ['cf-name','cf-address','cf-phone','cf-email','cf-interval','cf-hours',
   'cf-service-notes','cf-gate','cf-irrigation','cf-dogs','cf-scheduling','cf-billing']
    .forEach(id => {
      const el = document.getElementById(id);
      if (el) el.value = '';
    });
  document.getElementById('cf-active').value = '✓';
}

// ── Client Docs (attach reference files to a client) ───────────────
// Files picked here are held in memory until Save Client, then uploaded
// one request each into the client's "Reference Docs" Drive folder (so a
// brand-new client's folder exists by then). Existing files are listed
// live from Drive when an existing client is opened. Crew see them in the
// "Client Docs" drop-down on the client card (crew/js/client_docs.js).
const CF_DOC_MAX_BYTES = 8 * 1024 * 1024;
// Any file type except web pages, scripts and programs (the server enforces
// the same list; this just gives the message up front).
const CF_DOC_BLOCKED_EXT = new Set(['html','htm','xhtml','shtml','svg','svgz','xml','xsl','xslt','mht','mhtml',
  'js','mjs','cjs','jsx','ts','wasm','swf','exe','msi','bat','cmd','com','scr','ps1','psm1','vbs','vbe','wsf','jar','apk','app','dmg','sh','lnk','reg','dll','php','asp','aspx','jsp']);
let cfStagedDocs = [];       // File objects waiting for Save Client
let cfDocsClientId = null;   // client whose existing files are listed

function _cfDocExt(name) { return (String(name).split('.').pop() || '').toLowerCase(); }
function _cfDocMime(file) { return file.type || 'application/octet-stream'; }
function _cfSizeLabel(n) { return n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB'; }

async function cfDocsReset(clientId) {
  cfStagedDocs = [];
  cfDocsClientId = clientId || null;
  const input = document.getElementById('cf-docs-input');
  if (input) input.value = '';
  cfDocsRenderStaged();
  const box = document.getElementById('cf-docs-existing');
  box.innerHTML = '';
  if (!clientId) return;
  box.innerHTML = '<div class="cf-docs-hint">Loading files…</div>';
  try {
    const r = await ownerFetch('ownerClientDocs', '&clientId=' + encodeURIComponent(clientId));
    if (cfDocsClientId !== clientId) return;   // modal moved on to another client
    cfDocsRenderExisting(r.files || []);
  } catch (e) {
    box.innerHTML = '<div class="cf-docs-hint">Could not load this client\'s files: ' + esc(e.message) + '</div>';
  }
}

function cfDocsRenderExisting(files) {
  const box = document.getElementById('cf-docs-existing');
  box.innerHTML = files.map(f => {
    const url = `${SCRIPT_URL}/owner/clients/docs/file/${encodeURIComponent(f.id)}?id_token=${encodeURIComponent(getIdToken())}`;
    return `<div class="cf-doc-row">
      <a class="cf-doc-name" href="${esc(url)}" target="_blank" rel="noopener" title="${esc(f.name)}">${esc(f.name)}</a>
      <span class="cf-doc-meta">${esc(_cfSizeLabel(f.size || 0))}</span>
      <button type="button" class="cf-doc-x" title="Remove" onclick="cfDocsDelete('${esc(f.id)}', this)">&#10005;</button>
    </div>`;
  }).join('');
}

function cfDocsRenderStaged() {
  document.getElementById('cf-docs-staged').innerHTML = cfStagedDocs.map((f, i) =>
    `<div class="cf-doc-row staged">
      <span class="cf-doc-name" style="color:var(--ink)" title="${esc(f.name)}">${esc(f.name)}</span>
      <span class="cf-doc-meta">${esc(_cfSizeLabel(f.size))} &middot; added on Save</span>
      <button type="button" class="cf-doc-x" title="Don't add" onclick="cfDocsUnstage(${i})">&#10005;</button>
    </div>`).join('');
}

function cfDocsPicked(input) {
  Array.from(input.files || []).forEach(f => {
    if (CF_DOC_BLOCKED_EXT.has(_cfDocExt(f.name))) { showToast(`${f.name}: .${_cfDocExt(f.name)} files can't be attached (web pages, scripts and programs). Save it as a PDF or photo instead.`); return; }
    if (!f.type.startsWith('image/') && f.size > CF_DOC_MAX_BYTES) { showToast(`${f.name} is over 8 MB`); return; }
    cfStagedDocs.push(f);
  });
  input.value = '';
  cfDocsRenderStaged();
}

function cfDocsUnstage(i) { cfStagedDocs.splice(i, 1); cfDocsRenderStaged(); }

async function cfDocsDelete(fileId, btn) {
  if (!confirm('Remove this file from the client\'s documents? It goes to the Drive Trash and can be restored from there.')) return;
  btn.disabled = true;
  try {
    await ownerPost('ownerDeleteClientDoc', { fileId }, 20000);
    btn.closest('.cf-doc-row').remove();
    showToast('File removed ✓');
  } catch (e) {
    btn.disabled = false;
    showToast('Could not remove file: ' + e.message);
  }
}

// Reads a File as base64. Large photos are downsized (max 2000px, JPEG)
// so a 6 MB phone picture becomes a few hundred KB; anything that can't
// be decoded in the browser (e.g. HEIC) is sent as-is if it fits.
function _cfDocPayload(file) {
  const readBase64 = (blob) => new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onerror = () => reject(new Error('could not read file'));
    r.onload = () => resolve(String(r.result).split(',')[1] || '');
    r.readAsDataURL(blob);
  });
  const asIs = async () => {
    if (file.size > CF_DOC_MAX_BYTES) throw new Error('over 8 MB');
    return { name: file.name, mimeType: _cfDocMime(file), base64: await readBase64(file) };
  };
  if (!file.type.startsWith('image/') || file.type === 'image/gif' || file.size < 1.2 * 1048576) return asIs();
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onerror = () => { URL.revokeObjectURL(url); resolve(asIs()); };
    img.onload = () => {
      URL.revokeObjectURL(url);
      const max = 2000;
      let w = img.naturalWidth, h = img.naturalHeight;
      if (w > max || h > max) { if (w >= h) { h = Math.round(h * max / w); w = max; } else { w = Math.round(w * max / h); h = max; } }
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      c.getContext('2d').drawImage(img, 0, 0, w, h);
      const data = c.toDataURL('image/jpeg', 0.85).split(',')[1] || '';
      resolve({ name: file.name.replace(/\.[^.]+$/, '') + '.jpg', mimeType: 'image/jpeg', base64: data });
    };
    img.src = url;
  });
}

// Uploads everything staged for `clientId`; returns a list of
// "name (reason)" strings for the ones that failed (empty = all good).
async function cfDocsUploadStaged(clientId, btn) {
  const files = cfStagedDocs.slice();
  const failures = [];
  for (let i = 0; i < files.length; i++) {
    if (btn) btn.textContent = `Uploading ${i + 1}/${files.length}…`;
    try {
      const payload = await _cfDocPayload(files[i]);
      await ownerPost('ownerUploadClientDoc', { clientId, ...payload }, 60000);
    } catch (e) {
      failures.push(`${files[i].name} (${e.message})`);
    }
  }
  cfStagedDocs = [];
  return failures;
}

async function saveClient() {
  const name = document.getElementById('cf-name').value.trim();
  if (!name) { showToast('Client name is required'); return; }

  const saveBtn = document.querySelector('#client-modal .fbtn-save');
  saveBtn.disabled = true;
  saveBtn.textContent = 'Saving…';

  const payload = {
    clientId:     currentEditId || null,
    name,
    address:      document.getElementById('cf-address').value.trim(),
    phone:        document.getElementById('cf-phone').value.trim(),
    email:        document.getElementById('cf-email').value.trim(),
    interval:     document.getElementById('cf-interval').value,
    laborHours:   document.getElementById('cf-hours').value.trim(),
    active:       document.getElementById('cf-active').value,
    serviceNotes: document.getElementById('cf-service-notes').value.trim(),
    gate:         document.getElementById('cf-gate').value.trim(),
    irrigation:   document.getElementById('cf-irrigation').value.trim(),
    dogs:         document.getElementById('cf-dogs').value.trim(),
    scheduling:   document.getElementById('cf-scheduling').value.trim(),
    billing:      document.getElementById('cf-billing').value.trim(),
  };

  try {
    // 20s, not the default 7s — adding a new client is one of the
    // heaviest operations in the app (Drive folder + subfolders + a
    // whole new Historical Data Google Sheet, on top of the row write),
    // and the default timeout was tight enough for it to occasionally
    // time out client-side even though the server finished fine.
    const result = await ownerPost('ownerSaveClient', payload, 20000);
    const docFailures = await cfDocsUploadStaged(result.clientId || currentEditId, saveBtn);
    if (docFailures.length) {
      showToast((currentEditId ? 'Client updated' : `Client added (${result.clientId})`) +
        `, but ${docFailures.length} file(s) did not upload: ` + docFailures.join('; ') +
        '. Open the client and add them again.');
    } else {
      showToast(currentEditId ? 'Client updated ✓' : `Client added ✓ (${result.clientId})`);
    }
    closeClientModal();
    // Clear cache and reload clients
    sessionStorage.removeItem('oc_cache_ownerClients');
    const fresh = await ownerFetch('ownerClients');
    allClients = _sortClientsByName(fresh.clients || []);
    renderClients(document.getElementById('client-search').value || '');
    populateClientFilter();
  } catch(err) {
    showToast('Save failed: ' + err.message);
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = 'Save Client';
  }
}

// Archives the client currently open in the edit modal (see
// ownerDeleteClient() in OwnerPortal.gs) — moves their row to the
// Retired Clients tab rather than deleting it outright, so Drive
// folder/records/history stay intact and the row is recoverable by
// moving it back manually. A confirm() dialog gates this since it's
// otherwise a single click away with no in-app undo, same pattern as
// the Login Log's "Clear" button (clearCrewLoginLog() above).
async function deleteCurrentClient() {
  if (!currentEditId) return;
  const c    = allClients.find(x => x['Client ID'] === currentEditId);
  const name = (c && c['Name(s)']) || 'this client';
  if (!confirm(`Delete ${name}? This moves them out of the active client list into Retired Clients — their Drive folder and records stay intact, but this can't be undone from within the app.`)) return;

  const delBtn = document.getElementById('cf-delete-btn');
  delBtn.disabled = true;
  delBtn.textContent = 'Deleting…';

  try {
    // 20s, not the default 7s — same requestCachePublish_() reasoning
    // as ownerSaveClient/saveClient above.
    await ownerPost('ownerDeleteClient', { clientId: currentEditId }, 20000);
    showToast('Client deleted ✓');
    closeClientModal();
    sessionStorage.removeItem('oc_cache_ownerClients');
    const fresh = await ownerFetch('ownerClients');
    allClients = _sortClientsByName(fresh.clients || []);
    renderClients(document.getElementById('client-search').value || '');
    populateClientFilter();
  } catch(err) {
    showToast('Delete failed: ' + err.message);
  } finally {
    delBtn.disabled = false;
    delBtn.textContent = 'Delete Client';
  }
}

// =============================================================
// SECTION 7 — WORK DOCUMENTS TAB
// =============================================================

// MIME type → human label + icon
const MIME_LABELS = {
  'application/vnd.google-apps.document':     { label: 'Doc',      icon: '📄' },
  'application/vnd.google-apps.spreadsheet':  { label: 'Sheet',    icon: '📊' },
  'application/pdf':                          { label: 'PDF',      icon: '📋' },
  'image/jpeg':                               { label: 'Photo',    icon: '🖼️' },
  'image/png':                                { label: 'Photo',    icon: '🖼️' },
  'image/heic':                               { label: 'Photo',    icon: '🖼️' },
};

function mimeInfo(mimeType) {
  return MIME_LABELS[mimeType] || { label: 'File', icon: '📎' };
}

function populateClientFilter() {
  const sel = document.getElementById('records-filter-client');
  const cur = sel.value;
  sel.innerHTML = '';
  const names = [...new Set(allClients.map(c => c['Name(s)']).filter(Boolean))].sort();
  names.forEach(n => {
    const opt = document.createElement('option');
    opt.value = n;
    opt.textContent = n;
    if (n === cur) opt.selected = true;
    sel.appendChild(opt);
  });
}

async function loadDocuments() {
  const clientName = document.getElementById('records-filter-client').value;
  const days       = parseInt(document.getElementById('records-filter-days').value) || 0;
  const list       = document.getElementById('records-list');

  if (!clientName) {
    list.innerHTML = `<div class="empty-state">Select a client to view their documents.</div>`;
    setStatus('records', 'live', 'Documents: ready');
    return;
  }

  list.innerHTML = `<div class="empty-state">
    <span class="doc-loading-spinner"></span> Loading documents…
  </div>`;
  setStatus('records', 'loading', 'Documents: loading…');

  try {
    const data = await ownerPost('ownerGetDocuments', { clientName, days });
    const docs = data.documents || [];

    setStatus('records', 'live', `Documents: ${docs.length} found`);

    if (!docs.length) {
      const period = days > 0 ? ` in the last ${days} days` : '';
      list.innerHTML = `<div class="empty-state">No documents found for ${esc(clientName)}${period}.</div>`;
      return;
    }

    list.innerHTML = docs.map(d => docRow(d)).join('');

  } catch(err) {
    setStatus('records', 'error', 'Documents: error');
    list.innerHTML = `<div class="empty-state">Failed to load documents: ${esc(err.message)}</div>`;
  }
}

function docRow(d) {
  const { label, icon } = mimeInfo(d.mimeType);
  return `<div class="doc-row">
    <span class="doc-icon">${icon}</span>
    <div class="doc-info">
      <a class="doc-name" href="${esc(d.url)}" target="_blank" rel="noopener">${esc(d.name)}</a>
    </div>
    <span class="doc-meta">
      <span class="doc-type">${esc(label)}</span>
      <span class="doc-date">${esc(d.modified)}</span>
    </span>
  </div>`;
}

// =============================================================
// SECTION 8 — MORNING NOTES TAB
// =============================================================

let notesData     = null;   // { t1, t2, t3, install } — sections per team
let notesPristine = null;   // deep-cloned snapshot of the last loaded/saved state
let currentTeam   = 't1';   // which team tab is active
let notesDirty    = false;  // unsaved changes flag
// Notes prepared in advance (backend lib/scheduledNotes.js). notesDate is
// null for today, or 'YYYY-MM-DD' for a later date being prepared.
let notesDate          = null;
let notesToday         = null;   // today's date per the server (Pacific)
let notesScheduledTabs = [];     // tabs with notes saved for exactly notesDate
let notesWaiting       = [];     // [{ date, tab, savedBy, savedAt }] all notes waiting for a later date

const NOTES_TEAM_LABELS = {
  t1: 'Maint Team 1', t2: 'Maint Team 2', t3: 'Maint Team 3',
  install: 'Install', allcrew: 'All Crew', managers: 'Managers', leads: 'Leads'
};

// ── Note item rich-text sanitizer ───────────────────────────────
// Note items are stored as small HTML fragments (bold/italic/font-size/
// color, plus http(s) hyperlinks) instead of plain text, so the owner can format them via
// the Note Editor popup below. This allow-list keeps that safe and
// keeps the stored HTML predictable — nothing else survives a save,
// including anything pasted in from elsewhere. It's applied again at
// render time too (defensively — in case a cell was ever hand-edited
// directly in Google Sheets rather than through this editor).
const NOTE_ALLOWED_TAGS = new Set(['B','STRONG','I','EM','SPAN','BR','A']);

// Pressing Enter in a contenteditable makes the browser wrap each line in
// a <div> (or <p>), which the allow-list below would otherwise unwrap and
// so glue the lines together. Turn those wrappers into <br> line breaks
// first. Each block counts as one line: a <br> goes before it if text
// precedes it, and after it unless it already ends in its own <br>
// (Chrome's empty line is <div><br></div>).
function _noteBlocksToBreaks(root) {
  const isBlock = n => n && n.nodeType === 1 && (n.tagName === 'DIV' || n.tagName === 'P');
  root.querySelectorAll('div, p').forEach(b => {
    const doc = b.ownerDocument;
    const prev = b.previousSibling;
    if (prev && !isBlock(prev) && !(prev.nodeType === 1 && prev.tagName === 'BR')) {
      b.parentNode.insertBefore(doc.createElement('br'), b);
    }
    const last = b.lastChild;
    const endsWithBr = last && last.nodeType === 1 && last.tagName === 'BR';
    if (b.nextSibling && !endsWithBr) {
      b.parentNode.insertBefore(doc.createElement('br'), b.nextSibling);
    }
  });
}

function sanitizeNoteHtml(html) {
  // DOMParser builds an inert document, so nothing in `html` (e.g. an
  // <img onerror=...>) can execute while it is being parsed.
  const tmp = new DOMParser().parseFromString('<body>' + (html || '') + '</body>', 'text/html').body;
  _noteBlocksToBreaks(tmp);

  // Replace `node` with its children and return the first child, so the
  // walk continues INTO the moved children (they must be sanitized too).
  function unwrap(parent, node) {
    const first = node.firstChild;
    while (node.firstChild) parent.insertBefore(node.firstChild, node);
    parent.removeChild(node);
    return first;
  }

  function walk(parent) {
    let node = parent.firstChild;
    while (node) {
      let next = node.nextSibling;
      if (node.nodeType === Node.ELEMENT_NODE) {
        const tag = node.tagName;
        if (tag === 'SCRIPT' || tag === 'STYLE') {
          parent.removeChild(node);
        } else if (!NOTE_ALLOWED_TAGS.has(tag)) {
          // Disallowed element — unwrap it, keep its text/children
          next = unwrap(parent, node) || next;
        } else if (tag === 'SPAN') {
          const color    = node.style.color;
          const fontSize = node.style.fontSize;
          [...node.attributes].forEach(a => node.removeAttribute(a.name));
          let style = '';
          if (color)    style += `color:${color};`;
          if (fontSize) style += `font-size:${fontSize};`;
          if (style) {
            node.setAttribute('style', style);
            walk(node);
          } else {
            // Empty span (no allowed style survived) — unwrap
            next = unwrap(parent, node) || next;
          }
        } else if (tag === 'A') {
          // Hyperlinks: http(s) only (blocks javascript:/data:/etc.),
          // no nested links, every other attribute dropped, always
          // opens in a new tab. A link that fails any check is
          // unwrapped to plain text rather than deleted.
          const href   = (node.getAttribute('href') || '').trim();
          const nested = !!parent.closest('a');
          [...node.attributes].forEach(a => node.removeAttribute(a.name));
          if (!nested && /^https?:\/\/\S+$/i.test(href)) {
            node.setAttribute('href', href);
            node.setAttribute('target', '_blank');
            node.setAttribute('rel', 'noopener noreferrer');
            walk(node);
          } else {
            next = unwrap(parent, node) || next;
          }
        } else {
          [...node.attributes].forEach(a => node.removeAttribute(a.name));
          walk(node);
        }
      } else if (node.nodeType !== Node.TEXT_NODE) {
        parent.removeChild(node); // comments, etc.
      }
      node = next;
    }
  }
  walk(tmp);
  return tmp.innerHTML.trim();
}

// ── Note Editor popup ────────────────────────────────────────────
// Opens on click of any note item (team sections or leads columns).
// Minimal toolbar — bold, italic, three font sizes, and a small preset
// color palette — applied via the Selection API rather than the
// deprecated document.execCommand, so the output is exactly the
// b/i/span[style] markup sanitizeNoteHtml() expects.
let _neTarget = null; // { kind:'section', si, ii } or { kind:'lead', ci, ii }

function openNoteEditor(si, ii) {
  _neTarget = { kind: 'section', si, ii };
  const item = notesData[currentTeam][si].items[ii] || '';
  _openNoteEditorModal(item);
}

function openNoteEditorLead(ci, ii) {
  _neTarget = { kind: 'lead', ci, ii };
  const item = notesData.leads.columns[ci][ii] || '';
  _openNoteEditorModal(item);
}

function _openNoteEditorModal(item) {
  const canvas = document.getElementById('note-editor-canvas');
  canvas.innerHTML = sanitizeNoteHtml(item);
  _neActiveSpan = null;
  document.getElementById('note-editor-modal').classList.add('open');
  document.body.style.overflow = 'hidden';
  canvas.focus();
}

function closeNoteEditor(e) {
  if (e && (e.target !== document.getElementById('note-editor-modal') || !_modalOverlayMouseDownOnBackdrop)) return;
  document.getElementById('note-editor-modal').classList.remove('open');
  document.body.style.overflow = '';
  _neTarget = null;
}

function saveNoteEditor() {
  if (!_neTarget) return;
  const canvas = document.getElementById('note-editor-canvas');
  const clean  = sanitizeNoteHtml(canvas.innerHTML);
  const target = _neTarget;
  if (target.kind === 'section') {
    updateItem(target.si, target.ii, clean);
  } else if (target.kind === 'sched') {
    schedNotesSet(clean); // Scheduler job form (owner_scheduler.js)
  } else {
    updateLeadItem(target.ci, target.ii, clean);
  }
  document.getElementById('note-editor-modal').classList.remove('open');
  document.body.style.overflow = '';
  _neTarget = null;
  if (target.kind === 'lead') renderLeadsEditor(); else if (target.kind === 'section') renderNotesEditor();
}

// Wraps the current selection inside the canvas with a new element built
// by makeEl(). With nothing selected, wraps the whole note instead —
// friendlier for these short single-line items than requiring a select-all.
function neWrapSelection(makeEl) {
  const canvas = document.getElementById('note-editor-canvas');
  const sel = window.getSelection();
  let range = null;
  if (sel.rangeCount) {
    const r = sel.getRangeAt(0);
    if (canvas.contains(r.commonAncestorContainer) && !r.collapsed) range = r;
  }
  if (!range) {
    range = document.createRange();
    range.selectNodeContents(canvas);
  }
  const el = makeEl();
  try {
    range.surroundContents(el);
  } catch (e) {
    // surroundContents throws if the range's boundaries cross element
    // edges awkwardly — fall back to extract-then-wrap.
    const frag = range.extractContents();
    el.appendChild(frag);
    range.insertNode(el);
  }
  const newRange = document.createRange();
  newRange.selectNodeContents(el);
  sel.removeAllRanges();
  sel.addRange(newRange);
  canvas.focus();
}

function neBold()          { neWrapSelection(() => document.createElement('b')); }
function neItalic()        { neWrapSelection(() => document.createElement('i')); }

// ── Hyperlinks ───────────────────────────────────────────────────
// Only http(s) links are allowed (sanitizeNoteHtml enforces the same
// rule on save and on every render, this just gives the owner a
// friendly message up front). Typed addresses with no scheme, e.g.
// "www.example.com", get https:// added. Returns the normalized URL,
// or null if it isn't a usable http(s) address.
function _neNormalizeUrl(raw) {
  let u = (raw || '').trim();
  if (!u) return null;
  if (!/^https?:\/\//i.test(u)) {
    if (/^(javascript|data|vbscript|mailto|tel|file|ftp|blob):/i.test(u)) return null;
    u = 'https://' + u;
  }
  try {
    const parsed = new URL(u);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    return parsed.href;
  } catch (e) {
    return null;
  }
}

// Link button. Three cases:
//  1. Cursor/selection is inside an existing link → edit its address
//     (blank address removes the link, keeping the text).
//  2. Text selected → wrap it in a new link.
//  3. Nothing selected → link the whole note (same convention as the
//     other toolbar buttons).
function neLink() {
  const canvas = document.getElementById('note-editor-canvas');
  const sel = window.getSelection();

  // Capture the range BEFORE prompt(), which can disturb the selection.
  let range = null;
  if (sel.rangeCount) {
    const r = sel.getRangeAt(0);
    if (canvas.contains(r.commonAncestorContainer)) range = r.cloneRange();
  }

  // Case 1: already inside a link?
  if (range) {
    let n = range.commonAncestorContainer;
    if (n.nodeType === Node.TEXT_NODE) n = n.parentNode;
    const existing = n && n.closest ? n.closest('a') : null;
    if (existing && canvas.contains(existing)) {
      const answer = prompt('Link address (leave blank to remove the link):',
                            existing.getAttribute('href') || '');
      if (answer === null) return;
      if (answer.trim() === '') {
        while (existing.firstChild) existing.parentNode.insertBefore(existing.firstChild, existing);
        existing.remove();
      } else {
        const url = _neNormalizeUrl(answer);
        if (!url) { alert('Please enter a valid web address starting with http:// or https://'); return; }
        existing.setAttribute('href', url);
      }
      _neActiveSpan = null;
      canvas.focus();
      return;
    }
  }

  // Cases 2 and 3: create a new link
  if (!range || range.collapsed) {
    range = document.createRange();
    range.selectNodeContents(canvas);
  }
  if (!range.toString().trim()) {
    alert('Type or select some text to turn into a link first.');
    return;
  }
  const answer = prompt('Link address (https://…):', 'https://');
  if (answer === null) return;
  const url = _neNormalizeUrl(answer);
  if (!url) { alert('Please enter a valid web address starting with http:// or https://'); return; }

  const a = document.createElement('a');
  a.setAttribute('href', url);
  try {
    range.surroundContents(a);
  } catch (e) {
    // Range crosses element boundaries — extract-then-wrap instead
    const frag = range.extractContents();
    a.appendChild(frag);
    range.insertNode(a);
  }
  // Links can't nest — flatten any anchors that ended up inside this one
  a.querySelectorAll('a').forEach(inner => {
    while (inner.firstChild) inner.parentNode.insertBefore(inner.firstChild, inner);
    inner.remove();
  });

  const newRange = document.createRange();
  newRange.selectNodeContents(a);
  sel.removeAllRanges();
  sel.addRange(newRange);
  _neActiveSpan = null;
  canvas.focus();
}
function neSize(size)      { neApplyStyle('fontSize', size); }
function neColor(color)    { neApplyStyle('color', color); }

// Size ladder for the -/+ buttons. 1 (normal) stores no font-size at
// all — same as today's untouched text. Each click steps one notch
// from wherever the current selection actually is, so repeated clicks
// keep growing/shrinking instead of snapping between two fixed values
// (which only ever looked like it worked "once": a second "+" click
// just reapplied the same 1.3em on top of itself, with no visible
// change).
const NE_SIZE_STEPS = [0.7, 0.85, 1, 1.15, 1.3, 1.5, 1.75];

function neSizeStep(dir) {
  const canvas = document.getElementById('note-editor-canvas');
  let currentEm = 1;

  if (_neActiveSpan && _neActiveSpan.style.fontSize) {
    currentEm = parseFloat(_neActiveSpan.style.fontSize) || 1;
  } else {
    // Walk up from the current selection to find the nearest element
    // (within the canvas) that already has an explicit font-size.
    const sel = window.getSelection();
    if (sel.rangeCount) {
      let node = sel.getRangeAt(0).startContainer;
      if (node.nodeType === Node.TEXT_NODE) node = node.parentNode;
      while (node && node !== canvas && canvas.contains(node)) {
        if (node.nodeType === Node.ELEMENT_NODE && node.style && node.style.fontSize) {
          currentEm = parseFloat(node.style.fontSize) || 1;
          break;
        }
        node = node.parentNode;
      }
    }
  }

  let idx = 0, bestDist = Infinity;
  NE_SIZE_STEPS.forEach((v, i) => {
    const d = Math.abs(v - currentEm);
    if (d < bestDist) { bestDist = d; idx = i; }
  });
  idx = Math.max(0, Math.min(NE_SIZE_STEPS.length - 1, idx + dir));
  const newVal = NE_SIZE_STEPS[idx];
  neApplyStyle('fontSize', newVal === 1 ? '' : newVal + 'em');
}

function neSizeUp()   { neSizeStep(1); }
function neSizeDown() { neSizeStep(-1); }

// Tracks the span currently being edited by consecutive size/color
// toolbar clicks, so the second, third, etc. click updates that same
// span instead of nesting a new one. This is deliberately NOT derived
// from window.getSelection() on each click — the selection state left
// behind after a DOM mutation (surroundContents/insertNode) is exactly
// the kind of thing that varies subtly across engines, and got this
// wrong badly in testing (a later click resolved against the wrong
// ancestor and wrapped the *entire note* instead of just the word).
// An explicit variable, reset whenever the owner actually changes their
// selection in the canvas, is simple and unambiguous instead.
let _neActiveSpan = null;

function neResetActiveSpan() { _neActiveSpan = null; }

// Narrow, safe check: does the current selection consist of exactly one
// text node, whose entire content is selected, whose parent is a <span>
// with no other children? If so return that span. Deliberately does NOT
// also match at the element-boundary level (e.g. a range produced by
// selectNodeContents on the span itself) — that broader version existed
// briefly and occasionally resolved against the wrong ancestor,
// corrupting the whole note instead of just the selected word.
function _neExactSpanForSelection(canvas) {
  const sel = window.getSelection();
  if (!sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  const s = range.startContainer;
  if (s !== range.endContainer || s.nodeType !== Node.TEXT_NODE) return null;
  const span = s.parentNode;
  if (!span || span.tagName !== 'SPAN' || span.childNodes.length !== 1) return null;
  if (range.startOffset !== 0 || range.endOffset !== s.length) return null;
  if (!canvas.contains(span)) return null;
  return span;
}

// If the current selection is exactly the contents of a single <span>
// (e.g. re-clicking a size or color button on a word already styled by
// a previous click), update that span's property in place rather than
// wrapping it in a second, nested span. Nesting is both messy markup
// and actively wrong for font-size specifically — nested "em" values
// compound multiplicatively instead of the later click just replacing
// the earlier one.
function neApplyStyle(prop, value) {
  const canvas = document.getElementById('note-editor-canvas');

  // If we're not already tracking a span from earlier clicks, check
  // whether the owner's current manual selection happens to be exactly
  // the contents of an existing span (e.g. they closed and reopened, or
  // clicked elsewhere and came back to a word already styled from a
  // previous save). Deliberately narrow: only matches when the
  // selection boundary is the text node itself, never derived from an
  // element boundary — that broader check was what caused an earlier
  // version of this to occasionally resolve against the wrong ancestor
  // and style the entire note instead of one word.
  if (!_neActiveSpan || !canvas.contains(_neActiveSpan)) {
    _neActiveSpan = _neExactSpanForSelection(canvas);
  }

  if (_neActiveSpan && canvas.contains(_neActiveSpan)) {
    if (value) _neActiveSpan.style[prop] = value;
    else _neActiveSpan.style[prop] = '';
    // Deliberately NOT unwrapping/removing the span here even if it now
    // has no meaningful style left — doing so would lose track of
    // exactly which text is being edited, so the *next* click (e.g.
    // growing the size again after shrinking to normal) would have
    // nothing to reuse and would fall back to styling the whole note
    // instead of just this word. A style-less span is visually inert
    // (identical to plain text) while editing, and sanitizeNoteHtml()
    // already strips it automatically on save and on every render, so
    // nothing empty ever actually persists.
    canvas.focus();
    return;
  }

  // No span currently being edited — wrap the current selection (or the
  // whole note, if nothing is selected) in a fresh span, and remember it
  // so subsequent clicks (until the owner picks a new selection) update
  // this same span instead of nesting another one.
  const sel = window.getSelection();
  let range = null;
  if (sel.rangeCount) {
    const r = sel.getRangeAt(0);
    if (canvas.contains(r.commonAncestorContainer) && !r.collapsed) range = r;
  }
  if (!range) {
    range = document.createRange();
    range.selectNodeContents(canvas);
  }
  const el = document.createElement('span');
  if (value) el.style[prop] = value;
  try {
    range.surroundContents(el);
  } catch (e) {
    const frag = range.extractContents();
    el.appendChild(frag);
    range.insertNode(el);
  }
  _neActiveSpan = el;
  const newRange = document.createRange();
  newRange.selectNodeContents(el);
  sel.removeAllRanges();
  sel.addRange(newRange);
  canvas.focus();
}

async function loadNotes() {
  setStatus('notes', 'loading', 'Notes: loading…');
  const editor = document.getElementById('notes-editor');
  editor.innerHTML = `<div class="empty-state"><span class="doc-loading-spinner"></span> Loading notes…</div>`;
  try {
    const data = await ownerFetch('ownerGetNotes', notesDate ? '&date=' + encodeURIComponent(notesDate) : '');
    notesData  = data.tabs || { t1: [], t2: [], t3: [], install: [] };
    notesToday = data.today || notesToday;
    notesScheduledTabs = data.scheduledTabs || [];
    loadWaitingNotes();
    notesPristine = JSON.parse(JSON.stringify(notesData));
    notesUndoReset();
    setStatus('notes', 'live', 'Notes: loaded');
    renderNotesEditor();
  } catch(err) {
    setStatus('notes', 'error', 'Notes: error');
    editor.innerHTML = `<div class="empty-state">Failed to load notes: ${esc(err.message)}</div>`;
  }
}

function switchNotesTeam(team) {
  if (notesDirty) {
    if (!confirm('You have unsaved changes. Switch team anyway?')) return;
    // Revert the team/leads being left back to its last-saved state —
    // clearing the dirty flag alone would leave the in-memory edit
    // sitting there, so switching back to it later would still show it.
    if (notesPristine) {
      if (currentTeam === 'leads') {
        notesData.leads = JSON.parse(JSON.stringify(notesPristine.leads));
      } else {
        notesData[currentTeam] = JSON.parse(JSON.stringify(notesPristine[currentTeam] || []));
      }
    }
    notesDirty = false;
    const btn = document.getElementById('notes-save-btn');
    if (btn) btn.classList.remove('unsaved');
  }
  currentTeam = team;
  notesUndoReset();
  document.querySelectorAll('.notes-tab').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.notesteam === team);
  });
  renderNotesEditor();
  renderNotesDateBar();
}

// ── Notes for a later date ────────────────────────────────────
const _notesDayLabel = (d) => new Date(d + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });

// Pick the date being edited: '' or today = today's notes.
function setNotesDate(value) {
  const next = (value && value !== notesToday) ? value : null;
  if (next === notesDate) { renderNotesDateBar(); return; }
  if (next && notesToday && next < notesToday) { showToast('That date has passed.'); renderNotesDateBar(); return; }
  if (notesDirty && !confirm('You have unsaved changes. Switch date anyway? They will be lost.')) { renderNotesDateBar(); return; }
  notesDirty = false;
  const btn = document.getElementById('notes-save-btn');
  if (btn) btn.classList.remove('unsaved');
  notesDate = next;
  notesData = null;
  renderNotesDateBar();
  loadNotes();
}

async function loadWaitingNotes() {
  try {
    const data = await ownerFetch('ownerGetScheduledNotes');
    notesWaiting = data.items || [];
    if (data.today) notesToday = data.today;
  } catch (e) { notesWaiting = []; }
  renderNotesDateBar();
}

function renderNotesDateBar() {
  const input = document.getElementById('notes-date');
  if (!input) return;
  if (notesToday) input.min = notesToday;
  input.value = notesDate || notesToday || '';
  const status = document.getElementById('notes-date-status');
  const bar = document.getElementById('notes-date-bar');
  if (bar) bar.classList.toggle('future', !!notesDate);
  if (status) {
    status.innerHTML = notesDate
      ? `<b>Preparing notes for ${esc(_notesDayLabel(notesDate))}.</b> Saved notes replace this tab&rsquo;s notes at midnight that day and stay until changed. Today&rsquo;s notes are not affected.`
      : `<b>Today&rsquo;s notes.</b> Saving changes what crews see now. To prepare notes for another day, pick its date.`;
  }
  const cancel = document.getElementById('notes-cancel-sched');
  if (cancel) cancel.style.display = (notesDate && notesScheduledTabs.includes(currentTeam)) ? '' : 'none';
  // Tabs with notes saved for the date being shown get a dot.
  document.querySelectorAll('.notes-tab').forEach(b => b.classList.toggle('has-scheduled', !!notesDate && notesScheduledTabs.includes(b.dataset.notesteam)));
  // Every date with notes waiting, each a link to that date.
  const list = document.getElementById('notes-waiting');
  if (list) {
    const byDate = {};
    notesWaiting.forEach(n => { (byDate[n.date] = byDate[n.date] || []).push(NOTES_TEAM_LABELS[n.tab] || n.tab); });
    const dates = Object.keys(byDate).sort();
    list.innerHTML = dates.length
      ? 'Notes waiting: ' + dates.map(d => `<button class="notes-waiting-date${d === notesDate ? ' active' : ''}" onclick="setNotesDate('${d}')">${esc(_notesDayLabel(d))}</button> <span class="notes-waiting-tabs">${esc(byDate[d].join(', '))}</span>`).join(' &middot; ')
      : '';
    list.style.display = dates.length ? '' : 'none';
  }
}

async function cancelScheduledNotes() {
  if (!notesDate) return;
  const label = NOTES_TEAM_LABELS[currentTeam] || currentTeam;
  if (!confirm(`Cancel the ${label} notes prepared for ${_notesDayLabel(notesDate)}? That morning this tab will keep whatever notes it has then.`)) return;
  try {
    await ownerPost('ownerCancelScheduledNotes', { date: notesDate, tab: currentTeam });
    showToast('Prepared notes cancelled');
    notesDirty = false;
    notesData = null;
    loadNotes();
  } catch (e) {
    showToast('Cancel failed: ' + e.message);
  }
}

function renderNotesEditor() {
  const editor = document.getElementById('notes-editor');
  if (!notesData) {
    editor.innerHTML = `<div class="empty-state">Click &#8635; Refresh to load notes.</div>`;
    return;
  }

  if (currentTeam === 'leads') {
    renderLeadsEditor();
    return;
  }

  const sections = (notesData[currentTeam] || []);
  let html = `<div class="notes-sections" id="notes-sections">`;
  sections.forEach((sec, si) => { html += noteSectionHtml(sec, si, sections.length); });
  html += `</div>
    <button class="notes-add-section" onclick="addSection()">+ Add Section</button>`;
  editor.innerHTML = html;
}

function renderLeadsEditor() {
  const editor  = document.getElementById('notes-editor');
  const leads   = notesData.leads || { headers: [], columns: [] };
  const { headers, columns } = leads;

  if (!headers.length) {
    editor.innerHTML = `<div class="empty-state">No lead columns found in the Leads tab.</div>`;
    return;
  }

  let html = `<div class="leads-grid">`;
  headers.forEach((header, ci) => {
    const items = columns[ci] || [];
    html += `<div class="leads-column">
      <div class="leads-column-header">${esc(header)}</div>
      <div class="leads-items" id="lead-col-${ci}">`;
    items.forEach((item, ii) => {
      html += `<div class="notes-item-row">
        <div class="notes-item-input" onclick="openNoteEditorLead(${ci},${ii})">${noteItemPreviewHtml(item)}</div>
        <div class="notes-item-move">
          <button class="notes-item-move-btn" onclick="moveLeadItem(${ci},${ii},-1)" title="Move up" ${ii === 0 ? 'disabled' : ''}>&#9650;</button>
          <button class="notes-item-move-btn" onclick="moveLeadItem(${ci},${ii},1)" title="Move down" ${ii === items.length - 1 ? 'disabled' : ''}>&#9660;</button>
        </div>
        <button class="notes-item-del" onclick="deleteLeadItem(${ci},${ii})" title="Remove">&#10005;</button>
      </div>`;
    });
    html += `</div>
      <button class="notes-add-item" onclick="addLeadItem(${ci})">+ Add note</button>
    </div>`;
  });
  html += `</div>`;
  editor.innerHTML = html;
}

function updateLeadItem(ci, ii, val) {
  notesData.leads.columns[ci][ii] = val;
  markDirty();
}

function addLeadItem(ci) {
  if (!notesData.leads.columns[ci]) notesData.leads.columns[ci] = [];
  notesData.leads.columns[ci].push('');
  markDirty();
  renderLeadsEditor();
  openNoteEditorLead(ci, notesData.leads.columns[ci].length - 1);
}

function deleteLeadItem(ci, ii) {
  notesData.leads.columns[ci].splice(ii, 1);
  markDirty();
  renderLeadsEditor();
}

function moveLeadItem(ci, ii, dir) {
  const arr = notesData.leads.columns[ci];
  const jj = ii + dir;
  if (!arr || jj < 0 || jj >= arr.length) return;
  [arr[ii], arr[jj]] = [arr[jj], arr[ii]];
  markDirty();
  renderLeadsEditor();
}

function noteSectionHtml(sec, si, sectionCount) {
  const items = (sec.items || []);
  const itemsHtml = items.map((item, ii) => `
    <div class="notes-item-row" data-si="${si}" data-ii="${ii}">
      <span class="notes-bullet">•</span>
      <div class="notes-item-input" onclick="openNoteEditor(${si},${ii})">${noteItemPreviewHtml(item)}</div>
      <div class="notes-item-move">
        <button class="notes-item-move-btn" onclick="moveItem(${si},${ii},-1)" title="Move up" ${ii === 0 ? 'disabled' : ''}>&#9650;</button>
        <button class="notes-item-move-btn" onclick="moveItem(${si},${ii},1)" title="Move down" ${ii === items.length - 1 ? 'disabled' : ''}>&#9660;</button>
      </div>
      <button class="notes-item-del" onclick="deleteItem(${si},${ii})" title="Remove">&#10005;</button>
    </div>`).join('');

  return `<div class="notes-section" data-si="${si}">
    <div class="notes-section-header">
      <input class="notes-title-input" value="${esc(sec.title || '')}"
        placeholder="Section title…"
        oninput="updateTitle(${si},this.value)"/>
      <div class="notes-section-move">
        <button class="notes-item-move-btn" onclick="moveSection(${si},-1)" title="Move section up" ${si === 0 ? 'disabled' : ''}>&#9650;</button>
        <button class="notes-item-move-btn" onclick="moveSection(${si},1)" title="Move section down" ${si === sectionCount - 1 ? 'disabled' : ''}>&#9660;</button>
      </div>
      <button class="notes-section-del" onclick="deleteSection(${si})" title="Delete this whole section">&#128465;</button>
    </div>
    <div class="notes-items" id="items-${si}">
      ${itemsHtml}
    </div>
    <button class="notes-add-item" onclick="addItem(${si})">+ Add item</button>
  </div>`;
}

// Shows a placeholder for empty items, otherwise the item's sanitized
// rich-text HTML (re-sanitized on every render — defensive, in case the
// sheet cell was ever edited directly in Google Sheets rather than
// through this editor).
function noteItemPreviewHtml(item) {
  const clean = sanitizeNoteHtml(item || '');
  return clean || `<span class="notes-item-placeholder">Click to add note…</span>`;
}

// ---- Undo for Morning Notes ---------------------------------------
// Every edit pushes the slice (current team, or Leads) as it was just
// before the edit. Undo pops it back. Cleared on load, save, discard and
// team switch, so it only ever covers unsaved edits on screen.
let _notesUndo = [];       // [JSON string, ...]
let _notesLast = null;     // JSON of the current slice after the latest edit
let _notesLastAt = 0;

function _notesSlice() {
  if (!notesData) return 'null';
  return JSON.stringify(currentTeam === 'leads' ? notesData.leads : (notesData[currentTeam] || []));
}

function notesUndoReset() {
  _notesUndo = [];
  _notesLast = _notesSlice();
  _notesLastAt = 0;
  notesUndoButton();
}

function notesUndoButton() {
  const b = document.getElementById('notes-undo-btn');
  if (b) b.disabled = _notesUndo.length === 0;
}

function notesUndo() {
  if (!_notesUndo.length || !notesData) return;
  const prev = JSON.parse(_notesUndo.pop());
  if (currentTeam === 'leads') notesData.leads = prev; else notesData[currentTeam] = prev;
  _notesLast = _notesSlice();
  _notesLastAt = 0;
  // Back to the saved state means nothing is unsaved any more.
  const pristine = notesPristine
    ? JSON.stringify(currentTeam === 'leads' ? notesPristine.leads : (notesPristine[currentTeam] || []))
    : null;
  const btn = document.getElementById('notes-save-btn');
  if (pristine !== null && pristine === _notesLast) {
    notesDirty = false;
    if (btn) btn.classList.remove('unsaved');
  } else {
    notesDirty = true;
    if (btn) btn.classList.add('unsaved');
  }
  notesUndoButton();
  if (currentTeam === 'leads') renderLeadsEditor(); else renderNotesEditor();
  showToast('Undone');
}

// Ctrl/Cmd+Z on the Notes tab, unless the owner is typing in a field
// (where the browser's own undo should work) or the note editor is open.
document.addEventListener('keydown', function (e) {
  if (!(e.ctrlKey || e.metaKey) || e.shiftKey || (e.key || '').toLowerCase() !== 'z') return;
  const tab = document.getElementById('tab-notes');
  if (!tab || !tab.classList.contains('active')) return;
  const m = document.getElementById('note-editor-modal');
  if (m && m.classList.contains('open')) return;
  const t = e.target;
  if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
  e.preventDefault();
  notesUndo();
});

function markDirty(coalesce) {
  if (notesData) {
    const now = Date.now();
    // Typing in a title fires per keystroke: fold a burst into one step.
    const fold = coalesce && _notesUndo.length && (now - _notesLastAt) < 1500;
    if (!fold && _notesLast !== null) {
      _notesUndo.push(_notesLast);
      if (_notesUndo.length > 50) _notesUndo.shift();
    }
    _notesLast = _notesSlice();
    _notesLastAt = now;
    notesUndoButton();
  }
  notesDirty = true;
  const btn = document.getElementById('notes-save-btn');
  if (btn) btn.classList.add('unsaved');
}

function updateTitle(si, val) {
  notesData[currentTeam][si].title = val;
  markDirty(true);
}

function updateItem(si, ii, val) {
  notesData[currentTeam][si].items[ii] = val;
  markDirty();
}

function addSection() {
  if (!notesData[currentTeam]) notesData[currentTeam] = [];
  notesData[currentTeam].push({ title: '', items: [] });
  markDirty();
  renderNotesEditor();
  // Focus the new title input
  const sections = document.querySelectorAll('.notes-title-input');
  if (sections.length) sections[sections.length - 1].focus();
}

function moveSection(si, dir) {
  const arr = notesData[currentTeam];
  const jj = si + dir;
  if (!arr || jj < 0 || jj >= arr.length) return;
  [arr[si], arr[jj]] = [arr[jj], arr[si]];
  markDirty();
  renderNotesEditor();
}

function deleteSection(si) {
  // Deletes the heading AND every note under it, and a heading's trash
  // can sits right beside the move arrows, so always confirm and say
  // exactly what will go.
  const sec = notesData[currentTeam][si];
  const n = (sec.items || []).length;
  const name = (sec.title || '').trim() || 'this untitled section';
  const what = n === 0 ? 'It has no notes.' : (n === 1 ? 'Its 1 note will be deleted too.' : `Its ${n} notes will be deleted too.`);
  if (!confirm(`Delete the section "${name}"?\n\n${what}\n\n(Nothing is final until you press Save.)`)) return;
  notesData[currentTeam].splice(si, 1);
  markDirty();
  renderNotesEditor();
}

function addItem(si) {
  notesData[currentTeam][si].items.push('');
  markDirty();
  renderNotesEditor();
  const newIndex = notesData[currentTeam][si].items.length - 1;
  openNoteEditor(si, newIndex);
}

function deleteItem(si, ii) {
  notesData[currentTeam][si].items.splice(ii, 1);
  markDirty();
  renderNotesEditor();
}

function moveItem(si, ii, dir) {
  const arr = notesData[currentTeam][si].items;
  const jj = ii + dir;
  if (!arr || jj < 0 || jj >= arr.length) return;
  [arr[ii], arr[jj]] = [arr[jj], arr[ii]];
  markDirty();
  renderNotesEditor();
}

async function saveNotes() {
  const btn = document.getElementById('notes-save-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
  setStatus('notes', 'loading', 'Notes: saving…');
  try {
    const payload = { tab: currentTeam };
    if (notesDate) payload.date = notesDate;          // a later date: saved now, applied that morning
    if (currentTeam === 'leads') {
      payload.leadsData = notesData.leads;
    } else {
      payload.sections = notesData[currentTeam] || [];
    }
    // 20s, not the default 7s — same reasoning as ownerSaveClient above:
    // ownerSaveNotes() also calls requestCachePublish_(), which (outside
    // the 45s debounce window — the normal case for a one-off note edit)
    // runs a full live cache publish in-line before returning: two live
    // schedule rebuilds plus GitHub Contents API commits. That routinely
    // takes longer than 7s even though the note write itself is fast and
    // already committed. A real report: the owner saw "Save failed:
    // signal is aborted without reason" every time, and the note was
    // always actually saved — the client-side abort fired after the
    // write but during the trailing publish, which Apps Script keeps
    // running to completion regardless of the aborted connection.
    await ownerPost('ownerSaveNotes', payload, 20000);
    notesDirty = false;
    notesUndoReset();
    if (btn) btn.classList.remove('unsaved');
    // Only the currently-selected team/leads was actually persisted —
    // update just that slice of the pristine snapshot, not the whole
    // thing, so other teams' last-known-saved state stays accurate.
    if (notesPristine) {
      if (currentTeam === 'leads') {
        notesPristine.leads = JSON.parse(JSON.stringify(notesData.leads));
      } else {
        notesPristine[currentTeam] = JSON.parse(JSON.stringify(notesData[currentTeam] || []));
      }
    }
    setStatus('notes', 'live', 'Notes: saved ✓');
    if (notesDate) {
      if (!notesScheduledTabs.includes(currentTeam)) notesScheduledTabs.push(currentTeam);
      showToast(`Notes saved for ${_notesDayLabel(notesDate)} ✓`);
      loadWaitingNotes();
    } else {
      showToast('Notes saved ✓');
    }
  } catch(err) {
    setStatus('notes', 'error', 'Notes: save failed');
    showToast('Save failed: ' + err.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '✓ Save'; }
  }
}

// =============================================================
// SECTION 6b — CREW TAB
// =============================================================
let crewLoaded    = false;
let allCrew       = [];
let crewTeamsList = [];

async function loadCrew() {
  const el = document.getElementById('crew-list');
  el.innerHTML = '<div class="empty-state">Loading…</div>';
  crewLoaded = false;

  try {
    const data = await ownerFetch('ownerCrew');
    if (data.error) throw new Error(data.error);
    allCrew = data.crew || [];
    crewTeamsList = data.teams || [];
    crewLoaded = true;
    populateCrewTeamSelect();
    renderCrew(document.getElementById('crew-search').value || '');
  } catch(e) {
    el.innerHTML = `<div class="empty-state">Could not load crew: ${esc(e.message)}</div>`;
  }
}

function populateCrewTeamSelect() {
  const sel = document.getElementById('crf-team');
  const cur = sel.value;
  sel.innerHTML = '<option value="">— select —</option>';
  crewTeamsList.forEach(t => {
    const opt = document.createElement('option');
    opt.value = t;
    opt.textContent = t;
    sel.appendChild(opt);
  });
  if (cur) sel.value = cur;
}

function renderCrew(query) {
  const list = document.getElementById('crew-list');
  const q = (query || '').toLowerCase().trim();

  const filtered = q
    ? allCrew.filter(c =>
        (c.name||'').toLowerCase().includes(q) ||
        (c.team||'').toLowerCase().includes(q) ||
        (c.role||'').toLowerCase().includes(q) ||
        (c.personalEmail||'').toLowerCase().includes(q) ||
        (c.workEmail||'').toLowerCase().includes(q))
    : allCrew;

  if (!filtered.length) {
    list.innerHTML = `<div class="empty-state">No crew found</div>`;
    return;
  }

  list.innerHTML = filtered.map(c => {
    const emailLines = [];
    if (c.personalEmail) emailLines.push(`<div><a href="mailto:${esc(c.personalEmail)}">${esc(c.personalEmail)}</a> <span style="color:var(--ink3)">(personal)</span></div>`);
    if (c.workEmail)     emailLines.push(`<div><a href="mailto:${esc(c.workEmail)}">${esc(c.workEmail)}</a> <span style="color:var(--ink3)">(work)</span></div>`);

    const phoneLines = [];
    if (c.personalPhone) phoneLines.push(`<div>${esc(c.personalPhone)} <span style="color:var(--ink3)">(personal)</span></div>`);
    if (c.mantisPhone)   phoneLines.push(`<div>${esc(c.mantisPhone)} <span style="color:var(--ink3)">(Mantis)</span></div>`);

    const dateBits = [];
    if (c.startDate) dateBits.push(`Start: ${esc(c.startDate)}`);
    if (c.birthday)  dateBits.push(`Birthday: ${esc(c.birthday)}`);

    return `<div class="crew-card">
      <div class="crew-card-top">
        <div>
          <div class="crew-card-name">${esc(c.name)}</div>
          ${c.role ? `<div class="crew-card-role">${esc(c.role)}</div>` : ''}
        </div>
        <span class="crew-team-badge">${esc(c.team)}</span>
      </div>
      <div class="crew-card-meta">
        ${emailLines.join('')}
        ${phoneLines.join('')}
        ${dateBits.length ? `<div style="margin-top:2px;color:var(--ink3)">${dateBits.join(' &middot; ')}</div>` : ''}
      </div>
      <div class="crew-card-footer">
        <button class="crew-remove-btn" onclick="removeCrewMember(${c.rowNum}, '${jsStr(c.name)}', this)">Remove</button>
      </div>
    </div>`;
  }).join('');
}

function filterCrew(q) {
  if (!crewLoaded) return;
  renderCrew(q);
}

function openAddCrew() {
  clearCrewForm();
  document.getElementById('crew-modal').classList.add('open');
  document.body.style.overflow = 'hidden';
  document.getElementById('crf-name').focus();
}

function closeCrewModal(e) {
  if (e && (e.target !== document.getElementById('crew-modal') || !_modalOverlayMouseDownOnBackdrop)) return;
  document.getElementById('crew-modal').classList.remove('open');
  document.body.style.overflow = '';
}

function clearCrewForm() {
  ['crf-name','crf-role','crf-personal-email','crf-work-email',
   'crf-personal-phone','crf-mantis-phone','crf-start-date','crf-birthday']
    .forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
  document.getElementById('crf-team').value = '';
}

async function saveCrewMember() {
  const name = document.getElementById('crf-name').value.trim();
  const team = document.getElementById('crf-team').value;
  const role = document.getElementById('crf-role').value.trim();
  if (!name) { showToast('Name is required'); return; }
  if (!team) { showToast('Team is required'); return; }
  if (!role) { showToast('Role is required'); return; }

  const saveBtn = document.querySelector('#crew-modal .fbtn-save');
  saveBtn.disabled = true;
  saveBtn.textContent = 'Adding…';

  const payload = {
    name, team, role,
    personalEmail: document.getElementById('crf-personal-email').value.trim(),
    workEmail:     document.getElementById('crf-work-email').value.trim(),
    personalPhone: document.getElementById('crf-personal-phone').value.trim(),
    mantisPhone:   document.getElementById('crf-mantis-phone').value.trim(),
    startDate:     document.getElementById('crf-start-date').value,
    birthday:      document.getElementById('crf-birthday').value,
  };

  try {
    await ownerPost('ownerSaveCrew', payload, 15000);
    showToast('Crew member added ✓');
    closeCrewModal();
    sessionStorage.removeItem('oc_cache_ownerCrew');
    crewLoaded = false;
    await loadCrew();
  } catch(err) {
    showToast('Add failed: ' + err.message);
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = 'Add Crew';
  }
}

// A confirm() dialog gates this since it's a single click away with
// no in-app undo -- same pattern as deleteCurrentClient()/
// clearLoginLog(). Unlike Clients (which archives to a Retired
// Clients tab), this is a real hard delete of the sheet row -- see
// crewRoster.js's deleteCrewMember() header comment for why that's
// an acceptable difference for crew records specifically.
async function removeCrewMember(rowNum, name, btn) {
  if (!confirm(`Remove ${name || 'this crew member'}? This deletes their row from the Crew Info sheet and can't be undone from within the app.`)) return;

  if (btn) { btn.disabled = true; btn.textContent = 'Removing…'; }

  try {
    await ownerPost('ownerDeleteCrew', { rowNum });
    showToast('Crew member removed ✓');
    sessionStorage.removeItem('oc_cache_ownerCrew');
    crewLoaded = false;
    await loadCrew();
  } catch(err) {
    showToast('Remove failed: ' + err.message);
    if (btn) { btn.disabled = false; btn.textContent = 'Remove'; }
  }
}

// =============================================================
// SECTION 6c — TIME CARDS TAB (owner weekly grid)
// =============================================================
let timeCardsLoaded = false;
let _tcData = null;
let _tcRefDate = null; // any date within the currently-displayed week

function _tcTodayLocalDate() {
  // Same Pacific-timezone anchoring as the backend (timeCard.js) --
  // deliberately not just `new Date().toISOString().slice(0,10)`,
  // which would give the UTC date and could disagree with the
  // backend's own "today" near midnight Pacific.
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date()).reduce((o, p) => (o[p.type] = p.value, o), {});
  return `${parts.year}-${parts.month}-${parts.day}`;
}

// ── Today (live status of every crew member) ─────────────────
let _todayRows = [];
let _todayOpen = null;
const TODAY_STATUS = { in: ['Clocked in', 'tc-st-in'], meal: ['On meal break', 'tc-st-meal'], out: ['Clocked out', 'tc-st-out'], not_in: ['Not in', 'tc-st-none'] };
function tcPacTime(iso) { return iso ? new Date(iso).toLocaleTimeString('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit' }) : ''; }
function tcHm(min) { return `${Math.floor(min / 60)}:${String(min % 60).padStart(2, '0')}`; }
async function loadTodayBoard(manual) {
  const body = document.getElementById('tc-today-body');
  if (!body) return;
  try {
    const d = await ownerFetch('ownerTimecardToday');
    _todayRows = d.rows || [];
    document.getElementById('tc-today-asof').textContent = 'as of ' + tcPacTime(d.asOf);
    renderTodayBoard();
  } catch (e) {
    if (manual || !_todayRows.length) body.innerHTML = `<div class="tc-empty-state">Could not load today: ${esc(e.message)}</div>`;
  }
}
function renderTodayBoard() {
  const body = document.getElementById('tc-today-body');
  const active = _todayRows.filter(r => r.status !== 'not_in');
  if (!active.length) { body.innerHTML = `<div class="tc-today-none">No one has clocked in yet today.${_todayRows.length ? ' Not clocked in: ' + esc(_todayRows.map(r => r.name.trim().split(/\s+/).slice(-1)[0]).sort().join(', ')) : ''}</div>`; return; }
  const row = (r) => {
    const [label, cls] = TODAY_STATUS[r.status];
    const when = r.status === 'out' ? `${tcPacTime(r.clockIn)} \u2013 ${tcPacTime(r.clockOut)}`
      : r.status === 'meal' ? `since ${tcPacTime(r.since)}` : r.status === 'in' ? `since ${tcPacTime(r.since)}` : '';
    const flags = (r.flags || []).map(f => `<div class="tc-today-flag">&#9888; ${esc(f)}</div>`).join('');
    const open = _todayOpen === r.name;
    return `<div class="tc-today-row${open ? ' open' : ''}" onclick="tcToggleTodayDetail('${jsStr(r.name)}')">
        <span class="tc-today-name">${esc(r.name)}</span>
        <span class="tc-st ${cls}">${label}</span>
        <span class="tc-today-when">${esc(when)}</span>
        <span class="tc-today-hrs">${tcHm(r.minutes)}</span>
        <span class="tc-today-meal">${r.mealTaken ? 'meal \u2713' : ''}</span>
        ${flags ? `<div class="tc-today-flags">${flags}</div>` : ''}
        ${open ? '<div class="tc-today-detail" id="tc-today-detail">Loading\u2026</div>' : ''}
      </div>`;
  };
  const idleRows = _todayRows.filter(r => r.status === 'not_in');
  // Last names, with the first initial added when two people share one.
  const lastOf = (n) => n.trim().split(/\s+/).slice(-1)[0];
  const lasts = idleRows.map(r => lastOf(r.name));
  const idleNames = idleRows.map((r, i) => lasts.filter(l => l === lasts[i]).length > 1 ? `${r.name.trim()[0]}. ${lasts[i]}` : lasts[i]).sort((a, b) => a.localeCompare(b));
  body.innerHTML = active.map(row).join('') + (idleRows.length ? `<div class="tc-today-none">${idleRows.length} not clocked in: ${esc(idleNames.join(', '))}</div>` : '');
  if (_todayOpen) tcLoadTodayDetail(_todayOpen);
}
function tcToggleTodayDetail(name) { _todayOpen = _todayOpen === name ? null : name; renderTodayBoard(); }
async function tcLoadTodayDetail(name) {
  try {
    const d = await ownerFetch('ownerTimecardDay', `&name=${encodeURIComponent(name)}&date=${encodeURIComponent(_tcTodayLocalDate())}`);
    const el = document.getElementById('tc-today-detail');
    if (el && _todayOpen === name) el.innerHTML = renderTcPunchList(d.punches || []);
  } catch (e) {
    const el = document.getElementById('tc-today-detail');
    if (el) el.textContent = 'Could not load punches: ' + e.message;
  }
}
// Hide/show the Today panel; the choice is remembered in this browser.
function tcApplyTodayCollapsed() {
  let c = false;
  try { c = localStorage.getItem('mantis_today_collapsed') === '1'; } catch (e) { /* default shown */ }
  document.getElementById('tc-today-body').style.display = c ? 'none' : '';
  document.getElementById('tc-today-toggle').textContent = c ? 'Show' : 'Hide';
}
function tcToggleToday() {
  let c = false;
  try { c = localStorage.getItem('mantis_today_collapsed') === '1'; localStorage.setItem('mantis_today_collapsed', c ? '0' : '1'); } catch (e) { c = document.getElementById('tc-today-body').style.display === 'none'; }
  document.getElementById('tc-today-body').style.display = c ? '' : 'none';
  document.getElementById('tc-today-toggle').textContent = c ? 'Hide' : 'Show';
}
// Keep the board fresh while the Time Cards tab is on screen.
setInterval(() => {
  const tab = document.getElementById('tab-timecards');
  if (tab && tab.classList.contains('active') && !document.hidden) loadTodayBoard();
}, 60000);

async function loadTimeCards() {
  if (!_tcRefDate) _tcRefDate = _tcTodayLocalDate();
  const table = document.getElementById('tc-grid-table');
  timeCardsLoaded = false;
  table.querySelector('thead').innerHTML = '<tr><td colspan="12" class="tc-empty-state">Loading…</td></tr>';
  table.querySelector('tbody').innerHTML = '';

  try {
    const data = await ownerFetch('ownerTimecards', `&date=${_tcRefDate}`);
    _tcData = data;
    timeCardsLoaded = true;
    renderTimeCardWeekRange();
    renderTimeCardGrid();
    renderNeedsReview();
    loadOpenDays();
  } catch (e) {
    table.querySelector('thead').innerHTML =
      `<tr><td colspan="12" class="tc-empty-state">Could not load time cards: ${esc(e.message)}</td></tr>`;
  }
}

function changeTimeCardWeek(deltaDays) {
  const d = new Date(_tcRefDate + 'T12:00:00');
  d.setDate(d.getDate() + deltaDays);
  _tcRefDate = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
  loadTimeCards();
}

function renderTimeCardWeekRange() {
  const fmt = (iso) => new Date(iso + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  const year = _tcData.weekEnd.slice(0, 4);
  document.getElementById('tc-week-range').textContent =
    `${fmt(_tcData.weekStart)} \u2013 ${fmt(_tcData.weekEnd)}, ${year}`;
}

function renderTimeCardGrid() {
  const table = document.getElementById('tc-grid-table');
  const dayLabels = _tcData.days.map(d => {
    const dt = new Date(d + 'T12:00:00');
    return { short: dt.toLocaleDateString('en-US', { weekday: 'short' }), num: dt.getDate() };
  });

  const thead = `<tr>
    <th class="tc-col-name">Crew Member</th>
    ${dayLabels.map(d => `<th>${d.short}<br>${d.num}</th>`).join('')}
    <th class="tc-col-total">Total</th>
    <th class="tc-col-total" title="Regular hours (up to 8/day, 40/week)">Reg</th>
    <th class="tc-col-total" title="Overtime at 1.5x: over 8h/day, over 40h/week, first 8h on a 7th consecutive day">OT 1.5x</th>
    <th class="tc-col-total" title="Double time at 2x: over 12h/day, or over 8h on a 7th consecutive day">DT 2x</th>
  </tr>`;

  if (!_tcData.rows.length) {
    table.querySelector('thead').innerHTML = thead;
    table.querySelector('tbody').innerHTML = `<tr><td colspan="12" class="tc-empty-state">No crew found.</td></tr>`;
    return;
  }

  const rowsHtml = _tcData.rows.map(r => `
    <tr>
      <td class="tc-col-name">${esc(r.name)}</td>
      ${r.days.map(d => `<td class="${d.flagged ? 'tc-cell-flagged ' : ''}${d.hours == null ? (d.date < _tcTodayLocalDate() ? 'tc-cell-addable' : '') : 'tc-cell-clickable'}"
          ${d.hours == null ? (d.date < _tcTodayLocalDate() ? `onclick="openTcAddModal('${jsStr(r.name)}','${d.date}')" title="Click to add this day"` : '') : `onclick="openTcCorrectModal('${jsStr(r.name)}','${d.date}',${d.hours})"`}>${
            d.hours == null ? '\u2014' : d.hours}${d.corrected ? '<span class="tc-corrected-mark" title="Manually corrected">&#9998;</span>' : ''}${d.employeeEdited ? '<span class="tc-corrected-mark" title="Edited by the employee">&#128100;</span>' : ''}</td>`).join('')}
      <td class="tc-col-total tc-approve-cell" onclick="tcToggleApproval('${jsStr(r.name)}')" title="${esc(tcApprovalTitle(r))}">${r.weekTotalHours}${tcApprovalMark(r)}</td>
      <td class="tc-col-total">${r.pay ? r.pay.regularHours : ''}</td>
      <td class="tc-col-total">${r.pay ? r.pay.overtime15Hours : ''}</td>
      <td class="tc-col-total">${r.pay ? r.pay.doubleTimeHours : ''}</td>
    </tr>
  `).join('');

  table.querySelector('thead').innerHTML = thead;
  table.querySelector('tbody').innerHTML = rowsHtml;
}

// ── Weekly approval (click a person's Total) ─────────────────
function tcApprovalMark(r) {
  if (!r.approval) return '';
  return r.approval.changed
    ? '<span class="tc-appr tc-appr-changed">&#9888;</span>'
    : '<span class="tc-appr tc-appr-ok">&#10003;</span>';
}
function tcApprovalTitle(r) {
  const a = r.approval;
  if (!a) return 'Click to approve this week\u2019s hours';
  const when = new Date(a.at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  return a.changed ? `Hours changed since ${a.by} approved ${a.hours} h on ${when}. Click to re-approve or remove.`
                   : `Approved by ${a.by} on ${when}. Click to remove the approval.`;
}
async function tcToggleApproval(name) {
  const r = _tcData.rows.find(x => x.name === name);
  if (!r) return;
  const range = `${fmtTcShort(_tcData.weekStart)} \u2013 ${fmtTcShort(_tcData.weekEnd)}`;
  let approve;
  if (!r.approval) {
    if (!r.weekTotalHours) { showToast('No hours to approve this week'); return; }
    if (!confirm(`Approve ${r.weekTotalHours} hours for ${name}, ${range}?`)) return;
    approve = true;
  } else if (r.approval.changed) {
    approve = confirm(`${name}'s hours changed after approval (was ${r.approval.hours}, now ${r.weekTotalHours}).\n\nOK = approve the new total.\nCancel = leave as is.`);
    if (!approve) {
      if (!confirm('Remove the approval instead?')) return;
    }
  } else {
    if (!confirm(`Remove the approval of ${name}'s week, ${range}?`)) return;
    approve = false;
  }
  try {
    await ownerPost('ownerApproveTimeCard', { name, weekStart: _tcData.weekStart, approve });
    showToast(approve ? 'Week approved \u2713' : 'Approval removed');
    await loadTimeCards();
  } catch (err) { showToast('Could not save: ' + err.message); }
}
function fmtTcShort(iso) { return new Date(iso + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' }); }

// ── Correction modal ─────────────────────────────────────────
let _tcCorrectTarget = null; // { name, date }

function openTcCorrectModal(name, date, currentHours) {
  _tcCorrectTarget = { name, date };
  document.getElementById('tc-correct-who').textContent = `${name} \u2014 ${esc(fmtTcDate(date))}`;
  document.getElementById('tcc-hours').value = currentHours;
  document.getElementById('tcc-reason').value = '';
  document.getElementById('tc-correct-modal').classList.add('open');
  document.body.style.overflow = 'hidden';
  loadTcDayPunches(name, date);
}

// Punch list for the open correction popup: each punch with its time
// (Pacific) and GPS fix -- a map link, or the reason there is none.
async function loadTcDayPunches(name, date) {
  const box = document.getElementById('tc-correct-punches');
  box.innerHTML = '<div class="tc-punch-empty">Loading punches\u2026</div>';
  try {
    const d = await ownerFetch('ownerTimecardDay', `&name=${encodeURIComponent(name)}&date=${encodeURIComponent(date)}`);
    // The popup may have been closed or re-opened for another day while loading.
    if (!_tcCorrectTarget || _tcCorrectTarget.name !== name || _tcCorrectTarget.date !== date) return;
    box.innerHTML = renderTcPunchList(d.punches || []);
  } catch (e) {
    box.innerHTML = `<div class="tc-punch-empty">Could not load punches: ${esc(e.message)}</div>`;
  }
}

const TC_PUNCH_LABELS = { clock_in: 'Clock in', meal_out: 'Meal start', meal_in: 'Meal end', clock_out: 'Clock out' };
const TC_GPS_STATUS_TEXT = {
  denied: 'location refused on the phone',
  unavailable: 'location not available',
  timeout: 'location timed out',
  invalid: 'location unreadable',
};

function renderTcPunchList(punches) {
  if (!punches.length) return '<div class="tc-punch-empty">No individual punches on file for this day (hours were entered or corrected by hand, or the day predates punch records).</div>';
  return '<div class="tc-punch-title">Punches</div>' + punches.map(p => {
    const t = new Date(p.timestamp).toLocaleTimeString('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit' });
    let where;
    if (p.gps && typeof p.gps.lat === 'number' && typeof p.gps.lng === 'number') {
      const url = `https://www.google.com/maps?q=${p.gps.lat},${p.gps.lng}`;
      const acc = p.gps.accuracyM != null ? ` (\u00b1${Math.round(p.gps.accuracyM)} m)` : '';
      where = `<a href="${url}" target="_blank" rel="noopener noreferrer">&#128205; map</a>${acc}`;
    } else if (p.gps && p.gps.status) {
      where = `<span class="tc-punch-nogps">${esc(TC_GPS_STATUS_TEXT[p.gps.status] || 'no location')}</span>`;
    } else {
      where = '<span class="tc-punch-nogps">no location recorded</span>';
    }
    if (p.source === 'employee_edit') where = '<span class="tc-punch-nogps">entered by the employee in an edit</span>';
    if (p.replaced) where = '<span class="tc-punch-nogps">replaced by an edit</span>';
    return `<div class="tc-punch-row${p.replaced ? ' tc-punch-replaced' : ''}"><span class="tc-punch-type">${esc(TC_PUNCH_LABELS[p.type] || p.type)}</span><span class="tc-punch-time">${esc(t)}</span><span class="tc-punch-where">${where}</span></div>`;
  }).join('');
}

function closeTcCorrectModal(e) {
  if (e && (e.target !== document.getElementById('tc-correct-modal') || !_modalOverlayMouseDownOnBackdrop)) return;
  document.getElementById('tc-correct-modal').classList.remove('open');
  document.body.style.overflow = '';
  _tcCorrectTarget = null;
}

function fmtTcDate(iso) {
  return new Date(iso + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
}

async function saveTcCorrection() {
  const hours = document.getElementById('tcc-hours').value;
  const reason = document.getElementById('tcc-reason').value.trim();
  if (hours === '' || isNaN(parseFloat(hours))) { showToast('Enter a valid number of hours'); return; }
  if (!reason) { showToast('A reason is required'); return; }

  const saveBtn = document.querySelector('#tc-correct-modal .fbtn-save');
  saveBtn.disabled = true;
  saveBtn.textContent = 'Saving\u2026';

  try {
    await ownerPost('ownerCorrectTimeCard', {
      name: _tcCorrectTarget.name,
      date: _tcCorrectTarget.date,
      hours: parseFloat(hours),
      reason,
    });
    showToast('Correction saved \u2713');
    closeTcCorrectModal();
    await loadTimeCards();
  } catch (err) {
    showToast('Could not save correction: ' + err.message);
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = 'Save Correction';
  }
}

// Delete a whole day (e.g. a card submitted by mistake on a weekend). Needs a
// reason; the punches and an audit entry are kept on the server.
async function deleteTcDay() {
  const reason = document.getElementById('tcc-reason').value.trim();
  if (!reason) { showToast('Type the reason in the Reason box first, then press Delete Day'); document.getElementById('tcc-reason').focus(); return; }
  const t = _tcCorrectTarget;
  if (!t || !confirm(`Delete ${t.name}'s time card for ${fmtTcDate(t.date)}?\n\nThe day is removed from hours and pay. The original punches and your reason stay in the audit log.`)) return;
  const btn = document.getElementById('tcc-delete');
  btn.disabled = true;
  try {
    await ownerPost('ownerDeleteTimeCard', { name: t.name, date: t.date, reason });
    showToast('Day deleted \u2713');
    closeTcCorrectModal();
    await loadTimeCards();
  } catch (err) {
    showToast('Could not delete: ' + err.message);
  } finally {
    btn.disabled = false;
  }
}

// =============================================================
// SECTION 6d — CLIENT EMAILS (copy-paste list, no send capability)
// =============================================================
async function openClientEmailsModal() {
  const modal = document.getElementById('client-emails-modal');
  const countEl = document.getElementById('ce-count');
  const textarea = document.getElementById('ce-textarea');
  const missingSection = document.getElementById('ce-missing-section');
  const missingList = document.getElementById('ce-missing-list');

  modal.classList.add('open');
  document.body.style.overflow = 'hidden';
  countEl.textContent = 'Loading\u2026';
  textarea.value = '';
  missingSection.style.display = 'none';
  missingList.innerHTML = '';

  try {
    const data = await ownerFetch('ownerClientEmails');
    countEl.textContent = `${data.count} active client${data.count === 1 ? '' : 's'} with an email on file`;
    textarea.value = data.emails || '';

    const missing = data.missingEmail || [];
    if (missing.length) {
      document.getElementById('ce-missing-count').textContent = missing.length;
      missingList.innerHTML = missing.map(m => `
        <div class="ce-missing-item">
          <span class="ce-missing-name">${esc(m.name)}</span>
          <span class="ce-missing-address">${esc(m.address)}</span>
        </div>
      `).join('');
      missingSection.style.display = '';
    }
  } catch (err) {
    countEl.textContent = 'Could not load client emails: ' + err.message;
  }
}

function closeClientEmailsModal(e) {
  if (e && (e.target !== document.getElementById('client-emails-modal') || !_modalOverlayMouseDownOnBackdrop)) return;
  document.getElementById('client-emails-modal').classList.remove('open');
  document.body.style.overflow = '';
}

async function copyClientEmailsToClipboard() {
  const textarea = document.getElementById('ce-textarea');
  if (!textarea.value) { showToast('Nothing to copy yet'); return; }
  try {
    await navigator.clipboard.writeText(textarea.value);
    showToast('Copied \u2713 \u2014 paste into BCC');
  } catch (e) {
    // Clipboard API can be blocked in some browser contexts --
    // fall back to the textarea's own select-all, which still lets
    // the owner copy manually (Ctrl/Cmd+C) even if the automatic
    // path fails silently.
    textarea.focus();
    textarea.select();
    showToast('Selected \u2014 press Ctrl/Cmd+C to copy');
  }
}

const TC_REASON_LABELS = {
  employer_operational_demand: 'The job site/work required it',
  employee_voluntary: 'Voluntarily skipped',
  employer_interrupted: 'Cut short / interrupted',
};

// "Clock in 7:00 AM, Clock out 3:30 PM" from [{type, time:'HH:MM'}].
function tcPunchSummary(list) {
  if (!list || !list.length) return 'no punches';
  return list.map(p => {
    const [h, m] = String(p.time).split(':').map(Number);
    const t = `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
    return `${TC_PUNCH_LABELS[p.type] || p.type} ${t}`;
  }).join(', ');
}

function renderNeedsReview() {
  const section = document.getElementById('tc-needs-review');
  const list = document.getElementById('tc-needs-review-list');
  const items = _tcData.needsReview || [];
  const done = _tcData.reviewedItems || [];

  if (!items.length && !done.length) { section.style.display = 'none'; return; }
  section.style.display = '';

  const itemHtml = (item, isDone) => {
    const details = [];
    if (item.meal && item.meal.compliant === false) {
      details.push(`Meal break missed \u2014 ${esc(TC_REASON_LABELS[item.meal.reasonCode] || 'no reason given')}` +
        (item.meal.notes ? `: "${esc(item.meal.notes)}"` : ''));
    }
    if (item.rest && item.rest.compliant === false) {
      details.push(`Rest break missed \u2014 ${esc(TC_REASON_LABELS[item.rest.reasonCode] || 'no reason given')}` +
        (item.rest.notes ? `: "${esc(item.rest.notes)}"` : ''));
    }
    (item.mealIssues || []).forEach(i => {
      details.push(`${i.severity === 'waivable' ? 'Meal (waiver needed)' : 'Meal violation'} \u2014 ${esc(i.detail)}`);
    });
    if (item.mealReview) details.push('Employee says the meal was skipped voluntarily, but punches show a violation \u2014 owner review needed');
    if (item.ot > 0) details.push(`${item.ot}h of daily overtime`);
    if (item.employeeEdit) {
      const e = item.employeeEdit;
      details.push(`Edited by the employee \u2014 "${esc(e.reason)}"<br>&nbsp;&nbsp;Before: ${esc(tcPunchSummary(e.before))}<br>&nbsp;&nbsp;After: ${esc(tcPunchSummary(e.after))}`);
    }

    return `<div class="tc-review-item">
      <span class="tc-review-name">${esc(item.name)}</span>
      <span class="tc-review-date">${esc(item.date)}</span>
      <button class="action-btn tc-review-btn" onclick="tcMarkReviewed('${jsStr(item.name)}','${item.date}',${isDone ? 'false' : 'true'})" title="${isDone ? 'Put this alert back' : 'Hide this alert. Hours and pay are not changed.'}">${isDone ? 'Undo' : 'Mark reviewed'}</button>
      <div class="tc-review-detail">${details.join('<br>')}</div>
      ${item.premiumPayHours ? `<span class="tc-review-premium">${item.premiumPayHours}h premium pay flagged</span>` : ''}
    </div>`;
  };
  list.innerHTML = (items.length ? items.map(i => itemHtml(i, false)).join('') : '<div class="tc-review-none">Nothing needs review this week.</div>')
    + (done.length ? `<details class="tc-reviewed"><summary>Reviewed (${done.length})</summary>${done.map(i => itemHtml(i, true)).join('')}</details>` : '');
}

// Add a whole day that has nothing on file (click an empty past cell).
let _tcAddTarget = null;
function openTcAddModal(name, date) {
  _tcAddTarget = { name, date };
  document.getElementById('tc-add-who').textContent = `${name} \u2014 ${fmtTcDate(date)}`;
  ['tca-in', 'tca-out', 'tca-mout', 'tca-min'].forEach(id => { document.getElementById(id).value = ''; });
  document.getElementById('tca-reason').value = '';
  document.getElementById('tc-add-modal').classList.add('open');
  document.body.style.overflow = 'hidden';
}
function closeTcAddModal(e) {
  if (e && (e.target !== document.getElementById('tc-add-modal') || !_modalOverlayMouseDownOnBackdrop)) return;
  document.getElementById('tc-add-modal').classList.remove('open');
  document.body.style.overflow = '';
  _tcAddTarget = null;
}
async function saveTcAddDay() {
  const v = (id) => document.getElementById(id).value;
  const reason = v('tca-reason').trim();
  if (!v('tca-in') || !v('tca-out')) { showToast('Enter the clock in and clock out times'); return; }
  if (!!v('tca-mout') !== !!v('tca-min')) { showToast('Enter both the meal start and the meal end, or neither'); return; }
  if (!reason) { showToast('A reason is required'); return; }
  const punches = [{ type: 'clock_in', time: v('tca-in') }];
  if (v('tca-mout')) punches.push({ type: 'meal_out', time: v('tca-mout') }, { type: 'meal_in', time: v('tca-min') });
  punches.push({ type: 'clock_out', time: v('tca-out') });
  const btn = document.getElementById('tca-save');
  btn.disabled = true;
  try {
    await ownerPost('ownerAddTimeCardDay', { name: _tcAddTarget.name, date: _tcAddTarget.date, punches, reason });
    showToast('Day added \u2713');
    document.getElementById('tc-add-modal').classList.remove('open');
    document.body.style.overflow = '';
    _tcAddTarget = null;
    await loadTimeCards();
  } catch (err) { showToast('Could not add the day: ' + err.message); }
  finally { btn.disabled = false; }
}

// Earlier days with a clock-in and no clock-out; the owner enters the real end time.
let _openDays = [];
async function loadOpenDays() {
  const box = document.getElementById('tc-open-days');
  if (!box) return;
  try {
    const d = await ownerFetch('ownerOpenDays');
    _openDays = d.days || [];
  } catch (e) { return; }
  if (!_openDays.length) { box.style.display = 'none'; return; }
  box.style.display = '';
  document.getElementById('tc-open-list').innerHTML = _openDays.map((o, i) => {
    const ins = o.punches.map(p => `${TC_PUNCH_LABELS[p.type] || p.type} ${p.time}`).join(', ');
    return `<div class="tc-open-row">
      <div><b>${esc(o.name)}</b> &middot; ${esc(fmtTcDate(o.date))}<br><span class="tc-open-punches">${esc(ins)}</span></div>
      ${o.missingHours ? `
      <div class="tc-open-note">Clocked out, but the hours were never saved. Rebuild them from these punches.</div>
      <div class="tc-open-form">
        <input type="text" id="tco-r-${i}" class="form-input" placeholder="Reason" value="Clock-out saved without hours; rebuilt from punches">
        <button class="action-btn primary" onclick="tcRebuildDay(${i})">Rebuild hours</button>
      </div>` : o.onMealBreak ? '<div class="tc-open-note">Ended on a meal break. Use Fix a Day (employee) or enter hours with Correct Hours.</div>' : `
      <div class="tc-open-form">
        <label>Clock-out <input type="time" id="tco-t-${i}"></label>
        <input type="text" id="tco-r-${i}" class="form-input" placeholder="Reason" value="Forgot to clock out; time confirmed with employee">
        <button class="action-btn primary" onclick="tcCloseOpenDay(${i})">Close day</button>
      </div>`}
    </div>`;
  }).join('');
}
async function tcCloseOpenDay(i) {
  const o = _openDays[i];
  const time = document.getElementById('tco-t-' + i).value;
  const reason = document.getElementById('tco-r-' + i).value.trim();
  if (!time) { showToast('Enter the clock-out time'); return; }
  if (!reason) { showToast('A reason is required'); return; }
  if (!confirm(`Close ${o.name}'s ${fmtTcDate(o.date)} at ${time}?\n\nThis adds a clock-out entered by you and creates the day's hours.`)) return;
  try {
    await ownerPost('ownerCloseOpenDay', { name: o.name, date: o.date, clockOut: time, reason });
    showToast('Day closed \u2713');
    await loadTimeCards();
  } catch (err) { showToast('Could not close the day: ' + err.message); }
}

// A day that ends with a clock out but whose hours were never saved: rebuild them from the punches.
async function tcRebuildDay(i) {
  const o = _openDays[i];
  const reason = document.getElementById('tco-r-' + i).value.trim();
  if (!reason) { showToast('A reason is required'); return; }
  if (!confirm(`Rebuild ${o.name}'s hours for ${fmtTcDate(o.date)} from the recorded punches?\n\nNo punch is changed. The employee's break answers were not saved, so they stay blank.`)) return;
  try {
    await ownerPost('ownerRebuildDay', { name: o.name, date: o.date, reason });
    showToast('Hours rebuilt \u2713');
    await loadTimeCards();
  } catch (err) { showToast('Could not rebuild the day: ' + err.message); }
}

// Moves time card records saved under a Google account name onto the Crew Info sheet name.
async function tcRelinkNames() {
  try {
    const d = await ownerPost('ownerRelinkNames', { dryRun: true });
    if (!d.people.length) { showToast('All records already match the Crew Info sheet names.'); return; }
    const msg = 'These names will be moved to the Crew Info sheet name:\n\n' + d.people.map(p => `  ${p.from}  \u2192  ${p.to}`).join('\n')
      + `\n\n${d.punches} punches, ${d.days} days and ${d.audit} audit entries.`
      + (d.skippedDays.length ? `\n\nSkipped (a record already exists under the new name):\n  ${d.skippedDays.join('\n  ')}` : '')
      + '\n\nDo this when nobody is in the middle of clocking in or out. Continue?';
    if (!confirm(msg)) return;
    const r = await ownerPost('ownerRelinkNames', { dryRun: false });
    showToast(`Re-linked ${r.punches} punches and ${r.days} days \u2713`);
    await loadTimeCards(); loadTodayBoard();
  } catch (err) { showToast('Re-link failed: ' + err.message); }
}

// Mark a Needs Review alert as reviewed (hides it; hours and pay are unchanged), or undo.
async function tcMarkReviewed(name, date, done) {
  try {
    await ownerPost('ownerReviewTimeCard', { name, date, done });
    showToast(done ? 'Marked reviewed \u2713' : 'Alert restored');
    await loadTimeCards();
  } catch (err) { showToast('Could not save: ' + err.message); }
}

function exportTimeCardsCsv() {
  if (!_tcData) return;
  const header = ['Name', ...(_tcData.days.map(d => d)), 'Total', 'Regular', 'OT 1.5x', 'DT 2x', 'Premium Pay Hrs'];
  const lines = [header.join(',')];
  _tcData.rows.forEach(r => {
    const cells = [r.name, ...r.days.map(d => d.hours == null ? '' : d.hours), r.weekTotalHours,
      r.pay ? r.pay.regularHours : '', r.pay ? r.pay.overtime15Hours : '', r.pay ? r.pay.doubleTimeHours : '', r.pay ? r.pay.premiumPayHoursOwed : ''];
    lines.push(cells.map(c => `"${String(c).replace(/"/g, '""')}"`).join(','));
  });
  const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `time-cards-${_tcData.weekStart}-to-${_tcData.weekEnd}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

// Gusto upload file for the displayed week (and the following week if
// "2 weeks" is chosen). Hours use the same California tiers as the grid.
async function exportGustoCsv() {
  const weeks = document.getElementById('tc-gusto-weeks').value;
  try {
    const d = await ownerFetch('ownerGustoExport', `&date=${_tcRefDate || _tcTodayLocalDate()}&weeks=${weeks}`);
    if (!d.rows.length) { showToast('No hours in that period.'); return; }
    // One row per person per workweek (Gusto's "workweeks" column); d.people has per-person totals.
    const people = d.people || d.rows;
    let msg = `Gusto file for ${d.periodStart} to ${d.periodEnd}: ${people.length} people, ${d.rows.length} row(s), one per person per week worked.`;
    if (d.needsReview) msg += `\n\n${d.needsReview} flagged day(s) in this period are still under Needs Review.`;
    const prem = people.filter(r => r.missedBreak > 0);
    if (prem.length) msg += `\n\nMissed meal/rest break (premium) hours included:\n` + prem.map(r => `  ${r.first} ${r.last}: ${r.missedBreak} h`).join('\n');
    if (!confirm(msg + '\n\nDownload?')) return;
    const url = URL.createObjectURL(new Blob([d.csv], { type: 'text/csv' }));
    const a = document.createElement('a'); a.href = url; a.download = d.filename; a.click(); URL.revokeObjectURL(url);
  } catch (e) { showToast('Gusto export failed: ' + e.message); }
}

// =============================================================
// SECTION 8b — CREW LOGIN LOG
// =============================================================
let loginsLoaded   = false;
let allLoginRows   = [];

async function loadLoginLog() {
  const el = document.getElementById('logins-list');
  el.innerHTML = '<div class="logins-empty">Loading…</div>';
  loginsLoaded = false;

  try {
    const data = await ownerFetch('ownerGetLoginLog', '&limit=300');
    if (data.error) throw new Error(data.error);
    allLoginRows = data.logins || [];
    loginsLoaded = true;
    renderLogins(allLoginRows);
  } catch(e) {
    el.innerHTML = `<div class="logins-empty logins-error">Could not load login log: ${esc(e.message)}</div>`;
  }
}

async function clearLoginLog() {
  if (!confirm('Clear all entries from the Login Log? This cannot be undone.')) return;
  const btn = document.querySelector('.action-btn-danger');
  if (btn) { btn.disabled = true; btn.textContent = 'Clearing…'; }
  try {
    const data = await ownerFetch('ownerClearLoginLog');
    if (data.error) throw new Error(data.error);
    allLoginRows = [];
    loginsLoaded = true;
    renderLogins([]);
    showToast('Login log cleared.');
  } catch(e) {
    showToast('Clear failed: ' + e.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '✕ Clear'; }
  }
}

function filterLogins(query) {
  if (!loginsLoaded) return;
  const q = query.trim().toLowerCase();
  if (!q) { renderLogins(allLoginRows); return; }
  renderLogins(allLoginRows.filter(r =>
    r.name.toLowerCase().includes(q)     ||
    r.email.toLowerCase().includes(q)    ||
    r.category.toLowerCase().includes(q) ||
    r.role.toLowerCase().includes(q)
  ));
}

function renderLogins(rows) {
  const el = document.getElementById('logins-list');
  if (!rows.length) {
    el.innerHTML = '<div class="logins-empty">No login records found.</div>';
    return;
  }

  // Group by date (MM/DD/YYYY extracted from the ts string)
  const groups = {};
  const order  = [];
  rows.forEach(r => {
    // ts is like "Jan 5, 2025, 7:42 AM" — extract date label
    const dateLabel = r.ts.replace(/,\s*\d+:\d+\s*(AM|PM)$/i, '').trim();
    if (!groups[dateLabel]) { groups[dateLabel] = []; order.push(dateLabel); }
    groups[dateLabel].push(r);
  });

  const html = order.map(dateLabel => {
    const dayRows = groups[dateLabel].map(r => `
      <div class="login-row">
        <span class="login-time">${esc(r.ts.match(/\d+:\d+\s*(AM|PM)/i)?.[0] || '')}</span>
        <span class="login-name">${esc(r.name || r.email)}</span>
        <span class="login-team">${esc(r.category)}${r.role ? ' · ' + esc(r.role) : ''}</span>
        <span class="login-email">${esc(r.email)}</span>
      </div>`).join('');
    return `
      <div class="login-date-group">
        <div class="login-date-header">${esc(dateLabel)}</div>
        ${dayRows}
      </div>`;
  }).join('');

  el.innerHTML = html;
}

// =============================================================
// SECTION 9 — UTILITIES
// =============================================================
// ── Client folder health check (tech users) ──────────────────
// Calls GET /owner/diagnostics/client-folders and shows the result in
// a simple overlay. Read-only on the backend (Drive metadata only).
async function runClientFolderCheck() {
  const old = document.getElementById('folder-check-overlay');
  if (old) old.remove();
  const ov = document.createElement('div');
  ov.id = 'folder-check-overlay';
  ov.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:9999;display:flex;align-items:center;justify-content:center;padding:16px';
  ov.innerHTML = '<div style="background:#fff;color:#222;border-radius:8px;max-width:760px;width:100%;max-height:85vh;display:flex;flex-direction:column;font-family:system-ui,sans-serif">'
    + '<div style="padding:14px 18px;border-bottom:1px solid #ddd;display:flex;justify-content:space-between;align-items:center"><b>Client folder check</b>'
    + '<button onclick="document.getElementById(\'folder-check-overlay\').remove()" style="border:0;background:none;font-size:20px;cursor:pointer">&times;</button></div>'
    + '<div id="folder-check-body" style="padding:14px 18px;overflow:auto;font-size:14px;line-height:1.45">Checking every active client\u2026 this takes about 15\u201330 seconds.</div></div>';
  ov.addEventListener('click', e => { if (e.target === ov) ov.remove(); });
  document.body.appendChild(ov);
  const body = document.getElementById('folder-check-body');
  try {
    const res = await fetch(`${SCRIPT_URL}/owner/diagnostics/client-folders?id_token=${encodeURIComponent(getIdToken())}`);
    const data = await res.json();
    if (data.error) throw new Error(data.error);
    const s = data.summary;
    const sevColor = { error: '#B3261E', warning: '#B5651D', info: '#666' };
    const sevLabel = { error: 'Fix', warning: 'Check', info: 'Note' };
    let html = `<p><b>${s.checked}</b> active clients checked \u2014 <b style="color:#2E7D32">${s.ok} OK</b>, `
      + `<b style="color:#B3261E">${s.errors} need fixing</b>, <b style="color:#B5651D">${s.warnings} to check</b>.</p>`;
    const rows = (data.results || []).filter(r => r.status !== 'info');
    if (!rows.length) html += '<p>No problems found.</p>';
    rows.sort((a, b) => (a.status === b.status ? 0 : a.status === 'error' ? -1 : 1));
    html += rows.map(r => `<div style="border-top:1px solid #eee;padding:8px 0"><b>${esc(r.name)}</b> <span style="color:#888">${esc(r.clientId)}</span>`
      + r.issues.filter(i => i.severity !== 'info').map(i => `<div style="margin-left:10px;color:${sevColor[i.severity]}">`
        + `<b>${sevLabel[i.severity]}:</b> ${esc(i.message)}</div>`).join('') + '</div>').join('');
    html += `<p style="color:#888;font-size:12px;margin-top:12px">Checked ${esc(new Date(data.checkedAt).toLocaleString())}. `
      + `${s.skippedInactive} inactive row(s) skipped. Read-only: nothing was changed.</p>`;
    body.innerHTML = html;
  } catch (e) {
    body.innerHTML = '<p style="color:#B3261E">The check could not run: ' + esc(e.message) + '</p>';
  }
}

function esc(s) {
  return String(s || '')
    .replace(/&/g,'&amp;').replace(/</g,'&lt;')
    .replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

// For a value embedded inside a single-quoted JS string that's itself
// inside an HTML onclick="..." attribute (e.g. the crew card's Remove
// button, which needs a name for its confirm() prompt) -- crew/client
// names can contain apostrophes ("O'Brien"), which esc() alone doesn't
// escape since it's not otherwise special in an HTML attribute. Escapes
// backslashes and single quotes for the JS-string layer first, then
// esc() for the HTML-attribute layer around that.
function jsStr(s) {
  return esc(String(s || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'"));
}

function showToast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.add('show');
  setTimeout(() => t.classList.remove('show'), 3000);
}

// =============================================================
// SECTION 10 — STARTUP
// =============================================================
// Small settle delay before the first fetch — unlike the crew login
// page (which shows a home screen and waits for an explicit tap
// before ever loading data), this page goes straight from a Google
// sign-in redirect landing here to firing loadAll() as the very next
// thing that happens, with no pause at all. Reported flakiness was
// worse on desktop Chrome than on phone; this doesn't prove the
// adjacency of "just finished a Google sign-in redirect" and "already
// hitting Google's infrastructure again" is the cause, but it's cheap
// to test and easy to remove if it doesn't help.
// ── Missing Work Records ("Needs Attention", Schedule tab) ────
// Independent of loadAll()'s combined bundle, same reasoning as the
// crew panel's version of this same check -- a slow/failed request
// here should never block or delay the main dashboard load. 2-day
// threshold (vs. the crew view's 1-day) is enforced server-side.
async function loadMissingWorkRecords() {
  const section = document.getElementById('mwr-needs-attention');
  const list = document.getElementById('mwr-list');
  if (!section || !list) return;
  try {
    const data = await ownerFetch('ownerMissingWorkRecords', '&maxDaysLate=3');
    const missing = data.missing || [];
    if (!missing.length) { section.style.display = 'none'; return; }

    list.innerHTML = missing.map(item => {
      const dateLabel = new Date(item.date + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
      return `<div class="mwr-item">
        <div class="mwr-item-main">
          <span class="mwr-item-client">${esc(item.client)}</span>
          <span class="mwr-item-meta">${esc(item.team)} \u00b7 ${esc(dateLabel)}</span>
        </div>
        <span class="mwr-days-late">${item.daysLate}d late</span>
      </div>`;
    }).join('');
    document.getElementById('mwr-count-badge').textContent = missing.length;

    // Always starts fully expanded on (re)load -- toggleMwrCard()
    // below only affects the current viewing session, nothing is
    // remembered between page loads/refreshes, so the owner never
    // has to wonder whether a collapsed card just has nothing in it.
    document.getElementById('mwr-body').style.display = '';
    document.getElementById('mwr-toggle-icon').classList.remove('collapsed');

    section.style.display = '';
  } catch (e) {
    // Silent -- a helpful nudge, not something worth an error toast
    // over; the section just stays hidden if the check itself fails.
  }
}

// Collapse/expand only -- the card itself is never dismissed
// entirely, so the count badge stays visible either way as a
// reminder something still needs attention even while collapsed to
// see the schedule underneath.
function toggleMwrCard() {
  const body = document.getElementById('mwr-body');
  const icon = document.getElementById('mwr-toggle-icon');
  const collapsed = body.style.display === 'none';
  body.style.display = collapsed ? '' : 'none';
  icon.classList.toggle('collapsed', !collapsed);
}

// ── Vehicles: oil changes due ("Vehicles" box, Schedule tab) ─────────
// Same pattern as Missing Work Records: independent of loadAll(), silent on
// failure, hidden when nothing needs attention. Lists trucks whose oil change
// is overdue or due soon (backend: SOON_MILES / SOON_DAYS in lib/vehicles.js),
// and trucks with an interval set but no oil change logged yet.
async function loadVehicleDue() {
  const box = document.getElementById('veh-due');
  if (!box) return;
  try {
    const data = await ownerFetch('ownerVehicles');
    const order = { overdue: 0, soon: 1, no_record: 2 };
    const due = (data.vehicles || []).filter(v => v.due && v.due.status in order)
      .sort((a, b) => order[a.due.status] - order[b.due.status] || a.name.localeCompare(b.name));
    if (!due.length) { box.style.display = 'none'; return; }
    const badge = { overdue: ['mwr-days-late', 'Overdue'], soon: ['veh-soon', 'Due soon'], no_record: ['veh-none', 'No record'] };
    document.getElementById('veh-due-list').innerHTML = due.map(v => {
      const [cls, label] = badge[v.due.status];
      const ymm = [v.year, v.make, v.model].filter(Boolean).join(' ');
      const stale = v.due.mileageStale
        ? ` \u00b7 mileage last updated ${new Date(v.due.mileageDate + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}` : '';
      return `<div class="mwr-item">
        <div class="mwr-item-main">
          <span class="mwr-item-client">${esc(v.name)}${ymm ? ' \u2014 ' + esc(ymm) : ''}</span>
          <span class="mwr-item-meta">${esc(v.due.message)}${esc(stale)}</span>
        </div>
        <span class="${cls}">${label}</span>
      </div>`;
    }).join('');
    document.getElementById('veh-due-count').textContent = due.length;
    const link = document.getElementById('veh-due-sheet');
    if (data.sheetUrl) link.href = data.sheetUrl; else link.style.display = 'none';
    document.getElementById('veh-due-body').style.display = '';
    document.getElementById('veh-due-icon').classList.remove('collapsed');
    box.style.display = '';
  } catch (e) {
    // Silent, like loadMissingWorkRecords(): the box just stays hidden.
  }
}
function toggleVehDue() {
  const body = document.getElementById('veh-due-body');
  const collapsed = body.style.display === 'none';
  body.style.display = collapsed ? '' : 'none';
  document.getElementById('veh-due-icon').classList.toggle('collapsed', !collapsed);
}

setTimeout(loadAll, 400);
setTimeout(loadMissingWorkRecords, 600);
setTimeout(loadVehicleDue, 800);
