# js

ES modules, loaded from `app.js`. Every file here must also be listed in
`PRECACHE` in `sw.js`; `scripts/check-precache.mjs` fails if one is missing.

| File | What it does |
|---|---|
| `app.js` | Boot and theme modal wiring. |
| `game.js` | The game screen: questions, answers, the result and submitting it. |
| `api.js` | Calls to `/api/`, and this browser's random `client_key`. |
| `guide.js` | The line guide, from `data/network.json`. Works offline. |
| `leaderboard.js` | The leaderboard window, both boards. |
| `settings.js` | The settings window and the settings themselves, kept in local storage. |
| `theme.js` | Theme system with time-based mode, from `uwuapps-theme.md`. |
| `icons.js` | Inline SVG icons. |
| `ui.js` | Icon hydration, modals, HTML escaping. |
| `glass.js`, `glass-page.js`, `glass-blobs.js` | What is liquid glass here, and the script that draws it, unchanged from `docs/liquid-glass-spec.md`. |
| `update-bar.js` | Service worker registration and the update bar. |
| `party.js` | Party mode: the host screen, the guest screen, the protocol between them, and the relay fallback wiring. |
| `p2p.js` | Pairing over PeerJS, STUN first with a Cloudflare relay retry. Built to `docs/STUN-p2p-spec.md` and `docs/CFTURN-p2p-spec.md`; knows nothing about the quiz. |
| `chat.js` | The chat button and panel (text only, mute, off switch). `chat-core.js` is the shared filter and rate limit, identical in every uwu game. |
| `player-id.js` | The hidden per-browser id a host bans on a kick (not the leaderboard key; identical in every uwu game). `id-bans.js` keeps the host's banned ids for a reload. |
| `qr.js` | A small QR code encoder for the join link, so the host screen needs no library. |
| `matchmaking.js` | Online matches: `MatchSearch` polls `/api/match` for other searching players. Shared by every uwugames app; knows nothing about the quiz. |
