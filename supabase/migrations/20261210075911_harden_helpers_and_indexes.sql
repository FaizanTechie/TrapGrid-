create schema if not exists private;
revoke all on schema private from public,anon,authenticated;
grant usage on schema private to authenticated;

drop trigger if exists on_auth_user_created_profile on auth.users;
drop function if exists public.create_profile_for_new_user();
create or replace function private.create_profile_for_new_user()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  candidate text;
begin
  candidate := trim(coalesce(new.raw_user_meta_data ->> 'username',''));
  if char_length(candidate) < 2 or char_length(candidate) > 18 then
    candidate := 'Player' || upper(substr(replace(new.id::text,'-',''),1,6));
  end if;
  insert into public.profiles(id,username) values(new.id,candidate)
  on conflict (id) do nothing;
  return new;
end;
$$;
revoke all on function private.create_profile_for_new_user() from public,anon,authenticated;
create trigger on_auth_user_created_profile after insert on auth.users
for each row execute function private.create_profile_for_new_user();

drop policy if exists "Players can read the sanitized match feed" on public.game_public;
drop function if exists public.tg_is_match_player(uuid);
create or replace function private.tg_is_match_player(p_match_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists(select 1 from public.match_participants p where p.match_id=p_match_id and p.user_id=(select auth.uid()));
$$;
revoke all on function private.tg_is_match_player(uuid) from public,anon;
grant execute on function private.tg_is_match_player(uuid) to authenticated;
create policy "Players can read the sanitized match feed" on public.game_public for select to authenticated using (private.tg_is_match_player(match_id));

revoke all on public.profiles,public.game_public from public,anon,authenticated;
grant select on public.profiles,public.game_public to authenticated;

create index if not exists matches_current_turn_idx on public.matches(current_turn);
create index if not exists matches_winner_idx on public.matches(winner_id);
create index if not exists matches_rematch_idx on public.matches(rematch_id);
create index if not exists moves_player_idx on public.moves(player_id);
create index if not exists match_results_player_one_idx on public.match_results(player_one_id);
create index if not exists match_results_player_two_idx on public.match_results(player_two_id);
create index if not exists participant_secrets_user_idx on public.participant_secrets(user_id);

