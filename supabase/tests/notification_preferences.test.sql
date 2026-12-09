begin;

set local search_path = extensions, public, auth, pg_catalog;

select plan(20);

insert into auth.users (
  id,
  aud,
  role,
  email,
  encrypted_password,
  email_confirmed_at,
  raw_app_meta_data,
  raw_user_meta_data,
  created_at,
  updated_at
)
values
  (
    '10000000-0000-4000-8000-000000000001',
    'authenticated',
    'authenticated',
    'notification-preferences-a@example.invalid',
    '',
    now(),
    '{}'::jsonb,
    '{}'::jsonb,
    now(),
    now()
  ),
  (
    '10000000-0000-4000-8000-000000000002',
    'authenticated',
    'authenticated',
    'notification-preferences-b@example.invalid',
    '',
    now(),
    '{}'::jsonb,
    '{}'::jsonb,
    now(),
    now()
  ),
  (
    '10000000-0000-4000-8000-000000000003',
    'authenticated',
    'authenticated',
    'notification-preferences-c@example.invalid',
    '',
    now(),
    '{}'::jsonb,
    '{}'::jsonb,
    now(),
    now()
  ),
  (
    '10000000-0000-4000-8000-000000000004',
    'authenticated',
    'authenticated',
    'notification-preferences-d@example.invalid',
    '',
    now(),
    '{}'::jsonb,
    '{}'::jsonb,
    now(),
    now()
  )
on conflict (id) do nothing;

insert into public.notification_preferences (
  user_id,
  messages,
  incoming_calls,
  missed_calls,
  calls_in_progress,
  outgoing_calls,
  post_likes,
  post_comments,
  new_followers,
  service_updates
)
values (
  '10000000-0000-4000-8000-000000000001',
  false,
  true,
  false,
  true,
  false,
  true,
  false,
  true,
  false
)
on conflict (user_id) do nothing;

create temporary table notification_preferences_timestamp_before (
  updated_at timestamptz not null
) on commit drop;

insert into notification_preferences_timestamp_before
select updated_at
from public.notification_preferences
where user_id = '10000000-0000-4000-8000-000000000001';

select ok(
  (select array_agg(column_name::text order by ordinal_position) = array[
      'user_id',
      'messages',
      'incoming_calls',
      'missed_calls',
      'calls_in_progress',
      'outgoing_calls',
      'post_likes',
      'post_comments',
      'new_followers',
      'service_updates',
      'updated_at'
    ]::text[]
      and bool_and(is_nullable = 'NO')
   from information_schema.columns
   where table_schema = 'public'
     and table_name = 'notification_preferences')
    and exists (
      select 1
      from pg_constraint
      where conrelid = 'public.notification_preferences'::regclass
        and contype = 'p'
    )
    and exists (
      select 1
      from pg_constraint
      where conrelid = 'public.notification_preferences'::regclass
        and contype = 'f'
        and confdeltype = 'c'
    )
    and (select relrowsecurity
         from pg_class
         where oid = 'public.notification_preferences'::regclass)
    and (select count(*) = 3
         from pg_policies
         where schemaname = 'public'
           and tablename = 'notification_preferences'
           and policyname in (
             'notification_preferences_select_own',
             'notification_preferences_insert_own',
             'notification_preferences_update_own'
           )),
  'table structure, row-level security, and owner policies are present'
);

select ok(
  (select
    messages and incoming_calls and missed_calls and calls_in_progress
      and outgoing_calls and post_likes and post_comments and new_followers
      and service_updates and updated_at is not null
   from public.notification_preferences
   where user_id = '10000000-0000-4000-8000-000000000003')
    and (select count(*) = 9
         from information_schema.columns
         where table_schema = 'public'
           and table_name = 'notification_preferences'
           and column_name in (
             'messages',
             'incoming_calls',
             'missed_calls',
             'calls_in_progress',
             'outgoing_calls',
             'post_likes',
             'post_comments',
             'new_followers',
             'service_updates'
           )
           and column_default = 'true')
    and (select column_default like '%now()%'
         from information_schema.columns
         where table_schema = 'public'
           and table_name = 'notification_preferences'
           and column_name = 'updated_at'),
  'all preference defaults are enabled and updated_at is populated'
);

select ok(
  has_table_privilege('authenticated', 'public.notification_preferences', 'SELECT')
    and has_table_privilege('authenticated', 'public.notification_preferences', 'INSERT')
    and has_table_privilege('authenticated', 'public.notification_preferences', 'UPDATE')
    and not has_table_privilege('authenticated', 'public.notification_preferences', 'DELETE')
    and not has_table_privilege('anon', 'public.notification_preferences', 'SELECT')
    and not has_table_privilege('service_role', 'public.notification_preferences', 'SELECT'),
  'table grants are limited to authenticated preference operations'
);

set local role authenticated;
select set_config('request.jwt.claim.sub', '10000000-0000-4000-8000-000000000001', true);
select set_config('request.jwt.claims', '{"sub":"10000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

select is(
  (select count(*)::integer
   from public.notification_preferences
   where user_id = '10000000-0000-4000-8000-000000000001'),
  1,
  'owner can read their preference row'
);

select is(
  (select messages
   from public.notification_preferences
   where user_id = '10000000-0000-4000-8000-000000000001'),
  false,
  'explicit false preference values are preserved'
);

select is(
  (select count(*)::integer
   from public.notification_preferences
   where user_id = '10000000-0000-4000-8000-000000000002'),
  0,
  'owner cannot read another user preference row'
);

select throws_ok(
  $$insert into public.notification_preferences (user_id)
    values ('10000000-0000-4000-8000-000000000002')$$,
  '42501',
  null,
  'owner cannot insert another user preference row'
);

select is(
  (with updated as (
    update public.notification_preferences
    set messages = true
    where user_id = '10000000-0000-4000-8000-000000000002'
    returning 1
  )
  select count(*)::integer from updated),
  0,
  'owner cannot update another user preference row'
);

insert into public.notification_preferences (user_id)
values ('10000000-0000-4000-8000-000000000002');

select is(
  (select count(*)::integer
   from public.notification_preferences
   where user_id = '10000000-0000-4000-8000-000000000002'),
  1,
  'owner can create their own preference row'
);

select pg_sleep(0.01);

update public.notification_preferences
set messages = false
where user_id = '10000000-0000-4000-8000-000000000001';

select ok(
  (select preference.updated_at > previous.updated_at
   from public.notification_preferences preference
   cross join notification_preferences_timestamp_before previous
   where preference.user_id = '10000000-0000-4000-8000-000000000001'),
  'updated_at advances when preferences change'
);

reset role;

select ok(
  has_function_privilege('service_role', 'public.read_notification_preferences_for_server(uuid)', 'EXECUTE')
    and not has_function_privilege('authenticated', 'public.read_notification_preferences_for_server(uuid)', 'EXECUTE')
    and not has_function_privilege('anon', 'public.read_notification_preferences_for_server(uuid)', 'EXECUTE'),
  'only service_role can execute the server preference reader'
);

set local role service_role;
select set_config('request.jwt.claim.role', 'service_role', true);
select set_config('request.jwt.claims', '{"role":"service_role"}', true);

select is(
  (select to_jsonb(preferences)
   from public.read_notification_preferences_for_server(
     '10000000-0000-4000-8000-000000000001'
   ) preferences),
  '{"messages":false,"incoming_calls":true,"missed_calls":false,"calls_in_progress":true,"outgoing_calls":false,"post_likes":true,"post_comments":false,"new_followers":true,"service_updates":false}'::jsonb,
  'server reader returns the exact stored preference shape'
);

select is(
  (select to_jsonb(preferences)
   from public.read_notification_preferences_for_server(
     '10000000-0000-4000-8000-000000000004'
   ) preferences),
  '{"messages":true,"incoming_calls":true,"missed_calls":true,"calls_in_progress":true,"outgoing_calls":true,"post_likes":true,"post_comments":true,"new_followers":true,"service_updates":true}'::jsonb,
  'server reader defaults to enabled when no preference row exists'
);

select throws_ok(
  $$select * from public.read_notification_preferences_for_server(null)$$,
  'P0001',
  'user ID required',
  'server reader rejects a null user ID'
);

reset role;

create temporary table notification_preferences_legacy_fixture (
  id uuid primary key,
  message_notifications boolean,
  comment_notifications boolean,
  post_notifications boolean
) on commit drop;

insert into notification_preferences_legacy_fixture
values
  (
    '10000000-0000-4000-8000-000000000001',
    true,
    true,
    true
  ),
  (
    '10000000-0000-4000-8000-000000000004',
    false,
    false,
    false
  );

insert into public.notification_preferences (
  user_id,
  messages,
  incoming_calls,
  missed_calls,
  calls_in_progress,
  outgoing_calls,
  post_likes,
  post_comments,
  new_followers,
  service_updates
)
select
  legacy.id,
  legacy.message_notifications,
  true,
  true,
  true,
  true,
  legacy.post_notifications,
  legacy.comment_notifications,
  true,
  true
from notification_preferences_legacy_fixture legacy
on conflict (user_id) do nothing;

select is(
  (select jsonb_build_array(messages, post_likes, post_comments)
   from public.notification_preferences
   where user_id = '10000000-0000-4000-8000-000000000004'),
  '[false,false,false]'::jsonb,
  'legacy backfill maps false values to their matching preferences'
);

select is(
  (select jsonb_build_array(incoming_calls, missed_calls, calls_in_progress,
    outgoing_calls, new_followers, service_updates)
   from public.notification_preferences
   where user_id = '10000000-0000-4000-8000-000000000004'),
  '[true,true,true,true,true,true]'::jsonb,
  'new preference categories use enabled defaults during backfill'
);

select is(
  (select jsonb_build_array(messages, incoming_calls, missed_calls, calls_in_progress,
    outgoing_calls, post_likes, post_comments, new_followers, service_updates)
   from public.notification_preferences
   where user_id = '10000000-0000-4000-8000-000000000001'),
  '[false,true,false,true,false,true,false,true,false]'::jsonb,
  'backfill conflict preserves existing explicit preferences'
);

create function pg_temp.assert_legacy_notification_column_not_null(p_column text)
returns void
language plpgsql
set search_path to ''
as $function$
declare
  has_null_value boolean;
begin
  if p_column not in (
    'message_notifications',
    'comment_notifications',
    'post_notifications'
  ) then
    raise exception 'unsupported legacy preference column';
  end if;

  execute pg_catalog.format(
    'select exists (select 1 from pg_temp.notification_preferences_legacy_fixture where %I is null)',
    p_column
  ) into has_null_value;

  if has_null_value then
    raise exception
      'public.profiles.% contains NULL; define its meaning before backfilling notification preferences',
      p_column;
  end if;
end;
$function$;

update notification_preferences_legacy_fixture
set message_notifications = null
where id = '10000000-0000-4000-8000-000000000004';

select throws_ok(
  $$select pg_temp.assert_legacy_notification_column_not_null('message_notifications')$$,
  'P0001',
  'public.profiles.message_notifications contains NULL; define its meaning before backfilling notification preferences',
  'legacy backfill aborts on NULL message preference'
);

update notification_preferences_legacy_fixture
set message_notifications = false,
    comment_notifications = null
where id = '10000000-0000-4000-8000-000000000004';

select throws_ok(
  $$select pg_temp.assert_legacy_notification_column_not_null('comment_notifications')$$,
  'P0001',
  'public.profiles.comment_notifications contains NULL; define its meaning before backfilling notification preferences',
  'legacy backfill aborts on NULL comment preference'
);

update notification_preferences_legacy_fixture
set comment_notifications = false,
    post_notifications = null
where id = '10000000-0000-4000-8000-000000000004';

select throws_ok(
  $$select pg_temp.assert_legacy_notification_column_not_null('post_notifications')$$,
  'P0001',
  'public.profiles.post_notifications contains NULL; define its meaning before backfilling notification preferences',
  'legacy backfill aborts on NULL post preference'
);

select * from finish();
rollback;
