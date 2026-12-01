// Balance check for the Black Mage's Shadow Barrage QTE (src/model/shadowBarrage.ts):
// CPU Black Mages typing at a few speeds against CPU shields clicking at a few
// speeds, printing the average share of spheres that hit and how often each
// tier comes up. The tiers (SHADOW_BARRAGE_RULES.tiers) should put an average
// matchup in the middle.
//
//   npm run balance:barrage            (default 1000 games per cell)
//   npm run balance:barrage -- 3000
import { seededRandom } from "../src/model/lavaClimb.ts";
import {
  barrageOutcome,
  clickTarget,
  createBarrage,
  createMageBot,
  createShieldBot,
  hitShare,
  isBarrageOver,
  mageBotKey,
  pressKey,
  settleSpheres,
  shieldBotClick,
  SHADOW_BARRAGE_OUTCOMES,
} from "../src/model/shadowBarrage.ts";

const games = Number(process.argv[2] ?? 1000);
// Black Mage: ms per key (min, max), mistake chance.
const mages: Array<{ label: string; key: [number, number]; mistake: number }> = [
  { label: "slow 2/s", key: [400, 600], mistake: 0.1 },
  { label: "avg 3.3/s", key: [230, 380], mistake: 0.06 },
  { label: "fast 4.5/s", key: [180, 260], mistake: 0.04 },
];
// Shield: ms per click (min, max).
const shields: Array<{ label: string; click: [number, number] }> = [
  { label: "slow 2/s", click: [420, 620] },
  { label: "avg 2.4/s", click: [300, 520] },
  { label: "fast 3.3/s", click: [240, 360] },
];

function play(seed: number, key: [number, number], mistake: number, click: [number, number]) {
  const rand = seededRandom(seed);
  const b = createBarrage(seed);
  const mage = createMageBot(rand, key, mistake);
  const shield = createShieldBot(rand, click);
  for (let t = 0; !isBarrageOver(b, t); t += 10) {
    const k = mageBotKey(mage, b, t);
    if (k !== null) pressKey(b, k, t);
    const c = shieldBotClick(shield, b, t);
    if (c) clickTarget(b, c.id, c.which, t);
    settleSpheres(b, t);
  }
  return { share: hitShare(b), outcome: barrageOutcome(b), spheres: b.spheres.length };
}

console.log(`Shadow Barrage: ${games} games per cell. avg % hit (spheres) [${SHADOW_BARRAGE_OUTCOMES.join(" / ")} %]\n`);
console.log(["mage | shield", ...shields.map((s) => s.label)].map((s) => s.padEnd(34)).join(""));
for (const m of mages) {
  const cells = shields.map((s) => {
    let share = 0;
    let spheres = 0;
    const counts = new Map<string, number>();
    for (let i = 0; i < games; i++) {
      const r = play(1000 + i * 7919, m.key, m.mistake, s.click);
      share += r.share;
      spheres += r.spheres;
      counts.set(r.outcome, (counts.get(r.outcome) ?? 0) + 1);
    }
    const dist = SHADOW_BARRAGE_OUTCOMES.map((o) => Math.round(((counts.get(o) ?? 0) / games) * 100)).join("/");
    return `${Math.round((share / games) * 100)}% (${Math.round(spheres / games)}) [${dist}]`;
  });
  console.log([m.label, ...cells].map((s) => s.padEnd(34)).join(""));
}
