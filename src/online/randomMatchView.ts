// What the Colyseus server (server/BattleRoom.ts) sends each player after
// every change, from that player's point of view. Types only, so both the
// server and the browser can import it.
import type { SerializedFighter } from "../model/serialize.ts";
import type { MatchReward } from "../model/shop.ts";

export interface RandomMatchView {
  round: number;
  me: SerializedFighter; // includes my hand, never my deck order
  opponent: SerializedFighter; // public info only
  log: string[];
  over: boolean;
  result: "win" | "lose" | "draw" | null;
  myReady: boolean;
  opponentReady: boolean;
  turnMsLeft: number | null; // time left to end this turn; null when the match is over
  opponentReconnectMsLeft: number | null; // set while the opponent is disconnected
  game: number; // which battle in this room; goes up on each rematch
  rematchMsLeft: number | null; // set while the post-battle rematch window is open
  myRematch: boolean; // I pressed Rematch
  opponentRematch: boolean; // the opponent pressed Rematch
  rewards: boolean; // this match pays Gold (random matches; not private rooms)
  reward: MatchReward | null; // my Gold for this battle, once the server has paid it
  // Set while both players' ultimates are clashing (see CLASH_RULES): time
  // left to send my mash count ("clash" message), and whether I already did.
  clashMsLeft: number | null;
  myClashSent: boolean;
}

// Sent as "rematchEnded" just before the room closes after a battle.
export type RematchEndReason = "timeout" | "opponentLeft";
