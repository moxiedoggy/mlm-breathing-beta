-- Breathwork saving for MLM+ (project mlm-habits). Adds ONE new table and changes nothing else.
-- The table is locked: the public key cannot read or write it. Only the "breathwork"
-- checker function, which confirms the member's Bettermode login first, can use it.
--
-- Undo:  drop table public.breathwork_sessions;

create table if not exists public.breathwork_sessions (
  id          uuid primary key default gen_random_uuid(),
  member_id   text        not null,              -- Bettermode member ID
  client_id   text        not null,              -- ID the app gives each session, so a retry never double-counts
  exercise    text        not null,              -- focused, calm, energized, recovered, rested, custom, focusreps
  seconds     integer     not null check (seconds between 10 and 3600),
  score       smallint    check (score between 1 and 10 and score <> 7),  -- Focus Reps grade, no 7s
  local_day   date        not null,              -- the member's own calendar day, for streaks
  created_at  timestamptz not null default now(),
  unique (member_id, client_id)
);

create index if not exists breathwork_sessions_member_day
  on public.breathwork_sessions (member_id, local_day desc);

alter table public.breathwork_sessions enable row level security;
-- No policies on purpose: with row security on and no policies, the public keys get nothing.
revoke all on public.breathwork_sessions from anon, authenticated;
