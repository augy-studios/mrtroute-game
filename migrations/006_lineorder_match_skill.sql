-- Skill for online matches: a percentile from 0 (worst) to 1 (best) of this
-- browser's best leaderboard score among every name's best score. Null when
-- the browser has no run on the leaderboard (unrated; matchmaking treats it as
-- 0.5). Run after 001 to 005. Safe to run again.
--
-- Only runs this client_key played count, and only those that were added to
-- the leaderboard, so it cannot be set from the browser. A tie counts half.
-- Higher scores are better here, so no inversion.

create or replace function lineorder_match_skill(p_client_key text)
returns real
language sql
stable
as $$
  with mine as (
    select max(l.score) as best
    from lineorder_runs r
    join lineorder_leaderboard l on l.run_id = r.id
    where r.client_key = p_client_key
  ),
  everyone as (
    select score from lineorder_leaderboard_best
  )
  select case
    when m.best is null then null
    else (
      (count(*) filter (where e.score < m.best))
      + 0.5 * (count(*) filter (where e.score = m.best))
    )::real / nullif(count(*), 0)
  end
  from mine m
  left join everyone e on true
  group by m.best;
$$;

revoke all on function lineorder_match_skill(text) from public, anon, authenticated;
grant execute on function lineorder_match_skill(text) to service_role;
