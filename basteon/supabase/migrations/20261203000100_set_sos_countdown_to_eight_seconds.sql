alter table public.trigger_tokens
  alter column countdown_s set default 8;

update public.trigger_tokens
set countdown_s = 8
where revoked_at is null;

create or replace function public.trigger_token_create(
  p_user_id uuid,
  p_token_hash text,
  p_label text,
  p_kind text,
  p_countdown_s integer default 8,
  p_discreet boolean default false,
  p_allow_medical boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
  v_device_id text;
begin
  if p_user_id is null or p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'invalid_token';
  end if;
  if p_label is null or length(btrim(p_label)) not between 1 and 40 then
    raise exception 'invalid_label';
  end if;
  if p_kind is null or p_kind not in ('ios_shortcut','android_shortcut','watch','home_hub','android_shell','other') then
    raise exception 'invalid_kind';
  end if;
  if p_countdown_s is null or p_countdown_s not between 1 and 60 then
    raise exception 'invalid_countdown';
  end if;
  if p_kind <> 'android_shell' and not exists (
    select 1 from public.devices d where d.user_id = p_user_id and d.active and not d.is_virtual
  ) then
    raise exception 'no_active_device';
  end if;
  perform pg_advisory_xact_lock(hashtext(p_user_id::text), 731903);
  if (select count(*) from public.trigger_tokens t where t.user_id = p_user_id and t.revoked_at is null) >= 5 then
    raise exception 'token_limit';
  end if;

  insert into public.trigger_tokens (user_id, token_hash, label, kind, countdown_s, discreet, allow_medical)
  values (p_user_id, p_token_hash, btrim(p_label), p_kind, p_countdown_s, coalesce(p_discreet, false), coalesce(p_allow_medical, false))
  returning id into v_id;

  if p_kind = 'android_shell' then
    insert into public.devices (device_id, user_id, device_name, active, last_ctr, is_virtual)
    values (
      'TRIGGER-' || replace(v_id::text, '-', ''),
      p_user_id,
      'Phone safety trigger',
      true,
      0,
      true
    )
    returning device_id into v_device_id;
    insert into public.trigger_virtual_endpoints (token_id, device_id, user_id)
    values (v_id, v_device_id, p_user_id);
    insert into public.shell_status (token_id, user_id) values (v_id, p_user_id);
  end if;

  return jsonb_build_object('id', v_id, 'label', btrim(p_label), 'kind', p_kind, 'countdown_s', p_countdown_s,
    'discreet', coalesce(p_discreet, false), 'allow_medical', coalesce(p_allow_medical, false));
end;
$$;
