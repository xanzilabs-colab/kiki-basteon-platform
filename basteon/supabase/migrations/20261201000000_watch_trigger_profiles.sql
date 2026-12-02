alter table public.trigger_profiles
  add column if not exists watch_config jsonb not null default '{}'::jsonb;
