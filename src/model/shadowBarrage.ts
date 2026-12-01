// Black Mage's ultimate QTE, "Shadow Barrage": the Black Mage copies
// 4-arrow combos for SHADOW_BARRAGE_RULES.durationMs; every correct key casts
// a dark sphere at the opponent's forcefield, and a wrong key restarts the
// current combo. Each sphere drops two targets in front of the forcefield on
// the opponent's side: clicking (tapping) both before that sphere lands
// blocks it, otherwise it hits. The share of spheres that hit sets Eclipse's
// multiplier (SHADOW_BARRAGE_RULES.tiers).
//
// This file is the whole game with no graphics, and it's deterministic from
// the seed (the combos, where each sphere's targets appear), so the server
// can settle it online from both players' inputs (server/BattleRoom.ts) while
// the browsers draw the same thing. The Phaser overlay is
// src/scenes/shadowBarrageQte.ts; scripts/shadow-barrage-sim.ts plays it with
// CPU players to set the tiers.

import { seededRandom } from "./lavaClimb.ts";

export const SHADOW_BARRAGE_RULES = {
  durationMs: 10000, // casting time
  leadInMs: 3000, // countdown with the "how to play" card
  graceMs: 1500,
  comboLength: 4,
  keys: 4, // 0 = ↑, 1 = →, 2 = ↓, 3 = ←
  sphereTravelMs: 1500, // from the cast to the forcefield: the time to click its two targets
  minCastGapMs: 90, // presses faster than this are ignored (no auto-repeat / macro spam)
  // Eclipse's multiplier by the share of spheres that hit (the first tier
  // whose `below` the share is under). Typing can outpace clicking two
  // targets per sphere, so most spheres hit even in a close match; the
  // cutoffs are set with npm run balance:barrage so evenly matched players
  // split about evenly between x1.0 and x1.1, and a clearly better player
  // on either side moves it a tier.
  tiers: [
    { below: 0.5, outcome: "warded", multiplier: 0.8 },
    { below: 0.68, outcome: "strained", multiplier: 1.0 },
    { below: 0.82, outcome: "pierced", multiplier: 1.1 },
    { below: Infinity, outcome: "shattered", multiplier: 1.3 },
  ],
  // CPU Black Mage (vs CPU, when you're shielding): ms per key, and how
  // often it fumbles one.
  cpuKeyMsMin: 230,
  cpuKeyMsMax: 380,
  cpuMistakeChance: 0.06,
  // CPU shield (vs CPU, when you're casting): ms per click.
  cpuClickMsMin: 300,
  cpuClickMsMax: 520,
} as const;

export const ARROW_GLYPHS = ["↑", "→", "↓", "←"] as const;

export type ShadowBarrageOutcome = "warded" | "strained" | "pierced" | "shattered";
export const SHADOW_BARRAGE_OUTCOMES: readonly ShadowBarrageOutcome[] = ["warded", "strained", "pierced", "shattered"];

export function shadowBarrageMultiplier(outcome: ShadowBarrageOutcome): number {
  return SHADOW_BARRAGE_RULES.tiers.find((t) => t.outcome === outcome)?.multiplier ?? 1;
}

export function outcomeForShare(share: number): ShadowBarrageOutcome {
  return SHADOW_BARRAGE_RULES.tiers.find((t) => share < t.below)!.outcome;
}

// --- deterministic content ---------------------------------------------------------

// The `index`-th combo: 4 keys, never the same key three times running.
export function comboAt(seed: number, index: number): number[] {
  const rand = seededRandom((seed ^ Math.imul(index + 1, 0x9e3779b1)) >>> 0);
  const keys: number[] = [];
  while (keys.length < SHADOW_BARRAGE_RULES.comboLength) {
    const k = Math.floor(rand() * SHADOW_BARRAGE_RULES.keys);
    if (keys.length >= 2 && keys[keys.length - 1] === k && keys[keys.length - 2] === k) continue;
    keys.push(k);
  }
  return keys;
}

// Where sphere `id`'s two targets appear, in 0..1 coordinates of the
// opponent's target area (the overlay maps them onto the screen). Kept a
// little apart and away from the edges.
export function targetsFor(seed: number, id: number): [Point, Point] {
  const rand = seededRandom((seed ^ Math.imul(id + 7, 0x85ebca6b)) >>> 0);
  const point = (): Point => ({ x: 0.08 + rand() * 0.84, y: 0.08 + rand() * 0.84 });
  const a = point();
  let b = point();
  for (let i = 0; i < 8 && Math.hypot(a.x - b.x, a.y - b.y) < 0.3; i++) b = point();
  return [a, b];
}

export interface Point {
  x: number;
  y: number;
}

// --- the barrage ---------------------------------------------------------------------

export interface Sphere {
  id: number;
  castMs: number;
  clicked: [boolean, boolean]; // its two targets
  result: "hit" | "blocked" | null; // null = still flying
}

export interface Barrage {
  seed: number;
  combo: number; // which combo the mage is on
  pos: number; // how far into it
  spheres: Sphere[];
  lastCastMs: number;
  mistakes: number;
}

export function createBarrage(seed: number): Barrage {
  return { seed, combo: 0, pos: 0, spheres: [], lastCastMs: -Infinity, mistakes: 0 };
}

export function currentCombo(b: Barrage): number[] {
  return comboAt(b.seed, b.combo);
}

// The Black Mage pressed `key` at `atMs` (ms into the barrage).
export function pressKey(b: Barrage, key: number, atMs: number): "cast" | "wrong" | "ignored" {
  const R = SHADOW_BARRAGE_RULES;
  if (atMs < 0 || atMs >= R.durationMs || atMs - b.lastCastMs < R.minCastGapMs) return "ignored";
  if (key !== currentCombo(b)[b.pos]) {
    b.pos = 0;
    b.mistakes++;
    return "wrong";
  }
  b.spheres.push({ id: b.spheres.length, castMs: atMs, clicked: [false, false], result: null });
  b.lastCastMs = atMs;
  b.pos++;
  if (b.pos >= R.comboLength) {
    b.pos = 0;
    b.combo++;
  }
  return "cast";
}

// The opponent clicked target `which` (0 / 1) of sphere `id` at `atMs`.
export function clickTarget(b: Barrage, id: number, which: number, atMs: number): boolean {
  const sphere = b.spheres[id];
  if (!sphere || sphere.result || (which !== 0 && which !== 1)) return false;
  if (atMs > sphere.castMs + SHADOW_BARRAGE_RULES.sphereTravelMs) return false;
  if (sphere.clicked[which]) return false;
  sphere.clicked[which] = true;
  return true;
}

// Land every sphere whose time has come. Returns the ones that just landed.
export function settleSpheres(b: Barrage, nowMs: number): Sphere[] {
  const landed: Sphere[] = [];
  for (const s of b.spheres) {
    if (s.result || s.castMs + SHADOW_BARRAGE_RULES.sphereTravelMs > nowMs) continue;
    s.result = s.clicked[0] && s.clicked[1] ? "blocked" : "hit";
    landed.push(s);
  }
  return landed;
}

// Over once casting time is up and every sphere has landed.
export function isBarrageOver(b: Barrage, nowMs: number): boolean {
  return nowMs >= SHADOW_BARRAGE_RULES.durationMs && b.spheres.every((s) => s.result);
}

// The latest a barrage can run: the last possible sphere lands then.
export const BARRAGE_TOTAL_MS = SHADOW_BARRAGE_RULES.durationMs + SHADOW_BARRAGE_RULES.sphereTravelMs;

export function hitShare(b: Barrage): number {
  const landed = b.spheres.filter((s) => s.result);
  return landed.length ? landed.filter((s) => s.result === "hit").length / landed.length : 0;
}

export function barrageOutcome(b: Barrage): ShadowBarrageOutcome {
  return outcomeForShare(hitShare(b));
}

// --- CPU players -----------------------------------------------------------------------

// The Black Mage: a key every so often, sometimes the wrong one.
export interface MageBot {
  nextMs: number;
  rand: () => number;
  keyMin: number;
  keyMax: number;
  mistake: number;
}

export function createMageBot(rand: () => number = Math.random, keyMs?: [number, number], mistake?: number): MageBot {
  const R = SHADOW_BARRAGE_RULES;
  const [keyMin, keyMax] = keyMs ?? [R.cpuKeyMsMin, R.cpuKeyMsMax];
  return { nextMs: 250 + rand() * 300, rand, keyMin, keyMax, mistake: mistake ?? R.cpuMistakeChance };
}

// Its key, if it presses one by `nowMs`.
export function mageBotKey(bot: MageBot, b: Barrage, nowMs: number): number | null {
  if (nowMs < bot.nextMs) return null;
  bot.nextMs = nowMs + bot.keyMin + bot.rand() * (bot.keyMax - bot.keyMin);
  const right = currentCombo(b)[b.pos]!;
  return bot.rand() < bot.mistake ? (right + 1 + Math.floor(bot.rand() * 3)) % 4 : right;
}

// The shield: clicks the oldest sphere's targets that it can still block,
// one click every so often (farther targets take a little longer).
export interface ShieldBot {
  nextMs: number;
  rand: () => number;
  clickMin: number;
  clickMax: number;
}

export function createShieldBot(rand: () => number = Math.random, clickMs?: [number, number]): ShieldBot {
  const R = SHADOW_BARRAGE_RULES;
  const [clickMin, clickMax] = clickMs ?? [R.cpuClickMsMin, R.cpuClickMsMax];
  return { nextMs: 0, rand, clickMin, clickMax };
}

// Its click, if it makes one by `nowMs`.
export function shieldBotClick(bot: ShieldBot, b: Barrage, nowMs: number): { id: number; which: number } | null {
  if (nowMs < bot.nextMs) return null;
  const travel = SHADOW_BARRAGE_RULES.sphereTravelMs;
  // Skip spheres it can't finish in time (two clicks needed, one if half done).
  const sphere = b.spheres.find((s) => {
    if (s.result) return false;
    const left = s.castMs + travel - nowMs;
    const needed = (s.clicked[0] ? 0 : 1) + (s.clicked[1] ? 0 : 1);
    return needed > 0 && left > needed * bot.clickMin * 0.8;
  });
  if (!sphere) {
    bot.nextMs = nowMs + 30;
    return null;
  }
  bot.nextMs = nowMs + bot.clickMin + bot.rand() * (bot.clickMax - bot.clickMin);
  return { id: sphere.id, which: sphere.clicked[0] ? 1 : 0 };
}

// --- online -----------------------------------------------------------------------------

// What the server sends both players whenever something changes.
export interface BarrageSnapshot {
  t: number; // ms into the barrage, on the server
  combo: number;
  pos: number;
  spheres: Array<[castMs: number, clicked0: 0 | 1, clicked1: 0 | 1, result: 0 | 1 | 2]>; // result: 0 flying, 1 blocked, 2 hit
}

export function barrageSnapshotOf(b: Barrage, t: number): BarrageSnapshot {
  return {
    t: Math.round(t),
    combo: b.combo,
    pos: b.pos,
    spheres: b.spheres.map((s) => [
      Math.round(s.castMs),
      s.clicked[0] ? 1 : 0,
      s.clicked[1] ? 1 : 0,
      s.result === "blocked" ? 1 : s.result === "hit" ? 2 : 0,
    ]),
  };
}

// Copy a snapshot onto a local barrage (same seed).
export function applyBarrageSnapshot(b: Barrage, s: BarrageSnapshot): void {
  b.combo = s.combo;
  b.pos = s.pos;
  b.spheres = s.spheres.map(([castMs, c0, c1, r], id) => ({
    id,
    castMs,
    clicked: [c0 === 1, c1 === 1],
    result: r === 1 ? "blocked" : r === 2 ? "hit" : null,
  }));
  b.lastCastMs = b.spheres.length ? b.spheres[b.spheres.length - 1]!.castMs : -Infinity;
}

export function isBarrageSnapshot(value: unknown): value is BarrageSnapshot {
  const s = value as BarrageSnapshot | null;
  return (
    typeof s === "object" &&
    s !== null &&
    [s.t, s.combo, s.pos].every((n) => typeof n === "number" && Number.isFinite(n)) &&
    Array.isArray(s.spheres) &&
    s.spheres.length <= 200 &&
    s.spheres.every((x) => Array.isArray(x) && x.length === 4 && x.every((n) => typeof n === "number"))
  );
}

// What each player sends: the Black Mage a key, the shield a click, each
// with when it happened on that player's clock (ms into the barrage), so
// bunched-up network arrivals don't change the timing. The server only
// takes a time close to its own clock (see BARRAGE_INPUT_WINDOW).
export type BarrageInput = { key: number; t: number } | { sphere: number; which: number; t: number };

export function isBarrageInput(value: unknown): value is BarrageInput {
  const v = value as Record<string, unknown> | null;
  if (typeof v !== "object" || v === null || typeof v.t !== "number" || !Number.isFinite(v.t)) return false;
  if ("key" in v) return Number.isInteger(v.key) && (v.key as number) >= 0 && (v.key as number) < SHADOW_BARRAGE_RULES.keys;
  return Number.isInteger(v.sphere) && (v.which === 0 || v.which === 1);
}

// The server trusts an input's own time only within this window of its
// clock: no earlier than `past` ms ago (network delay), no later than
// `future` ms ahead (clock drift). Outside it, the server's clock is used.
export const BARRAGE_INPUT_WINDOW = { past: 600, future: 150 } as const;

// The server lands spheres this much after their time, so a click sent just
// before a sphere lands still counts when it arrives.
export const BARRAGE_SETTLE_DELAY_MS = 200;
