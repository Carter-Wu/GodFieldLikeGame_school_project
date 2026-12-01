// Balance check for the Necromancer's Grave Horde QTE (src/model/graveHorde.ts):
// CPU Necromancers typing at a few speeds against CPU opponents parrying with
// a few reaction times, printing how often the opponent is overwhelmed. The
// goal is about 50% for an average typist against an average parrier.
//
//   npm run balance:horde            (default 1000 games per cell)
//   npm run balance:horde -- 3000
import { seededRandom } from "../src/model/lavaClimb.ts";
import {
  createHorde,
  createKnightBot,
  createNecroBot,
  isHordeOver,
  knightBotSlash,
  necroBotStep,
  settleAttacks,
  slash,
} from "../src/model/graveHorde.ts";

const games = Number(process.argv[2] ?? 1000);
const necros: Array<{ label: string; letter: [number, number] }> = [
  { label: "slow (~30 wpm)", letter: [220, 340] },
  { label: "avg (~50 wpm)", letter: [110, 190] },
  { label: "fast (~70 wpm)", letter: [80, 130] },
];
const knights: Array<{ label: string; react: [number, number]; misread: number }> = [
  // Reaction, from a zombie starting to fade in: spotting it, reading the
  // cut, moving there and dragging through it.
  { label: "slow", react: [750, 1300], misread: 0.15 },
  { label: "avg", react: [650, 1150], misread: 0.1 },
  { label: "sharp", react: [550, 950], misread: 0.06 },
];

function play(seed: number, letter: [number, number], react: [number, number], misread: number) {
  const rand = seededRandom(seed);
  const h = createHorde(seed);
  const necro = createNecroBot(rand, letter);
  const knight = createKnightBot(rand, react, misread);
  for (let t = 0; !isHordeOver(h, t); t += 10) {
    necroBotStep(necro, h, t);
    const cut = knightBotSlash(knight, h, t);
    if (cut) slash(h, cut, t);
    settleAttacks(h, t);
  }
  return { overwhelmed: h.outcome === "overwhelmed", zombies: h.zombies.length };
}

console.log(`Grave Horde: ${games} games per cell. % overwhelmed (avg zombies)\n`);
console.log(["necro | knight", ...knights.map((k) => k.label)].map((s) => s.padEnd(20)).join(""));
for (const n of necros) {
  const cells = knights.map((k) => {
    let over = 0;
    let zombies = 0;
    for (let i = 0; i < games; i++) {
      const r = play(1000 + i * 7919, n.letter, k.react, k.misread);
      if (r.overwhelmed) over++;
      zombies += r.zombies;
    }
    return `${Math.round((over / games) * 100)}% (${(zombies / games).toFixed(1)})`;
  });
  console.log([n.label, ...cells].map((s) => s.padEnd(20)).join(""));
}
