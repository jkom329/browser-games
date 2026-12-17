// scores.js — arcade high scores for the browser games.
//
// Design: a score number is never submitted. The game submits an event log
// (millisecond timestamps of scoring moments + a type code per event) and
// the score is derived from that log wherever it is displayed. See SCORES.md.
//
//   import { initScores, submitScore, fetchLeaderboard, mountScorePanel,
//            flushPendingScore }
//     from '../scores.js';
//
// Everything here fails soft: if Firebase is unreachable or unconfigured,
// submit/fetch reject and the UI helper shows an "offline" note. The games
// must never break because scores failed.

// ---------------------------------------------------------------------------
// Firebase config for project "browser-games-scores" (free Spark plan).
// This is the ONLY place the config lives; games call initScores() with
// no argument to use it. These values are public identifiers, not secrets.
// ---------------------------------------------------------------------------
export const FIREBASE_CONFIG = {
  apiKey: 'AIzaSyCfbe8CmE5xqYypSv4JGsX0xMqoNVVizgk',
  authDomain: 'browser-games-scores.firebaseapp.com',
  projectId: 'browser-games-scores',
  storageBucket: 'browser-games-scores.firebasestorage.app',
  messagingSenderId: '593145663865',
  appId: '1:593145663865:web:127c15634e60b3d1689fa8',
};

const SDK_VERSION = '10.14.1';
const SDK_BASE = `https://www.gstatic.com/firebasejs/${SDK_VERSION}/`;

// Friction only, not a secret: anyone can read this file. The chain makes
// casual tampering visible at display time; it does not prove honest play.
const CHAIN_SALT = 'jkom-arcade-v1';

// Firestore rules enforce an average gap of >= 100 ms between events
// (span check). Legitimate play can bunch events tighter than that in
// bursts (e.g. two Space Combat bullets landing almost together), so
// timestamps are spacing-normalized before submit: order and count are
// preserved, later events are pushed forward only as much as needed.
const MIN_AVG_GAP_MS = 100;
const MAX_EVENTS = 2000;
// Leaderboard reads pull the most recent docs and derive/sort client-side,
// because the derived score is not a stored field Firestore can order by.
const FETCH_SCAN_LIMIT = 500;

// Point values per event type code, per game. Racer's score is time-based
// (last event timestamp), so it has no point table.
export const POINT_VALUES = {
  'space-combat': { 0: 1, 1: 1, 2: 1 }, // 0 scout, 1 hunter, 2 drifter drone
  // 0 enemy kill (zergling or AI reaper), 1 per full 10 HP remaining on
  // victory, 2 victory marker (vs zerglings), 3 victory marker (vs AI
  // reapers — longer fights, so a longer par below)
  'reaper-tactics': { 0: 100, 1: 10, 2: 0, 3: 0 },
  // 0 baneling kill, 1 per full 10 HP remaining on victory, 2 victory marker
  'marine-splitting': { 0: 100, 1: 10, 2: 0 },
  'marine-tactics': { 0: 1, 1: 5 }, // 0 enemy marine kill, 1 surviving marine (victory)
  'pong': { 0: 1, 1: 5 }, // 0 point vs AI, 1 match win (vs AI only)
  'nim': { 0: 1, 1: 1, 2: 1, 3: 1 }, // win in streak vs AI; type = difficulty (0 easy … 3 perfect)
};

// Reaper Tactics / Marine Splitting: on a win you kill everything every
// time, so kills alone don't discriminate. Victory (type 2 marker event)
// adds remaining-health points (type 1 events) plus a time bonus derived
// from the last kill's timestamp vs a par that scales with kill count.
// Defeat logs have no marker: score is kills only.
export const TIME_BONUS = {
  'reaper-tactics': { parBase: 15, parPerKill: 4, ptsPerSec: 5,
    // Vs-AI reaper fights run much longer (retreats + regen): par tuned
    // from sims so a clean 1v1 win earns a real but not dominant bonus.
    vsAi: { parBase: 14, parPerKill: 6 } },
  // Par tuned from sims: a 12v24 bust resolves in ~6 s for a bot, so
  // par 17 s leaves headroom for human reaction without maxing out.
  'marine-splitting': { parBase: 5, parPerKill: 0.5, ptsPerSec: 5 },
};

// Score breakdown for the time-bonus games, from parallel events/types
// arrays (as stored). Other games get { total } only.
export function deriveBreakdown(game, events, types) {
  const table = POINT_VALUES[game] || {};
  let kills = 0, health = 0, lastKillMs = null, victory = false, vsAi = false;
  for (let i = 0; i < events.length; i++) {
    if (types[i] === 0) { kills += table[0] ?? 0; lastKillMs = events[i]; }
    else if (types[i] === 1) health += table[1] ?? 0;
    else if (types[i] === 2) victory = true;
    else if (types[i] === 3) { victory = true; vsAi = true; }
  }
  const cfg = TIME_BONUS[game];
  let time = 0, clearSeconds = null, par = null;
  if (cfg && victory) {
    const killCount = types.filter((k) => k === 0).length;
    clearSeconds = (lastKillMs ?? events[events.length - 1]) / 1000;
    const parCfg = vsAi && cfg.vsAi ? cfg.vsAi : cfg;
    par = parCfg.parBase + parCfg.parPerKill * killCount;
    time = Math.round(Math.max(0, par - clearSeconds) * cfg.ptsPerSec);
  }
  return { total: kills + health + time, kills, health, time, victory, clearSeconds, par };
}

export function deriveScore(game, events, types) {
  if (!events || events.length === 0) return 0;
  if (game === 'top-down-racer') return events[events.length - 1] / 1000; // seconds survived
  if (TIME_BONUS[game]) return deriveBreakdown(game, events, types).total;
  const table = POINT_VALUES[game] || {};
  let total = 0;
  for (let i = 0; i < events.length; i++) total += table[types[i]] ?? 0;
  return total;
}

export function formatScore(game, score) {
  return game === 'top-down-racer' ? score.toFixed(2) + ' s' : String(score);
}

// events: [{ t: msSinceStart, k: typeCode }, ...]
// Returns parallel { events: [ms...], types: [int...] } sorted by time and
// spacing-normalized so (last - first) >= (count - 1) * MIN_AVG_GAP_MS.
export function normalizeEvents(events) {
  const clean = (events || [])
    .filter((e) => e && Number.isFinite(e.t))
    .map((e) => ({ t: Math.max(0, Math.round(e.t)), k: e.k | 0 }))
    .sort((a, b) => a.t - b.t)
    .slice(0, MAX_EVENTS);
  for (let i = 1; i < clean.length; i++) {
    const floor = clean[0].t + i * MIN_AVG_GAP_MS;
    if (clean[i].t < floor) clean[i].t = floor;
  }
  return { events: clean.map((e) => e.t), types: clean.map((e) => e.k) };
}

export function canonicalString(game, initials, events, types) {
  const parts = events.map((t, i) => `${t}:${types[i]}`);
  return `${CHAIN_SALT}|${game}|${initials}|${parts.join(',')}`;
}

export async function computeChain(game, initials, events, types) {
  const data = new TextEncoder().encode(canonicalString(game, initials, events, types));
  const digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ---------------------------------------------------------------------------
// Firebase wiring (lazy: SDK is only fetched on first use)
// ---------------------------------------------------------------------------
let config = FIREBASE_CONFIG;
let fbPromise = null;

export function initScores(cfg) {
  if (cfg) config = cfg;
  return isConfigured();
}

export function isConfigured() {
  return !!(config && config.apiKey && !String(config.apiKey).startsWith('REPLACE_ME'));
}

async function loadFirebase() {
  if (!isConfigured()) throw new Error('scores-not-configured');
  if (!fbPromise) {
    fbPromise = (async () => {
      const [appMod, authMod, fsMod] = await Promise.all([
        import(SDK_BASE + 'firebase-app.js'),
        import(SDK_BASE + 'firebase-auth.js'),
        import(SDK_BASE + 'firebase-firestore.js'),
      ]);
      const app = appMod.initializeApp(config);
      return {
        auth: authMod.getAuth(app),
        db: fsMod.getFirestore(app),
        signInAnonymously: authMod.signInAnonymously,
        collection: fsMod.collection,
        addDoc: fsMod.addDoc,
        getDocs: fsMod.getDocs,
        query: fsMod.query,
        orderBy: fsMod.orderBy,
        limit: fsMod.limit,
        serverTimestamp: fsMod.serverTimestamp,
      };
    })();
    // Don't cache a failed load forever; a later retry may succeed.
    fbPromise.catch(() => { fbPromise = null; });
  }
  return fbPromise;
}

// Initials are 3 chars A-Z/0-9, plus one special case: "???" is the
// auto-submit placeholder for a score captured without initials entry.
// Until the Firestore rules allowing "???" are published, a permission
// rejection retries as "UNK" (which the old rules accept) and the board
// renders "UNK" back as "???", so anonymous scores are never lost
// waiting on the rules update. Once the rules land, "???" stores
// directly and the fallback stays dormant.
export const AUTO_INITIALS = '???';
export const AUTO_FALLBACK_INITIALS = 'UNK';
export function cleanInitials(initials) {
  const raw = String(initials || '').trim().toUpperCase();
  if (raw === AUTO_INITIALS) return AUTO_INITIALS;
  return raw.replace(/[^A-Z0-9]/g, '').slice(0, 3);
}

// Submit an event log. events: [{ t, k }, ...]. Resolves to
// { id, initials, game, score } on success; rejects on any failure.
export async function submitScore(game, initials, events) {
  const clean = cleanInitials(initials);
  if (clean.length !== 3) throw new Error('initials-must-be-3-chars');
  const norm = normalizeEvents(events);
  if (norm.events.length === 0) throw new Error('no-events');
  const fb = await loadFirebase();
  if (!fb.auth.currentUser) await fb.signInAnonymously(fb.auth);
  async function attempt(initials) {
    const chain = await computeChain(game, initials, norm.events, norm.types);
    const ref = await fb.addDoc(fb.collection(fb.db, 'scores'), {
      initials,
      game,
      events: norm.events,
      types: norm.types,
      chain,
      createdAt: fb.serverTimestamp(),
    });
    return { id: ref.id, initials, game, score: deriveScore(game, norm.events, norm.types) };
  }
  try {
    return await attempt(clean);
  } catch (e) {
    const denied = e && (e.code === 'permission-denied'
      || /permission/i.test(String(e.message || '')));
    if (clean !== AUTO_INITIALS || !denied) throw e;
    try {
      return await attempt(AUTO_FALLBACK_INITIALS);
    } catch (e2) {
      throw e; // surface the original rejection
    }
  }
}

// Returns up to `limit` entries { id, initials, score, createdAt } sorted by
// derived score desc. Entries whose hash chain doesn't recompute are hidden.
// Reads are public; no sign-in. Rejects if Firebase is unreachable.
export async function fetchLeaderboard(game, limit = 10) {
  const fb = await loadFirebase();
  const q = fb.query(
    fb.collection(fb.db, 'scores'),
    fb.orderBy('createdAt', 'desc'),
    fb.limit(FETCH_SCAN_LIMIT),
  );
  const snap = await fb.getDocs(q);
  const entries = [];
  for (const doc of snap.docs) {
    const d = doc.data();
    if (d.game !== game) continue;
    if (!Array.isArray(d.events) || !Array.isArray(d.types)) continue;
    if (d.events.length !== d.types.length || d.events.length === 0) continue;
    const expected = await computeChain(d.game, d.initials, d.events, d.types);
    if (expected !== d.chain) continue; // tampered or malformed: never render
    entries.push({
      id: doc.id,
      // "UNK" is the stored form of an anonymous auto-submit captured
      // before the "???" rules update; display it as "???".
      initials: d.initials === AUTO_FALLBACK_INITIALS ? AUTO_INITIALS : d.initials,
      score: deriveScore(game, d.events, d.types),
      createdAt: d.createdAt && d.createdAt.toDate ? d.createdAt.toDate() : null,
    });
  }
  entries.sort((a, b) => b.score - a.score);
  return entries.slice(0, limit);
}

// ---------------------------------------------------------------------------
// UI helper: initials entry + top-10 leaderboard, mountable in any overlay.
// Styling inherits the host game's font/colors (currentColor) so it matches
// both the dark Space Combat panel and the light Racer overlay.
// ---------------------------------------------------------------------------
let stylesInjected = false;
function injectStyles() {
  if (stylesInjected || typeof document === 'undefined') return;
  stylesInjected = true;
  const style = document.createElement('style');
  style.textContent = `
    .arcade-scores { margin: 18px auto 0; max-width: 340px; text-align: center; font-size: 12px; }
    .arcade-scores .as-title { letter-spacing: .14em; font-size: 10px; opacity: .65; margin: 0 0 10px; text-transform: uppercase; }
    .arcade-scores .as-entry { display: flex; gap: 8px; justify-content: center; align-items: stretch; }
    .arcade-scores input {
      width: 92px; padding: 9px 6px; text-align: center; font: inherit; font-size: 18px;
      letter-spacing: .35em; text-transform: uppercase; color: inherit;
      background: transparent; border: 1px solid currentColor; border-radius: 0; outline: none;
    }
    .arcade-scores button {
      font: inherit; font-size: 11px; letter-spacing: .08em; text-transform: uppercase;
      padding: 9px 14px; color: inherit; background: transparent;
      border: 1px solid currentColor; border-radius: 0; cursor: pointer;
    }
    .arcade-scores button:disabled { opacity: .45; cursor: default; }
    .arcade-scores .as-skip { border-color: transparent; opacity: .65; }
    .arcade-scores .as-status { min-height: 16px; margin: 8px 0 0; font-size: 11px; opacity: .7; }
    .arcade-scores ol { list-style: none; margin: 10px 0 0; padding: 0; text-align: left; }
    .arcade-scores li {
      display: flex; justify-content: space-between; gap: 16px;
      padding: 5px 8px; border-top: 1px solid currentColor; border-top-color: color-mix(in srgb, currentColor 25%, transparent);
      font-variant-numeric: tabular-nums;
    }
    .arcade-scores li.as-you { font-weight: 700; outline: 1px solid currentColor; outline-offset: -1px; }
    .arcade-scores .as-rank { opacity: .55; margin-right: 10px; }
  `;
  document.head.appendChild(style);
}

export async function renderLeaderboard(container, game, highlightId) {
  injectStyles();
  container.innerHTML = '<p class="as-title">High scores</p><p class="as-status">Loading…</p>';
  let entries;
  try {
    entries = await fetchLeaderboard(game, 10);
  } catch (e) {
    container.innerHTML = '<p class="as-title">High scores</p><p class="as-status">Leaderboard offline.</p>';
    return [];
  }
  if (entries.length === 0) {
    container.innerHTML = '<p class="as-title">High scores</p><p class="as-status">No scores yet — be the first.</p>';
    return entries;
  }
  const rows = entries.map((e, i) =>
    `<li${e.id === highlightId ? ' class="as-you"' : ''}>` +
    `<span><span class="as-rank">${i + 1}.</span>${e.initials}</span>` +
    `<span>${formatScore(game, e.score)}</span></li>`).join('');
  container.innerHTML = `<p class="as-title">High scores</p><ol>${rows}</ol>`;
  return entries;
}

// ---------------------------------------------------------------------------
// Auto-submit: a score on a game-over panel must never be lost just because
// the player hit Play Again (or Skip, or a mode button) without pressing
// Submit. mountScorePanel registers its panel as pending; games call
// flushPendingScore() on every restart/leave route, which fire-and-forget
// submits with the typed initials if valid, else the remembered initials,
// else "???". Guarded so each game-over submits at most once.
// ---------------------------------------------------------------------------
let pendingPanel = null;
export function flushPendingScore() {
  if (pendingPanel) pendingPanel.autoSubmit();
}

function rememberedInitials() {
  try {
    const v = cleanInitials(localStorage.getItem('arcade-initials') || '');
    return v.length === 3 && v !== AUTO_INITIALS ? v : '';
  } catch (e) { return ''; }
}

// Full game-over panel: initials entry (if events non-empty), submit/skip,
// then the leaderboard with the player's entry highlighted. Leaving the
// panel by any route auto-submits (see flushPendingScore above).
// opts: { game, events, scoreText } — scoreText optional, shown in the title.
// Returns a handle { autoSubmit } (also registered as the pending panel).
export function mountScorePanel(container, opts) {
  injectStyles();
  const { game, events } = opts;
  // A previous panel still pending (restart route we don't hook): capture it.
  flushPendingScore();
  container.innerHTML = '';
  container.className = 'arcade-scores';
  const board = document.createElement('div');

  if (!events || events.length === 0) {
    container.appendChild(board);
    renderLeaderboard(board, game, null);
    return { autoSubmit() {} };
  }

  const title = document.createElement('p');
  title.className = 'as-title';
  title.textContent = opts.scoreText ? `Score ${opts.scoreText} — enter initials` : 'Enter your initials';
  const entry = document.createElement('div');
  entry.className = 'as-entry';
  const input = document.createElement('input');
  input.maxLength = 3;
  input.placeholder = 'ABC';
  input.setAttribute('aria-label', 'Your initials, 3 characters');
  input.autocomplete = 'off';
  input.autocapitalize = 'characters';
  input.value = rememberedInitials();
  const submitBtn = document.createElement('button');
  submitBtn.type = 'button';
  submitBtn.textContent = 'Submit';
  const skipBtn = document.createElement('button');
  skipBtn.type = 'button';
  skipBtn.className = 'as-skip';
  skipBtn.textContent = 'Skip';
  const status = document.createElement('p');
  status.className = 'as-status';
  status.textContent = 'Posts automatically if you just play again.';
  entry.append(input, submitBtn, skipBtn);
  container.append(title, entry, status, board);

  input.addEventListener('input', () => {
    input.value = input.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 3);
  });

  let submitted = false; // a submit (explicit or auto) has been fired
  let done = false;      // entry UI replaced by the board
  function clearPending() {
    if (pendingPanel === panel) pendingPanel = null;
    if (typeof window !== 'undefined') window.removeEventListener('pagehide', onPageHide);
  }
  function resolveInitials() {
    const typed = cleanInitials(input.value);
    if (typed.length === 3 && typed !== AUTO_INITIALS) return typed;
    return rememberedInitials() || AUTO_INITIALS;
  }
  // Fire-and-forget: never blocks restart, failures are silent. Typed or
  // remembered initials are kept as the remembered ones; "???" never is.
  function fireSubmit(initials) {
    submitted = true;
    clearPending();
    if (initials !== AUTO_INITIALS) {
      try { localStorage.setItem('arcade-initials', initials); } catch (e) {}
    }
    return submitScore(game, initials, events);
  }
  const panel = {
    autoSubmit() {
      if (submitted) return;
      fireSubmit(resolveInitials()).catch(() => {});
    },
  };
  function onPageHide() { panel.autoSubmit(); }
  pendingPanel = panel;
  if (typeof window !== 'undefined') window.addEventListener('pagehide', onPageHide);

  async function finish(highlightId) {
    if (done) return;
    done = true;
    entry.remove();
    title.textContent = 'High scores';
    await renderLeaderboard(board, game, highlightId);
    title.remove(); // renderLeaderboard supplies its own title
  }

  async function doSubmit() {
    if (submitted) return;
    const initials = cleanInitials(input.value);
    if (initials.length !== 3 || initials === AUTO_INITIALS) {
      status.textContent = 'Enter 3 characters (A–Z, 0–9).'; input.focus(); return;
    }
    submitBtn.disabled = true; skipBtn.disabled = true;
    status.textContent = 'Submitting…';
    try {
      const res = await fireSubmit(initials);
      status.textContent = 'Score posted.';
      input.blur();
      await finish(res.id);
    } catch (e) {
      // Explicit submit failed: re-arm so Play Again retries via auto-submit.
      submitted = false;
      pendingPanel = panel;
      if (typeof window !== 'undefined') window.addEventListener('pagehide', onPageHide);
      status.textContent = 'Could not post score (offline?).';
      submitBtn.disabled = false; skipBtn.disabled = false;
      renderLeaderboard(board, game, null);
    }
  }

  submitBtn.addEventListener('click', doSubmit);
  // Skip no longer loses the score: it posts with typed/remembered/"???"
  // initials, then shows the board.
  skipBtn.addEventListener('click', () => {
    input.blur();
    if (!submitted) {
      const p = fireSubmit(resolveInitials());
      p.then((res) => finish(res.id), () => {
        // Post failed: re-arm so the next restart/mount retries it.
        submitted = false; pendingPanel = panel;
        finish(null);
      });
    } else {
      finish(null);
    }
  });
  input.addEventListener('keydown', (e) => {
    e.stopPropagation(); // keep game key handlers (restart/steer) out of typing
    if (e.key === 'Enter') { e.preventDefault(); doSubmit(); }
  });
  // Show the current board under the entry form right away.
  renderLeaderboard(board, game, null);
  setTimeout(() => { try { input.focus({ preventScroll: true }); } catch (e) {} }, 60);
  return panel;
}
