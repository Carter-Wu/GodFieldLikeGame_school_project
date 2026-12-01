// Guardian's ultimate QTE overlay, "Hold the Line" (rules: src/model/holdTheLine.ts).
// The board dims and a wide panel opens: the castle wall and the Guardian
// with a tower shield on the left, two archers on the right, one per lane
// (HIGH / LOW). Three rounds; each round both players secretly pick a lane
// (the last pick before time runs out counts), then both picks are
// revealed: the shield moves, the arrow flies, blocked or through.
//
// Who drives what:
// - vs CPU: you pick for your side; the CPU's pick is random, made when
//   the round's picks close (so it can't react to yours).
// - online: your picks go to the server (`online.sendPick`), which settles
//   each round and sends both players the results (`online.latestRounds`).
//
// Keyboard: ↑ / ↓ (or W / S, 1 / 2) pick HIGH / LOW, for either side.
// Touch screens get HIGH / LOW buttons.

import Phaser from "phaser";
import {
  holdTheLineMultiplier,
  hitsForOutcome,
  hitsIn,
  linePhaseAt,
  outcomeForHits,
  settleRound,
  HOLD_THE_LINE_RULES,
  LANE_NAMES,
  type HoldTheLineOutcome,
  type LineRound,
} from "../model/holdTheLine.ts";
import { playSfx } from "../fx/sound.ts";
import { GAME_HEIGHT, GAME_WIDTH, TEXT, UI_COLORS } from "./theme.ts";
import { sideBadge, text, type ClashSide } from "./ultimateClash.ts";
import {
  burst,
  enableMultiTouch,
  ensureArcherTextures,
  ensureKnightTextures,
  isTouchDevice,
  qteIntro,
  touchPad,
  ARCHER_FRAMES,
  KNIGHT_FRAMES,
  QTE_BLUE as BLUE,
  QTE_DEPTH as DEPTH,
  QTE_GOLD as GOLD,
  QTE_RED as RED,
} from "./qteParts.ts";

export type HoldTheLineRole = "guardian" | "archers";

export interface HoldTheLineOnline {
  sendPick: (round: number, lane: number) => void; // my pick (resend on every change)
  latestRounds: () => LineRound[] | null; // the server's settled rounds so far
}

export interface HoldTheLineOptions {
  role: HoldTheLineRole; // which side this player plays
  guardian: ClashSide;
  archers: ClashSide;
  durationMs?: number; // shorter than the rules' = joined late, that far in
  leadInMs?: number;
  online?: HoldTheLineOnline; // absent = vs CPU
}

const PANEL_W = 760;
const PANEL_H = 420;
const PANEL_X = (GAME_WIDTH - PANEL_W) / 2;
const PANEL_Y = 96;
const laneY = (lane: number): number => PANEL_Y + 110 + lane * 200;
const WALL_X = PANEL_X + 34; // where an arrow that gets through hits the castle wall
const GUARDIAN_X = PANEL_X + 92;
const SHIELD_X = PANEL_X + 160;
const ARCHER_X = PANEL_X + PANEL_W - 64;
const ARROW_FROM_X = ARCHER_X - 34;
const SLIDE_MS = 260; // reveal: the shield slides to its lane
const FLIGHT_MS = 520; // reveal: the arrow flies
const ARROW_LANDS_MS = SLIDE_MS + FLIGHT_MS;

// Resolves with the outcome, or null when an online player never heard all
// three results (the server settles it anyway).
export function runHoldTheLine(scene: Phaser.Scene, options: HoldTheLineOptions): Promise<HoldTheLineOutcome | null> {
  const R = HOLD_THE_LINE_RULES;
  const durationMs = Math.max(1000, options.durationMs ?? R.durationMs);
  const leadInMs = Math.max(0, options.leadInMs ?? R.leadInMs);
  const { role, online } = options;
  const youGuard = role === "guardian";
  const touch = isTouchDevice();
  ensureKnightTextures(scene);
  ensureArcherTextures(scene);
  if (touch) enableMultiTouch(scene);

  return new Promise((resolve) => {
    const myPicks: Array<number | null> = Array.from({ length: R.rounds }, () => null);
    const rounds: LineRound[] = []; // settled so far
    const shownAt: number[] = []; // when each round's reveal started playing (local clock)
    const landed = new Set<number>(); // rounds whose arrow has landed on screen
    let ended = false;
    let finished = false;
    let raf = 0;
    const timers: number[] = [];

    const layer = scene.add.container(0, 0).setDepth(DEPTH);
    layer.add(scene.add.rectangle(0, 0, GAME_WIDTH, GAME_HEIGHT, 0x070709, 0.8).setOrigin(0, 0).setInteractive());

    // --- header: title + the pick timer -----------------------------------------------------
    const title = text(scene, GAME_WIDTH / 2, 30, "UNBREAKABLE BASTION — HOLD THE LINE", 30, "#cfe0ff").setStroke("#000000", 7);
    layer.add(title);
    scene.tweens.add({ targets: title, scale: { from: 0.7, to: 1 }, duration: 260, ease: "Back.easeOut" });
    const barTrack = scene.add.rectangle(GAME_WIDTH / 2, 66, PANEL_W, 10, 0x1a1b1e, 1).setStrokeStyle(2, UI_COLORS.edge);
    const barFill = scene.add.rectangle(PANEL_X, 66, PANEL_W, 10, GOLD, 1).setOrigin(0, 0.5);
    layer.add([barTrack, barFill]);

    // --- the battlefield ------------------------------------------------------------------------
    const field = scene.add.graphics();
    field.fillStyle(0x000000, 0.55).fillRoundedRect(PANEL_X - 10, PANEL_Y - 6, PANEL_W + 20, PANEL_H + 16, 12);
    field.lineStyle(3, UI_COLORS.bronze, 1).strokeRoundedRect(PANEL_X - 6, PANEL_Y - 4, PANEL_W + 12, PANEL_H + 10, 10);
    field.fillStyle(0x1c1a18, 1).fillRect(PANEL_X, PANEL_Y, PANEL_W, PANEL_H);
    for (let lane = 0; lane < R.lanes; lane++) {
      field.fillStyle(0x26221f, 1).fillRect(PANEL_X, laneY(lane) - 70, PANEL_W, 140);
      field.lineStyle(1, 0x3a342e, 1).lineBetween(SHIELD_X + 40, laneY(lane) + 52, ARCHER_X - 50, laneY(lane) + 52);
    }
    // The castle wall behind the Guardian.
    field.fillStyle(0x4a443e, 1).fillRect(PANEL_X, PANEL_Y, 26, PANEL_H);
    field.lineStyle(1, 0x2e2a26, 1);
    for (let y = PANEL_Y; y < PANEL_Y + PANEL_H; y += 22) field.lineBetween(PANEL_X, y, PANEL_X + 26, y);
    layer.add(field);
    const laneGlow = scene.add.graphics();
    const cracks = scene.add.graphics();
    const laneLabels = [0, 1].map((lane) => text(scene, PANEL_X + PANEL_W / 2, laneY(lane) - 54, LANE_NAMES[lane]!, 14, "#6f6a63"));
    const guardian = scene.add.image(GUARDIAN_X, laneY(0) + 50, KNIGHT_FRAMES.idle).setOrigin(0.5, 1).setScale(5);
    const shield = scene.add.graphics();
    const aim = scene.add.graphics(); // archers' own aim line while picking
    const arrow = scene.add.graphics();
    const archers = [0, 1].map((lane) =>
      scene.add.image(ARCHER_X, laneY(lane) + 34, ARCHER_FRAMES.ready).setOrigin(0.5, 1).setScale(4).setFlipX(true)
    );
    const guessGuard = text(scene, SHIELD_X, PANEL_Y + PANEL_H / 2, "?", 54, "#bcd6ff").setStroke("#000000", 7);
    const guessArchers = text(scene, ARCHER_X, PANEL_Y + PANEL_H / 2, "?", 54, "#ffb27a").setStroke("#000000", 7);
    // Between the shield and the archers, clear of the "?" over each side.
    const status = text(scene, (SHIELD_X + ARCHER_X) / 2 + 20, PANEL_Y + PANEL_H / 2, "", 28, TEXT.white).setStroke("#000000", 7);
    const banner = text(scene, GAME_WIDTH / 2, PANEL_Y + PANEL_H / 2 - 24, "", 60, "#ffe9a8").setStroke("#000000", 9);
    const bannerSub = text(scene, GAME_WIDTH / 2, PANEL_Y + PANEL_H / 2 + 36, "", 24, TEXT.white).setStroke("#000000", 6);
    layer.add([laneGlow, cracks, ...laneLabels, guardian, ...archers, aim, arrow, shield, guessGuard, guessArchers, status, banner, bannerSub]);

    // --- the two sides ----------------------------------------------------------------------------
    const leftX = PANEL_X / 2;
    const rightX = GAME_WIDTH - PANEL_X / 2;
    layer.add(sideBadge(scene, leftX, 170, options.guardian, BLUE));
    layer.add(sideBadge(scene, rightX, 170, options.archers, RED));
    layer.add(text(scene, leftX, 280, "Guess the shot,", 18, "#bcd6ff").setStroke("#000000", 5));
    layer.add(text(scene, leftX, 302, "block it!", 18, "#bcd6ff").setStroke("#000000", 5));
    layer.add(text(scene, rightX, 280, "Shoot where the", 18, "#ffb27a").setStroke("#000000", 5));
    layer.add(text(scene, rightX, 302, "shield won't be!", 18, "#ffb27a").setStroke("#000000", 5));
    const keysHint = touch ? "HIGH / LOW buttons" : "↑ high   ↓ low";
    layer.add(text(scene, youGuard ? leftX : rightX, 332, keysHint, 14, TEXT.muted));
    if (!online) layer.add(text(scene, youGuard ? rightX : leftX, 332, youGuard ? "(CPU archers)" : "(CPU Guardian)", 12, TEXT.muted));

    // Round pips + the multiplier ladder, under the panel.
    const pips = scene.add.graphics();
    const pipLabels = [0, 1, 2].map((i) => text(scene, GAME_WIDTH / 2 - 80 + i * 80, PANEL_Y + PANEL_H + 66, `Round ${i + 1}`, 12, TEXT.muted));
    const ladder = R.multipliers.map((m, hits) =>
      text(scene, GAME_WIDTH / 2 - 225 + hits * 150, PANEL_Y + PANEL_H + 100, `${hits} through: ×${m.toFixed(1)}`, 15, TEXT.muted)
    );
    layer.add([pips, ...pipLabels, ...ladder]);

    // --- input ----------------------------------------------------------------------------------------
    const clock = (now: number): number => now - playStart + (R.durationMs - durationMs);
    const pick = (lane: number): void => {
      if (ended) return;
      const at = linePhaseAt(clock(Date.now()));
      if (Date.now() < playStart || at.phase !== "pick") return;
      if (myPicks[at.round] === lane) return;
      myPicks[at.round] = lane;
      online?.sendPick(at.round, lane);
      playSfx("card");
    };
    const keyOf = (event: KeyboardEvent): number | null => {
      switch (event.code) {
        case "ArrowUp":
        case "KeyW":
        case "Digit1":
        case "Numpad1":
          return 0;
        case "ArrowDown":
        case "KeyS":
        case "Digit2":
        case "Numpad2":
          return 1;
        default:
          return null;
      }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      const lane = keyOf(event);
      if (lane === null) return;
      event.preventDefault();
      if (!event.repeat) pick(lane);
    };
    window.addEventListener("keydown", onKeyDown, true);
    if (touch) {
      const x0 = youGuard ? 90 : GAME_WIDTH - 230;
      layer.add(touchPad(scene, x0, 620, "HIGH", (down) => down && pick(0), 52));
      layer.add(touchPad(scene, x0 + 140, 620, "LOW", (down) => down && pick(1), 52));
    }

    // --- how to play, during the countdown ---------------------------------------------------------------
    const intro =
      leadInMs > 0
        ? qteIntro(scene, GAME_WIDTH / 2, PANEL_Y + PANEL_H / 2, {
            ...(youGuard
              ? {
                  title: "YOU DEFEND",
                  color: "#bcd6ff",
                  goal: "3 rounds: guess where they'll shoot, block it!",
                  keys: touch
                    ? [{ cap: "HIGH", label: "shield high" }, { cap: "LOW", label: "shield low" }]
                    : [{ cap: "↑", label: "shield high" }, { cap: "↓", label: "shield low" }],
                }
              : {
                  title: "YOU SHOOT",
                  color: "#ffb27a",
                  goal: "3 rounds: shoot where the shield won't be!",
                  keys: touch
                    ? [{ cap: "HIGH", label: "shoot high" }, { cap: "LOW", label: "shoot low" }]
                    : [{ cap: "↑", label: "shoot high" }, { cap: "↓", label: "shoot low" }],
                }),
            touch,
          })
        : null;
    if (intro) layer.add(intro.container);

    // --- timeline ---------------------------------------------------------------------------------------
    const start = Date.now();
    const playStart = start + leadInMs;
    const giveUpAt = playStart + durationMs + (online ? R.graceMs + 1500 : 0);
    let started = false;
    let lastRoundShown = -1;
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
        playSfx("ultimate");
      }
      if (started && !ended) advance(now);
      draw(now);
      if (ended) return void (raf = 0);
      if (now >= giveUpAt) return end(null);
      raf = window.requestAnimationFrame(frameTick);
    };

    // Settle rounds whose picks have closed (vs CPU), or pick up the
    // server's results (online); end once all three have played out.
    const advance = (now: number): void => {
      const at = linePhaseAt(clock(now));
      const closed = at.phase === "done" ? R.rounds : at.phase === "reveal" ? at.round + 1 : at.round;
      if (online) {
        const settled = online.latestRounds() ?? [];
        for (let i = rounds.length; i < Math.min(settled.length, R.rounds); i++) rounds.push(settled[i]!);
      } else {
        // The CPU's pick is random, made only now that the window has closed.
        while (rounds.length < closed) {
          const mine = myPicks[rounds.length] ?? null;
          rounds.push(youGuard ? settleRound(mine, null) : settleRound(null, mine));
        }
      }
      for (let i = 0; i < rounds.length; i++) if (shownAt[i] === undefined) shownAt[i] = now;
      // Done once every round's arrow has landed and had a moment on screen.
      const last = shownAt[R.rounds - 1];
      if (rounds.length === R.rounds && last !== undefined && now - last >= ARROW_LANDS_MS + 500) {
        end(outcomeForHits(hitsIn(rounds)));
      }
    };

    // --- drawing --------------------------------------------------------------------------------------------
    const draw = (now: number): void => {
      const at = started ? linePhaseAt(clock(now)) : { round: 0, phase: "pick" as const, msLeft: R.pickMs, msIn: 0 };
      // The round on screen: the latest one revealed, unless the next one's
      // picking has started.
      const revealing = rounds.length > 0 && (at.phase !== "pick" || at.round >= rounds.length) ? rounds.length - 1 : -1;
      const picking = started && !ended && at.phase === "pick" && at.round >= rounds.length;
      const current = picking ? -1 : revealing;
      const sinceReveal = current >= 0 ? now - (shownAt[current] ?? now) : 0;
      if (current !== lastRoundShown && current >= 0) {
        lastRoundShown = current;
        archers[rounds[current]!.shot]!.setTexture(ARCHER_FRAMES.ready);
      }

      // Timer bar: the pick window.
      barFill.width = PANEL_W * (picking ? at.msLeft / R.pickMs : 0);
      barFill.fillColor = at.msLeft < R.pickMs * 0.34 ? RED : GOLD;

      // Shield: my pick while I'm the Guardian picking; the real lane while
      // revealing; otherwise hidden behind a "?".
      laneGlow.clear();
      aim.clear();
      arrow.clear();
      // Revealing: it slides to its real lane -- from my pick (Guardian) or
      // from the middle (archers, who never saw it). Picking as the
      // Guardian: it sits where I've picked.
      let shieldLane: number | null = null;
      let shieldFrom: number | null = null;
      if (current >= 0) {
        shieldLane = rounds[current]!.shield;
        shieldFrom = youGuard ? (myPicks[current] ?? null) : null;
      } else if (picking && youGuard) {
        shieldLane = myPicks[at.round] ?? null;
        shieldFrom = shieldLane;
      }
      drawShield(shieldLane, shieldFrom, current >= 0 ? sinceReveal : SLIDE_MS);
      guessGuard.setVisible(shieldLane === null && !ended);
      guessArchers.setVisible(picking && youGuard);

      // Archers' aim while I'm picking as the archers.
      if (picking && !youGuard) {
        const lane = myPicks[at.round];
        archers.forEach((a, i) => a.setTexture(lane === i ? ARCHER_FRAMES.loose : ARCHER_FRAMES.ready).setAlpha(lane === null || lane === i ? 1 : 0.55));
        if (lane !== null && lane !== undefined) {
          laneGlow.fillStyle(0xff9a4a, 0.1).fillRect(PANEL_X, laneY(lane) - 70, PANEL_W, 140);
          for (let x = ARROW_FROM_X - 20; x > SHIELD_X + 30; x -= 26) aim.fillStyle(0xff9a4a, 0.6).fillRect(x - 10, laneY(lane) - 9, 12, 3);
        }
      } else if (picking && youGuard) {
        archers.forEach((a) => a.setTexture(ARCHER_FRAMES.ready).setAlpha(1));
        const lane = myPicks[at.round];
        if (lane !== null && lane !== undefined) laneGlow.fillStyle(0x6aa8ff, 0.08).fillRect(PANEL_X, laneY(lane) - 70, PANEL_W, 140);
      } else {
        archers.forEach((a) => a.setAlpha(1));
      }

      // The arrow of the round being revealed.
      if (current >= 0) {
        const round = rounds[current]!;
        const t = sinceReveal - SLIDE_MS;
        if (t >= 0 && t < FLIGHT_MS) {
          archers[round.shot]!.setTexture(ARCHER_FRAMES.loose);
          const toX = round.hit ? WALL_X : SHIELD_X + 18;
          drawArrow(Phaser.Math.Linear(ARROW_FROM_X, toX, t / FLIGHT_MS), laneY(round.shot) - 8);
        } else if (t >= FLIGHT_MS && !landed.has(current)) {
          landed.add(current);
          archers[round.shot]!.setTexture(ARCHER_FRAMES.ready);
          showLanding(round);
        }
        if (t >= FLIGHT_MS) {
          status.setText(round.hit ? "THROUGH!" : "BLOCKED!").setColor(round.hit ? "#ff8a7a" : "#bcd6ff");
        } else {
          status.setText(`${LANE_NAMES[round.shield]} shield · ${LANE_NAMES[round.shot]} shot`).setColor(TEXT.white);
        }
      } else if (picking) {
        const mine = myPicks[at.round];
        status
          .setText(`ROUND ${at.round + 1} — ${mine === null || mine === undefined ? "PICK A LANE" : `${LANE_NAMES[mine]}${touch ? "" : "  (↑ ↓ to change)"}`}`)
          .setColor("#ffe9a8");
      } else if (started && !ended) {
        status.setText("…").setColor(TEXT.muted); // online: waiting for the server's result
      } else {
        status.setText("");
      }
      if (ended) status.setText("");

      // Round pips and the ladder.
      pips.clear();
      for (let i = 0; i < R.rounds; i++) {
        const x = GAME_WIDTH / 2 - 80 + i * 80;
        const y = PANEL_Y + PANEL_H + 38;
        const r = landed.has(i) ? rounds[i] : undefined;
        const fill = !r ? 0x2a2c31 : r.hit ? 0xd8403a : 0x3c66c4;
        pips.fillStyle(fill, 1).fillCircle(x, y, 13);
        pips.lineStyle(2, i === (picking ? at.round : current) ? GOLD : 0x55585f, 1).strokeCircle(x, y, 13);
      }
      const hitsSoFar = [...landed].filter((i) => rounds[i]?.hit).length;
      ladder.forEach((t, hits) => t.setColor(hits === hitsSoFar ? "#ffe9a8" : TEXT.muted).setFontStyle(hits === hitsSoFar ? "800" : "400"));
    };

    // The shield in `lane`, sliding there from `from` (null = the middle)
    // over the first SLIDE_MS; the Guardian stands behind it. No lane: the
    // Guardian waits in the middle and the shield is hidden.
    const drawShield = (lane: number | null, from: number | null, msIn: number): void => {
      shield.clear();
      if (lane === null) {
        guardian.setY(laneY(0.5) + 50);
        return;
      }
      const k = Phaser.Math.Easing.Quadratic.Out(Phaser.Math.Clamp(msIn / SLIDE_MS, 0, 1));
      const sy = Phaser.Math.Linear(laneY(from ?? 0.5), laneY(lane), k);
      shield.fillStyle(0x000000, 0.35).fillRoundedRect(SHIELD_X - 18 + 4, sy - 62 + 6, 40, 124, 9);
      shield.fillStyle(0x3c66c4, 1).fillRoundedRect(SHIELD_X - 18, sy - 62, 40, 124, 9);
      shield.lineStyle(4, 0xd5d9e2, 1).strokeRoundedRect(SHIELD_X - 18, sy - 62, 40, 124, 9);
      shield.fillStyle(GOLD, 1).fillRect(SHIELD_X - 1, sy - 46, 6, 92).fillRect(SHIELD_X - 12, sy - 8, 28, 6);
      guardian.setY(sy + 50);
    };

    const drawArrow = (x: number, y: number): void => {
      arrow.lineStyle(3, 0xd9c9a3, 1).lineBetween(x, y, x + 44, y);
      arrow.fillStyle(0xe8e8e8, 1).fillTriangle(x - 9, y, x + 2, y - 6, x + 2, y + 6);
      arrow.fillStyle(0xd8403a, 1).fillTriangle(x + 34, y, x + 46, y - 7, x + 44, y);
      arrow.fillStyle(0xd8403a, 1).fillTriangle(x + 34, y, x + 46, y + 7, x + 44, y);
    };

    // An arrow just landed: sparks off the shield, or a crack in the wall.
    const showLanding = (round: LineRound): void => {
      const y = laneY(round.shot) - 8;
      if (!round.hit) {
        burst(scene, layer, SHIELD_X + 20, y, [0xffe9a8, 0xd5d9e2], 12, 40);
        playSfx("block");
        return;
      }
      burst(scene, layer, WALL_X, y, [0xff5a4f, 0xd8403a], 14, 46);
      cracks.lineStyle(3, 0x15151c, 1);
      cracks.lineBetween(PANEL_X + 4, y - 22, PANEL_X + 16, y - 4).lineBetween(PANEL_X + 16, y - 4, PANEL_X + 8, y + 10).lineBetween(PANEL_X + 8, y + 10, PANEL_X + 20, y + 26);
      scene.cameras.main.shake(140, 0.005);
      playSfx("hit");
    };

    // --- end -------------------------------------------------------------------------------------------------
    const end = (result: HoldTheLineOutcome | null): void => {
      if (ended || finished) return;
      ended = true;
      if (raf) window.cancelAnimationFrame(raf);
      raf = 0;
      draw(Date.now());
      if (result) {
        const hits = hitsForOutcome(result);
        const words = ["HELD!", "1 GOT THROUGH", "2 GOT THROUGH", "BROKEN!"][hits] ?? "";
        playSfx(hits <= 1 ? "shield" : "hit");
        banner.setText(words).setColor(hits <= 1 ? "#bcd6ff" : hits === 2 ? "#ffe9a8" : "#ffb27a");
        bannerSub.setText(`Unbreakable Bastion ×${holdTheLineMultiplier(result).toFixed(1)}`);
      } else {
        banner.setText("TIME!");
        bannerSub.setText("");
      }
      scene.tweens.add({ targets: banner, scale: { from: 1.4, to: 1 }, duration: 220, ease: "Back.easeOut" });
      timers.push(window.setTimeout(() => finish(result), 1500));
    };

    const finish = (result: HoldTheLineOutcome | null): void => {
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
    const onShutdown = (): void => finish(rounds.length === R.rounds ? outcomeForHits(hitsIn(rounds)) : null);
    scene.events.once("shutdown", onShutdown);
    raf = window.requestAnimationFrame(frameTick);
  });
}
