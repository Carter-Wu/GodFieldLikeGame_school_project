// Black Mage's ultimate QTE overlay, "Shadow Barrage" (rules:
// src/model/shadowBarrage.ts). The board dims and a wide panel opens: the
// Black Mage on the left under the combo to copy, the opponent on the right
// behind a forcefield. Each correct key casts a dark sphere; each sphere
// drops two matching targets in front of the forcefield, and clicking both
// before the sphere lands blocks it.
//
// Who drives what:
// - vs CPU: you play your side; a CPU Black Mage types, or a CPU shield clicks.
// - online: the server settles it (server/BattleRoom.ts). Your inputs go to
//   it (`online.send`) and its snapshots come back (`online.latest`). The
//   Black Mage's own combo and casts are shown at once (predicted locally
//   from the same seed); hits and blocks come from the server. The shield's
//   clicks show at once too.
//
// Keyboard (Black Mage): the arrow keys (or W A S D). Shield: click / tap the
// targets. Touch screens get arrow buttons for the Black Mage.

import Phaser from "phaser";
import {
  applyBarrageSnapshot,
  barrageOutcome,
  clickTarget,
  createBarrage,
  createMageBot,
  createShieldBot,
  currentCombo,
  hitShare,
  isBarrageOver,
  mageBotKey,
  pressKey,
  settleSpheres,
  shadowBarrageMultiplier,
  shieldBotClick,
  targetsFor,
  ARROW_GLYPHS,
  BARRAGE_TOTAL_MS,
  SHADOW_BARRAGE_RULES,
  type Barrage,
  type BarrageInput,
  type BarrageSnapshot,
  type ShadowBarrageOutcome,
  type Sphere,
} from "../model/shadowBarrage.ts";
import { playSfx } from "../fx/sound.ts";
import { GAME_HEIGHT, GAME_WIDTH, TEXT, UI_COLORS } from "./theme.ts";
import { text, type ClashSide } from "./ultimateClash.ts";
import {
  burst,
  enableMultiTouch,
  ensureKnightTextures,
  ensureMageTextures,
  isTouchDevice,
  qteIntro,
  touchPad,
  KNIGHT_FRAMES,
  MAGE_FRAMES,
  QTE_DEPTH as DEPTH,
  QTE_GOLD as GOLD,
  QTE_RED as RED,
} from "./qteParts.ts";

export type ShadowBarrageRole = "mage" | "shield";

export interface ShadowBarrageOnline {
  send: (input: BarrageInput) => void;
  latest: () => BarrageSnapshot | null;
}

export interface ShadowBarrageOptions {
  seed: number;
  role: ShadowBarrageRole;
  mage: ClashSide;
  shield: ClashSide;
  durationMs?: number; // shorter than the rules' total = joined late, that far in
  leadInMs?: number;
  online?: ShadowBarrageOnline; // absent = vs CPU
}

const PANEL_W = 960;
const PANEL_H = 420;
const PANEL_X = (GAME_WIDTH - PANEL_W) / 2;
const PANEL_Y = 96;
const MAGE_X = PANEL_X + 110;
const GROUND_Y = PANEL_Y + PANEL_H - 40;
const CAST_FROM = { x: PANEL_X + 160, y: GROUND_Y - 110 };
const FIELD_X = PANEL_X + 610; // the forcefield's face
const SHIELDER_X = PANEL_X + PANEL_W - 80;
// Where targets appear: in front of the forcefield, on the opponent's side.
const AREA = { x: FIELD_X + 30, y: PANEL_Y + 30, w: PANEL_W - 610 - 60, h: PANEL_H - 60 };
const TARGET_R = 30;
const COMBO_Y = PANEL_Y + 48;
const COMBO_X = PANEL_X + 300;
const CAP = 58;
// Each sphere and its targets share a color, so they're easy to match.
const PAIR_COLORS = [0xb47cff, 0x5fd3ff, 0xffd25f, 0x7dff9a, 0xff7ad9, 0xff9a4a];

export function runShadowBarrage(scene: Phaser.Scene, options: ShadowBarrageOptions): Promise<ShadowBarrageOutcome | null> {
  const R = SHADOW_BARRAGE_RULES;
  const total = BARRAGE_TOTAL_MS;
  const durationMs = Math.max(1000, options.durationMs ?? total);
  const leadInMs = Math.max(0, options.leadInMs ?? R.leadInMs);
  const { role, online, seed } = options;
  const youMage = role === "mage";
  const touch = isTouchDevice();
  ensureMageTextures(scene);
  ensureKnightTextures(scene);
  if (touch) enableMultiTouch(scene);

  return new Promise((resolve) => {
    const barrage: Barrage = createBarrage(seed); // vs CPU: the game; online: my view of it
    const predicted: Barrage = createBarrage(seed); // online mage: my own combo and casts, at once
    const mageBot = !online && !youMage ? createMageBot() : null;
    const shieldBot = !online && youMage ? createShieldBot() : null;
    let botClock = 0; // vs CPU: how far the bots have played
    let lastSnapshot: BarrageSnapshot | null = null;
    let snapshotAt = 0;
    const myClicks = new Set<string>(); // online shield: "id:which" clicked, shown before the server echoes them
    const shown = new Map<number, Sphere["result"]>(); // results already animated
    let wrongFlashUntil = 0;
    let started = false;
    let ended = false;
    let finished = false;
    let raf = 0;
    const timers: number[] = [];

    const layer = scene.add.container(0, 0).setDepth(DEPTH);
    layer.add(scene.add.rectangle(0, 0, GAME_WIDTH, GAME_HEIGHT, 0x070709, 0.82).setOrigin(0, 0).setInteractive());

    // --- header + time bar ---------------------------------------------------------------------
    const title = text(scene, GAME_WIDTH / 2, 30, "ECLIPSE — SHADOW BARRAGE", 30, "#d6b0ff").setStroke("#000000", 7);
    layer.add(title);
    scene.tweens.add({ targets: title, scale: { from: 0.7, to: 1 }, duration: 260, ease: "Back.easeOut" });
    const barTrack = scene.add.rectangle(GAME_WIDTH / 2, 66, PANEL_W, 10, 0x1a1b1e, 1).setStrokeStyle(2, UI_COLORS.edge);
    const barFill = scene.add.rectangle(PANEL_X, 66, PANEL_W, 10, 0xb47cff, 1).setOrigin(0, 0.5);
    layer.add([barTrack, barFill]);

    // --- the field ----------------------------------------------------------------------------------
    const frame = scene.add.graphics();
    frame.fillStyle(0x000000, 0.55).fillRoundedRect(PANEL_X - 10, PANEL_Y - 6, PANEL_W + 20, PANEL_H + 16, 12);
    frame.lineStyle(3, UI_COLORS.bronze, 1).strokeRoundedRect(PANEL_X - 6, PANEL_Y - 4, PANEL_W + 12, PANEL_H + 10, 10);
    frame.fillGradientStyle(0x150f20, 0x150f20, 0x1d1a18, 0x1d1a18, 1).fillRect(PANEL_X, PANEL_Y, PANEL_W, PANEL_H);
    frame.fillStyle(0x24201c, 1).fillRect(PANEL_X, GROUND_Y, PANEL_W, PANEL_Y + PANEL_H - GROUND_Y);
    layer.add(frame);
    const mage = scene.add.image(MAGE_X, GROUND_Y + 4, MAGE_FRAMES.idle).setOrigin(0.5, 1).setScale(6);
    const shielder = scene.add.image(SHIELDER_X, GROUND_Y + 4, KNIGHT_FRAMES.idle).setOrigin(0.5, 1).setScale(6).setFlipX(true);
    const field = scene.add.graphics(); // the forcefield, redrawn each frame (it flashes)
    const orbs = scene.add.graphics();
    const targets = scene.add.graphics();
    const combo = scene.add.graphics();
    const comboText = [0, 1, 2, 3].map((i) => text(scene, COMBO_X + (i - 1.5) * (CAP + 14), COMBO_Y, "", 30, TEXT.white).setStroke("#000000", 4));
    const comboLabel = text(scene, COMBO_X, COMBO_Y + CAP / 2 + 18, "", 14, TEXT.muted);
    const banner = text(scene, GAME_WIDTH / 2, PANEL_Y + PANEL_H / 2 - 20, "", 60, "#ffe9a8").setStroke("#000000", 9);
    const bannerSub = text(scene, GAME_WIDTH / 2, PANEL_Y + PANEL_H / 2 + 40, "", 24, TEXT.white).setStroke("#000000", 6);
    layer.add([mage, shielder, field, orbs, targets, combo, ...comboText, comboLabel, banner, bannerSub]);
    let fieldFlash: { color: number; until: number } | null = null;

    // --- under the panel: who's who, the counts, the tiers -----------------------------------------
    const below = PANEL_Y + PANEL_H + 30;
    layer.add(text(scene, PANEL_X + 110, below, `${options.mage.who.toUpperCase()} — ${options.mage.ultimateName}`, 15, "#d6b0ff"));
    layer.add(text(scene, SHIELDER_X - 40, below, `${options.shield.who.toUpperCase()} — forcefield`, 15, "#bcd6ff"));
    const castText = text(scene, PANEL_X + 110, below + 24, "0 cast", 14, TEXT.muted);
    const blockText = text(scene, SHIELDER_X - 40, below + 24, "0 blocked", 14, TEXT.muted);
    const shareText = text(scene, GAME_WIDTH / 2, below, "0% hit", 18, TEXT.white).setStroke("#000000", 4);
    const tierTexts = R.tiers.map((tier, i) => {
      const lo = i === 0 ? 0 : R.tiers[i - 1]!.below;
      const range = tier.below === Infinity ? `${Math.round(lo * 100)}%+` : `${Math.round(lo * 100)}–${Math.round(tier.below * 100)}%`;
      return text(scene, GAME_WIDTH / 2 - 270 + i * 180, below + 62, `${range} hit: ×${tier.multiplier.toFixed(1)}`, 14, TEXT.muted);
    });
    layer.add([castText, blockText, shareText, ...tierTexts]);
    if (!online) layer.add(text(scene, youMage ? SHIELDER_X - 40 : PANEL_X + 110, below + 42, youMage ? "(CPU shield)" : "(CPU Black Mage)", 12, TEXT.muted));

    // --- time ----------------------------------------------------------------------------------------
    const start = Date.now();
    const playStart = start + leadInMs;
    const clock = (now: number): number => now - playStart + (total - durationMs);
    const serverClock = (now: number): number => (lastSnapshot ? lastSnapshot.t + (now - snapshotAt) : clock(now));
    const giveUpAt = playStart + durationMs + (online ? R.graceMs + 1500 : 0);

    // --- input ----------------------------------------------------------------------------------------
    const press = (key: number): void => {
      if (Date.now() < playStart || ended || !youMage) return; // the clock, not `started`: that flips on the next frame
      const t = clock(Date.now());
      const state = online ? predicted : barrage;
      const result = pressKey(state, key, t);
      if (result === "ignored") return;
      if (result === "wrong") {
        wrongFlashUntil = Date.now() + 260;
        playSfx("block");
      } else {
        castFx();
      }
      online?.send({ key, t: Math.round(t) });
    };
    const castFx = (): void => {
      mage.setTexture(MAGE_FRAMES.cast);
      timers.push(window.setTimeout(() => mage.active && mage.setTexture(MAGE_FRAMES.idle), 140));
      playSfx("card");
    };
    const keyOf = (event: KeyboardEvent): number | null => {
      switch (event.code) {
        case "ArrowUp":
        case "KeyW":
          return 0;
        case "ArrowRight":
        case "KeyD":
          return 1;
        case "ArrowDown":
        case "KeyS":
          return 2;
        case "ArrowLeft":
        case "KeyA":
          return 3;
        default:
          return null;
      }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!youMage) return;
      const key = keyOf(event);
      if (key === null) return;
      event.preventDefault();
      if (!event.repeat) press(key);
    };
    window.addEventListener("keydown", onKeyDown, true);
    if (touch && youMage) {
      const y = GAME_HEIGHT - 70;
      [3, 0, 2, 1].forEach((key, i) => layer.add(touchPad(scene, 80 + i * 110, y, ARROW_GLYPHS[key]!, (down) => down && press(key), 46)));
    }

    // Shield: clicks on targets (hit-tested against the visible ones).
    const hitZone = scene.add.rectangle(AREA.x - TARGET_R, AREA.y - TARGET_R, AREA.w + TARGET_R * 2, AREA.h + TARGET_R * 2, 0xffffff, 0.001).setOrigin(0, 0);
    layer.add(hitZone);
    if (!youMage) {
      hitZone.setInteractive({ useHandCursor: true });
      hitZone.on("pointerdown", (pointer: Phaser.Input.Pointer) => {
        if (Date.now() < playStart || ended) return;
        const t = online ? serverClock(Date.now()) : clock(Date.now());
        // The nearest live target under the pointer.
        let best: { id: number; which: number; d: number } | null = null;
        for (const s of visibleSpheres()) {
          if (s.result) continue;
          targetsFor(seed, s.id).forEach((p, which) => {
            if (s.clicked[which] || myClicks.has(`${s.id}:${which}`)) return;
            const { x, y } = toScreen(p);
            const d = Math.hypot(pointer.worldX - x, pointer.worldY - y);
            if (d <= TARGET_R + 8 && (!best || d < best.d)) best = { id: s.id, which, d };
          });
        }
        if (!best) return;
        const { id, which } = best;
        if (online) {
          myClicks.add(`${id}:${which}`);
          online.send({ sphere: id, which, t: Math.round(t) });
        } else {
          clickTarget(barrage, id, which, t);
        }
        burst(scene, layer, pointer.worldX, pointer.worldY, [PAIR_COLORS[id % PAIR_COLORS.length]!, 0xffffff], 8, 22);
        playSfx("card");
      });
    }

    // --- how to play --------------------------------------------------------------------------------------
    const intro =
      leadInMs > 0
        ? qteIntro(scene, GAME_WIDTH / 2, PANEL_Y + PANEL_H / 2, {
            ...(youMage
              ? {
                  title: "YOU CAST",
                  color: "#d6b0ff",
                  goal: "Copy the combo — every right key casts a sphere!",
                  keys: [0, 1, 2, 3].map((k) => ({ cap: ARROW_GLYPHS[k]!, label: k === 0 ? "copy" : k === 3 ? "the combo" : "" })),
                }
              : {
                  title: "YOU SHIELD",
                  color: "#bcd6ff",
                  goal: "Hit BOTH targets of a sphere before it lands to block it!",
                  keys: [{ cap: touch ? "TAP" : "CLICK", label: "the targets" }],
                }),
            touch,
          })
        : null;
    if (intro) layer.add(intro.container);

    // --- the loop -------------------------------------------------------------------------------------------
    playSfx("cutin");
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
          applyBarrageSnapshot(barrage, snap);
        }
        if (lastSnapshot && isBarrageOver(barrage, serverClock(now))) end(barrageOutcome(barrage));
        return;
      }
      // vs CPU: play the bot in small steps up to now, then land spheres.
      const t = Math.min(total, clock(now));
      for (; botClock <= t; botClock += 10) {
        if (mageBot) {
          const key = mageBotKey(mageBot, barrage, botClock);
          if (key !== null && pressKey(barrage, key, botClock) === "cast") castFx();
        }
        if (shieldBot) {
          const click = shieldBotClick(shieldBot, barrage, botClock);
          if (click) clickTarget(barrage, click.id, click.which, botClock);
        }
      }
      settleSpheres(barrage, t);
      if (isBarrageOver(barrage, t)) end(barrageOutcome(barrage));
    };

    // The spheres to draw: the server's, plus (online mage) my own casts it
    // hasn't echoed back yet.
    const visibleSpheres = (): Sphere[] => {
      if (!online || !youMage) return barrage.spheres;
      return [...barrage.spheres, ...predicted.spheres.slice(barrage.spheres.length)];
    };

    const toScreen = (p: { x: number; y: number }): { x: number; y: number } => ({ x: AREA.x + p.x * AREA.w, y: AREA.y + p.y * AREA.h });

    // --- drawing --------------------------------------------------------------------------------------------
    const draw = (now: number): void => {
      const t = online ? serverClock(now) : Math.min(total, clock(now));
      const myT = clock(now); // online mage: my predicted casts are on my clock

      // Time bar: casting time left.
      const castLeft = started ? Math.max(0, R.durationMs - t) : R.durationMs;
      barFill.width = PANEL_W * (castLeft / R.durationMs);
      barFill.fillColor = castLeft < R.durationMs * 0.3 ? RED : 0xb47cff;

      // The combo (the mage's own state: predicted online).
      const state = online && youMage ? predicted : barrage;
      const keys = currentCombo(state);
      const wrong = now < wrongFlashUntil;
      combo.clear();
      keys.forEach((k, i) => {
        const x = COMBO_X + (i - 1.5) * (CAP + 14);
        const done = i < state.pos;
        const next = i === state.pos;
        const shake = wrong ? Math.sin(now / 18) * 4 : 0;
        combo.fillStyle(0x000000, 0.5).fillRoundedRect(x - CAP / 2 + shake, COMBO_Y - CAP / 2 + 5, CAP, CAP, 10);
        combo.fillStyle(wrong ? 0x5a1f22 : done ? 0x2a1f40 : next ? 0x4a3470 : 0x2a2c31, 1).fillRoundedRect(x - CAP / 2 + shake, COMBO_Y - CAP / 2, CAP, CAP, 10);
        combo.lineStyle(3, wrong ? RED : next ? GOLD : done ? 0x6b4a99 : 0x8e919a, 1).strokeRoundedRect(x - CAP / 2 + shake, COMBO_Y - CAP / 2, CAP, CAP, 10);
        comboText[i]!.setText(ARROW_GLYPHS[k]!).setX(x + shake).setColor(done ? "#7a6a90" : next ? "#ffe9a8" : TEXT.white);
      });
      comboLabel.setText(youMage ? (wrong ? "Wrong key — start the combo again!" : `Combo ${state.combo + 1}`) : "The Black Mage's combo");

      // Spheres in flight, their targets, and the results as they land.
      orbs.clear();
      targets.clear();
      for (const s of visibleSpheres()) {
        const color = PAIR_COLORS[s.id % PAIR_COLORS.length]!;
        const sinceCast = (online && youMage && s.id >= barrage.spheres.length ? myT : t) - s.castMs;
        const k = Phaser.Math.Clamp(sinceCast / R.sphereTravelMs, 0, 1);
        // Landed (or waiting at the forcefield for the server's result).
        if (s.result && !shown.has(s.id)) {
          shown.set(s.id, s.result);
          landFx(s, now);
        }
        if (s.result) continue;
        const wobble = Math.sin(k * Math.PI) * (((s.id * 37) % 90) - 45);
        const x = Phaser.Math.Linear(CAST_FROM.x, FIELD_X - 14, k);
        const y = Phaser.Math.Linear(CAST_FROM.y, PANEL_Y + 120 + ((s.id * 53) % 220), k) + wobble;
        orbs.fillStyle(0x1a0b2a, 0.9).fillCircle(x, y, 15);
        orbs.lineStyle(3, color, 1).strokeCircle(x, y, 15);
        orbs.fillStyle(0x7d4cc0, 0.9).fillCircle(x - 3, y - 3, 6);
        orbs.fillStyle(color, 0.25).fillCircle(x, y, 22);
        // Its targets, with a ring that runs down until it lands.
        targetsFor(seed, s.id).forEach((p, which) => {
          const done = s.clicked[which] || myClicks.has(`${s.id}:${which}`);
          const { x: tx, y: ty } = toScreen(p);
          if (done) {
            targets.fillStyle(color, 0.35).fillCircle(tx, ty, TARGET_R * 0.55);
            targets.lineStyle(3, 0xffffff, 0.6).lineBetween(tx - 9, ty, tx - 2, ty + 8).lineBetween(tx - 2, ty + 8, tx + 11, ty - 8);
            return;
          }
          targets.fillStyle(0x0d0a14, 0.85).fillCircle(tx, ty, TARGET_R);
          targets.lineStyle(4, color, 1).strokeCircle(tx, ty, TARGET_R);
          targets.fillStyle(color, 1).fillCircle(tx, ty, 7);
          targets.lineStyle(4, 0xffffff, 0.85);
          targets.beginPath();
          targets.arc(tx, ty, TARGET_R + 6, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * (1 - k), false);
          targets.strokePath();
        });
      }

      // The forcefield: a shimmering arc, flashing when something lands.
      field.clear();
      const flash = fieldFlash && now < fieldFlash.until ? fieldFlash.color : null;
      const pulse = 0.35 + Math.sin(now / 160) * 0.08;
      field.lineStyle(10, flash ?? 0x6aa8ff, flash ? 0.9 : pulse);
      field.beginPath();
      field.arc(FIELD_X + 240, PANEL_Y + PANEL_H / 2, 250, Math.PI * 0.72, Math.PI * 1.28, false);
      field.strokePath();
      field.lineStyle(3, 0xcfe4ff, flash ? 1 : 0.6);
      field.beginPath();
      field.arc(FIELD_X + 240, PANEL_Y + PANEL_H / 2, 250, Math.PI * 0.72, Math.PI * 1.28, false);
      field.strokePath();

      // Counts.
      const spheres = visibleSpheres();
      const landed = barrage.spheres.filter((s) => s.result);
      castText.setText(`${spheres.length} cast`);
      blockText.setText(`${landed.filter((s) => s.result === "blocked").length} blocked`);
      const share = hitShare(barrage);
      shareText.setText(landed.length ? `${Math.round(share * 100)}% hit` : "0% hit");
      const tier = landed.length ? R.tiers.findIndex((x) => share < x.below) : 0;
      tierTexts.forEach((tt, i) => tt.setColor(i === tier ? "#ffe9a8" : TEXT.muted).setFontStyle(i === tier ? "800" : "400"));
    };

    // A sphere reached the forcefield.
    const landFx = (s: Sphere, now: number): void => {
      const y = PANEL_Y + 120 + ((s.id * 53) % 220);
      if (s.result === "blocked") {
        burst(scene, layer, FIELD_X - 10, y, [0x6aa8ff, 0xcfe4ff], 10, 34);
        fieldFlash = { color: 0x9fd0ff, until: now + 120 };
        playSfx("shield");
      } else {
        burst(scene, layer, FIELD_X - 10, y, [0xb47cff, 0x3a1c5c], 14, 44);
        fieldFlash = { color: 0xff5a4f, until: now + 140 };
        shielder.setTint(0xc9a0ff);
        timers.push(window.setTimeout(() => shielder.active && shielder.clearTint(), 150));
        playSfx("hit");
      }
    };

    // --- end ----------------------------------------------------------------------------------------------------
    const end = (result: ShadowBarrageOutcome | null): void => {
      if (ended || finished) return;
      ended = true;
      if (raf) window.cancelAnimationFrame(raf);
      raf = 0;
      draw(Date.now());
      if (result) {
        const m = shadowBarrageMultiplier(result);
        const words: Record<ShadowBarrageOutcome, string> = { warded: "WARDED!", strained: "STRAINED", pierced: "PIERCED!", shattered: "SHATTERED!" };
        banner.setText(words[result]).setColor(m > 1 ? "#d6b0ff" : m < 1 ? "#bcd6ff" : "#ffe9a8");
        bannerSub.setText(`${Math.round(hitShare(barrage) * 100)}% hit — Eclipse ×${m.toFixed(1)}`);
        playSfx(m > 1 ? "hit" : "shield");
      } else {
        banner.setText("TIME!");
        bannerSub.setText("");
      }
      scene.tweens.add({ targets: banner, scale: { from: 1.4, to: 1 }, duration: 220, ease: "Back.easeOut" });
      timers.push(window.setTimeout(() => finish(result), 1500));
    };

    const finish = (result: ShadowBarrageOutcome | null): void => {
      if (finished) return;
      finished = true;
      if (raf) window.cancelAnimationFrame(raf);
      for (const t of timers) window.clearTimeout(t);
      intro?.close();
      window.removeEventListener("keydown", onKeyDown, true);
      scene.events.off("shutdown", onShutdown);
      if (layer.active) {
        scene.tweens.add({ targets: layer, alpha: 0, duration: 200, onComplete: () => layer.destroy(true) });
      }
      resolve(result);
    };
    const onShutdown = (): void => finish(null);
    scene.events.once("shutdown", onShutdown);
    raf = window.requestAnimationFrame(frameTick);
  });
}
