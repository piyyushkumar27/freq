# freq vs. the [NAME] spec — gap analysis (2026-12-12)
Stack stays vanilla single-file + Node/Socket.IO (React requirement explicitly dropped).

## Already shipped (spec items that exist today)

### Flow
- Landing explains the idea ("tune into an artist"), 18+ confirm gate, zero signup, anonymous
- Waiting screen with animation + cancel ("go dark") — dial-spin/frequency metaphor, not artwork
- Text chat: real-time, typing indicator (EQ bars ignite), "stranger left" notice, icebreakers (personalized when artist shared)
- "next" button (find a new stranger); ended overlay with stats
- Live online count: server broadcasts `online` (io.engine.clientsCount) — **but the client never renders it**

### Matching
- Three-pass: shared favorite artist → shared vibe → anyone eligible
- Rematch cooldown (15s) between pairs that just split (their "don't rematch skips")
- Taste matching on free-text favorites (normalized `.key` comparison)

### Music
- Per-artist generative soundtrack (WebAudio, zero files), plays for shared artist; channel-station fallback otherwise
- Mute toggle in chat header; now-playing chip in header

### Safety (report/block on every chat)
- Report + block buttons in chat header; report modal with reason + message buffer
- Content filter (blunt blocklist: self-harm/hate/threats), URL block regex, rate limit (8 msgs / 5s)
- Report buffer: last 10 msgs kept in RAM per room, attached to reports only, never stored otherwise
- Phone-number filter: **MISSING**

### Design
- Dark, music-themed, mobile-first, reduced-motion support, amber/teal on warm ink
- Background reacting to artist artwork: **MISSING**

## Missing vs. spec

| # | Spec item | Status |
|---|-----------|--------|
| 1 | Hero search box "Who's your favorite artist?" with iTunes autocomplete (debounced, match by artist ID) | Missing — free-text "add your artist" pills only; typo-splitting still possible |
| 2 | Live "people online" count rendered on landing | Server emits `online`, client ignores it |
| 3 | Nickname pick (no accounts) | Missing — freq is fully anonymous by design; easy add |
| 4 | Waiting screen shows artist artwork | Missing — dial metaphor instead (iTunes API exposes artwork for free) |
| 5 | Visible song player — YouTube IFrame card above chat; pause/volume/both-agree skip | Missing — hidden WebAudio instead (replace per 2026-12-12 decision) |
| 6 | 20s no-match → similar-artist via Last.fm; ask both ("Chat with an Atif Aslam fan?"); alternate songs | Missing entirely (no Last.fm key yet) |
| 7 | Explicit "Leave" button in chat | Missing (implicit: report/block/next → ended overlay) |
| 8 | Phone-number blocking in filter | Missing |
| 9 | Background tint derived from artist artwork | Missing |
| 10 | YouTube data-config: 5 test artists, "No song available yet" otherwise, upgrade path to Data API search | Not started (config file) |

## Deliberately out of scope for now
- React (dropped by product decision)
- YouTube Data API search (no key; config-file IDs for 5 test artists first, per decision)
- Last.fm similar-artists until key arrives (stage after YouTube + autocomplete)

## Order set by the owner (this conversation)
1. This gap analysis
2. Visible YouTube IFrame player replacing WebAudio (5 test artists in config; graceful "No song available yet"; keep chat working)
3. iTunes autocomplete on the artist input (debounced) + match by artist ID
4. Similar-artist fallback (Last.fm key needed from you) with both-accept prompt + alternating songs
5. Polish: render online count, nickname, explicit Leave, phone filter, artwork-tinted background

Rule: don't break existing matching (shared-artist → shared-vibe → any) or safety features at any stage.
