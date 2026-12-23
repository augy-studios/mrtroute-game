# main-site

What Vercel deploys, served at <https://mrtnav.uwuapps.org>. No build step:
these files are served as they are, and `api/` holds the serverless
functions.

| Path | What it is |
|---|---|
| `index.html` | The game page. Its `<head>` is the template every other page copies. |
| `404.html`, `404.css` | Not-found page. |
| `sw.js` | Service worker: offline shell, and the update bar's waiting worker. |
| `manifest.json` | PWA manifest. |
| `api/` | The game API, the only place questions are made and answers checked. See `api/README.md`. |
| `css/` | Theme system and app styles. |
| `js/` | ES modules. `app.js` is the entry point. |
| `data/` | Vendored sgraildata snapshot, and the line guide built from it. |
| `images/` | Manifest screenshots. |

**Liquid glass:** the header, the dialogs and the chat are liquid glass,
to `docs/liquid-glass-spec.md` at the repo root: they bend the page behind them
in Chromium, and are frosted with lit edges elsewhere. Cards are content, so
they stay plain. `js/glass-page.js`, `js/glass-blobs.js` and `css/liquid-glass.css` are copied from
the spec unchanged; `js/glass.js` says what is glass here. Graphics Low in
Settings brings back the frosted glass.

**The game screen:** the page opens straight on a question. Four answers,
one tap; the right answer and the one picked are marked at once, with a line
saying why, and Next moves on. Keys 1 to 4 answer too. Ten questions make a
run, easy to hard. At the end the run can go on the leaderboard under a name,
which this browser remembers. A run left open survives a reload, keyed by a
random `client_key` in local storage. The trophy button opens both
leaderboards, best score and total points.

**Settings:** the gear button holds the bots' `/settings` that make sense in
a browser, kept in local storage and separate from the bots':

| Setting | Default | What it does |
|---|---|---|
| Leaderboard name | not set | Checked by `/api/leaderboard/name`; also saved by every successful submit. |
| Add finished runs automatically | off | Submits every finished run under the saved name. Needs a name; clearing it turns this off. |

The bots' "remove old cards" is left out: there are no old cards here.

**Party mode:** the people button. One screen hosts: it shows a QR code, a
six-character code and a join link (`/join?id=CODE`), then the questions.
Up to eight players in all, the host included. In the lobby the host picks
"You: Play / Just show the screen" (default Play): when playing, the host
answers on its own screen in the `host` seat and takes one of the eight, so
seven phones can join; "Just show the screen" is the big-screen mode for up
to eight phones. Online matches always play. Phones join, by scanning, by the link, or by typing the code, and
answer on their own phones within 30 seconds. The host is the only client
that calls the game API. When everyone has answered, or the time is up, it
answers with the party's most common pick (ties go to whoever answered
first; nobody answering means a random pick), and scores each player against
the answer that comes back. Players are ranked at the end, and the party's
own run, that one host run, can go on the leaderboard under a name. Players'
own scores never do.

**Live chat:** in parties and online matches, every screen, the host's
included, has a chat button (speech bubble, unread badge). Messages go over
the same peer to peer connection, relayed by the host; nothing is sent to or
stored on a server, and it is gone when the game ends. Text is up to 140
characters, run through the GFTV word filter (`js/chat-core.js`, links are
removed too), plus one-tap quick reactions. The host cleans every message and
allows 3 per 5 seconds per player (a faster sender gets "Slow down a little.").
Each player can mute another (this device, this session) and turn chat off in
Settings (device wide; the host still relays for others). The host can remove
a guest ("Remove" in the player list, with a confirm): that guest is told, and
its seat and link are refused until the party ends. New messages: `chat`
(phone to host, and host to all), `chatSlow`, `kicked`; older builds ignore
them, so the protocol version is unchanged.
Kicks also use a hidden random per-browser id (`js/player-id.js`) so a reload
doesn't get round them; the id isn't the leaderboard key and never leaves the
game connection. The host keeps removed ids in session storage, so a reload
that reopens the same code still refuses them (`js/id-bans.js`).

The phones talk straight to the host screen over WebRTC: PeerJS 1.5.4 from
cdnjs, loaded only when party mode is opened, its free public broker for the
introduction, and STUN only. A phone whose direct path does not open within
15 seconds asks `/api/turn` for short-lived Cloudflare relay credentials and
tries once more, for up to 20 seconds, saying "Trying another route...". If
the relay is unavailable it says what the STUN-only build says. Pairing is
`js/p2p.js`, built to `docs/STUN-p2p-spec.md` and `docs/CFTURN-p2p-spec.md`;
the party itself is `js/party.js`.

| Message | Direction | Meaning |
|---|---|---|
| `hello { v }` | phone to host | Send me everything. An old `v` gets `reload`. |
| `answer { qid, choice }` | phone to host | One answer, locked once sent. |
| `ping` | phone to host | Every half second; a phone silent for 4 seconds is dropped and can rejoin. |
| `bye` | phone to host | Leaving on purpose; frees the seat, the code stays live. |
| `state` | host to phone | The full picture for that phone, 20 times a second. |
| `full`, `end`, `reload` | host to phone | No seat left; the host ended the party; reload to match the host's build. |

A reload on either side comes back to the same party: the host keeps the
game in session storage and its code in local storage, and a phone keeps its
seat id, so its score survives. A screen wake lock keeps both awake.

**Privacy:** the PeerJS broker sees each device's peer id and IP address,
never what is sent. Connected devices learn each other's public IP address.
When the relay is used, Cloudflare carries the encrypted traffic and sees
both devices' IP addresses, never the content, and the phone's peer sees a
Cloudflare address instead of the phone's own. The party window says so.

## Online matches

"Find a match" in the party window pairs a player with strangers who are
searching too, then plays over the same peer-to-peer party (STUN, with the
Cloudflare relay fallback). The player picks a match size from 2 to 8; only
players who picked the same size are matched. The host's own screen plays as
one of the players, and the match is an ordinary party run, so it can be added
to the leaderboard the usual way.

- **Reload:** each tab remembers its match for 15 minutes (`mrtnav.onlineMatch`
  in sessionStorage). After a reload the host reopens the same code as an
  ordinary party (no auto start, its own stored party code untouched) with
  the note "Reopened your online match", and guests rejoin the same code,
  asking again every 2 seconds for up to 20 while the host reloads too. A
  reload never starts a new search. Leaving, ending or being removed clears it.
- **How:** the browser polls `POST /api/match` about every two seconds
  (`main-site/js/matchmaking.js`). One queue is shared by every uwugames app
  (`uwugames_matchmaking`). The longest-waiting player hosts under the code
  they sent and their options apply; the others join that code and see the
  host's options on the "Match found" screen.
- **Skill first, then anyone:** matches are by skill within a window of 0.1
  either side, which widens to anyone after 30 seconds. Skill is this
  browser's percentile (0 to 1) of its best leaderboard score among every
  name's best, worked out on the server by `lineorder_match_skill` from the
  runs this browser's `client_key` played and submitted. No history means
  unrated, treated as 0.5. If that function is not applied, everyone is
  unrated and matching still works.
- **Migrations:** `005_uwugames_matchmaking.sql` (the shared queue, already
  applied) and `006_lineorder_match_skill.sql` (this game's skill function).
- **Firewall, by hand:** in the Vercel dashboard add a rule for `/api/match`,
  keyed by IP, 120 requests per 60 seconds, action Deny.

**Line guide:** the route button lists every line's stations in order, with
where branches leave and loops return. It reads `data/network.json`, which is
precached, so it works with no connection.

**Offline:** the page, its scripts, the line data and the Jua font are
precached, so the site loads with no connection and says questions need one,
offering the line guide meanwhile. It carries on by itself when the
connection returns. Nothing under `/api/` is ever cached.

**Updates:** a new service worker installs and waits. The update bar at the
top of the page offers Reload or Not now, and nothing reloads until the reader
asks. See `update-bar-spec.md` at the repo root.

**Theme:** `uwuapps-theme.md`, with the time-based mode: light, dark, or
follow the clock (light 09:00 to 18:00), resolved before first paint.

Bump `VERSION` in `sw.js` on every change to anything in this directory.

## Environment variables (Vercel)

Documented in `.env.example`. `.vercelignore` keeps every env file out of
deployments, since anything in this directory would otherwise be served.

| Variable | Used for |
|---|---|
| `SUPABASE_URL` | The shared uwuapps project. Already set. |
| `SUPABASE_SERVICE_KEY` | Service role key. Server side only, never sent to a browser. Already set. |
| `BOT_API_TOKEN` | The bots' bearer token. New for this app. |
| `CF_TURN_KEY_ID` | Cloudflare TURN key ID, for party mode's relay. Already set. Without it `/api/turn` answers 503 and party mode stays STUN only. |
| `CF_TURN_API_TOKEN` | The TURN key's API token. Server side only. Already set. |
| `TURN_ALLOWED_ORIGINS` | Optional. Extra origins allowed to call `/api/turn`, comma separated. |
| `TURN_DISABLED` | Optional. Any value switches the relay off after a redeploy. |

`LTA_ACCOUNT_KEY` exists on the project and is not used here.

The rate limit on `/api/turn` is a Vercel Firewall rule, not code, so it must
be added by hand in the Vercel dashboard. Steps, and what to do if relay usage
looks wrong, are in [`api/README.md`](api/README.md#turn-credentials).
