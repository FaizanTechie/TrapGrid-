# TrapGrid

A real-time two-player strategy game about territory, hidden traps, and nerve.

## Run locally

1. `npm install`
2. Copy `.env.example` to `.env.local` and add the Supabase project URL and publishable key.
3. `npm run dev`

The public browser key is safe to ship with the app. The Supabase service role key is used only inside the Edge Function runtime and must never be added to local client variables or committed.

## Supabase setup

Apply the migrations in `supabase/migrations/` in filename order, then deploy `supabase/functions/trapgrid/index.ts` as the `trapgrid` Edge Function with JWT verification enabled. The function validates the player's Supabase Auth JWT and sends all actions through a single transactional Postgres function. Configure the app with `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY`.

Email/password authentication is enabled through Supabase Auth. If email confirmation is enabled for the project, players confirm their address before signing in.

## Security model

- Trap coordinates live in `participant_secrets`, which has RLS enabled and no client grants.
- Players cannot write moves, scores, turns, match results, or trap placement through the Data API.
- `game_action` validates turn ownership and game rules in one database transaction. Only the Edge Function's service role may execute it, after the Edge Function validates the caller's Auth token.
- Realtime clients can read only the sanitized `game_public.state` row for matches they belong to. The state includes triggered traps as moves, but never untriggered coordinates.
- Profiles are owner-readable. All exposed tables have RLS enabled.

## Rules

Each player starts with two lives and privately places two traps. Players alternate selecting squares. Safe squares add territory; an opponent's trap costs one life. Seven territory wins, zero lives loses, and after all 25 squares are chosen the higher territory score wins (a tie is a draw).

