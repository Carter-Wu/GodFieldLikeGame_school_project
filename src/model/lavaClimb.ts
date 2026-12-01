// Pyromancer's ultimate QTE, "Lava Climb": the Pyromancer mashes to make the
// lava rise faster while the opponent's knight climbs a tower of platforms
// to stay above it. If the lava catches the knight, Cataclysm hits harder
// (LAVA_CLIMB_RULES.caughtMultiplier); if the knight outlasts the timer, it
// hits softer (escapedMultiplier).
//
// This file is the whole game with no graphics: the platform layout (from a
// seed, so both online players see the same tower), the knight's physics,
// the lava, a CPU climber and a CPU masher. The Phaser overlay
// (src/scenes/lavaClimbQte.ts) draws it, and scripts/lava-climb-sim.ts plays
// it thousands of times to balance the numbers below.
//
// Units: pixels and seconds. Heights go UP from the ground (h = 0); the
// tower is LAVA_CLIMB_RULES.width wide. Platforms are one-way: the knight
// jumps up through them and lands on top.

export const LAVA_CLIMB_RULES = {
  durationMs: 7000, // how long the knight has to survive
  leadInMs: 3000, // countdown with the "how to play" card before it starts
  graceMs: 2000, // online: extra time the server waits for the result
  caughtMultiplier: 1.3, // the lava got the knight: the ultimate hits harder
  escapedMultiplier: 0.8, // the knight survived: the ultimate hits softer
  // Tower
  width: 400,
  platformGapMin: 64, // vertical distance between platforms
  platformGapMax: 84,
  platformWidthMin: 76,
  platformWidthMax: 116,
  platformShiftMax: 150, // max horizontal distance between neighbouring platform centers
  platformCount: 24,
  // Knight
  knightWidth: 22, // hitbox
  knightHeight: 30,
  runSpeed: 230,
  gravity: 1900,
  jumpSpeed: 660, // full jump (↑ held): ~115px high
  jumpCutSpeed: 300, // ↑ released while rising: upward speed is cut to this (short hop)
  maxFallSpeed: 900,
  coyoteMs: 90, // can still jump this long after walking off a platform
  jumpBufferMs: 110, // ↑ pressed this long before landing still jumps
  // Lava
  lavaStart: -75, // lava top when the climb starts (below the ground)
  // Speed (px/s) = base + extra * (1 - e^(-heat / heatScale)): every tap
  // adds 1 heat, which fades with heatDecay (s). Diminishing returns, so
  // mashing twice as fast doesn't make the lava twice as fast.
  lavaBaseSpeed: 38, // with no mashing
  lavaExtraSpeed: 90, // the most mashing can add
  lavaHeatScale: 2.2,
  lavaHeatDecay: 0.6,
  // CPU masher (vs CPU, when the CPU is the Pyromancer): taps per second
  cpuTapRateMin: 5.5,
  cpuTapRateMax: 8.5,
  // CPU climber (vs CPU, when you're the Pyromancer): its skill, 0..1
  cpuSkillMin: 0.5,
  cpuSkillMax: 0.8,
  maxTapRate: 25, // online: the server ignores taps faster than this
} as const;

export type LavaClimbOutcome = "caught" | "escaped";

export function lavaClimbMultiplier(outcome: LavaClimbOutcome): number {
  return outcome === "caught" ? LAVA_CLIMB_RULES.caughtMultiplier : LAVA_CLIMB_RULES.escapedMultiplier;
}

// --- seeded random ----------------------------------------------------------

// mulberry32: small, fast and the same on every machine.
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function randomSeed(): number {
  return Math.floor(Math.random() * 0xffffffff) >>> 0;
}

// --- the tower ----------------------------------------------------------------

export interface Platform {
  x: number; // center
  h: number; // top surface height
  w: number;
  ground?: boolean;
}

// The ground (full width) and then one platform per step up. Every gap is
// reachable: never higher than a full jump, never further sideways than the
// knight can run during one.
export function buildTower(seed: number): Platform[] {
  const R = LAVA_CLIMB_RULES;
  const rand = seededRandom(seed);
  const between = (lo: number, hi: number): number => lo + rand() * (hi - lo);
  const platforms: Platform[] = [{ x: R.width / 2, h: 0, w: R.width, ground: true }];
  let prevX = R.width / 2;
  let h = 0;
  for (let i = 0; i < R.platformCount; i++) {
    h += Math.round(between(R.platformGapMin, R.platformGapMax));
    const w = Math.round(between(R.platformWidthMin, R.platformWidthMax));
    const lo = Math.max(w / 2 + 6, prevX - R.platformShiftMax);
    const hi = Math.min(R.width - w / 2 - 6, prevX + R.platformShiftMax);
    // Keep each step at least a little sideways, so it's a climb, not a ladder.
    let x = between(lo, hi);
    for (let tries = 0; tries < 4 && Math.abs(x - prevX) < 50; tries++) x = between(lo, hi);
    x = Math.round(x);
    platforms.push({ x, h, w });
    prevX = x;
  }
  return platforms;
}

// --- the climb ------------------------------------------------------------------

export interface ClimbInput {
  left: boolean;
  right: boolean;
  jump: boolean; // ↑ held
}

export interface Knight {
  x: number; // center
  h: number; // feet
  vx: number;
  vy: number;
  onGround: boolean;
  facing: 1 | -1;
  sinceGroundMs: number; // for coyote time
  jumpBufferMs: number; // time left on a buffered jump press
  jumpWasHeld: boolean;
}

export interface LavaClimb {
  seed: number;
  platforms: Platform[];
  knight: Knight;
  lava: number; // lava top height
  heat: number; // from taps, fades (see lavaSpeed)
  taps: number; // taps applied so far
  elapsedMs: number;
  outcome: LavaClimbOutcome | null; // set once it's over
  best: number; // highest platform reached (feet height)
}

export function createLavaClimb(seed: number): LavaClimb {
  const R = LAVA_CLIMB_RULES;
  return {
    seed,
    platforms: buildTower(seed),
    knight: {
      x: R.width / 2,
      h: 0,
      vx: 0,
      vy: 0,
      onGround: true,
      facing: 1,
      sinceGroundMs: 0,
      jumpBufferMs: 0,
      jumpWasHeld: false,
    },
    lava: R.lavaStart,
    heat: 0,
    taps: 0,
    elapsedMs: 0,
    outcome: null,
    best: 0,
  };
}

export const STEP_MS = 1000 / 60;

// The lava's speed right now (px/s).
export function lavaSpeed(climb: LavaClimb): number {
  const R = LAVA_CLIMB_RULES;
  return R.lavaBaseSpeed + R.lavaExtraSpeed * (1 - Math.exp(-climb.heat / R.lavaHeatScale));
}

// Advance one fixed step (STEP_MS). `newTaps` = taps since the last step.
export function stepLavaClimb(climb: LavaClimb, input: ClimbInput, newTaps = 0): void {
  if (climb.outcome) return;
  const R = LAVA_CLIMB_RULES;
  const dt = STEP_MS / 1000;
  const k = climb.knight;

  // --- knight ---
  const dir = (input.right ? 1 : 0) - (input.left ? 1 : 0);
  k.vx = dir * R.runSpeed;
  if (dir !== 0) k.facing = dir > 0 ? 1 : -1;

  const pressed = input.jump && !k.jumpWasHeld;
  k.jumpWasHeld = input.jump;
  if (pressed) k.jumpBufferMs = R.jumpBufferMs;
  else k.jumpBufferMs = Math.max(0, k.jumpBufferMs - STEP_MS);

  if (k.onGround) k.sinceGroundMs = 0;
  else k.sinceGroundMs += STEP_MS;
  if (k.jumpBufferMs > 0 && (k.onGround || k.sinceGroundMs < R.coyoteMs) && k.vy <= 0) {
    k.vy = R.jumpSpeed;
    k.onGround = false;
    k.sinceGroundMs = R.coyoteMs; // no double jump off the coyote window
    k.jumpBufferMs = 0;
  }
  // Variable jump height: letting go of ↑ on the way up cuts the jump short.
  if (!input.jump && k.vy > R.jumpCutSpeed) k.vy = R.jumpCutSpeed;

  if (!k.onGround) k.vy = Math.max(-R.maxFallSpeed, k.vy - R.gravity * dt);

  const half = R.knightWidth / 2;
  k.x = Math.min(R.width - half, Math.max(half, k.x + k.vx * dt));
  const prevH = k.h;
  k.h += k.vy * dt;

  // Landing (one-way platforms: only while falling, crossing the top).
  if (k.vy <= 0) {
    for (const p of climb.platforms) {
      if (prevH >= p.h && k.h <= p.h && overlaps(k.x, half, p)) {
        k.h = p.h;
        k.vy = 0;
        k.onGround = true;
        break;
      }
    }
  }
  // Walked off the edge.
  if (k.onGround && !climb.platforms.some((p) => Math.abs(p.h - k.h) < 0.5 && overlaps(k.x, half, p))) {
    k.onGround = false;
  }
  if (k.onGround) climb.best = Math.max(climb.best, k.h);

  // --- lava ---
  climb.taps += newTaps;
  climb.heat += newTaps;
  climb.heat *= Math.exp(-dt / R.lavaHeatDecay);
  climb.lava += lavaSpeed(climb) * dt;

  climb.elapsedMs += STEP_MS;
  if (k.h < climb.lava) climb.outcome = "caught";
  else if (climb.elapsedMs >= R.durationMs - 0.5) climb.outcome = "escaped"; // (float steps)
}

function overlaps(x: number, half: number, p: Platform): boolean {
  // A little forgiveness: standing on the very edge still counts.
  return x + half * 0.6 > p.x - p.w / 2 && x - half * 0.6 < p.x + p.w / 2;
}

// --- CPU climber ------------------------------------------------------------------

// Plays the knight like a decent (not perfect) human: heads for the next
// platform up, hesitates a little before each jump, sometimes lets go of ↑
// too early (a short hop that may fall short), and sometimes overshoots.
export interface ClimberBot {
  skill: number; // 0..1: higher = fewer mistakes, quicker jumps
  rand: () => number;
  target: number; // index of the platform it's heading for
  standing: number; // index of the platform it's on (-1 = in the air)
  waitMs: number; // hesitation left before jumping
  holdMs: number; // how long it holds ↑ this jump (Infinity = full)
  heldMs: number;
  wasGround: boolean;
}

export function createClimberBot(skill: number, rand: () => number = Math.random): ClimberBot {
  return { skill, rand, target: 1, standing: 0, waitMs: 0, holdMs: Infinity, heldMs: 0, wasGround: true };
}

export function botInput(bot: ClimberBot, climb: LavaClimb): ClimbInput {
  const k = climb.knight;
  const platforms = climb.platforms;
  // Standing on something: aim for the first platform above it.
  if (k.onGround) {
    const standing = platforms.findIndex((p) => Math.abs(p.h - k.h) < 0.5 && Math.abs(p.x - k.x) <= p.w / 2 + 12);
    bot.standing = standing;
    const next = standing >= 0 ? standing + 1 : bot.target;
    if (!bot.wasGround || next !== bot.target) {
      bot.target = Math.min(next, platforms.length - 1);
      // A new hesitation and a new jump plan for each landing.
      const slow = 1 - bot.skill;
      bot.waitMs = 30 + bot.rand() * (60 + 300 * slow);
      bot.holdMs = bot.rand() < 0.04 + 0.22 * slow ? 90 + bot.rand() * 90 : Infinity;
      bot.heldMs = 0;
    }
  }
  bot.wasGround = k.onGround;
  const target = platforms[bot.target]!;
  const dx = target.x - k.x;
  const near = Math.abs(dx) < target.w / 2 + 26;
  let left = false;
  let right = false;
  // In the air: steer under the target (stop near its center, sloppier at low skill).
  const settle = 6 + (1 - bot.skill) * 18;
  if (Math.abs(dx) > settle) {
    left = dx < 0;
    right = dx > 0;
  }
  let jump = false;
  if (k.onGround) {
    // About to walk off the edge toward the target: jump from here instead.
    const on = platforms[bot.standing];
    const atEdge = !!on && !on.ground && Math.sign(dx) === Math.sign(k.x - on.x) && Math.abs(k.x - on.x) > on.w / 2 - 4;
    if (atEdge && bot.waitMs > 0) {
      left = false;
      right = false;
    }
    if (near || atEdge) {
      bot.waitMs -= STEP_MS;
      if (bot.waitMs <= 0) {
        jump = true;
        bot.heldMs = 0;
      }
    }
  } else if (k.vy > 0) {
    bot.heldMs += STEP_MS;
    jump = bot.heldMs < bot.holdMs;
  }
  return { left, right, jump };
}

// --- CPU masher ---------------------------------------------------------------------

// Taps at a steady-ish human rate: each gap between taps jitters around the
// average.
export interface TapperBot {
  rate: number; // taps per second
  nextMs: number; // when the next tap lands (climb time)
  rand: () => number;
}

export function createTapperBot(rand: () => number = Math.random, rate?: number): TapperBot {
  const R = LAVA_CLIMB_RULES;
  const r = rate ?? R.cpuTapRateMin + rand() * (R.cpuTapRateMax - R.cpuTapRateMin);
  return { rate: r, nextMs: (1000 / r) * rand(), rand };
}

// Taps that land before `untilMs` (climb time).
export function tapperTaps(bot: TapperBot, untilMs: number): number {
  let taps = 0;
  while (bot.nextMs <= untilMs) {
    taps++;
    bot.nextMs += (1000 / bot.rate) * (0.6 + bot.rand() * 0.8);
  }
  return taps;
}

// --- online relay ----------------------------------------------------------------

// What the climber's browser sends (through the server) so the Pyromancer
// sees the knight and the lava. Rounded to keep messages small.
export interface ClimbSnapshot {
  t: number; // elapsedMs
  x: number;
  h: number;
  vy: number;
  g: boolean; // on the ground
  f: 1 | -1; // facing
  m: boolean; // moving sideways
  lava: number;
  taps: number;
  outcome: LavaClimbOutcome | null;
}

export function snapshotOf(climb: LavaClimb): ClimbSnapshot {
  const k = climb.knight;
  return {
    t: Math.round(climb.elapsedMs),
    x: Math.round(k.x * 10) / 10,
    h: Math.round(k.h * 10) / 10,
    vy: Math.round(k.vy),
    g: k.onGround,
    f: k.facing,
    m: k.vx !== 0,
    lava: Math.round(climb.lava * 10) / 10,
    taps: climb.taps,
    outcome: climb.outcome,
  };
}

// The Pyromancer's view of an online climb: the climber's latest snapshot
// copied onto a local LavaClimb (same seed, so the platforms already match).
export function applySnapshot(climb: LavaClimb, s: ClimbSnapshot): void {
  const k = climb.knight;
  k.x = s.x;
  k.h = s.h;
  k.vy = s.vy;
  k.onGround = s.g;
  k.facing = s.f;
  k.vx = s.m ? s.f * LAVA_CLIMB_RULES.runSpeed : 0;
  climb.lava = s.lava;
  climb.elapsedMs = s.t;
  climb.outcome = s.outcome;
}

export function isClimbSnapshot(value: unknown): value is ClimbSnapshot {
  const s = value as ClimbSnapshot | null;
  return (
    typeof s === "object" &&
    s !== null &&
    [s.t, s.x, s.h, s.vy, s.lava, s.taps].every((n) => typeof n === "number" && Number.isFinite(n)) &&
    (s.outcome === null || s.outcome === "caught" || s.outcome === "escaped")
  );
}
