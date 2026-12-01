// Necromancer's ultimate QTE overlay, "Grave Horde" (rules: src/model/graveHorde.ts).
// Two different views:
// - the Necromancer's (this file): the board dims and a wide panel opens,
//   the Necromancer on the left by an open grave, the opponent on the right
//   with a sword. Type the word shown; each word raises a zombie that
//   shambles right. When one arrives its cut shows over it and the
//   opponent has the parry window to make it, or the attack lands.
// - the opponent's (graveHordeFighterQte.ts): dark and first-person, the
//   zombies appearing all over the screen. runGraveHorde hands it over.
//
// - vs CPU: a CPU fighter parries the Necromancer's zombies.
// - online: the server settles it (server/BattleRoom.ts). My typing and the
//   zombies it raises show at once (predicted from the same seed); the
//   server's snapshots (`online.latest`) decide what was parried.
//
// Type letters, Backspace fixes a typo. On a touch screen a tap on the word
// brings up the phone's keyboard.

import Phaser from "phaser";
import {
  applyHordeSnapshot,
  backspace,
  createHorde,
  createKnightBot,
  currentWord,
  dirAngleDeg,
  isHordeOver,
  knightBotSlash,
  openPrompts,
  promptOpensAt,
  segmentAngleDeg,
  settleAttacks,
  slash,
  typeLetter,
  GRAVE_HORDE_RULES,
  HORDE_TOTAL_MS,
  type GraveHordeOutcome,
  type Horde,
  type HordeInput,
  type HordeSnapshot,
  type Zombie,
} from "../model/graveHorde.ts";
import { playSfx } from "../fx/sound.ts";
import { GAME_HEIGHT, GAME_WIDTH, TEXT, UI_COLORS } from "./theme.ts";
import { text, type ClashSide } from "./ultimateClash.ts";
import { runGraveHordeFighter } from "./graveHordeFighterQte.ts";
import {
  burst,
  drawCutLine,
  enableMultiTouch,
  ensureKnightTextures,
  ensureNecroTextures,
  ensureZombieTextures,
  isTouchDevice,
  qteIntro,
  KNIGHT_FRAMES,
  NECRO_FRAMES,
  ZOMBIE_FRAMES,
  QTE_DEPTH as DEPTH,
  QTE_GOLD as GOLD,
  QTE_RED as RED,
} from "./qteParts.ts";

export type GraveHordeRole = "necromancer" | "fighter";

export interface GraveHordeOnline {
  send: (input: HordeInput) => void;
  latest: () => HordeSnapshot | null;
}

export interface GraveHordeOptions {
  seed: number;
  role: GraveHordeRole;
  necromancer: ClashSide;
  fighter: ClashSide;
  durationMs?: number; // shorter than the rules' total = joined late, that far in
  leadInMs?: number;
  online?: GraveHordeOnline; // absent = vs CPU
}

const PANEL_W = 960;
const PANEL_H = 420;
const PANEL_X = (GAME_WIDTH - PANEL_W) / 2;
const PANEL_Y = 96;
const GROUND_Y = PANEL_Y + PANEL_H - 40;
const NECRO_X = PANEL_X + 90;
const GRAVE_X = PANEL_X + 200;
const FIGHTER_X = PANEL_X + PANEL_W - 90;
const ATTACK_X = FIGHTER_X - 120; // where a zombie stops to attack
const WORD_Y = PANEL_Y + 52;

export function runGraveHorde(scene: Phaser.Scene, options: GraveHordeOptions): Promise<GraveHordeOutcome | null> {
  if (options.role === "fighter") return runGraveHordeFighter(scene, options);
  const R = GRAVE_HORDE_RULES;
  const total = HORDE_TOTAL_MS;
  const durationMs = Math.max(1000, options.durationMs ?? total);
  const leadInMs = Math.max(0, options.leadInMs ?? R.leadInMs);
  const { online, seed } = options;
  const youNecro = true; // the fighter has its own view (graveHordeFighterQte.ts)
  const touch = isTouchDevice();
  ensureNecroTextures(scene);
  ensureZombieTextures(scene);
  ensureKnightTextures(scene);
  if (touch) enableMultiTouch(scene);

  return new Promise((resolve) => {
    const horde: Horde = createHorde(seed); // vs CPU: the game; online: the server's view of it
    const predicted: Horde = createHorde(seed); // online Necromancer: my typing and zombies, at once
    const knightBot = online ? null : createKnightBot();
    let botClock = 0;
    let lastSnapshot: HordeSnapshot | null = null;
    let snapshotAt = 0;
    const shown = new Map<number, Zombie["result"]>(); // results already animated
    const sprites = new Map<number, Phaser.GameObjects.Image>();
    let typoFlashUntil = 0;
    let started = false;
    let ended = false;
    let finished = false;
    let raf = 0;
    const timers: number[] = [];

    const layer = scene.add.container(0, 0).setDepth(DEPTH);
    layer.add(scene.add.rectangle(0, 0, GAME_WIDTH, GAME_HEIGHT, 0x070709, 0.82).setOrigin(0, 0).setInteractive());

    // --- header + time bar ------------------------------------------------------------------
    const title = text(scene, GAME_WIDTH / 2, 30, "ARMY OF THE DEAD — GRAVE HORDE", 30, "#a8f0b8").setStroke("#000000", 7);
    layer.add(title);
    scene.tweens.add({ targets: title, scale: { from: 0.7, to: 1 }, duration: 260, ease: "Back.easeOut" });
    const barTrack = scene.add.rectangle(GAME_WIDTH / 2, 66, PANEL_W, 10, 0x1a1b1e, 1).setStrokeStyle(2, UI_COLORS.edge);
    const barFill = scene.add.rectangle(PANEL_X, 66, PANEL_W, 10, 0x7dff9a, 1).setOrigin(0, 0.5);
    layer.add([barTrack, barFill]);

    // --- the field ------------------------------------------------------------------------------
    const frame = scene.add.graphics();
    frame.fillStyle(0x000000, 0.55).fillRoundedRect(PANEL_X - 10, PANEL_Y - 6, PANEL_W + 20, PANEL_H + 16, 12);
    frame.lineStyle(3, UI_COLORS.bronze, 1).strokeRoundedRect(PANEL_X - 6, PANEL_Y - 4, PANEL_W + 12, PANEL_H + 10, 10);
    frame.fillGradientStyle(0x0f1a14, 0x0f1a14, 0x1a1816, 0x1a1816, 1).fillRect(PANEL_X, PANEL_Y, PANEL_W, PANEL_H);
    frame.fillStyle(0x24201c, 1).fillRect(PANEL_X, GROUND_Y, PANEL_W, PANEL_Y + PANEL_H - GROUND_Y);
    // The open grave the dead climb out of.
    frame.fillStyle(0x0b0908, 1).fillEllipse(GRAVE_X, GROUND_Y + 6, 90, 22);
    frame.fillStyle(0x6b655e, 1).fillRoundedRect(GRAVE_X - 16, GROUND_Y - 58, 32, 58, { tl: 14, tr: 14, bl: 0, br: 0 });
    frame.lineStyle(2, 0x3a3631, 1).lineBetween(GRAVE_X - 7, GROUND_Y - 40, GRAVE_X + 7, GROUND_Y - 40).lineBetween(GRAVE_X, GROUND_Y - 47, GRAVE_X, GROUND_Y - 26);
    layer.add(frame);
    const necro = scene.add.image(NECRO_X, GROUND_Y + 4, NECRO_FRAMES.idle).setOrigin(0.5, 1).setScale(6);
    const fighter = scene.add.image(FIGHTER_X, GROUND_Y + 4, KNIGHT_FRAMES.idle).setOrigin(0.5, 1).setScale(6).setFlipX(true);
    const zombieLayer = scene.add.container(0, 0);
    const prompts = scene.add.graphics();
    const trail = scene.add.graphics(); // the fighter's slash
    const wordBox = scene.add.graphics();
    const wordText = scene.add.text(GAME_WIDTH / 2 - 120, WORD_Y, "", { fontFamily: "monospace", fontSize: "40px", fontStyle: "bold" }).setOrigin(0.5);
    const wordLabel = text(scene, GAME_WIDTH / 2 - 120, WORD_Y + 36, "", 14, TEXT.muted);
    const banner = text(scene, GAME_WIDTH / 2, PANEL_Y + PANEL_H / 2 - 20, "", 60, "#ffe9a8").setStroke("#000000", 9);
    const bannerSub = text(scene, GAME_WIDTH / 2, PANEL_Y + PANEL_H / 2 + 40, "", 24, TEXT.white).setStroke("#000000", 6);
    layer.add([necro, fighter, zombieLayer, prompts, trail, wordBox, wordText, wordLabel, banner, bannerSub]);

    // --- under the panel ----------------------------------------------------------------------------
    const below = PANEL_Y + PANEL_H + 30;
    layer.add(text(scene, NECRO_X + 30, below, `${options.necromancer.who.toUpperCase()} — ${options.necromancer.ultimateName}`, 15, "#a8f0b8"));
    layer.add(text(scene, FIGHTER_X - 40, below, `${options.fighter.who.toUpperCase()} — fighting`, 15, "#bcd6ff"));
    const raisedText = text(scene, NECRO_X + 30, below + 24, "0 raised", 14, TEXT.muted);
    const parriedText = text(scene, FIGHTER_X - 40, below + 50, "0 cut down", 14, TEXT.muted);
    const hearts = scene.add.graphics();
    const stakes = text(
      scene,
      GAME_WIDTH / 2,
      below + 12,
      `Survive: the ultimate as usual   ·   Overwhelmed (${R.lives} hits): +${R.overwhelmedBonus.summons} Skeleton, +${R.overwhelmedBonus.damage} damage`,
      14,
      TEXT.muted
    );
    layer.add([raisedText, parriedText, hearts, stakes]);
    if (!online) layer.add(text(scene, youNecro ? FIGHTER_X - 40 : NECRO_X + 30, below + 70, youNecro ? "(CPU fighter)" : "(CPU Necromancer)", 12, TEXT.muted));

    // --- time ------------------------------------------------------------------------------------------
    const start = Date.now();
    const playStart = start + leadInMs;
    const clock = (now: number): number => now - playStart + (total - durationMs);
    const serverClock = (now: number): number => (lastSnapshot ? lastSnapshot.t + (now - snapshotAt) : clock(now));
    const giveUpAt = playStart + durationMs + (online ? R.graceMs + 1500 : 0);

    // --- Necromancer: typing ------------------------------------------------------------------------------
    const typingState = (): Horde => (online ? predicted : horde);
    const typed = (letter: string): void => {
      if (Date.now() < playStart || ended || !youNecro) return; // the clock, not `started`: that flips on the next frame
      const h = typingState();
      const index = h.word;
      const word = currentWord(h);
      const t = clock(Date.now());
      const result = typeLetter(h, letter, t);
      if (result === "typo") {
        typoFlashUntil = Date.now() + 220;
        playSfx("block");
      } else if (result === "raise") {
        raiseFx();
        online?.send({ word: index, text: word, t: Math.round(t) });
      } else if (result === "ok") {
        playSfx("card");
      }
    };
    const erase = (): void => {
      if (Date.now() < playStart || ended || !youNecro) return; // the clock, not `started`: that flips on the next frame
      backspace(typingState());
    };
    const raiseFx = (): void => {
      necro.setTexture(NECRO_FRAMES.cast);
      timers.push(window.setTimeout(() => necro.active && necro.setTexture(NECRO_FRAMES.idle), 160));
      burst(scene, layer, GRAVE_X, GROUND_Y - 10, [0x7dff9a, 0x3a5a40], 10, 30);
      playSfx("buff");
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!youNecro) return;
      if (event.key === "Backspace") {
        event.preventDefault();
        erase();
      } else if (/^[a-z]$/i.test(event.key) && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        if (!event.repeat) typed(event.key);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    // Touch: a hidden text box brings up the phone's keyboard.
    let input: HTMLInputElement | null = null;
    if (touch && youNecro) {
      input = document.createElement("input");
      input.setAttribute("autocapitalize", "off");
      input.setAttribute("autocomplete", "off");
      input.setAttribute("autocorrect", "off");
      input.setAttribute("spellcheck", "false");
      input.style.cssText = "position:fixed;left:0;bottom:0;width:1px;height:1px;opacity:0;";
      document.body.appendChild(input);
      input.addEventListener("beforeinput", (e) => {
        if (e.inputType === "deleteContentBackward") erase();
      });
      input.addEventListener("input", () => {
        const value = input!.value;
        for (const ch of value) typed(ch);
        input!.value = "";
      });
      const tapZone = scene.add.rectangle(GAME_WIDTH / 2 - 120, WORD_Y, 420, 90, 0xffffff, 0.001).setInteractive();
      tapZone.on("pointerdown", () => input?.focus());
      layer.add(tapZone);
    }

    // --- how to play --------------------------------------------------------------------------------------------
    const intro =
      leadInMs > 0
        ? qteIntro(scene, GAME_WIDTH / 2, PANEL_Y + PANEL_H / 2, {
            title: "YOU RAISE THE DEAD",
            color: "#a8f0b8",
            goal: "Spell each word to raise a zombie — overwhelm them!",
            keys: [
              { cap: "A–Z", label: "type the word" },
              { cap: touch ? "⌫" : "BKSP", label: "fix a typo" },
            ],
            touch,
          })
        : null;
    if (intro) layer.add(intro.container);

    // --- the loop ----------------------------------------------------------------------------------------------------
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
        if (input) input.focus();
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
        if (lastSnapshot && horde.outcome) end(horde.outcome);
        return;
      }
      const t = Math.min(total, clock(now));
      for (; botClock <= t; botClock += 10) {
        if (knightBot) {
          const cut = knightBotSlash(knightBot, horde, botClock);
          if (cut) {
            const z = openPrompts(horde, botClock)[0];
            const at = z ? zombieSpot(z) : { x: ATTACK_X, y: GROUND_Y - 60 };
            doSlashFromBot(segmentAngleDeg(cut), at.x, at.y - 60);
            slash(horde, cut, botClock);
          }
        }
        settleAttacks(horde, botClock);
      }
      settleAttacks(horde, t);
      if (isHordeOver(horde, t)) end(horde.outcome);
    };
    // The CPU fighter's swing (just the picture).
    const doSlashFromBot = (angle: number, x: number, y: number): void => {
      const a = Phaser.Math.DegToRad(angle);
      trail.clear();
      trail.lineStyle(4, 0xffffff, 0.9).lineBetween(x - Math.cos(a) * 70, y - Math.sin(a) * 70, x + Math.cos(a) * 70, y + Math.sin(a) * 70);
      scene.tweens.killTweensOf(trail);
      trail.setAlpha(1);
      scene.tweens.add({ targets: trail, alpha: 0, duration: 260 });
    };

    // Zombies to draw: the server's, plus (online Necromancer) ones I raised
    // that it hasn't echoed yet.
    const visibleZombies = (): Zombie[] => {
      if (!online || !youNecro) return horde.zombies;
      return [...horde.zombies, ...predicted.zombies.slice(horde.zombies.length)];
    };

    // Where a zombie stands at time `t` (walking from the grave, then waiting to strike).
    const zombieSpot = (z: Zombie, t?: number): { x: number; y: number } => {
      const at = t ?? (online ? serverClock(Date.now()) : clock(Date.now()));
      const k = Phaser.Math.Clamp((at - z.spawnMs) / R.approachMs, 0, 1);
      const lane = ((z.id * 7) % 3) - 1;
      return { x: Phaser.Math.Linear(GRAVE_X + 10, ATTACK_X + lane * 26, k), y: GROUND_Y + 4 + lane * 6 };
    };

    // --- drawing -------------------------------------------------------------------------------------------------------
    const draw = (now: number): void => {
      const t = online ? serverClock(now) : Math.min(total, clock(now));
      const myT = clock(now);

      // Time bar: typing time left.
      const left = started ? Math.max(0, R.durationMs - t) : R.durationMs;
      barFill.width = PANEL_W * (left / R.durationMs);
      barFill.fillColor = left < R.durationMs * 0.3 ? RED : 0x7dff9a;

      // The word (the Necromancer's own typing, predicted online).
      const h = youNecro ? typingState() : horde;
      const word = currentWord(h);
      const typedSoFar = youNecro ? h.typed : "";
      const good = word.startsWith(typedSoFar);
      // A typo shows what was typed (in red) until it's backspaced.
      const display = typedSoFar.length && !good ? typedSoFar : word;
      wordText.setText(display.toUpperCase());
      wordText.setColor(youNecro ? (good ? TEXT.white : "#ff8a7a") : "#7a8a80");
      wordBox.clear();
      const shake = now < typoFlashUntil ? Math.sin(now / 16) * 4 : 0;
      wordText.setX(GAME_WIDTH / 2 - 120 + shake);
      const charW = 24.4;
      const x0 = wordText.x - (display.length * charW) / 2;
      if (youNecro && good && typedSoFar.length) {
        wordBox.fillStyle(0x7dff9a, 0.28).fillRect(x0 - 2, WORD_Y - 26, typedSoFar.length * charW + 4, 52);
      }
      if (youNecro) wordBox.fillStyle(GOLD, 0.9).fillRect(x0 + typedSoFar.length * charW, WORD_Y + 24, charW, 3);
      wordLabel.setText(youNecro ? (good ? "type it!" : "typo — Backspace") : "the Necromancer is typing…");

      // Zombies.
      const zombies = visibleZombies();
      prompts.clear();
      for (const z of zombies) {
        const zt = online && youNecro && z.id >= horde.zombies.length ? myT : t;
        let sprite = sprites.get(z.id);
        if (!sprite) {
          sprite = scene.add.image(GRAVE_X, GROUND_Y + 4, ZOMBIE_FRAMES.walk1).setOrigin(0.5, 1).setScale(5);
          zombieLayer.add(sprite);
          sprites.set(z.id, sprite);
          sprite.setScale(5, 0.5);
          scene.tweens.add({ targets: sprite, scaleY: 5, duration: 260, ease: "Back.easeOut" });
        }
        if (z.result && !shown.has(z.id)) {
          shown.set(z.id, z.result);
          resultFx(z, sprite);
        }
        if (z.result) continue;
        const spot = zombieSpot(z, zt);
        sprite.setPosition(spot.x, spot.y);
        const walking = zt < promptOpensAt(z);
        sprite.setTexture(walking ? (Math.floor(now / 200 + z.id) % 2 ? ZOMBIE_FRAMES.walk1 : ZOMBIE_FRAMES.walk2) : ZOMBIE_FRAMES.attack);
        // The cut the opponent has to make, with a ring running down to the attack.
        if (!walking) {
          const k = Phaser.Math.Clamp((zt - promptOpensAt(z)) / R.parryWindowMs, 0, 1);
          const ax = spot.x;
          const ay = spot.y - 118;
          prompts.fillStyle(0x0d0a14, 0.85).fillCircle(ax, ay, 30);
          prompts.lineStyle(4, k > 0.66 ? RED : GOLD, 1);
          prompts.beginPath();
          prompts.arc(ax, ay, 34, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * (1 - k), false);
          prompts.strokePath();
          drawCutLine(prompts, ax, ay, dirAngleDeg(z.dir), 46);
        }
      }

      // Counts and lives.
      raisedText.setText(`${zombies.length} raised`);
      parriedText.setText(`${horde.zombies.filter((z) => z.result === "parried").length} cut down`);
      hearts.clear();
      for (let i = 0; i < R.lives; i++) {
        const x = FIGHTER_X - 40 + (i - 1) * 34;
        const y = below + 26;
        const alive = i < horde.lives;
        hearts.fillStyle(alive ? 0xe0483a : 0x2a2c31, 1);
        hearts.fillCircle(x - 6, y - 3, 7).fillCircle(x + 6, y - 3, 7).fillTriangle(x - 13, y, x + 13, y, x, y + 14);
      }
    };

    // An attack resolved: cut down, or it landed.
    const resultFx = (z: Zombie, sprite: Phaser.GameObjects.Image): void => {
      if (z.result === "parried") {
        burst(scene, layer, sprite.x, sprite.y - 50, [0xd5d9e2, 0x7fa06a], 12, 36);
        scene.tweens.add({ targets: sprite, angle: 80, alpha: 0, y: sprite.y + 10, duration: 320, onComplete: () => sprite.destroy() });
        playSfx("shield");
      } else {
        sprite.setTexture(ZOMBIE_FRAMES.attack);
        scene.tweens.add({ targets: sprite, x: sprite.x + 50, duration: 90, yoyo: true, onComplete: () => scene.tweens.add({ targets: sprite, alpha: 0, duration: 260, onComplete: () => sprite.destroy() }) });
        fighter.setTint(0xff6a5a);
        timers.push(window.setTimeout(() => fighter.active && fighter.clearTint(), 180));
        burst(scene, layer, FIGHTER_X - 30, GROUND_Y - 70, [0xe0483a, 0x7fa06a], 12, 40);
        scene.cameras.main.shake(140, 0.005);
        playSfx("hit");
      }
    };

    // --- end ------------------------------------------------------------------------------------------------------------
    const end = (result: GraveHordeOutcome | null): void => {
      if (ended || finished) return;
      ended = true;
      if (raf) window.cancelAnimationFrame(raf);
      raf = 0;
      draw(Date.now());
      if (result === "overwhelmed") {
        banner.setText("OVERWHELMED!").setColor("#a8f0b8");
        bannerSub.setText(`Army of the Dead: +${R.overwhelmedBonus.summons} Skeleton, +${R.overwhelmedBonus.damage} damage`);
        playSfx("hit");
      } else if (result === "survived") {
        banner.setText("SURVIVED!").setColor("#bcd6ff");
        bannerSub.setText("Army of the Dead as usual");
        playSfx("shield");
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
      for (const t of timers) window.clearTimeout(t);
      intro?.close();
      window.removeEventListener("keydown", onKeyDown, true);
      input?.remove();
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
