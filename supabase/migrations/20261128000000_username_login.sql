-- Log in with a username instead of an email; the email is optional.
--
-- Supabase Auth still needs an email on every account, so an account made
-- without one gets a placeholder: <random uuid>@players.zenkake.invalid
-- (PLACEHOLDER_EMAIL_DOMAIN in src/online/authApi.ts -- keep them in sync).
-- No mail is ever sent there; the app hides it and shows "No email added".
-- The player can add a real email later in Account settings, which replaces
-- the placeholder through Supabase Auth (supabase.auth.updateUser).
--
-- The username (`username` in the user's auth metadata, also the display
-- name) is now the login name, so:
--   - public.username_available(name): checked by the sign-up form;
--   - a trigger refuses a new account whose username is already taken
--     (case-insensitive), in case two sign-ups race;
--   - change_username() also refuses a taken name;
--   - public.resolve_login(login, password) turns a username into the email
--     the browser then logs in with. It only answers when the password is
--     right, so it never reveals anyone's email, and it stops answering for
--     a username after 10 wrong passwords in 15 minutes.
-- Accounts made before this (possibly sharing a name) still log in; when a
-- name is shared, the password decides which account it is.
--
-- Safe to run more than once.

create extension if not exists pgcrypto with schema extensions;

create or replace function public.username_key(name text) returns text
  language sql
  immutable
  set search_path = ''
as $$
  select lower(btrim(coalesce(name, '')));
$$;

-- Is `name` free to sign up with (or change to)? Ignores the caller's own
-- account, so it's also right for a logged-in player.
create or replace function public.username_available(name text) returns boolean
  language sql
  stable
  security definer
  set search_path = ''
as $$
  select not exists (
    select 1 from auth.users u
    where public.username_key(u.raw_user_meta_data ->> 'username') = public.username_key(name)
      and u.id is distinct from (select auth.uid())
  );
$$;

revoke all on function public.username_available(text) from public;
grant execute on function public.username_available(text) to anon, authenticated;

-- New accounts: the username must be free.
create or replace function public.guard_new_username() returns trigger
  language plpgsql
  security definer
  set search_path = ''
as $$
declare
  key text := public.username_key(new.raw_user_meta_data ->> 'username');
begin
  if key = '' then
    return new;
  end if;
  perform pg_advisory_xact_lock(hashtext('username:' || key));
  if exists (
    select 1 from auth.users u
    where public.username_key(u.raw_user_meta_data ->> 'username') = key and u.id <> new.id
  ) then
    raise exception 'That username is taken.';
  end if;
  return new;
end;
$$;

drop trigger if exists guard_new_username on auth.users;
create trigger guard_new_username before insert on auth.users
  for each row execute function public.guard_new_username();

-- Wrong-password log for resolve_login's throttle.
create table if not exists public.login_failures (
  id bigint generated always as identity primary key,
  name_key text not null,
  failed_at timestamptz not null default now()
);

create index if not exists login_failures_name_time on public.login_failures (name_key, failed_at desc);

alter table public.login_failures enable row level security;
revoke all on public.login_failures from anon, authenticated;
grant select, insert, update, delete on public.login_failures to service_role;

create or replace function public.resolve_login(login text, password text) returns text
  language plpgsql
  volatile
  security definer
  set search_path = ''
as $$
declare
  key text := public.username_key(login);
  found text;
begin
  if key = '' or coalesce(password, '') = '' then
    return null;
  end if;
  if (
    select count(*) from public.login_failures f
    where f.name_key = key and f.failed_at > now() - interval '15 minutes'
  ) >= 10 then
    raise exception 'Too many wrong passwords for this username. Try again in 15 minutes.';
  end if;

  select u.email into found
  from auth.users u
  where public.username_key(u.raw_user_meta_data ->> 'username') = key
    and u.email is not null
    and u.encrypted_password is not null
    and u.encrypted_password <> ''
    and extensions.crypt(password, u.encrypted_password) = u.encrypted_password
  limit 1;

  if found is null then
    insert into public.login_failures (name_key) values (key);
    delete from public.login_failures where failed_at < now() - interval '1 day';
  end if;
  return found;
end;
$$;

revoke all on function public.resolve_login(text, text) from public;
grant execute on function public.resolve_login(text, text) to anon, authenticated;

-- change_username(): same as before (20261116000200_username_change_limit.sql)
-- plus the taken-name check.
create or replace function public.change_username(new_name text)
  returns table (changes_left int, next_change_at timestamptz)
  language plpgsql
  volatile
  security definer
  set search_path = ''
as $$
declare
  uid uuid := (select auth.uid());
  name text := btrim(coalesce(new_name, ''));
  current_name text;
  used int;
  next_at timestamptz;
begin
  if uid is null then
    raise exception 'Log in to change your display name.';
  end if;
  if char_length(name) < 2 then
    raise exception 'Pick a name of at least 2 characters.';
  end if;
  if char_length(name) > 20 then
    raise exception 'Keep the name to 20 characters or fewer.';
  end if;

  perform pg_advisory_xact_lock(hashtext('change_username:' || uid::text));
  perform pg_advisory_xact_lock(hashtext('username:' || public.username_key(name)));

  select u.raw_user_meta_data ->> 'username' into current_name from auth.users u where u.id = uid;
  if current_name is not distinct from name then
    raise exception 'That''s already your display name.';
  end if;
  if exists (
    select 1 from auth.users u
    where public.username_key(u.raw_user_meta_data ->> 'username') = public.username_key(name) and u.id <> uid
  ) then
    raise exception 'That name is taken. Pick another one.';
  end if;

  select count(*), min(r.changed_at) + interval '30 days'
    into used, next_at
  from (
    select c.changed_at
    from public.username_changes c
    where c.user_id = uid and c.changed_at > now() - interval '30 days'
    order by c.changed_at desc
    limit 3
  ) r;
  if used >= 3 then
    raise exception 'You''ve used all 3 display name changes for the last 30 days. You can change it again on %.',
      to_char(next_at at time zone 'UTC', 'FMMonth FMDD, YYYY "at" HH24:MI "UTC"');
  end if;

  insert into public.username_changes (user_id, old_name, new_name) values (uid, current_name, name);

  perform set_config('app.username_change', 'on', true);
  update auth.users
    set raw_user_meta_data = coalesce(raw_user_meta_data, '{}'::jsonb) || jsonb_build_object('username', name)
    where id = uid;
  perform set_config('app.username_change', 'off', true);

  return query select * from public.username_change_status();
end;
$$;

revoke all on function public.change_username(text) from public, anon;
grant execute on function public.change_username(text) to authenticated;
