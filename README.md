# Double-Deck Poker Game Platform

[中文版 README](README_cn.md)

**Play online: <https://card-game-wentop.vercel.app/>** (single-player only)

A double-deck poker game platform built with TypeScript, React, and Cloudflare Worker architecture. The currently completed game is **Guandan**, with a local single-player mode and a multiplayer room mode available in the local development environment.

## Features

- Deterministic Guandan game core with double-deck rules, hand-type recognition, legal-action validation, and card comparison;
- Complete matches from level 2 to A, including promotion, tribute, tribute return, tribute resistance, and winning the match at A;
- Single-player mode: 1 human player vs 3 bots;
- Multiplayer mode: create, join, and manage rooms with 1–4 human players; empty seats are filled by bots;
- Real-time multiplayer synchronization, temporary bot takeover after disconnection, and continuation after reconnection;
- A Hint button, plus a single-player "show all hands" button for watching how the bots play;
- Browser-based game table with basic mobile support.

## Single-Player and Multiplayer Modes

| Mode          | Use Case                          | How to Start                                            | Current Deployment                                                           |
| ------------- | --------------------------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Single-player | 1 human + 3 bots                  | Use the Vercel deployment or start the frontend locally | Publicly deployed on Vercel                                                  |
| Multiplayer   | 1–4 humans; bots fill empty seats | Start both the local frontend and authoritative backend | Local development only; not yet deployed to public Cloudflare infrastructure |

The public Vercel deployment currently provides **single-player only**. The repository-root [`settings.ini`](settings.ini) defaults `multiplayers-game = false`, which disables the multiplayer entry and prevents `?room=` links from bypassing it. Multiplayer is implemented in the repository, but it requires the local Wrangler/Miniflare backend and cannot currently be created or joined through the public Vercel site.

## Rules Used

Guandan rules vary by region. Single-player and multiplayer share one rule set, currently version `guandan-v7`:

| Topic               | Rule in this project                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hand types          | Single, pair, triple, full house, straight (5 cards), three consecutive pairs, plate (two consecutive triples), bomb (4 or more of a rank), straight flush, four Jokers                                                                                                                                                                                                                                                                                                |
| Card order          | Big Joker > small Joker > level card > A > K > … > 2. In straights, consecutive pairs and plates, the level card keeps its normal rank and A can also count as 1                                                                                                                                                                                                                                                                                                       |
| Wildcard            | The heart level card can stand for any card except a Joker                                                                                                                                                                                                                                                                                                                                                                                                             |
| Bomb order          | Four Jokers > bombs of six or more > straight flush > five-card bomb > four-card bomb                                                                                                                                                                                                                                                                                                                                                                                  |
| End of a round      | When the first two players to finish are partners, the round ends at once and the other two are not ranked (a double loss). Otherwise it ends when the third player finishes, and the one left is last                                                                                                                                                                                                                                                                 |
| Promotion           | The team that finishes first goes up 3 levels if the partner is second, 2 if third, 1 if last                                                                                                                                                                                                                                                                                                                                                                          |
| Tribute             | The last player gives their highest card (heart level cards excluded) to the first, who returns any card from 2 to 10 that is not a level card; this also applies between partners. After a double loss both losers pay: the higher card goes to the first player, the lower to the second. If the cards are equal, the player after the first player pays the first and the other pays the second. No tribute is paid if the givers hold both big Jokers between them |
| Next lead           | The player who paid tribute leads. After a double loss, the one who paid the higher card leads, or the player after the first player if the cards are equal. If no tribute was paid because of the big Jokers, the first player leads. Play runs counterclockwise                                                                                                                                                                                                      |
| Winning at A        | When playing your own A, finishing first with your partner not last wins the match. Otherwise you stay at A, with no limit on attempts and no drop back to 2                                                                                                                                                                                                                                                                                                           |
| Whose level is used | The team that finished first in the previous round. While the opponents' level is being played, finishing first only wins back the right to play your own level, so a team already at A has to win again in the next round                                                                                                                                                                                                                                             |

The rules live in [`packages/guandan-core/src/games/guandan/`](packages/guandan-core/src/games/guandan/): hand types in `patterns.ts`, comparison in `comparison.ts`, turns in `turns.ts`, promotion, tribute and winning at A in `match.ts`, and consecutive rounds in `table-session.ts`. The version number is in [`metadata.ts`](packages/guandan-core/src/metadata.ts). Any rule change must bump it, and saves from older versions are no longer restored.

## Bot Strategy Status

A drop-down at the top left of the table selects the bot strategy. The Hint button follows the same choice:

- **`tactical-v3`** (default, latest): picks as `tactical-v2` does, then plays out a few close alternatives by simulation in the situations where v2 most often goes wrong: after someone has finished, endgames, bomb timing and following. It differs from v2 in about 2% of plays.
- **`tactical-v2`**: takes the best few plays from `tactical-v1`, infers what each player may hold, looks ahead, and solves endgames more precisely. When returning a tribute card it picks the one that hurts its hand least.
- **`tactical-v1`**: the original strategy, using only the four steps below.

In single-player games you can switch at any time, effective from the next play. A multiplayer table shares one strategy, chosen by the host. The older `normal-vNext` is kept only as an offline baseline and as a safety fallback.

The bot uses only what a real player can see: its own hand, cards already played, remaining-card counts, and the current trick. It does **not** inspect hidden cards in other players' hands.

All strategies share these four basic steps:

1. **Group the hand** into the cheapest set of plays;
2. **Track public cards** to estimate who can beat a given play;
3. **Compare the position after each candidate play**, weighing blocking, partnership, bomb timing and finishing together;
4. **Validate** the chosen action through the rules engine.

| Check                                                                     | Result                                                                                                                   |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `tactical-v3` against `tactical-v2`, 8,000 games, seats swapped           | Finished first in 50.9% of games (95% CI 50.5%–51.3%); won 57.5% of 600 full matches (54.1%–60.9%)                       |
| `tactical-v2` against `tactical-v1`, 4,000 games, seats swapped           | Finished first in 62.1% of games (95% CI 60.9%–63.2%)                                                                    |
| `tactical-v1` against the old strategy, 416 games, seats swapped per deal | Finished first in 96.2% of games (95% CI 94.3%–98.0%)                                                                    |
| Decision time on a development laptop                                     | `tactical-v2`: 95% within 25 ms, slowest 129 ms; `tactical-v3`: 95% within 38 ms, slowest 227 ms                         |
| Independent referee, 1,280 rounds and 45,631 plays                        | No card was ever played that was not in the hand; shuffling the other players' hidden cards never changed a bot's choice |

This shows the bot is clearly stronger than the old one and does not cheat. It does **not** show that it matches a skilled human; there are no statistics against human players yet.

Known limits:

- `tactical-v2` and `tactical-v3` learned from games between bots, so their reading of hands may be less accurate against people;
- it does not remember who holds the cards shown during tribute;
- it does not change its goals at key levels such as K and A;
- it runs in the browser, is slower on phones, and has not been timed on a real one.

## 🤖 Bot Contributions Welcome

Hand grouping, hand reading, blocking, partnership, bomb timing, endgames and tribute returns are now handled by general methods, so the bot no longer needs a patch per hand. The most useful contributions today are:

- **Hands reviewed by people**: a play that felt wrong while you were playing, with the hand, the table, and what you would have done. No code needed;
- **Games against people**: check whether `tactical-v3` is as strong, and reads hands as well, against humans;
- **Key levels**: when to play safe or take risks at K and A;
- **Phone speed**: timings on real devices, and moving the computation to a background thread.

Strategy work does **not** require changes to the rules, UI, networking, or multiplayer system. See [`CONTRIBUTING.md`](CONTRIBUTING.md) for the approach, code locations and evaluation methods, and use [GitHub Issues](https://github.com/smilingsand/card-game/issues) for discussion.

## Requirements

- Node.js 22 (the project declares support for `>=22.0.0 <25`);
- Windows PowerShell (used by the local multiplayer convenience scripts);
- npm.

Install dependencies from the repository root:

```powershell
npm.cmd install
```

## Running the Single-Player Game

### Public Version

Open the deployed single-player version:

<https://card-game-wentop.vercel.app/>

### Local Version

From the repository root, start the frontend:

```powershell
npm.cmd --prefix frontend run dev
```

Then open the Vite URL shown in the terminal, usually:

<http://127.0.0.1:5173/>

This starts the frontend only and is suitable for single-player games.

## Running the Local Multiplayer Game

Multiplayer needs both the frontend and the authoritative backend, and currently runs on a local machine only.

### First-Time Setup

1. Copy [`backend/.dev.vars.example`](backend/.dev.vars.example) to `backend/.dev.vars` and generate the two local keys as described in the file. This file is never committed.
2. Set the feature flag in the repository-root `settings.ini` to `true`:

```ini
[features]
multiplayers-game = true
```

The flag is read at startup and at build time, so restart the frontend after changing it. Keep it `false` for the Vercel deployment.

### Start and Stop

From the repository root, run:

```powershell
npm.cmd run p4:dev
```

This starts:

- Frontend: `http://127.0.0.1:5173/`;
- Local Worker/Miniflare authoritative backend: `http://127.0.0.1:8788/`;
- Local SQLite-backed Durable Object data.

Open the frontend address and select the multiplayer game (**多人掼蛋游戏**) to create or join a room. Other devices on the same LAN can use `http://<host-ip>:5173/`; the frontend forwards `/v1` HTTP and WebSocket requests to the backend on the host machine. Do **not** expose port `8788` directly to the LAN or public internet.

To stop normally, press `Ctrl+C` in the same terminal. If processes remain after an abnormal shutdown or ports are still occupied, run:

```powershell
npm.cmd run p4:stop
```

## Development Tools

Run these from the repository root:

| Command                                                | Purpose                                                                                                                                                                 |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm.cmd run p4:dev`                                   | Starts the local multiplayer frontend and backend together and shows both logs in one terminal                                                                          |
| `npm.cmd run p4:stop`                                  | Cleans up processes left by the command above. It ends whatever is using ports 5173 and 8788, so check that nothing else needs them                                     |
| `npm.cmd --prefix frontend run guandan:arena`          | Plays two strategies against each other on the same deals with seats swapped, and reports first-place rate, double wins and decision time; quick mode takes 1–2 minutes |
| `npm.cmd --prefix frontend run guandan:tune`           | Tunes strategy parameters through self-play; results go to `temp/` and are adopted by hand                                                                              |
| `npm.cmd --prefix frontend run test:core -- fair-play` | Uses an independent referee to check whole matches: no cards from nowhere, no peeking, correct promotion and tribute                                                    |

The first two are implemented by [`tools/start-p3-local.ps1`](tools/README.md) and support Windows only. Arena and tuning options are described in [`frontend/scripts/README.md`](frontend/scripts/README.md) (Chinese).

## Repository Structure

- `frontend/` — React/Vite browser application; `frontend/scripts/` holds the offline arena and tuning scripts;
- `backend/` — local multiplayer rooms, authoritative Worker, and real-time communication;
- `packages/guandan-core/` — shared pure-TypeScript Guandan rules, legal actions, and bot strategy core;
- `tools/` — start and cleanup script for local multiplayer;
- `temp/` — disposable local intermediate files; should not be committed.

## Development Checks

Frontend, rules and strategy core:

```powershell
npm.cmd --prefix frontend run format:check
npm.cmd --prefix frontend run typecheck
npm.cmd --prefix frontend run lint
npm.cmd --prefix frontend run test:run
npm.cmd --prefix frontend run test:core
```

When changing `backend/`, the multiplayer UI or the rules, also run the multiplayer suite (about 2 minutes). Install its local Worker runtime once first:

```powershell
npm.cmd --prefix backend/poc install
npm.cmd --prefix backend run test:multiplayer
```

The GitHub checks run only when `frontend/` changes, and they do not include `test:core` or the multiplayer suite, so please run these locally before submitting.

## Contributing

Contributions are welcome, especially hand examples and improvements for the bot. Please read [`CONTRIBUTING.md`](CONTRIBUTING.md) before submitting.

Please avoid using hidden opponent information or mixing unrelated UI/network changes into strategy pull requests.
