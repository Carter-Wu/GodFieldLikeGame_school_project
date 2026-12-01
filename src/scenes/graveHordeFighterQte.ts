// Grave Horde from the opponent's side (rules: src/model/graveHorde.ts): a
// dark, first-person screen. Each zombie the Necromancer raises appears
// somewhere on it, facing you, fading in with a red line across it showing
// the cut. Once it's fully visible a ring runs down; drag (or swipe) through
// the zombie along the line before the ring closes to cut it down, or it
// lunges and you lose a life. The Necromancer's side is graveHordeQte.ts.
//
// - vs CPU: a CPU Necromancer types.
// - online: the server settles it; my slashes are shown at once and sent
//   (`online.send`), its snapshots (`online.latest`) decide what was cut.

import Phaser from "phaser";
import {
  applyHordeSnapshot,
  createHorde,
  createNecroBot,
  dirAngleDeg,
  fadeStartsAt,
  isHordeOver,
  necroBotStep,
  promptOpensAt,
  settleAttacks,
  slash,
  GRAVE_HORDE_RULES,
  HORDE_TOTAL_MS,
  type GraveHordeOutcome,
  type Horde,
  type Segment,
  type Zombie,
} from "../model/graveHorde.ts";
import { playSfx } from "../fx/sound.ts";
import { GAME_HEIGHT, GAME_WIDTH, TEXT, UI_COLORS } from "./theme.ts";
import { text } from "./ultimateClash.ts";
import {
  burst,
  drawCutLine,
  enableMultiTouch,
  ensureZombieFrontTexture,
  isTouchDevice,
  qteIntro,
  slashDemo,
  ZOMBIE_FRONT,
  QTE_DEPTH as DEPTH,
  QTE_GOLD as GOLD,
  QTE_RED as RED,
} from "./qteParts.ts";
import type { GraveHordeOptions } from "./graveHordeQte.ts";

const ZOMBIE_SCALE = 7; // 84 x 112 on screen
const CUT_LENGTH = 170;

export function runGraveHordeFighter(scene: Phaser.Scene, options: GraveHordeOptions): Promise<GraveHordeOutcome | null> {
  const R = GRAVE_HORDE_RULES;
  const total = HORDE_TOTAL_MS;
  const durationMs = Math.max(1000, options.durationMs ?? total);
  const leadInMs = Math.max(0, options.leadInMs ?? R.leadInMs);
  const { online, seed } = options;
  const touch = isTouchDevice();
  ensureZombieFrontTexture(scene);
  if (touch) enableMultiTouch(scene);

  return new Promise((resolve) => {
    const horde: Horde = createHorde(seed);
    const necroBot = online ? null : createNecroBot();
    let botClock = 0;
    let lastSnapshot = online?.latest() ?? null;
    let snapshotAt = Date.now();
    const shown = new Set<number>(); // results already animated
    const sprites = new Map<number, Phaser.GameObjects.Image>();
    let ended = false;
    let finished = false;
    let raf = 0;
    const timers: number[] = [];

    const layer = scene.add.container(0, 0).setDepth(DEPTH);
    // Mostly dark: the board barely shows through, with a darker edge.
    layer.add(scene.add.rectangle(0, 0, GAME_WIDTH, GAME_HEIGHT, 0x040506, 0.95).setOrigin(0, 0).setInteractive());
    const vignette = scene.add.graphics();
    for (let i = 0; i < 8; i++) {
      vignette.lineStyle(40, 0x000000, 0.12).strokeRect(i * 20, i * 20, GAME_WIDTH - i * 40, GAME_HEIGHT - i * 40);
    }
    layer.add(vignette);
    const flash = scene.add.rectangle(0, 0, GAME_WIDTH, GAME_HEIGHT, 0xc0201a, 0).setOrigin(0, 0);

    // --- HUD ----------------------------------------------------------------------------------
    const title = text(scene, GAME_WIDTH / 2, 26, "GRAVE HORDE", 24, "#a8f0b8").setStroke("#000000", 6);
    const sub = text(scene, GAME_WIDTH / 2, 52, `${options.necromancer.who} is raising the dead…`, 14, TEXT.muted);
    const barTrack = scene.add.rectangle(GAME_WIDTH / 2, 74, 520, 8, 0x1a1b1e, 1).setStrokeStyle(2, UI_COLORS.edge);
    const barFill = scene.add.rectangle(GAME_WIDTH / 2 - 260, 74, 520, 8, 0x7dff9a, 1).setOrigin(0, 0.5);
    const hearts = scene.add.graphics();
    const cutText = text(scene, 120, 40, "0 cut down", 16, TEXT.muted);
    if (!online) layer.add(text(scene, 120, 62, "(CPU Necromancer)", 12, TEXT.muted));
    const zombies = scene.add.container(0, 0);
    const cues = scene.add.graphics(); // cut lines and rings
    const trail = scene.add.graphics(); // my drag
    const banner = text(scene, GAME_WIDTH / 2, GAME_HEIGHT / 2 - 20, "", 60, "#ffe9a8").setStroke("#000000", 9);
    const bannerSub = text(scene, GAME_WIDTH / 2, GAME_HEIGHT / 2 + 40, "", 24, TEXT.white).setStroke("#000000", 6);
    layer.add([title, sub, barTrack, barFill, hearts, cutText, zombies, cues, trail, flash, banner, bannerSub]);

    // --- time -------------------------------------------------------------------------------------
    const start = Date.now();
    const playStart = start + leadInMs;
    const clock = (now: number): number => now - playStart + (total - durationMs);
    const serverClock = (now: number): number => (lastSnapshot ? lastSnapshot.t + (now - snapshotAt) : clock(now));
    const nowT = (now: number): number => (online ? serverClock(now) : Math.min(total, clock(now)));
    const giveUpAt = playStart + durationMs + (online ? R.graceMs + 1500 : 0);

    // --- slashing -----------------------------------------------------------------------------------
    const hitZone = scene.add.rectangle(0, 0, GAME_WIDTH, GAME_HEIGHT, 0xffffff, 0.001).setOrigin(0, 0).setInteractive();
    layer.addAt(hitZone, 2);
    let drag: { x: number; y: number; points: Phaser.Math.Vector2[]; fired: boolean } | null = null;
    hitZone.on("pointerdown", (p: Phaser.Input.Pointer) => {
      drag = { x: p.worldX, y: p.worldY, points: [new Phaser.Math.Vector2(p.worldX, p.worldY)], fired: false };
    });
    hitZone.on("pointermove", (p: Phaser.Input.Pointer) => {
      if (!drag || !p.isDown) return;
      drag.points.push(new Phaser.Math.Vector2(p.worldX, p.worldY));
      drawTrail(drag.points, 1);
      if (drag.fired || Math.hypot(p.worldX - drag.x, p.worldY - drag.y) < R.minSwipePx) return;
      // Long enough: that's the slash. Extend it a little past the finger.
      drag.fired = true;
      const dx = p.worldX - drag.x;
      const dy = p.worldY - drag.y;
      const k = 1 + 40 / Math.hypot(dx, dy);
      doSlash({ x0: drag.x, y0: drag.y, x1: drag.x + dx * k, y1: drag.y + dy * k });
    });
    const release = (): void => {
      if (drag) fadeTrail();
      drag = null;
    };
    hitZone.on("pointerup", release);
    hitZone.on("pointerout", release);

    const drawTrail = (points: Phaser.Math.Vector2[], alpha: number): void => {
      trail.clear();
      if (points.length < 2) return;
      trail.lineStyle(12, 0xffffff, 0.25 * alpha).strokePoints(points);
      trail.lineStyle(4, 0xffffff, 0.95 * alpha).strokePoints(points);
    };
    const fadeTrail = (): void => {
      scene.tweens.killTweensOf(trail);
      trail.setAlpha(1);
      scene.tweens.add({ targets: trail, alpha: 0, duration: 220, onComplete: () => trail.clear().setAlpha(1) });
    };

    const doSlash = (s: Segment): void => {
      if (Date.now() < playStart || ended) return;
      playSfx("card");
      const t = nowT(Date.now());
      if (online) online.send({ slash: [Math.round(s.x0), Math.round(s.y0), Math.round(s.x1), Math.round(s.y1)], t: Math.round(t) });
      slash(horde, s, t); // online: shown at once; the server's next snapshot confirms it
    };

    // --- how to play --------------------------------------------------------------------------------
    const intro =
      leadInMs > 0
        ? qteIntro(scene, GAME_WIDTH / 2, GAME_HEIGHT / 2, {
            title: "YOU FIGHT",
            color: "#bcd6ff",
            goal: `Cut along the red line once it's fully visible — ${R.lives} hits and you fall!`,
            keys: [],
            demo: slashDemo,
            demoLabel: touch ? "Swipe through it like this:" : "Drag through it like this:",
            touch,
          })
        : null;
    if (intro) layer.add(intro.container);

    // --- the loop -----------------------------------------------------------------------------------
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
        banner.setText("GO!");
        timers.push(window.setTimeout(() => !ended && banner.active && banner.setText(""), 450));
        playSfx("ultimate");
      }
      if (started && !ended) advance(now);
      draw(now);
      if (ended) return void (raf = 0);
      if (now >= giveUpAt) return end(null);
      raf = window.requestAnimationFrame(frameTick);
    };

    const advance = (now: number): void => {
      if (online) {
        const snap = online.latest();
        if (snap && snap !== lastSnapshot) {
          lastSnapshot = snap;
          snapshotAt = now;
          applyHordeSnapshot(horde, snap);
        }
        if (horde.outcome) end(horde.outcome);
        return;
      }
      const t = Math.min(total, clock(now));
      for (; botClock <= t; botClock += 10) if (necroBot) necroBotStep(necroBot, horde, botClock);
      settleAttacks(horde, t);
      if (isHordeOver(horde, t)) end(horde.outcome);
    };

    // --- drawing ------------------------------------------------------------------------------------
    const draw = (now: number): void => {
      const t = nowT(now);
      const left = Date.now() < playStart ? R.durationMs : Math.max(0, R.durationMs - t);
      barFill.width = 520 * (left / R.durationMs);
      barFill.fillColor = left < R.durationMs * 0.3 ? RED : 0x7dff9a;

      cues.clear();
      for (const z of horde.zombies) {
        let sprite = sprites.get(z.id);
        if (z.result) {
          if (!shown.has(z.id)) {
            shown.add(z.id);
            resultFx(z, sprite ?? null);
          }
          continue;
        }
        if (t < fadeStartsAt(z)) continue; // still on its way
        if (!sprite) {
          sprite = scene.add.image(z.spot.x, z.spot.y, ZOMBIE_FRONT).setScale(ZOMBIE_SCALE).setAlpha(0);
          zombies.add(sprite);
          sprites.set(z.id, sprite);
        }
        const fade = Phaser.Math.Clamp((t - fadeStartsAt(z)) / R.fadeMs, 0, 1);
        const open = t >= promptOpensAt(z);
        // Sways a little while it comes in; looms once it's in reach.
        sprite.setAlpha(fade).setScale(ZOMBIE_SCALE * (0.85 + 0.15 * fade)).setX(z.spot.x + Math.sin((now + z.id * 300) / 260) * (open ? 2 : 5));
        drawCutLine(cues, z.spot.x, z.spot.y, dirAngleDeg(z.dir), CUT_LENGTH, fade * (open ? 1 : 0.6));
        if (open) {
          const k = Phaser.Math.Clamp((t - promptOpensAt(z)) / R.parryWindowMs, 0, 1);
          cues.lineStyle(5, k > 0.6 ? RED : GOLD, 1);
          cues.beginPath();
          cues.arc(z.spot.x, z.spot.y, 92, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * (1 - k), false);
          cues.strokePath();
        }
      }

      cutText.setText(`${horde.zombies.filter((z) => z.result === "parried").length} cut down`);
      hearts.clear();
      for (let i = 0; i < R.lives; i++) {
        const x = GAME_WIDTH - 150 + i * 38;
        const y = 36;
        const alive = i < horde.lives;
        hearts.fillStyle(alive ? 0xe0483a : 0x2a2c31, 1);
        hearts.fillCircle(x - 7, y - 3, 8).fillCircle(x + 7, y - 3, 8).fillTriangle(x - 15, y + 1, x + 15, y + 1, x, y + 17);
      }
    };

    // Cut down: it flashes white and falls apart. Hit: it lunges at you.
    const resultFx = (z: Zombie, sprite: Phaser.GameObjects.Image | null): void => {
      if (z.result === "parried") {
        if (sprite) {
          sprite.setTint(0xffffff);
          scene.tweens.add({ targets: sprite, alpha: 0, angle: z.dir % 2 ? 20 : -20, y: sprite.y + 30, duration: 300, onComplete: () => sprite.destroy() });
        }
        burst(scene, layer, z.spot.x, z.spot.y, [0xd5d9e2, 0x7fa06a], 14, 50);
        playSfx("shield");
        return;
      }
      if (sprite) {
        scene.tweens.add({ targets: sprite, scale: ZOMBIE_SCALE * 1.8, alpha: 0, duration: 240, ease: "Quad.easeIn", onComplete: () => sprite.destroy() });
      }
      flash.setAlpha(0.45);
      scene.tweens.add({ targets: flash, alpha: 0, duration: 380 });
      scene.cameras.main.shake(160, 0.008);
      playSfx("hit");
    };

    // --- end ------------------------------------------------------------------------------------------
    const end = (result: GraveHordeOutcome | null): void => {
      if (ended || finished) return;
      ended = true;
      if (raf) window.cancelAnimationFrame(raf);
      raf = 0;
      draw(Date.now());
      if (result === "overwhelmed") {
        banner.setText("OVERWHELMED!").setColor("#ff8a7a");
        bannerSub.setText(`Army of the Dead: +${R.overwhelmedBonus.summons} Skeleton, +${R.overwhelmedBonus.damage} damage`);
      } else if (result === "survived") {
        banner.setText("SURVIVED!").setColor("#bcd6ff");
        bannerSub.setText("Army of the Dead as usual");
      } else {
        banner.setText("TIME!");
        bannerSub.setText("");
      }
      scene.tweens.add({ targets: banner, scale: { from: 1.4, to: 1 }, duration: 220, ease: "Back.easeOut" });
      timers.push(window.setTimeout(() => finish(result), 1500));
    };

    const finish = (result: GraveHordeOutcome | null): void => {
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
