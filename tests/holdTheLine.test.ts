// Guardian's ultimate QTE (Hold the Line): three rounds of simultaneous
// lane picks (src/model/holdTheLine.ts) and how the arrows that land scale
// Unbreakable Bastion.

import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { findClassById, useLocalCatalog } from "../src/model/catalog.ts";
import {
  createBattle,
  isQteOutcome,
  passAction,
  resolveRound,
  runnerFavoredOutcome,
  setRandomSource,
  ultimateAction,
  ultimateQteFor,
  ultimateQteMultiplier,
  ULTIMATE_QTE_KINDS,
  type Battle,
} from "../src/model/engine.ts";
import {
  hitsIn,
  isLinePick,
  isLineSnapshot,
  linePhaseAt,
  outcomeForHits,
  pickClosesAt,
  settleRound,
  HOLD_THE_LINE_RULES,
  type HoldTheLineOutcome,
} from "../src/model/holdTheLine.ts";
import { seededRandom } from "../src/model/lavaClimb.ts";

beforeAll(() => {
  useLocalCatalog();
});

afterEach(() => {
  setRandomSource(null);
});

const R = HOLD_THE_LINE_RULES;

describe("hold the line: the rounds", () => {
  it("same lane blocks, different lanes land", () => {
    expect(settleRound(0, 0)).toEqual({ shield: 0, shot: 0, hit: false });
    expect(settleRound(1, 1).hit).toBe(false);
    expect(settleRound(0, 1)).toEqual({ shield: 0, shot: 1, hit: true });
    expect(settleRound(1, 0).hit).toBe(true);
  });

  it("a side that never picked gets a random lane", () => {
    const lanes = new Set<number>();
    const rand = seededRandom(3);
    for (let i = 0; i < 40; i++) {
      const round = settleRound(null, 0, rand);
      lanes.add(round.shield);
      expect(round.shot).toBe(0);
    }
    expect([...lanes].sort()).toEqual([0, 1]);
    expect(settleRound(5, 0, () => 0).shield).toBe(0); // a bad lane counts as no pick
  });

  it("the arrows that land set the outcome", () => {
    const outcomes: HoldTheLineOutcome[] = ["held", "grazed", "cracked", "broken"];
    for (let hits = 0; hits <= 3; hits++) {
      const rounds = Array.from({ length: 3 }, (_, i) => settleRound(0, i < hits ? 1 : 0));
      expect(hitsIn(rounds)).toBe(hits);
      expect(outcomeForHits(hits)).toBe(outcomes[hits]);
    }
  });

  it("random picks on both sides are an even guess", () => {
    const rand = seededRandom(11);
    let hits = 0;
    const n = 4000;
    for (let i = 0; i < n; i++) if (settleRound(null, null, rand).hit) hits++;
    expect(hits / n).toBeGreaterThan(0.45);
    expect(hits / n).toBeLessThan(0.55);
  });

  it("the timeline: pick, reveal, three times over", () => {
    expect(linePhaseAt(0)).toMatchObject({ round: 0, phase: "pick", msLeft: R.pickMs });
    expect(linePhaseAt(R.pickMs - 1)).toMatchObject({ round: 0, phase: "pick" });
    expect(linePhaseAt(R.pickMs)).toMatchObject({ round: 0, phase: "reveal" });
    expect(linePhaseAt(R.pickMs + R.revealMs)).toMatchObject({ round: 1, phase: "pick" });
    expect(linePhaseAt(R.durationMs)).toMatchObject({ round: 3, phase: "done" });
    expect(pickClosesAt(2)).toBe(2 * (R.pickMs + R.revealMs) + R.pickMs);
    expect(R.durationMs).toBe(R.rounds * (R.pickMs + R.revealMs));
  });

  it("checks what comes over the wire", () => {
    expect(isLinePick({ round: 1, lane: 0 })).toBe(true);
    expect(isLinePick({ round: 1, lane: 2 })).toBe(false);
    expect(isLinePick({ round: "1", lane: 0 })).toBe(false);
    expect(isLineSnapshot(JSON.parse(JSON.stringify({ rounds: [settleRound(0, 1)] })))).toBe(true);
    expect(isLineSnapshot({ rounds: [{ shield: 0, shot: 3, hit: true }] })).toBe(false);
    expect(isLineSnapshot({ rounds: Array.from({ length: 4 }, () => settleRound(0, 0)) })).toBe(false);
  });
});

describe("hold the line: Unbreakable Bastion's damage", () => {
  const base = (): number => findClassById("guardian").ultimate.damage ?? 0;
  const battle = (player: string, cpu: string): Battle => {
    const b = createBattle(findClassById(player), findClassById(cpu), { playerDeck: [], cpuDeck: [] });
    for (const f of [b.player, b.cpu]) f.ultimateMeter = f.classDef.ultimate.cost;
    return b;
  };

  it("a Guardian firing alone gets the QTE; online, the server settles it", () => {
    const b = battle("guardian", "black_mage");
    expect(ultimateQteFor(b, ultimateAction(b.player)!, passAction())).toEqual({ side: "player", kind: "hold_the_line" });
    expect(ULTIMATE_QTE_KINDS.hold_the_line.runner).toBe("server");
    expect(runnerFavoredOutcome("hold_the_line")).toBeNull();
    expect(runnerFavoredOutcome("lava_climb")).toBe("escaped");
    expect(isQteOutcome("hold_the_line", "grazed")).toBe(true);
    expect(isQteOutcome("hold_the_line", "caught")).toBe(false);
  });

  it("0 / 1 / 2 / 3 arrows through: x1.3 / x1.1 / x1.0 / x0.8", () => {
    const expected: Array<[HoldTheLineOutcome, number]> = [
      ["held", 1.3],
      ["grazed", 1.1],
      ["cracked", 1.0],
      ["broken", 0.8],
    ];
    for (const [outcome, multiplier] of expected) {
      expect(ultimateQteMultiplier({ kind: "hold_the_line", outcome })).toBe(multiplier);
      const b = battle("guardian", "black_mage");
      const hp = b.cpu.hp;
      resolveRound(b, ultimateAction(b.player)!, passAction(), null, { side: "player", kind: "hold_the_line", outcome });
      expect(hp - b.cpu.hp).toBe(Math.round(base() * multiplier));
      expect(b.player.lastTurn?.ultimateQte).toEqual({ kind: "hold_the_line", outcome, multiplier });
    }
  });

  it("works on the second slot, and another kind's outcome is ignored", () => {
    const b = battle("black_mage", "guardian");
    let hp = b.player.hp;
    resolveRound(b, passAction(), ultimateAction(b.cpu)!, null, { side: "cpu", kind: "hold_the_line", outcome: "grazed" });
    expect(hp - b.player.hp).toBe(Math.round(base() * 1.1));

    const c = battle("guardian", "black_mage");
    hp = c.cpu.hp;
    resolveRound(c, ultimateAction(c.player)!, passAction(), null, { side: "player", kind: "hold_the_line", outcome: "caught" });
    expect(hp - c.cpu.hp).toBe(base());
    expect(c.player.lastTurn?.ultimateQte ?? null).toBeNull();
  });
});
