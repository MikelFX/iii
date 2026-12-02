-- IMCO Sklad – role a oprávnění: Sklad / Kancelář / Admin (verze 0.15.0)
-- Spusť celé v Supabase: SQL Editor → New query → vložit → upravit e-mail na řádku označeném >>> → Run.
-- Skript jde spustit opakovaně (nic nesmaže, jen doplní / přepíše pravidla).

-- 0) Základní tabulky aplikace (když už existují, nic se nezmění a data zůstanou).
create table if not exists public.products  (id text primary key, data jsonb not null, updated_at timestamptz not null default now());
create table if not exists public.movements (id text primary key, data jsonb not null, updated_at timestamptz not null default now());
create table if not exists public.orders    (id text primary key, data jsonb not null, updated_at timestamptz not null default now());
create table if not exists public.settings  (id text primary key, data jsonb,          updated_at timestamptz not null default now());
create or replace function public.touch_updated_at() returns trigger language plpgsql as $$
begin new.updated_at = now(); return new; end $$;
do $$ declare t text;
begin
  foreach t in array array['products','movements','orders','settings'] loop
    execute format('drop trigger if exists touch_%1$s on public.%1$s', t);
    execute format('create trigger touch_%1$s before update on public.%1$s for each row execute function public.touch_updated_at()', t);
    execute format('alter table public.%I enable row level security', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
  end loop;
end $$;
do $$ begin alter publication supabase_realtime add table public.products;  exception when duplicate_object then null; end $$;
do $$ begin alter publication supabase_realtime add table public.movements; exception when duplicate_object then null; end $$;
do $$ begin alter publication supabase_realtime add table public.orders;    exception when duplicate_object then null; end $$;

-- 1) Tabulka rolí: každý účet má jednu roli. Nový účet má roli „none“ = nevidí nic, dokud mu Admin roli nepřidělí
--    (Admin zakládá účty přímo v aplikaci: Nastavení → Uživatelé a role).
create table if not exists public.user_roles (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  email      text,
  role       text not null default 'none',
  updated_at timestamptz not null default now()
);
alter table public.user_roles enable row level security;
alter table public.user_roles drop constraint if exists user_roles_role_check;
alter table public.user_roles add constraint user_roles_role_check check (role in ('none', 'sklad', 'office', 'admin'));
alter table public.user_roles alter column role set default 'none';
grant select, update on public.user_roles to authenticated;

-- Role přihlášeného uživatele (bez záznamu = none).
create or replace function public.app_role() returns text
language sql stable security definer set search_path = public as $$
  select coalesce((select role from public.user_roles where user_id = auth.uid()), 'none')
$$;
grant execute on function public.app_role() to authenticated;

-- Každý vidí svou roli, Admin vidí všechny. Měnit role smí jen Admin.
drop policy if exists "roles read" on public.user_roles;
create policy "roles read" on public.user_roles for select to authenticated
  using (user_id = auth.uid() or public.app_role() = 'admin');
drop policy if exists "roles admin update" on public.user_roles;
create policy "roles admin update" on public.user_roles for update to authenticated
  using (public.app_role() = 'admin') with check (public.app_role() = 'admin');

-- Nesmí zmizet poslední Admin (ochrana proti zamčení).
create or replace function public.guard_last_admin() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  new.updated_at = now();
  if old.role = 'admin' and new.role <> 'admin'
     and not exists (select 1 from public.user_roles where role = 'admin' and user_id <> old.user_id) then
    raise exception 'Poslední Admin nemůže přijít o roli Admin.';
  end if;
  return new;
end $$;
drop trigger if exists guard_last_admin on public.user_roles;
create trigger guard_last_admin before update on public.user_roles for each row execute function public.guard_last_admin();

-- Nový účet (Authentication → Users → Add user) dostane roli automaticky.
create or replace function public.handle_new_user_role() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.user_roles (user_id, email) values (new.id, new.email)
  on conflict (user_id) do update set email = excluded.email;
  return new;
end $$;
drop trigger if exists on_auth_user_created_role on auth.users;
create trigger on_auth_user_created_role after insert on auth.users for each row execute function public.handle_new_user_role();

-- Účty, které už existují, dostanou roli „sklad“ (Admin je pak přepne v aplikaci).
insert into public.user_roles (user_id, email, role) select id, email, 'sklad' from auth.users
on conflict (user_id) do update set email = excluded.email;

-- >>> Admin: místo SEM_NAPIS_SVUJ_EMAIL napiš e-mail, kterým se přihlašuješ do aplikace (uvozovky nech).
update public.user_roles set role = 'admin' where lower(email) = lower('SEM_NAPIS_SVUJ_EMAIL');


-- Data vidí jen účty s rolí (náhodně založený účet bez role nevidí nic).
do $$ declare t text;
begin
  foreach t in array array['products','movements','orders','settings'] loop
    execute format('drop policy if exists "auth all" on public.%I', t);
    execute format('drop policy if exists "role access" on public.%I', t);
    execute format('create policy "role access" on public.%I for all to authenticated using (public.app_role() <> ''none'') with check (public.app_role() <> ''none'')', t);
  end loop;
end $$;


-- 2) Co databáze skladu nedovolí (i kdyby to někdo zkusil obejít mimo aplikaci).
--    Kancelář a Admin mohou vše. Příkazy ze SQL Editoru (bez přihlášeného uživatele) se nehlídají.

-- Produkty: sklad nezakládá ani nemaže produkty a nemění kód, EAN kartonů, název ani ceny.
--          Stavy a šarže měnit smí (příjem, výdej, inventura, škody).
create or replace function public.guard_products() returns trigger
language plpgsql security definer set search_path = public as $$
declare j constant jsonb := 'null'::jsonb;
begin
  if auth.uid() is null or public.app_role() in ('admin', 'office') then
    return case when tg_op = 'DELETE' then old else new end;
  end if;
  if tg_op = 'DELETE' then raise exception 'Role Sklad nemůže mazat produkty.'; end if;
  if tg_op = 'INSERT' then
    if exists (select 1 from public.products where id = new.id) then return new; end if; -- uložení existujícího (kontrola níže při UPDATE)
    raise exception 'Role Sklad nemůže zakládat produkty. Nový produkt zadá kancelář.';
  end if;
  if coalesce(new.data->'code', j)     is distinct from coalesce(old.data->'code', j)
  or coalesce(new.data->'name', j)     is distinct from coalesce(old.data->'name', j)
  or coalesce(new.data->'price', j)    is distinct from coalesce(old.data->'price', j)
  or coalesce(new.data->'priceEur', j) is distinct from coalesce(old.data->'priceEur', j)
  or coalesce(new.data->'vat', j)      is distinct from coalesce(old.data->'vat', j)
  or (coalesce(new.data->'packs', '[]'::jsonb) is distinct from coalesce(old.data->'packs', '[]'::jsonb)
      -- výjimka: starý produkt bez „packs“ – aplikace jen převede dřívější „další kódy“ (altCodes) na balení
      and (old.data ? 'packs' or jsonb_array_length(coalesce(new.data->'packs', '[]'::jsonb)) > jsonb_array_length(coalesce(old.data->'altCodes', '[]'::jsonb)))) then
    raise exception 'Role Sklad nemůže měnit kód, EAN, název ani ceny produktu.';
  end if;
  return new;
end $$;

-- Objednávky a avíza palet: sklad nezakládá nové a nemaže je; vychystávat (měnit existující) smí.
create or replace function public.guard_orders() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null or public.app_role() in ('admin', 'office') then
    return case when tg_op = 'DELETE' then old else new end;
  end if;
  if tg_op = 'DELETE' then raise exception 'Role Sklad nemůže mazat objednávky.'; end if;
  if tg_op = 'INSERT' and not exists (select 1 from public.orders where id = new.id) then
    raise exception 'Role Sklad nemůže zakládat objednávky. Novou objednávku zadá kancelář.';
  end if;
  return new;
end $$;

-- Nastavení: sklad nemění fakturační údaje a nic nemaže (číselné řady dokladů a fotky škod zapisovat smí).
create or replace function public.guard_settings() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null or public.app_role() in ('admin', 'office') then
    return case when tg_op = 'DELETE' then old else new end;
  end if;
  if tg_op = 'DELETE' then raise exception 'Role Sklad nemůže mazat nastavení.'; end if;
  if new.id in ('invoice', 'defaultQty', 'orderSeq') then
    raise exception 'Role Sklad nemůže měnit nastavení fakturace.';
  end if;
  return new;
end $$;

-- Doklady (pohyby): sklad je zapisuje, ale nemaže.
create or replace function public.guard_movements() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null or public.app_role() in ('admin', 'office') then return old; end if;
  raise exception 'Role Sklad nemůže mazat doklady.';
end $$;

drop trigger if exists guard_products on public.products;
create trigger guard_products before insert or update or delete on public.products for each row execute function public.guard_products();
drop trigger if exists guard_orders on public.orders;
create trigger guard_orders before insert or update or delete on public.orders for each row execute function public.guard_orders();
drop trigger if exists guard_settings on public.settings;
create trigger guard_settings before insert or update or delete on public.settings for each row execute function public.guard_settings();
drop trigger if exists guard_movements on public.movements;
create trigger guard_movements before delete on public.movements for each row execute function public.guard_movements();

-- Kontrola: kdo má jakou roli.
select email, role from public.user_roles order by role, email;
