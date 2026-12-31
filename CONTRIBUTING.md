# Contributing

[中文版](CONTRIBUTING_cn.md)

Thanks for your interest in improving the project.

The rules engine, game table and multiplayer mode are complete, and the bot strategy `tactical-v3` now has one consistent way of evaluating plays. Two kinds of contributions are most welcome: **hands where the bot's play felt wrong to a person**, and **strategy improvements that address a known limit**.

The strategic target is deliberately practical:

> Play like a reasonable ordinary human Guandan player and avoid obvious mistakes.

A perfect or tournament-level solver is not required.

## 1. What Can Be Improved Now

| Area               | Today                                                                                                           | Wanted                                                                                         |
| ------------------ | --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Human hand reviews | 18 fixed cases covering leads, follows, bombs and partnership                                                   | More positions judged by people, especially from the middle and end of a round                 |
| Endgames           | `tactical-v2` solves positions with 40 or fewer cards left in total; going deeper or wider gave no further gain | Real positions it still gets wrong                                                             |
| Tribute returns    | `tactical-v2` returns the card that hurts its hand least, whoever receives it                                   | Avoid giving the receiver a useful card                                                        |
| Reading the table  | Infers hands from plays and passes, learned from games between bots                                             | Equally accurate against people; remembering cards shown in tribute (one attempt gave no gain) |
| Measuring strength | `tactical-v2` against `tactical-v1`: first place in 62.1% of 4,000 games (95% CI 60.9%–63.2%)                   | A method or data for comparing with human players                                              |

**You do not need to write code.** If you play Guandan, one concrete hand with your reasoning is valuable. Section 5 explains what to include.

## 2. How the Current Strategy Works

The code is in `packages/guandan-core/src/games/guandan/tactical/`:

| File                             | Purpose                                                                                  |
| -------------------------------- | ---------------------------------------------------------------------------------------- |
| `hand-planner.ts`                | Groups the hand into the cheapest set of plays, including wildcards and straight flushes |
| `public-memory.ts`               | Estimates who can beat a play, from unseen cards and remaining-card counts               |
| `candidates.ts`                  | Generates reasonable plays directly from the hand, without listing every legal action    |
| `evaluation.ts`                  | Compares the position after each play                                                    |
| `inference*.ts`, `worlds.ts`     | Infer hands and sample possible deals                                                    |
| `search.ts`, `value-*.ts`        | Compare outcomes of each play with a trained value network                               |
| `endgame*.ts`                    | Endgame solving                                                                          |
| `second-look.ts`, `rollout-*.ts` | `tactical-v3`: rechecks v2 by simulation where it tends to go wrong                      |
| `tribute-return.ts`              | Chooses the tribute card to return                                                       |
| `parameters.ts`                  | All strength parameters                                                                  |
| `tactical-bot.ts`                | Entry point: picks the best play and validates it through the rules engine               |
| `tactical-cases.ts`              | Fixed hand cases                                                                         |

Score of a play = −(cost still needed to empty the remaining hand) + Σ(probability that a seat wins the trick × value of that seat taking the lead). Blocking, partnership, bombs and finishing all come out of this formula. `tactical-v1` simply takes the best score; `tactical-v2` takes the top eight plus passing and compares them by looking ahead.

Selectable strategies are registered in `table-strategies.ts`; the first one is the default. `tactical-v1` is the same formula without inference, look-ahead or endgame solving, and must stay unchanged: `table-strategies.test.ts` checks whole-game fingerprints. The product calls the strategy from `table-controller.ts`. If it returns no legal action, the game falls back to the old strategy, `normal-vNext`, so play never stops.

## 3. Hard Requirements

**Public information only.** You may use the bot's own hand, public plays and passes, remaining-card counts, partnership and the current table. Never read other players' hands, the deal order or the random seed.

**Legal actions.** The strategy generates its own candidates and validates the choice with `recognizePatterns` and `validateAction`. Do not write a second set of hand-type or comparison rules inside the strategy.

**Deterministic.** The same position must give the same decision. Do not use `Math.random`, the system clock or caches that survive between decisions. If you need sampling, derive the seed from the public position.

**Fast enough for live play.** 95% of decisions within 100 ms and none above 300 ms, including hands with two heart level cards.

**No patches for single hands.** The old strategy was replaced because its patches worked against each other. Improve the evaluation itself so that similar positions improve together, and never write a specific hand into the strategy.

## 4. Keep Changes Focused

Please do not mix a strategy pull request with changes to the UI, networking, multiplayer server, game rules or deployment, or with large refactors.

If a rule really has to change, submit it separately: open an issue first, bump the rules version in `packages/guandan-core/src/metadata.ts`, and update the fixed rule cases. Single-player and multiplayer must use the same rules.

## 5. How to Propose a Strategy Improvement

Please include at least one concrete hand:

- **Situation**: level rank, the bot's full hand, leading or following, cards on the table, remaining-card counts, and who the partner is;
- **Current behaviour**: what the bot plays now;
- **Expected behaviour**: what you would play; if several plays are reasonable, list them all;
- **Reasoning**: for example, keeping control, leaving one fewer awkward single, finishing in two plays, or stopping an opponent who is almost out.

In single-player mode, the "明牌" (show all hands) button reveals all four hands, which makes it easy to record a position. The bots cannot see them.

## 6. Tests

Add your hand to `tactical/tactical-cases.ts`. A good case:

1. fails before the change and passes after it;
2. asserts only what a person would agree with (for example, "does not lead a bomb"), never a score;
3. accepts every play that is reasonable.

Run the strategy tests:

```powershell
npm.cmd --prefix frontend run test:core -- tactical
```

## 7. Evaluating a Strategy Change

1. **Fixed cases**: the target problem is solved and no other case gets worse;
2. **Independent referee**: `npm.cmd --prefix frontend run test:core -- fair-play` confirms there are no illegal plays and no peeking;
3. **Offline arena**:

```powershell
npm.cmd --prefix frontend run guandan:arena
```

The current strategy already finishes first in over 96% of games against the old one, so that comparison no longer shows small gains. Play your version directly against the current one with `--a=current --b=git:main`; for parameter-only changes, use `--a-parameters=file`. Do not accept a change on seeds that were used for tuning. See [`frontend/scripts/README.md`](frontend/scripts/README.md) (Chinese) for the options.

4. **Human play**: in the end, the plays have to look reasonable to a person.

Win rate alone is not enough: a strategy can win a small sample and still make clearly poor plays.

## 8. Other Approaches Are Welcome

You are not limited to the current heuristic. Limited-depth search, Monte Carlo, opponent models based on public information, reinforcement learning and hybrids are all welcome. Keep the speed limits in section 3 in mind: a slightly stronger but very slow strategy is not suitable as the default bot.

## 9. Before You Submit

The GitHub checks run only when `frontend/` changes and do not include the core tests, so please run these locally first:

```powershell
npm.cmd --prefix frontend run format:check
npm.cmd --prefix frontend run typecheck
npm.cmd --prefix frontend run lint
npm.cmd --prefix frontend run test:core
npm.cmd --prefix frontend run test:run
```

- [ ] At least one concrete hand shows the improvement.
- [ ] The selected action is always legal, and no hidden cards are read.
- [ ] The same position gives the same decision.
- [ ] Speed meets the limits in section 3.
- [ ] All checks above pass.
- [ ] The pull request explains the strategic reasoning, not only the code change.

Thanks for helping improve the Guandan bot.
