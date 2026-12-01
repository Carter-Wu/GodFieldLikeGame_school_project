// Battle engine wiring the class/card/synergy model above into an actual
// playable loop. See docs/DESIGN.md for the design this is built from.
//
// Turns are simultaneous: each round, the player commits a turn -- any number
// of cards their AP pays for, plus their ultimate if it's charged -- and the
// CPU independently picks its own (from state alone -- chooseCpuAction never
// looks at the player's chosen turn), then both resolve together.
//
// The same engine also runs online PvP, server-side in the Supabase Edge
// Function (supabase/functions/game/): there the two sides are two humans,
// still stored in the `player` / `cpu` slots (player 1 / player 2), and
// resolveRound is called with both humans' turns instead of going through
// playRound's CPU. See "Online PvP" in README.md.
//
// A round, in order:
//   1. durations of defends / buffs / debuffs tick down
//   2. setup: each side's cards are paid for (AP, plus HP or ultimate meter
//      for some) in the order they were picked; then both sides' buffs, then
//      debuffs, then defends, then monster summons take effect. Where both
//      sides played a card of the same category, the dice (one per side per
//      round, shared with step 3) decide whose go first
//   3. damage: every attack card and ultimate from both sides, the higher
//      priority first. Where the two sides tie on priority, each side's die
//      roll (one per side per round) decides; a side's own strikes keep the
//      order they were picked in. A fighter knocked out mid-phase gets none
//      of their remaining strikes, and a landed "interrupts" card cancels the
//      opponent's next attack card
//   4. monsters their owner gave an order (paid for with AP in step 2)
//      attack or use their ability, fastest first, at the chosen targets
//   5. statuses: burning / poison deal their damage, every status ticks down
//   6. AP refills (with one more max AP), ultimate meter regens, and both
//      sides draw back up to a full hand
//
// AP (action points, docs: "as seen in Hearthstone"): every card costs AP.
// Max AP starts at AP_RULES.start and grows by AP_RULES.growth every round up
// to AP_RULES.max; AP refills to the max at the start of each turn, and AP
// left unspent is lost. "Gain AP" effects add to this turn's AP right away,
// so they pay for cards picked after them.
//
// Other simplifications vs. docs/DESIGN.md (kept deliberately, not silently
// dropped):
// - No fog of war / troop placement yet.
// - Ultimate clash: when both players fire their ultimate in the same round,
//   a button-mash QTE (run by the scene / online server, see CLASH_RULES)
//   decides which one fires; the loser's is cancelled, meter still spent.
// - A defend card fully replaces any earlier active defend of the same damage
//   type rather than adding to it, even when `stacking` is STACKABLE -- true
//   stacking amounts aren't modeled yet either (STACKABLE currently only
//   means "don't consume this on the first hit it blocks").
// - CONDITIONAL effects are accepted but are currently no-ops.

import { LAVA_CLIMB_RULES, type LavaClimbOutcome } from "./lavaClimb.ts";
import { HOLD_THE_LINE_RULES, type HoldTheLineOutcome } from "./holdTheLine.ts";
import { BARRAGE_TOTAL_MS, SHADOW_BARRAGE_RULES, type ShadowBarrageOutcome } from "./shadowBarrage.ts";
import { GRAVE_HORDE_RULES, HORDE_TOTAL_MS, type GraveHordeOutcome } from "./graveHorde.ts";
import { WORKSHOP_OUTCOMES, WORKSHOP_RULES, WORKSHOP_TOTAL_MS, workshopMultiplier, type WorkshopOutcome } from "./workshopTrials.ts";
import { shuffle } from "./util.ts";
import { resolveSynergies } from "./synergies.ts";
import { EFFECT_KIND, MODIFIER_MODE, STATUS, type ApplyStatusEffect, type Effect, type StatusId } from "./effects.ts";
import { computeEffectiveStats, type ClassDef } from "./classes.ts";
import {
  applyDefend,
  cardCost,
  cardRarity,
  CARD_CATEGORY,
  STACKING,
  type AttackCard,
  type Card,
  type DefendCard,
  type MonsterAbility,
  type MonsterCard,
  type Rarity,
} from "./cardTypes.ts";
import { ELEMENT, RESIST_STAT, type DamageType, type Element } from "./damageTypes.ts";
import { buildDeckForClass, findCardById } from "./catalog.ts";
import type { Stats } from "./stats.ts";

const HAND_SIZE = 6; // drawn back up to this every round
const MAX_HAND = 8; // "draw" effects can go over HAND_SIZE, up to this

export const AP_RULES = {
  start: 2, // max AP in round 1
  growth: 1, // +max AP per round
  max: 10,
} as const;

export const FIELD_SIZE = 3; // monsters per side
export const ULTIMATE_PRIORITY = 1;

// Relative odds of drawing a card by its rarity (see drawCard): normal cards
// come up more often, legends more rarely.
export const DRAW_WEIGHT: Readonly<Record<Rarity, number>> = { normal: 3, rare: 2, legend: 1 };

// A card's strike priority, for showing on its face: an attack card's
// `priority` when it has one above 0, else null.
export function cardPriority(card: Card): number | null {
  if (card.category !== CARD_CATEGORY.ATTACK) return null;
  return (card.priority ?? 0) > 0 ? (card.priority ?? 0) : null;
}

// Dice rolls and the CPU's choices. Tests swap in a seeded source.
let random: () => number = Math.random;
export function setRandomSource(source: (() => number) | null): void {
  random = source ?? Math.random;
}
const rollDie = (): number => 1 + Math.floor(random() * 6);

// --- ultimate clash (QTE) ---------------------------------------------------
// When both sides fire their ultimate in the same round, both players mash
// for CLASH_RULES.durationMs before the round resolves; the higher press
// count wins (a tie goes to the round's dice). Only the winner's ultimate
// fires -- the loser's is "overpowered", its meter still spent. The mashing
// itself happens outside the engine (the scene, or the online server); the
// counts are handed to resolveRound.
export const CLASH_RULES = {
  durationMs: 3000, // how long both sides mash
  leadInMs: 1200, // "get ready" countdown shown before mashing starts
  graceMs: 1500, // online: extra time the server waits for a count to arrive
  maxCount: 60, // the server clamps a reported count to this (~20 presses a second)
  cpuMin: 14, // the CPU's simulated press count, uniformly in [cpuMin, cpuMax]
  cpuMax: 26,
} as const;

// Both sides' press counts, `player` / `cpu` slots (player 1 / player 2 online).
export interface ClashResult {
  playerCount: number;
  cpuCount: number;
}

// The clash as one side saw it, kept on its TurnRecord for the recap.
export interface ClashRecord {
  mine: number;
  theirs: number;
  won: boolean;
}

export function isUltimateClash(a: Action, b: Action): boolean {
  return a.ultimate && b.ultimate;
}

// --- class ultimate QTEs ------------------------------------------------------
// Some classes' ultimates come with their own QTE when they fire on their
// own (not in a clash): it runs before the round resolves and changes the
// ultimate -- scales its damage, or adds damage and summons. The QTE itself runs outside the engine (the scene, or
// the online server); its outcome is handed to resolveRound.
// - pyromancer: "lava_climb" (src/model/lavaClimb.ts)
// - guardian: "hold_the_line" (src/model/holdTheLine.ts)
// - black_mage: "shadow_barrage" (src/model/shadowBarrage.ts)
// - necromancer: "grave_horde" (src/model/graveHorde.ts)
// - craftsman: "workshop_trials" (src/model/workshopTrials.ts)
export type UltimateQteKind = "lava_climb" | "hold_the_line" | "shadow_barrage" | "grave_horde" | "workshop_trials";
export type UltimateQteOutcome = LavaClimbOutcome | HoldTheLineOutcome | ShadowBarrageOutcome | GraveHordeOutcome | WorkshopOutcome;

export const ULTIMATE_QTES: Partial<Record<string, UltimateQteKind>> = {
  pyromancer: "lava_climb",
  guardian: "hold_the_line",
  black_mage: "shadow_barrage",
  necromancer: "grave_horde",
  craftsman: "workshop_trials",
};

// Extra damage / extra summons an outcome adds to the ultimate.
export interface UltimateQteBonus {
  damage: number;
  summons: number; // added to each summon effect's count
}

const NO_BONUS: UltimateQteBonus = { damage: 0, summons: 0 };

export interface UltimateQteKindInfo {
  // Each outcome and the multiplier it puts on the ultimate's damage (1 =
  // unchanged; every outcome is listed here).
  multipliers: Partial<Record<UltimateQteOutcome, number>>;
  // Outcomes that add damage / summons on top.
  bonuses?: Partial<Record<UltimateQteOutcome, UltimateQteBonus>>;
  // The multiplier also scales the ultimate's stat boosts (its STAT_MODIFIER
  // effects), not just its damage.
  scalesBoosts?: boolean;
  // Online, who settles it:
  // - "caster" / "opponent": that player's browser runs the QTE and reports
  //   the outcome; the other one's inputs are relayed to it. Its own side's
  //   win (`runnerWins`) only counts once the full time could have run.
  // - "server": both send their inputs and the server settles it.
  runner: "caster" | "opponent" | "server";
  runnerWins?: UltimateQteOutcome;
  timing: { leadInMs: number; durationMs: number; graceMs: number };
  log: Partial<Record<UltimateQteOutcome, string>>; // "{name}" = the caster
}

export const ULTIMATE_QTE_KINDS: Record<UltimateQteKind, UltimateQteKindInfo> = {
  lava_climb: {
    multipliers: { caught: LAVA_CLIMB_RULES.caughtMultiplier, escaped: LAVA_CLIMB_RULES.escapedMultiplier },
    runner: "opponent", // the climber
    runnerWins: "escaped",
    timing: LAVA_CLIMB_RULES,
    log: {
      caught: "The lava swallows the knight! {name}'s ultimate burns hotter",
      escaped: "The knight outclimbs the lava! {name}'s ultimate is weakened",
    },
  },
  hold_the_line: {
    multipliers: {
      held: HOLD_THE_LINE_RULES.multipliers[0],
      grazed: HOLD_THE_LINE_RULES.multipliers[1],
      cracked: HOLD_THE_LINE_RULES.multipliers[2],
      broken: HOLD_THE_LINE_RULES.multipliers[3],
    },
    runner: "server",
    timing: HOLD_THE_LINE_RULES,
    log: {
      held: "The line holds against every arrow! {name}'s ultimate crashes in harder",
      grazed: "One arrow slips through, but the line holds! {name}'s ultimate hits harder",
      cracked: "Two arrows crack the wall. {name}'s ultimate lands as usual",
      broken: "Every arrow gets through! {name}'s ultimate is weakened",
    },
  },
  shadow_barrage: {
    multipliers: Object.fromEntries(SHADOW_BARRAGE_RULES.tiers.map((t) => [t.outcome, t.multiplier])),
    runner: "server",
    // The last sphere can land a travel time after casting ends.
    timing: { leadInMs: SHADOW_BARRAGE_RULES.leadInMs, durationMs: BARRAGE_TOTAL_MS, graceMs: SHADOW_BARRAGE_RULES.graceMs },
    log: {
      warded: "The forcefield turns the shadows aside! {name}'s ultimate is weakened",
      strained: "The forcefield strains under the barrage. {name}'s ultimate lands as usual",
      pierced: "Shadows pierce the forcefield! {name}'s ultimate hits harder",
      shattered: "The barrage shatters the forcefield! {name}'s ultimate crashes in harder",
    },
  },
  grave_horde: {
    multipliers: { survived: 1, overwhelmed: 1 },
    bonuses: { overwhelmed: GRAVE_HORDE_RULES.overwhelmedBonus },
    runner: "server",
    // The last zombie can attack a walk + parry window after typing ends.
    timing: { leadInMs: GRAVE_HORDE_RULES.leadInMs, durationMs: HORDE_TOTAL_MS, graceMs: GRAVE_HORDE_RULES.graceMs },
    log: {
      survived: "The horde is cut down! {name}'s ultimate rises as usual",
      overwhelmed: "The horde overwhelms its foe! {name}'s ultimate raises one more and hits harder",
    },
  },
  workshop_trials: {
    multipliers: Object.fromEntries(WORKSHOP_OUTCOMES.map((o) => [o, workshopMultiplier(o)])),
    scalesBoosts: true,
    runner: "server",
    timing: { leadInMs: WORKSHOP_RULES.leadInMs, durationMs: WORKSHOP_TOTAL_MS, graceMs: WORKSHOP_RULES.graceMs },
    log: Object.fromEntries(
      WORKSHOP_OUTCOMES.map((o) => {
        const c = Number(o[1]);
        const p = Number(o[3]);
        return [o, `The workshop trials end ${c}–${p}: {name}'s ultimate is ${c > p ? "a finer piece" : c < p ? "a rougher piece" : "as crafted"}`];
      })
    ),
  },
};

// Whether `outcome` is one of `kind`'s outcomes.
export function isQteOutcome(kind: UltimateQteKind, outcome: unknown): outcome is UltimateQteOutcome {
  return typeof outcome === "string" && outcome in ULTIMATE_QTE_KINDS[kind].multipliers;
}

// The outcome the online runner's own side wants (see `runner`), if a browser runs it.
export function runnerFavoredOutcome(kind: UltimateQteKind): UltimateQteOutcome | null {
  return ULTIMATE_QTE_KINDS[kind].runnerWins ?? null;
}

export interface UltimateQte {
  side: "player" | "cpu"; // whose ultimate it is (player 1 / player 2 online)
  kind: UltimateQteKind;
}

// The outcome handed to resolveRound.
export interface UltimateQteResult extends UltimateQte {
  outcome: UltimateQteOutcome;
}

// Kept on the caster's TurnRecord for the recap.
export interface UltimateQteRecord {
  kind: UltimateQteKind;
  outcome: UltimateQteOutcome;
  multiplier: number;
  bonus?: UltimateQteBonus; // set when the outcome added damage / summons
}

// The QTE this round needs, if any: exactly one side fires its ultimate
// (both = a clash instead) and its class has one.
export function ultimateQteFor(battle: Battle, playerAction: Action, cpuAction: Action): UltimateQte | null {
  if (isUltimateClash(playerAction, cpuAction)) return null;
  const side = playerAction.ultimate ? "player" : cpuAction.ultimate ? "cpu" : null;
  if (!side) return null;
  const classDef = battle[side].classDef;
  const kind = ULTIMATE_QTES[classDef.id];
  if (!kind || (classDef.ultimate.damage ?? 0) <= 0) return null;
  return { side, kind };
}

export function ultimateQteMultiplier(result: Pick<UltimateQteResult, "kind" | "outcome">): number {
  return ULTIMATE_QTE_KINDS[result.kind].multipliers[result.outcome] ?? 1;
}

export function ultimateQteBonus(result: Pick<UltimateQteResult, "kind" | "outcome">): UltimateQteBonus {
  return ULTIMATE_QTE_KINDS[result.kind].bonuses?.[result.outcome] ?? NO_BONUS;
}

export function cpuClashCount(): number {
  return CLASH_RULES.cpuMin + Math.floor(random() * (CLASH_RULES.cpuMax - CLASH_RULES.cpuMin + 1));
}

export function clampClashCount(count: unknown): number {
  const n = Math.floor(Number(count));
  return Number.isFinite(n) ? Math.min(CLASH_RULES.maxCount, Math.max(0, n)) : 0;
}

export const STATUS_LABEL: Record<StatusId, string> = {
  [STATUS.BURNING]: "Burn",
  [STATUS.POISON]: "Poison",
  [STATUS.WET]: "Wet",
  [STATUS.ACID]: "Acid",
  [STATUS.SLOWED]: "Slow",
  [STATUS.BLIND]: "Blind",
};

// --- fighter state -----------------------------------------------------

export interface TempModifier {
  effect: Effect;
  remaining: number;
}

export interface ActiveDefend {
  card: Card;
  remaining: number;
}

export interface StatusState {
  potency: number;
  remaining: number; // rounds left, counting the current one
}

export interface Monster {
  uid: number; // unique within its owner's field
  cardId: string | null;
  name: string;
  hp: number;
  maxHp: number;
  atk: number;
  speed: number;
  damageType: DamageType;
  element: Element | null;
  applies: ApplyStatusEffect[];
  guard: boolean;
  summonedRound: number;
  attackCost: number; // AP to order an attack
  ability: MonsterAbility | null;
  ready: boolean; // false the round it's summoned: it can take orders from the next one
}

// Who an attack is aimed at, on the opponent's side: their fighter, or one
// of their monsters (by uid). A guard monster has to be targeted first; if
// the target is gone by the time the attack lands, it goes to a guard if
// there is one, else the fighter.
export type Target = { kind: "fighter" } | { kind: "monster"; uid: number };

// An order for one of your own (ready) monsters this turn: attack, or use
// its ability. `target` is needed when it hits something (see needsTarget).
export interface MonsterOrder {
  uid: number;
  use: "attack" | "ability";
  target: Target | null;
}

export interface GuardInfo {
  amount: number;
  mode: string;
  duration: number;
}

// A monster's attack in the monster phase. `order` is the position among
// every monster attack this round (both sides), so the recap can replay
// them in the order they happened.
export interface MonsterHit {
  order: number;
  attacker: string;
  ability: string | null; // the ability's name, null for a plain attack
  target: string; // a monster's name, "fighter", or "self" (an ability on its owner)
  targetUid?: number | null; // the monster hit, when `target` is a monster
  effects: string | null; // what a non-damage ability did, for the recap
  damage: number;
  guarded: number;
  resisted: number;
  killed: boolean;
  damageType: DamageType;
}

// An attack card hitting a monster instead of the fighter (a sweep, or a
// guard monster stepping in).
export interface FieldHit {
  target: string;
  uid?: number; // the monster hit (optional: older servers don't send it)
  damage: number;
  killed: boolean;
}

export interface StatusTick {
  status: StatusId;
  damage: number;
}

// One card (or the ultimate) a fighter played in the last resolved round.
export interface PlayRecord {
  kind: "card" | "ultimate";
  cardId: string | null;
  name: string | null;
  category: string | null;
  damageType: DamageType | null;
  element: Element | null;
  cost: number | null;
  description: string | null; // describeCard text, without the priority (see `priority`)
  priority: number | null; // strike priority shown as a badge (attack cards above 0, and the ultimate)
  rarity: Rarity | null; // the card's tier, null for the ultimate
  target: string | null; // who an attack card was aimed at (a monster's name, or "fighter")
  damage: number | null;
  guarded: number; // absorbed by the target's defend card
  resisted: number; // absorbed by the target's DEF/MR/ER
  guard: GuardInfo | null;
  // Position among both sides' plays in its phase (1 = first): setup cards
  // among the setup cards, attacks and ultimates among the strikes.
  order: number | null;
  cancelled: "interrupted" | "knocked_out" | "clash_lost" | null;
  healed: number;
  apGained: number;
  summoned: string[];
  // Each summoned monster as it entered the field (a copy), so the recap can
  // show it even when it's destroyed later in the same round. Optional:
  // older servers don't send it.
  summonedMonsters?: Monster[];
  fieldHits: FieldHit[];
  statusesApplied: StatusId[];
}

// What a fighter did in the last resolved round -- kept on the fighter as
// `lastTurn` so the UI can replay the round once it resolves. It's public:
// the same information is already in the battle log.
export interface TurnRecord {
  round: number;
  plays: PlayRecord[]; // in the order they were picked
  dice: number | null; // this side's die, if it was needed for a setup-category or priority tie
  monsterHits: MonsterHit[]; // made by this fighter's monsters
  statusTicks: StatusTick[]; // end-of-round status damage this fighter took
  clash?: ClashRecord | null; // set when both sides fired their ultimate this round
  ultimateQte?: UltimateQteRecord | null; // set when this side's ultimate ran its class QTE
}

export interface Fighter {
  classDef: ClassDef;
  label: string | null;
  hp: number;
  maxHp: number;
  ap: number;
  maxAp: number;
  deck: Card[];
  discard: Card[];
  hand: Card[];
  field: Monster[];
  statuses: Partial<Record<StatusId, StatusState>>;
  ultimateMeter: number;
  cardsPlayedByCategory: Record<string, number>;
  activeDefends: Record<string, ActiveDefend>; // damageType -> { card, remaining }
  tempModifiers: TempModifier[]; // [{ effect, remaining }] from buff/debuff cards
  disabledSynergies: Set<string>;
  disabledSynergyTimers: Record<string, number>; // synergyId -> remaining turns
  lastTurn: TurnRecord | null; // what this fighter did in the last resolved round
  handCount?: number;
}

// `label` is an optional display name for the battle log -- used online when
// both players pick the same class, so the log can tell them apart.
export function createFighter(classDef: ClassDef, deck: Card[], label: string | null = null): Fighter {
  return {
    classDef,
    label,
    hp: classDef.baseStats.hp,
    maxHp: classDef.baseStats.hp,
    ap: AP_RULES.start,
    maxAp: AP_RULES.start,
    deck,
    discard: [],
    hand: [],
    field: [],
    statuses: {},
    ultimateMeter: 0,
    cardsPlayedByCategory: { attack: 0, defend: 0, buff: 0, debuff: 0, monster: 0 },
    activeDefends: {}, // damageType -> { card, remaining }
    tempModifiers: [], // [{ effect, remaining }] from buff/debuff cards
    disabledSynergies: new Set<string>(),
    disabledSynergyTimers: {}, // synergyId -> remaining turns
    lastTurn: null,
  };
}

export function fighterName(fighter: Fighter): string {
  return fighter.label ?? fighter.classDef.name;
}

function drawCard(fighter: Fighter): Card | null {
  if (fighter.deck.length === 0) {
    if (fighter.discard.length === 0) return null;
    fighter.deck = shuffle(fighter.discard);
    fighter.discard = [];
  }
  // Weighted by rarity (DRAW_WEIGHT), wherever a card sits in the pile.
  const weights = fighter.deck.map((card) => DRAW_WEIGHT[cardRarity(card)]);
  let roll = random() * weights.reduce((sum, w) => sum + w, 0);
  for (let i = fighter.deck.length - 1; i >= 0; i--) {
    roll -= weights[i] ?? 0;
    if (roll < 0 || i === 0) return fighter.deck.splice(i, 1)[0] ?? null;
  }
  return null;
}

function drawUpTo(fighter: Fighter, size = HAND_SIZE): void {
  while (fighter.hand.length < size) {
    const card = drawCard(fighter);
    if (!card) break;
    fighter.hand.push(card);
  }
}

export function statusPotency(fighter: Fighter, status: StatusId): number {
  return fighter.statuses[status]?.potency ?? 0;
}

const hasStatus = (fighter: Fighter, status: StatusId): boolean => Boolean(fighter.statuses[status]);

// --- stats, derived from class + active synergies + temporary effects --

function computeActiveSynergyEffects(fighter: Fighter): Effect[] {
  const pool = fighter.classDef.synergyPool.filter((s) => !fighter.disabledSynergies.has(s.id));
  const activeCounts: Record<string, number> = {};
  for (const synergy of pool) {
    activeCounts[synergy.id] = fighter.cardsPlayedByCategory[synergy.countsCategory] ?? 0;
  }
  return resolveSynergies(pool, activeCounts);
}

export function computeCurrentStats(fighter: Fighter): Stats {
  const synergyEffects = computeActiveSynergyEffects(fighter);
  const tempStatEffects = fighter.tempModifiers
    .map((m) => m.effect)
    .filter((e): e is Extract<Effect, { kind: "stat_modifier" }> => e.kind === EFFECT_KIND.STAT_MODIFIER);
  const stats = computeEffectiveStats(fighter.classDef, [...synergyEffects, ...tempStatEffects]);
  const acid = statusPotency(fighter, STATUS.ACID);
  stats.def -= acid;
  stats.er -= acid;
  return stats;
}

function currentUltimateRegen(fighter: Fighter): number {
  const stats = computeCurrentStats(fighter);
  let regen = stats.ur;
  for (const mod of fighter.tempModifiers) {
    if (mod.effect.kind === EFFECT_KIND.ENERGY_REGEN) {
      regen += mod.effect.mode === MODIFIER_MODE.PERCENT ? stats.ur * mod.effect.amount : mod.effect.amount;
    }
  }
  return regen;
}

export function canUseUltimate(fighter: Fighter): boolean {
  return fighter.ultimateMeter >= fighter.classDef.ultimate.cost;
}

// --- planning a turn -----------------------------------------------------
//
// A turn is the cards a fighter picks, in order (each attack card with the
// target it's aimed at), whether they also fire their ultimate, and orders
// for their monsters. Paying for all of it, cards first and then monster
// orders, has to work the whole way: AP, HP (never down to 0), ultimate
// meter, field slots.

export interface Action {
  cards: Card[];
  ultimate: boolean;
  targets?: Record<number, Target>; // attack card instance id -> its target
  ultimateTarget?: Target | null; // who the ultimate is aimed at (like an attack card)
  orders?: MonsterOrder[];
}

// Client wire action (what the browser sends the server -- card identities
// only, since the server re-checks them against its own copy).
export interface ClientAction {
  cardIds: number[];
  ultimate: boolean;
  targets?: Record<string, Target>;
  ultimateTarget?: Target | null;
  orders?: MonsterOrder[];
}

export interface PlanCheck {
  problem: string | null; // why the plan can't be played, or null
  ap: number; // AP left after it
  meter: number; // ultimate meter left after its cards (before the ultimate)
}

function selfEffects(card: Card): Effect[] {
  return card.category === CARD_CATEGORY.BUFF || card.category === CARD_CATEGORY.DEBUFF ? (card.effects ?? []) : [];
}

// Attack cards aimed at a single target (not the "field" sweeps).
export function cardNeedsTarget(card: Card): boolean {
  return card.category === CARD_CATEGORY.ATTACK && card.target !== "field";
}

// An ultimate that deals damage is aimed like an attack card: the enemy
// fighter or one of their monsters (a guard has to be hit first).
export function ultimateNeedsTarget(fighter: Fighter): boolean {
  return (fighter.classDef.ultimate.damage ?? 0) > 0;
}

// Whether a monster order hits something, so needs a target.
export function orderNeedsTarget(monster: Monster, use: MonsterOrder["use"]): boolean {
  if (use === "attack") return true;
  return monster.ability?.target === "enemy" && (monster.ability.damage ?? 0) > 0;
}

export function orderCost(monster: Monster, use: MonsterOrder["use"]): number {
  return use === "attack" ? monster.attackCost : (monster.ability?.cost ?? 0);
}

// null if `target` is a legal aim against `opponent` right now: a monster
// that's on their field, and a guard if they have one.
export function targetProblem(opponent: Fighter, target: Target): string | null {
  const guard = opponent.field.some((m) => m.guard);
  if (target.kind === "fighter") return guard ? "a guard monster is in the way -- target it first" : null;
  const monster = opponent.field.find((m) => m.uid === target.uid);
  if (!monster) return "that monster isn't on the field";
  if (guard && !monster.guard) return "a guard monster is in the way -- target it first";
  return null;
}

// Where an attack goes if the player doesn't pick (the CPU's fallback, old
// clients): a guard if there is one, else the fighter.
export function defaultTarget(opponent: Fighter): Target {
  const guard = opponent.field.find((m) => m.guard);
  return guard ? { kind: "monster", uid: guard.uid } : { kind: "fighter" };
}

export function checkPlan(fighter: Fighter, cards: Card[], ultimate = false, orders: MonsterOrder[] = []): PlanCheck {
  let ap = fighter.ap;
  let hp = fighter.hp;
  let meter = fighter.ultimateMeter;
  let field = fighter.field.length;
  const seen = new Set<number>();
  for (const card of cards) {
    const fail = (problem: string): PlanCheck => ({ problem, ap, meter });
    if (seen.has(card.id) || !fighter.hand.some((c) => c.id === card.id)) return fail(`${card.name} isn't in your hand`);
    seen.add(card.id);
    const cost = cardCost(card);
    if (ap < cost) return fail(`${card.name} needs ${cost} AP`);
    if ((card.hpCost ?? 0) > 0 && hp <= (card.hpCost ?? 0)) return fail(`${card.name} needs more than ${card.hpCost} HP`);
    if (meter < (card.meterCost ?? 0)) return fail(`${card.name} needs ${card.meterCost} ultimate meter`);
    if (card.category === CARD_CATEGORY.MONSTER && field >= FIELD_SIZE) return fail("your field is full");
    ap -= cost;
    hp -= card.hpCost ?? 0;
    meter = meter - (card.meterCost ?? 0) + (card.uaCharge ?? 0);
    if (card.category === CARD_CATEGORY.MONSTER) field += 1;
    for (const effect of selfEffects(card)) {
      if (effect.kind === EFFECT_KIND.GAIN_AP) ap = Math.min(AP_RULES.max, ap + effect.amount);
      if (effect.kind === EFFECT_KIND.SUMMON) field = Math.min(FIELD_SIZE, field + (effect.count ?? 1));
    }
  }
  const ordered = new Set<number>();
  for (const order of orders) {
    const fail = (problem: string): PlanCheck => ({ problem, ap, meter });
    const monster = fighter.field.find((m) => m.uid === order.uid);
    if (!monster) return fail("that monster isn't on your field");
    if (!monster.ready) return fail(`${monster.name} was just summoned -- it can act next round`);
    if (ordered.has(order.uid)) return fail(`${monster.name} already has an order this round`);
    if (order.use === "ability" && !monster.ability) return fail(`${monster.name} has no ability`);
    ordered.add(order.uid);
    const cost = orderCost(monster, order.use);
    const what = order.use === "attack" ? "attack" : `use ${monster.ability?.name}`;
    if (ap < cost) return fail(`${monster.name} needs ${cost} AP to ${what}`);
    ap -= cost;
  }
  if (ultimate && meter < fighter.classDef.ultimate.cost) return { problem: "your ultimate isn't charged", ap, meter };
  return { problem: null, ap, meter };
}

// null if `card` can be added after the already-picked `picked` cards (and
// this turn's monster orders), otherwise why not (shown on the battle screen).
export function unplayableReason(fighter: Fighter, card: Card, picked: Card[] = [], orders: MonsterOrder[] = []): string | null {
  return checkPlan(fighter, [...picked, card], false, orders).problem;
}

export function canPlayCard(fighter: Fighter, card: Card, picked: Card[] = [], orders: MonsterOrder[] = []): boolean {
  return unplayableReason(fighter, card, picked, orders) === null;
}

export interface PlanOptions {
  targets?: Record<number, Target>;
  ultimateTarget?: Target | null;
  orders?: MonsterOrder[];
  // Needed to check the targets; without it they're taken as given.
  opponent?: Fighter;
}

// A turn from hand card ids, or null if it can't be played. Missing targets
// default to defaultTarget().
export function planAction(fighter: Fighter, cardIds: number[], ultimate = false, options: PlanOptions = {}): Action | null {
  const { opponent } = options;
  const cards: Card[] = [];
  for (const id of cardIds) {
    const card = fighter.hand.find((c) => c.id === id);
    if (!card) return null;
    cards.push(card);
  }
  const orders: MonsterOrder[] = (options.orders ?? []).map((o) => ({
    uid: Number(o.uid),
    use: o.use === "ability" ? "ability" : "attack",
    target: o.target ?? null,
  }));
  if (checkPlan(fighter, cards, ultimate, orders).problem !== null) return null;

  const aim = (target: Target | null | undefined): Target | null => {
    const chosen: Target = target ?? (opponent ? defaultTarget(opponent) : { kind: "fighter" });
    if (chosen.kind !== "fighter" && chosen.kind !== "monster") return null;
    const clean: Target = chosen.kind === "monster" ? { kind: "monster", uid: Number(chosen.uid) } : { kind: "fighter" };
    return opponent && targetProblem(opponent, clean) ? null : clean;
  };
  const targets: Record<number, Target> = {};
  for (const card of cards) {
    if (!cardNeedsTarget(card)) continue;
    const target = aim(options.targets?.[card.id]);
    if (!target) return null;
    targets[card.id] = target;
  }
  for (const order of orders) {
    const monster = fighter.field.find((m) => m.uid === order.uid) as Monster;
    if (!orderNeedsTarget(monster, order.use)) {
      order.target = null;
      continue;
    }
    const target = aim(order.target);
    if (!target) return null;
    order.target = target;
  }
  let ultimateTarget: Target | null = null;
  if (ultimate && ultimateNeedsTarget(fighter)) {
    ultimateTarget = aim(options.ultimateTarget);
    if (!ultimateTarget) return null;
  }
  return { cards, ultimate, targets, ultimateTarget, orders };
}

// Shorthands: a turn of just one card, just the ultimate, or nothing.
export function cardAction(fighter: Fighter, cardId: number): Action | null {
  return planAction(fighter, [cardId]);
}

export function ultimateAction(fighter: Fighter): Action | null {
  return planAction(fighter, [], true);
}

export function passAction(): Action {
  return { cards: [], ultimate: false };
}

export function toClientAction(action: Action): ClientAction {
  return {
    cardIds: action.cards.map((c) => c.id),
    ultimate: action.ultimate,
    targets: Object.fromEntries(Object.entries(action.targets ?? {})),
    ultimateTarget: action.ultimateTarget ?? null,
    orders: action.orders ?? [],
  };
}

// The server's side of toClientAction: the turn a client sent, re-checked
// against the server's own copy of both fighters.
export function fromClientAction(fighter: Fighter, opponent: Fighter, action: ClientAction | null | undefined): Action | null {
  if (!action || !Array.isArray(action.cardIds)) return null;
  const targets: Record<number, Target> = {};
  for (const [id, target] of Object.entries(action.targets ?? {})) targets[Number(id)] = target;
  const orders = Array.isArray(action.orders) ? action.orders : [];
  return planAction(fighter, action.cardIds.map(Number), Boolean(action.ultimate), {
    targets,
    ultimateTarget: action.ultimateTarget ?? null,
    orders,
    opponent,
  });
}

// --- statuses, monsters, and hitting things ------------------------------

// Returns false if the status didn't take (burning on a Wet target).
function addStatus(target: Fighter, { status, potency, duration }: ApplyStatusEffect): boolean {
  if (status === STATUS.BURNING && target.statuses.wet) {
    delete target.statuses.wet; // the fire just dries them off
    return false;
  }
  if (status === STATUS.WET) delete target.statuses.burning;
  const current = target.statuses[status];
  if (current) {
    current.potency = status === STATUS.POISON ? current.potency + potency : Math.max(current.potency, potency);
    current.remaining = Math.max(current.remaining, duration);
  } else {
    target.statuses[status] = { potency, remaining: duration };
  }
  return true;
}

// Element vs. the target's statuses: electric shocks the Wet harder, fire
// fizzles on them (and dries them), water puts out Burning.
function applyElement(target: Fighter, value: number, element: Element | null | undefined): number {
  if (element === ELEMENT.ELECTRIC && target.statuses.wet) return Math.round(value * 1.5);
  if (element === ELEMENT.FIRE && target.statuses.wet) {
    delete target.statuses.wet;
    return Math.round(value * 0.5);
  }
  if (element === ELEMENT.WATER) delete target.statuses.burning;
  return value;
}

const blinded = (fighter: Fighter, value: number): number => (hasStatus(fighter, STATUS.BLIND) ? Math.floor(value / 2) : value);

function healFighter(fighter: Fighter, amount: number): number {
  const before = fighter.hp;
  fighter.hp = Math.min(fighter.maxHp, fighter.hp + Math.max(0, amount));
  return fighter.hp - before;
}

function summonMonster(owner: Fighter, card: Omit<MonsterCard, "id" | "category">, round: number): Monster | null {
  if (owner.field.length >= FIELD_SIZE) return null;
  const monster: Monster = {
    uid: owner.field.reduce((max, m) => Math.max(max, m.uid), 0) + 1,
    cardId: card.cardId ?? null,
    name: card.name,
    hp: card.hp,
    maxHp: card.hp,
    atk: card.atk,
    speed: card.speed ?? 0,
    damageType: card.damageType,
    element: card.element ?? null,
    applies: card.applies ?? [],
    guard: Boolean(card.guard),
    summonedRound: round,
    attackCost: card.attackCost ?? 1,
    ability: card.ability ?? null,
    ready: false,
  };
  owner.field.push(monster);
  return monster;
}

function recordSummon(play: PlayRecord, monster: Monster): void {
  play.summoned.push(monster.name);
  (play.summonedMonsters ??= []).push({ ...monster });
}

function damageMonster(owner: Fighter, monster: Monster, amount: number): FieldHit {
  const damage = Math.max(0, amount);
  monster.hp = Math.max(0, monster.hp - damage);
  const killed = monster.hp <= 0;
  if (killed) owner.field = owner.field.filter((m) => m !== monster);
  return { target: monster.name, uid: monster.uid, damage, killed };
}

// The monster that has to take a hit aimed at `owner`: a guard first.
const blockingMonster = (owner: Fighter): Monster | undefined => owner.field.find((m) => m.guard);

// Where a hit aimed at `target` on `defender`'s side actually lands, at the
// moment it lands: the chosen monster if it's still there (and no guard
// stands in front of it), otherwise a guard, otherwise the fighter (null).
function landingMonster(defender: Fighter, target: Target | null | undefined): Monster | null {
  const guard = blockingMonster(defender);
  if (target?.kind === "monster") {
    const chosen = defender.field.find((m) => m.uid === target.uid);
    if (chosen && (!guard || chosen.guard)) return chosen;
  }
  return guard ?? null;
}

// Returns { damage, guarded, resisted }: the damage dealt, and how much the
// defender's active defend card and resistance stat each absorbed (shown in
// the round recap).
export interface HitResult {
  damage: number;
  guarded: number;
  resisted: number;
}

// `resist`: false for monster attacks -- they get past armor (DEF/MR/ER), so a
// few points of ATK still matter; only a defend card stops them.
function strikeFighter(defender: Fighter, value: number, damageType: DamageType, resist = true): HitResult {
  const defenderStats = computeCurrentStats(defender);
  const activeDefend = defender.activeDefends[damageType] ?? null;
  const afterDefend = applyDefend({ damageType, value }, (activeDefend ? activeDefend.card : null) as DefendCard | null);
  let dealt = afterDefend;

  const resistKey = (RESIST_STAT as Partial<Record<DamageType, keyof Stats>>)[damageType]; // undefined for TRUE damage
  if (resistKey && resist) {
    dealt = Math.max(0, dealt - defenderStats[resistKey]);
  }

  if (activeDefend && (activeDefend.card as DefendCard).stacking === STACKING.NONSTACKABLE) {
    delete defender.activeDefends[damageType];
  }

  defender.hp = Math.max(0, defender.hp - dealt);
  return { damage: dealt, guarded: value - afterDefend, resisted: afterDefend - dealt };
}

function newPlay(card: Card | null): PlayRecord {
  const isDefend = card?.category === CARD_CATEGORY.DEFEND;
  const defendCard = isDefend ? (card as DefendCard) : null;
  return {
    kind: card ? "card" : "ultimate",
    cardId: card?.cardId ?? null,
    name: card?.name ?? null,
    category: card?.category ?? null,
    damageType: (card as { damageType?: DamageType } | null)?.damageType ?? null,
    element: card?.element ?? null,
    cost: card ? cardCost(card) : null,
    description: card ? describeCard(card, { priority: false }) : null,
    priority: card ? cardPriority(card) : ULTIMATE_PRIORITY,
    rarity: card ? cardRarity(card) : null,
    target: null,
    damage: null,
    guarded: 0,
    resisted: 0,
    guard: defendCard ? { amount: defendCard.amount, mode: defendCard.mode, duration: defendCard.duration } : null,
    order: null,
    cancelled: null,
    healed: 0,
    apGained: 0,
    summoned: [],
    fieldHits: [],
    statusesApplied: [],
  };
}

function gainAp(fighter: Fighter, amount: number): number {
  const before = fighter.ap;
  fighter.ap = Math.min(AP_RULES.max, fighter.ap + amount);
  return fighter.ap - before;
}

// Apply a buff/debuff/ultimate's effects. `target` is who the card aims at
// (yourself for a buff, the opponent for a debuff); AP, draws and summons
// always go to the actor.
function applyEffects(
  actor: Fighter,
  target: Fighter,
  effects: Effect[],
  duration: number,
  play: PlayRecord,
  round: number
): void {
  for (const effect of effects) {
    switch (effect.kind) {
      case EFFECT_KIND.METER_SIPHON:
        target.ultimateMeter = Math.max(0, target.ultimateMeter - effect.amount);
        break;
      case EFFECT_KIND.SYNERGY_DISABLE:
        target.disabledSynergies.add(effect.synergyId);
        target.disabledSynergyTimers[effect.synergyId] = duration;
        break;
      case EFFECT_KIND.STAT_MODIFIER:
      case EFFECT_KIND.ENERGY_REGEN:
        target.tempModifiers.push({ effect, remaining: duration });
        break;
      case EFFECT_KIND.APPLY_STATUS:
        if (addStatus(target, effect)) play.statusesApplied.push(effect.status);
        break;
      case EFFECT_KIND.HEAL:
        play.healed += healFighter(target, effect.amount);
        break;
      case EFFECT_KIND.GAIN_AP:
        play.apGained += gainAp(actor, effect.amount);
        break;
      case EFFECT_KIND.DRAW:
        drawUpTo(actor, Math.min(MAX_HAND, actor.hand.length + effect.count));
        break;
      case EFFECT_KIND.CLEANSE:
        target.statuses = {};
        break;
      case EFFECT_KIND.SUMMON: {
        const entry = findCardById(effect.cardId);
        if (!entry || entry.category !== CARD_CATEGORY.MONSTER) break;
        for (let i = 0; i < (effect.count ?? 1); i++) {
          const card = { ...(entry.props as Omit<MonsterCard, "id" | "category" | "name">), name: entry.name, cardId: entry.id };
          const monster = summonMonster(actor, card, round);
          if (monster) recordSummon(play, monster);
        }
        break;
      }
      default:
        // CONDITIONAL: not implemented yet, see docs/DESIGN.md.
        break;
    }
  }
}

function resolveAttackCard(attacker: Fighter, defender: Fighter, card: AttackCard, play: PlayRecord, target: Target | null): HitResult {
  const stats = computeCurrentStats(attacker);
  const value = Math.max(0, blinded(attacker, card.value + (card.value > 0 ? stats.atk : 0)));

  if (card.target === "field") {
    for (const monster of [...defender.field]) play.fieldHits.push(damageMonster(defender, monster, value));
    return { damage: 0, guarded: 0, resisted: 0 };
  }

  const monster = landingMonster(defender, target);
  if (monster) {
    play.target = monster.name;
    play.fieldHits.push(damageMonster(defender, monster, value));
    return { damage: 0, guarded: 0, resisted: 0 };
  }

  play.target = "fighter";
  const hit = strikeFighter(defender, applyElement(defender, value, card.element), card.damageType);
  if (card.lifesteal) play.healed += healFighter(attacker, Math.floor(hit.damage * card.lifesteal));
  for (const status of card.applies ?? []) {
    if (addStatus(defender, status)) play.statusesApplied.push(status.status);
  }
  return hit;
}

// Remove a played card from hand into the discard pile, pay for it, and
// count it toward its category's synergy. Shared by every card category --
// attack cards get this too, even though their actual effect is resolved
// later (see resolveDamagePhase) so that both sides' attacks use post-setup
// state.
function commitCardHousekeeping(actor: Fighter, card: Card): void {
  actor.ap = Math.max(0, actor.ap - cardCost(card));
  actor.hp = Math.max(1, actor.hp - (card.hpCost ?? 0));
  actor.ultimateMeter = Math.max(0, actor.ultimateMeter - (card.meterCost ?? 0)) + (card.uaCharge ?? 0);
  actor.cardsPlayedByCategory[card.category] = (actor.cardsPlayedByCategory[card.category] ?? 0) + 1;
  const index = actor.hand.findIndex((c) => c.id === card.id);
  if (index !== -1) actor.hand.splice(index, 1);
  actor.discard.push(card);
}

// The ultimate's damage lands on its target like an attack card's would (a
// guard monster takes it first), but ignores defends and resistances.
// `multiplier` and `bonus` come from the class's ultimate QTE (none without one).
function useUltimate(
  actor: Fighter,
  opponent: Fighter,
  play: PlayRecord,
  round: number,
  target: Target | null,
  multiplier = 1,
  bonus: UltimateQteBonus = NO_BONUS,
  scaleBoosts = false
): HitResult {
  const ultimate = actor.classDef.ultimate;
  actor.ultimateMeter -= ultimate.cost;
  const damage = Math.round((ultimate.damage ?? 0) * multiplier) + bonus.damage;
  let dealt = 0;
  if (damage > 0) {
    const monster = landingMonster(opponent, target);
    if (monster) {
      play.target = monster.name;
      play.fieldHits.push(damageMonster(opponent, monster, damage));
    } else {
      play.target = "fighter";
      opponent.hp = Math.max(0, opponent.hp - damage);
      dealt = damage;
    }
  }
  const effects = (ultimate.effects ?? []).map((e) => {
    if (e.kind === EFFECT_KIND.SUMMON && bonus.summons) return { ...e, count: (e.count ?? 1) + bonus.summons };
    if (e.kind === EFFECT_KIND.STAT_MODIFIER && scaleBoosts && multiplier !== 1) return { ...e, amount: Math.round(e.amount * multiplier) };
    return e;
  });
  if (effects.length) applyEffects(actor, actor, effects, ultimate.duration ?? 3, play, round);
  return { damage: dealt, guarded: 0, resisted: 0 };
}

// Tick every duration a fighter is carrying (active defends, temporary
// buff/debuff modifiers, disabled synergies) down by one. Called at the
// START of the round -- NOT right after they play the card that created
// them -- so e.g. a duration:1 defend card actually survives to see the
// opponent's next attack instead of expiring before the opponent ever gets a
// turn. (Statuses tick at the END of the round instead -- see tickStatuses.)
function tickStatusDurations(fighter: Fighter): void {
  for (const type of Object.keys(fighter.activeDefends)) {
    const entry = fighter.activeDefends[type];
    if (!entry) continue; // Object.keys snapshot -- entry always present
    entry.remaining -= 1;
    if (entry.remaining <= 0) delete fighter.activeDefends[type];
  }

  fighter.tempModifiers = fighter.tempModifiers
    .map((m) => ({ effect: m.effect, remaining: m.remaining - 1 }))
    .filter((m) => m.remaining > 0);

  for (const id of Object.keys(fighter.disabledSynergyTimers)) {
    const timer = fighter.disabledSynergyTimers[id];
    if (timer === undefined) continue;
    const next = timer - 1;
    if (next <= 0) {
      fighter.disabledSynergies.delete(id);
      delete fighter.disabledSynergyTimers[id];
    } else {
      fighter.disabledSynergyTimers[id] = next;
    }
  }
}

// End of round: burning and poison hurt, then every status ticks down. A
// status applied this round with duration 1 is gone after this.
function tickStatuses(fighter: Fighter, turn: TurnRecord): void {
  for (const id of Object.keys(fighter.statuses) as StatusId[]) {
    const state = fighter.statuses[id];
    if (!state) continue;
    if (id === STATUS.BURNING || id === STATUS.POISON) {
      const damage = Math.min(fighter.hp, state.potency);
      fighter.hp -= damage;
      turn.statusTicks.push({ status: id, damage });
    }
    state.remaining -= 1;
    if (state.remaining <= 0) delete fighter.statuses[id];
  }
}

// After the round: max AP grows and AP refills, ultimate meter comes in and
// the hand refills. (Duration ticking is deliberately NOT here -- see
// tickStatusDurations.)
function regenAndDraw(fighter: Fighter): void {
  fighter.maxAp = Math.min(AP_RULES.max, fighter.maxAp + AP_RULES.growth);
  fighter.ap = fighter.maxAp;
  for (const monster of fighter.field) monster.ready = true;
  fighter.ultimateMeter += currentUltimateRegen(fighter);
  drawUpTo(fighter);
}

// --- battle-level state --------------------------------------------------

export interface Battle {
  player: Fighter;
  cpu: Fighter;
  round: number;
  winner: Fighter | null; // the winning fighter, or null while the game is ongoing
  draw: boolean; // true if both fighters ran out of HP in the same round
  log: string[];
}

export function createBattle(
  playerClass: ClassDef,
  cpuClass: ClassDef,
  {
    playerLabel = null,
    cpuLabel = null,
    playerDeck = null,
    cpuDeck = null,
  }: {
    playerLabel?: string | null;
    cpuLabel?: string | null;
    // Prebuilt card instances (a player's custom deck, see decks.ts);
    // null = the class's starter deck.
    playerDeck?: Card[] | null;
    cpuDeck?: Card[] | null;
  } = {}
): Battle {
  const battle: Battle = {
    player: createFighter(playerClass, playerDeck ?? buildDeckForClass(playerClass), playerLabel),
    cpu: createFighter(cpuClass, cpuDeck ?? buildDeckForClass(cpuClass), cpuLabel),
    round: 1,
    winner: null, // the winning fighter, or null while the game is ongoing
    draw: false, // true if both fighters ran out of HP in the same round
    log: [],
  };
  drawUpTo(battle.player);
  drawUpTo(battle.cpu);
  addLog(battle, `${fighterName(battle.player)} vs ${fighterName(battle.cpu)}. Fight!`);
  return battle;
}

function addLog(battle: Battle, message: string): void {
  battle.log.unshift(message);
}

export function isBattleOver(battle: Battle): boolean {
  return Boolean(battle.winner) || battle.draw;
}

// Very simple CPU: fires its ultimate the moment it's ready, then goes
// through its hand by preference -- defends first when low on HP, then
// monsters, attacks (strongest first), debuffs and buffs, with some
// randomness -- adding every card it can still pay for. Deliberately reads
// only battle.cpu's own state -- never the player's pending turn -- so this
// is a fair simultaneous decision, not a reaction to what the player is
// about to do.
export function chooseCpuAction(battle: Battle): Action {
  return chooseAiAction(battle.cpu, battle.player);
}

// The same pick for any fighter against `opponent` -- the balance simulator
// (scripts/balance-sim.ts) plays both sides of a match with it.
export function chooseAiAction(cpu: Fighter, opponent: Fighter): Action {
  const lowHp = cpu.hp <= cpu.maxHp * 0.4;
  const score = (card: Card): number => {
    const jitter = random() * 2;
    switch (card.category) {
      case CARD_CATEGORY.DEFEND:
        return (lowHp ? 12 : 3) + jitter;
      case CARD_CATEGORY.MONSTER:
        return 8 + jitter;
      case CARD_CATEGORY.ATTACK:
        return 5 + card.value / 2 + jitter;
      default:
        return 4 + jitter;
    }
  };
  const ranked = cpu.hand.map((card) => ({ card, s: score(card) })).sort((a, b) => b.s - a.s);

  const picked: Card[] = [];
  const guardedTypes = new Set<string>();
  for (const { card } of ranked) {
    // Two defends of one damage type would just replace each other.
    if (card.category === CARD_CATEGORY.DEFEND && guardedTypes.has(card.damageType)) continue;
    if (!canPlayCard(cpu, card, picked)) continue;
    picked.push(card);
    if (card.category === CARD_CATEGORY.DEFEND) guardedTypes.add(card.damageType);
  }

  // Then put leftover AP into its ready monsters: their ability now and
  // then, otherwise a plain attack.
  const orders: MonsterOrder[] = [];
  for (const monster of cpu.field) {
    if (!monster.ready) continue;
    const tryOrder = (use: MonsterOrder["use"]): boolean => {
      const order: MonsterOrder = { uid: monster.uid, use, target: null };
      if (checkPlan(cpu, picked, false, [...orders, order]).problem) return false;
      order.target = orderNeedsTarget(monster, use) ? cpuTarget(opponent, use === "attack" ? monster.atk : (monster.ability?.damage ?? 0)) : null;
      orders.push(order);
      return true;
    };
    if (monster.ability && random() < 0.5 && tryOrder("ability")) continue;
    tryOrder("attack");
  }

  const targets: Record<number, Target> = {};
  for (const card of picked) if (cardNeedsTarget(card)) targets[card.id] = cpuTarget(opponent, (card as AttackCard).value);
  const ultimate = checkPlan(cpu, picked, true, orders).problem === null;
  // The ultimate is too big to spend on a monster unless a guard forces it.
  const ultimateTarget = ultimate && ultimateNeedsTarget(cpu) ? defaultTarget(opponent) : null;
  return { cards: picked, ultimate, targets, ultimateTarget, orders };
}

// The CPU's aim: a guard if it has to; otherwise, sometimes, a monster this
// hit would finish off; otherwise the fighter.
function cpuTarget(opponent: Fighter, damage: number): Target {
  const forced = defaultTarget(opponent);
  if (forced.kind === "monster") return forced;
  const killable = opponent.field.find((m) => m.hp <= damage);
  if (killable && random() < 0.5) return { kind: "monster", uid: killable.uid };
  return forced;
}

// --- resolving a round ------------------------------------------------------

interface Side {
  actor: Fighter;
  opponent: Fighter;
  action: Action;
  turn: TurnRecord;
  // (card, its play record) for every card, in pick order; the ultimate's
  // record is `ultimatePlay`.
  cardPlays: Array<{ card: Card; play: PlayRecord }>;
  ultimatePlay: PlayRecord | null;
  interruptsPending: number; // the opponent landed this many "interrupts" cards
  clashLost: boolean; // lost the ultimate clash: its ultimate is cancelled (meter still spent)
  ultimateMultiplier: number; // from its class QTE (1 without one)
  ultimateBonus: UltimateQteBonus; // likewise
  ultimateScalesBoosts: boolean; // the multiplier scales its stat boosts too
}

// One die per side per round, rolled the first time a tie between the two
// sides needs settling (in the setup or the damage phase) and reused for
// every later tie that round. Rerolled until the two differ.
function sideDice(battle: Battle, sides: [Side, Side]): Map<Side, number> {
  const [a, b] = sides;
  if (a.turn.dice === null || b.turn.dice === null) {
    let da = rollDie();
    let db = rollDie();
    for (let i = 0; da === db && i < 20; i++) {
      da = rollDie();
      db = rollDie();
    }
    if (da === db) db = da === 6 ? 5 : da + 1; // vanishingly unlikely; just settle it
    a.turn.dice = da;
    b.turn.dice = db;
    addLog(battle, `Dice: ${fighterName(a.actor)} ${da}, ${fighterName(b.actor)} ${db}.`);
  }
  return new Map<Side, number>([
    [a, a.turn.dice ?? 0],
    [b, b.turn.dice ?? 0],
  ]);
}

// The order setup cards take effect in, by category. Attacks aren't here:
// they strike in the damage phase.
const SETUP_ORDER: readonly string[] = [CARD_CATEGORY.BUFF, CARD_CATEGORY.DEBUFF, CARD_CATEGORY.DEFEND, CARD_CATEGORY.MONSTER];

// Pay for a side's whole turn, in pick order: every card (attacks too) and
// its "gain AP" (which pays for cards picked after it, as checkPlan counts
// it), then the monster orders -- even though the monsters act later.
function payForTurn(side: Side, battle: Battle): void {
  const { actor } = side;
  for (const { card, play } of side.cardPlays) {
    commitCardHousekeeping(actor, card);
    if (card.category !== CARD_CATEGORY.BUFF && card.category !== CARD_CATEGORY.DEBUFF) continue;
    for (const effect of card.effects) {
      if (effect.kind === EFFECT_KIND.GAIN_AP) play.apGained += gainAp(actor, effect.amount);
    }
  }
  const orders = side.action.orders ?? [];
  for (const order of orders) {
    const monster = actor.field.find((m) => m.uid === order.uid);
    if (monster) actor.ap = Math.max(0, actor.ap - orderCost(monster, order.use));
  }
  if (side.cardPlays.length === 0 && !side.action.ultimate && orders.length === 0) addLog(battle, `${fighterName(actor)} passes.`);
}

// Defends, buffs/debuffs and summons go live immediately (the "setup"
// phase); attacks and ultimates are resolved afterwards for both sides (the
// "damage" phase). Running every card's setup before anyone's damage is what
// makes a defend card played this round able to block an attack played this
// same round, instead of only protecting against the opponent's *next*
// round -- the two sides' choices are hidden from each other but resolve
// together.
//
// Both sides' setup cards go in one queue: buffs, then debuffs, then
// defends, then summons. Where both sides played a card of the same
// category, the dice decide which side's go first; a side's own cards of one
// category keep their pick order.
function resolveSetupPhase(battle: Battle, sides: [Side, Side]): void {
  for (const side of sides) payForTurn(side, battle);

  const steps: Array<{ side: Side; card: Card; play: PlayRecord; rank: number; index: number }> = [];
  for (const side of sides) {
    side.cardPlays.forEach(({ card, play }, index) => {
      const rank = SETUP_ORDER.indexOf(card.category);
      if (rank !== -1) steps.push({ side, card, play, rank, index });
    });
  }
  const [a, b] = sides;
  const ranks = (s: Side): Set<number> => new Set(steps.filter((x) => x.side === s).map((x) => x.rank));
  const rb = ranks(b);
  const tie = [...ranks(a)].some((r) => rb.has(r));
  const dice = tie ? sideDice(battle, sides) : new Map<Side, number>();
  steps.sort((x, y) => x.rank - y.rank || (dice.get(y.side) ?? 0) - (dice.get(x.side) ?? 0) || x.index - y.index);

  steps.forEach(({ side, card, play }, i) => {
    const { actor, opponent } = side;
    play.order = i + 1;
    // "Gain AP" was already granted while paying (payForTurn).
    const notGainAp = (effects: Effect[]): Effect[] => effects.filter((e) => e.kind !== EFFECT_KIND.GAIN_AP);
    switch (card.category) {
      case CARD_CATEGORY.DEFEND:
        actor.activeDefends[card.damageType] = { card, remaining: card.duration };
        addLog(battle, `${fighterName(actor)} sets up ${card.name} (defend).`);
        break;
      case CARD_CATEGORY.BUFF:
        applyEffects(actor, actor, notGainAp(card.effects), card.duration ?? 1, play, battle.round);
        addLog(battle, `${fighterName(actor)} plays ${card.name} (buff).`);
        break;
      case CARD_CATEGORY.DEBUFF:
        applyEffects(actor, opponent, notGainAp(card.effects), card.duration ?? 1, play, battle.round);
        addLog(battle, `${fighterName(actor)} plays ${card.name} (debuff).`);
        break;
      case CARD_CATEGORY.MONSTER:
        {
          const monster = summonMonster(actor, card, battle.round);
          if (monster) recordSummon(play, monster);
        }
        addLog(battle, `${fighterName(actor)} summons ${card.name}.`);
        break;
    }
  });
}

interface Strike {
  side: Side;
  card: AttackCard | null; // null = the ultimate
  play: PlayRecord;
  priority: number;
  index: number; // pick order within the side
}

// Attacks and ultimates, higher priority first. Where the two sides tie on
// priority, both roll a die once for the round (rerolling ties) and the
// higher roll goes first (docs: "If the priority level is the same, use
// dice"); a side's own strikes keep their pick order.
function resolveDamagePhase(battle: Battle, sides: [Side, Side]): void {
  const slowed = (f: Fighter): number => statusPotency(f, STATUS.SLOWED);
  const strikes: Strike[] = [];
  for (const side of sides) {
    side.cardPlays.forEach(({ card, play }, index) => {
      if (card.category !== CARD_CATEGORY.ATTACK) return;
      strikes.push({ side, card, play, priority: (card.priority ?? 0) - slowed(side.actor), index });
    });
    if (side.ultimatePlay) {
      strikes.push({ side, card: null, play: side.ultimatePlay, priority: ULTIMATE_PRIORITY - slowed(side.actor), index: side.cardPlays.length });
    }
  }

  const [a, b] = sides;
  const priorities = (s: Side): Set<number> => new Set(strikes.filter((x) => x.side === s).map((x) => x.priority));
  const pb = priorities(b);
  const tie = [...priorities(a)].some((p) => pb.has(p));
  const dice = tie ? sideDice(battle, sides) : new Map<Side, number>();
  strikes.sort((x, y) => y.priority - x.priority || (dice.get(y.side) ?? 0) - (dice.get(x.side) ?? 0) || x.index - y.index);

  strikes.forEach((strike, i) => {
    const { side, card, play } = strike;
    const { actor, opponent } = side;
    play.order = i + 1;
    if (actor.hp <= 0) {
      play.cancelled = "knocked_out";
      return;
    }
    if (card && side.interruptsPending > 0) {
      side.interruptsPending -= 1;
      play.cancelled = "interrupted";
      addLog(battle, `${fighterName(actor)}'s ${card.name} is interrupted!`);
      return;
    }
    if (!card && side.clashLost) {
      actor.ultimateMeter = Math.max(0, actor.ultimateMeter - actor.classDef.ultimate.cost);
      play.cancelled = "clash_lost";
      play.damage = 0;
      addLog(battle, `${fighterName(actor)}'s ultimate is overpowered!`);
      return;
    }
    if (!card) {
      const hit = useUltimate(actor, opponent, play, battle.round, side.action.ultimateTarget ?? null, side.ultimateMultiplier, side.ultimateBonus, side.ultimateScalesBoosts);
      play.damage = hit.damage;
      const onMonster = play.fieldHits[0];
      addLog(
        battle,
        onMonster
          ? `${fighterName(actor)} unleashes its ultimate on ${onMonster.target} for ${onMonster.damage} damage!`
          : `${fighterName(actor)} unleashes its ultimate for ${hit.damage} damage!`
      );
      return;
    }
    const hit = resolveAttackCard(actor, opponent, card, play, side.action.targets?.[card.id] ?? null);
    Object.assign(play, { damage: hit.damage, guarded: hit.guarded, resisted: hit.resisted });
    if (play.fieldHits.length > 0) {
      addLog(battle, `${fighterName(actor)}'s ${card.name} hits ${play.fieldHits.map((h) => `${h.target} (${h.damage})`).join(", ")}.`);
    } else {
      addLog(battle, `${fighterName(actor)} hits with ${card.name} for ${hit.damage} damage.`);
    }
    if (card.interrupts && hit.damage > 0) {
      const other = sides.find((s) => s !== side);
      if (other) other.interruptsPending += 1;
    }
  });
}

// Monsters given an order this turn act, fastest first (equal speed: dice).
// An attack hits its target for the monster's ATK; an ability hits its
// target for the ability's damage and/or applies its effects. A monster
// knocked out before its turn comes does nothing (its AP is already spent).
function resolveMonsterPhase(battle: Battle, sides: [Side, Side]): void {
  const acting: Array<{ side: Side; monster: Monster; order: MonsterOrder; speed: number; roll: number }> = [];
  for (const side of sides) {
    for (const order of side.action.orders ?? []) {
      const monster = side.actor.field.find((m) => m.uid === order.uid);
      if (!monster) continue;
      acting.push({ side, monster, order, speed: monster.speed - statusPotency(side.actor, STATUS.SLOWED), roll: rollDie() });
    }
  }
  acting.sort((a, b) => b.speed - a.speed || b.roll - a.roll);

  let count = 0;
  for (const { side, monster, order } of acting) {
    const { actor, opponent, turn } = side;
    if (actor.hp <= 0 || opponent.hp <= 0) continue;
    if (!actor.field.includes(monster)) {
      addLog(battle, `${monster.name} was destroyed before it could act.`);
      continue;
    }
    count += 1;
    const ability = order.use === "ability" ? monster.ability : null;
    const record: MonsterHit = {
      order: count,
      attacker: monster.name,
      ability: ability?.name ?? null,
      target: "fighter",
      targetUid: null,
      effects: null,
      damage: 0,
      guarded: 0,
      resisted: 0,
      killed: false,
      damageType: ability?.damageType ?? monster.damageType,
    };

    const amount = ability ? (ability.damage ?? 0) : monster.atk;
    if (!ability || (ability.target === "enemy" && amount > 0)) {
      const value = Math.max(0, blinded(actor, amount));
      const element = ability ? (ability.element ?? null) : monster.element;
      const applies = ability ? (ability.applies ?? []) : monster.applies;
      const victim = landingMonster(opponent, order.target);
      if (victim) {
        const hit = damageMonster(opponent, victim, value);
        Object.assign(record, { target: victim.name, targetUid: victim.uid, damage: hit.damage, killed: hit.killed });
        addLog(battle, `${monster.name}${ability ? `'s ${ability.name}` : ""} hits ${victim.name} for ${hit.damage}${hit.killed ? " -- destroyed!" : "."}`);
      } else {
        const hit = strikeFighter(opponent, applyElement(opponent, value, element), record.damageType, false);
        for (const status of applies) addStatus(opponent, status);
        Object.assign(record, hit);
        addLog(battle, `${monster.name}${ability ? `'s ${ability.name}` : ""} hits ${fighterName(opponent)} for ${hit.damage}.`);
      }
    }

    if (ability?.effects?.length) {
      const target = ability.target === "self" ? actor : opponent;
      const play = newPlay(null);
      applyEffects(actor, target, ability.effects, ability.duration ?? 1, play, battle.round);
      if (ability.target === "self" && amount <= 0) record.target = "self";
      record.effects = ability.effects.map(describeEffect).join(", ");
      if (amount <= 0) addLog(battle, `${monster.name} uses ${ability.name} (${record.effects}).`);
    }
    turn.monsterHits.push(record);
  }
}

function checkOutcome(battle: Battle): void {
  if (isBattleOver(battle)) return;
  const playerDown = battle.player.hp <= 0;
  const cpuDown = battle.cpu.hp <= 0;

  if (playerDown && cpuDown) {
    battle.draw = true;
    addLog(battle, "Both fighters go down at the same time -- it's a draw!");
  } else if (cpuDown) {
    battle.winner = battle.player;
    addLog(battle, `${fighterName(battle.player)} wins!`);
  } else if (playerDown) {
    battle.winner = battle.cpu;
    addLog(battle, `${fighterName(battle.cpu)} wins!`);
  }
}

// Commit the player's turn for this round, have the CPU independently
// commit its own, then resolve both together.
export function playRound(battle: Battle, playerAction: Action | null): void {
  if (isBattleOver(battle) || !playerAction) return;
  resolveRound(battle, playerAction, chooseCpuAction(battle));
}

function makeSide(actor: Fighter, opponent: Fighter, action: Action, round: number): Side {
  return {
    actor,
    opponent,
    action,
    turn: { round, plays: [], dice: null, monsterHits: [], statusTicks: [], clash: null, ultimateQte: null },
    cardPlays: action.cards.map((card) => ({ card, play: newPlay(card) })),
    ultimatePlay: action.ultimate ? newPlay(null) : null,
    interruptsPending: 0,
    clashLost: false,
    ultimateMultiplier: 1,
    ultimateBonus: NO_BONUS,
    ultimateScalesBoosts: false,
  };
}

// Both sides fired their ultimate: settle the clash from the press counts
// (missing = 0 each, so the dice decide). The loser's ultimate is cancelled
// when its strike comes up in the damage phase.
function resolveClash(battle: Battle, sides: [Side, Side], clash: ClashResult | null): void {
  const [a, b] = sides;
  const countA = clampClashCount(clash?.playerCount ?? 0);
  const countB = clampClashCount(clash?.cpuCount ?? 0);
  let aWins = countA > countB;
  if (countA === countB) {
    const dice = sideDice(battle, sides);
    aWins = (dice.get(a) ?? 0) > (dice.get(b) ?? 0);
  }
  a.turn.clash = { mine: countA, theirs: countB, won: aWins };
  b.turn.clash = { mine: countB, theirs: countA, won: !aWins };
  (aWins ? b : a).clashLost = true;
  const winner = aWins ? a : b;
  addLog(battle, `Ultimate clash! ${fighterName(a.actor)} ${countA} vs ${fighterName(b.actor)} ${countB} -- ${fighterName(winner.actor)} wins the clash.`);
}

// A class QTE ran for one side's ultimate: scale its damage.
function applyUltimateQte(battle: Battle, sides: [Side, Side], qte: UltimateQteResult): void {
  const side = qte.side === "player" ? sides[0] : sides[1];
  const expected = ultimateQteFor(battle, sides[0].action, sides[1].action);
  if (!expected || expected.side !== qte.side || expected.kind !== qte.kind || !isQteOutcome(qte.kind, qte.outcome)) return;
  const multiplier = ultimateQteMultiplier(qte);
  const bonus = ultimateQteBonus(qte);
  side.ultimateMultiplier = multiplier;
  side.ultimateBonus = bonus;
  side.ultimateScalesBoosts = ULTIMATE_QTE_KINDS[qte.kind].scalesBoosts === true;
  const hasBonus = bonus.damage > 0 || bonus.summons > 0;
  side.turn.ultimateQte = { kind: qte.kind, outcome: qte.outcome, multiplier, ...(hasBonus ? { bonus } : {}) };
  const line = ULTIMATE_QTE_KINDS[qte.kind].log[qte.outcome] ?? "{name}'s ultimate QTE is over";
  const effect = hasBonus ? describeQteBonus(bonus) : `x${multiplier.toFixed(1)}`;
  addLog(battle, `${line.replace("{name}", fighterName(side.actor))} (${effect}).`);
}

// "+2 damage, +1 summon".
export function describeQteBonus(bonus: UltimateQteBonus): string {
  const parts: string[] = [];
  if (bonus.damage) parts.push(`+${bonus.damage} damage`);
  if (bonus.summons) parts.push(`+${bonus.summons} summon${bonus.summons > 1 ? "s" : ""}`);
  return parts.join(", ");
}

// Resolve one round from both sides' already-committed turns. playRound uses
// this with the CPU's pick; online PvP calls it directly with both players'
// picks once the server has collected them. Turns are assumed to have
// passed checkPlan (planAction).
// When both turns fire the ultimate, `clash` carries both sides' press counts
// (see CLASH_RULES); left out, the clash goes to the dice. When one side's
// ultimate ran its class QTE (ultimateQteFor), `qte` carries the outcome;
// left out, the ultimate does its usual damage.
export function resolveRound(
  battle: Battle,
  playerAction: Action,
  cpuAction: Action,
  clash: ClashResult | null = null,
  qte: UltimateQteResult | null = null
): void {
  if (isBattleOver(battle)) return;

  // Durations tick down at the start of the round, before either side's
  // choice resolves, so something set up last round is still live for this
  // round's simultaneous resolution and only expires once a full round has
  // passed.
  tickStatusDurations(battle.player);
  tickStatusDurations(battle.cpu);

  const sides: [Side, Side] = [
    makeSide(battle.player, battle.cpu, playerAction, battle.round),
    makeSide(battle.cpu, battle.player, cpuAction, battle.round),
  ];

  addLog(battle, `-- Round ${battle.round} --`);
  if (isUltimateClash(playerAction, cpuAction)) resolveClash(battle, sides, clash);
  else if (qte) applyUltimateQte(battle, sides, qte);
  resolveSetupPhase(battle, sides);
  resolveDamagePhase(battle, sides);
  checkOutcome(battle);
  if (!isBattleOver(battle)) {
    resolveMonsterPhase(battle, sides);
    checkOutcome(battle);
  }
  if (!isBattleOver(battle)) {
    for (const { actor, turn } of sides) {
      tickStatuses(actor, turn);
      for (const tick of turn.statusTicks) {
        if (tick.damage > 0) addLog(battle, `${fighterName(actor)} takes ${tick.damage} from ${STATUS_LABEL[tick.status]}.`);
      }
    }
    checkOutcome(battle);
  }
  for (const side of sides) {
    side.turn.plays = [...side.cardPlays.map((p) => p.play), ...(side.ultimatePlay ? [side.ultimatePlay] : [])];
    side.actor.lastTurn = side.turn;
  }
  if (isBattleOver(battle)) return;

  regenAndDraw(battle.player);
  regenAndDraw(battle.cpu);
  battle.round += 1;
}

// --- small text helpers used by the UI -----------------------------------

function cardName(cardId: string): string {
  try {
    return findCardById(cardId)?.name ?? cardId;
  } catch {
    return cardId; // catalog not loaded (shouldn't happen in the UI)
  }
}

function describeStatus(status: ApplyStatusEffect): string {
  const label = STATUS_LABEL[status.status] ?? status.status;
  const showPotency = status.status !== STATUS.WET && status.status !== STATUS.BLIND;
  return `${label}${showPotency ? ` ${status.potency}` : ""} ${status.duration}t`;
}

export function describeEffect(effect: Effect): string {
  switch (effect.kind) {
    case EFFECT_KIND.STAT_MODIFIER: {
      const amount = effect.mode === MODIFIER_MODE.PERCENT ? `${effect.amount * 100}%` : effect.amount;
      return `${effect.stat.toUpperCase()} ${effect.amount >= 0 ? "+" : ""}${amount}`;
    }
    case EFFECT_KIND.ENERGY_REGEN:
      return `UR regen +${effect.amount}`;
    case EFFECT_KIND.METER_SIPHON:
      return `Drain ${effect.amount} UR`;
    case EFFECT_KIND.SYNERGY_DISABLE:
      return "Disables a synergy";
    case EFFECT_KIND.APPLY_STATUS:
      return describeStatus(effect);
    case EFFECT_KIND.HEAL:
      return `Heal ${effect.amount}`;
    case EFFECT_KIND.GAIN_AP:
      return `+${effect.amount} AP`;
    case EFFECT_KIND.DRAW:
      return `Draw ${effect.count}`;
    case EFFECT_KIND.CLEANSE:
      return "Cleanse";
    case EFFECT_KIND.SUMMON:
      return `Summon ${effect.count > 1 ? `${effect.count} ` : ""}${cardName(effect.cardId)}`;
    default:
      return effect.kind;
  }
}

// What a monster's ability does, e.g. "fire 4, Burn 2 2t" or "DEF +3".
export function describeAbility(ability: MonsterAbility): string {
  const parts: string[] = [];
  if ((ability.damage ?? 0) > 0) parts.push(`${ability.element ?? ability.damageType ?? "physical"} ${ability.damage}`);
  for (const status of ability.applies ?? []) parts.push(describeStatus(status));
  parts.push(...(ability.effects ?? []).map(describeEffect));
  return parts.join(", ");
}

// A monster card's orders with their AP costs, for the gallery / deck
// builder: "Attack 1 AP · Fire Breath 2 AP: fire 4, Burn 2 2t". "" for
// other cards.
export function describeMonsterOrders(card: Card): string {
  if (card.category !== CARD_CATEGORY.MONSTER) return "";
  const attack = `Attack ${card.attackCost ?? 1} AP`;
  const ability = card.ability ? ` · ${card.ability.name} ${card.ability.cost} AP: ${describeAbility(card.ability)}` : "";
  return attack + ability;
}

// What a card does, short enough for the face of a hand card. The AP cost is
// drawn separately (cost gem), so it isn't repeated here. Card faces draw
// the priority as their own badge (cardFace.ts, FramedCard.tsx) and pass
// `priority: false` to leave it out of the text.
export function describeCard(card: Card, { priority = true }: { priority?: boolean } = {}): string {
  const parts: string[] = [];
  switch (card.category) {
    case CARD_CATEGORY.ATTACK: {
      const atk = card as AttackCard;
      parts.push(`${atk.element ?? atk.damageType} ${atk.value}${atk.target === "field" ? " to all monsters" : ""}`);
      if (priority && (atk.priority ?? 0) > 0) parts.push(`Priority ${atk.priority}`);
      if (atk.interrupts) parts.push("interrupts");
      if (atk.lifesteal) parts.push("lifesteal");
      for (const status of atk.applies ?? []) parts.push(describeStatus(status));
      break;
    }
    case CARD_CATEGORY.DEFEND: {
      const def = card as DefendCard;
      const amount = def.mode === MODIFIER_MODE.PERCENT ? `${def.amount * 100}%` : def.amount;
      parts.push(`${def.damageType} block ${amount} (${def.duration}t)`);
      break;
    }
    case CARD_CATEGORY.BUFF:
    case CARD_CATEGORY.DEBUFF: {
      const fx = card as { effects?: Effect[] };
      parts.push(...(fx.effects ?? []).map(describeEffect));
      break;
    }
    case CARD_CATEGORY.MONSTER: {
      const mon = card as MonsterCard;
      // Kept short for the card face: the ability's details are in the
      // monster's command menu (and describeAbility).
      parts.push(`${mon.hp} HP · ${mon.atk} ATK · SPD ${mon.speed}`);
      if (mon.guard) parts.push("guard");
      if (mon.element) parts.push(mon.element);
      for (const status of mon.applies ?? []) parts.push(describeStatus(status));
      if (mon.ability) parts.push(`+ ${mon.ability.name}`);
      break;
    }
    default:
      return "";
  }
  if (card.hpCost) parts.push(`pay ${card.hpCost} HP`);
  if (card.meterCost) parts.push(`pay ${card.meterCost} UR`);
  if (card.uaCharge) parts.push(`+${card.uaCharge} UR`);
  return parts.join(", ");
}
