// Pieces shared by the class ultimate QTE overlays (lavaClimbQte.ts,
// holdTheLineQte.ts): touch detection and on-screen pads, an ember burst,
// and the pixel-art sprites (the knight, the archer), drawn from character
// grids into canvas textures so there are no image files to load.

import Phaser from "phaser";
import { TEXT, UI_COLORS } from "./theme.ts";
import { text } from "./ultimateClash.ts";

export const QTE_DEPTH = 980; // same layer as the clash overlay
export const QTE_GOLD = 0xe0c060;
export const QTE_RED = 0xff5a4f;
export const QTE_BLUE = 0x6aa8ff;
export const QTE_SEND_EVERY_MS = 66; // online relay rate (~15/s)

// --- the "how to play" card shown during the countdown ------------------------------

export interface IntroKey {
  cap: string; // what's on the key: "↑", "SPACE", "HIGH" ...
  label?: string; // what it does, under the key
}

export interface QteIntroOptions {
  title: string; // the role, e.g. "YOU DEFEND"
  color: string; // the title's color
  goal: string; // one line: what you're trying to do
  keys: IntroKey[];
  touch: boolean; // on-screen buttons instead of keys
  // Instead of keys: an animation showing what to do, drawn into the card
  // around (0, y). Returns a function that stops it.
  demo?: (scene: Phaser.Scene, container: Phaser.GameObjects.Container, y: number) => () => void;
  demoLabel?: string; // the line above the demo
}

export interface QteIntro {
  container: Phaser.GameObjects.Container;
  setCount: (seconds: number) => void;
  close: () => void;
}

const CAP_H = 62;

// A card in the middle of the screen: your role, the keys you can press
// (lit up one after another, like a demo) and what they do, your goal, and
// the countdown. Shown for the whole lead-in, then closed when play starts.
export function qteIntro(scene: Phaser.Scene, x: number, y: number, options: QteIntroOptions): QteIntro {
  const container = scene.add.container(x, y);
  const capWidth = (cap: string): number => Math.max(CAP_H, cap.length * 15 + 34);
  // Each key's slot is wide enough for its label too.
  const slotWidth = (key: IntroKey): number => Math.max(capWidth(key.cap), (key.label?.length ?? 0) * 8 + 8);
  const gap = 22;
  const rowWidth = options.keys.reduce((sum, k) => sum + slotWidth(k), 0) + gap * (options.keys.length - 1);
  const cardW = Math.max(520, rowWidth + 80);
  const cardH = 300;

  const card = scene.add.graphics();
  card.fillStyle(0x000000, 0.5).fillRoundedRect(-cardW / 2 + 6, -cardH / 2 + 8, cardW, cardH, 16);
  card.fillStyle(0x121317, 0.97).fillRoundedRect(-cardW / 2, -cardH / 2, cardW, cardH, 16);
  card.lineStyle(3, UI_COLORS.bronze, 1).strokeRoundedRect(-cardW / 2, -cardH / 2, cardW, cardH, 16);
  const title = text(scene, 0, -cardH / 2 + 46, options.title, 42, options.color).setStroke("#000000", 7);
  const how = text(
    scene,
    0,
    -cardH / 2 + 92,
    options.demo ? (options.demoLabel ?? "Like this:") : options.touch ? "Tap the buttons on screen:" : "Your keys:",
    16,
    TEXT.muted
  );
  container.add([card, title, how]);

  // The keys, lit one after another.
  const caps: Array<{ g: Phaser.GameObjects.Graphics; t: Phaser.GameObjects.Text; w: number }> = [];
  let cx = -rowWidth / 2;
  const capY = -cardH / 2 + 150;
  for (const key of options.keys) {
    const w = capWidth(key.cap);
    const mid = cx + slotWidth(key) / 2;
    const g = scene.add.graphics();
    g.setPosition(mid, capY);
    const t = text(scene, mid, capY, key.cap, key.cap.length > 1 ? 20 : 30, TEXT.white).setStroke("#000000", 4);
    container.add([g, t]);
    if (key.label) container.add(text(scene, mid, capY + CAP_H / 2 + 16, key.label, 14, UI_COLORS.goldHi));
    caps.push({ g, t, w });
    cx += slotWidth(key) + gap;
  }
  const drawCap = (i: number, lit: boolean): void => {
    const { g, t, w } = caps[i]!;
    const down = lit ? 4 : 0;
    g.clear();
    g.fillStyle(0x000000, 0.55).fillRoundedRect(-w / 2, -CAP_H / 2 + 6, w, CAP_H, 10);
    g.fillStyle(lit ? 0x5a4a22 : 0x2a2c31, 1).fillRoundedRect(-w / 2, -CAP_H / 2 + down, w, CAP_H, 10);
    g.lineStyle(3, lit ? QTE_GOLD : 0x8e919a, 1).strokeRoundedRect(-w / 2, -CAP_H / 2 + down, w, CAP_H, 10);
    t.setY(capY + down).setColor(lit ? "#ffe9a8" : TEXT.white);
  };
  caps.forEach((_, i) => drawCap(i, false));
  // Several keys: light each in turn. One key (SPACE): blink it, like mashing.
  let lit = 0;
  let on = true;
  if (caps.length) drawCap(0, true);
  const stopDemo = options.demo ? options.demo(scene, container, capY + 6) : null;
  const flash = window.setInterval(
    () => {
      if (!container.active) return window.clearInterval(flash);
      if (caps.length === 0) return;
      if (caps.length === 1) {
        on = !on;
        drawCap(0, on);
        return;
      }
      drawCap(lit, false);
      lit = (lit + 1) % caps.length;
      drawCap(lit, true);
    },
    caps.length === 1 ? 160 : 380
  );

  const goal = text(scene, 0, cardH / 2 - 66, options.goal, 18, TEXT.white);
  const count = text(scene, 0, cardH / 2 - 28, "", 20, "#ffe9a8").setStroke("#000000", 4);
  container.add([goal, count]);

  container.setScale(0.85).setAlpha(0);
  scene.tweens.add({ targets: container, scale: 1, alpha: 1, duration: 220, ease: "Back.easeOut" });

  let closed = false;
  return {
    container,
    setCount: (seconds) => count.setText(`Starts in ${seconds}…`),
    close: () => {
      if (closed) return;
      closed = true;
      window.clearInterval(flash);
      stopDemo?.();
      if (!container.active) return;
      scene.tweens.add({ targets: container, alpha: 0, scale: 1.08, duration: 160, onComplete: () => container.destroy(true) });
    },
  };
}

// Coarse pointer = a finger: show the on-screen buttons. Keyboards still work.
export function isTouchDevice(): boolean {
  try {
    return window.matchMedia("(pointer: coarse)").matches;
  } catch {
    return false;
  }
}

// Make room for a few fingers at once (move + jump, etc.).
export function enableMultiTouch(scene: Phaser.Scene): void {
  if (scene.input.manager.pointersTotal < 3) scene.input.addPointer(2);
}

// A round on-screen button; `onChange(true)` on press, `onChange(false)` on release.
export function touchPad(
  scene: Phaser.Scene,
  x: number,
  y: number,
  label: string,
  onChange: (down: boolean) => void,
  radius = 56
): Phaser.GameObjects.Container {
  const pad = scene.add.container(x, y);
  const bg = scene.add.circle(0, 0, radius, 0x2a2c31, 0.9).setStrokeStyle(3, UI_COLORS.bronze);
  const caption = text(scene, 0, 0, label, label.length > 1 ? 26 : 36, TEXT.white).setStroke("#000000", 5);
  pad.add([bg, caption]);
  bg.setInteractive();
  const held = new Set<number>();
  const press = (pointer: Phaser.Input.Pointer): void => {
    if (held.has(pointer.id)) return;
    held.add(pointer.id);
    bg.setFillStyle(UI_COLORS.bronze, 0.95);
    pad.setScale(0.94);
    onChange(true);
  };
  const release = (pointer: Phaser.Input.Pointer): void => {
    if (!held.delete(pointer.id)) return;
    if (held.size === 0) {
      bg.setFillStyle(0x2a2c31, 0.9);
      pad.setScale(1);
    }
    onChange(false);
  };
  bg.on("pointerdown", press);
  bg.on("pointerup", release);
  bg.on("pointerout", release);
  return pad;
}

// Sparks flying out from a point (embers, or shield sparks with other colors).
export function burst(
  scene: Phaser.Scene,
  layer: Phaser.GameObjects.Container,
  x: number,
  y: number,
  colors: [number, number] = [0xffa62b, 0xff5a1f],
  count = 18,
  reach = 60
): void {
  for (let i = 0; i < count; i++) {
    const angle = (Math.PI * 2 * i) / count + Math.random() * 0.3;
    const dist = reach * 0.6 + Math.random() * reach;
    const spark = scene.add.circle(x, y, 3 + Math.random() * 4, colors[i % 2]!, 1);
    layer.add(spark);
    scene.tweens.add({
      targets: spark,
      x: x + Math.cos(angle) * dist,
      y: y + Math.sin(angle) * dist - reach / 2,
      alpha: 0,
      scale: 0.3,
      duration: 500 + Math.random() * 300,
      ease: "Cubic.easeOut",
      onComplete: () => spark.destroy(),
    });
  }
}

// --- pixel sprites -----------------------------------------------------------------------------

const PALETTE: Record<string, string> = {
  K: "#15151c", // outline
  S: "#d5d9e2", // steel
  s: "#8b92a3", // steel shade
  V: "#262633", // visor slit
  R: "#d8403a", // plume
  B: "#3c66c4", // tabard
  b: "#284a8f", // tabard shade
  G: "#e0c060", // belt / trim
  L: "#5a3a22", // boots
  H: "#4d8a3f", // hood
  h: "#2f5a28", // hood shade
  F: "#e3b48c", // face
  W: "#8a5a2b", // bow
  T: "#e8e8e8", // bowstring
  P: "#5b2e8e", // robe
  p: "#36195a", // robe shade
  E: "#d6b0ff", // glowing eyes
  O: "#b47cff", // staff orb
  o: "#f0e0ff", // orb glint
  N: "#1f3a2c", // necromancer robe
  n: "#122219", // necromancer robe shade
  g: "#7dff9a", // necromancer eyes / orb glow
  Z: "#7fa06a", // zombie skin
  z: "#55704a", // zombie skin shade
  C: "#5c4a3a", // zombie rags
  c: "#3e3128", // zombie rags shade
  r: "#e0483a", // zombie eyes
};

export const KNIGHT_FRAMES = {
  idle: "lava-knight-idle",
  run1: "lava-knight-run1",
  run2: "lava-knight-run2",
  jump: "lava-knight-jump",
} as const;

// 12x16, facing right. Rows 0-9 (helmet, body) are shared; the legs differ.
const KNIGHT_TOP = [
  "....RRR.....",
  "...RRKKKK...",
  "...KKSSSSK..",
  "..KSSSSSSSK.",
  "..KSSSVVVSK.",
  "..KsSSSSSSK.",
  "...KKKKKKK..",
  "..KsBBGBBsK.",
  ".KSKBBGBBKSK",
  ".KsKBBGBBKsK",
];
const KNIGHT_LEGS: Record<keyof typeof KNIGHT_FRAMES, string[]> = {
  idle: ["..KKGGGGGKK.", "...KbBBBbK..", "...KsK.KsK..", "...KsK.KsK..", "..KLLK.KLLK.", "..KKKK.KKKK."],
  run1: ["..KKGGGGGKK.", "...KbBBBbK..", "..KsK...KsK.", ".KsK.....KsK", ".KLLK...KLLK", ".KKK.....KKK"],
  run2: ["..KKGGGGGKK.", "...KbBBBbK..", "....KsKsK...", "....KsKsK...", "...KLLKLLK..", "...KKKKKKK.."],
  jump: ["..KKGGGGGKK.", "...KbBBBbK..", "..KsK..KsK..", "..KLLK.KsK..", "..KKK..KLLK.", ".......KKK.."],
};

export const ARCHER_FRAMES = {
  ready: "qte-archer-ready",
  loose: "qte-archer-loose",
} as const;

// 12x16, facing right (flip it to face left): hood, bow held out front.
const ARCHER_TOP = [
  "....KKKK....",
  "...KhHHhK...",
  "..KhHHHHhK..",
  "..KhFFFFhK..",
  "..KhFKFKhK..",
  "...KFFFFK...",
  "....KKKK..W.",
  "...KhHHhK.WT",
  "..KhHHHHKWWT",
  "..KhHGHHK.WT",
];
const ARCHER_LEGS: Record<keyof typeof ARCHER_FRAMES, string[]> = {
  ready: ["..KhHHHHK.WT", "...KhHHK..W.", "...KL.KL....", "...KL.KL....", "..KLL.KLL...", "..KKK.KKK..."],
  // Just loosed: the string snaps forward against the bow.
  loose: ["..KhHHHHKWW.", "...KhHHK..W.", "...KL.KL....", "...KL.KL....", "..KLL.KLL...", "..KKK.KKK..."],
};

function drawGrid(scene: Phaser.Scene, key: string, rows: string[]): void {
  if (scene.textures.exists(key)) return;
  const width = rows[0]!.length;
  const texture = scene.textures.createCanvas(key, width, rows.length);
  if (!texture) return;
  const ctx = texture.getContext();
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      const color = PALETTE[row[x]!];
      if (!color) continue;
      ctx.fillStyle = color;
      ctx.fillRect(x, y, 1, 1);
    }
  });
  texture.refresh();
  texture.setFilter(Phaser.Textures.FilterMode.NEAREST);
}

export function ensureKnightTextures(scene: Phaser.Scene): void {
  for (const frame of Object.keys(KNIGHT_FRAMES) as Array<keyof typeof KNIGHT_FRAMES>) {
    drawGrid(scene, KNIGHT_FRAMES[frame], [...KNIGHT_TOP, ...KNIGHT_LEGS[frame]]);
  }
}

export function ensureArcherTextures(scene: Phaser.Scene): void {
  for (const frame of Object.keys(ARCHER_FRAMES) as Array<keyof typeof ARCHER_FRAMES>) {
    drawGrid(scene, ARCHER_FRAMES[frame], [...ARCHER_TOP, ...ARCHER_LEGS[frame]]);
  }
}

export const MAGE_FRAMES = {
  idle: "qte-mage-idle",
  cast: "qte-mage-cast",
} as const;

// 12x16, facing right: a hooded Black Mage, eyes glowing in the dark of the
// hood, a staff with an orb. Casting, the staff swings forward.
const MAGE_GRIDS: Record<keyof typeof MAGE_FRAMES, string[]> = {
  idle: [
    "....KKKK....",
    "...KpPPpK.O.",
    "..KpPPPPpOoO",
    "..KPKKKKPKOK",
    "..KPKEKEPKWK",
    "..KpKKKKpKW.",
    "...KpPPpK.W.",
    "..KpPPPPpKW.",
    ".KpPPGPPPPW.",
    ".KpPPGPPpKW.",
    ".KpPPPPPpKW.",
    ".KpPPPPPpKW.",
    "..KpPPPPpKW.",
    "..KpPPPPPpK.",
    ".KppppppppK.",
    ".KKKKKKKKKK.",
  ],
  cast: [
    "....KKKK....",
    "...KpPPpK...",
    "..KpPPPPpK..",
    "..KPKKKKPK..",
    "..KPKEKEPK.O",
    "..KpKKKKpKOo",
    "...KpPPpKWOO",
    "..KpPPPPWW..",
    ".KpPPGPWWK..",
    ".KpPPGPPpK..",
    ".KpPPPPPpK..",
    ".KpPPPPPpK..",
    "..KpPPPPpK..",
    "..KpPPPPPpK.",
    ".KppppppppK.",
    ".KKKKKKKKKK.",
  ],
};

export function ensureMageTextures(scene: Phaser.Scene): void {
  for (const frame of Object.keys(MAGE_FRAMES) as Array<keyof typeof MAGE_FRAMES>) {
    drawGrid(scene, MAGE_FRAMES[frame], MAGE_GRIDS[frame]);
  }
}

// The Necromancer: the Black Mage's grids in a green-black robe with green
// glowing eyes and orb.
export const NECRO_FRAMES = {
  idle: "qte-necro-idle",
  cast: "qte-necro-cast",
} as const;

const recolorNecro = (rows: string[]): string[] =>
  rows.map((row) => row.replace(/P/g, "N").replace(/p/g, "n").replace(/E/g, "g").replace(/O/g, "g"));

export function ensureNecroTextures(scene: Phaser.Scene): void {
  for (const frame of Object.keys(NECRO_FRAMES) as Array<keyof typeof NECRO_FRAMES>) {
    drawGrid(scene, NECRO_FRAMES[frame], recolorNecro(MAGE_GRIDS[frame]));
  }
}

export const ZOMBIE_FRAMES = {
  walk1: "qte-zombie-walk1",
  walk2: "qte-zombie-walk2",
  attack: "qte-zombie-attack",
} as const;

// 12x16, facing right, arms reaching forward.
const ZOMBIE_TOP = [
  "...KKKK.....",
  "..KZZZzK....",
  "..KZrZrK....",
  "..KZZZzK....",
  "...KzZK.....",
  "..KCCCCKKKK.",
  "..KCcCCZZZZK",
  "..KCCcCKKKK.",
  "..KCCCCK....",
  "...KccK.....",
];
const ZOMBIE_GRIDS: Record<keyof typeof ZOMBIE_FRAMES, string[]> = {
  walk1: [...ZOMBIE_TOP, "...KCCK.....", "..KC.KCK....", "..KZ..KZ....", ".KZ....KZ...", ".KK....KK...", "............"],
  walk2: [...ZOMBIE_TOP, "...KCCK.....", "...KCCK.....", "...KZKZ.....", "...KZKZ.....", "...KKKK.....", "............"],
  // Lunging: arms up and forward.
  attack: [
    "...KKKK..KK.",
    "..KZZZzKKZZK",
    "..KZrZrKZZK.",
    "..KZZZzKZK..",
    "...KzZKZK...",
    "..KCCCCZK...",
    "..KCcCCK....",
    "..KCCcCK....",
    "..KCCCCK....",
    "...KccK.....",
    "...KCCK.....",
    "..KC.KCK....",
    "..KZ..KZ....",
    ".KZ....KZ...",
    ".KK....KK...",
    "............",
  ],
};

export function ensureZombieTextures(scene: Phaser.Scene): void {
  for (const frame of Object.keys(ZOMBIE_FRAMES) as Array<keyof typeof ZOMBIE_FRAMES>) {
    drawGrid(scene, ZOMBIE_FRAMES[frame], ZOMBIE_GRIDS[frame]);
  }
}

// Facing the viewer, arms reaching out: the zombies on the fighter's screen.
export const ZOMBIE_FRONT = "qte-zombie-front";

const ZOMBIE_FRONT_GRID = [
  "...KKKKKK...",
  "..KZZZZZZK..",
  "..KZrZZrZK..",
  "..KZZZZZZK..",
  "..KZzKKzZK..",
  "...KZZZZK...",
  ".KKKCCCCKKK.",
  "KZZKCcCCKZZK",
  "KZ.KCCcCK.ZK",
  "...KCCCCK...",
  "...KccccK...",
  "...KCKKCK...",
  "...KZK.KZK..",
  "...KZK.KZK..",
  "..KZZK.KZZK.",
  "..KKK..KKK..",
];

export function ensureZombieFrontTexture(scene: Phaser.Scene): void {
  drawGrid(scene, ZOMBIE_FRONT, ZOMBIE_FRONT_GRID);
}

// The cut to make, drawn across a zombie at (x, y): a red slash line along
// `angleDeg` with an arrowhead at its end.
export function drawCutLine(g: Phaser.GameObjects.Graphics, x: number, y: number, angleDeg: number, length: number, alpha = 1): void {
  const a = (angleDeg * Math.PI) / 180;
  const dx = (Math.cos(a) * length) / 2;
  const dy = (Math.sin(a) * length) / 2;
  g.lineStyle(10, 0x000000, 0.45 * alpha).lineBetween(x - dx, y - dy, x + dx, y + dy);
  g.lineStyle(6, 0xe0302a, alpha).lineBetween(x - dx, y - dy, x + dx, y + dy);
  const hx = x + dx;
  const hy = y + dy;
  const back = a + Math.PI;
  g.fillStyle(0xe0302a, alpha).fillTriangle(
    hx + Math.cos(a) * 10,
    hy + Math.sin(a) * 10,
    hx + Math.cos(back + 0.5) * 18,
    hy + Math.sin(back + 0.5) * 18,
    hx + Math.cos(back - 0.5) * 18,
    hy + Math.sin(back - 0.5) * 18
  );
}

// The "how to play" demo for the fighter: a zombie, the red cut across it,
// then a white sword line sweeping through along the cut. Loops.
export function slashDemo(scene: Phaser.Scene, container: Phaser.GameObjects.Container, y: number): () => void {
  ensureZombieFrontTexture(scene);
  const zombie = scene.add.image(0, y, ZOMBIE_FRONT).setScale(5);
  const g = scene.add.graphics();
  container.add([zombie, g]);
  const angle = 35; // down and to the right
  const len = 124;
  const loopMs = 1600;
  const start = Date.now();
  const tick = window.setInterval(() => {
    if (!g.active) return window.clearInterval(tick);
    const t = (Date.now() - start) % loopMs;
    g.clear();
    zombie.setAlpha(Math.min(1, t / 300)).setX(0).clearTint();
    if (t < 300) return;
    if (t < 1100) drawCutLine(g, 0, y, angle, len, Math.min(1, (t - 300) / 150) * (t > 950 ? 1 - (t - 950) / 150 : 1));
    if (t >= 700 && t < 1300) {
      // The sword sweeps along the cut.
      const k = Math.min(1, (t - 700) / 220);
      const a = (angle * Math.PI) / 180;
      const x0 = -Math.cos(a) * (len / 2 + 10);
      const y0 = y - Math.sin(a) * (len / 2 + 10);
      const fade = t > 1000 ? 1 - (t - 1000) / 300 : 1;
      g.lineStyle(9, 0xffffff, 0.3 * fade).lineBetween(x0, y0, x0 + Math.cos(a) * (len + 20) * k, y0 + Math.sin(a) * (len + 20) * k);
      g.lineStyle(3, 0xffffff, fade).lineBetween(x0, y0, x0 + Math.cos(a) * (len + 20) * k, y0 + Math.sin(a) * (len + 20) * k);
      if (k >= 1) zombie.setTint(0xffffff).setAlpha(Math.max(0, 1 - (t - 920) / 380)).setX(Math.sin(t / 15) * 3);
    }
  }, 30);
  return () => window.clearInterval(tick);
}
