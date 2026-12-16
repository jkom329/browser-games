# Arcade high scores

Public leaderboards for the browser games, arcade-style: three-letter
initials, no accounts. Live in **Space Combat**, **Top-Down Racer**, **Reaper Tactics**
(single player), **Marine Splitting**, **Marine Tactics**, **Pong**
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
  initials: "ABC",              // 3 chars, A-Z0-9
  game: "space-combat",         // or "top-down-racer", "reaper-tactics",
                                // "marine-splitting"
  events: [1234, 5678, ...],    // ms since run start, ascending
  types:  [0, 1, ...],          // type code per event, same length
  chain: "9f2c…",               // 64-char hex, see below
  createdAt: serverTimestamp()
}
```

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
| Reaper Tactics | one per zergling kill, single player only (type 0, 1 pt) | event count |
| Marine Splitting | one per baneling shot/chain-killed (type 0, 1 pt; contact detonations don't score) + one per surviving marine on victory (type 1, 5 pts) | kills + 5 × survivors |
| Marine Tactics | one per enemy marine killed (type 0, 1 pt) + one per surviving friendly marine on victory (type 1, 5 pts) | kills + 5 × survivors |
| Pong | one per point scored vs the AI (type 0, 1 pt) + one on match win (type 1, 5 pts); vs-AI mode only, local duel posts nothing | points + 5 if match won |
| Nim | one per win in the current streak vs the AI (type 0, 1 pt), timestamps from streak start; panel offered at streak ≥ 2 (on the win, and again when the streak ends) | streak length |

Reaper Tactics and Marine Splitting have configurable force sizes, so
their boards mix setups (a 1v4 clear and an 8v26 clear rank together).
Accepted for now; if it starts to matter, encode the setup in event
types or split the boards.

**Spacing normalization.** Firestore rules enforce an average gap of
≥ 100 ms between events (the span check below). Legitimate play can bunch
events tighter in bursts — two Space Combat bullets fired 160 ms apart can
land almost together — so `scores.js` pushes later timestamps forward just
enough to satisfy the span before submitting. Count and order are
preserved; the derived score is unaffected.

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
        && request.resource.data.initials.matches('^[A-Z0-9]{3}$')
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
