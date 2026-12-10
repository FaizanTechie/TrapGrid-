create extension if not exists pgcrypto;

create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  username text not null unique check (char_length(username) between 2 and 18),
  created_at timestamptz not null default now()
);

create table public.matches (
  id uuid primary key default gen_random_uuid(),
  room_code text not null unique check (room_code ~ '^[A-Z0-9]{6}$'),
  status text not null default 'waiting' check (status in ('waiting','placing','active','completed')),
  created_by uuid not null references public.profiles(id),
  current_turn uuid references public.profiles(id),
  winner_id uuid references public.profiles(id),
  rematch_id uuid references public.matches(id),
  created_at timestamptz not null default now(),
  ended_at timestamptz
);
create index matches_status_created_idx on public.matches(status, created_at desc);
create index matches_creator_idx on public.matches(created_by, created_at desc);

create table public.match_participants (
  match_id uuid not null references public.matches(id) on delete cascade,
  user_id uuid not null references public.profiles(id),
  seat smallint not null check (seat in (1,2)),
  lives smallint not null default 2 check (lives between 0 and 2),
  territory smallint not null default 0 check (territory between 0 and 25),
  traps_placed boolean not null default false,
  joined_at timestamptz not null default now(),
  primary key (match_id,user_id),
  unique (match_id,seat)
);
create index match_participants_user_idx on public.match_participants(user_id, joined_at desc);

create table public.participant_secrets (
  match_id uuid not null references public.matches(id) on delete cascade,
  user_id uuid not null references public.profiles(id),
  trap_cells smallint[] not null check (cardinality(trap_cells) = 2 and trap_cells[1] between 1 and 25 and trap_cells[2] between 1 and 25 and trap_cells[1] <> trap_cells[2]),
  primary key (match_id,user_id),
  foreign key (match_id,user_id) references public.match_participants(match_id,user_id) on delete cascade
);

create table public.moves (
  id bigint generated always as identity primary key,
  match_id uuid not null references public.matches(id) on delete cascade,
  player_id uuid not null references public.profiles(id),
  cell smallint not null check (cell between 1 and 25),
  kind text not null check (kind in ('safe','trap')),
  turn_number smallint not null check (turn_number between 1 and 25),
  created_at timestamptz not null default now(),
  unique (match_id,cell),
  unique (match_id,turn_number)
);
create index moves_match_turn_idx on public.moves(match_id,turn_number);

create table public.match_results (
  match_id uuid primary key references public.matches(id) on delete cascade,
  winner_id uuid references public.profiles(id),
  player_one_id uuid not null references public.profiles(id),
  player_two_id uuid not null references public.profiles(id),
  player_one_score smallint not null,
  player_two_score smallint not null,
  reason text not null check (reason in ('territory','lives','board_exhausted')),
  completed_at timestamptz not null default now()
);
create index match_results_winner_idx on public.match_results(winner_id,completed_at desc);

create table public.game_public (
  match_id uuid primary key references public.matches(id) on delete cascade,
  state jsonb not null,
  updated_at timestamptz not null default now()
);

create or replace function public.create_profile_for_new_user()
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
create trigger on_auth_user_created_profile after insert on auth.users
for each row execute function public.create_profile_for_new_user();

create or replace function public.tg_is_match_player(p_match_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists(select 1 from public.match_participants p where p.match_id=p_match_id and p.user_id=(select auth.uid()));
$$;
revoke all on function public.tg_is_match_player(uuid) from public, anon;
grant execute on function public.tg_is_match_player(uuid) to authenticated;

create or replace function public.tg_publish_state(p_match_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  result jsonb;
begin
  select jsonb_build_object(
    'matchId',m.id,
    'code',m.room_code,
    'status',m.status,
    'currentTurn',m.current_turn,
    'winnerId',m.winner_id,
    'rematchId',m.rematch_id,
    'players',coalesce((select jsonb_agg(jsonb_build_object('id',p.user_id,'username',pr.username,'seat',p.seat,'lives',p.lives,'territory',p.territory,'trapsPlaced',p.traps_placed) order by p.seat) from public.match_participants p join public.profiles pr on pr.id=p.user_id where p.match_id=m.id),'[]'::jsonb),
    'moves',coalesce((select jsonb_agg(jsonb_build_object('cell',mv.cell,'kind',mv.kind,'playerId',mv.player_id) order by mv.turn_number) from public.moves mv where mv.match_id=m.id),'[]'::jsonb)
  ) into result
  from public.matches m where m.id=p_match_id;
  if result is null then raise exception 'Match not found'; end if;
  insert into public.game_public(match_id,state,updated_at) values(p_match_id,result,now())
  on conflict(match_id) do update set state=excluded.state,updated_at=excluded.updated_at;
  return result;
end;
$$;
revoke all on function public.tg_publish_state(uuid) from public, anon, authenticated;

create or replace function public.game_action(p_action text,p_actor uuid,p_payload jsonb default '{}'::jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_match public.matches%rowtype;
  v_profile public.profiles%rowtype;
  v_player public.match_participants%rowtype;
  v_other public.match_participants%rowtype;
  v_secret smallint[];
  v_cells smallint[];
  v_cell smallint;
  v_kind text;
  v_state jsonb;
  v_winner uuid;
  v_reason text;
  v_code text;
  v_new_id uuid;
  v_turn smallint;
  v_count integer;
begin
  select * into v_profile from public.profiles where id=p_actor;
  if not found then raise exception 'Profile not found'; end if;

  if p_action='profile' then
    return jsonb_build_object('username',v_profile.username);
  elsif p_action='set_profile' then
    if char_length(trim(p_payload->>'username')) not between 2 and 18 then raise exception 'Username must be 2 to 18 characters'; end if;
    update public.profiles set username=trim(p_payload->>'username') where id=p_actor returning * into v_profile;
    return jsonb_build_object('username',v_profile.username);
  elsif p_action='create' then
    for v_count in 1..8 loop
      v_code:=upper(substr(encode(gen_random_bytes(6),'hex'),1,6));
      begin
        insert into public.matches(room_code,created_by) values(v_code,p_actor) returning * into v_match;
        exit;
      exception when unique_violation then
        if v_count=8 then raise exception 'Could not reserve a room code. Try again.'; end if;
      end;
    end loop;
    insert into public.match_participants(match_id,user_id,seat) values(v_match.id,p_actor,1);
    v_state:=public.tg_publish_state(v_match.id);
    return v_state;
  elsif p_action='join' then
    select * into v_match from public.matches where room_code=upper(trim(p_payload->>'code')) for update;
    if not found then raise exception 'Room code not found'; end if;
    if v_match.status<>'waiting' then raise exception 'This room is no longer waiting for a player'; end if;
    if v_match.created_by=p_actor then raise exception 'Open the room in another browser or share the code with a friend'; end if;
    update public.matches set status='placing' where id=v_match.id returning * into v_match;
    insert into public.match_participants(match_id,user_id,seat) values(v_match.id,p_actor,2);
    v_state:=public.tg_publish_state(v_match.id);
    return v_state;
  elsif p_action='state' then
    begin v_new_id:=(p_payload->>'matchId')::uuid; exception when others then raise exception 'A valid match ID is required'; end;
    if not exists(select 1 from public.match_participants where match_id=v_new_id and user_id=p_actor) then raise exception 'You are not a player in this match'; end if;
    return public.tg_publish_state(v_new_id);
  elsif p_action='place_traps' then
    begin v_new_id:=(p_payload->>'matchId')::uuid; exception when others then raise exception 'A valid match ID is required'; end;
    select * into v_match from public.matches where id=v_new_id for update;
    if not found or v_match.status<>'placing' then raise exception 'Trap placement is not open'; end if;
    select * into v_player from public.match_participants where match_id=v_match.id and user_id=p_actor for update;
    if not found then raise exception 'You are not a player in this match'; end if;
    if v_player.traps_placed then raise exception 'Your traps are already locked in'; end if;
    select array_agg(t.value::smallint) into v_cells from jsonb_array_elements_text(coalesce(p_payload->'cells','[]'::jsonb)) as t(value);
    if cardinality(v_cells)<>2 or v_cells[1]=v_cells[2] or v_cells[1] not between 1 and 25 or v_cells[2] not between 1 and 25 then raise exception 'Choose two different squares'; end if;
    insert into public.participant_secrets(match_id,user_id,trap_cells) values(v_match.id,p_actor,v_cells);
    update public.match_participants set traps_placed=true where match_id=v_match.id and user_id=p_actor;
    if (select count(*)=2 from public.match_participants where match_id=v_match.id and traps_placed) then
      select user_id into v_winner from public.match_participants where match_id=v_match.id and seat=1;
      update public.matches set status='active',current_turn=v_winner where id=v_match.id returning * into v_match;
    end if;
    return public.tg_publish_state(v_match.id);
  elsif p_action='move' then
    begin v_new_id:=(p_payload->>'matchId')::uuid; v_cell:=(p_payload->>'cell')::smallint; exception when others then raise exception 'A valid match and square are required'; end;
    select * into v_match from public.matches where id=v_new_id for update;
    if not found or v_match.status<>'active' then raise exception 'This match is not accepting moves'; end if;
    if v_match.current_turn<>p_actor then raise exception 'Wait for your turn'; end if;
    if v_cell not between 1 and 25 then raise exception 'Choose a square on the board'; end if;
    if exists(select 1 from public.moves where match_id=v_match.id and cell=v_cell) then raise exception 'That square has already been claimed'; end if;
    select * into v_player from public.match_participants where match_id=v_match.id and user_id=p_actor for update;
    select * into v_other from public.match_participants where match_id=v_match.id and user_id<>p_actor for update;
    select trap_cells into v_secret from public.participant_secrets where match_id=v_match.id and user_id=v_other.user_id;
    v_kind:=case when v_cell=any(v_secret) then 'trap' else 'safe' end;
    select coalesce(max(turn_number),0)+1 into v_turn from public.moves where match_id=v_match.id;
    insert into public.moves(match_id,player_id,cell,kind,turn_number) values(v_match.id,p_actor,v_cell,v_kind,v_turn);
    if v_kind='trap' then update public.match_participants set lives=lives-1 where match_id=v_match.id and user_id=p_actor returning * into v_player;
    else update public.match_participants set territory=territory+1 where match_id=v_match.id and user_id=p_actor returning * into v_player; end if;
    if v_kind='safe' and v_player.territory>=7 then v_winner:=p_actor; v_reason:='territory';
    elsif v_player.lives=0 then v_winner:=v_other.user_id; v_reason:='lives';
    else select count(*) into v_count from public.moves where match_id=v_match.id;
      if v_count>=25 then
        select case when a.territory>b.territory then a.user_id when b.territory>a.territory then b.user_id else null end into v_winner
        from public.match_participants a join public.match_participants b on a.match_id=b.match_id and a.seat=1 and b.seat=2 where a.match_id=v_match.id;
        v_reason:='board_exhausted';
      end if;
    end if;
    if v_reason is not null then
      update public.matches set status='completed',winner_id=v_winner,current_turn=null,ended_at=now() where id=v_match.id returning * into v_match;
      insert into public.match_results(match_id,winner_id,player_one_id,player_two_id,player_one_score,player_two_score,reason)
        select v_match.id,v_winner,a.user_id,b.user_id,a.territory,b.territory,v_reason from public.match_participants a join public.match_participants b on a.match_id=b.match_id and a.seat=1 and b.seat=2 where a.match_id=v_match.id;
    else update public.matches set current_turn=v_other.user_id where id=v_match.id returning * into v_match; end if;
    return public.tg_publish_state(v_match.id);
  elsif p_action='rematch' then
    begin v_new_id:=(p_payload->>'matchId')::uuid; exception when others then raise exception 'A valid match ID is required'; end;
    select * into v_match from public.matches where id=v_new_id for update;
    if not found or v_match.status<>'completed' then raise exception 'The match is not complete yet'; end if;
    if not exists(select 1 from public.match_participants where match_id=v_match.id and user_id=p_actor) then raise exception 'You are not a player in this match'; end if;
    if v_match.rematch_id is null then
      v_code:=upper(substr(encode(gen_random_bytes(6),'hex'),1,6));
      insert into public.matches(room_code,status,created_by) values(v_code,'placing',v_match.created_by) returning id into v_new_id;
      insert into public.match_participants(match_id,user_id,seat)
        select v_new_id,user_id,seat from public.match_participants where match_id=v_match.id order by seat;
      update public.matches set rematch_id=v_new_id where id=v_match.id;
      perform public.tg_publish_state(v_new_id);
    else v_new_id:=v_match.rematch_id; end if;
    perform public.tg_publish_state(v_match.id);
    return public.tg_publish_state(v_new_id);
  else raise exception 'Unknown game action'; end if;
end;
$$;
revoke all on function public.game_action(text,uuid,jsonb) from public, anon, authenticated;
grant execute on function public.game_action(text,uuid,jsonb) to service_role;

alter table public.profiles enable row level security;
alter table public.matches enable row level security;
alter table public.match_participants enable row level security;
alter table public.participant_secrets enable row level security;
alter table public.moves enable row level security;
alter table public.match_results enable row level security;
alter table public.game_public enable row level security;

create policy "Profiles are visible only to their owner" on public.profiles for select to authenticated using ((select auth.uid())=id);
create policy "Players can read the sanitized match feed" on public.game_public for select to authenticated using (public.tg_is_match_player(match_id));
grant select on public.profiles,public.game_public to authenticated;
revoke all on public.matches,public.match_participants,public.participant_secrets,public.moves,public.match_results from anon,authenticated;
grant all on public.matches,public.match_participants,public.participant_secrets,public.moves,public.match_results,public.game_public,public.profiles to service_role;

do $$ begin
  if not exists(select 1 from pg_publication_tables where pubname='supabase_realtime' and schemaname='public' and tablename='game_public') then
    alter publication supabase_realtime add table public.game_public;
  end if;
end $$;

