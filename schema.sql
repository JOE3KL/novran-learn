-- Run once in Supabase SQL Editor.
create table if not exists public.student_progress (
  user_id uuid primary key references auth.users(id) on delete cascade,
  progress jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.student_progress enable row level security;
revoke all on public.student_progress from anon;
grant select, insert, update, delete on public.student_progress to authenticated;

drop policy if exists "Students read their own progress" on public.student_progress;
create policy "Students read their own progress"
  on public.student_progress for select to authenticated
  using ((select auth.uid()) = user_id);

-- Shared teacher video links. The server can write with a Supabase secret key;
-- students and visitors can only read the published links.
create table if not exists public.teacher_videos (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  subject text not null,
  lesson text not null,
  url text not null check (url like 'https://%'),
  created_at timestamptz not null default now()
);

alter table public.teacher_videos enable row level security;
revoke all on public.teacher_videos from anon, authenticated;
grant select on public.teacher_videos to anon, authenticated;

drop policy if exists "Anyone can read teacher videos" on public.teacher_videos;
create policy "Anyone can read teacher videos"
  on public.teacher_videos for select to anon, authenticated
  using (true);

drop policy if exists "Students create their own progress" on public.student_progress;
create policy "Students create their own progress"
  on public.student_progress for insert to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists "Students update their own progress" on public.student_progress;
create policy "Students update their own progress"
  on public.student_progress for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop policy if exists "Students delete their own progress" on public.student_progress;
create policy "Students delete their own progress"
  on public.student_progress for delete to authenticated
  using ((select auth.uid()) = user_id);

-- Atomic shared daily AI request counter for all server instances.
create table if not exists public.app_daily_usage (
  usage_date date primary key,
  request_count bigint not null default 0 check (request_count >= 0)
);
alter table public.app_daily_usage enable row level security;
revoke all on public.app_daily_usage from anon, authenticated;
revoke all on public.app_daily_usage from public;

create or replace function public.consume_daily_request(p_cap bigint)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  used bigint;
begin
  insert into public.app_daily_usage (usage_date, request_count)
  values ((now() at time zone 'Africa/Cairo')::date, 1)
  on conflict (usage_date) do update
    set request_count = public.app_daily_usage.request_count + 1
  returning request_count into used;

  delete from public.app_daily_usage
  where usage_date < (now() at time zone 'Africa/Cairo')::date - 30;

  return used <= p_cap;
end;
$$;
revoke all on function public.consume_daily_request(bigint) from public, anon, authenticated;
grant execute on function public.consume_daily_request(bigint) to service_role;
