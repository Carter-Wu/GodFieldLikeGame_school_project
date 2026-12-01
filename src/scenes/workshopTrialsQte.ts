// Master Craftsman's ultimate QTE overlay, "Workshop Trials" (rules:
// src/model/workshopTrials.ts). Both players solve three puzzles at the same
// time, each on their own screen; the opponent's are the hard versions. The
// header shows both sides' results and the multiplier so far.
//
// - vs CPU: the other side is a CPU solver.
// - online: the server checks every answer (server/BattleRoom.ts). My
//   answers are checked here too, so the ✔ / ✘ shows at once; the server's
//   snapshots (`online.latest`) bring the other side's results and the outcome.
//
// Everything is clicking / tapping: gears in the tray, grid cells, parts.

import Phaser from "phaser";
import {
  answer,
  createTrials,
  createTrialsBot,
  currentPuzzle,
  isTrialsDone,
  puzzleDeadline,
  sortStillRight,
  solvedCount,
  timeOut,
  trialsBotStep,
  workshopMultiplier,
  workshopOutcome,
  WORKSHOP_RULES,
  WORKSHOP_TOTAL_MS,
  type BlueprintPuzzle,
  type GearPuzzle,
  type Puzzle,
  type SortPuzzle,
  type Tier,
  type Trials,
  type WorkshopInput,
  type WorkshopOutcome,
  type WorkshopSnapshot,
} from "../model/workshopTrials.ts";
import { playSfx } from "../fx/sound.ts";
import { GAME_HEIGHT, GAME_WIDTH, TEXT, UI_COLORS } from "./theme.ts";
import { text, type ClashSide } from "./ultimateClash.ts";
import { burst, isTouchDevice, qteIntro, QTE_DEPTH as DEPTH, QTE_GOLD as GOLD, QTE_RED as RED } from "./qteParts.ts";

export type WorkshopRole = "craftsman" | "opponent";

export interface WorkshopOnline {
  send: (input: WorkshopInput) => void;
  latest: () => WorkshopSnapshot | null;
}

export interface WorkshopOptions {
  seed: number;
  role: WorkshopRole;
  craftsman: ClashSide;
  opponent: ClashSide;
  durationMs?: number; // shorter than the rules' total = joined late, that far in
  leadInMs?: number;
  online?: WorkshopOnline; // absent = vs CPU
}

const PANEL_W = 820;
const PANEL_H = 470;
const PANEL_X = (GAME_WIDTH - PANEL_W) / 2;
const PANEL_Y = 120;
const CX = GAME_WIDTH / 2;
const STEEL = 0x8b92a3;
const BRASS = 0xc9a24a;
const PUZZLE_NAMES: Record<string, string> = { gears: "GEAR TRAIN", blueprint: "BLUEPRINT RECALL", sort: "SIZE SORT" };

// A puzzle on screen: its objects, and when the answer is given.
interface PuzzleView {
  container: Phaser.GameObjects.Container;
  update?: (now: number, msIntoPuzzle: number) => void;
}

export function runWorkshopTrials(scene: Phaser.Scene, options: WorkshopOptions): Promise<WorkshopOutcome | null> {
  const R = WORKSHOP_RULES;
  const total = WORKSHOP_TOTAL_MS;
  const durationMs = Math.max(1000, options.durationMs ?? total);
  const leadInMs = Math.max(0, options.leadInMs ?? R.leadInMs);
  const { role, online, seed } = options;
  const youCraft = role === "craftsman";
  const myTier: Tier = youCraft ? "easy" : "hard";
  const theirTier: Tier = youCraft ? "hard" : "easy";
  const touch = isTouchDevice();

  return new Promise((resolve) => {
    const mine: Trials = createTrials(seed, myTier);
    const theirs: Trials = createTrials(seed, theirTier); // vs CPU: the CPU's run
    const bot = online ? null : createTrialsBot();
    let theirResults: boolean[] = [];
    let lastSnapshot: WorkshopSnapshot | null = null;
    let view: PuzzleView | null = null;
    let viewFor = -1; // which puzzle `view` shows
    let feedbackUntil = 0;
    let ended = false;
    let finished = false;
    let raf = 0;
    const timers: number[] = [];

    const layer = scene.add.container(0, 0).setDepth(DEPTH);
    layer.add(scene.add.rectangle(0, 0, GAME_WIDTH, GAME_HEIGHT, 0x070709, 0.84).setOrigin(0, 0).setInteractive());

    // --- header: title, both sides' results, the multiplier -------------------------------------
    const title = text(scene, CX, 28, "MASTERPIECE — WORKSHOP TRIALS", 28, "#f0d58a").setStroke("#000000", 7);
    scene.tweens.add({ targets: title, scale: { from: 0.7, to: 1 }, duration: 260, ease: "Back.easeOut" });
    const crafterLabel = text(scene, CX - 300, 64, `${options.craftsman.who.toUpperCase()} — Craftsman`, 15, "#f0d58a");
    const opponentLabel = text(scene, CX + 300, 64, `${options.opponent.who.toUpperCase()} — harder puzzles`, 15, "#bcd6ff");
    const pips = scene.add.graphics();
    const multText = text(scene, CX, 80, "×1.0", 30, TEXT.white).setStroke("#000000", 6);
    const multLabel = text(scene, CX, 54, "Masterpiece", 13, TEXT.muted);
    layer.add([title, crafterLabel, opponentLabel, pips, multText, multLabel]);

    // --- the panel ---------------------------------------------------------------------------------
    const frame = scene.add.graphics();
    frame.fillStyle(0x000000, 0.55).fillRoundedRect(PANEL_X - 10, PANEL_Y - 6, PANEL_W + 20, PANEL_H + 16, 12);
    frame.lineStyle(3, UI_COLORS.bronze, 1).strokeRoundedRect(PANEL_X - 6, PANEL_Y - 4, PANEL_W + 12, PANEL_H + 10, 10);
    frame.fillStyle(0x1b1916, 1).fillRect(PANEL_X, PANEL_Y, PANEL_W, PANEL_H);
    const puzzleTitle = text(scene, CX, PANEL_Y + 26, "", 22, "#f0d58a").setStroke("#000000", 5);
    const puzzleHelp = text(scene, CX, PANEL_Y + 54, "", 15, TEXT.body);
    const barTrack = scene.add.rectangle(CX, PANEL_Y + 78, PANEL_W - 80, 8, 0x0e0d0c, 1).setStrokeStyle(2, UI_COLORS.edge);
    const barFill = scene.add.rectangle(PANEL_X + 40, PANEL_Y + 78, PANEL_W - 80, 8, GOLD, 1).setOrigin(0, 0.5);
    const stage = scene.add.container(0, 0);
    const verdict = text(scene, CX, PANEL_Y + PANEL_H / 2, "", 80, TEXT.white).setStroke("#000000", 10);
    const footer = text(scene, CX, PANEL_Y + PANEL_H + 26, "", 15, TEXT.muted);
    const banner = text(scene, CX, PANEL_Y + PANEL_H / 2 - 20, "", 56, "#ffe9a8").setStroke("#000000", 9);
    const bannerSub = text(scene, CX, PANEL_Y + PANEL_H / 2 + 38, "", 22, TEXT.white).setStroke("#000000", 6);
    layer.add([frame, puzzleTitle, puzzleHelp, barTrack, barFill, stage, verdict, footer, banner, bannerSub]);

    // --- time -----------------------------------------------------------------------------------------
    const start = Date.now();
    const playStart = start + leadInMs;
    const clock = (now: number): number => now - playStart + (total - durationMs);

    // --- answering ------------------------------------------------------------------------------------
    const submit = (given: number[]): void => {
      if (ended || Date.now() < playStart || isTrialsDone(mine)) return;
      const t = clock(Date.now());
      const index = mine.current;
      const ok = answer(mine, index, given, t);
      if (ok === null) return;
      online?.send({ puzzle: index, answer: given, t: Math.round(t) });
      showVerdict(ok);
    };
    const showVerdict = (ok: boolean): void => {
      feedbackUntil = Date.now() + R.feedbackMs;
      verdict.setText(ok ? "✔" : "✘").setColor(ok ? "#7dff9a" : "#ff6a5a").setScale(1.4).setAlpha(1);
      scene.tweens.add({ targets: verdict, scale: 1, duration: 200, ease: "Back.easeOut" });
      scene.tweens.add({ targets: verdict, alpha: 0, delay: R.feedbackMs - 200, duration: 200 });
      stage.setAlpha(0.35);
      playSfx(ok ? "buff" : "block");
      if (ok) burst(scene, layer, CX, PANEL_Y + PANEL_H / 2, [0xf0d58a, 0x7dff9a], 14, 60);
    };

    // --- the puzzles' views ------------------------------------------------------------------------
    const buildView = (puzzle: Puzzle): PuzzleView => {
      stage.removeAll(true);
      stage.setAlpha(1);
      const container = scene.add.container(0, 0);
      stage.add(container);
      puzzleTitle.setText(`${PUZZLE_NAMES[puzzle.kind]}  ·  ${mine.current + 1} / 3`);
      if (puzzle.kind === "gears") return gearView(container, puzzle.p);
      if (puzzle.kind === "blueprint") return blueprintView(container, puzzle.p);
      return sortView(container, puzzle.p);
    };

    // A clickable rounded button.
    const button = (container: Phaser.GameObjects.Container, x: number, y: number, label: string, onClick: () => void): void => {
      const bg = scene.add.graphics();
      const draw = (hover: boolean): void => {
        bg.clear();
        bg.fillStyle(hover ? 0xc49b3a : UI_COLORS.bronze, 1).fillRoundedRect(x - 70, y - 24, 140, 48, 12);
        bg.lineStyle(2, UI_COLORS.bronzeHi, 1).strokeRoundedRect(x - 70, y - 24, 140, 48, 12);
      };
      draw(false);
      const caption = text(scene, x, y, label, 22, TEXT.white).setStroke("#3a2d12", 5);
      const hit = scene.add.rectangle(x, y, 140, 48, 0xffffff, 0.001).setInteractive({ useHandCursor: true });
      hit.on("pointerover", () => draw(true));
      hit.on("pointerout", () => draw(false));
      hit.on("pointerdown", onClick);
      container.add([bg, caption, hit]);
    };

    // A gear of outer radius `r` (teeth included), turned to `angle`, drawn
    // around (x, y).
    const drawGear = (g: Phaser.GameObjects.Graphics, x: number, y: number, r: number, color: number, angle = 0): void => {
      const teeth = Math.max(8, Math.round(r / 4));
      const tooth = Math.max(3, r * 0.13);
      g.fillStyle(color, 1);
      for (let i = 0; i < teeth; i++) {
        const a = angle + (i / teeth) * Math.PI * 2;
        g.fillCircle(x + Math.cos(a) * (r - tooth), y + Math.sin(a) * (r - tooth), tooth);
      }
      g.fillCircle(x, y, r - tooth * 1.2);
      g.fillStyle(0x000000, 0.25).fillCircle(x, y, (r - tooth) * 0.55);
      g.fillStyle(0x1b1916, 1).fillCircle(x, y, Math.max(3, r * 0.15));
      // A spoke, so turning is easy to see.
      g.lineStyle(Math.max(2, r * 0.08), 0x1b1916, 0.8).lineBetween(x, y, x + Math.cos(angle) * (r - tooth * 2), y + Math.sin(angle) * (r - tooth * 2));
    };

    // Gear Train: drag gears from the tray into the gap between the top and
    // bottom gears; they lock in one under another. Fill it exactly and the
    // chain meshes and turns. Everything is to scale, so it's judged by eye.
    const gearView = (container: Phaser.GameObjects.Container, p: GearPuzzle): PuzzleView => {
      const turn = (dir: "cw" | "ccw"): string => (dir === "cw" ? "↻" : "↺");
      puzzleHelp.setText(
        p.bottomTurns
          ? `Drag gears in to fill the gap exactly AND make the bottom gear turn ${turn(p.bottomTurns)}. Then FIT.`
          : "Drag gears into the gap until it's filled exactly, then FIT."
      );
      // px per puzzle size unit: the biggest gap (3 x 80, hard) still fits the panel.
      const K = 1.1;
      const colX = PANEL_X + 230;
      const endR = 26; // the fixed top / bottom gears
      const y0 = PANEL_Y + 92 + endR * 2; // top of the gap
      const gapLen = p.gap * K;
      const y1 = y0 + gapLen; // bottom of the gap
      const frameG = scene.add.graphics();
      const ends = scene.add.graphics();
      container.add([frameG, ends]);
      // The channel the gears go in (wide enough for the biggest).
      const chW = 112;
      frameG.fillStyle(0x0e0d0c, 1).fillRect(colX - chW / 2, y0, chW, gapLen);
      frameG.lineStyle(2, GOLD, 0.7).strokeRect(colX - chW / 2, y0, chW, gapLen);
      container.add(text(scene, colX - chW / 2 - 12, (y0 + y1) / 2, "GAP", 14, TEXT.muted).setOrigin(1, 0.5));
      const fillG = scene.add.graphics(); // the space left, shaded
      container.add(fillG);
      const turning = text(scene, colX + chW / 2 + 14, y1 + endR, "", 15, TEXT.body).setOrigin(0, 0.5);
      container.add(turning);
      if (p.bottomTurns) {
        container.add(text(scene, colX + chW / 2 + 14, y0 - endR, "turns ↻", 15, TEXT.body).setOrigin(0, 0.5));
        container.add(text(scene, colX - chW / 2 - 12, y1 + endR, `must turn ${turn(p.bottomTurns)}`, 15, "#ffb27a").setOrigin(1, 0.5));
      }

      // The tray: each gear its own draggable piece.
      const trayX = PANEL_X + 480;
      const cols = Math.min(3, p.tray.length);
      const chain: number[] = []; // tray indexes, top to bottom
      const pieces = p.tray.map((d, i) => {
        const r = (d * K) / 2;
        const home = { x: trayX + (i % cols) * 118, y: PANEL_Y + 190 + Math.floor(i / cols) * 132 };
        const g = scene.add.graphics({ x: home.x, y: home.y });
        g.setInteractive(new Phaser.Geom.Circle(0, 0, r + 4), Phaser.Geom.Circle.Contains);
        scene.input.setDraggable(g);
        container.add(g);
        return { i, d, r, home, g, dragging: false, from: { x: 0, y: 0 } };
      });
      container.add(text(scene, trayX + 118, PANEL_Y + 112, "TRAY — drag a gear into the gap (or tap it)", 13, TEXT.muted));

      const used = (): number => chain.reduce((sum, i) => sum + p.tray[i]!, 0);
      const full = (): boolean => used() === p.gap;
      // Where chain gear `k` sits.
      const slotOf = (k: number): { x: number; y: number } => {
        let y = y0;
        for (let j = 0; j < k; j++) y += p.tray[chain[j]!]! * K;
        return { x: colX, y: y + (p.tray[chain[k]!]! * K) / 2 };
      };
      const settle = (): void => {
        // Every piece glides to where it belongs: its chain slot, or home.
        for (const piece of pieces) {
          if (piece.dragging) continue;
          const k = chain.indexOf(piece.i);
          const to = k >= 0 ? slotOf(k) : piece.home;
          scene.tweens.killTweensOf(piece.g);
          scene.tweens.add({ targets: piece.g, x: to.x, y: to.y, duration: 180, ease: k >= 0 ? "Back.easeOut" : "Quad.easeOut" });
        }
      };
      const tryAdd = (piece: (typeof pieces)[number]): boolean => {
        if (used() + piece.d > p.gap) {
          // Doesn't fit in the space left: it bounces back.
          playSfx("block");
          scene.tweens.add({ targets: piece.g, x: piece.g.x + 8, duration: 50, yoyo: true, repeat: 2 });
          return false;
        }
        chain.push(piece.i);
        playSfx(full() ? "buff" : "shield"); // a clank as it locks in; a chime when it's full
        return true;
      };
      const remove = (piece: (typeof pieces)[number]): void => {
        chain.splice(chain.indexOf(piece.i), 1);
        playSfx("card");
      };
      const inGap = (x: number, y: number): boolean => Math.abs(x - colX) < chW / 2 + 30 && y > y0 - 50 && y < y1 + 50;

      for (const piece of pieces) {
        piece.g.on("dragstart", () => {
          if (Date.now() < feedbackUntil) return;
          piece.dragging = true;
          piece.from = { x: piece.g.x, y: piece.g.y };
          scene.tweens.killTweensOf(piece.g);
          container.bringToTop(piece.g);
        });
        piece.g.on("drag", (_p: Phaser.Input.Pointer, x: number, y: number) => {
          if (piece.dragging) piece.g.setPosition(x, y);
        });
        piece.g.on("dragend", () => {
          if (!piece.dragging) return;
          piece.dragging = false;
          const moved = Math.hypot(piece.g.x - piece.from.x, piece.g.y - piece.from.y);
          const inChain = chain.includes(piece.i);
          if (moved < 8) {
            // A tap: in or out.
            if (inChain) remove(piece);
            else tryAdd(piece);
          } else if (inGap(piece.g.x, piece.g.y)) {
            if (!inChain) tryAdd(piece);
          } else if (inChain) {
            remove(piece);
          }
          settle();
        });
      }

      button(container, trayX + 118, PANEL_Y + PANEL_H - 44, "FIT", () => submit([...chain].sort((a, b) => a - b)));

      return {
        container,
        update: (now) => {
          const a = now / 700; // the top gear's turn
          const meshed = full();
          // Space left in the gap.
          fillG.clear();
          const left = (p.gap - used()) * K;
          if (left > 0) fillG.fillStyle(0xf0d58a, 0.07).fillRect(colX - chW / 2 + 2, y1 - left, chW - 4, left);
          ends.clear();
          drawGear(ends, colX, y0 - endR, endR, STEEL, a);
          // With the gap filled, every gear turns, each the other way to the
          // one above, faster the smaller it is.
          const spinOf = (k: number, r: number): number => (meshed ? (k % 2 === 0 ? -1 : 1) * a * (endR / r) : 0);
          for (const piece of pieces) {
            const k = chain.indexOf(piece.i);
            const locked = k >= 0 && !piece.dragging;
            piece.g.clear();
            drawGear(piece.g, 0, 0, piece.r, locked ? BRASS : STEEL, locked ? spinOf(k, piece.r) : 0);
            if (piece.dragging) piece.g.lineStyle(3, GOLD, 1).strokeCircle(0, 0, piece.r + 4);
          }
          const bottomDir = chain.length % 2 === 1 ? 1 : -1; // odd chain: turns like the top
          drawGear(ends, colX, y1 + endR, endR, meshed ? BRASS : STEEL, meshed ? bottomDir * a : 0);
          if (meshed && p.bottomTurns) {
            const dir = bottomDir === 1 ? "cw" : "ccw";
            turning.setText(`turning ${turn(dir)} ${dir === p.bottomTurns ? "✔" : "✘"}`).setColor(dir === p.bottomTurns ? "#7dff9a" : "#ff8a7a");
          } else {
            turning.setText(meshed ? "meshed!" : "");
            turning.setColor("#7dff9a");
          }
        },
      };
    };

    // Blueprint Recall: rivets flash on a grid, then pick the cells from memory.
    const blueprintView = (container: Phaser.GameObjects.Container, p: BlueprintPuzzle): PuzzleView => {
      const look = WORKSHOP_RULES.time[myTier].blueprintLook;
      const cell = p.size === 3 ? 92 : 78;
      const gx = CX - (p.size * cell) / 2;
      const gy = PANEL_Y + 110;
      const g = scene.add.graphics();
      container.add(g);
      const chosen = new Set<number>();
      for (let i = 0; i < p.size * p.size; i++) {
        const x = gx + (i % p.size) * cell + cell / 2;
        const y = gy + Math.floor(i / p.size) * cell + cell / 2;
        const hit = scene.add.rectangle(x, y, cell - 6, cell - 6, 0xffffff, 0.001).setInteractive({ useHandCursor: true });
        hit.on("pointerdown", () => {
          if (Date.now() < feedbackUntil || clock(Date.now()) - mine.startedMs < look) return;
          if (chosen.has(i)) chosen.delete(i);
          else chosen.add(i);
          playSfx("card");
        });
        container.add(hit);
      }
      const done = (): void => submit([...chosen].sort((a, b) => a - b));
      button(container, CX, PANEL_Y + PANEL_H - 40, "DONE", done);
      return {
        container,
        update: (_now, msIn) => {
          const looking = msIn < look;
          puzzleHelp.setText(looking ? `Memorize the ${p.rivets.length} rivets!` : `Click the ${p.rivets.length} cells where the rivets were, then DONE.`);
          g.clear();
          // Blueprint paper.
          g.fillStyle(0x16324f, 1).fillRect(gx - 8, gy - 8, p.size * cell + 16, p.size * cell + 16);
          for (let i = 0; i < p.size * p.size; i++) {
            const x = gx + (i % p.size) * cell;
            const y = gy + Math.floor(i / p.size) * cell;
            g.lineStyle(2, 0x6fa3d6, 0.6).strokeRect(x + 3, y + 3, cell - 6, cell - 6);
            const show = looking ? p.rivets.includes(i) : chosen.has(i);
            if (show) {
              const cx = x + cell / 2;
              const cy = y + cell / 2;
              g.fillStyle(0x000000, 0.35).fillCircle(cx + 2, cy + 3, cell * 0.24);
              g.fillStyle(looking ? 0xd5d9e2 : BRASS, 1).fillCircle(cx, cy, cell * 0.24);
              g.fillStyle(0xffffff, 0.5).fillCircle(cx - cell * 0.07, cy - cell * 0.07, cell * 0.07);
            }
          }
          if (looking) {
            // How long the look lasts.
            g.fillStyle(0x6fa3d6, 1).fillRect(gx - 8, gy + p.size * cell + 14, (p.size * cell + 16) * (1 - msIn / look), 6);
          }
        },
      };
    };

    // Size Sort: click the parts from smallest to largest.
    const sortView = (container: Phaser.GameObjects.Container, p: SortPuzzle): PuzzleView => {
      puzzleHelp.setText("Click the nuts from SMALLEST to LARGEST. One wrong click ends it.");
      const order: number[] = [];
      const g = scene.add.graphics();
      container.add(g);
      const n = p.sizes.length;
      const spacing = (PANEL_W - 120) / n;
      const base = n > 4 ? 34 : 40;
      const spots = p.sizes.map((s, i) => ({ x: PANEL_X + 60 + spacing * (i + 0.5), y: PANEL_Y + 250 + ((i * 37) % 3) * 22 - 22, r: base * s }));
      const numbers = spots.map((s) => text(scene, s.x, s.y + s.r + 24, "", 20, "#ffe9a8").setStroke("#000000", 4));
      container.add(numbers);
      spots.forEach((s, i) => {
        const hit = scene.add.circle(s.x, s.y, Math.max(s.r, 30), 0xffffff, 0.001).setInteractive({ useHandCursor: true });
        hit.on("pointerdown", () => {
          if (Date.now() < feedbackUntil || order.includes(i)) return;
          order.push(i);
          numbers[i]!.setText(String(order.length));
          playSfx("card");
          if (!sortStillRight(p, order) || order.length === n) submit(order);
        });
        container.add(hit);
      });
      return {
        container,
        update: () => {
          g.clear();
          spots.forEach((s, i) => {
            const picked = order.includes(i);
            // A hex nut.
            const pts: Phaser.Math.Vector2[] = [];
            for (let k = 0; k < 6; k++) {
              const a = (k / 6) * Math.PI * 2 + Math.PI / 6;
              pts.push(new Phaser.Math.Vector2(s.x + Math.cos(a) * s.r, s.y + Math.sin(a) * s.r));
            }
            g.fillStyle(0x000000, 0.35).fillPoints(pts.map((v) => new Phaser.Math.Vector2(v.x + 3, v.y + 4)), true);
            g.fillStyle(picked ? BRASS : STEEL, 1).fillPoints(pts, true);
            g.lineStyle(2, picked ? GOLD : 0xd5d9e2, 1).strokePoints(pts, true);
            g.fillStyle(0x1b1916, 1).fillCircle(s.x, s.y, s.r * 0.42);
          });
        },
      };
    };

    // --- how to play ---------------------------------------------------------------------------------
    const intro =
      leadInMs > 0
        ? qteIntro(scene, CX, PANEL_Y + PANEL_H / 2, {
            title: youCraft ? "YOU CRAFT" : "OUT-CRAFT THEM",
            color: youCraft ? "#f0d58a" : "#bcd6ff",
            goal: youCraft
              ? "3 puzzles: each one you solve adds +0.1 to Masterpiece!"
              : "3 hard puzzles: each one you solve takes −0.1 off Masterpiece!",
            keys: [
              { cap: "⚙", label: "gear train" },
              { cap: "▦", label: "blueprint" },
              { cap: "⬢", label: "size sort" },
            ],
            touch,
          })
        : null;
    if (intro) layer.add(intro.container);

    // --- the loop -------------------------------------------------------------------------------------
    playSfx("cutin");
    let started = false;
    const frameTick = (): void => {
      if (finished) return;
      if (!layer.active) return finish(null);
      const now = Date.now();
      if (now < playStart) {
        intro?.setCount(Math.max(1, Math.ceil((playStart - now) / 1000)));
      } else if (!started) {
        started = true;
        intro?.close();
        playSfx("ultimate");
      }
      if (started && !ended) advance(now);
      draw(now);
      if (ended) return void (raf = 0);
      if (now >= playStart + durationMs + (online ? R.graceMs + 2000 : 1000)) return end(null);
      raf = window.requestAnimationFrame(frameTick);
    };

    const advance = (now: number): void => {
      const t = clock(now);
      // My puzzles: time running out counts as a miss.
      const before = mine.results.length;
      if (timeOut(mine, t) && mine.results.length > before) {
        showVerdict(false);
        online?.send({ puzzle: before, answer: [], t: Math.round(t) }); // tells the server I'm past it
      }
      // The other side.
      if (online) {
        const snap = online.latest();
        if (snap && snap !== lastSnapshot) {
          lastSnapshot = snap;
          theirResults = youCraft ? snap.opponent : snap.craftsman;
        }
        if (snap?.outcome) end(snap.outcome);
        return;
      }
      if (bot) {
        timeOut(theirs, t);
        const move = trialsBotStep(bot, theirs, t);
        if (move) answer(theirs, move.puzzle, move.answer, t);
        theirResults = theirs.results;
      }
      if (isTrialsDone(mine) && isTrialsDone(theirs)) {
        const c = solvedCount(youCraft ? mine : theirs);
        const o = solvedCount(youCraft ? theirs : mine);
        end(workshopOutcome(c, o));
      }
    };

    // --- drawing --------------------------------------------------------------------------------------
    const draw = (now: number): void => {
      const t = clock(now);
      // The puzzle on screen (a new one once the feedback is over).
      if (started && !ended && now >= feedbackUntil) {
        const puzzle = currentPuzzle(mine);
        if (puzzle && viewFor !== mine.current) {
          viewFor = mine.current;
          view = buildView(puzzle);
        }
        if (!puzzle && viewFor !== 99) {
          viewFor = 99;
          stage.removeAll(true);
          puzzleTitle.setText("ALL DONE");
          puzzleHelp.setText("Waiting for the other side…");
        }
      }
      if (view && !isTrialsDone(mine)) view.update?.(now, t - mine.startedMs);
      // My puzzle's timer.
      if (!isTrialsDone(mine) && started) {
        const limit = puzzleDeadline(mine) - mine.startedMs;
        const left = Phaser.Math.Clamp((puzzleDeadline(mine) - t) / limit, 0, 1);
        barFill.width = (PANEL_W - 80) * (t < mine.startedMs ? 1 : left);
        barFill.fillColor = left < 0.3 ? RED : GOLD;
      } else {
        barFill.width = 0;
      }
      footer.setText(isTrialsDone(mine) ? "" : `Puzzle ${mine.current + 1} of 3 · one try`);

      // Both sides' results and the multiplier so far.
      const crafter = youCraft ? mine.results : theirResults;
      const opp = youCraft ? theirResults : mine.results;
      pips.clear();
      const pip = (x: number, r: boolean | undefined): void => {
        pips.fillStyle(r === undefined ? 0x2a2c31 : r ? 0x7dff9a : 0xd8403a, 1).fillCircle(x, 92, 9);
        pips.lineStyle(2, 0x55585f, 1).strokeCircle(x, 92, 9);
      };
      for (let i = 0; i < 3; i++) {
        pip(CX - 330 + i * 30, crafter[i]);
        pip(CX + 270 + i * 30, opp[i]);
      }
      const m = workshopMultiplier(workshopOutcome(crafter.filter(Boolean).length, opp.filter(Boolean).length));
      multText.setText(`×${m.toFixed(1)}`).setColor(m > 1 ? "#f0d58a" : m < 1 ? "#bcd6ff" : TEXT.white);
    };

    // --- end ------------------------------------------------------------------------------------------
    const end = (result: WorkshopOutcome | null): void => {
      if (ended || finished) return;
      ended = true;
      if (raf) window.cancelAnimationFrame(raf);
      raf = 0;
      draw(Date.now());
      stage.removeAll(true);
      puzzleTitle.setText("");
      puzzleHelp.setText("");
      if (result) {
        const m = workshopMultiplier(result);
        banner.setText(m > 1 ? "FINE WORK!" : m < 1 ? "OUT-CRAFTED!" : "EVEN MATCH").setColor(m > 1 ? "#f0d58a" : m < 1 ? "#bcd6ff" : "#ffe9a8");
        bannerSub.setText(`Craftsman ${result[1]}/3 · Opponent ${result[3]}/3 — Masterpiece ×${m.toFixed(1)}`);
        multText.setText(`×${m.toFixed(1)}`);
        playSfx(m >= 1 ? "buff" : "shield");
      } else {
        banner.setText("TIME!");
        bannerSub.setText("");
      }
      scene.tweens.add({ targets: banner, scale: { from: 1.4, to: 1 }, duration: 220, ease: "Back.easeOut" });
      timers.push(window.setTimeout(() => finish(result), 1700));
    };

    const finish = (result: WorkshopOutcome | null): void => {
      if (finished) return;
      finished = true;
      if (raf) window.cancelAnimationFrame(raf);
      for (const timer of timers) window.clearTimeout(timer);
      intro?.close();
      scene.events.off("shutdown", onShutdown);
      if (layer.active) scene.tweens.add({ targets: layer, alpha: 0, duration: 200, onComplete: () => layer.destroy(true) });
      resolve(result);
    };
    const onShutdown = (): void => finish(null);
    scene.events.once("shutdown", onShutdown);
    raf = window.requestAnimationFrame(frameTick);
  });
}
