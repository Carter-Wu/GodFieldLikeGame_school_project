// Necromancer's ultimate QTE (Grave Horde): words, zombies and slashes
// (src/model/graveHorde.ts), and how the outcome changes Army of the Dead.

import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { findClassById, useLocalCatalog } from "../src/model/catalog.ts";
import {
  createBattle,
  passAction,
  resolveRound,
  setRandomSource,
  ultimateAction,
  ultimateQteFor,
  ULTIMATE_QTE_KINDS,
  type Battle,
} from "../src/model/engine.ts";
import {
  angleBetween,
  applyHordeSnapshot,
  attackLandsAt,
  backspace,
  createHorde,
  createKnightBot,
  createNecroBot,
  currentWord,
  distanceToSegment,
  fadeStartsAt,
  finishWord,
  hordeSnapshotOf,
  isHordeInput,
  isHordeOver,
  isHordeSnapshot,
  knightBotSlash,
  necroBotStep,
  promptOpensAt,
  settleAttacks,
  slash,
  slashCuts,
  slashDirFor,
  slashThrough,
  typeLetter,
  zombieSpotFor,
  wordAt,
  GRAVE_HORDE_RULES,
  HORDE_WORDS,
  type Horde,
} from "../src/model/graveHorde.ts";
import { seededRandom } from "../src/model/lavaClimb.ts";

beforeAll(() => {
  useLocalCatalog();
});

afterEach(() => {
  setRandomSource(null);
});

const R = GRAVE_HORDE_RULES;

// Type the current word in full at `t`; returns the zombie's id.
function raiseAt(h: Horde, t: number): number {
  for (const ch of currentWord(h)) typeLetter(h, ch, t);
  return h.zombies.length - 1;
}

describe("grave horde: typing", () => {
  it("words come from the seed, from the list, never the same twice running", () => {
    expect(wordAt(5, 3)).toBe(wordAt(5, 3));
    for (let i = 1; i < 200; i++) {
      expect(HORDE_WORDS).toContain(wordAt(5, i));
      expect(wordAt(5, i)).not.toBe(wordAt(5, i - 1));
    }
  });

  it("spelling a word raises a zombie and moves to the next word", () => {
    const h = createHorde(1);
    const first = currentWord(h);
    for (const ch of first.slice(0, -1)) expect(typeLetter(h, ch, 100)).toBe("ok");
    expect(typeLetter(h, first.slice(-1).toUpperCase(), 200)).toBe("raise");
    expect(h.zombies).toHaveLength(1);
    expect(h.zombies[0]!.spawnMs).toBe(200);
    expect(h.word).toBe(1);
    expect(h.typed).toBe("");
  });

  it("a typo stays until it's backspaced", () => {
    const h = createHorde(1);
    const word = currentWord(h);
    typeLetter(h, word[0]!, 0);
    expect(typeLetter(h, "q" === word[1] ? "z" : "q", 10)).toBe("typo");
    for (const ch of word.slice(1)) typeLetter(h, ch, 20);
    expect(h.zombies).toHaveLength(0);
    for (let i = 0; i < word.length; i++) backspace(h);
    expect(h.typed).toBe(word[0]);
    for (const ch of word.slice(1)) typeLetter(h, ch, 30);
    expect(h.zombies).toHaveLength(1);
  });

  it("no typing outside the typing time; the server checks whole words", () => {
    const h = createHorde(1);
    expect(typeLetter(h, currentWord(h)[0]!, R.durationMs)).toBe("ignored");
    expect(finishWord(h, 0, "nope", 100)).toBe(false);
    expect(finishWord(h, 1, wordAt(1, 1), 100)).toBe(false); // not the current word
    expect(finishWord(h, 0, wordAt(1, 0), 100)).toBe(true);
    expect(h.zombies).toHaveLength(1);
  });
});

describe("grave horde: parrying", () => {
  it("slash directions vary, never the same twice running", () => {
    const dirs = new Set<number>();
    for (let id = 0; id < 100; id++) {
      dirs.add(slashDirFor(2, id));
      if (id > 0) expect(slashDirFor(2, id)).not.toBe(slashDirFor(2, id - 1));
    }
    expect(dirs.size).toBe(8);
  });

  it("zombies appear inside the area, away from the two before", () => {
    for (let id = 0; id < 60; id++) {
      const p = zombieSpotFor(9, id);
      expect(zombieSpotFor(9, id)).toEqual(p);
      expect(p.x).toBeGreaterThanOrEqual(R.area.x0);
      expect(p.x).toBeLessThanOrEqual(R.area.x1);
      expect(p.y).toBeGreaterThanOrEqual(R.area.y0);
      expect(p.y).toBeLessThanOrEqual(R.area.y1);
    }
    let apart = 0;
    for (let id = 1; id < 60; id++) if (Math.hypot(zombieSpotFor(9, id).x - zombieSpotFor(9, id - 1).x, zombieSpotFor(9, id).y - zombieSpotFor(9, id - 1).y) > 260) apart++;
    expect(apart).toBeGreaterThan(50);
  });

  it("it fades in first; only once it's fully visible can it be cut", () => {
    const h = createHorde(3);
    const z = h.zombies[raiseAt(h, 0)]!;
    expect(promptOpensAt(z) - fadeStartsAt(z)).toBe(R.fadeMs);
    expect(slash(h, slashThrough(z), promptOpensAt(z) - 10)).toBeNull(); // still fading in
    expect(slash(h, slashThrough(z), promptOpensAt(z) + 100)).toBe(z);
    expect(z.result).toBe("parried");
  });

  it("the slash has to go through the zombie, along its cut", () => {
    const h = createHorde(3);
    const z = h.zombies[raiseAt(h, 0)]!;
    expect(slashCuts(z, slashThrough(z))).toBe(true);
    expect(slashCuts(z, slashThrough(z, R.swipeToleranceDeg - 2))).toBe(true); // close enough
    expect(slashCuts(z, slashThrough(z, 90))).toBe(false); // the wrong way
    expect(slashCuts(z, slashThrough(z, 180))).toBe(false); // backwards
    expect(slashCuts(z, slashThrough(z, 0, R.hitRadiusPx - 5))).toBe(true); // a bit off-centre
    expect(slashCuts(z, slashThrough(z, 0, R.hitRadiusPx + 20))).toBe(false); // missed it
    expect(slashCuts(z, slashThrough(z, 0, 0, R.minSwipePx - 10))).toBe(false); // too short
    expect(distanceToSegment({ x: 0, y: 10 }, { x0: -5, y0: 0, x1: 5, y1: 0 })).toBe(10);
  });

  it("an attack nobody parried lands and costs a life", () => {
    const h = createHorde(3);
    const id = raiseAt(h, 0);
    settleAttacks(h, attackLandsAt(h.zombies[id]!) - 1);
    expect(h.lives).toBe(R.lives);
    settleAttacks(h, attackLandsAt(h.zombies[id]!));
    expect(h.zombies[id]!.result).toBe("hit");
    expect(h.lives).toBe(R.lives - 1);
    expect(slash(h, slashThrough(h.zombies[id]!), attackLandsAt(h.zombies[id]!) + 10)).toBeNull();
  });

  it(`${R.lives} hits = overwhelmed, right away`, () => {
    const h = createHorde(4);
    for (let i = 0; i < R.lives; i++) raiseAt(h, i * 500);
    settleAttacks(h, attackLandsAt(h.zombies[R.lives - 1]!));
    expect(h.outcome).toBe("overwhelmed");
    expect(isHordeOver(h, 0)).toBe(true);
  });

  it("survived once typing is over and every zombie has been dealt with", () => {
    const h = createHorde(4);
    const id = raiseAt(h, 1000);
    expect(isHordeOver(h, R.durationMs)).toBe(false);
    slash(h, slashThrough(h.zombies[id]!), promptOpensAt(h.zombies[id]!) + 50);
    expect(isHordeOver(h, R.durationMs)).toBe(true);
    expect(h.outcome).toBe("survived");
  });

  it("angles wrap around", () => {
    expect(angleBetween(350, 10)).toBe(20);
    expect(angleBetween(-170, 170)).toBe(20);
    expect(angleBetween(90, 270)).toBe(180);
  });

  it("CPU against CPU at the same level goes both ways", () => {
    let overwhelmed = 0;
    for (let seed = 1; seed <= 80; seed++) {
      const rand = seededRandom(seed);
      const h = createHorde(seed);
      const necro = createNecroBot(rand);
      const knight = createKnightBot(rand);
      for (let t = 0; !isHordeOver(h, t); t += 10) {
        necroBotStep(necro, h, t);
        const cut = knightBotSlash(knight, h, t);
        if (cut) slash(h, cut, t);
        settleAttacks(h, t);
      }
      if (h.outcome === "overwhelmed") overwhelmed++;
    }
    expect(overwhelmed).toBeGreaterThan(15);
    expect(overwhelmed).toBeLessThan(65);
  });
});

describe("grave horde: online", () => {
  it("snapshots carry the horde across the wire", () => {
    const h = createHorde(8);
    raiseAt(h, 0);
    raiseAt(h, 900);
    slash(h, slashThrough(h.zombies[0]!), promptOpensAt(h.zombies[0]!) + 10);
    const snap = JSON.parse(JSON.stringify(hordeSnapshotOf(h, 2000)));
    expect(isHordeSnapshot(snap)).toBe(true);
    const copy = createHorde(8);
    applyHordeSnapshot(copy, snap);
    expect(copy.word).toBe(2);
    expect(copy.zombies.map((z) => [z.dir, z.spot, z.result])).toEqual(h.zombies.map((z) => [z.dir, z.spot, z.result]));
    expect(isHordeSnapshot({ ...snap, outcome: "held" })).toBe(false);
  });

  it("checks inputs", () => {
    expect(isHordeInput({ word: 0, text: "grave", t: 10 })).toBe(true);
    expect(isHordeInput({ word: 0, text: "x".repeat(40), t: 10 })).toBe(false);
    expect(isHordeInput({ slash: [100, 200, 300, 250], t: 10 })).toBe(true);
    expect(isHordeInput({ slash: [100, 200, 300], t: 10 })).toBe(false);
    expect(isHordeInput({ angle: 45, t: 10 })).toBe(false);
  });
});

describe("grave horde: Army of the Dead", () => {
  const battle = (player: string, cpu: string): Battle => {
    const b = createBattle(findClassById(player), findClassById(cpu), { playerDeck: [], cpuDeck: [] });
    for (const f of [b.player, b.cpu]) f.ultimateMeter = f.classDef.ultimate.cost;
    return b;
  };
  const base = (): number => findClassById("necromancer").ultimate.damage ?? 0;

  it("a Necromancer firing alone gets the QTE; online, the server settles it", () => {
    const b = battle("necromancer", "guardian");
    expect(ultimateQteFor(b, ultimateAction(b.player)!, passAction())).toEqual({ side: "player", kind: "grave_horde" });
    expect(ULTIMATE_QTE_KINDS.grave_horde.runner).toBe("server");
  });

  it("survived: as usual, 2 Skeletons", () => {
    const b = battle("necromancer", "guardian");
    const hp = b.cpu.hp;
    resolveRound(b, ultimateAction(b.player)!, passAction(), null, { side: "player", kind: "grave_horde", outcome: "survived" });
    expect(hp - b.cpu.hp).toBe(base());
    expect(b.player.field).toHaveLength(2);
    expect(b.player.lastTurn?.ultimateQte).toEqual({ kind: "grave_horde", outcome: "survived", multiplier: 1 });
  });

  it("overwhelmed: 3 Skeletons and +2 damage", () => {
    const b = battle("guardian", "necromancer");
    const hp = b.player.hp;
    resolveRound(b, passAction(), ultimateAction(b.cpu)!, null, { side: "cpu", kind: "grave_horde", outcome: "overwhelmed" });
    expect(hp - b.player.hp).toBe(base() + 2);
    expect(b.cpu.field).toHaveLength(3);
    expect(b.cpu.field.every((m) => m.name === b.cpu.field[0]!.name)).toBe(true);
    expect(b.cpu.lastTurn?.ultimateQte?.bonus).toEqual({ damage: 2, summons: 1 });
  });
});
