// Ultimate clash QTE overlay: both sides fired their ultimate this round, so
// before the round resolves the player mashes for CLASH_RULES.durationMs.
// Purely input + presentation -- it resolves with the press count and the
// caller hands that to the engine (vs CPU) or the server (online).
//
// Layout, top to bottom: "ULTIMATE CLASH!" with both ultimates' names, a
// "get ready to mash SPACE" lead-in with a 3-2-1 countdown, then the big
// `>> MASH! <<` button (chevrons sliding inward), the input hint row
// `[SPACE] / (mouse)`, the press counter and a shrinking timer bar.
//
// Presses: SPACE (one per press -- holding the key counts once) or a
// click / tap on the MASH! button. Each press depresses the button and
// flashes the hint that was used. Timing runs on real time (not the scene
// clock, which the recap speed setting scales).

import Phaser from "phaser";
import { CLASH_RULES } from "../model/engine.ts";
import { classIconKey, ULTIMATE_ICON_KEY } from "../phaserIcons.ts";
import { playSfx } from "../fx/sound.ts";
import { FONT_FAMILY, GAME_HEIGHT, GAME_WIDTH, TEXT, UI_COLORS } from "./theme.ts";

export interface ClashSide {
  who: string; // "You" / "CPU" / an opponent label
  classId: string;
  ultimateName: string;
}

export interface ClashOptions {
  mine: ClashSide;
  theirs: ClashSide;
  durationMs?: number; // mashing window (default CLASH_RULES.durationMs)
  leadInMs?: number; // countdown before it (default CLASH_RULES.leadInMs)
}

const DEPTH = 980; // over the board and settings menu, under the result screen
const GOLD = 0xe0c060;
const RED = 0xff5a4f;
const HINT_IDLE = 0x8e919a;

export function runUltimateClash(scene: Phaser.Scene, options: ClashOptions): Promise<number> {
  const durationMs = Math.max(500, options.durationMs ?? CLASH_RULES.durationMs);
  const leadInMs = Math.max(0, options.leadInMs ?? CLASH_RULES.leadInMs);
  const cx = GAME_WIDTH / 2;
  const cy = GAME_HEIGHT / 2;

  return new Promise((resolve) => {
    let count = 0;
    let live = false;
    let finished = false;
    const timers: number[] = [];

    const layer = scene.add.container(0, 0).setDepth(DEPTH);
    // Dim the board and swallow clicks meant for it.
    const dim = scene.add.rectangle(0, 0, GAME_WIDTH, GAME_HEIGHT, 0x070709, 0.78).setOrigin(0, 0).setInteractive();
    layer.add(dim);

    // --- header: ULTIMATE CLASH! and both ultimates -------------------------
    const title = text(scene, cx, cy - 250, "ULTIMATE CLASH!", 46, "#ffe9a8").setStroke("#000000", 8);
    layer.add(title);
    layer.add(sideBadge(scene, cx - 330, cy - 170, options.mine, GOLD));
    layer.add(sideBadge(scene, cx + 330, cy - 170, options.theirs, RED));
    layer.add(text(scene, cx, cy - 170, "VS", 30, TEXT.white).setStroke("#000000", 6));
    scene.tweens.add({ targets: title, scale: { from: 0.7, to: 1 }, duration: 260, ease: "Back.easeOut" });

    // --- lead-in: get ready + countdown --------------------------------------
    const ready = text(scene, cx, cy - 70, "Get ready to mash SPACE", 26, TEXT.white);
    const countdown = text(scene, cx, cy + 10, "", 72, "#ffe9a8").setStroke("#000000", 8);
    layer.add([ready, countdown]);

    // --- the MASH! button with chevrons ---------------------------------------
    const buttonY = cy + 10;
    const button = scene.add.container(cx, buttonY);
    const buttonBg = scene.add.graphics();
    const drawButton = (pressed: boolean): void => {
      buttonBg.clear();
      buttonBg.fillStyle(0x000000, 0.45).fillRoundedRect(-130, -42 + 8, 260, 84, 18);
      buttonBg.fillStyle(pressed ? 0xc49b3a : UI_COLORS.bronze, 1).fillRoundedRect(-130, -42 + (pressed ? 6 : 0), 260, 84, 18);
      buttonBg.lineStyle(3, UI_COLORS.bronzeHi, 1).strokeRoundedRect(-130, -42 + (pressed ? 6 : 0), 260, 84, 18);
    };
    drawButton(false);
    const buttonText = text(scene, 0, 0, "MASH!", 44, TEXT.white).setStroke("#3a2d12", 6);
    const hitArea = scene.add.rectangle(0, 3, 260, 90, 0xffffff, 0.001).setInteractive({ useHandCursor: true });
    button.add([buttonBg, buttonText, hitArea]);
    const chevronLeft = text(scene, cx - 200, buttonY, ">>", 48, "#ffe9a8").setStroke("#000000", 6);
    const chevronRight = text(scene, cx + 200, buttonY, "<<", 48, "#ffe9a8").setStroke("#000000", 6);
    layer.add([chevronLeft, chevronRight, button]);
    scene.tweens.add({ targets: chevronLeft, x: cx - 180, duration: 260, yoyo: true, repeat: -1, ease: "Sine.easeInOut" });
    scene.tweens.add({ targets: chevronRight, x: cx + 180, duration: 260, yoyo: true, repeat: -1, ease: "Sine.easeInOut" });

    // --- input hint row: [SPACE] / (mouse) --------------------------------------
    const hintY = buttonY + 92;
    const keycap = drawKeycap(scene, cx - 62, hintY);
    const slash = text(scene, cx + 22, hintY, "/", 30, UI_COLORS.muted);
    const mouse = drawMouse(scene, cx + 62, hintY);
    layer.add([keycap.container, slash, mouse.container]);

    // --- counter + timer bar --------------------------------------------------
    const counter = text(scene, cx, hintY + 70, "0", 40, TEXT.white).setStroke("#000000", 6);
    const barW = 420;
    const barY = hintY + 118;
    const barTrack = scene.add.rectangle(cx, barY, barW, 12, 0x1a1b1e, 1).setStrokeStyle(2, UI_COLORS.edge);
    const barFill = scene.add.rectangle(cx - barW / 2, barY, barW, 12, GOLD, 1).setOrigin(0, 0.5);
    layer.add([counter, barTrack, barFill]);

    // Hidden until the countdown ends.
    const mashParts = [button, chevronLeft, chevronRight, keycap.container, slash, mouse.container, counter, barTrack, barFill];
    for (const part of mashParts) part.setAlpha(0);

    // --- presses --------------------------------------------------------------
    const press = (via: "key" | "mouse"): void => {
      if (!live || finished) return;
      count += 1;
      counter.setText(String(count));
      scene.tweens.killTweensOf(counter);
      counter.setScale(1.25);
      scene.tweens.add({ targets: counter, scale: 1, duration: 120 });
      drawButton(true);
      buttonText.setY(6);
      timers.push(
        window.setTimeout(() => {
          if (!buttonBg.active) return;
          drawButton(false);
          buttonText.setY(0);
        }, 70)
      );
      (via === "key" ? keycap : mouse).flash();
      if (count % 4 === 1) playSfx("card");
    };

    // Window listeners, not Phaser's keyboard plugin: that one batches keys
    // once a frame and drops same-timestamp duplicates, so a press could
    // count late or a held key's repeats could slip through. One press per
    // down/up cycle: holding SPACE counts once.
    let spaceHeld = false;
    const isSpace = (event: KeyboardEvent): boolean => event.code === "Space" || event.key === " ";
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!isSpace(event)) return;
      event.preventDefault(); // don't scroll the page or click a focused button
      if (event.repeat || spaceHeld) return;
      spaceHeld = true;
      press("key");
    };
    const onKeyUp = (event: KeyboardEvent): void => {
      if (isSpace(event)) spaceHeld = false;
    };
    const onBlur = (): void => {
      spaceHeld = false; // the keyup may never arrive
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", onBlur);
    hitArea.on("pointerdown", () => press("mouse"));

    // --- timeline (real time) ---------------------------------------------------
    const start = Date.now();
    const mashStart = start + leadInMs;
    const mashEnd = mashStart + durationMs;
    playSfx("cutin");

    const tick = window.setInterval(() => {
      if (!layer.active) return finish();
      const now = Date.now();
      if (now < mashStart) {
        const left = Math.ceil(((mashStart - now) / Math.max(1, leadInMs)) * 3);
        countdown.setText(String(Math.max(1, Math.min(3, left))));
        return;
      }
      if (!live) {
        live = true;
        ready.setVisible(false);
        countdown.setVisible(false);
        for (const part of mashParts) part.setAlpha(1);
        scene.tweens.add({ targets: button, scale: { from: 1.3, to: 1 }, duration: 200, ease: "Back.easeOut" });
        playSfx("ultimate");
      }
      const left = Math.max(0, mashEnd - now);
      barFill.width = barW * (left / durationMs);
      barFill.fillColor = left < durationMs * 0.3 ? RED : GOLD;
      if (left <= 0) finish();
    }, 30);

    const finish = (): void => {
      if (finished) return;
      finished = true;
      live = false;
      window.clearInterval(tick);
      for (const t of timers) window.clearTimeout(t);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", onBlur);
      scene.events.off("shutdown", finish);
      if (layer.active) {
        buttonText.setText("TIME!");
        scene.tweens.add({
          targets: layer,
          alpha: 0,
          delay: 350,
          duration: 200,
          onComplete: () => layer.destroy(true),
        });
      }
      resolve(count);
    };
    scene.events.once("shutdown", finish);
  });
}

// --- pieces ---------------------------------------------------------------------

export function text(scene: Phaser.Scene, x: number, y: number, value: string, size: number, color: string): Phaser.GameObjects.Text {
  return scene.add
    .text(x, y, value, { fontFamily: FONT_FAMILY, fontSize: `${size}px`, fontStyle: "800", color })
    .setOrigin(0.5);
}

export function sideBadge(scene: Phaser.Scene, x: number, y: number, side: ClashSide, color: number): Phaser.GameObjects.Container {
  const badge = scene.add.container(x, y);
  const glow = scene.add.circle(0, -6, 46, color, 0.25).setBlendMode(Phaser.BlendModes.ADD);
  badge.add(glow);
  const key = scene.textures.exists(classIconKey(side.classId)) ? classIconKey(side.classId) : ULTIMATE_ICON_KEY;
  if (scene.textures.exists(key)) badge.add(scene.add.image(0, -6, key).setDisplaySize(72, 72));
  badge.add(text(scene, 0, 50, side.who.toUpperCase(), 14, `#${color.toString(16).padStart(6, "0")}`));
  badge.add(text(scene, 0, 74, side.ultimateName, 20, TEXT.white).setStroke("#000000", 4));
  scene.tweens.add({ targets: glow, scale: { from: 0.9, to: 1.15 }, duration: 500, yoyo: true, repeat: -1 });
  return badge;
}

interface Hint {
  container: Phaser.GameObjects.Container;
  flash: () => void;
}

// A keyboard key: rounded rect with "SPACE" on it.
function drawKeycap(scene: Phaser.Scene, x: number, y: number): Hint {
  const container = scene.add.container(x, y);
  const g = scene.add.graphics();
  const draw = (color: number, pressed: boolean): void => {
    g.clear();
    g.fillStyle(0x000000, 0.5).fillRoundedRect(-58, -20 + 5, 116, 40, 8);
    g.fillStyle(0x2a2c31, 1).fillRoundedRect(-58, -20 + (pressed ? 4 : 0), 116, 40, 8);
    g.lineStyle(2, color, 1).strokeRoundedRect(-58, -20 + (pressed ? 4 : 0), 116, 40, 8);
  };
  draw(HINT_IDLE, false);
  const label = text(scene, 0, 0, "SPACE", 17, TEXT.body);
  container.add([g, label]);
  let timer = 0;
  return {
    container,
    flash: () => {
      draw(GOLD, true);
      label.setY(4).setColor("#ffe9a8");
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (!g.active) return;
        draw(HINT_IDLE, false);
        label.setY(0).setColor(TEXT.body);
      }, 90);
    },
  };
}

// A mouse with its left button highlighted.
function drawMouse(scene: Phaser.Scene, x: number, y: number): Hint {
  const container = scene.add.container(x, y);
  const g = scene.add.graphics();
  const draw = (color: number, lit: boolean): void => {
    g.clear();
    g.fillStyle(0x2a2c31, 1).fillRoundedRect(-14, -21, 28, 42, 13);
    g.fillStyle(lit ? GOLD : 0x6b6e76, 1).fillRoundedRect(-14, -21, 14, 18, { tl: 13, tr: 0, bl: 0, br: 0 });
    g.lineStyle(2, color, 1).strokeRoundedRect(-14, -21, 28, 42, 13);
    g.lineBetween(0, -21, 0, -3);
    g.lineBetween(-14, -3, 14, -3);
  };
  draw(HINT_IDLE, false);
  container.add(g);
  let timer = 0;
  return {
    container,
    flash: () => {
      draw(GOLD, true);
      container.setScale(1.12);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (!g.active) return;
        draw(HINT_IDLE, false);
        container.setScale(1);
      }, 90);
    },
  };
}
