# api

Vercel serverless functions. The only place questions are generated and
answers checked; the PWA and both bots call these endpoints and hold no
rules of their own.

**`answer_index` never leaves the server before the question is answered.**
A question is generated here, stored in `lineorder_questions` with its
answer, and returned as the prompt and four options only. The answer comes
back in the reply to an answer, so the client can show what was right.

## Endpoints

All take and return JSON. Run and question endpoints need `client_key`: a
random id the browser keeps in local storage, or `tg:<user id>` /
`dc:<user id>` from a bot. A run is only visible to the key that started it.
`/api/turn` is the exception: no `client_key`, and same-site pages only.

| Endpoint | Body | Returns |
|---|---|---|
| `POST /api/run/new` | `client_key` | `run_id, question_count` |
| `POST /api/question/new` | `run_id, client_key` | `question_id, prompt, options, difficulty, difficulty_name, points, index, total, run_score` |
| `POST /api/question/answer` | `question_id, client_key, choice` | `correct, answer_index, points, run_score, finished, answered, total, explain` |
| `POST /api/run/state` | `run_id, client_key` | `run_id, question_count, answered, correct, score, finished, submitted, expired` |
| `POST /api/leaderboard/submit` | `run_id, name` | `name, rank, best_score, total, runs, total_rank` |
| `POST /api/leaderboard/name` | `name` | `name`, cleaned, or a `400` saying why not |
| `GET /api/leaderboard` | `?board=best` (default) or `?board=total` | `board, entries`, cached 30 s |
| `POST /api/turn` | none | `iceServers, ttl`, never cached |

`run/state` and `leaderboard/name` are additions to the spec's list:
`run/state` so a client can pick a run up again after a reload or restart,
and `name` so a client can check a name it wants to save in its settings.
`choice` is the index of the option picked, 0 to 3.

## Leaderboards

Two boards over the same submissions, one row per name, names compared
case-insensitively:

| Board | Entries | Ranked by |
|---|---|---|
| `best` | `{ rank, name, score }` | the name's single best run; ties to whoever got it first |
| `total` | `{ rank, name, total, runs }` | every submitted run added up; ties to fewer runs, then whoever got there first |

Only submitted runs count towards either, since a run has no name until it
is submitted. Submit returns the name's place on both.

`question/new` returns the run's open question if it has one, and only makes
a new one once that is answered. A unique index allows one open question per
run, so asking twice, or from two tabs, never rolls a fresh question.

Errors are `{ "error": code, "message"? }` with a matching status: `400` bad
input, `401` bad bot token, `404` no such run or question, `409` already
answered, run finished, already submitted or answered too fast, `410` run
expired. A
`409 already_answered` also carries the result the first answer
got, so a double tap shows the same thing twice.

## TURN credentials

`POST /api/turn` is for party mode. When a guest's direct connection fails,
the guest asks here for short-lived Cloudflare TURN credentials and tries
again through the relay. It returns `{ iceServers, ttl }` and nothing else:
the Cloudflare key ID and token stay on the server. The credentials last four
hours (`ttl` is in seconds). It does not use Supabase, so it works whether or
not that is configured. Full design: [`CFTURN-p2p-spec.md`](../../docs/CFTURN-p2p-spec.md).

**Origin rule.** The `Origin` header must be the host the request came to, so
the custom domain, the `.vercel.app` URL, previews and `vercel dev` all work
with no setup. Other origins get `403`, unless listed in
`TURN_ALLOWED_ORIGINS`, which also get CORS headers and a `204` to the
preflight. This keeps other websites out, not scripts, which can fake the
header; the rate limit below does that job.

| Status | Meaning |
|---|---|
| `200` | `{ iceServers, ttl }` |
| `403` | Origin is not this site or listed |
| `405` | Not a POST |
| `429` | Over the firewall rate limit |
| `503` | `TURN_DISABLED` is set, or `CF_TURN_KEY_ID` / `CF_TURN_API_TOKEN` is missing. Party mode stays STUN only. |
| `502` | Cloudflare refused or could not be reached |

Every reply carries `Cache-Control: no-store` and `Vary: Origin`.

**Cost.** Cloudflare bills data sent from its relay to clients: the first
1,000 GB a month is free, then $0.05 a GB. Only guests whose direct path
failed use it, at roughly 80 MB per relayed guest-hour. Anyone holding
credentials can use the relay until they expire, so the rate limit is the cost
guard. Watch usage under Realtime in the Cloudflare dashboard.

**Rate limit (add by hand).** In the Vercel project: Firewall, Configure,
New rule.

- If Request Path equals `/api/turn`
- Then Rate Limit, keyed by IP, 30 requests per 60 seconds
- Action on limit: Deny (429)

It is 30 because carrier NAT, schools and offices put many people behind one
IP, and they are the ones likely to need the relay.

**Emergency stop.** When usage looks wrong, fastest first:

1. Delete or regenerate the TURN key under Realtime, TURN Server in the
   Cloudflare dashboard. Immediate; the endpoint starts failing and party mode
   falls back to STUN only. To turn the relay back on, create a new key,
   update `CF_TURN_KEY_ID` and `CF_TURN_API_TOKEN` in Vercel and redeploy.
2. Set `TURN_DISABLED` in Vercel and redeploy. Slower, since env var changes
   only reach new deployments, but it keeps the key. Remove it and redeploy to
   switch the relay back on.

Credentials already handed out work until their TTL ends unless the key is
deleted.

## Rules

| | |
|---|---|
| Questions per run | 10 |
| Levels | 1 to 3 easy, 4 to 7 medium, 8 to 10 hard |
| Points | 100, 200, 300 for a right answer; nothing lost for a wrong one |
| Run lifetime | An hour, for answering and for submitting |
| Too fast | A right answer within 1 second of the question being made; more than one keeps the run off the leaderboard |

Answering is one SQL function, `lineorder_answer`, which locks the question
and its run, so a score moves once per question however many taps arrive.

## Anti-cheat

The network is public, so a script could answer every question right in
milliseconds. `lineorder_answer` times each answer on the database clock,
from the question being made to the answer arriving, and counts right
answers under a second in the run's `fast_answers`. Loading, reloads and
the bots' relay only add time, so a person cannot trip it by accident.
One is forgiven; with two or more, submit refuses with
`409 too_fast`. The run still plays out and scores as normal.

Each question also keeps its `answered_at`, for looking into a run by hand.

## Questions

`_lib/questions.js`, from the network in `_lib/network.js`. Five templates:

| Template | Example |
|---|---|
| `between` | Which station is between Bishan and Toa Payoh on the North-South Line? |
| `next` | Which station comes immediately after Bishan, heading towards Marina South Pier on the North-South Line? |
| `not_on` | Which of these is NOT on the Downtown Line? |
| `stops` | How many stops from Jurong East to Buona Vista on the East-West Line? |
| `which_line` | Which line does Bras Basah belong to? |

Wrong answers come from the same line wherever possible, so a question tests
the line rather than elimination:

| Level | Wrong answers |
|---|---|
| Easy | From other lines, or far away; MRT lines only |
| Medium | The same line, far from the answer |
| Hard | Next to the answer: one stop beyond, the station behind, a neighbour on a crossing line |

A question is kept only when exactly one option is right: "between" checks
no other station sits next to both, and "which line" only asks about
stations on one line. On a loop, "heading towards" is a matter of opinion, so
"next" names the station the train just left instead. Stop counts are the
shortest ride along the named line.

Check changes with `node scripts/sample-questions.mjs`.

## Auth

Bots send `Authorization: Bearer <BOT_API_TOKEN>`. A wrong token is a `401`,
not a fallback to browser rules. Browsers send nothing. There is no rate
limiting, except the firewall rule on `/api/turn` above.

## Files

| Path | What it is |
|---|---|
| `run/*.js`, `question/*.js`, `leaderboard/*.js`, `turn.js` | The endpoints. |
| `_lib/questions.js` | The five templates, difficulty and wrong answers. Pure. |
| `_lib/network.js` | Lines, stops and links as a graph, loaded from Supabase and cached. |
| `_lib/runs.js` | Runs, and what a client may see of runs and questions. |
| `match.js` | Online matches: `POST /api/match` polls or cancels a search in the shared queue. |
| `_lib/skill.js` | A player's skill percentile for matching, via `lineorder_match_skill`; null if unrated. |
| `_lib/http.js` | Auth, input checks, error replies. |
| `_lib/names.js` | Leaderboard name cleaning and the English and Chinese word filter. |
| `_lib/lines.js` | Line codes, names and colours. |
| `_lib/supabase.js` | Supabase REST with the service role key. |

Vercel does not route files under `_lib/`.
