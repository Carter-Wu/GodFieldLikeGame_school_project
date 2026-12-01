# Design Notes — Core Gameplay Mechanics (v2 concept)

Status: **partially implemented.** Simultaneous turn resolution and the class/synergy/
card system are playable now (`index.html`, `src/model/`) against a CPU opponent — see
the root [README](../README.md). PvP and fog of war are still just notes below; see
"Architecture implications" for why those two specifically need more than the current
single-page client.

## Turn resolution

- Both players take their turns at the same time; all actions resolve simultaneously.
  **Implemented for PvE**: each round the player commits a card and the CPU
  independently picks its own from state alone (never the player's pending choice),
  then both resolve together — see `src/model/engine.js` (`playRound`). Real PvP
  still needs a server; see "Architecture implications".
- Fog of war when placing troops. **Not implemented.**

## Class system / deck synergy system

- Each class has access to certain deck synergies.
- Synergy levels
  - Synergies can include passive effects or active effects (buffs/debuffs).
  - Open question: can a class have multiple active synergies at once?
  - What's built: one synergy per class, counting a card type, with tiers at 2 and 4 cards — see
    [SYNERGIES.md](SYNERGIES.md).
- Each class has access to a unique ultimate.
  - Naming idea: something themed around an "all-in" concept — needs a real name.

## Base stats

Class-based, and modified by synergies.

- HP
- DEF
- MR (Magic Resist)
- ER (Element Resistance)
- UR (Ultimate Regen)
- ATK (flat bonus to every attack card's damage; every class has a little)
- Crit? (open question — not decided whether crit is in scope)
- Passives
  - Class-based
  - Synergy-based

## Card types

### Attack

- Damage types: Physical / Magic / Element / True / etc.

### Defend

- Flat reduction
- Percent reduction
- Typed: Physical / Magic / Element
- Stackable vs. non-stackable
- Lasts X turns

### Buff

- Energy regen increase
- Conditional effects
- Summoning?
- etc.

### Debuff

- Damage / defense / MR reduction
- Disables a synergy
- Meter siphon? (drains an opponent's ultimate/energy meter)

### Monster

- HP, ATK, Speed; up to 3 on a side's field. Can take orders from the round after it's summoned.
- Acts only when ordered, once per turn, paid with AP: **attack** (`attackCost`, default 1) or its
  **ability** (own AP cost; damage to a target and/or buff/debuff effects, e.g. Fortify,
  Fire Breath, Overdrive, Infectious Bite, Grave Ward). Ordered monsters act after the attack
  cards, fastest first (ties: dice). Hits on the enemy fighter ignore DEF/MR/ER.
- **Targeting** (attack cards and monster orders): the player picks the enemy fighter or an enemy
  monster. A *guard* monster must be targeted while it's on the field. A hit whose target is
  gone when it lands goes to a guard, else the fighter.

## Card Design doc additions (implemented)

From the team's "Card Design" doc; see `src/model/engine.ts` for the exact rules.

- **AP and multi-card turns** (Hearthstone-style): a turn is any number of cards, in the order
  picked, plus optionally the ultimate. Max AP is 2 in round 1 and grows by 1 per round up to
  10; AP refills to the max each turn and unspent AP is lost. "Gain AP" effects (Dark Pact,
  Mana Tap, Tinker, Soul Siphon) add AP at once, so they pay for cards picked after them. The
  whole turn has to stay payable in pick order (AP, HP above 0, ultimate meter, field slots) —
  `checkPlan` in `engine.ts`, re-run by the server. Some cards also cost HP or ultimate meter
  (Black Mage). The hand refills to 6 cards every round.
- **Card selection** (doc "Card Position"): hand fanned at the bottom center; hover expands a
  card; click shows it in the middle at ≤⅓ screen height with space above and below; clicking
  it again plays it onto your arena slot (only your client sees it until the turn ends),
  clicking anywhere else cancels. Picked cards can be clicked to take them back.
- **UA charge**: cards can add extra ultimate meter when played (Master Craftsman).
- **Setup order**: before any strike, both sides' non-attack cards take effect in one queue by
  type — buffs, then debuffs, then defends, then monster summons. Where both sides played a
  card of the same type, the same per-round dice (below) decide whose go first; a side's own
  cards of one type keep their pick order. Costs (and "gain AP") are still paid in pick order.
- **Priority and dice**: every attack card and ultimate of both sides goes in one queue by
  priority (fast cards first, Slow lowers it). Where the two sides tie on priority, each side
  rolls one die for the round and the higher roll goes first on every tie; a side's own
  strikes keep their pick order. A fighter knocked out mid-queue gets none of their remaining
  strikes, and a landed "interrupts" card cancels the opponent's next attack card — the doc's
  "some players' turns can be blocked".
- **Ultimate clash (QTE)**: when both sides fire their ultimate in the same round, both players
  mash SPACE (or click the `>> MASH! <<` button) for 3 seconds after a short countdown, before the
  round resolves. The higher press count wins; a tie goes to the round's dice. Only the winner's
  ultimate fires — the loser's is "overpowered" and its meter is still spent. The CPU mashes a
  random 14–26. Rules in `CLASH_RULES` (`engine.ts`), overlay in `src/scenes/ultimateClash.ts`.
- **Class ultimate QTEs**: when only one side fires its ultimate (no clash) and its class has a
  QTE, the QTE runs before the round resolves and scales the ultimate's damage
  (`ULTIMATE_QTES` / `ultimateQteFor` in `engine.ts`). So far:
  - **Pyromancer — Lava Climb.** A tall tower panel opens over the dimmed board for 7 seconds.
    The Pyromancer mashes SPACE to make the lava rise faster; the opponent's pixel knight climbs
    the platforms (← → move, ↑ jump, hold ↑ to jump higher) to stay above it. Caught: Cataclysm
    ×1.3 (18 → 23). Escaped: ×0.8 (18 → 14). Each tap adds "heat" that fades; the lava's speed
    has diminishing returns on heat, so mashing harder helps less and less. Tuned with
    `npm run balance:lava` so an average climber against ~7 taps/s is roughly a coin flip, and
    not mashing at all almost never wins. Touch screens get on-screen buttons. vs CPU, the CPU
    climbs with a skill of 0.5–0.8 or mashes 5.5–8.5 taps/s. Rules and physics in
    `src/model/lavaClimb.ts`, overlay in `src/scenes/lavaClimbQte.ts`. Not part of the
    tutorial's scripted rounds.
  - **Guardian — Hold the Line.** A guessing game over three rounds, on a wide panel: the
    Guardian with a tower shield on the left, two archers on the right, one per lane (HIGH /
    LOW). Each round both players secretly pick a lane at the same time (↑ / ↓; 3 seconds; the
    last pick counts) -- the Guardian where to raise the shield, the opponent where to shoot.
    Then both are revealed: same lane = blocked, different lanes = the arrow gets through. The
    arrows through set Unbreakable Bastion's multiplier: 0 ×1.3 (14 → 18), 1 ×1.1 (→ 15),
    2 ×1.0 (→ 14), 3 ×0.8 (→ 11). With two lanes each round is a true 50/50, so neither side is
    favoured (an earlier real-time version, arrows fired at a shield moved by reaction, made it
    nearly impossible for the archers). A side that doesn't pick gets a random lane; the CPU
    always picks at random, which can't be exploited. Online the server settles every round.
    The whole QTE takes about 17 seconds (3 s "how to play" card, then 3 × (3 s pick + 1.7 s
    reveal)). Rules in `src/model/holdTheLine.ts`, overlay in `src/scenes/holdTheLineQte.ts`.
  - **Black Mage — Shadow Barrage.** A wide panel: the Black Mage on the left under a 4-arrow
    combo, the opponent on the right behind a forcefield. For 10 seconds the Black Mage copies
    combos (arrow keys); every right key casts a dark sphere, a wrong key restarts the combo,
    and a finished combo moves on to a new one. Each sphere drops two targets (in its color) in
    front of the forcefield; clicking / tapping both before that sphere lands (1.5 s) blocks it,
    otherwise it hits. The share of spheres that hit sets Eclipse's damage multiplier (the heal
    stays 8): under 50% ×0.8 (14 → 11), 50–68% ×1.0 (14), 68–82% ×1.1 (15), 82%+ ×1.3 (18).
    Typing outpaces clicking two targets per sphere, so most spheres hit even in a close match;
    the cutoffs were set with `npm run balance:barrage` so evenly matched players split about
    evenly between ×1.0 and ×1.1, and a clearly better player on either side moves it a tier.
    vs CPU, the CPU Black Mage presses a key every 230–380 ms (6% fumbles) and the CPU shield
    clicks every 300–520 ms. Online the server settles it. Combos and target spots come from the
    seed. Rules in `src/model/shadowBarrage.ts`, overlay in `src/scenes/shadowBarrageQte.ts`.
  - **Necromancer — Grave Horde.** The Necromancer types dark words shown one at a time (grave,
    crypt, wraith... 3–6 letters; Backspace fixes a typo; a tap on the word brings up a phone's
    keyboard). Each word raises a zombie. The two players see different screens: the
    Necromancer a side view (the zombie walks from a grave to the opponent), the opponent a
    dark, first-person screen where each zombie appears somewhere (spread out, never near the
    last two), facing them, fading in over 0.65 s with a red line across it showing the cut
    (one of 8 directions, never the same twice running). Once it's fully visible a ring runs
    down for 0.375 s: drag the mouse / a finger through the zombie along the line (within 35°,
    passing within 80 px of its middle, at least 60 px long) to cut it down; otherwise it lunges
    and costs a life. 3 lives. Typing lasts 10 seconds. The opponent's "how to play" card shows
    a demo: a zombie, the red cut across it, then a white sword line sweeping through it.
    Survived: Army of the Dead as usual (2 Skeletons, 8 damage). Overwhelmed (all 3 lives lost):
    +1 Skeleton and +2 damage (3 Skeletons, 10 damage) -- the first QTE that adds damage and
    summons instead of scaling (`bonuses` in `ULTIMATE_QTE_KINDS`). The window was first a
    swipe-anywhere 0.75 s, which felt too long; with the fade-in as a warning, 0.375 s makes an
    even match ~50% overwhelmed (`npm run balance:horde`). vs CPU, the CPU Necromancer types
    110–190 ms a letter with an occasional typo, and the CPU fighter slashes 650–1150 ms after a
    zombie starts fading in, with a 10% chance of a wrong slash first. Online the server settles
    it. Rules in `src/model/graveHorde.ts`, overlays in `src/scenes/graveHordeQte.ts` (the
    Necromancer's) and `src/scenes/graveHordeFighterQte.ts` (the opponent's).
  - **Master Craftsman — Workshop Trials.** Both players solve the same three puzzles at the
    same time, each at their own pace, one try each with a timer per puzzle; the opponent's are
    the hard versions with less time. Masterpiece's multiplier is 1 + 0.1 per puzzle the
    Craftsman solves − 0.1 per puzzle the opponent solves (×0.7 – ×1.3; both solve all 3 = ×1.0),
    and it scales both the damage and the ATK boost (`scalesBoosts`): ×1.3 = 8 damage and ATK +5,
    ×0.7 = 4 damage and ATK +3.
    - Gear Train: a top and a bottom gear with a gap (its size shown, "Ø 120"); pick the gears
      from the tray whose sizes add up to the gap, then FIT. Easy: 3 gears in the tray, the
      answer is 1–2 of them, 8.5 s. Hard: 5 gears, 2–3 of them, and the bottom gear must turn a
      given way (meshing gears alternate, so how many you use matters too), 7.5 s.
    - Blueprint Recall: rivets on a grid flash, then click the same cells and DONE. Easy: 3x3,
      4 rivets, a 2 s look, 5.5 s to answer. Hard: 4x4, 6 rivets, 1.3 s, 5 s.
    - Size Sort: click the hex nuts from smallest to largest; a wrong click ends it. Easy: 4
      nuts at least 22% apart in size, 6.5 s. Hard: 6 nuts only 8% apart, 5.5 s.
    Every puzzle has exactly one answer, generated from the seed. A ✔ / ✘ shows for 0.8 s after
    each (the next timer starts after it). The header shows both sides' results and the
    multiplier so far. vs CPU, the CPU solves easy puzzles 75% of the time and hard ones 55%.
    Online the server checks every answer. Rules in `src/model/workshopTrials.ts`, overlay in
    `src/scenes/workshopTrialsQte.ts`.
- **Elements and statuses**: fire / water / electric affinity; Burn, Poison (stacks), Wet
  (electric +50%, fire −50% and dries), Acid (−DEF/ER), Slow, Blind (half damage). Water puts
  out Burn; Burn can't catch on a Wet target.
- **Card rarity**: normal / rare / legend, by value per AP (`props.rarity`, shown on the card
  face). Every effect is scored in damage-equivalent points (1 point = 1 damage):
  damage / heal / lifesteal 1 each, priority +0.5 a level, interrupts +2, burn and poison
  potency × rounds, blind 2 a round, slow 1 a round, acid potency × rounds × 0.5, wet 1,
  ATK/DEF ±1 for a round 1, other stats 0.5, ultimate meter 0.6 a point, AP 3 each, a
  draw or a cleanse 2, a defend that's used up on its first hit 0.9 × what it blocks (one that
  lasts: × its rounds; percent defends assume 8 incoming damage a round), a monster
  HP × 0.5 + ATK × 1.5 (+2 guard, +1 ability). The card costs AP × 3 + HP + meter × 0.6,
  plus 1.5 for the card itself. Efficiency = points ÷ cost, relative to a plain 1-AP,
  3-damage attack (1.0): below 1.4 normal, 1.4–2.0 rare, 2.0 and up legend. The weights are
  first-pass guesses to tune with play. A deck (starter decks included) holds at most 3
  copies of a normal card, 2 of a rare and 1 of a legend (`DECK_RULES.maxCopies`), and its
  rare and legend cards share a budget of 12 points: 1 per rare copy, 2 per legend copy
  (`DECK_RULES.maxRarityPoints`). To fit it, the Black Mage starter deck leaves out Mana Tap
  and the Master Craftsman one Tinker and Masterwork Blade; they stay in those classes' pools
  (0 copies in `class_deck_cards`).
- **General cards** in every deck; **classes**: Guardian, Pyromancer, Black Mage, Master
  Craftsman, Necromancer.
- **ATK stat**: flat bonus to attack cards. Every class has a base ATK (Guardian 1, Pyromancer 2,
  Black Mage 2, Master Craftsman 3, Necromancer 3), and weapons and Craftsman's ultimate raise it.
- **Class balance**: base stats are tuned with `npm run balance` (`scripts/balance-sim.ts`), which
  plays CPU-vs-CPU matches between every pair of classes on their starter decks. Last pass: every
  class wins 49-52% overall, and the most lopsided matchup is about 60/40. The CPU is simple, so
  this measures the stats, not how strong each class is in skilled hands.

Not done yet from that doc:

- Best Friend class (one special monster + evolution card), and the other Summoner / Mage /
  Black Mage sub-classes (Warlock, Vampire, Entomologist, Zoologist, Botanist, Mycologist,
  Plague Doctor).

## Architecture implications

The game is a single static-HTML page with no server: one browser tab runs both the
player and a scripted CPU, and all state (both hands, both HP bars) is visible in the
same page object. That turned out to be enough for **simultaneous resolution against a
CPU**: the CPU's code simply never reads the player's pending action before choosing
its own (see `chooseCpuAction` in `src/model/engine.js`), so "neither side sees the
other's move first" holds even though both live in the same JS object — there was
never a real information-hiding problem, just an AI that had to not peek.

**Fog of war, and simultaneous resolution against a human PvP opponent, are different
because a human can inspect page state a scripted CPU won't:** a real second player
sitting at their own browser tab absolutely would read `battle.player.hand` or
`battle.cpu.activeDefends` out of the page if the whole game state lived in one place
they both loaded. Those two need a source of truth outside a single browser tab that
actually withholds each player's hand/pending action from the other's client until
resolution — a server, or something like a shared session both clients poll/connect
to — before PvP or fog of war can be built.

**PvP now does this with Supabase** (see "Online PvP" in README.md): the full battle,
both hands, and both pending moves live in a table only the `game` Edge Function can
read; each browser can read only the public match state plus its own hand. Fog of war
would build on the same split.

## Open questions to resolve before implementation

- Can a class have more than one synergy active at once?
- Is crit in scope for v1 of this system?
- What counts as "troops" for fog-of-war placement, and how is placement resolved
  when hidden from the opponent?
- Ultimate name/theme.
