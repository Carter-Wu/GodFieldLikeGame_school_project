// One entry point for the class ultimate QTE overlays (see ULTIMATE_QTES in
// src/model/engine.ts): picks the overlay for the kind, decides this
// player's role in it, and adapts the online channel to it. Also the recap
// banner text for each kind.
//
// Online, one browser "runs" each QTE (ULTIMATE_QTE_KINDS[kind].runner) and
// the other's inputs are relayed to it; the runner's snapshots are relayed
// back. QteChannel is that relay (src/online/randomMatch.ts), kind-agnostic:
// each kind below decides what an input and a snapshot look like.

import type Phaser from "phaser";
import { ULTIMATE_QTE_KINDS, type UltimateQteKind, type UltimateQteOutcome } from "../model/engine.ts";
import { isClimbSnapshot, type ClimbSnapshot } from "../model/lavaClimb.ts";
import { isLineSnapshot, type LineSnapshot } from "../model/holdTheLine.ts";
import { runLavaClimb } from "./lavaClimbQte.ts";
import { runHoldTheLine } from "./holdTheLineQte.ts";
import { isBarrageSnapshot, type BarrageSnapshot } from "../model/shadowBarrage.ts";
import { runShadowBarrage } from "./shadowBarrageQte.ts";
import { isHordeSnapshot, type HordeSnapshot } from "../model/graveHorde.ts";
import { runGraveHorde } from "./graveHordeQte.ts";
import { isWorkshopSnapshot, type WorkshopSnapshot } from "../model/workshopTrials.ts";
import { runWorkshopTrials } from "./workshopTrialsQte.ts";
import type { ClashSide } from "./ultimateClash.ts";

export interface QteChannel {
  sendInput(input: unknown): void; // not the runner: my input, relayed to the runner
  inputs(): unknown[]; // the runner: the other side's inputs so far, in order
  sendSnapshot(snapshot: unknown): void; // the runner: relayed to the other side
  latestSnapshot(): unknown; // not the runner: the runner's latest snapshot (or null)
}

export interface UltimateQteOverlayOptions {
  kind: UltimateQteKind;
  mine: boolean; // it's my ultimate (I'm the caster)
  caster: ClashSide;
  opponent: ClashSide;
  seed: number;
  durationMs?: number;
  leadInMs?: number;
  channel?: QteChannel; // absent = vs CPU
}

// Whether this browser runs the QTE online (see ULTIMATE_QTE_KINDS.runner);
// never for one the server settles.
export function isQteRunner(kind: UltimateQteKind, mine: boolean): boolean {
  const { runner } = ULTIMATE_QTE_KINDS[kind];
  return runner === "server" ? false : (runner === "caster") === mine;
}

export function runUltimateQteOverlay(scene: Phaser.Scene, options: UltimateQteOverlayOptions): Promise<UltimateQteOutcome | null> {
  const { kind, mine, caster, opponent, seed, durationMs, leadInMs, channel } = options;
  const runner = isQteRunner(kind, mine);
  switch (kind) {
    case "lava_climb":
      return runLavaClimb(scene, {
        seed,
        role: mine ? "pyro" : "climber",
        pyro: caster,
        climber: opponent,
        durationMs,
        leadInMs,
        online: !channel
          ? undefined
          : runner
            ? {
                // The Pyromancer sends running tap totals; take the highest.
                remoteTaps: () =>
                  channel.inputs().reduce<number>((most, input) => Math.max(most, Number((input as { total?: unknown })?.total) || 0), 0),
                sendSnapshot: (s) => channel.sendSnapshot(s),
              }
            : {
                sendTaps: (total) => channel.sendInput({ total }),
                latestSnapshot: () => {
                  const s = channel.latestSnapshot();
                  return isClimbSnapshot(s) ? (s as ClimbSnapshot) : null;
                },
              },
      });
    case "hold_the_line":
      return runHoldTheLine(scene, {
        role: mine ? "guardian" : "archers",
        guardian: caster,
        archers: opponent,
        durationMs,
        leadInMs,
        // The server settles it: both send picks, both get the results.
        online: channel && {
          sendPick: (round, lane) => channel.sendInput({ round, lane }),
          latestRounds: () => {
            const s = channel.latestSnapshot();
            return isLineSnapshot(s) ? (s as LineSnapshot).rounds : null;
          },
        },
      });
    case "workshop_trials":
      return runWorkshopTrials(scene, {
        seed,
        role: mine ? "craftsman" : "opponent",
        craftsman: caster,
        opponent,
        durationMs,
        leadInMs,
        // The server settles it: both send answers, both get its snapshots.
        online: channel && {
          send: (input) => channel.sendInput(input),
          latest: () => {
            const s = channel.latestSnapshot();
            return isWorkshopSnapshot(s) ? (s as WorkshopSnapshot) : null;
          },
        },
      });
    case "grave_horde":
      return runGraveHorde(scene, {
        seed,
        role: mine ? "necromancer" : "fighter",
        necromancer: caster,
        fighter: opponent,
        durationMs,
        leadInMs,
        // The server settles it: both send inputs, both get its snapshots.
        online: channel && {
          send: (input) => channel.sendInput(input),
          latest: () => {
            const s = channel.latestSnapshot();
            return isHordeSnapshot(s) ? (s as HordeSnapshot) : null;
          },
        },
      });
    case "shadow_barrage":
      return runShadowBarrage(scene, {
        seed,
        role: mine ? "mage" : "shield",
        mage: caster,
        shield: opponent,
        durationMs,
        leadInMs,
        // The server settles it: both send inputs, both get its snapshots.
        online: channel && {
          send: (input) => channel.sendInput(input),
          latest: () => {
            const s = channel.latestSnapshot();
            return isBarrageSnapshot(s) ? (s as BarrageSnapshot) : null;
          },
        },
      });
  }
}

// The recap banner for a QTE's outcome. `tone` follows the multiplier:
// "boost" above 1, "weaken" below, "even" at 1.
export function qteRecapText(
  kind: UltimateQteKind,
  outcome: UltimateQteOutcome
): { title: string; line: string; tone: "boost" | "even" | "weaken" } {
  const m = ULTIMATE_QTE_KINDS[kind].multipliers[outcome] ?? 1;
  const tone = m > 1 ? "boost" : m < 1 ? "weaken" : "even";
  switch (kind) {
    case "lava_climb":
      return { title: "Lava Climb", line: outcome === "caught" ? "The lava took the knight!" : "The knight escaped!", tone };
    case "hold_the_line": {
      const lines: Record<string, string> = {
        held: "Every arrow blocked!",
        grazed: "1 arrow got through",
        cracked: "2 arrows got through",
        broken: "All 3 arrows got through!",
      };
      return { title: "Hold the Line", line: lines[outcome] ?? "", tone };
    }
    case "workshop_trials":
      return {
        title: "Workshop Trials",
        line: `Craftsman ${outcome[1]}/3 · Opponent ${outcome[3]}/3`,
        tone: (ULTIMATE_QTE_KINDS.workshop_trials.multipliers[outcome] ?? 1) > 1 ? "boost" : (ULTIMATE_QTE_KINDS.workshop_trials.multipliers[outcome] ?? 1) < 1 ? "weaken" : "even",
      };
    case "grave_horde":
      return {
        title: "Grave Horde",
        line: outcome === "overwhelmed" ? "The horde overwhelmed them!" : "The horde was cut down",
        tone: outcome === "overwhelmed" ? "boost" : "even",
      };
    case "shadow_barrage": {
      const lines: Record<string, string> = {
        warded: "The forcefield held off the shadows!",
        strained: "The forcefield strained but held",
        pierced: "Shadows pierced the forcefield!",
        shattered: "The forcefield shattered!",
      };
      return { title: "Shadow Barrage", line: lines[outcome] ?? "", tone };
    }
  }
}
