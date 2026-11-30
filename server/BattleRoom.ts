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
  isUltimateClash,
  passAction,
  resolveRound,
  isBattleOver,
} from "../src/model/engine.ts";
import type { Action, Battle, ClientAction, Fighter } from "../src/model/engine.ts";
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
    if (!this.battle || !p1.pick || !p2.pick || this.clash) return this.sendViews();

    // Both fired their ultimate: hold the round for the mash QTE first.
    if (isUltimateClash(p1.pick, p2.pick)) return this.startClash(note);
    this.finishRound(null, note);
  }

  private finishRound(counts: { playerCount: number; cpuCount: number } | null, note?: string) {
    const [p1, p2] = this.seats as [Seat, Seat];
    if (!this.battle || !p1.pick || !p2.pick) return;
    resolveRound(this.battle, p1.pick, p2.pick, counts);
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
