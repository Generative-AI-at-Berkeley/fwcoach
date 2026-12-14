-- migrate:up

-- A price change queues the rolled-up days it covers in app.rollup_dirty_day,
-- the same queue late events use. The rollup job rebuilds those days and
-- prices them again. Nothing here reads or writes app.event.
--
-- Security definer: prices are loaded by the service user, which has no
-- rights on the rollup tables. The functions take no arguments.
create function app.mark_price_change_dirty() returns trigger
language plpgsql security definer set search_path = pg_catalog, app as $$
begin
  insert into app.rollup_dirty_day (day)
  select d.day
  from app.rollup_day d
  where exists (
    select from new_prices p
    where d.day >= p.effective_from
      and (p.effective_to is null or d.day < p.effective_to)
  )
  order by 1
  -- Same as app.mark_rollup_dirty: take the row lock, so a rollup that is
  -- deleting this marker finishes first and the marker survives it.
  on conflict (day) do update set day = excluded.day;
  return null;
end
$$;
revoke execute on function app.mark_price_change_dirty() from public;

create trigger price_change_dirty after insert on app.price_book
referencing new table as new_prices
for each statement execute function app.mark_price_change_dirty();

-- A new alias can give a price to usage on any past day, and the rollup
-- tables are closed to this function's owner by row-level security, so it
-- cannot look up which days used the ID. It queues every rolled-up day.
-- Aliases are added a few times a year.
create function app.mark_alias_change_dirty() returns trigger
language plpgsql security definer set search_path = pg_catalog, app as $$
begin
  if exists (select from new_aliases) then
    insert into app.rollup_dirty_day (day)
    select day from app.rollup_day
    order by 1
    on conflict (day) do update set day = excluded.day;
  end if;
  return null;
end
$$;
revoke execute on function app.mark_alias_change_dirty() from public;

create trigger alias_change_dirty after insert on app.model_alias
referencing new table as new_aliases
for each statement execute function app.mark_alias_change_dirty();

-- migrate:down

drop trigger alias_change_dirty on app.model_alias;
drop function app.mark_alias_change_dirty();
drop trigger price_change_dirty on app.price_book;
drop function app.mark_price_change_dirty();
