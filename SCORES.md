# Arcade high scores

Public leaderboards for the browser games, arcade-style: three-letter
initials, no accounts. Live in **Space Combat**, **Top-Down Racer**, **Reaper Tactics**
(vs zerglings and vs AI reapers), **Marine Splitting**, **Marine Tactics**, **Pong**
(vs AI) and **Nim** (vs AI) — every game on the portfolio;
the shared code is [`scores.js`](scores.js) at the repo root.

## Design: submit evidence, derive the score

A score number is never submitted. At game over the game sends an **event
log** — the millisecond timestamps (since run start) of scoring moments,
plus a type code per event — and the score is derived from that log
wherever it's displayed. Faking a top score means fabricating a whole
plausible timeline, not typing a number.

Firestore collection `scores`, document shape exactly:

```js
{
  initials: "ABC",              // 3 chars A-Z0-9, or "???" (auto-submit, below)
  game: "space-combat",         // or "top-down-racer", "reaper-tactics",
                                // "marine-splitting"
  events: [1234, 5678, ...],    // ms since run start, ascending
  types:  [0, 1, ...],          // type code per event, same length
  chain: "9f2c…",               // 64-char hex, see below
  createdAt: serverTimestamp()
}
```

**Auto-submit.** Nobody has to press Submit to capture a score. The
game-over panel registers itself as pending in `scores.js`; every
restart/leave route (Play Again, Run it again, mode/setup/menu buttons,
restart keys) calls `flushPendingScore()` first, which fire-and-forget
posts the score with the typed initials if valid, else the remembered
initials (localStorage `arcade-initials`), else `"???"`. Skip posts the
same way instead of discarding. Each game-over submits at most once;
the explicit Submit button remains for posting immediately, and a
failed explicit submit re-arms the auto-submit retry. `"???"` is never
stored as remembered initials. Until the rules below (which allow
`"???"`) are published in the console, a permission rejection of a
`"???"` submit retries as `"UNK"` — accepted by the previous rules —
and the board renders `"UNK"` back as `"???"`, so anonymous scores are
captured either way; after the rules update the fallback is dormant.

**Hash chain.** `chain` is the SHA-256 hex of a canonical string:
`salt|game|initials|t0:k0,t1:k1,…` with a salt constant in `scores.js`.
The salt is friction, not a secret — anyone can read the source. The
leaderboard recomputes the chain for every entry and silently hides any
that don't match, so tampered entries sit in the database but never render.

**Derived scores**

| Game | Events | Score |
|---|---|---|
| Space Combat | one per drone kill; type 0 scout / 1 hunter / 2 drifter, 1 pt each | event count (= HITS) |
| Top-Down Racer | checkpoint every 5 s survived (type 0) + final crash event (type 1) | last timestamp = survival seconds |
| Reaper Tactics | one per enemy kill — zergling or AI reaper (type 0, 100 pts); on victory, one per full 10 HP remaining across surviving reapers (type 1, 10 pts) + victory marker (type 2 vs zerglings / type 3 vs AI reapers, 0 pts) | kills + health + time bonus (below); defeat = kills only |
| Marine Splitting | one per baneling shot/chain-killed (type 0, 100 pts; contact detonations don't score); on victory, one per full 10 HP remaining across surviving marines (type 1, 10 pts) + victory marker (type 2, 0 pts) | kills + health + time bonus (below); defeat = kills only |
| Marine Tactics | one per enemy marine killed (type 0, 1 pt) + one per surviving friendly marine on victory (type 1, 5 pts) | kills + 5 × survivors |
| Pong | one per point scored vs the AI (type 0, 1 pt) + one on match win (type 1, 5 pts); vs-AI mode only, local duel posts nothing | points + 5 if match won |
| Nim | one per win in the current streak vs the AI (1 pt; event type = difficulty, 0 easy … 3 perfect), timestamps from streak start; panel offered at streak ≥ 2 (on the win, and again when the streak ends) | streak length |

Reaper Tactics and Marine Splitting have configurable force sizes, so
their boards mix setups (a 1v4 clear and an 8v26 clear rank together).
Accepted for now; if it starts to matter, encode the setup in event
types or split the boards.

**Time bonus (Reaper Tactics / Marine Splitting).** On a win you kill
everything every time, so kills alone don't discriminate between runs.
Victory therefore also scores remaining health (type 1 events above)
and speed: clear time is the last kill event's timestamp, par scales
with kills (Reaper vs zerglings: 15 s + 4 s/kill, so 1v4 par is 31 s;
Reaper vs AI reapers: 14 s + 6 s/kill, so 1v1 par is 20 s — sim bot
clears in ~15 s; Splitting:
5 s + 0.5 s/kill, so 12v24 par is 17 s — tuned from sims, where a bot
clears 1v4 in ~11 s and a 12v24 bust in ~6 s), and the bonus is
`max(0, par − clear) × 5` points. The type 2 marker is how derivation
knows the run was a victory (a win with under 10 HP left appends no
type 1 events, so health events alone can't signal it). The game-over
panel shows the kills / health / time breakdown. Entries posted before
this design (1-pt kills, per-survivor events) derive under the new
values — no marker, so no time bonus; acceptable at current board size.

**Spacing normalization.** Firestore rules enforce an average gap of
≥ 100 ms between events (the span check below). Legitimate play can bunch
events tighter in bursts — two Space Combat bullets fired 160 ms apart can
land almost together — so `scores.js` pushes later timestamps forward just
enough to satisfy the span before submitting. Count and order are
preserved; kill/health points are unaffected, and the time bonus moves
only if kill timestamps themselves were bunched (the panel breakdown is
computed post-normalization, so it always matches the board).

**Reads.** The derived score isn't a stored field, so Firestore can't sort
by it. `fetchLeaderboard` pulls the 500 most recent documents, filters to
the game, verifies chains, derives scores, and sorts client-side. Fine at
arcade scale; if the board ever grows past that, add a composite index
(`game` + `createdAt`) and filter server-side.

**Auth.** Writes sign in anonymously first (invisible to the player);
reads are public. The games fail soft: if Firebase is unreachable or
unconfigured, the panel shows "Leaderboard offline" and play is unaffected.

## Firestore security rules

Paste into Firebase console → Firestore → Rules. Create-only, exact shape,
span check; nobody can edit or delete entries from the client (moderation
is deleting documents in the console).

```
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /scores/{id} {
      allow read: if true;
      allow create: if request.auth != null
        && request.resource.data.keys().hasOnly(
             ['initials', 'game', 'events', 'types', 'chain', 'createdAt'])
        && request.resource.data.initials.matches('^([A-Z0-9]{3}|\?\?\?)$')
        && request.resource.data.game in ['space-combat', 'top-down-racer',
             'reaper-tactics', 'marine-splitting', 'marine-tactics',
             'pong', 'nim']
        && request.resource.data.events is list
        && request.resource.data.types is list
        && request.resource.data.events.size() == request.resource.data.types.size()
        && request.resource.data.events.size() >= 1
        && request.resource.data.events.size() <= 2000
        && request.resource.data.events[0] >= 0
        && (request.resource.data.events.size() == 1
            || request.resource.data.events[request.resource.data.events.size() - 1]
               - request.resource.data.events[0]
               >= (request.resource.data.events.size() - 1) * 100)
        && request.resource.data.chain.matches('^[0-9a-f]{64}$')
        && request.resource.data.createdAt == request.time;
      allow update, delete: if false;
    }
  }
}
```

Rules can't loop, so per-element checks (monotonic timestamps, type-code
ranges) aren't expressible there — the hash chain plus display-side
verification covers that layer.

## Swapping in the real Firebase config

1. Firebase console → create project → add a **Web app** → copy its
   `firebaseConfig` object.
2. Paste it over the `FIREBASE_CONFIG` placeholder at the top of
   `scores.js`. That's the only place the config lives; both games pick it
   up via `initScores()`.
3. In the console: enable **Firestore** (production mode), paste the rules
   above, and enable **Authentication → Anonymous** sign-in.
4. Push to GitHub Pages and play a run of each game to verify end to end.

## Still to do

- **App Check** (reCAPTCHA Enterprise, invisible) so Firestore requests
  must come from the real pages on this domain — the layer that stops
  scripts/curl from posting forged logs. Needs the Firebase project first;
  then `initializeAppCheck` in `scores.js` and enforcement in the console.
- Reaper Tactics two-player mode and Pong local duel post no scores
  (local versus). Nim two-player mode likewise.
