// Master Craftsman's ultimate QTE (Workshop Trials): the three puzzles in
// both tiers (src/model/workshopTrials.ts) and how the results scale
// Masterpiece's damage and ATK boost.

import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { findClassById, useLocalCatalog } from "../src/model/catalog.ts";
import {
  computeCurrentStats,
  createBattle,
  passAction,
  resolveRound,
  setRandomSource,
  ultimateAction,
  ultimateQteFor,
  ultimateQteMultiplier,
  ULTIMATE_QTE_KINDS,
  type Battle,
} from "../src/model/engine.ts";
import {
  answer,
  blueprintMatches,
  bottomTurnsWith,
  createTrials,
  createTrialsBot,
  currentPuzzle,
  gearsFit,
  isTrialsDone,
  isWorkshopInput,
  isWorkshopSnapshot,
  makeBlueprintPuzzle,
  makeGearPuzzle,
  makeSortPuzzle,
  parseWorkshopOutcome,
  puzzleDeadline,
  puzzleTimeMs,
  solutionOf,
  solvedCount,
  sortCorrect,
  sortStillRight,
  timeOut,
  trialsBotStep,
  workshopMultiplier,
  workshopOutcome,
  PUZZLE_ORDER,
  WORKSHOP_RULES,
} from "../src/model/workshopTrials.ts";
import { seededRandom } from "../src/model/lavaClimb.ts";

beforeAll(() => {
  useLocalCatalog();
});

afterEach(() => {
  setRandomSource(null);
});

// All non-empty subsets of 0..n-1.
const subsets = (n: number): number[][] =>
  Array.from({ length: (1 << n) - 1 }, (_, m) => [...Array(n).keys()].filter((i) => (m + 1) & (1 << i)));

describe("workshop trials: gear train", () => {
  it("every puzzle has exactly one way to fill the gap", () => {
    for (let seed = 1; seed <= 150; seed++) {
      for (const tier of ["easy", "hard"] as const) {
        const p = makeGearPuzzle(seed, tier);
        expect(p.tray).toHaveLength(tier === "easy" ? 3 : 5);
        expect(subsets(p.tray.length).filter((s) => gearsFit(p, s))).toHaveLength(1);
        expect(p.bottomTurns === null).toBe(tier === "easy");
      }
    }
  });

  it("sizes have to add up; hard ones need the right turn too", () => {
    const easy = { top: 40, bottom: 40, gap: 96, tray: [40, 56, 80], bottomTurns: null };
    expect(gearsFit(easy, [0, 1])).toBe(true);
    expect(gearsFit(easy, [2])).toBe(false);
    expect(gearsFit(easy, [0, 0, 1])).toBe(false); // the same gear twice
    expect(bottomTurnsWith(1)).toBe("cw");
    expect(bottomTurnsWith(2)).toBe("ccw");
    const hard = { top: 40, bottom: 40, gap: 96, tray: [40, 56, 24, 32, 80], bottomTurns: "cw" as const };
    expect(gearsFit(hard, [0, 1])).toBe(false); // fills it, but 2 gears turn it ↺
    expect(gearsFit(hard, [0, 2, 3])).toBe(true); // 96 with 3 gears: ↻
  });
});

describe("workshop trials: blueprint recall and size sort", () => {
  it("blueprints: easy 3x3 with 4 rivets, hard 4x4 with 6; recall must match exactly", () => {
    const easy = makeBlueprintPuzzle(5, "easy");
    const hard = makeBlueprintPuzzle(5, "hard");
    expect([easy.size, easy.rivets.length, hard.size, hard.rivets.length]).toEqual([3, 4, 4, 6]);
    expect(blueprintMatches(easy, [...easy.rivets].reverse())).toBe(true);
    expect(blueprintMatches(easy, easy.rivets.slice(1))).toBe(false);
    expect(blueprintMatches(easy, [...easy.rivets, 99])).toBe(false);
  });

  it("sort: smallest to largest; hard ones are more and closer together", () => {
    const easy = makeSortPuzzle(7, "easy");
    const hard = makeSortPuzzle(7, "hard");
    expect(easy.sizes).toHaveLength(4);
    expect(hard.sizes).toHaveLength(6);
    const gaps = (sizes: number[]): number => {
      const s = [...sizes].sort((a, b) => a - b);
      return Math.min(...s.slice(1).map((v, i) => v / s[i]!));
    };
    expect(gaps(hard.sizes)).toBeLessThan(gaps(easy.sizes));
    const right = [...easy.sizes.keys()].sort((a, b) => easy.sizes[a]! - easy.sizes[b]!);
    expect(sortCorrect(easy, right)).toBe(true);
    expect(sortCorrect(easy, [...right].reverse())).toBe(false);
    expect(sortStillRight(easy, right.slice(0, 2))).toBe(true);
    expect(sortStillRight(easy, [right[1]!])).toBe(false);
  });
});

describe("workshop trials: a run through the puzzles", () => {
  it("one try per puzzle, in order; a right answer counts, a wrong one doesn't", () => {
    const t = createTrials(3, "easy");
    expect(answer(t, 1, [], 100)).toBeNull(); // not the current puzzle
    expect(answer(t, 0, solutionOf(currentPuzzle(t)!), 1000)).toBe(true);
    expect(t.current).toBe(1);
    expect(t.startedMs).toBe(1000 + WORKSHOP_RULES.feedbackMs);
    expect(answer(t, 1, [], 4000)).toBe(false);
    expect(answer(t, 2, solutionOf(currentPuzzle(t)!), 6000)).toBe(true);
    expect(isTrialsDone(t)).toBe(true);
    expect(solvedCount(t)).toBe(2);
  });

  it("running out of time fails the puzzle and starts the next", () => {
    const t = createTrials(3, "hard");
    const limit = puzzleTimeMs(PUZZLE_ORDER[0]!, "hard");
    expect(timeOut(t, limit - 1)).toBe(false);
    expect(timeOut(t, limit + 1)).toBe(true);
    expect(t.results).toEqual([false]);
    expect(t.startedMs).toBe(limit + WORKSHOP_RULES.feedbackMs);
    expect(answer(t, 1, solutionOf(currentPuzzle(t)!), puzzleDeadline(t) + 5)).toBe(false); // too late
  });

  it("the hard side gets less time", () => {
    for (const kind of PUZZLE_ORDER) expect(puzzleTimeMs(kind, "hard")).toBeLessThan(puzzleTimeMs(kind, "easy"));
  });

  it("CPU solvers finish, and the easy side does better on average", () => {
    let easy = 0;
    let hard = 0;
    for (let seed = 1; seed <= 60; seed++) {
      for (const tier of ["easy", "hard"] as const) {
        const t = createTrials(seed, tier);
        const bot = createTrialsBot(seededRandom(seed * 3 + (tier === "easy" ? 0 : 1)));
        for (let ms = 0; !isTrialsDone(t); ms += 50) {
          timeOut(t, ms);
          const move = trialsBotStep(bot, t, ms);
          if (move) answer(t, move.puzzle, move.answer, ms);
        }
        if (tier === "easy") easy += solvedCount(t);
        else hard += solvedCount(t);
      }
    }
    expect(easy).toBeGreaterThan(hard);
  });
});

describe("workshop trials: Masterpiece", () => {
  const battle = (player: string, cpu: string): Battle => {
    const b = createBattle(findClassById(player), findClassById(cpu), { playerDeck: [], cpuDeck: [] });
    for (const f of [b.player, b.cpu]) f.ultimateMeter = f.classDef.ultimate.cost;
    return b;
  };
  const base = (): number => findClassById("craftsman").ultimate.damage ?? 0;

  it("1 + 0.1 per Craftsman puzzle - 0.1 per opponent puzzle", () => {
    expect(workshopMultiplier("c3o3")).toBe(1);
    expect(workshopMultiplier("c3o0")).toBe(1.3);
    expect(workshopMultiplier("c0o3")).toBe(0.7);
    expect(workshopMultiplier("c2o1")).toBe(1.1);
    expect(workshopOutcome(5, -1)).toBe("c3o0"); // clamped
    expect(parseWorkshopOutcome("c2o1")).toEqual({ craftsman: 2, opponent: 1 });
    expect(parseWorkshopOutcome("held")).toBeNull();
  });

  it("a Craftsman firing alone gets the QTE; online, the server settles it", () => {
    const b = battle("craftsman", "guardian");
    expect(ultimateQteFor(b, ultimateAction(b.player)!, passAction())).toEqual({ side: "player", kind: "workshop_trials" });
    expect(ULTIMATE_QTE_KINDS.workshop_trials.runner).toBe("server");
    expect(ultimateQteMultiplier({ kind: "workshop_trials", outcome: "c1o3" })).toBe(0.8);
  });

  it("the multiplier scales the damage and the ATK boost", () => {
    const cases: Array<["c3o0" | "c0o3" | "c3o3", number, number]> = [
      ["c3o0", Math.round(6 * 1.3), Math.round(4 * 1.3)],
      ["c0o3", Math.round(6 * 0.7), Math.round(4 * 0.7)],
      ["c3o3", 6, 4],
    ];
    for (const [outcome, damage, atk] of cases) {
      const b = battle("craftsman", "guardian");
      const hp = b.cpu.hp;
      const atkBefore = computeCurrentStats(b.player).atk;
      resolveRound(b, ultimateAction(b.player)!, passAction(), null, { side: "player", kind: "workshop_trials", outcome });
      expect(base()).toBe(6);
      expect(hp - b.cpu.hp).toBe(damage);
      expect(computeCurrentStats(b.player).atk - atkBefore).toBe(atk);
    }
  });
});

describe("workshop trials: online", () => {
  it("checks what comes over the wire", () => {
    expect(isWorkshopInput({ puzzle: 0, answer: [1, 2], t: 100 })).toBe(true);
    expect(isWorkshopInput({ puzzle: 0, answer: [1.5], t: 100 })).toBe(false);
    expect(isWorkshopInput({ puzzle: 0, answer: [1] })).toBe(false);
    expect(isWorkshopSnapshot({ t: 5, craftsman: [true], opponent: [], outcome: null })).toBe(true);
    expect(isWorkshopSnapshot({ t: 5, craftsman: [true], opponent: [], outcome: "c1o0" })).toBe(true);
    expect(isWorkshopSnapshot({ t: 5, craftsman: [1], opponent: [], outcome: null })).toBe(false);
  });
});
