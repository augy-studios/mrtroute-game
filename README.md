# MRT Navigator Game

A Singapore MRT quiz about the order of stations along a line. Ten questions a
run, four answers each, one tap. Every question is generated from the station
data, so there is nothing hand-written and the pool is effectively unlimited.

Live at <https://mrtnav.uwuapps.org>. Three clients over one API: a PWA, a
Telegram bot and a Discord bot. The PWA also has party mode: one screen hosts
a run and up to eight phones join with a code and answer on their own,
connected peer to peer.

## Liquid glass

The header, the dialogs and the chat are liquid glass,
with a High and Low graphics setting in Settings. How it works and how it is
fitted: [docs/liquid-glass-spec.md](docs/liquid-glass-spec.md).

## What runs where

| Part | Runs on |
|---|---|
| `main-site/`, the PWA and the game API (`main-site/api/`) | Vercel, root directory `main-site` |
| Database, `lineorder_*` tables | The shared uwuapps Supabase project |
| `telegram-bot/` | The Debian 13 VPS, one process |
| `discord-bot/` | The Debian 13 VPS, one process |

**On the VPS: the two bots, one process each, and nothing else.** No cron, no
database, no web server. Each bot keeps a small SQLite file beside it for its
buttons; neither holds a Supabase key.

**Station data is shared.** The stations themselves come from
`mrtguessr_stations`, which MRT Station Guesser already loaded into the same
Supabase project from the same sgraildata snapshot. This app adds only the
line order and adjacency (`lineorder_line_stops`, `lineorder_links`). That
repo's migrations must have run first; `001` here refuses otherwise.

## Layout

```
README.md
migrations/      SQL to run in the Supabase SQL editor
scripts/         seed, question sampler, and pre-deploy checks
main-site/       the site Vercel deploys, including api/
docs/            the peer-to-peer specs party mode is built to
telegram-bot/    Telethon bot
discord-bot/     discord.py bot
```

The `uwuapps-*.md`, `update-bar-spec.md`, `telethon-richmessage-retrofit.md`
and `02-line-order.md` files at the root are the specs this is built to.
The peer-to-peer specs live in `docs/`: `docs/STUN-p2p-spec.md` and
`docs/CFTURN-p2p-spec.md`, which party mode is built to.

## First setup

1. Check `mrtguessr_stations` exists in the Supabase project (it does if MRT
   Station Guesser is deployed).
2. Run every file in `migrations/`, in order, in the Supabase SQL editor.
   `002_lineorder_load_network.sql` loads the line data.
   `python scripts/seed_supabase.py` does the same as `002` if you would
   rather not paste it.
3. On the Vercel project, add `BOT_API_TOKEN`: a long random string, for
   example from `openssl rand -hex 32`. `SUPABASE_URL` and
   `SUPABASE_SERVICE_KEY` are already there.
4. Confirm `CF_TURN_KEY_ID` and `CF_TURN_API_TOKEN` are on the Vercel project,
   then add the `/api/turn` firewall rate-limit rule in the Vercel dashboard
   (see `main-site/api/README.md`). Without the keys party mode stays STUN
   only; without the rule the relay has no cost guard.
5. Point `mrtnav.uwuapps.org` at the Vercel project and deploy `main-site`.
6. Set up the Telegram bot: `telegram-bot/setup.md`.
7. Set up the Discord bot: `discord-bot/setup.md`.

## Before every deploy

1. Bump `VERSION` in `main-site/sw.js`. Without it, returning visitors keep
   the previous build and never see the update bar.
2. Run the checks:

```
node scripts/check-sw.mjs
node scripts/check-precache.mjs
node scripts/check-theme.mjs
node scripts/check-p2p.mjs
```

## Online matches

"Find a match" in the party window pairs a player with strangers who are
searching too, then plays over the same peer-to-peer party (STUN, with the
Cloudflare relay fallback). The player picks a match size from 2 to 8; only
players who picked the same size are matched. The host's own screen plays as
one of the players, and the match is an ordinary party run, so it can be added
to the leaderboard the usual way.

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

## Checking the questions

The game stands or falls on its wrong answers. `node scripts/sample-questions.mjs 30`
prints questions from the vendored data using the API's own generator, with
the right answer in brackets and a one-line reason, for checking against a
real MRT map. See `scripts/README.md`.

## Build status

Following the build order in `02-line-order.md`:

- [x] 0. Theme and the head template (`main-site/index.html`)
- [x] 1. Seed, schema and the adjacency computation
- [x] 2. Question generation, sampled and checked by eye, all five templates
      and all three difficulty tiers
- [x] 3. The endpoints
- [x] 4. Telegram bot
- [x] 5. PWA, Discord bot
