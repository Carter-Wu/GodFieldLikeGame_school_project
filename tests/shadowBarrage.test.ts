// Black Mage's ultimate QTE (Shadow Barrage): combos, spheres and their
// targets (src/model/shadowBarrage.ts), and how the share of spheres that hit
// scales Eclipse.

import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { findClassById, useLocalCatalog } from "../src/model/catalog.ts";
import {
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
  applyBarrageSnapshot,
  barrageOutcome,
  barrageSnapshotOf,
  clickTarget,
  comboAt,
  createBarrage,
  createMageBot,
  createShieldBot,
  currentCombo,
  hitShare,
  isBarrageInput,
  isBarrageOver,
  isBarrageSnapshot,
  mageBotKey,
  outcomeForShare,
  pressKey,
  settleSpheres,
  shieldBotClick,
  targetsFor,
  BARRAGE_TOTAL_MS,
  SHADOW_BARRAGE_RULES,
  type Barrage,
  type ShadowBarrageOutcome,
} from "../src/model/shadowBarrage.ts";
import { seededRandom } from "../src/model/lavaClimb.ts";

beforeAll(() => {
  useLocalCatalog();
});

afterEach(() => {
  setRandomSource(null);
});

const R = SHADOW_BARRAGE_RULES;

// Press the next right key at `t`.
function castAt(b: Barrage, t: number): void {
  expect(pressKey(b, currentCombo(b)[b.pos]!, t)).toBe("cast");
}

describe("shadow barrage: combos and casting", () => {
  it("combos come from the seed: 4 arrow keys, never three of one in a row", () => {
    expect(comboAt(9, 0)).toEqual(comboAt(9, 0));
    expect([0, 1, 2, 3].map((i) => comboAt(9, i).join(""))).not.toEqual([0, 1, 2, 3].map((i) => comboAt(10, i).join("")));
    for (let i = 0; i < 200; i++) {
      const c = comboAt(1, i);
      expect(c).toHaveLength(R.comboLength);
      expect(c.every((k) => k >= 0 && k < 4)).toBe(true);
      expect(c[0] === c[1] && c[1] === c[2]).toBe(false);
      expect(c[1] === c[2] && c[2] === c[3]).toBe(false);
    }
  });

  it("each right key casts a sphere; a finished combo moves on to the next", () => {
    const b = createBarrage(4);
    for (let i = 0; i < R.comboLength; i++) castAt(b, 100 + i * 200);
    expect(b.spheres).toHaveLength(4);
    expect(b.combo).toBe(1);
    expect(b.pos).toBe(0);
  });

  it("a wrong key restarts the combo and casts nothing", () => {
    const b = createBarrage(4);
    castAt(b, 100);
    castAt(b, 300);
    const wrong = (currentCombo(b)[b.pos]! + 1) % 4;
    expect(pressKey(b, wrong, 500)).toBe("wrong");
    expect(b.pos).toBe(0);
    expect(b.combo).toBe(0);
    expect(b.spheres).toHaveLength(2);
    expect(b.mistakes).toBe(1);
  });

  it("ignores keys too close together, before the start or after casting time", () => {
    const b = createBarrage(4);
    castAt(b, 100);
    expect(pressKey(b, currentCombo(b)[b.pos]!, 100 + R.minCastGapMs - 1)).toBe("ignored");
    expect(pressKey(b, currentCombo(b)[b.pos]!, -5)).toBe("ignored");
    expect(pressKey(b, currentCombo(b)[b.pos]!, R.durationMs)).toBe("ignored");
  });
});

describe("shadow barrage: blocking", () => {
  it("both targets clicked before it lands = blocked; one, or none = hit", () => {
    const b = createBarrage(2);
    castAt(b, 0); // sphere 0: both
    castAt(b, 200); // sphere 1: one
    castAt(b, 400); // sphere 2: none
    clickTarget(b, 0, 0, 300);
    clickTarget(b, 0, 1, 600);
    clickTarget(b, 1, 1, 500);
    settleSpheres(b, 400 + R.sphereTravelMs);
    expect(b.spheres.map((s) => s.result)).toEqual(["blocked", "hit", "hit"]);
    expect(hitShare(b)).toBeCloseTo(2 / 3);
  });

  it("a click after the sphere landed doesn't count, nor a second click on one target", () => {
    const b = createBarrage(2);
    castAt(b, 0);
    expect(clickTarget(b, 0, 0, R.sphereTravelMs + 1)).toBe(false);
    expect(clickTarget(b, 0, 0, 10)).toBe(true);
    expect(clickTarget(b, 0, 0, 20)).toBe(false);
    expect(clickTarget(b, 5, 0, 20)).toBe(false); // no such sphere
  });

  it("spheres only land when their time comes; over once casting ends and all have landed", () => {
    const b = createBarrage(2);
    castAt(b, R.durationMs - 100);
    expect(settleSpheres(b, R.durationMs)).toHaveLength(0);
    expect(isBarrageOver(b, R.durationMs)).toBe(false);
    settleSpheres(b, R.durationMs - 100 + R.sphereTravelMs);
    expect(isBarrageOver(b, BARRAGE_TOTAL_MS)).toBe(true);
  });

  it("targets come from the seed, inside the area and apart", () => {
    for (let id = 0; id < 100; id++) {
      const [a, c] = targetsFor(3, id);
      expect(targetsFor(3, id)).toEqual([a, c]);
      for (const p of [a, c]) {
        expect(p.x).toBeGreaterThan(0);
        expect(p.x).toBeLessThan(1);
        expect(p.y).toBeGreaterThan(0);
        expect(p.y).toBeLessThan(1);
      }
    }
  });

  it("the share of spheres that hit picks the tier", () => {
    const expected: Array<[number, ShadowBarrageOutcome]> = [
      [0, "warded"],
      [0.49, "warded"],
      [0.5, "strained"],
      [0.67, "strained"],
      [0.68, "pierced"],
      [0.81, "pierced"],
      [0.82, "shattered"],
      [1, "shattered"],
    ];
    for (const [share, outcome] of expected) expect(outcomeForShare(share)).toBe(outcome);
    expect(barrageOutcome(createBarrage(1))).toBe("warded"); // nothing cast
  });

  it("CPU against CPU at the same level lands in the middle tiers", () => {
    const counts = new Map<string, number>();
    for (let seed = 1; seed <= 60; seed++) {
      const rand = seededRandom(seed);
      const b = createBarrage(seed);
      const mage = createMageBot(rand);
      const shield = createShieldBot(rand);
      for (let t = 0; !isBarrageOver(b, t); t += 10) {
        const k = mageBotKey(mage, b, t);
        if (k !== null) pressKey(b, k, t);
        const c = shieldBotClick(shield, b, t);
        if (c) clickTarget(b, c.id, c.which, t);
        settleSpheres(b, t);
      }
      const o = barrageOutcome(b);
      counts.set(o, (counts.get(o) ?? 0) + 1);
    }
    expect((counts.get("strained") ?? 0) + (counts.get("pierced") ?? 0)).toBeGreaterThan(40);
  });
});

describe("shadow barrage: online", () => {
  it("snapshots carry the barrage across the wire", () => {
    const b = createBarrage(6);
    castAt(b, 0);
    castAt(b, 200);
    clickTarget(b, 0, 1, 300);
    settleSpheres(b, R.sphereTravelMs);
    const snap = JSON.parse(JSON.stringify(barrageSnapshotOf(b, 1234)));
    expect(isBarrageSnapshot(snap)).toBe(true);
    const copy = createBarrage(6);
    applyBarrageSnapshot(copy, snap);
    expect(copy.pos).toBe(b.pos);
    expect(copy.spheres.map((s) => [s.clicked, s.result])).toEqual(b.spheres.map((s) => [s.clicked, s.result]));
    expect(isBarrageSnapshot({ ...snap, spheres: [[1, 2]] })).toBe(false);
  });

  it("checks inputs", () => {
    expect(isBarrageInput({ key: 2, t: 100 })).toBe(true);
    expect(isBarrageInput({ key: 4, t: 100 })).toBe(false);
    expect(isBarrageInput({ key: 1 })).toBe(false);
    expect(isBarrageInput({ sphere: 3, which: 1, t: 50 })).toBe(true);
    expect(isBarrageInput({ sphere: 3, which: 2, t: 50 })).toBe(false);
  });
});

describe("shadow barrage: Eclipse's damage", () => {
  const base = (): number => findClassById("black_mage").ultimate.damage ?? 0;
  const battle = (player: string, cpu: string): Battle => {
    const b = createBattle(findClassById(player), findClassById(cpu), { playerDeck: [], cpuDeck: [] });
    for (const f of [b.player, b.cpu]) f.ultimateMeter = f.classDef.ultimate.cost;
    return b;
  };

  it("a Black Mage firing alone gets the QTE; online, the server settles it", () => {
    const b = battle("black_mage", "necromancer");
    expect(ultimateQteFor(b, ultimateAction(b.player)!, passAction())).toEqual({ side: "player", kind: "shadow_barrage" });
    expect(ULTIMATE_QTE_KINDS.shadow_barrage.runner).toBe("server");
  });

  it("each tier scales the damage; the heal stays the same", () => {
    for (const tier of R.tiers) {
      expect(ultimateQteMultiplier({ kind: "shadow_barrage", outcome: tier.outcome })).toBe(tier.multiplier);
      const b = battle("black_mage", "necromancer");
      b.player.hp = b.player.maxHp - 10;
      const hp = b.cpu.hp;
      const mine = b.player.hp;
      resolveRound(b, ultimateAction(b.player)!, passAction(), null, { side: "player", kind: "shadow_barrage", outcome: tier.outcome });
      expect(hp - b.cpu.hp).toBe(Math.round(base() * tier.multiplier));
      expect(b.player.hp - mine).toBe(8);
    }
  });
});
