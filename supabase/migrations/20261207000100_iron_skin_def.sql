-- Iron Skin (Guardian legend buff): +4 DEF -> +2 DEF for 3 rounds. It stays
-- a legend card and stays in the Guardian starter deck (1 copy).
-- Mirrors src/model/catalogData.ts. Safe to run more than once.

update public.cards
set props = jsonb_set(props, '{effects}',
  '[{"kind":"stat_modifier","stat":"def","mode":"flat","amount":2}]'::jsonb)
where id = 'iron_skin';
