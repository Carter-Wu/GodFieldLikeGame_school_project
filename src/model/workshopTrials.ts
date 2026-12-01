// Master Craftsman's ultimate QTE, "Workshop Trials": both players solve the
// same three puzzles -- Gear Train, Blueprint Recall, Size Sort -- at the same
// time, each at their own pace with a timer per puzzle and one try each. The
// opponent's are harder (bigger, trickier, less time). Masterpiece's
// multiplier is 1 + 0.1 per puzzle the Craftsman solved - 0.1 per puzzle the
// opponent solved (x0.7 .. x1.3); it scales both its damage and its ATK boost.
//
// The puzzles:
// - Gear Train: a top and a bottom gear with a gap between them (its size
//   shown, "Ø 120"); pick the gears from the tray whose sizes add up to the
//   gap. Hard: 5 gears in the tray, and the bottom gear has to turn a given
//   way -- meshing gears alternate, so how many you use matters too.
// - Blueprint Recall: rivets on a grid flash for a moment; click the same
//   cells from memory. Hard: a bigger grid, more rivets, a shorter look.
// - Size Sort: click the parts from smallest to largest (a wrong click ends
//   it). Hard: more parts, closer in size.
//
// Deterministic from the seed, so the server can check answers online
// (server/BattleRoom.ts). The overlay is src/scenes/workshopTrialsQte.ts.

import { seededRandom } from "./lavaClimb.ts";

export type PuzzleKind = "gears" | "blueprint" | "sort";
export type Tier = "easy" | "hard";
export const PUZZLE_ORDER: readonly PuzzleKind[] = ["gears", "blueprint", "sort"];

export const WORKSHOP_RULES = {
  leadInMs: 3000,
  graceMs: 1500,
  step: 0.1, // multiplier per puzzle solved
  feedbackMs: 800, // the ✔ / ✘ after each puzzle; the next one's timer starts after it
  // Time per puzzle (Blueprint Recall: the look, then the time to answer).
  time: {
    easy: { gears: 8500, blueprintLook: 2000, blueprint: 5500, sort: 6500 },
    hard: { gears: 7500, blueprintLook: 1300, blueprint: 5000, sort: 5500 },
  },
  // CPU players: how often they get a puzzle right, and how much of its
  // time they take (a fraction, min..max).
  cpu: {
    easy: { solve: 0.75, timeMin: 0.35, timeMax: 0.8 },
    hard: { solve: 0.55, timeMin: 0.45, timeMax: 0.9 },
  },
} as const;

// A puzzle's full time limit (Blueprint Recall includes the look).
export function puzzleTimeMs(kind: PuzzleKind, tier: Tier): number {
  const t = WORKSHOP_RULES.time[tier];
  return kind === "blueprint" ? t.blueprintLook + t.blueprint : t[kind];
}

// The longest one side can take: every puzzle to its limit (with the
// feedback pause after each).
export function sideTotalMs(tier: Tier): number {
  return PUZZLE_ORDER.reduce((sum, k) => sum + puzzleTimeMs(k, tier) + WORKSHOP_RULES.feedbackMs, 0);
}

// The longest the QTE can run: the slower side's total (the Craftsman's, with
// its longer timers).
export const WORKSHOP_TOTAL_MS = Math.max(sideTotalMs("easy"), sideTotalMs("hard"));

// --- outcomes: "c{solved by the Craftsman}o{solved by the opponent}" -------------------

export type WorkshopOutcome = `c${0 | 1 | 2 | 3}o${0 | 1 | 2 | 3}`;

export function workshopOutcome(craftsman: number, opponent: number): WorkshopOutcome {
  const c = Math.max(0, Math.min(3, Math.round(craftsman))) as 0 | 1 | 2 | 3;
  const o = Math.max(0, Math.min(3, Math.round(opponent))) as 0 | 1 | 2 | 3;
  return `c${c}o${o}`;
}

export function parseWorkshopOutcome(outcome: string): { craftsman: number; opponent: number } | null {
  const m = /^c([0-3])o([0-3])$/.exec(outcome);
  return m ? { craftsman: Number(m[1]), opponent: Number(m[2]) } : null;
}

export function workshopMultiplier(outcome: string): number {
  const p = parseWorkshopOutcome(outcome);
  return p ? Math.round((1 + WORKSHOP_RULES.step * (p.craftsman - p.opponent)) * 10) / 10 : 1;
}

export const WORKSHOP_OUTCOMES: WorkshopOutcome[] = [0, 1, 2, 3].flatMap((c) => [0, 1, 2, 3].map((o) => workshopOutcome(c, o)));

// --- the puzzles --------------------------------------------------------------------------

// Each side gets its own puzzles: the same seed, a different salt per tier.
function rng(seed: number, tier: Tier, kind: PuzzleKind): () => number {
  const salt = (tier === "easy" ? 0x1234567 : 0x7654321) ^ (kind === "gears" ? 0x11 : kind === "blueprint" ? 0x2222 : 0x333333);
  return seededRandom((seed ^ salt) >>> 0);
}

const pick = <T>(rand: () => number, list: readonly T[]): T => list[Math.floor(rand() * list.length)]!;

// Gear Train -----------------------------------------------------------------------------------

export interface GearPuzzle {
  top: number; // top gear's size (diameter)
  bottom: number;
  gap: number; // the gap the chosen gears have to fill (sum of their diameters)
  tray: number[]; // the gears to choose from (diameters)
  // Hard: the top gear turns clockwise; the bottom one has to turn this way.
  bottomTurns: "cw" | "ccw" | null;
}

const GEAR_SIZES = [24, 32, 40, 48, 56, 64, 72, 80];

// All non-empty subsets of 0..n-1, as index lists.
function subsets(n: number): number[][] {
  const out: number[][] = [];
  for (let mask = 1; mask < 1 << n; mask++) out.push([...Array(n).keys()].filter((i) => mask & (1 << i)));
  return out;
}

// How the bottom gear turns with `count` gears between it and a clockwise top
// gear: each meshing gear turns the other way.
export function bottomTurnsWith(count: number): "cw" | "ccw" {
  return count % 2 === 0 ? "ccw" : "cw";
}

export function gearsFit(p: GearPuzzle, chosen: number[]): boolean {
  const unique = [...new Set(chosen)].filter((i) => Number.isInteger(i) && i >= 0 && i < p.tray.length);
  if (unique.length === 0 || unique.length !== chosen.length) return false;
  const sum = unique.reduce((s, i) => s + p.tray[i]!, 0);
  return sum === p.gap && (p.bottomTurns === null || bottomTurnsWith(unique.length) === p.bottomTurns);
}

export function makeGearPuzzle(seed: number, tier: Tier): GearPuzzle {
  const rand = rng(seed, tier, "gears");
  const traySize = tier === "easy" ? 3 : 5;
  for (let attempt = 0; attempt < 200; attempt++) {
    const tray = Array.from({ length: traySize }, () => pick(rand, GEAR_SIZES));
    const all = subsets(traySize);
    const wanted = tier === "easy" ? all.filter((s) => s.length <= 2) : all.filter((s) => s.length >= 2 && s.length <= 3);
    const answer = pick(rand, wanted);
    const gap = answer.reduce((s, i) => s + tray[i]!, 0);
    const bottomTurns = tier === "hard" ? bottomTurnsWith(answer.length) : null;
    const puzzle: GearPuzzle = { top: pick(rand, GEAR_SIZES), bottom: pick(rand, GEAR_SIZES), gap, tray, bottomTurns };
    // Exactly one way to solve it.
    if (all.filter((s) => gearsFit(puzzle, s)).length === 1) return puzzle;
  }
  // Practically unreachable; a fixed puzzle with one answer.
  return { top: 40, bottom: 40, gap: 120, tray: [40, 56, 80], bottomTurns: null };
}

// Blueprint Recall -----------------------------------------------------------------------------

export interface BlueprintPuzzle {
  size: number; // grid is size x size
  rivets: number[]; // cell indexes, sorted
}

export function makeBlueprintPuzzle(seed: number, tier: Tier): BlueprintPuzzle {
  const rand = rng(seed, tier, "blueprint");
  const size = tier === "easy" ? 3 : 4;
  const count = tier === "easy" ? 4 : 6;
  const cells = [...Array(size * size).keys()];
  for (let i = cells.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [cells[i], cells[j]] = [cells[j]!, cells[i]!];
  }
  return { size, rivets: cells.slice(0, count).sort((a, b) => a - b) };
}

export function blueprintMatches(p: BlueprintPuzzle, chosen: number[]): boolean {
  const set = [...new Set(chosen)].sort((a, b) => a - b);
  return set.length === p.rivets.length && set.every((c, i) => c === p.rivets[i]);
}

// Size Sort ------------------------------------------------------------------------------------

export interface SortPuzzle {
  sizes: number[]; // the parts as laid out (relative sizes, all different)
}

export function makeSortPuzzle(seed: number, tier: Tier): SortPuzzle {
  const rand = rng(seed, tier, "sort");
  const count = tier === "easy" ? 4 : 6;
  const step = tier === "easy" ? 0.22 : 0.08; // the smallest difference between two sizes
  const sizes: number[] = [];
  let s = 1;
  for (let i = 0; i < count; i++) {
    sizes.push(Math.round(s * 100) / 100);
    s *= 1 + step + rand() * step;
  }
  for (let i = sizes.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [sizes[i], sizes[j]] = [sizes[j]!, sizes[i]!];
  }
  return { sizes };
}

// `order` = the parts' indexes in the order they were clicked.
export function sortCorrect(p: SortPuzzle, order: number[]): boolean {
  if (order.length !== p.sizes.length || new Set(order).size !== order.length) return false;
  return order.every((i, k) => k === 0 || p.sizes[i]! > p.sizes[order[k - 1]!]!);
}

// Whether the clicks so far are still in order (a wrong click ends it).
export function sortStillRight(p: SortPuzzle, order: number[]): boolean {
  const sorted = [...p.sizes.keys()].sort((a, b) => p.sizes[a]! - p.sizes[b]!);
  return order.every((i, k) => i === sorted[k]);
}

// Any puzzle -----------------------------------------------------------------------------------

export type Puzzle = { kind: "gears"; p: GearPuzzle } | { kind: "blueprint"; p: BlueprintPuzzle } | { kind: "sort"; p: SortPuzzle };

export function makePuzzle(seed: number, tier: Tier, kind: PuzzleKind): Puzzle {
  if (kind === "gears") return { kind, p: makeGearPuzzle(seed, tier) };
  if (kind === "blueprint") return { kind, p: makeBlueprintPuzzle(seed, tier) };
  return { kind, p: makeSortPuzzle(seed, tier) };
}

// An answer: chosen tray gears, chosen cells, or click order -- all index lists.
export function checkAnswer(puzzle: Puzzle, answer: number[]): boolean {
  if (puzzle.kind === "gears") return gearsFit(puzzle.p, answer);
  if (puzzle.kind === "blueprint") return blueprintMatches(puzzle.p, answer);
  return sortCorrect(puzzle.p, answer);
}

// One side's run through the three puzzles.
export interface Trials {
  seed: number;
  tier: Tier;
  current: number; // index into PUZZLE_ORDER; 3 = done
  startedMs: number; // when the current puzzle started (ms into the QTE)
  results: boolean[]; // per puzzle finished: solved?
}

export function createTrials(seed: number, tier: Tier): Trials {
  return { seed, tier, current: 0, startedMs: 0, results: [] };
}

export function currentPuzzle(t: Trials): Puzzle | null {
  const kind = PUZZLE_ORDER[t.current];
  return kind ? makePuzzle(t.seed, t.tier, kind) : null;
}

export function puzzleDeadline(t: Trials): number {
  const kind = PUZZLE_ORDER[t.current];
  return kind ? t.startedMs + puzzleTimeMs(kind, t.tier) : Infinity;
}

// Answer the current puzzle at `atMs` (one try). Too late = failed.
export function answer(t: Trials, puzzle: number, given: number[], atMs: number): boolean | null {
  if (puzzle !== t.current || t.current >= PUZZLE_ORDER.length) return null;
  const p = currentPuzzle(t)!;
  const deadline = puzzleDeadline(t);
  const ok = atMs >= t.startedMs && atMs <= deadline && checkAnswer(p, given);
  t.results.push(ok);
  t.current++;
  t.startedMs = Math.min(Math.max(atMs, t.startedMs), deadline) + WORKSHOP_RULES.feedbackMs;
  return ok;
}

// A puzzle whose time ran out fails; the next one starts then.
export function timeOut(t: Trials, nowMs: number): boolean {
  let changed = false;
  while (t.current < PUZZLE_ORDER.length && nowMs > puzzleDeadline(t)) {
    const deadline = puzzleDeadline(t);
    t.results.push(false);
    t.current++;
    t.startedMs = deadline + WORKSHOP_RULES.feedbackMs;
    changed = true;
  }
  return changed;
}

export const solvedCount = (t: Trials): number => t.results.filter(Boolean).length;
export const isTrialsDone = (t: Trials): boolean => t.current >= PUZZLE_ORDER.length;

// --- CPU players ----------------------------------------------------------------------------------

export interface TrialsBot {
  rand: () => number;
  dueMs: number | null; // when it answers the current puzzle
  forPuzzle: number;
}

export function createTrialsBot(rand: () => number = Math.random): TrialsBot {
  return { rand, dueMs: null, forPuzzle: -1 };
}

// Its answer, when due: right with the tier's chance, else a wrong one.
export function trialsBotStep(bot: TrialsBot, t: Trials, nowMs: number): { puzzle: number; answer: number[] } | null {
  if (isTrialsDone(t)) return null;
  const cfg = WORKSHOP_RULES.cpu[t.tier];
  const kind = PUZZLE_ORDER[t.current]!;
  if (bot.forPuzzle !== t.current) {
    bot.forPuzzle = t.current;
    bot.dueMs = t.startedMs + puzzleTimeMs(kind, t.tier) * (cfg.timeMin + bot.rand() * (cfg.timeMax - cfg.timeMin));
  }
  if (bot.dueMs === null || nowMs < bot.dueMs) return null;
  bot.dueMs = null;
  const puzzle = currentPuzzle(t)!;
  return { puzzle: t.current, answer: bot.rand() < cfg.solve ? solutionOf(puzzle) : wrongAnswerOf(puzzle) };
}

export function solutionOf(puzzle: Puzzle): number[] {
  if (puzzle.kind === "gears") return subsets(puzzle.p.tray.length).find((s) => gearsFit(puzzle.p, s)) ?? [];
  if (puzzle.kind === "blueprint") return [...puzzle.p.rivets];
  const p = puzzle.p;
  return [...p.sizes.keys()].sort((a, b) => p.sizes[a]! - p.sizes[b]!);
}

function wrongAnswerOf(puzzle: Puzzle): number[] {
  const right = solutionOf(puzzle);
  if (puzzle.kind === "sort") return right.length > 1 ? [right[1]!, right[0]!, ...right.slice(2)] : right;
  if (puzzle.kind === "blueprint") return right.slice(1);
  return subsets(puzzle.p.tray.length).find((s) => !gearsFit(puzzle.p, s)) ?? [];
}

// --- online ----------------------------------------------------------------------------------------

// What the server sends both players whenever a result comes in.
export interface WorkshopSnapshot {
  t: number;
  craftsman: boolean[]; // results so far
  opponent: boolean[];
  outcome: WorkshopOutcome | null;
}

export function isWorkshopSnapshot(value: unknown): value is WorkshopSnapshot {
  const s = value as WorkshopSnapshot | null;
  const results = (r: unknown): boolean => Array.isArray(r) && r.length <= 3 && r.every((x) => typeof x === "boolean");
  return (
    typeof s === "object" &&
    s !== null &&
    typeof s.t === "number" &&
    results(s.craftsman) &&
    results(s.opponent) &&
    (s.outcome === null || (typeof s.outcome === "string" && parseWorkshopOutcome(s.outcome) !== null))
  );
}

// What a player sends: their answer to a puzzle, with their own time.
export interface WorkshopInput {
  puzzle: number;
  answer: number[];
  t: number;
}

export function isWorkshopInput(value: unknown): value is WorkshopInput {
  const v = value as WorkshopInput | null;
  return (
    typeof v === "object" &&
    v !== null &&
    Number.isInteger(v.puzzle) &&
    typeof v.t === "number" &&
    Number.isFinite(v.t) &&
    Array.isArray(v.answer) &&
    v.answer.length <= 16 &&
    v.answer.every((n) => Number.isInteger(n))
  );
}
