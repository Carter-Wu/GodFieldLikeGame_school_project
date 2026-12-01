// Guardian's ultimate QTE, "Hold the Line": a guessing game over three
// rounds. Each round both players secretly pick a lane, HIGH or LOW, at the
// same time -- the Guardian where to raise the shield, the opponent's
// archers where to shoot. Then both picks are revealed: same lane = blocked,
// different lanes = the arrow lands. The arrows that landed over the three
// rounds set Unbreakable Bastion's multiplier (HOLD_THE_LINE_RULES.multipliers):
// none ×1.3, one ×1.1, two ×1.0, all three ×0.8.
//
// With two lanes each round is a true 50/50 guess, so neither side is
// favoured; the CPU picks at random (which can't be exploited). Online the
// server collects the picks and settles every round itself (server/BattleRoom.ts),
// so neither browser is trusted with the result.
//
// Timeline after the lead-in: round 1 pick (pickMs), round 1 reveal
// (revealMs), round 2 pick, ... The Phaser overlay is
// src/scenes/holdTheLineQte.ts.

const ROUNDS = 3;
const PICK_MS = 3000;
const REVEAL_MS = 1700;

export const HOLD_THE_LINE_RULES = {
  rounds: ROUNDS,
  lanes: 2, // 0 = high, 1 = low
  pickMs: PICK_MS, // to pick a lane each round (the last pick counts)
  revealMs: REVEAL_MS, // both picks shown, the arrow flies
  durationMs: ROUNDS * (PICK_MS + REVEAL_MS), // all three rounds
  leadInMs: 3000, // countdown with the "how to play" card before round 1
  graceMs: 1500, // online: slack for a pick sent right at the end of the window
  // By arrows landed: 0, 1, 2, 3.
  multipliers: [1.3, 1.1, 1.0, 0.8],
} as const;

export const LANE_NAMES = ["HIGH", "LOW"] as const;

// Named by how many arrows landed.
export type HoldTheLineOutcome = "held" | "grazed" | "cracked" | "broken";
export const HOLD_THE_LINE_OUTCOMES: readonly HoldTheLineOutcome[] = ["held", "grazed", "cracked", "broken"];

export function outcomeForHits(hits: number): HoldTheLineOutcome {
  return HOLD_THE_LINE_OUTCOMES[Math.min(HOLD_THE_LINE_OUTCOMES.length - 1, Math.max(0, hits))]!;
}

export function hitsForOutcome(outcome: HoldTheLineOutcome): number {
  return HOLD_THE_LINE_OUTCOMES.indexOf(outcome);
}

export function holdTheLineMultiplier(outcome: HoldTheLineOutcome): number {
  return HOLD_THE_LINE_RULES.multipliers[hitsForOutcome(outcome)] ?? 1;
}

// One settled round.
export interface LineRound {
  shield: number; // the Guardian's lane
  shot: number; // the archers' lane
  hit: boolean; // the arrow landed (different lanes)
}

export function isLane(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) < HOLD_THE_LINE_RULES.lanes;
}

export function randomLane(rand: () => number = Math.random): number {
  return Math.floor(rand() * HOLD_THE_LINE_RULES.lanes);
}

// Settle a round; a side that never picked gets a random lane.
export function settleRound(shield: number | null, shot: number | null, rand: () => number = Math.random): LineRound {
  const s = isLane(shield) ? shield : randomLane(rand);
  const a = isLane(shot) ? shot : randomLane(rand);
  return { shield: s, shot: a, hit: s !== a };
}

export function hitsIn(rounds: LineRound[]): number {
  return rounds.filter((r) => r.hit).length;
}

// Where the timeline is, `ms` after the lead-in ended: which round, which
// phase, and how long that phase has left.
export interface LinePhase {
  round: number; // 0-based; = rounds once it's done
  phase: "pick" | "reveal" | "done";
  msLeft: number;
  msIn: number; // time into this phase
}

export function linePhaseAt(ms: number): LinePhase {
  const R = HOLD_THE_LINE_RULES;
  const per = R.pickMs + R.revealMs;
  if (ms >= R.durationMs) return { round: R.rounds, phase: "done", msLeft: 0, msIn: ms - R.durationMs };
  const t = Math.max(0, ms);
  const round = Math.floor(t / per);
  const into = t - round * per;
  return into < R.pickMs
    ? { round, phase: "pick", msLeft: R.pickMs - into, msIn: into }
    : { round, phase: "reveal", msLeft: per - into, msIn: into - R.pickMs };
}

// When round `round`'s picks close, in ms after the lead-in.
export function pickClosesAt(round: number): number {
  const R = HOLD_THE_LINE_RULES;
  return round * (R.pickMs + R.revealMs) + R.pickMs;
}

// --- online --------------------------------------------------------------------------

// What the server sends both players each time a round settles.
export interface LineSnapshot {
  rounds: LineRound[];
}

export function isLineSnapshot(value: unknown): value is LineSnapshot {
  const s = value as LineSnapshot | null;
  return (
    typeof s === "object" &&
    s !== null &&
    Array.isArray(s.rounds) &&
    s.rounds.length <= HOLD_THE_LINE_RULES.rounds &&
    s.rounds.every((r) => isLane(r?.shield) && isLane(r?.shot) && typeof r.hit === "boolean")
  );
}

// A pick as sent to the server.
export interface LinePick {
  round: number;
  lane: number;
}

export function isLinePick(value: unknown): value is LinePick {
  const p = value as LinePick | null;
  return typeof p === "object" && p !== null && Number.isInteger(p.round) && isLane(p.lane);
}
