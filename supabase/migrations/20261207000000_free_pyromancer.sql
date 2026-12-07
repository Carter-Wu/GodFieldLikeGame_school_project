-- Pyromancer joins Guardian as a free class: every player owns both from the
-- start. Redefines two functions from 20261127000000_rewards_and_unlocks.sql;
-- `create or replace` keeps their existing grants.
--
--   class_unlock_price -- Pyromancer now costs 0, so unlock_class() refuses
--                         it ("You already own this class").
--   unlocks_for        -- adds 'pyromancer' to every player's classes, which
--                         is what the Colyseus server and my_economy() read.
--
-- Mirrored in src/model/shop.ts (FREE_CLASS_IDS, CLASS_PRICES).
-- Players who already bought Pyromancer keep their player_unlocks row; their
-- Gold is not refunded here.

create or replace function public.class_unlock_price(p_class_id text) returns integer
  language sql immutable set search_path = ''
as $$
  select case p_class_id
    when 'guardian' then 0
    when 'pyromancer' then 0
    when 'black_mage' then 1500
    when 'craftsman' then 2000
    when 'necromancer' then 2500
  end
$$;

create or replace function public.unlocks_for(p_user_id uuid) returns jsonb
  language sql stable security definer set search_path = ''
as $$
  with adm as (select exists (select 1 from public.admins where user_id = p_user_id) as yes)
  select jsonb_build_object(
    'admin', adm.yes,
    'classes', case when adm.yes
      then (select coalesce(jsonb_agg(id order by sort_order), '[]'::jsonb) from public.classes)
      else (select jsonb_agg(distinct x) from (
              select 'guardian' as x
              union select 'pyromancer'
              union select item_id from public.player_unlocks where user_id = p_user_id and kind = 'class'
            ) s)
    end,
    'cards', case when adm.yes
      then (select coalesce(jsonb_agg(id order by id), '[]'::jsonb) from public.cards)
      else (select coalesce(jsonb_agg(item_id order by item_id), '[]'::jsonb)
            from public.player_unlocks where user_id = p_user_id and kind = 'card')
    end
  )
  from adm;
$$;
