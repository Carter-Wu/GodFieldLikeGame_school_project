// Pyromancer's ultimate QTE overlay, "Lava Climb" (rules and physics:
// src/model/lavaClimb.ts). The board dims and a tall tower panel opens in
// the middle: the Pyromancer mashes SPACE to make the lava rise faster, the
// knight (the opponent) climbs with the arrow keys to stay above it for
// LAVA_CLIMB_RULES.durationMs.
//
// Who drives what:
// - vs CPU, you're the Pyromancer: you mash, a CPU climber plays the knight.
// - vs CPU, you're the knight: you climb, a CPU masher taps.
// - online, you're the knight: your browser runs the climb, with the
//   Pyromancer's taps arriving through the server (`online.remoteTaps`),
//   and sends snapshots back (`online.sendSnapshot`). Its outcome counts.
// - online, you're the Pyromancer: you mash (`online.sendTaps`) and watch
//   the knight and lava from the climber's snapshots (`online.latestSnapshot`).
//
// Keyboard: SPACE (Pyromancer); ← → / A D to move and ↑ / W to jump (knight).
// On touch screens, on-screen buttons appear for whichever role you play.
// Timing runs on real time, like the clash overlay.

import Phaser from "phaser";
import {
  applySnapshot,
  botInput,
  createClimberBot,
  createLavaClimb,
  createTapperBot,
  lavaClimbMultiplier,
  lavaSpeed,
  snapshotOf,
  stepLavaClimb,
  tapperTaps,
  LAVA_CLIMB_RULES,
  type ClimbInput,
  type ClimbSnapshot,
  type LavaClimb,
  type LavaClimbOutcome,
} from "../model/lavaClimb.ts";
import { playSfx } from "../fx/sound.ts";
import { GAME_HEIGHT, GAME_WIDTH, TEXT, UI_COLORS } from "./theme.ts";
import { sideBadge, text, type ClashSide } from "./ultimateClash.ts";
import {
  burst,
  enableMultiTouch,
  ensureKnightTextures,
  isTouchDevice,
  qteIntro,
  touchPad,
  KNIGHT_FRAMES,
  QTE_BLUE as BLUE,
  QTE_DEPTH as DEPTH,
  QTE_GOLD as GOLD,
  QTE_RED as RED,
  QTE_SEND_EVERY_MS as SEND_EVERY_MS,
} from "./qteParts.ts";

export type LavaClimbRole = "pyro" | "climber";

export interface LavaClimbOnline {
  // Pyromancer: my tap total so far, and the climber's latest snapshot.
  sendTaps?: (total: number) => void;
  latestSnapshot?: () => ClimbSnapshot | null;
  // Climber: the Pyromancer's tap total so far, and my snapshot to relay.
  remoteTaps?: () => number;
  sendSnapshot?: (snapshot: ClimbSnapshot) => void;
}

export interface LavaClimbOptions {
  seed: number;
  role: LavaClimbRole; // which side this player plays
  pyro: ClashSide;
  climber: ClashSide;
  durationMs?: number;
  leadInMs?: number;
  online?: LavaClimbOnline; // absent = vs CPU
}

const PANEL_W = LAVA_CLIMB_RULES.width;
const PANEL_H = 600;
const PANEL_X = (GAME_WIDTH - PANEL_W) / 2;
const PANEL_Y = 92;
const PANEL_BOTTOM = PANEL_Y + PANEL_H;
const KNIGHT_SCALE = 2;

// Resolves with the outcome, or null when an online Pyromancer never heard
// one (the server then settles it).
export function runLavaClimb(scene: Phaser.Scene, options: LavaClimbOptions): Promise<LavaClimbOutcome | null> {
  const R = LAVA_CLIMB_RULES;
  const durationMs = Math.max(1000, options.durationMs ?? R.durationMs);
  const leadInMs = Math.max(0, options.leadInMs ?? R.leadInMs);
  const { role, online } = options;
  const remoteView = role === "pyro" && !!online?.latestSnapshot; // online Pyromancer: just watches
  const touch = isTouchDevice();
  ensureKnightTextures(scene);
  if (touch) enableMultiTouch(scene);

  return new Promise((resolve) => {
    const climb: LavaClimb = createLavaClimb(options.seed);
    const bot = role === "pyro" && !remoteView ? createClimberBot(R.cpuSkillMin + Math.random() * (R.cpuSkillMax - R.cpuSkillMin)) : null;
    const tapper = role === "climber" && !online?.remoteTaps ? createTapperBot() : null;
    const input: ClimbInput = { left: false, right: false, jump: false };
    let myTaps = 0; // Pyromancer: taps pressed
    let pendingTaps = 0; // Pyromancer vs CPU: pressed, not yet stepped in
    let live = false;
    let finished = false;
    let ended = false; // the climb is over (result banner showing)
    let outcome: LavaClimbOutcome | null = null;
    let camBottom = -60;
    let lastSent = 0;
    let raf = 0;
    const timers: number[] = [];

    const layer = scene.add.container(0, 0).setDepth(DEPTH);
    const dim = scene.add.rectangle(0, 0, GAME_WIDTH, GAME_HEIGHT, 0x070709, 0.8).setOrigin(0, 0).setInteractive();
    layer.add(dim);

    // --- header + timer bar ------------------------------------------------------
    const title = text(scene, GAME_WIDTH / 2, 34, "CATACLYSM — LAVA CLIMB", 32, "#ffcf8a").setStroke("#000000", 7);
    layer.add(title);
    scene.tweens.add({ targets: title, scale: { from: 0.7, to: 1 }, duration: 260, ease: "Back.easeOut" });
    const barTrack = scene.add.rectangle(GAME_WIDTH / 2, 72, PANEL_W, 10, 0x1a1b1e, 1).setStrokeStyle(2, UI_COLORS.edge);
    const barFill = scene.add.rectangle(PANEL_X, 72, PANEL_W, 10, GOLD, 1).setOrigin(0, 0.5);
    layer.add([barTrack, barFill]);

    // --- the tower panel ------------------------------------------------------------
    const frame = scene.add.graphics();
    frame.fillStyle(0x000000, 0.55).fillRoundedRect(PANEL_X - 10, PANEL_Y - 6, PANEL_W + 20, PANEL_H + 16, 12);
    frame.lineStyle(3, UI_COLORS.bronze, 1).strokeRoundedRect(PANEL_X - 6, PANEL_Y - 4, PANEL_W + 12, PANEL_H + 10, 10);
    const world = scene.add.graphics(); // walls, platforms, lava: redrawn each frame
    const knight = scene.add.image(0, 0, KNIGHT_FRAMES.idle).setOrigin(0.5, 1).setScale(KNIGHT_SCALE);
    const lavaFront = scene.add.graphics(); // lava drawn over the knight's feet
    const below = text(scene, GAME_WIDTH / 2, PANEL_BOTTOM - 16, "", 15, "#ffb27a").setStroke("#000000", 4);
    const banner = text(scene, GAME_WIDTH / 2, PANEL_Y + PANEL_H * 0.4, "", 64, "#ffe9a8").setStroke("#000000", 9);
    const bannerSub = text(scene, GAME_WIDTH / 2, PANEL_Y + PANEL_H * 0.4 + 62, "", 24, TEXT.white).setStroke("#000000", 6);
    layer.add([frame, world, knight, lavaFront, below, banner, bannerSub]);

    // --- the two sides ----------------------------------------------------------------
    const leftX = PANEL_X / 2;
    const rightX = GAME_WIDTH - PANEL_X / 2;
    const youPyro = role === "pyro";
    layer.add(sideBadge(scene, leftX, 170, options.pyro, RED));
    layer.add(sideBadge(scene, rightX, 170, options.climber, BLUE));
    layer.add(text(scene, leftX, 322, "Raise the lava!", 22, "#ffcf8a").setStroke("#000000", 5));
    layer.add(text(scene, rightX, 322, "Climb to survive!", 22, "#bcd6ff").setStroke("#000000", 5));
    layer.add(text(scene, leftX, 352, touch && youPyro ? "Tap MASH" : "Mash SPACE", 16, TEXT.muted));
    layer.add(text(scene, rightX, 352, touch && !youPyro ? "◀ ▶ move   ▲ jump" : "← → move   ↑ jump", 16, TEXT.muted));
    const tapCounter = text(scene, leftX, 410, "0", 44, TEXT.white).setStroke("#000000", 6);
    const tapLabel = text(scene, leftX, 446, "taps", 14, TEXT.muted);
    const heatTrack = scene.add.rectangle(leftX, 476, 200, 10, 0x1a1b1e, 1).setStrokeStyle(2, UI_COLORS.edge);
    const heatFill = scene.add.rectangle(leftX - 100, 476, 0, 10, 0xff7a2f, 1).setOrigin(0, 0.5);
    const heightText = text(scene, rightX, 410, "0 m", 44, TEXT.white).setStroke("#000000", 6);
    const heightLabel = text(scene, rightX, 446, "height", 14, TEXT.muted);
    layer.add([tapCounter, tapLabel, heatTrack, heatFill, heightText, heightLabel]);
    if (role === "pyro" && !online) layer.add(text(scene, rightX, 486, "(CPU knight)", 13, TEXT.muted));
    if (role === "climber" && !online) layer.add(text(scene, leftX, 506, "(CPU masher)", 13, TEXT.muted));

    // --- touch buttons ------------------------------------------------------------------
    const pressedPads = { left: 0, right: 0, jump: 0 }; // pointers holding each pad
    if (touch && role === "climber") {
      layer.add(touchPad(scene, 110, 610, "◀", (down) => (pressedPads.left += down ? 1 : -1)));
      layer.add(touchPad(scene, 250, 610, "▶", (down) => (pressedPads.right += down ? 1 : -1)));
      layer.add(touchPad(scene, GAME_WIDTH - 140, 610, "▲", (down) => (pressedPads.jump += down ? 1 : -1)));
    }
    if (touch && role === "pyro") {
      layer.add(touchPad(scene, leftX, 600, "MASH!", (down) => down && tap(), 80));
    }

    // --- input ----------------------------------------------------------------------------
    const keys = { left: false, right: false, jump: false };
    let spaceHeld = false;
    const tap = (): void => {
      if (!live || finished || role !== "pyro") return;
      myTaps += 1;
      pendingTaps += 1;
      tapCounter.setText(String(myTaps));
      scene.tweens.killTweensOf(tapCounter);
      tapCounter.setScale(1.25);
      scene.tweens.add({ targets: tapCounter, scale: 1, duration: 110 });
      if (myTaps % 4 === 1) playSfx("card");
    };
    const keyOf = (event: KeyboardEvent): keyof typeof keys | "space" | null => {
      switch (event.code) {
        case "ArrowLeft":
        case "KeyA":
          return "left";
        case "ArrowRight":
        case "KeyD":
          return "right";
        case "ArrowUp":
        case "KeyW":
          return "jump";
        case "Space":
          return "space";
        default:
          return event.key === " " ? "space" : null;
      }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      const key = keyOf(event);
      if (!key) return;
      event.preventDefault(); // no page scrolling / button clicks
      if (key === "space") {
        if (event.repeat || spaceHeld) return;
        spaceHeld = true;
        tap();
        return;
      }
      keys[key] = true;
    };
    const onKeyUp = (event: KeyboardEvent): void => {
      const key = keyOf(event);
      if (key === "space") spaceHeld = false;
      else if (key) keys[key] = false;
    };
    const onBlur = (): void => {
      spaceHeld = false;
      keys.left = keys.right = keys.jump = false;
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", onBlur);

    // --- timeline ---------------------------------------------------------------------------
    const start = Date.now();
    const climbStart = start + leadInMs;
    // Online Pyromancer: wait a little past the end for the climber's result.
    const giveUpAt = climbStart + durationMs + (remoteView ? R.graceMs : 0);
    playSfx("cutin");

    // How to play, for the whole countdown: role, keys, goal.
    const intro =
      leadInMs > 0
        ? qteIntro(scene, GAME_WIDTH / 2, PANEL_Y + PANEL_H * 0.42, {
            ...(role === "pyro"
              ? {
                  title: "YOU RAISE THE LAVA",
                  color: "#ffcf8a",
                  goal: "Mash fast — catch the knight before time runs out!",
                  keys: touch ? [{ cap: "MASH!", label: "tap fast" }] : [{ cap: "SPACE", label: "mash it" }],
                }
              : {
                  title: "YOU CLIMB",
                  color: "#bcd6ff",
                  goal: "Climb the platforms — stay above the lava!",
                  keys: touch
                    ? [{ cap: "◀", label: "left" }, { cap: "▶", label: "right" }, { cap: "▲", label: "jump (hold = higher)" }]
                    : [{ cap: "←", label: "left" }, { cap: "→", label: "right" }, { cap: "↑", label: "jump (hold = higher)" }],
                }),
            touch,
          })
        : null;
    if (intro) layer.add(intro.container);

    const frameTick = (): void => {
      if (finished) return;
      if (!layer.active) return finish(null);
      const now = Date.now();
      if (now < climbStart) {
        intro?.setCount(Math.max(1, Math.ceil((climbStart - now) / 1000)));
      } else if (!live && !ended) {
        live = true;
        intro?.close();
        banner.setText("GO!");
        timers.push(window.setTimeout(() => !ended && banner.active && banner.setText(""), 450));
        playSfx("ultimate");
      }

      if (live && !ended) advance(now);
      draw(now);
      if (ended) return void (raf = 0);
      if (now >= giveUpAt) {
        // Online Pyromancer never got a result: show the time-up and let the server settle it.
        end(null);
        return;
      }
      raf = window.requestAnimationFrame(frameTick);
    };

    // Run the climb up to `now`.
    const advance = (now: number): void => {
      const elapsed = Math.min(durationMs, now - climbStart);
      if (remoteView) {
        const snap = online!.latestSnapshot!();
        if (snap) applySnapshot(climb, snap);
        if (online!.sendTaps && (now - lastSent >= SEND_EVERY_MS || pendingTaps > 0)) {
          online!.sendTaps(myTaps);
          lastSent = now;
          pendingTaps = 0;
        }
        if (climb.outcome) end(climb.outcome);
        return;
      }
      // Local climb: fixed steps until caught up. A tab that was hidden (no
      // frames) replays every missed step with the inputs it has now, so
      // hiding it doesn't skip the lava -- the climb only ends through
      // stepLavaClimb. A shortened window (joined late online) starts the
      // climb that far in.
      const climbTime = Math.min(R.durationMs, elapsed + (R.durationMs - durationMs));
      let steps = 0;
      while (climb.elapsedMs < climbTime - 0.5 && !climb.outcome) {
        let taps = 0;
        if (role === "pyro") {
          taps = pendingTaps;
          pendingTaps = 0;
        } else if (tapper) {
          taps = tapperTaps(tapper, climb.elapsedMs);
        } else if (online?.remoteTaps) {
          taps = Math.max(0, online.remoteTaps() - climb.taps);
        }
        const step = bot
          ? botInput(bot, climb)
          : {
              left: keys.left || pressedPads.left > 0,
              right: keys.right || pressedPads.right > 0,
              jump: keys.jump || pressedPads.jump > 0,
            };
        Object.assign(input, step);
        const wasGround = climb.knight.onGround;
        stepLavaClimb(climb, input, taps);
        if (steps < 3 && wasGround && !climb.knight.onGround && climb.knight.vy > 0) playSfx("draw");
        steps++;
      }
      if (online?.sendSnapshot && (now - lastSent >= SEND_EVERY_MS || climb.outcome)) {
        online.sendSnapshot(snapshotOf(climb));
        lastSent = now;
      }
      if (climb.outcome) end(climb.outcome);
    };

    // --- drawing ---------------------------------------------------------------------------------
    const screenY = (h: number): number => PANEL_BOTTOM - (h - camBottom);
    const draw = (now: number): void => {
      const k = climb.knight;
      // Camera: the knight sits low in the panel; the lava stays in view
      // while it's within reach.
      const target = Math.max(k.h - 380, Math.min(k.h - 230, climb.lava - 30));
      camBottom += (target - camBottom) * 0.15;

      world.clear();
      // Back wall with brick rows that scroll with the camera.
      world.fillStyle(0x1b1716, 1).fillRect(PANEL_X, PANEL_Y, PANEL_W, PANEL_H);
      world.lineStyle(1, 0x2b2421, 1);
      const rowH = 32;
      const first = Math.floor(camBottom / rowH);
      for (let r = first; r < first + PANEL_H / rowH + 2; r++) {
        const y = screenY(r * rowH);
        if (y < PANEL_Y || y > PANEL_BOTTOM) continue;
        world.lineBetween(PANEL_X, y, PANEL_X + PANEL_W, y);
        const offset = r % 2 === 0 ? 0 : 32;
        for (let x = offset; x < PANEL_W; x += 64) {
          const top = Math.max(PANEL_Y, y - rowH);
          world.lineBetween(PANEL_X + x, top, PANEL_X + x, y);
        }
      }
      // Heat glow from below.
      const gap = k.h - climb.lava;
      const glow = Phaser.Math.Clamp(1 - gap / 420, 0, 1);
      if (glow > 0) world.fillGradientStyle(0xff5a1f, 0xff5a1f, 0xff5a1f, 0xff5a1f, 0, 0, glow * 0.35, glow * 0.35).fillRect(PANEL_X, PANEL_Y + PANEL_H * 0.45, PANEL_W, PANEL_H * 0.55);

      // Platforms.
      for (const p of climb.platforms) {
        const top = screenY(p.h);
        if (top > PANEL_BOTTOM || top + 14 < PANEL_Y) continue;
        const left = PANEL_X + p.x - p.w / 2;
        const y0 = Math.max(PANEL_Y, top);
        const y1 = Math.min(PANEL_BOTTOM, p.ground ? PANEL_BOTTOM : top + 14);
        if (y1 <= y0) continue;
        world.fillStyle(p.ground ? 0x3b3330 : 0x5d5550, 1).fillRect(left, y0, p.w, y1 - y0);
        if (top >= PANEL_Y) {
          world.fillStyle(p.ground ? 0x57493f : 0x8d8580, 1).fillRect(left, top, p.w, 3);
          if (!p.ground) world.fillStyle(0x3a3431, 1).fillRect(left, Math.min(y1, top + 12), p.w, Math.max(0, y1 - top - 12));
        }
      }

      // Knight.
      const ky = screenY(k.h);
      const kx = PANEL_X + k.x;
      const inView = ky > PANEL_Y + 20 && ky - 32 < PANEL_BOTTOM;
      knight.setVisible(inView && outcome !== "caught");
      knight.setPosition(kx, ky).setFlipX(k.facing < 0);
      const running = k.onGround && k.vx !== 0;
      knight.setTexture(!k.onGround ? KNIGHT_FRAMES.jump : running ? (Math.floor(now / 110) % 2 ? KNIGHT_FRAMES.run1 : KNIGHT_FRAMES.run2) : KNIGHT_FRAMES.idle);

      // Lava, over the knight's feet.
      lavaFront.clear();
      const lavaTop = screenY(climb.lava);
      if (lavaTop < PANEL_BOTTOM) {
        const top = Math.max(PANEL_Y, lavaTop);
        lavaFront.fillStyle(0xb8300c, 1).fillRect(PANEL_X, top, PANEL_W, PANEL_BOTTOM - top);
        lavaFront.fillStyle(0xe2561a, 1).fillRect(PANEL_X, top, PANEL_W, Math.min(26, PANEL_BOTTOM - top));
        // Wavy bright crust.
        const points: Phaser.Math.Vector2[] = [];
        for (let x = 0; x <= PANEL_W; x += 10) {
          const wave = Math.sin(now / 180 + x / 28) * 4 + Math.sin(now / 310 - x / 17) * 2;
          points.push(new Phaser.Math.Vector2(PANEL_X + x, Math.max(PANEL_Y, lavaTop + wave - 4)));
        }
        points.push(new Phaser.Math.Vector2(PANEL_X + PANEL_W, Math.min(PANEL_BOTTOM, top + 10)));
        points.push(new Phaser.Math.Vector2(PANEL_X, Math.min(PANEL_BOTTOM, top + 10)));
        lavaFront.fillStyle(0xffa62b, 1).fillPoints(points, true);
        // Bubbles.
        for (let i = 0; i < 7; i++) {
          const bx = PANEL_X + ((i * 61 + now / 13) % PANEL_W);
          const by = top + 16 + ((i * 37 + now / 40) % Math.max(1, Math.min(120, PANEL_BOTTOM - top - 20)));
          if (by < PANEL_BOTTOM - 4) lavaFront.fillStyle(0xffd27a, 0.7).fillCircle(bx, by, 2 + (i % 3));
        }
      }
      // The lava's below the view: say how far.
      const belowBy = camBottom - climb.lava;
      below.setText(belowBy > 0 && !ended ? `LAVA ↓ ${Math.ceil(belowBy / 40)} m` : "");

      // Side panels.
      const left = live ? Math.max(0, durationMs - (now - climbStart)) : ended ? 0 : durationMs;
      barFill.width = PANEL_W * (left / durationMs);
      barFill.fillColor = left < durationMs * 0.3 ? RED : GOLD;
      if (role !== "pyro") tapCounter.setText(String(climb.taps));
      const speed = lavaSpeed(climb);
      heatFill.width = 200 * Phaser.Math.Clamp((speed - R.lavaBaseSpeed) / R.lavaExtraSpeed, 0, 1);
      heightText.setText(`${Math.max(0, Math.floor(climb.best / 40))} m`);
    };

    // --- end ---------------------------------------------------------------------------------
    const end = (result: LavaClimbOutcome | null): void => {
      if (ended || finished) return;
      ended = true;
      outcome = result;
      live = false;
      if (raf) window.cancelAnimationFrame(raf);
      raf = 0;
      draw(Date.now());
      if (result === "caught") {
        burst(scene, layer, PANEL_X + climb.knight.x, screenY(climb.knight.h) - 14);
        playSfx("hit");
        banner.setText("CONSUMED!").setColor("#ffb27a");
        bannerSub.setText(`Cataclysm ×${lavaClimbMultiplier("caught")}`);
      } else if (result === "escaped") {
        playSfx("shield");
        banner.setText("ESCAPED!").setColor("#bcd6ff");
        bannerSub.setText(`Cataclysm ×${lavaClimbMultiplier("escaped")}`);
      } else {
        banner.setText("TIME!");
        bannerSub.setText("");
      }
      scene.tweens.add({ targets: banner, scale: { from: 1.4, to: 1 }, duration: 220, ease: "Back.easeOut" });
      timers.push(window.setTimeout(() => finish(result), 1300));
    };

    const finish = (result: LavaClimbOutcome | null): void => {
      if (finished) return;
      finished = true;
      live = false;
      if (raf) window.cancelAnimationFrame(raf);
      for (const t of timers) window.clearTimeout(t);
      intro?.close();
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", onBlur);
      scene.events.off("shutdown", onShutdown);
      if (layer.active) {
        scene.tweens.add({ targets: layer, alpha: 0, duration: 200, onComplete: () => layer.destroy(true) });
      }
      resolve(result);
    };
    const onShutdown = (): void => finish(outcome);
    scene.events.once("shutdown", onShutdown);
    raf = window.requestAnimationFrame(frameTick);
  });
}
