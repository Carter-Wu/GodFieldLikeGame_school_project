// Balance check for the Pyromancer's Lava Climb QTE (src/model/lavaClimb.ts):
// plays it many times with a CPU climber against a CPU masher at a few
// skill levels and tap rates, and prints how often the lava wins. The goal
// is about 50% for an average climber against an average masher (~7 taps/s).
//
//   npm run balance:lava            (default 2000 games per cell)
//   npm run balance:lava -- 5000
import {
  botInput,
  createClimberBot,
  createLavaClimb,
  createTapperBot,
  seededRandom,
  stepLavaClimb,
  tapperTaps,
  LAVA_CLIMB_RULES,
} from "../src/model/lavaClimb.ts";

const games = Number(process.argv[2] ?? 2000);
const skills = [0.3, 0.5, 0.7, 0.9];
const rates = [0, 3, 5, 7, 9, 12, 16];

function play(seed: number, skill: number, rate: number): { caught: boolean; height: number } {
  const rand = seededRandom(seed ^ 0x9e3779b9);
  const climb = createLavaClimb(seed);
  const bot = createClimberBot(skill, rand);
  const tapper = rate > 0 ? createTapperBot(rand, rate) : null;
  while (!climb.outcome) {
    const taps = tapper ? tapperTaps(tapper, climb.elapsedMs) : 0;
    stepLavaClimb(climb, botInput(bot, climb), taps);
  }
  return { caught: climb.outcome === "caught", height: climb.best };
}

console.log(`Lava Climb: ${games} games per cell, ${LAVA_CLIMB_RULES.durationMs / 1000}s. % caught by the lava (avg best height)\n`);
console.log(["skill | taps/s", ...rates.map(String)].map((s) => s.padStart(14)).join(""));
for (const skill of skills) {
  const cells = rates.map((rate) => {
    let caught = 0;
    let height = 0;
    for (let i = 0; i < games; i++) {
      const r = play(1000 + i * 7919, skill, rate);
      if (r.caught) caught++;
      height += r.height;
    }
    return `${((caught / games) * 100).toFixed(0)}% (${Math.round(height / games)})`;
  });
  console.log([String(skill), ...cells].map((s) => s.padStart(14)).join(""));
}
