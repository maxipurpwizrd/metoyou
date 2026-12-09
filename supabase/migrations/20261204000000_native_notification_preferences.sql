create table public.notification_preferences (
  user_id uuid primary key references auth.users(id) on delete cascade,
  messages boolean not null default true,
  incoming_calls boolean not null default true,
  missed_calls boolean not null default true,
  calls_in_progress boolean not null default true,
  outgoing_calls boolean not null default true,
  post_likes boolean not null default true,
  post_comments boolean not null default true,
  new_followers boolean not null default true,
  service_updates boolean not null default true,
  updated_at timestamptz not null default now()
);

alter table public.notification_preferences enable row level security;

create policy notification_preferences_select_own
  on public.notification_preferences for select to authenticated
  using (auth.uid() = user_id);

create policy notification_preferences_insert_own
  on public.notification_preferences for insert to authenticated
  with check (auth.uid() = user_id);

create policy notification_preferences_update_own
  on public.notification_preferences for update to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

revoke all on public.notification_preferences from public, anon, authenticated, service_role;
grant select, insert, update on public.notification_preferences to authenticated;

create or replace function public.set_notification_preferences_updated_at()
returns trigger
language plpgsql
set search_path to ''
as $function$
begin
  new.updated_at := pg_catalog.clock_timestamp();
  return new;
end;
$function$;

revoke all on function public.set_notification_preferences_updated_at() from public, anon, authenticated, service_role;

create trigger notification_preferences_set_updated_at
  before update on public.notification_preferences
  for each row
  execute function public.set_notification_preferences_updated_at();

create or replace function public.read_notification_preferences_for_server(p_user_id uuid)
returns table (
  messages boolean,
  incoming_calls boolean,
  missed_calls boolean,
  calls_in_progress boolean,
  outgoing_calls boolean,
  post_likes boolean,
  post_comments boolean,
  new_followers boolean,
  service_updates boolean
)
language plpgsql
security definer
set search_path to ''
as $function$
begin
  if coalesce(auth.role(), '') <> 'service_role' then raise exception 'service role required'; end if;
  if p_user_id is null then raise exception 'user ID required'; end if;

  return query
  select
    coalesce(preference.messages, true),
    coalesce(preference.incoming_calls, true),
    coalesce(preference.missed_calls, true),
    coalesce(preference.calls_in_progress, true),
    coalesce(preference.outgoing_calls, true),
    coalesce(preference.post_likes, true),
    coalesce(preference.post_comments, true),
    coalesce(preference.new_followers, true),
    coalesce(preference.service_updates, true)
  from (select p_user_id as user_id) requested
  left join public.notification_preferences preference
    on preference.user_id = requested.user_id;
end;
$function$;

revoke all on function public.read_notification_preferences_for_server(uuid) from public, anon, authenticated;
grant execute on function public.read_notification_preferences_for_server(uuid) to service_role;

do $migration$
declare
  legacy_column record;
  has_null_value boolean;
  messages_expression text := 'true';
  post_comments_expression text := 'true';
  post_likes_expression text := 'true';
begin
  if to_regclass('public.profiles') is null then
    raise exception 'public.profiles is required to safely backfill notification preferences';
  end if;

  for legacy_column in
    select column_name, data_type
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'profiles'
      and column_name in ('message_notifications', 'comment_notifications', 'post_notifications')
  loop
    if legacy_column.data_type <> 'boolean' then
      raise exception 'public.profiles.% must be boolean before notification preference backfill', legacy_column.column_name;
    end if;

    execute pg_catalog.format(
      'select exists (select 1 from public.profiles where %I is null)',
      legacy_column.column_name
    ) into has_null_value;

    if has_null_value then
      raise exception
        'public.profiles.% contains NULL; define its meaning before backfilling notification preferences',
        legacy_column.column_name;
    end if;

    case legacy_column.column_name
      when 'message_notifications' then
        messages_expression := 'p.message_notifications';
      when 'comment_notifications' then
        post_comments_expression := 'p.comment_notifications';
      when 'post_notifications' then
        post_likes_expression := 'p.post_notifications';
    end case;
  end loop;

  execute pg_catalog.format(
    'insert into public.notification_preferences
       (user_id, messages, incoming_calls, missed_calls, calls_in_progress,
        outgoing_calls, post_likes, post_comments, new_followers, service_updates)
     select p.id, %s, true, true, true, true, %s, %s, true, true
     from public.profiles p
     on conflict (user_id) do nothing',
    messages_expression,
    post_likes_expression,
    post_comments_expression
  );
end;
$migration$;
