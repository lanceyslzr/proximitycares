// Proximity PSW Portal, Service Worker
//
// B21. THE TWO DOMAINS WERE OUT OF STEP.
//
// This file exists TWICE, once per repo, and the copies had drifted:
//   the psw-domain header said "v12" while its CACHE was proximity-psw-v15
//   the offline fallback read caches.match('/index.html') on one domain and
//     caches.match(e.request) on the other
// Neither copy precaches any HTML, so BOTH fallbacks were dead code and the
// difference was latent rather than live. Fixed anyway, because a latent
// difference between two copies of one file is how the next real one hides.
//
// THE VERSION COMMENT NOW MATCHES THE CACHE, and that is the point of it. A
// header claiming v12 above a v15 cache is worse than no header: it is a
// statement that is confidently wrong.
//
// This copy serves proximitycares, where the portal is /psw-portal.html
// and the family marketing page is /index.html.
//
// HTML IS NEVER CACHED, deliberately. Portal deploys must be instant, and a
// cached psw-portal.html is exactly what served a stale build to HQ.
const CACHE = 'proximity-psw-v15';
const STATIC = [
  '/psw-manifest.json',
  '/psw-icon-192.png',
  'https://fonts.googleapis.com/css2?family=DM+Mono:wght@300;400;500&family=DM+Sans:wght@300;400;500;600&family=Cormorant+Garamond:ital,wght@0,300;0,400;1,300&display=swap'
];
// NOTE: no HTML in STATIC. psw-portal.html and index.html are always fetched fresh.

// ── INSTALL ──
self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE)
      .then(cache => cache.addAll(STATIC))
      .then(() => self.skipWaiting())
  );
});

// ── ACTIVATE ──
self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

// ── FETCH ──
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);

  // Ignore non-http(s) schemes (chrome-extension:, data:, blob:) — Cache API can't store them
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;

  // Always hit network for Railway API calls
  // PO1 (OUTSTANDING item 51). A WRITE THAT COULD NOT BE SENT IS NEVER ANSWERED AS A 200. A dead spot, where the
  // phone shows signal and nothing gets through, used to answer a check in or check out with a 200, and the portal
  // read any 200 as saved: it said "Signed in" or "Visit Complete" and nothing reached the server. A write that
  // fails now answers 503 with offline true, so the portal queues it. A read keeps the 200 and success false that
  // P6 measured every reader against; offline true is added to it and changes nothing for them.
  if (url.hostname === 'proximity-agent-production.up.railway.app') {
    const _po1Write = e.request.method !== 'GET' && e.request.method !== 'HEAD';
    e.respondWith(
      fetch(e.request).catch(() =>
        new Response(JSON.stringify({ success: false, error: 'Offline', offline: true }), {
          status: _po1Write ? 503 : 200,
          headers: { 'Content-Type': 'application/json' }
        })
      )
    );
    return;
  }

  // HTML (psw-portal.html, index.html, /) — ALWAYS network first, never serve stale
  if (url.pathname.endsWith('.html') || url.pathname === '/') {
    e.respondWith(
      fetch(e.request, { cache: 'no-store' })
        .then(res => res)
        // Offline. Nothing HTML is ever cached, so this finds nothing today and
        // is here for the shape rather than the effect. e.request, not a
        // hardcoded '/index.html': the portal is index.html on one domain and
        // psw-portal.html on the other, and a fallback that returns the WRONG
        // page offline is worse than one that returns none.
        .catch(() => caches.match(e.request))
    );
    return;
  }

  // Service worker JS files — never cache
  if (url.pathname.endsWith('.js') && url.pathname.includes('sw')) {
    e.respondWith(fetch(e.request, { cache: 'no-store' }));
    return;
  }

  // Everything else — cache first, network fallback
  e.respondWith(
    caches.match(e.request).then(cached => {
      if (cached) return cached;
      return fetch(e.request).then(res => {
        if (res && res.status === 200 && res.type !== 'opaque') {
          const clone = res.clone();
          caches.open(CACHE).then(cache => cache.put(e.request, clone));
        }
        return res;
      }).catch(() => caches.match(e.request));
    })
  );
});

// ── BACKGROUND SYNC — offline queue replay ──
self.addEventListener('sync', e => {
  if (e.tag === 'proximity-queue') {
    // PO1: a pass that stopped with actions still waiting (a dead spot) fails the sync, so the browser tries it again
    // later by itself; a pass that ended, or its last chance, succeeds.
    e.waitUntil(replayQueue().then((r) => { if (r && r.waiting && !e.lastChance) throw new Error('PO1: actions still waiting'); }));
  }
});

// PO1 (OUTSTANDING item 51). THE SAME RULES AS THE PAGE'S flushQueue, so a visit replayed with the app closed is
// treated exactly as one replayed with it open. In the order queued. An action leaves the queue only when the server
// answers success true: res.ok alone deleted a checkout the server answered "under 8 minutes, not saved" with a 200.
// A check in queued with no signal carries a stand in visit id; once it lands, every later action holding that id
// takes the real one, so the checkout after it can be found, and the page is told the real id. An action still holding
// a stand in id whose check in is not waiting here is left for the page, which can read the server's visit. No answer
// stops the pass, keeping the order: no response, this worker's own offline answer, or a 502, 503 or 504, which the
// visit routes never send themselves (the host's answer while the server restarts); the server's rate limiter (429)
// did nothing either. A checkout the server saved whose incident report did not (500, incident_failed and
// checkout_completed) becomes the incident report alone, sent again with incident_only, which writes nothing else.
// Any other answer holds the action for the caregiver, with the server's own words, and stops the pass: only the page
// can ask her the question it needs (a location reason, an under 8 minute visit), never this worker.
function _po1NoAnswer(res, d) { return !res || (d && d.offline === true) || (res.ok && d && d.success === false && d.error === 'Offline') || ((res.status === 502 || res.status === 503 || res.status === 504) && !(d && d.success === true)); }
function _po1Store(db, fn) { return new Promise((ok) => { const tx = db.transaction('actions', 'readwrite'); fn(tx.objectStore('actions')); tx.oncomplete = () => ok(true); tx.onerror = () => ok(false); }); }
// What a held action keeps of the server's answer: the fields its question reads, never the whole body.
const _PO1_KEEP = ['requires_override', 'requires_time_reason', 'distance_m', 'radius_m', 'reference_source', 'reference_time', 'time_negotiable', 'variance_min', 'allowed_reasons', 'sub_8_min', 'minutes_worked', 'warning', 'stated_time_rejected'];
function _po1Answer(res, d) { const b = {}; for (const k of _PO1_KEEP) if (d && d[k] !== undefined) b[k] = d[k]; return { status: res ? res.status : 0, error: (d && d.error) || '', requires_override: !!(d && d.requires_override), requires_time_reason: !!(d && d.requires_time_reason), sub_8_min: !!(d && d.sub_8_min), body: b }; }
// The checkout's incident report alone, for incident_only: the visit itself is saved.
function _po1IncidentOnly(p) { return { psw_name: p.psw_name, pin: p.pin, operator_id: p.operator_id, visit_id: p.visit_id, incident_notes: p.incident_notes, incident_only: true }; }
// S2B (OUTSTANDING item 51, Section 2): a queued check in or checkout holding the moment she tapped is sent with
// tapped_ago_ms, how long ago on this phone at this send, exactly as the page sends it (_visitBody there). A row
// queued before S2B, and an incident report alone, send none.
function _s2bBody(action) {
  const p = action.payload || {};
  if ((action.type !== 'checkin' && action.type !== 'checkout') || typeof action.tapped_at !== 'number') return p;
  return Object.assign({}, p, { tapped_ago_ms: Date.now() - action.tapped_at });
}
// One replayer at a time, this worker or the page, by the same lock name, so no action is sent twice.
async function replayQueue() {
  if (self.navigator && navigator.locks) return navigator.locks.request('proximity-queue', _po1Replay);
  return _po1Replay();
}
async function _po1Replay() {
  const db = await openQueueDB();
  const all = (await getAllFromStore(db.transaction('actions', 'readonly').objectStore('actions'))).sort((a, b) => a.id - b.id);
  const ids = {}; // stand in id to real id, for the actions read before the check in landed
  const r = { sent: 0, held: false, waiting: false, landed: {} };

  for (const action of all) {
    if (action.held) { r.held = true; break; }
    if (action.payload && ids[action.payload.visit_id]) { action.payload.visit_id = ids[action.payload.visit_id]; await _po1Store(db, (s) => s.put(action)); }
    if (String((action.payload && action.payload.visit_id) || '').startsWith('queued-')) { r.waiting = true; break; } // the page finds it
    let res = null, d = null;
    try {
      res = await fetch(action.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(_s2bBody(action))
      });
      d = await res.json().catch(() => null);
    } catch (err) { res = null; }
    // still no signal, or the server's limiter answered and did nothing: stop, keep the order, try again later
    if (_po1NoAnswer(res, d) || res.status === 429) { r.waiting = true; break; }
    if (res.ok && d && d.success === true) {
      await _po1Store(db, (s) => s.delete(action.id));
      if (action.type === 'checkin' && action.local_id && d.visit_id) {
        ids[action.local_id] = d.visit_id; r.landed[action.local_id] = d.visit_id;
        const rest = await getAllFromStore(db.transaction('actions', 'readonly').objectStore('actions'));
        for (const a of rest) if (a.payload && a.payload.visit_id === action.local_id) { a.payload.visit_id = d.visit_id; await _po1Store(db, (s) => s.put(a)); }
      }
      r.sent++;
      continue;
    }
    if (action.type === 'checkout' && res.status === 500 && d && d.incident_failed === true && d.checkout_completed === true) {
      action.type = 'incident'; action.payload = _po1IncidentOnly(action.payload); await _po1Store(db, (s) => s.put(action));
      all.push(action); // the visit is saved; its incident report is sent next, in this pass, and counted when it lands
      continue;
    }
    action.held = true;
    action.answer = _po1Answer(res, d);
    await _po1Store(db, (s) => s.put(action));
    r.held = true;
    break;
  }

  // PO1: what this pass did, so an open page toasts only what it sent or held, never "synced" for a pass that sent nothing.
  const clients = await self.clients.matchAll({ type: 'window' });
  clients.forEach(c => c.postMessage({ type: 'QUEUE_REPLAYED', po1: r }));
  return r;
}

// ── PUSH NOTIFICATIONS ──
self.addEventListener('push', e => {
  if (!e.data) return;
  let data;
  try { data = e.data.json(); } catch { data = { title: 'Proximity Care', body: e.data.text() }; }

  const title = data.title || 'Proximity Care';
  const options = {
    body: data.body || 'You have an update.',
    icon: '/psw-icon-192.png',
    badge: '/psw-icon-192.png',
    tag: data.tag || 'proximity-update',
    renotify: true,
    data: { url: data.url || '/' },
    vibrate: [200, 100, 200],
    actions: data.actions || []
  };

  e.waitUntil(self.registration.showNotification(title, options));
});

// ── NOTIFICATION CLICK ──
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const target = e.notification.data?.url || '/';
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clients => {
      for (const client of clients) {
        if (client.url.includes('proximitycares.ca') && 'focus' in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(target);
    })
  );
});

// ── INDEXEDDB HELPERS ──
function openQueueDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('proximity-offline', 1);
    req.onupgradeneeded = e => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains('actions')) {
        db.createObjectStore('actions', { keyPath: 'id', autoIncrement: true });
      }
    };
    req.onsuccess = e => resolve(e.target.result);
    req.onerror = e => reject(e.target.error);
  });
}

function getAllFromStore(store) {
  return new Promise((resolve, reject) => {
    const req = store.getAll();
    req.onsuccess = e => resolve(e.target.result || []);
    req.onerror = e => reject(e.target.error);
  });
}
