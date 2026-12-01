// Online PvP room, for both kinds of online match:
// - random match: Colyseus fills each public "battle" room with 2 players
//   (joinOrCreate), so the matchmaking itself is built in;
// - private room: created with { private: true }, it gets a short room code
//   as its id and stays out of random matchmaking; a friend joins by code
//   (joinById).
// Both get the same turn timer and 30s reconnection. The game rules are the
// same src/model/* files the browser uses.
import { Room, matchMaker, type Client, type Delayed } from "@colyseus/core";
import {
  CLASH_RULES,
  clampClashCount,
  createBattle,
  fromClientAction,
  isQteOutcome,
  isUltimateClash,
  runnerFavoredOutcome,
  ultimateQteFor,
  ULTIMATE_QTE_KINDS,
  passAction,
  resolveRound,
  isBattleOver,
} from "../src/model/engine.ts";
import type { Action, Battle, ClientAction, Fighter, UltimateQte, UltimateQteOutcome } from "../src/model/engine.ts";
import { isClimbSnapshot, randomSeed, LAVA_CLIMB_RULES } from "../src/model/lavaClimb.ts";
import {
  hitsIn,
  isLinePick,
  outcomeForHits,
  pickClosesAt,
  settleRound,
  HOLD_THE_LINE_RULES,
  type LineRound,
} from "../src/model/holdTheLine.ts";
import {
  barrageOutcome,
  barrageSnapshotOf,
  clickTarget,
  createBarrage,
  isBarrageInput,
  isBarrageOver,
  pressKey,
  settleSpheres,
  BARRAGE_INPUT_WINDOW,
  BARRAGE_SETTLE_DELAY_MS,
  SHADOW_BARRAGE_RULES,
  type Barrage,
} from "../src/model/shadowBarrage.ts";
import {
  createHorde,
  finishWord,
  hordeSnapshotOf,
  isHordeInput,
  isHordeOver,
  segmentOf,
  settleAttacks,
  slash,
  HORDE_SETTLE_DELAY_MS,
  GRAVE_HORDE_RULES,
  type Horde,
} from "../src/model/graveHorde.ts";
import {
  answer as answerPuzzle,
  createTrials,
  isTrialsDone,
  isWorkshopInput,
  solvedCount,
  timeOut,
  workshopOutcome,
  WORKSHOP_RULES,
  type Trials,
  type WorkshopSnapshot,
} from "../src/model/workshopTrials.ts";
import { findClassById } from "../src/model/catalog.ts";
import { buildDeckFromList, validateDeckList, type DeckListEntry } from "../src/model/decks.ts";
import { serializeFighter } from "../src/model/serialize.ts";
import type { ClassDef } from "../src/model/classes.ts";
import type { RandomMatchView, RematchEndReason } from "../src/online/randomMatchView.ts";
import { lockedCardsIn, ownsClass, type Economy, type MatchReward } from "../src/model/shop.ts";
import { admin } from "./supabase.ts";

interface JoinOptions {
  private?: boolean; // only read when the room is created
  token?: string;
  classId?: string;
  deckId?: string | null;
}

interface Seat {
  client: Client;
  userId: string;
  username: string;
  classDef: ClassDef;
  deckList: DeckListEntry[] | null;
  pick: Action | null;
  rematch: boolean; // pressed Rematch on the result screen
  reconnectBy: number | null; // while dropped: when the seat is given up (ms)
  reward: MatchReward | null; // Gold paid for the last random-match battle
  clashCount: number | null; // mash count sent for the pending ultimate clash
}

// Both players fired their ultimate: the round waits for both mash counts.
interface PendingClash {
  endsAt: number;
  timer: Delayed;
  note: string | undefined; // the resolve note to keep for when it resolves
}

// One player's ultimate fired its class QTE (ULTIMATE_QTES). The round
// waits for it. Who settles it is ULTIMATE_QTE_KINDS[kind].runner:
// - a browser (Lava Climb: the climber's). The other one's inputs ("qteIn")
//   are checked here and relayed to it, and its snapshots ("qteSnap") are
//   relayed back; a snapshot with an outcome settles the multiplier. The
//   runner's browser is trusted with the outcome -- fine for this project;
//   a server-side re-simulation would be the fix if it ever matters -- but
//   the outcome that favours the runner only counts once the full time
//   could have run.
// - the server (Hold the Line): both send their pick for each round
//   ("qteIn"); when a round's picks close the server settles it (a missing
//   pick = a random lane) and sends both players the results ("qteSnap").
// - the server (Shadow Barrage): the Black Mage sends keys and the shield
//   clicks ("qteIn"), each stamped with its own time; the server plays them
//   into its copy of the barrage, lands the spheres on a short tick, and
//   sends both players a snapshot ("qteSnap") whenever something changed.
// - the server (Workshop Trials): each player sends their answer to each
//   puzzle; the server checks it (the puzzles come from the seed), fails
//   puzzles whose time runs out, and sends both players the results.
// - the server (Grave Horde): the same, with the Necromancer's finished words
//   (checked against the seed's words) and the fighter's slashes.
// No outcome in time = no multiplier.
interface PendingQte {
  qte: UltimateQte;
  seed: number;
  startedAt: number;
  endsAt: number;
  timer: Delayed;
  inputs: number; // inputs relayed so far (Lava Climb: the highest tap total)
  note: string | undefined;
  line: PendingLine | null; // Hold the Line, run here
  barrage: PendingBarrage | null; // Shadow Barrage, run here
  horde: PendingHorde | null; // Grave Horde, run here
  workshop: PendingWorkshop | null; // Workshop Trials, run here
}

interface PendingWorkshop {
  craftsman: Trials; // the easy puzzles
  opponent: Trials; // the hard ones
  playStart: number;
  lastInputT: Map<Seat, number>;
  ticker: Delayed;
  finishing: boolean;
}

interface PendingHorde {
  state: Horde;
  playStart: number;
  lastInputT: Map<Seat, number>;
  ticker: Delayed;
  finishing: boolean;
}

interface PendingBarrage {
  state: Barrage;
  playStart: number; // when casting starts (after the lead-in)
  lastInputT: Map<Seat, number>; // each seat's last input time, to keep them in order
  ticker: Delayed;
  finishing: boolean;
}

// How often the server lands Shadow Barrage spheres and checks for the end.
const BARRAGE_TICK_MS = 50;

interface PendingLine {
  picks: Array<{ shield: number | null; shot: number | null }>; // per round
  rounds: LineRound[]; // settled so far
  timers: Delayed[];
}

// Hold the Line: picks sent right at the end of the window still count if
// they arrive within this long.
const LINE_PICK_SLACK_MS = 300;

// No ambiguous characters (0/O, 1/I) so a code read out loud still works.
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 5;

function randomCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(CODE_LENGTH));
  return Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
}

const RECONNECT_SECONDS = 30;
const TURN_SECONDS = 30;
// After a battle ends, both players get this long to press Rematch.
const REMATCH_SECONDS = 30;
// Extra time after the turn ends before the server passes for a player, so a
// turn the browser auto-sends at 0s still arrives in time.
const TURN_GRACE_MS = 2000;

export class BattleRoom extends Room {
  maxClients = 2;
  private seats: Seat[] = [];
  private battle: Battle | null = null;
  private turnEndsAt: number | null = null;
  private turnTimer: Delayed | null = null;
  private recorded = false;
  private isPrivate = false; // private room: games here don't count toward the record
  private game = 0; // counts battles in this room; goes up on each rematch
  private rematchEndsAt: number | null = null;
  private rematchTimer: Delayed | null = null;
  private forfeitBy: Seat | null = null; // who left mid-battle, if anyone
  private clash: PendingClash | null = null;
  private pendingQte: PendingQte | null = null;

  // Runs before onJoin: check the Supabase login and the chosen deck.
  async onAuth(_client: Client, options: JoinOptions) {
    const { data, error } = await admin.auth.getUser(options.token ?? "");
    if (error || !data.user || data.user.is_anonymous) throw new Error("Log in to an account to play online");
    const userId = data.user.id;
    // Same display name as src/online/authApi.ts toAccount().
    const username =
      (data.user.user_metadata?.["username"] as string | undefined) || data.user.email?.split("@")[0] || "Player";
    if (this.seats.some((s) => s.userId === userId)) throw new Error("You're already in this match");

    const classDef = findClassById(String(options.classId));
    const owned = await unlocksOf(userId);
    if (!ownsClass(owned, classDef.id)) throw new Error(`Unlock ${classDef.name} in the shop first`);
    let deckList: DeckListEntry[] | null = null;
    if (options.deckId) {
      const { data: deck } = await admin
        .from("decks")
        .select("class_id, cards")
        .eq("id", options.deckId)
        .eq("user_id", userId)
        .maybeSingle();
      if (!deck || deck.class_id !== classDef.id) throw new Error("Deck not found");
      const problem = validateDeckList(classDef, deck.cards);
      if (problem) throw new Error(`That deck can't be used: ${problem}`);
      const locked = lockedCardsIn(owned, deck.cards as DeckListEntry[]);
      if (locked.length) throw new Error(`That deck uses cards you haven't unlocked: ${locked.join(", ")}`);
      deckList = deck.cards as DeckListEntry[];
    }
    return { userId, username, classDef, deckList };
  }

  onJoin(
    client: Client,
    _options: JoinOptions,
    auth: { userId: string; username: string; classDef: ClassDef; deckList: DeckListEntry[] | null }
  ) {
    this.seats.push({ client, ...auth, pick: null, rematch: false, reconnectBy: null, reward: null, clashCount: null });
    if (this.seats.length < 2) {
      client.send("waiting");
      return;
    }
    this.startBattle();
  }

  // A new battle with both seats' classes and decks: the first one, and
  // each rematch.
  private startBattle() {
    const [p1, p2] = this.seats as [Seat, Seat];
    // Fighters go by player name (battle log, panels); the same name twice
    // gets (P1)/(P2).
    const sameName = p1.username === p2.username;
    this.battle = createBattle(p1.classDef, p2.classDef, {
      playerLabel: sameName ? `${p1.username} (P1)` : p1.username,
      cpuLabel: sameName ? `${p2.username} (P2)` : p2.username,
      playerDeck: p1.deckList ? buildDeckFromList(p1.deckList) : null,
      cpuDeck: p2.deckList ? buildDeckFromList(p2.deckList) : null,
    });
    this.game++;
    this.recorded = false;
    this.forfeitBy = null;
    for (const seat of this.seats) {
      seat.pick = null;
      seat.rematch = false;
      seat.reward = null;
      seat.clashCount = null;
    }
    this.stopClash();
    this.stopQte();
    this.stopRematchTimer();
    this.startTurnTimer();
    this.sendViews();
  }

  async onCreate(options: JoinOptions) {
    if (options.private) {
      this.isPrivate = true;
      // The room code is the room id, so joinById(code) finds it.
      let code = randomCode();
      for (let i = 0; i < 5 && (await matchMaker.query({ roomId: code })).length > 0; i++) code = randomCode();
      this.roomId = code;
      await this.setPrivate(true); // never handed out by joinOrCreate
    }
    this.onMessage("pick", (client, action: ClientAction) => {
      const seat = this.seatOf(client);
      if (!this.battle || !seat || seat.pick) return;
      const fighter = this.fighterOf(seat);
      const opponent = fighter === this.battle.player ? this.battle.cpu : this.battle.player;
      // The whole turn (cards, ultimate, targets, monster orders), re-checked
      // against the server's own copy of the battle.
      const picked = fromClientAction(fighter, opponent, action);
      if (!picked) return client.send("error", "You can't play that right now");
      seat.pick = picked;
      this.resolveIfReady();
    });
    // Ultimate clash: each player's mash count. Once both are in (or the
    // window closes), the round resolves.
    this.onMessage("clash", (client, message: { count?: unknown }) => {
      const seat = this.seatOf(client);
      if (!this.clash || !seat || seat.clashCount !== null) return;
      seat.clashCount = clampClashCount(message?.count);
      if (this.seats.every((s) => s.clashCount !== null)) this.finishClash();
      else this.sendViews();
    });
    // Class ultimate QTE input: a pick for the server to settle (Hold the
    // Line), or the non-runner's input, checked and relayed to the runner.
    this.onMessage("qteIn", (client, message: unknown) => {
      const pending = this.pendingQte;
      const seat = this.seatOf(client);
      if (!pending || !seat) return;
      if (pending.line) return this.takeLinePick(pending, pending.line, seat, message);
      if (pending.barrage) return this.takeBarrageInput(pending, pending.barrage, seat, message);
      if (pending.horde) return this.takeHordeInput(pending, pending.horde, seat, message);
      if (pending.workshop) return this.takeWorkshopInput(pending, pending.workshop, seat, message);
      if (seat === this.runnerSeat(pending)) return;
      const input = this.checkQteInput(pending, message);
      if (input) this.runnerSeat(pending)?.client.send("qteIn", input);
    });
    // Class ultimate QTE: the runner's snapshot, relayed back; one with an
    // outcome ends it.
    this.onMessage("qteSnap", (client, snapshot: unknown) => {
      const pending = this.pendingQte;
      const seat = this.seatOf(client);
      if (!pending || pending.line || pending.barrage || pending.horde || pending.workshop || !seat || seat !== this.runnerSeat(pending)) return;
      const { kind } = pending.qte;
      if (kind !== "lava_climb" || !isClimbSnapshot(snapshot)) return;
      this.otherSeat(seat)?.client.send("qteSnap", snapshot);
      const outcome = (snapshot as { outcome: unknown }).outcome;
      if (!isQteOutcome(kind, outcome)) return;
      // The runner's own win only counts once the full time could have run.
      const { leadInMs, durationMs } = ULTIMATE_QTE_KINDS[kind].timing;
      if (outcome === runnerFavoredOutcome(kind) && Date.now() - pending.startedAt < leadInMs + durationMs - 1500) return;
      this.finishQte(outcome);
    });
    // Rematch: once both press it before the window closes, a new battle starts.
    this.onMessage("rematch", (client) => {
      const seat = this.seatOf(client);
      if (!seat || seat.rematch || this.rematchEndsAt === null) return;
      seat.rematch = true;
      if (this.seats.every((s) => s.rematch)) this.startBattle();
      else this.sendViews(); // the opponent sees "wants a rematch"
    });
  }

  // Resolve the round once both players have locked in; otherwise just show
  // "opponent has chosen".
  private resolveIfReady(note?: string) {
    const [p1, p2] = this.seats as [Seat, Seat];
    if (!this.battle || !p1.pick || !p2.pick || this.clash || this.pendingQte) return this.sendViews();

    // Both fired their ultimate: hold the round for the mash QTE first.
    if (isUltimateClash(p1.pick, p2.pick)) return this.startClash(note);
    // One fired an ultimate with a class QTE: hold the round for that.
    const qte = ultimateQteFor(this.battle, p1.pick, p2.pick);
    if (qte) return this.startQte(qte, note);
    this.finishRound(null, note);
  }

  private finishRound(
    counts: { playerCount: number; cpuCount: number } | null,
    note?: string,
    qte: (UltimateQte & { outcome: UltimateQteOutcome }) | null = null
  ) {
    const [p1, p2] = this.seats as [Seat, Seat];
    if (!this.battle || !p1.pick || !p2.pick) return;
    resolveRound(this.battle, p1.pick, p2.pick, counts, qte);
    if (note) this.battle.log.unshift(note);
    p1.pick = p2.pick = null;
    if (isBattleOver(this.battle)) {
      this.stopTurnTimer();
      void this.recordResult();
      this.startRematchTimer();
      this.sendViews();
      return;
    }
    this.startTurnTimer();
    this.sendViews();
  }

  // Each round has TURN_SECONDS; whoever hasn't ended their turn by then
  // passes (plays nothing).
  private startTurnTimer() {
    this.stopTurnTimer();
    this.turnEndsAt = Date.now() + TURN_SECONDS * 1000;
    this.turnTimer = this.clock.setTimeout(() => {
      if (!this.battle || isBattleOver(this.battle)) return;
      for (const seat of this.seats) seat.pick ??= passAction();
      this.resolveIfReady("Time's up! Players who hadn't ended their turn passed.");
    }, TURN_SECONDS * 1000 + TURN_GRACE_MS);
  }

  // Lead-in + mashing + grace for the count to arrive; a count that hasn't
  // arrived by then (dropped, closed tab) counts as 0.
  private startClash(note?: string) {
    this.stopTurnTimer();
    for (const seat of this.seats) seat.clashCount = null;
    const ms = CLASH_RULES.leadInMs + CLASH_RULES.durationMs + CLASH_RULES.graceMs;
    this.clash = {
      endsAt: Date.now() + ms,
      timer: this.clock.setTimeout(() => this.finishClash(), ms),
      note,
    };
    this.sendViews();
  }

  private finishClash() {
    const clash = this.clash;
    if (!clash) return;
    this.stopClash();
    const [p1, p2] = this.seats as [Seat, Seat];
    const counts = { playerCount: p1.clashCount ?? 0, cpuCount: p2.clashCount ?? 0 };
    for (const seat of this.seats) seat.clashCount = null;
    this.finishRound(counts, clash.note);
  }

  private stopClash() {
    this.clash?.timer.clear();
    this.clash = null;
  }

  // Lead-in + the QTE + grace for the runner's outcome to arrive (a fallback
  // when the server runs it: it finishes on its own before then).
  private startQte(qte: UltimateQte, note?: string) {
    this.stopTurnTimer();
    const info = ULTIMATE_QTE_KINDS[qte.kind];
    const { leadInMs, durationMs, graceMs } = info.timing;
    const ms = leadInMs + durationMs + graceMs + (info.runner === "server" ? 3000 : 0);
    const now = Date.now();
    const pending: PendingQte = {
      qte,
      seed: randomSeed(),
      startedAt: now,
      endsAt: now + ms,
      timer: this.clock.setTimeout(() => this.finishQte(null), ms),
      inputs: 0,
      note,
      line: null,
      barrage: null,
      horde: null,
      workshop: null,
    };
    if (qte.kind === "hold_the_line") pending.line = this.startLine(pending);
    if (qte.kind === "shadow_barrage") pending.barrage = this.startBarrage(pending);
    if (qte.kind === "grave_horde") pending.horde = this.startHorde(pending);
    if (qte.kind === "workshop_trials") pending.workshop = this.startWorkshop(pending);
    this.pendingQte = pending;
    this.sendViews();
  }

  // Hold the Line: settle each round when its picks close, then finish once
  // the last reveal (and the result banner) has played in the browsers.
  private startLine(pending: PendingQte): PendingLine {
    const R = HOLD_THE_LINE_RULES;
    const line: PendingLine = {
      picks: Array.from({ length: R.rounds }, () => ({ shield: null, shot: null })),
      rounds: [],
      timers: [],
    };
    for (let round = 0; round < R.rounds; round++) {
      const at = R.leadInMs + pickClosesAt(round) + LINE_PICK_SLACK_MS;
      line.timers.push(
        this.clock.setTimeout(() => {
          if (this.pendingQte !== pending) return;
          const { shield, shot } = line.picks[round]!;
          line.rounds.push(settleRound(shield, shot));
          for (const seat of this.seats) seat.client.send("qteSnap", { rounds: line.rounds });
          if (line.rounds.length === R.rounds) {
            const outcome = outcomeForHits(hitsIn(line.rounds));
            line.timers.push(this.clock.setTimeout(() => this.finishQte(outcome), R.revealMs + 1200));
          }
        }, at)
      );
    }
    return line;
  }

  // Shadow Barrage: land spheres every tick; when it's over, let the result
  // banner play in the browsers, then resolve.
  private startBarrage(pending: PendingQte): PendingBarrage {
    const barrage: PendingBarrage = {
      state: createBarrage(pending.seed),
      playStart: pending.startedAt + SHADOW_BARRAGE_RULES.leadInMs,
      lastInputT: new Map(),
      ticker: this.clock.setInterval(() => {
        if (this.pendingQte !== pending || barrage.finishing) return;
        const t = Date.now() - barrage.playStart - BARRAGE_SETTLE_DELAY_MS;
        if (settleSpheres(barrage.state, t).length > 0) this.sendBarrage(barrage);
        if (isBarrageOver(barrage.state, t)) {
          barrage.finishing = true;
          this.sendBarrage(barrage);
          const outcome = barrageOutcome(barrage.state);
          barrage.ticker.clear();
          pending.timer.clear();
          pending.timer = this.clock.setTimeout(() => this.finishQte(outcome), 1800);
        }
      }, BARRAGE_TICK_MS),
      finishing: false,
    };
    return barrage;
  }

  // Shadow Barrage: a key from the Black Mage or a click from the shield, at
  // the time the player stamped on it if that's close to the server's clock.
  private takeBarrageInput(pending: PendingQte, barrage: PendingBarrage, seat: Seat, message: unknown) {
    if (!isBarrageInput(message) || barrage.finishing) return;
    const now = Date.now() - barrage.playStart;
    const inWindow = message.t >= now - BARRAGE_INPUT_WINDOW.past && message.t <= now + BARRAGE_INPUT_WINDOW.future;
    const t = Math.max(inWindow ? message.t : now, barrage.lastInputT.get(seat) ?? -Infinity);
    barrage.lastInputT.set(seat, t);
    const isMage = seat === this.casterSeat(pending.qte);
    let changed = false;
    if ("key" in message) {
      if (isMage) changed = pressKey(barrage.state, message.key, t) !== "ignored";
    } else if (!isMage) {
      changed = clickTarget(barrage.state, message.sphere, message.which, t);
    }
    if (changed) this.sendBarrage(barrage);
  }

  // Workshop Trials: fail puzzles whose time is up; once both sides are
  // done, let the banner play, then resolve.
  private startWorkshop(pending: PendingQte): PendingWorkshop {
    const workshop: PendingWorkshop = {
      craftsman: createTrials(pending.seed, "easy"),
      opponent: createTrials(pending.seed, "hard"),
      playStart: pending.startedAt + WORKSHOP_RULES.leadInMs,
      lastInputT: new Map(),
      ticker: this.clock.setInterval(() => {
        if (this.pendingQte !== pending || workshop.finishing) return;
        // A little slack past each deadline for an answer still on its way.
        const t = Date.now() - workshop.playStart - 400;
        const a = timeOut(workshop.craftsman, t);
        const b = timeOut(workshop.opponent, t);
        if (a || b) this.sendWorkshop(workshop);
        this.finishWorkshopIfDone(pending, workshop);
      }, 100),
      finishing: false,
    };
    return workshop;
  }

  private takeWorkshopInput(pending: PendingQte, workshop: PendingWorkshop, seat: Seat, message: unknown) {
    if (!isWorkshopInput(message) || workshop.finishing) return;
    const now = Date.now() - workshop.playStart;
    const inWindow = message.t >= now - BARRAGE_INPUT_WINDOW.past && message.t <= now + BARRAGE_INPUT_WINDOW.future;
    const t = Math.max(inWindow ? message.t : now, workshop.lastInputT.get(seat) ?? -Infinity);
    workshop.lastInputT.set(seat, t);
    const trials = seat === this.casterSeat(pending.qte) ? workshop.craftsman : workshop.opponent;
    if (answerPuzzle(trials, message.puzzle, message.answer, t) === null) return;
    this.sendWorkshop(workshop);
    this.finishWorkshopIfDone(pending, workshop);
  }

  private finishWorkshopIfDone(pending: PendingQte, workshop: PendingWorkshop) {
    if (workshop.finishing || !isTrialsDone(workshop.craftsman) || !isTrialsDone(workshop.opponent)) return;
    workshop.finishing = true;
    workshop.ticker.clear();
    const outcome = workshopOutcome(solvedCount(workshop.craftsman), solvedCount(workshop.opponent));
    this.sendWorkshop(workshop, outcome);
    pending.timer.clear();
    pending.timer = this.clock.setTimeout(() => this.finishQte(outcome), 2000);
  }

  private sendWorkshop(workshop: PendingWorkshop, outcome: WorkshopSnapshot["outcome"] = null) {
    const snapshot: WorkshopSnapshot = {
      t: Math.round(Date.now() - workshop.playStart),
      craftsman: [...workshop.craftsman.results],
      opponent: [...workshop.opponent.results],
      outcome,
    };
    for (const seat of this.seats) seat.client.send("qteSnap", snapshot);
  }

  // Grave Horde: land attacks every tick; when it's over (overwhelmed, or
  // every zombie has attacked after typing time), let the banner play, then resolve.
  private startHorde(pending: PendingQte): PendingHorde {
    const horde: PendingHorde = {
      state: createHorde(pending.seed),
      playStart: pending.startedAt + GRAVE_HORDE_RULES.leadInMs,
      lastInputT: new Map(),
      ticker: this.clock.setInterval(() => {
        if (this.pendingQte !== pending || horde.finishing) return;
        const t = Date.now() - horde.playStart - HORDE_SETTLE_DELAY_MS;
        if (settleAttacks(horde.state, t).length > 0) this.sendHorde(horde);
        if (isHordeOver(horde.state, t) && horde.state.outcome) {
          horde.finishing = true;
          this.sendHorde(horde);
          const outcome = horde.state.outcome;
          horde.ticker.clear();
          pending.timer.clear();
          pending.timer = this.clock.setTimeout(() => this.finishQte(outcome), 1800);
        }
      }, BARRAGE_TICK_MS),
      finishing: false,
    };
    return horde;
  }

  // Grave Horde: a finished word from the Necromancer or a slash from the
  // fighter, at the time the player stamped on it if that's close to the
  // server's clock.
  private takeHordeInput(pending: PendingQte, horde: PendingHorde, seat: Seat, message: unknown) {
    if (!isHordeInput(message) || horde.finishing) return;
    const now = Date.now() - horde.playStart;
    const inWindow = message.t >= now - BARRAGE_INPUT_WINDOW.past && message.t <= now + BARRAGE_INPUT_WINDOW.future;
    const t = Math.max(inWindow ? message.t : now, horde.lastInputT.get(seat) ?? -Infinity);
    horde.lastInputT.set(seat, t);
    const isNecro = seat === this.casterSeat(pending.qte);
    let changed = false;
    if ("word" in message) {
      if (isNecro) changed = finishWord(horde.state, message.word, message.text, t);
    } else if (!isNecro) {
      changed = slash(horde.state, segmentOf(message.slash), t) !== null;
    }
    if (changed) this.sendHorde(horde);
  }

  private sendHorde(horde: PendingHorde) {
    const snapshot = hordeSnapshotOf(horde.state, Date.now() - horde.playStart);
    for (const seat of this.seats) seat.client.send("qteSnap", snapshot);
  }

  private sendBarrage(barrage: PendingBarrage) {
    const snapshot = barrageSnapshotOf(barrage.state, Date.now() - barrage.playStart);
    for (const seat of this.seats) seat.client.send("qteSnap", snapshot);
  }

  // Hold the Line: a pick for the round still open (the last one counts).
  private takeLinePick(pending: PendingQte, line: PendingLine, seat: Seat, message: unknown) {
    if (!isLinePick(message)) return;
    if (message.round !== line.rounds.length || message.round >= HOLD_THE_LINE_RULES.rounds) return;
    if (Date.now() - pending.startedAt < HOLD_THE_LINE_RULES.leadInMs - LINE_PICK_SLACK_MS) return;
    const picks = line.picks[message.round]!;
    if (seat === this.casterSeat(pending.qte)) picks.shield = message.lane;
    else picks.shot = message.lane;
  }

  // The non-runner's input, if it's plausible: what gets relayed, or null.
  private checkQteInput(pending: PendingQte, message: unknown): object | null {
    const { kind } = pending.qte;
    const elapsed = Math.max(0, Date.now() - pending.startedAt - ULTIMATE_QTE_KINDS[kind].timing.leadInMs);
    if (kind === "lava_climb") {
      // The Pyromancer's running tap total, no faster than a human could mash.
      const total = Math.floor(Number((message as { total?: unknown })?.total));
      if (!Number.isFinite(total) || total <= pending.inputs) return null;
      const most = Math.ceil((LAVA_CLIMB_RULES.maxTapRate * elapsed) / 1000) + 3;
      pending.inputs = Math.max(pending.inputs, Math.min(total, most));
      return { total: pending.inputs };
    }
    return null;
  }

  private finishQte(outcome: UltimateQteOutcome | null) {
    const pending = this.pendingQte;
    if (!pending) return;
    this.stopQte();
    this.finishRound(null, pending.note, outcome ? { ...pending.qte, outcome } : null);
  }

  private stopQte() {
    this.pendingQte?.timer.clear();
    for (const t of this.pendingQte?.line?.timers ?? []) t.clear();
    this.pendingQte?.barrage?.ticker.clear();
    this.pendingQte?.horde?.ticker.clear();
    this.pendingQte?.workshop?.ticker.clear();
    this.pendingQte = null;
  }

  // The seat whose ultimate the QTE is for.
  private casterSeat(qte: UltimateQte): Seat | undefined {
    return qte.side === "player" ? this.seats[0] : this.seats[1];
  }

  // The seat whose browser runs the QTE (none when the server runs it).
  private runnerSeat(pending: PendingQte): Seat | undefined {
    const { runner } = ULTIMATE_QTE_KINDS[pending.qte.kind];
    if (runner === "server") return undefined;
    const caster = this.casterSeat(pending.qte);
    return runner === "caster" ? caster : this.otherSeat(caster);
  }

  private stopTurnTimer() {
    this.turnTimer?.clear();
    this.turnTimer = null;
    this.turnEndsAt = null;
  }

  // The rematch window. If it runs out before both press Rematch, everyone
  // goes back to the lobby.
  private startRematchTimer() {
    this.stopRematchTimer();
    this.rematchEndsAt = Date.now() + REMATCH_SECONDS * 1000;
    this.rematchTimer = this.clock.setTimeout(() => this.endRoom("timeout"), REMATCH_SECONDS * 1000);
  }

  private stopRematchTimer() {
    this.rematchTimer?.clear();
    this.rematchTimer = null;
    this.rematchEndsAt = null;
  }

  // No rematch: tell whoever is still here why, then close the room.
  private endRoom(reason: RematchEndReason) {
    this.stopRematchTimer();
    this.lock(); // nobody new can take the empty seat in the meantime
    for (const seat of this.seats) if (seat.reconnectBy === null) seat.client.send("rematchEnded", reason);
    this.disconnect();
  }

  // Lost connection (closed tab, wifi drop): hold the seat for a while.
  // If they don't come back in time, onLeave counts it as a forfeit.
  async onDrop(client: Client) {
    // After the battle there's nothing to hold the seat for: the rematch
    // window is only 30 seconds anyway. onLeave runs right after this.
    if (this.battle && isBattleOver(this.battle)) return;
    const seat = this.seatOf(client);
    if (seat) seat.reconnectBy = Date.now() + RECONNECT_SECONDS * 1000;
    if (this.battle) this.sendViews(); // the opponent sees the countdown
    await this.allowReconnection(client, RECONNECT_SECONDS);
  }

  onReconnect(client: Client) {
    const seat = this.seats.find((s) => s.client.sessionId === client.sessionId);
    if (seat) {
      seat.client = client;
      seat.reconnectBy = null;
    }
    if (this.battle) this.sendViews();
  }

  // Left for good (pressed Leave, or didn't come back in time) = forfeit.
  async onLeave(client: Client) {
    const seat = this.seatOf(client);
    if (seat) seat.reconnectBy = null;
    // Left before an opponent arrived: free the seat for the next player.
    if (!this.battle) {
      this.seats = this.seats.filter((s) => s !== seat);
      return;
    }
    if (isBattleOver(this.battle)) {
      // Left during the rematch window: no rematch, the other player goes back.
      if (this.rematchEndsAt !== null) {
        this.seats = this.seats.filter((s) => s !== seat);
        this.endRoom("opponentLeft");
      }
      return;
    }
    this.stopTurnTimer();
    this.stopClash();
    this.stopQte();
    const other = this.otherSeat(seat);
    if (other) {
      this.battle.winner = this.fighterOf(other);
      this.battle.log.unshift("Opponent left the match.");
      this.forfeitBy = seat ?? null;
      this.sendViews();
      // The room closes next: wait for the Gold so the winner still sees it.
      await this.recordResult();
    }
    this.disconnect();
  }

  // Both players' match_history rows, once per battle -- the table's trigger
  // (supabase/migrations/*_match_history.sql) updates pvp_records and keeps
  // only the last 5. A failed write only costs the record, not the match.
  // Then each player's Gold (grant_match_reward in
  // supabase/migrations/*_rewards_and_unlocks.sql), sent to them in the view.
  private async recordResult() {
    const battle = this.battle;
    // Only random matches count; private rooms are friendly games.
    if (!battle || this.isPrivate || this.recorded || this.seats.length < 2) return;
    this.recorded = true;
    const rewards = this.grantRewards(battle);
    const rows = this.seats.map((seat) => {
      const me = this.fighterOf(seat);
      const other = this.otherSeat(seat)!;
      return {
        user_id: seat.userId,
        result: battle.draw ? "draw" : battle.winner === me ? "win" : "loss",
        my_class: seat.classDef.id,
        opponent_class: other.classDef.id,
        opponent_name: other.username,
        rounds: battle.round,
      };
    });
    const { error } = await admin.from("match_history").insert(rows);
    if (error) console.error("Couldn't save match history:", error.message);
    await rewards;
  }

  // Rounds actually played: a forfeit ends the battle in the middle of a round.
  private turnsPlayed(battle: Battle): number {
    return this.forfeitBy ? battle.round - 1 : battle.round;
  }

  private async grantRewards(battle: Battle): Promise<void> {
    const game = this.game;
    const turns = this.turnsPlayed(battle);
    await Promise.all(
      this.seats.map(async (seat) => {
        const me = this.fighterOf(seat);
        const { data, error } = await admin.rpc("grant_match_reward", {
          p_user_id: seat.userId,
          p_result: battle.draw ? "draw" : battle.winner === me ? "win" : "loss",
          p_turns: turns,
          p_surrendered: this.forfeitBy === seat,
        });
        if (error) console.error("Couldn't pay the match reward:", error.message);
        else seat.reward = data as MatchReward;
      })
    );
    if (this.game === game && this.battle === battle) this.sendViews();
  }

  private seatOf(client: Client) {
    return this.seats.find((s) => s.client.sessionId === client.sessionId);
  }

  private otherSeat(seat: Seat | undefined) {
    return seat && this.seats.find((s) => s !== seat);
  }

  private fighterOf(seat: Seat): Fighter {
    return seat === this.seats[0] ? this.battle!.player : this.battle!.cpu;
  }

  // Each player sees both fighters' public stats but only their own hand.
  private sendViews() {
    const battle = this.battle!;
    const now = Date.now();
    for (const seat of this.seats) {
      if (seat.reconnectBy !== null) continue; // dropped: gets a fresh view on reconnect
      const other = this.otherSeat(seat);
      const me = this.fighterOf(seat);
      const opponent = me === battle.player ? battle.cpu : battle.player;
      seat.client.send("state", {
        round: battle.round,
        me: { ...serializeFighter(me), hand: me.hand }, // own hand only, never the deck order
        opponent: serializeFighter(opponent),
        log: battle.log,
        over: isBattleOver(battle),
        myReady: seat.pick !== null,
        opponentReady: other?.pick != null,
        // Time left, not a timestamp, so the browser's clock doesn't matter.
        turnMsLeft: this.turnEndsAt === null ? null : Math.max(0, this.turnEndsAt - now),
        opponentReconnectMsLeft: other?.reconnectBy == null ? null : Math.max(0, other.reconnectBy - now),
        game: this.game,
        rematchMsLeft: this.rematchEndsAt === null ? null : Math.max(0, this.rematchEndsAt - now),
        myRematch: seat.rematch,
        opponentRematch: other?.rematch ?? false,
        result: battle.draw ? "draw" : battle.winner === me ? "win" : battle.winner ? "lose" : null,
        rewards: !this.isPrivate,
        reward: seat.reward,
        clashMsLeft: this.clash ? Math.max(0, this.clash.endsAt - now) : null,
        myClashSent: seat.clashCount !== null,
        ultimateQte: this.pendingQte
          ? {
              kind: this.pendingQte.qte.kind,
              seed: this.pendingQte.seed,
              mine: this.casterSeat(this.pendingQte.qte) === seat,
              msLeft: Math.max(0, this.pendingQte.endsAt - now),
            }
          : null,
      } satisfies RandomMatchView);
    }
  }
}

// What a player owns (unlocks_for in supabase/migrations/*_rewards_and_unlocks.sql),
// shaped as an Economy for ownsClass / lockedCardsIn. If the shop isn't set up
// on this database yet, everyone may play everything.
async function unlocksOf(userId: string): Promise<Economy | null> {
  const { data, error } = await admin.rpc("unlocks_for", { p_user_id: userId });
  if (error) {
    console.warn("Couldn't check unlocks (is the rewards_and_unlocks migration applied?):", error.message);
    return null;
  }
  const d = data as { admin?: boolean; classes?: string[]; cards?: string[] };
  return {
    admin: d.admin === true,
    gold: 0,
    dailyGold: 0,
    firstWinAvailable: false,
    classes: d.classes ?? [],
    cards: d.cards ?? [],
  };
}
