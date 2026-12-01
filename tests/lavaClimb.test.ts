// Pyromancer's ultimate QTE (Lava Climb): the climb itself
// (src/model/lavaClimb.ts) and how its outcome scales Cataclysm in the engine.

import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { findClassById, useLocalCatalog } from "../src/model/catalog.ts";
import {
  createBattle,
  passAction,
  resolveRound,
  setRandomSource,
  ultimateAction,
  ultimateQteFor,
  type Battle,
} from "../src/model/engine.ts";
import {
  botInput,
  buildTower,
  createClimberBot,
  createLavaClimb,
  seededRandom,
  stepLavaClimb,
  LAVA_CLIMB_RULES,
} from "../src/model/lavaClimb.ts";
import { deserializeBattle, serializeBattle } from "../src/model/serialize.ts";

beforeAll(() => {
  useLocalCatalog();
});

afterEach(() => {
  setRandomSource(null);
});

const IDLE = { left: false, right: false, jump: false };

function battle(player: string, cpu: string): Battle {
  return createBattle(findClassById(player), findClassById(cpu), { playerDeck: [], cpuDeck: [] });
}

function charge(b: Battle): void {
  for (const f of [b.player, b.cpu]) f.ultimateMeter = f.classDef.ultimate.cost;
}

describe("lava climb: the tower", () => {
  it("is the same for the same seed and different for another", () => {
    expect(buildTower(42)).toEqual(buildTower(42));
    expect(buildTower(42)).not.toEqual(buildTower(43));
  });

  it("only has gaps a full jump can clear", () => {
    const R = LAVA_CLIMB_RULES;
    const jumpHeight = (R.jumpSpeed * R.jumpSpeed) / (2 * R.gravity);
    for (let seed = 1; seed < 200; seed++) {
      const tower = buildTower(seed);
      for (let i = 1; i < tower.length; i++) {
        const [a, b] = [tower[i - 1]!, tower[i]!];
        expect(b.h - a.h).toBeLessThan(jumpHeight - 10);
        expect(Math.abs(b.x - a.x)).toBeLessThanOrEqual(R.platformShiftMax);
        expect(b.x - b.w / 2).toBeGreaterThanOrEqual(0);
        expect(b.x + b.w / 2).toBeLessThanOrEqual(R.width);
      }
    }
  });
});

describe("lava climb: the climb", () => {
  it("a knight standing still is caught once the lava reaches the ground", () => {
    const climb = createLavaClimb(1);
    while (!climb.outcome) stepLavaClimb(climb, IDLE);
    expect(climb.outcome).toBe("caught");
    expect(climb.elapsedMs).toBeLessThan(LAVA_CLIMB_RULES.durationMs);
  });

  it("a decent climber outlasts lava nobody mashes (barring the odd fall)", () => {
    let escaped = 0;
    for (let seed = 1; seed <= 50; seed++) {
      const climb = createLavaClimb(seed);
      const bot = createClimberBot(0.7, seededRandom(seed));
      while (!climb.outcome) stepLavaClimb(climb, botInput(bot, climb));
      if (climb.outcome === "escaped") {
        escaped++;
        expect(climb.best).toBeGreaterThan(300);
      }
    }
    expect(escaped).toBeGreaterThanOrEqual(45);
  });

  it("mashing makes the lava rise faster, with diminishing returns", () => {
    const riseAfter = (tapsPerStep: number): number => {
      const climb = createLavaClimb(7);
      for (let i = 0; i < 60; i++) stepLavaClimb(climb, { ...IDLE, jump: i % 2 === 0 }, tapsPerStep);
      return climb.lava - LAVA_CLIMB_RULES.lavaStart;
    };
    const none = riseAfter(0);
    const some = riseAfter(0.15); // ~9 taps/s
    const lots = riseAfter(0.3);
    expect(some).toBeGreaterThan(none);
    expect(lots).toBeGreaterThan(some);
    expect(lots - some).toBeLessThan(some - none);
  });

  it("holding ↑ jumps higher than a tap", () => {
    const apex = (holdSteps: number): number => {
      const climb = createLavaClimb(3);
      let top = 0;
      for (let i = 0; i < 50; i++) {
        stepLavaClimb(climb, { ...IDLE, jump: i < holdSteps });
        top = Math.max(top, climb.knight.h);
      }
      return top;
    };
    expect(apex(40)).toBeGreaterThan(apex(2) + 40);
  });
});

describe("lava climb: Cataclysm's damage", () => {
  const base = (): number => findClassById("pyromancer").ultimate.damage ?? 0;

  it("a Pyromancer firing alone gets the Lava Climb (and only a class with a QTE gets one)", () => {
    const b = battle("pyromancer", "guardian");
    charge(b);
    expect(ultimateQteFor(b, ultimateAction(b.player)!, passAction())).toEqual({ side: "player", kind: "lava_climb" });
    expect(ultimateQteFor(b, passAction(), ultimateAction(b.cpu)!)).toEqual({ side: "cpu", kind: "hold_the_line" }); // the Guardian's own
    // Every class has one now; a class that isn't in ULTIMATE_QTES gets none.
    const plain = { ...findClassById("craftsman"), id: "test_plain_class" };
    const noQte = createBattle(findClassById("pyromancer"), plain, { playerDeck: [], cpuDeck: [] });
    charge(noQte);
    expect(ultimateQteFor(noQte, passAction(), ultimateAction(noQte.cpu)!)).toBeNull();
    expect(ultimateQteFor(b, ultimateAction(b.player)!, ultimateAction(b.cpu)!)).toBeNull(); // a clash instead
    expect(ultimateQteFor(b, passAction(), passAction())).toBeNull();
    const mirror = battle("guardian", "pyromancer");
    charge(mirror);
    expect(ultimateQteFor(mirror, passAction(), ultimateAction(mirror.cpu)!)).toEqual({ side: "cpu", kind: "lava_climb" });
  });

  it("caught: x1.3, rounded", () => {
    const b = battle("pyromancer", "guardian");
    charge(b);
    const hp = b.cpu.hp;
    resolveRound(b, ultimateAction(b.player)!, passAction(), null, { side: "player", kind: "lava_climb", outcome: "caught" });
    expect(hp - b.cpu.hp).toBe(Math.round(base() * 1.3));
    expect(b.player.lastTurn?.ultimateQte).toEqual({ kind: "lava_climb", outcome: "caught", multiplier: 1.3 });
  });

  it("escaped: x0.8, on the second slot too", () => {
    const b = battle("guardian", "pyromancer");
    charge(b);
    const hp = b.player.hp;
    resolveRound(b, passAction(), ultimateAction(b.cpu)!, null, { side: "cpu", kind: "lava_climb", outcome: "escaped" });
    expect(hp - b.player.hp).toBe(Math.round(base() * 0.8));
    expect(b.cpu.lastTurn?.ultimateQte?.outcome).toBe("escaped");
    // The record survives the trip to the browser.
    expect(deserializeBattle(serializeBattle(b)).cpu.lastTurn?.ultimateQte?.multiplier).toBe(0.8);
  });

  it("no outcome, or one for the wrong side, leaves the damage as it is", () => {
    const b = battle("pyromancer", "guardian");
    charge(b);
    let hp = b.cpu.hp;
    resolveRound(b, ultimateAction(b.player)!, passAction());
    expect(hp - b.cpu.hp).toBe(base());
    expect(b.player.lastTurn?.ultimateQte ?? null).toBeNull();

    const c = battle("pyromancer", "guardian");
    charge(c);
    hp = c.cpu.hp;
    resolveRound(c, ultimateAction(c.player)!, passAction(), null, { side: "cpu", kind: "lava_climb", outcome: "caught" });
    expect(hp - c.cpu.hp).toBe(base());
  });
});
