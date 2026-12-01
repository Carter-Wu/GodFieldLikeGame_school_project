// Necromancer's ultimate QTE, "Grave Horde": the Necromancer types dark words
// shown one at a time; each word spelt right raises a zombie. On the
// opponent's screen -- dark, first-person -- each zombie appears somewhere
// (zombieSpotFor), facing them, fading in over GRAVE_HORDE_RULES.fadeMs with
// a red line across it showing the cut. Once it's fully visible the opponent
// has GRAVE_HORDE_RULES.parryWindowMs to slash through it that way (a mouse /
// finger drag that crosses the zombie, roughly along the line). Each attack
// that isn't parried costs a life; losing all GRAVE_HORDE_RULES.lives =
// overwhelmed.
//
// The outcome changes Army of the Dead: survived = as usual (2 Skeletons);
// overwhelmed = 3 Skeletons and +2 damage (GRAVE_HORDE_RULES.overwhelmedBonus).
//
// Like src/model/shadowBarrage.ts this is the whole game with no graphics,
// deterministic from the seed (the words, each zombie's spot and cut), so the
// server can settle it online from both players' inputs. Positions are in the
// 1280x720 game view. The overlay is src/scenes/graveHordeQte.ts;
// scripts/grave-horde-sim.ts plays it with CPU players.

import { seededRandom } from "./lavaClimb.ts";

export const GRAVE_HORDE_RULES = {
  durationMs: 10000, // typing time: zombies can rise until then
  leadInMs: 3000,
  graceMs: 1500,
  approachMs: 1300, // from the word to the zombie being fully visible (and in reach)
  fadeMs: 650, // the last part of that: it fades in on the opponent's screen
  parryWindowMs: 375, // fully visible -> its attack lands; ~50/50 for an even match (npm run balance:horde)
  lives: 3, // attacks that land before the opponent is overwhelmed
  swipeToleranceDeg: 35, // how far off the cut a slash can be and still count
  minSwipePx: 60, // a drag shorter than this isn't a slash
  hitRadiusPx: 80, // a slash has to pass this close to the zombie's middle
  overwhelmedBonus: { damage: 2, summons: 1 }, // Army of the Dead: 8 -> 10 damage, 2 -> 3 Skeletons
  // Where zombies appear on the opponent's screen (centres, in the 1280x720 view).
  area: { x0: 200, x1: 1080, y0: 200, y1: 560 },
  // CPU Necromancer (vs CPU, when you're fighting): ms per letter, and a
  // pause to read each new word.
  cpuLetterMsMin: 110,
  cpuLetterMsMax: 190,
  cpuReadMsMin: 250,
  cpuReadMsMax: 500,
  cpuTypoChance: 0.08, // per word: a typo, fixed with a backspace
  // CPU fighter (vs CPU, when you're typing): from a zombie starting to fade
  // in to its slash (spotting it, reading the cut, moving there, dragging),
  // and how often it slashes wrong first (off the zombie or the wrong way).
  cpuReactMsMin: 650,
  cpuReactMsMax: 1150,
  cpuMisreadChance: 0.1,
} as const;

export const HORDE_WORDS = [
  "grave", "bones", "crypt", "ghoul", "wraith", "tomb", "skull", "decay", "shade", "rot",
  "lich", "ghost", "haunt", "curse", "dread", "doom", "ashes", "coffin", "mourn", "grim",
  "wight", "spirit", "shroud", "raven", "blight", "plague", "bury", "night", "fang", "howl",
  "souls", "risen", "undead", "corpse", "hollow", "vile", "gloom", "wither", "dusk", "abyss",
] as const;

// Cut directions: 0 = right, then clockwise in 45° steps (screen coordinates: y down).
export type GraveHordeOutcome = "survived" | "overwhelmed";

export interface Point {
  x: number;
  y: number;
}

export interface Segment {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

// --- deterministic content ---------------------------------------------------------

// Picks for 0..index in order, each nudged off the one before it so the
// same value never comes twice running.
function sequence(seed: number, salt: number, index: number, size: number, nudge: number): number {
  let prev = -1;
  let value = 0;
  for (let i = 0; i <= index; i++) {
    value = Math.floor(seededRandom((seed ^ Math.imul(i + 3, salt)) >>> 0)() * size);
    if (value === prev) value = (value + nudge) % size;
    prev = value;
  }
  return value;
}

// The `index`-th word (never the same twice in a row).
export function wordAt(seed: number, index: number): string {
  return HORDE_WORDS[sequence(seed, 0x2c1b3c6d, index, HORDE_WORDS.length, 7)]!;
}

// Which way zombie `id` has to be cut (0..7): varies, never the same twice running.
export function slashDirFor(seed: number, id: number): number {
  return sequence(seed, 0x165667b1, id, 8, 3);
}

// Where zombie `id` appears on the opponent's screen: anywhere in the area,
// but well away from the two before it (they can be up at the same time).
export function zombieSpotFor(seed: number, id: number): Point {
  const { area } = GRAVE_HORDE_RULES;
  const spots: Point[] = [];
  for (let i = 0; i <= id; i++) {
    const rand = seededRandom((seed ^ Math.imul(i + 5, 0x7feb352d)) >>> 0);
    let spot: Point = { x: 0, y: 0 };
    for (let tries = 0; tries < 12; tries++) {
      spot = { x: area.x0 + rand() * (area.x1 - area.x0), y: area.y0 + rand() * (area.y1 - area.y0) };
      if (spots.slice(-2).every((p) => Math.hypot(p.x - spot.x, p.y - spot.y) > 260)) break;
    }
    spots.push(spot);
  }
  return spots[id]!;
}

export function dirAngleDeg(dir: number): number {
  return dir * 45;
}

// The smallest angle between two directions, in degrees.
export function angleBetween(a: number, b: number): number {
  const d = (((a - b) % 360) + 360) % 360;
  return d > 180 ? 360 - d : d;
}

export function segmentAngleDeg(s: Segment): number {
  return (Math.atan2(s.y1 - s.y0, s.x1 - s.x0) * 180) / Math.PI;
}

// How close segment `s` passes to point `p`.
export function distanceToSegment(p: Point, s: Segment): number {
  const dx = s.x1 - s.x0;
  const dy = s.y1 - s.y0;
  const len2 = dx * dx + dy * dy;
  const k = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - s.x0) * dx + (p.y - s.y0) * dy) / len2));
  return Math.hypot(p.x - (s.x0 + k * dx), p.y - (s.y0 + k * dy));
}

// --- the horde -----------------------------------------------------------------------

export interface Zombie {
  id: number;
  spawnMs: number;
  dir: number; // the cut that parries it
  spot: Point; // where it appears on the opponent's screen
  result: "parried" | "hit" | null;
}

export interface Horde {
  seed: number;
  word: number; // which word the Necromancer is on
  typed: string; // typed so far of it
  zombies: Zombie[];
  lives: number;
  outcome: GraveHordeOutcome | null;
}

export function createHorde(seed: number): Horde {
  return { seed, word: 0, typed: "", zombies: [], lives: GRAVE_HORDE_RULES.lives, outcome: null };
}

export function currentWord(h: Horde): string {
  return wordAt(h.seed, h.word);
}

export const fadeStartsAt = (z: Zombie): number => z.spawnMs + GRAVE_HORDE_RULES.approachMs - GRAVE_HORDE_RULES.fadeMs;
export const promptOpensAt = (z: Zombie): number => z.spawnMs + GRAVE_HORDE_RULES.approachMs;
export const attackLandsAt = (z: Zombie): number => promptOpensAt(z) + GRAVE_HORDE_RULES.parryWindowMs;

// The latest a horde can run: a zombie raised at the last moment attacks then.
export const HORDE_TOTAL_MS = GRAVE_HORDE_RULES.durationMs + GRAVE_HORDE_RULES.approachMs + GRAVE_HORDE_RULES.parryWindowMs;

function makeZombie(seed: number, id: number, spawnMs: number): Zombie {
  return { id, spawnMs, dir: slashDirFor(seed, id), spot: zombieSpotFor(seed, id), result: null };
}

// Raise a zombie at `atMs` for the word just finished.
function raise(h: Horde, atMs: number): Zombie {
  const zombie = makeZombie(h.seed, h.zombies.length, atMs);
  h.zombies.push(zombie);
  h.word++;
  h.typed = "";
  return zombie;
}

const typingOpen = (h: Horde, atMs: number): boolean => !h.outcome && atMs >= 0 && atMs < GRAVE_HORDE_RULES.durationMs;

// The Necromancer typed a letter. "typo" = the typed text no longer matches
// the word (it has to be backspaced); "raise" = the word is done.
export function typeLetter(h: Horde, letter: string, atMs: number): "ok" | "typo" | "raise" | "ignored" {
  if (!typingOpen(h, atMs) || !/^[a-z]$/i.test(letter) || h.typed.length >= 16) return "ignored";
  h.typed += letter.toLowerCase();
  const word = currentWord(h);
  if (h.typed === word) {
    raise(h, atMs);
    return "raise";
  }
  return word.startsWith(h.typed) ? "ok" : "typo";
}

export function backspace(h: Horde): void {
  h.typed = h.typed.slice(0, -1);
}

// Online: the server is told a whole word was finished (`index`, the text).
export function finishWord(h: Horde, index: number, text: string, atMs: number): boolean {
  if (!typingOpen(h, atMs) || index !== h.word || text !== currentWord(h)) return false;
  raise(h, atMs);
  return true;
}

// Whether slash `s` cuts zombie `z`: long enough, through it, along its cut.
export function slashCuts(z: Zombie, s: Segment): boolean {
  const R = GRAVE_HORDE_RULES;
  return (
    Math.hypot(s.x1 - s.x0, s.y1 - s.y0) >= R.minSwipePx &&
    distanceToSegment(z.spot, s) <= R.hitRadiusPx &&
    angleBetween(segmentAngleDeg(s), dirAngleDeg(z.dir)) <= R.swipeToleranceDeg
  );
}

// The opponent slashed along `s` at `atMs`: parries the oldest fully visible
// zombie it cuts.
export function slash(h: Horde, s: Segment, atMs: number): Zombie | null {
  if (h.outcome) return null;
  const z = h.zombies.find((z) => !z.result && atMs >= promptOpensAt(z) && atMs <= attackLandsAt(z) && slashCuts(z, s));
  if (z) z.result = "parried";
  return z ?? null;
}

// Land every attack whose time has come. Returns the zombies that just hit.
export function settleAttacks(h: Horde, nowMs: number): Zombie[] {
  const hits: Zombie[] = [];
  if (h.outcome) return hits;
  for (const z of h.zombies) {
    if (z.result || attackLandsAt(z) > nowMs) continue;
    z.result = "hit";
    h.lives = Math.max(0, h.lives - 1);
    hits.push(z);
    if (h.lives === 0) {
      h.outcome = "overwhelmed";
      break;
    }
  }
  return hits;
}

// Over when the opponent is overwhelmed, or once typing time is up and every
// zombie has attacked.
export function isHordeOver(h: Horde, nowMs: number): boolean {
  if (h.outcome) return true;
  if (nowMs >= GRAVE_HORDE_RULES.durationMs && h.zombies.every((z) => z.result)) {
    h.outcome = "survived";
    return true;
  }
  return false;
}

// Zombies that can be cut at `nowMs`, oldest first.
export function openPrompts(h: Horde, nowMs: number): Zombie[] {
  return h.zombies.filter((z) => !z.result && nowMs >= promptOpensAt(z) && nowMs <= attackLandsAt(z));
}

// A slash that cuts zombie `z` (through its middle, along its cut), `skew`
// degrees off and `miss` px to the side -- for the CPU and for tests.
export function slashThrough(z: Zombie, skew = 0, miss = 0, length = 160): Segment {
  const a = ((dirAngleDeg(z.dir) + skew) * Math.PI) / 180;
  const cx = z.spot.x - Math.sin(a) * miss;
  const cy = z.spot.y + Math.cos(a) * miss;
  return { x0: cx - (Math.cos(a) * length) / 2, y0: cy - (Math.sin(a) * length) / 2, x1: cx + (Math.cos(a) * length) / 2, y1: cy + (Math.sin(a) * length) / 2 };
}

// --- CPU players -----------------------------------------------------------------------

export interface NecroBot {
  rand: () => number;
  nextMs: number;
  letterMin: number;
  letterMax: number;
  typo: number;
  pendingTypo: boolean; // typed a wrong letter, will backspace next
}

export function createNecroBot(rand: () => number = Math.random, letterMs?: [number, number], typo?: number): NecroBot {
  const R = GRAVE_HORDE_RULES;
  const [letterMin, letterMax] = letterMs ?? [R.cpuLetterMsMin, R.cpuLetterMsMax];
  return { rand, nextMs: R.cpuReadMsMin, letterMin, letterMax, typo: typo ?? R.cpuTypoChance, pendingTypo: false };
}

// Plays its next keystroke if it's due (a letter, or a backspace).
export function necroBotStep(bot: NecroBot, h: Horde, nowMs: number): "raise" | null {
  if (nowMs < bot.nextMs) return null;
  const R = GRAVE_HORDE_RULES;
  bot.nextMs = nowMs + bot.letterMin + bot.rand() * (bot.letterMax - bot.letterMin);
  if (bot.pendingTypo) {
    backspace(h);
    bot.pendingTypo = false;
    return null;
  }
  const word = currentWord(h);
  if (bot.rand() < bot.typo / word.length) {
    typeLetter(h, "x", nowMs);
    bot.pendingTypo = true;
    return null;
  }
  const r = typeLetter(h, word[h.typed.length]!, nowMs);
  if (r === "raise") {
    bot.nextMs += R.cpuReadMsMin + bot.rand() * (R.cpuReadMsMax - R.cpuReadMsMin);
    return "raise";
  }
  return null;
}

export interface KnightBot {
  rand: () => number;
  reactMin: number;
  reactMax: number;
  misread: number;
  plan: Map<number, { at: number; slash: Segment; retry: boolean }>; // per zombie id
}

export function createKnightBot(rand: () => number = Math.random, reactMs?: [number, number], misread?: number): KnightBot {
  const R = GRAVE_HORDE_RULES;
  const [reactMin, reactMax] = reactMs ?? [R.cpuReactMsMin, R.cpuReactMsMax];
  return { rand, reactMin, reactMax, misread: misread ?? R.cpuMisreadChance, plan: new Map() };
}

// Its slash, if one is due: it starts reacting when a zombie starts fading
// in, can't land a cut before it's fully visible, and sometimes slashes wrong
// first (then corrects).
export function knightBotSlash(bot: KnightBot, h: Horde, nowMs: number): Segment | null {
  for (const z of h.zombies) {
    if (z.result || bot.plan.has(z.id) || nowMs < fadeStartsAt(z)) continue;
    const wrong = bot.rand() < bot.misread;
    const react = bot.reactMin + bot.rand() * (bot.reactMax - bot.reactMin);
    const at = Math.max(promptOpensAt(z) + 30, fadeStartsAt(z) + react);
    const s = wrong ? slashThrough(z, 90, 0) : slashThrough(z, (bot.rand() - 0.5) * 30, (bot.rand() - 0.5) * 60);
    bot.plan.set(z.id, { at, slash: s, retry: wrong });
  }
  for (const [id, p] of bot.plan) {
    const z = h.zombies[id]!;
    if (z.result || nowMs < p.at) continue;
    bot.plan.set(id, p.retry ? { at: nowMs + 200 + bot.rand() * 150, slash: slashThrough(z), retry: false } : { ...p, at: Infinity });
    return p.slash;
  }
  return null;
}

// --- online -----------------------------------------------------------------------------

export interface HordeSnapshot {
  t: number; // ms into the horde, on the server
  word: number;
  lives: number;
  zombies: Array<[spawnMs: number, result: 0 | 1 | 2]>; // result: 0 coming, 1 parried, 2 hit
  outcome: GraveHordeOutcome | null;
}

export function hordeSnapshotOf(h: Horde, t: number): HordeSnapshot {
  return {
    t: Math.round(t),
    word: h.word,
    lives: h.lives,
    zombies: h.zombies.map((z) => [Math.round(z.spawnMs), z.result === "parried" ? 1 : z.result === "hit" ? 2 : 0]),
    outcome: h.outcome,
  };
}

export function applyHordeSnapshot(h: Horde, s: HordeSnapshot): void {
  h.word = s.word;
  h.lives = s.lives;
  h.outcome = s.outcome;
  h.zombies = s.zombies.map(([spawnMs, r], id) => ({
    ...makeZombie(h.seed, id, spawnMs),
    result: r === 1 ? "parried" : r === 2 ? "hit" : null,
  }));
}

export function isHordeSnapshot(value: unknown): value is HordeSnapshot {
  const s = value as HordeSnapshot | null;
  return (
    typeof s === "object" &&
    s !== null &&
    [s.t, s.word, s.lives].every((n) => typeof n === "number" && Number.isFinite(n)) &&
    Array.isArray(s.zombies) &&
    s.zombies.length <= 100 &&
    s.zombies.every((z) => Array.isArray(z) && z.length === 2 && z.every((n) => typeof n === "number")) &&
    (s.outcome === null || s.outcome === "survived" || s.outcome === "overwhelmed")
  );
}

// What each player sends: the Necromancer a finished word, the opponent a
// slash (its start and end, in the 1280x720 view) -- each with its own time
// (see BARRAGE_INPUT_WINDOW in shadowBarrage.ts).
export type HordeInput = { word: number; text: string; t: number } | { slash: [number, number, number, number]; t: number };

export function isHordeInput(value: unknown): value is HordeInput {
  const v = value as Record<string, unknown> | null;
  if (typeof v !== "object" || v === null || typeof v.t !== "number" || !Number.isFinite(v.t)) return false;
  if ("word" in v) return Number.isInteger(v.word) && typeof v.text === "string" && v.text.length <= 16;
  return Array.isArray(v.slash) && v.slash.length === 4 && v.slash.every((n) => typeof n === "number" && Number.isFinite(n));
}

export function segmentOf(slash: [number, number, number, number]): Segment {
  const [x0, y0, x1, y1] = slash;
  return { x0, y0, x1, y1 };
}

// The server lands attacks this much after their time, so a slash sent just
// before an attack lands still counts when it arrives.
export const HORDE_SETTLE_DELAY_MS = 200;
