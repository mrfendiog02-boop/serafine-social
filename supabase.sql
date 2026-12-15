-- =====================================================================
-- Serafine Social (versión en tu dominio) · base de datos para Supabase
-- Supabase → SQL Editor → New query → pega todo → Run.
-- Guarda cada documento de la app como JSON en una ruta, con reglas
-- que permiten a cada persona escribir solo lo suyo.
-- =====================================================================

create table if not exists public.docs (
  path       text primary key check (char_length(path) <= 300),
  parent     text not null,
  data       jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
create index if not exists docs_parent_idx on public.docs (parent);
create index if not exists docs_parent_updated_idx on public.docs (parent, updated_at);
-- hasta 1 MB por documento (antes 256 KB): da sitio a cientos de publicaciones por persona
alter table public.docs drop constraint if exists docs_data_check;
alter table public.docs add constraint docs_data_check check (octet_length(data::text) <= 1048576);
-- la hora de cada cambio la pone el servidor (la app pide «lo que cambió desde…» con esta hora)
create or replace function public.docs_touch() returns trigger language plpgsql as $$
begin new.updated_at := now(); return new; end $$;
drop trigger if exists docs_touch on public.docs;
create trigger docs_touch before insert or update on public.docs for each row execute function public.docs_touch();

-- Quién administra la comunidad (puede moderar y publicar campañas).
-- Después de crear tu cuenta, añádete: insert into public.admins values ('TU-USER-ID');
create table if not exists public.admins (user_id uuid primary key references auth.users(id) on delete cascade);
alter table public.admins enable row level security;

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from admins where user_id = auth.uid());
$$;
grant execute on function public.is_admin() to authenticated;

-- ¿Está suspendida la cuenta? (la moderación guarda las suspensiones en mod/state → susp)
create or replace function public.is_suspended() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select (data->'susp') ? auth.uid()::text from docs where path = 'mod/state'), false);
$$;
grant execute on function public.is_suspended() to authenticated;

-- Cuenta privada: ¿puede la persona ver las publicaciones e historias de «owner»?
-- Sí si es su propia cuenta, si administra, si la cuenta es pública o si «owner» aprobó su solicitud (acts → fapp).
create or replace function public.can_see_user(owner text) returns boolean
language sql stable security definer set search_path = public as $$
  select owner = auth.uid()::text
      or is_admin()
      or not coalesce((select (data->>'priv')::boolean from docs where path = 'profiles/' || owner), false)
      or exists (select 1 from docs where path = 'acts/' || owner and (data->'fapp') ? auth.uid()::text);
$$;
grant execute on function public.can_see_user(text) to authenticated;

-- ¿Puede la persona escribir en esta ruta?
create or replace function public.can_write_doc(p text) returns boolean
language sql stable security definer set search_path = public as $$
  select case
    when split_part(p, '/', 1) in ('profiles','posts','acts','comments','stories','cstories','reports','apps')
      then (array_length(string_to_array(p, '/'), 1) = 2 and split_part(p, '/', 2) = auth.uid()::text
            -- una cuenta suspendida no puede publicar, comentar ni cambiar su perfil (sí reportar y escribir a soporte)
            and (split_part(p, '/', 1) not in ('profiles','posts','comments','stories','cstories') or not is_suspended()))
        or is_admin()
    when split_part(p, '/', 1) = 'data'
      then split_part(p, '/', 2) = 'users' and split_part(p, '/', 3) = auth.uid()::text
    when split_part(p, '/', 1) in ('campaigns','mod')
      then is_admin()
    -- mensajes privados: dms/<idA>_<idB>/m/<autor>, con idA < idB, y solo escribe el autor
    when split_part(p, '/', 1) = 'dms'
      then array_length(string_to_array(p, '/'), 1) = 4
       and split_part(p, '/', 3) = 'm'
       and split_part(p, '/', 4) = auth.uid()::text
       and split_part(split_part(p, '/', 2), '_', 1) < split_part(split_part(p, '/', 2), '_', 2)
       and auth.uid()::text in (split_part(split_part(p, '/', 2), '_', 1), split_part(split_part(p, '/', 2), '_', 2))
    else false
  end;
$$;

-- ¿Puede la persona leer esta ruta?
create or replace function public.can_read_doc(p text) returns boolean
language sql stable security definer set search_path = public as $$
  select case split_part(p, '/', 1)
    when 'reports' then split_part(p, '/', 2) = auth.uid()::text or is_admin()
    when 'apps'    then split_part(p, '/', 2) = auth.uid()::text or is_admin()
    when 'data'    then split_part(p, '/', 3) = auth.uid()::text
    when 'dms'     then auth.uid()::text in (split_part(split_part(p, '/', 2), '_', 1), split_part(split_part(p, '/', 2), '_', 2))
    when 'posts'   then can_see_user(split_part(p, '/', 2))
    when 'stories' then can_see_user(split_part(p, '/', 2))
    when 'cstories' then can_see_user(split_part(p, '/', 2))
    else true
  end;
$$;

-- Mejores amigos: historias en cstories/<dueño> que solo leen las personas de su lista.
-- La lista se guarda como claves secretas (no como ids), así nadie puede ver quién está en la lista de otra persona.
create table if not exists public.cf_secret (id int primary key, s text not null);
alter table public.cf_secret enable row level security;   -- sin políticas: nadie la lee desde la app
insert into public.cf_secret (id, s) values (1, md5(random()::text || clock_timestamp()::text) || md5(random()::text)) on conflict (id) do nothing;
create or replace function public.cf_key(owner text, viewer text) returns text
language sql stable security definer set search_path = public as $$ select md5((select s from cf_secret where id = 1) || ':' || owner || ':' || viewer) $$;
revoke all on function public.cf_key(text, text) from public, anon, authenticated;
-- claves para mi propia lista (solo calcula claves con mi id como dueño)
create or replace function public.cf_keys(viewers text[]) returns text[]
language sql stable security definer set search_path = public as $$ select coalesce(array_agg(cf_key(auth.uid()::text, v)), '{}') from unnest(viewers) v $$;
revoke all on function public.cf_keys(text[]) from public, anon; grant execute on function public.cf_keys(text[]) to authenticated;
-- ¿estoy yo en la lista de esa persona? (solo responde sobre mí)
create or replace function public.cf_member(owner text, aud jsonb) returns boolean
language sql stable security definer set search_path = public as $$ select owner = auth.uid()::text or is_admin() or coalesce(aud, '{}'::jsonb) ? cf_key(owner, auth.uid()::text) $$;
revoke all on function public.cf_member(text, jsonb) from public, anon; grant execute on function public.cf_member(text, jsonb) to authenticated;

alter table public.docs enable row level security;
drop policy if exists docs_select on public.docs;
drop policy if exists docs_insert on public.docs;
drop policy if exists docs_update on public.docs;
drop policy if exists docs_delete on public.docs;
create policy docs_select on public.docs for select to authenticated
  using (can_read_doc(path) and (split_part(path, '/', 1) <> 'cstories' or cf_member(split_part(path, '/', 2), data->'aud')));
create policy docs_insert on public.docs for insert to authenticated
  with check (can_write_doc(path) and parent = regexp_replace(path, '/[^/]+$', ''));
create policy docs_update on public.docs for update to authenticated
  using (can_write_doc(path)) with check (can_write_doc(path) and parent = regexp_replace(path, '/[^/]+$', ''));
create policy docs_delete on public.docs for delete to authenticated using (can_write_doc(path));

-- Tiempo real
do $$ begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'docs') then
    alter publication supabase_realtime add table public.docs;
  end if;
end $$;

-- Fotos y videos: lectura pública, cada persona sube solo a su carpeta
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('media', 'media', true, 20971520, array['image/jpeg','image/png','image/webp','image/gif','video/mp4','video/webm','audio/mpeg','audio/mp4','audio/x-m4a','audio/aac','audio/ogg','audio/wav','audio/webm'])
on conflict (id) do nothing;
-- música del perfil: si el bucket ya existía, se añaden los formatos de audio
update storage.buckets set allowed_mime_types = array['image/jpeg','image/png','image/webp','image/gif','video/mp4','video/webm','audio/mpeg','audio/mp4','audio/x-m4a','audio/aac','audio/ogg','audio/wav','audio/webm'] where id = 'media';

drop policy if exists "media: subir a mi carpeta" on storage.objects;
drop policy if exists "media: borrar de mi carpeta" on storage.objects;
create policy "media: subir a mi carpeta" on storage.objects for insert to authenticated
  with check (bucket_id = 'media' and (storage.foldername(name))[1] = auth.uid()::text and not public.is_suspended());
create policy "media: borrar de mi carpeta" on storage.objects for delete to authenticated
  using (bucket_id = 'media' and ((storage.foldername(name))[1] = auth.uid()::text or public.is_admin()));

-- Notificaciones push: cada dispositivo guarda su token; solo su dueña puede verlo o borrarlo.
-- El envío lo hace la función «notificar» (supabase/functions/notificar) con la clave de servicio.
create table if not exists public.push_tokens (
  token      text primary key check (char_length(token) <= 4096),
  user_id    uuid not null references auth.users(id) on delete cascade,
  platform   text not null check (platform in ('android','ios','web')),
  updated_at timestamptz not null default now()
);
create index if not exists push_tokens_user_idx on public.push_tokens (user_id);
alter table public.push_tokens enable row level security;
drop policy if exists push_own on public.push_tokens;
create policy push_own on public.push_tokens for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

-- Registro de envíos para limitar el abuso (lo usa la función «notificar»)
create table if not exists public.push_log (
  id      bigserial primary key,
  sender  uuid not null,
  sent_at timestamptz not null default now()
);
create index if not exists push_log_sender_idx on public.push_log (sender, sent_at);
alter table public.push_log enable row level security;  -- sin políticas: solo la clave de servicio puede usarla

-- Revisión de imágenes en el servidor: la función «moderar-imagen» marca aquí los archivos con contenido sexual explícito.
-- La app oculta cualquier publicación que use un archivo marcado. Solo la clave de servicio puede llamarla.
create or replace function public.flag_asset(asset text) returns void
language sql security definer set search_path = public as $$
  insert into docs (path, parent, data)
  values ('mod/state', 'mod', jsonb_build_object('bad', jsonb_build_object(asset, (extract(epoch from now()) * 1000)::bigint)))
  on conflict (path) do update
    set data = jsonb_set(coalesce(docs.data, '{}'::jsonb), '{bad}',
                 coalesce(docs.data->'bad', '{}'::jsonb) || jsonb_build_object(asset, (extract(epoch from now()) * 1000)::bigint)),
        updated_at = now();
$$;
revoke all on function public.flag_asset(text) from public, anon, authenticated;
grant execute on function public.flag_asset(text) to service_role;

-- IA moderadora (función «moderar»): oculta lo grave y deja un reporte automático en Moderación.
-- kind: asset (foto) · post · comment · story · profile. Solo la puede usar el servidor (service_role).
create or replace function public.mod_flag(kind text, item text, owner text, reason text, do_hide boolean default true)
returns void language plpgsql security definer set search_path = public as $$
declare ts bigint := (extract(epoch from now()) * 1000)::bigint;
        k text := case kind when 'asset' then 'bad' when 'post' then 'hidden' when 'comment' then 'hiddenC' when 'story' then 'hiddenS' else null end;
begin
  if do_hide and k is not null then
    insert into docs (path, parent, data) values ('mod/state', 'mod', '{}'::jsonb) on conflict (path) do nothing;
    update docs set data = jsonb_set(coalesce(data, '{}'::jsonb), array[k], coalesce(data->k, '{}'::jsonb) || jsonb_build_object(item, ts)), updated_at = now()
     where path = 'mod/state';
  end if;
  insert into docs (path, parent, data)
  values ('reports/sistema', 'reports', jsonb_build_object('items', jsonb_build_object(kind || '-' || item,
          jsonb_build_object('p', case when kind = 'post' then item end, 'u', owner, 'r', left(reason, 200), 'auto', 1, 'ia', 1, 'ts', ts))))
  on conflict (path) do update
    set data = jsonb_set(coalesce(docs.data, '{}'::jsonb), '{items}', coalesce(docs.data->'items', '{}'::jsonb) || (excluded.data->'items')),
        updated_at = now();
end $$;
revoke all on function public.mod_flag(text, text, text, text, boolean) from public, anon, authenticated;
grant execute on function public.mod_flag(text, text, text, text, boolean) to service_role;

-- Eliminar la propia cuenta y todo su contenido (requisito de App Store y Google Play).
-- Las fotos y videos los borra la app antes de llamar a esta función.
create or replace function public.delete_my_account() returns void
language plpgsql security definer set search_path = public as $$
declare me text := auth.uid()::text;
begin
  if me is null then raise exception 'not authenticated'; end if;
  delete from docs where path in ('profiles/' || me, 'posts/' || me, 'acts/' || me, 'comments/' || me, 'stories/' || me, 'cstories/' || me, 'reports/' || me, 'apps/' || me)
     or path like 'data/users/' || me || '/%'
     or (path like 'dms/%' and split_part(path, '/', 4) = me);
  delete from push_tokens where user_id = auth.uid();
  delete from admins where user_id = auth.uid();
  delete from auth.users where id = auth.uid();
end $$;
revoke all on function public.delete_my_account() from public;
grant execute on function public.delete_my_account() to authenticated;

-- Permisos de la API (Supabase ya no los da solos a las tablas nuevas).
-- Las reglas de arriba (RLS) siguen decidiendo qué fila puede ver o cambiar cada persona.
grant usage on schema public to anon, authenticated, service_role;
grant select, insert, update, delete on public.docs to authenticated;
grant select, insert, update, delete on public.push_tokens to authenticated;
grant select on public.admins to authenticated;
grant all on public.docs, public.push_tokens, public.push_log, public.admins to service_role;
grant usage, select on all sequences in schema public to service_role;
grant execute on function public.can_read_doc(text), public.can_write_doc(text) to authenticated;

-- Dueño y equipo de Serafine: las cuentas con estos correos pasan a ser administradoras y STAFF al crearse.
create or replace function public.serafine_owner_admin() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if lower(new.email) in ('mrfendiog02@gmail.com', 'cruxiardev@opaloinc.com') then
    insert into public.admins (user_id) values (new.id) on conflict do nothing;
    insert into public.docs (path, parent, data) values ('mod/state', 'mod', '{}'::jsonb) on conflict (path) do nothing;
    update public.docs set data = jsonb_set(coalesce(data, '{}'::jsonb), '{staff}',
        coalesce(data->'staff', '{}'::jsonb) || jsonb_build_object(new.id::text, jsonb_build_object('ts', (extract(epoch from now()) * 1000)::bigint, 'by', 'sistema'))),
        updated_at = now()
     where path = 'mod/state';
  end if;
  return new;
end $$;
drop trigger if exists serafine_owner_admin on auth.users;
create trigger serafine_owner_admin after insert on auth.users for each row execute function public.serafine_owner_admin();
-- por si la cuenta ya existe
insert into public.admins (user_id) select id from auth.users where lower(email) in ('mrfendiog02@gmail.com', 'cruxiardev@opaloinc.com') on conflict do nothing;

-- Membresía «Serafine Verificado»: la activa la función «stripe-membresia» al recibir el pago de Stripe.
create table if not exists public.member_customers (customer text primary key, user_id uuid not null references auth.users(id) on delete cascade);
alter table public.member_customers enable row level security;
revoke all on public.member_customers from anon, authenticated;
grant all on public.member_customers to service_role;
create or replace function public.set_member(p_uid uuid, p_until bigint) returns void
language plpgsql security definer set search_path = public as $$
begin
  insert into docs (path, parent, data) values ('mod/state', 'mod', '{}'::jsonb) on conflict (path) do nothing;
  if p_until is null then
    update docs set data = jsonb_set(coalesce(data, '{}'::jsonb), '{members}', coalesce(data->'members', '{}'::jsonb) - p_uid::text), updated_at = now() where path = 'mod/state';
  else
    update docs set data = jsonb_set(coalesce(data, '{}'::jsonb), '{members}', coalesce(data->'members', '{}'::jsonb)
      || jsonb_build_object(p_uid::text, jsonb_build_object('since', coalesce((data->'members'->p_uid::text->>'since')::bigint, (extract(epoch from now()) * 1000)::bigint), 'until', p_until, 'by', 'stripe'))),
      updated_at = now() where path = 'mod/state';
  end if;
end $$;
revoke all on function public.set_member(uuid, bigint) from public, anon, authenticated;
grant execute on function public.set_member(uuid, bigint) to service_role;
