/** strategy-eval.ts 的子进程，用法见那里。 */
import {
  DEFAULT_PARAMETERS,
  FORMULA_PARAMETERS,
  rankTacticalDecisions,
  type TableGame,
  type TacticalDecision
} from "@card-game/guandan-core";
import {
  chooseSecondLookAction,
  SECOND_LOOK_FIXES,
  type SecondLookFix,
  type SecondLookSettings
} from "../../packages/guandan-core/src/games/guandan/tactical/second-look";
import {
  rolloutScores,
  type RolloutScore
} from "../../packages/guandan-core/src/games/guandan/tactical/rollout-judge";
import { readOptions } from "./strategy-options";
import { levelSwing, teamOf, type ArenaTeam } from "./strategy-arena-runner";
import { tacticalView } from "./strategy-arena-strategies";
import { newGame, settled, step } from "./strategy-replay";

/** 一副牌打两局、双方换座；swings 是甲方在两局里的升级数。 */
export interface EvalPair {
  readonly variant: string;
  readonly seed: number;
  readonly swings: readonly [number, number];
  /** 甲方的决策数，其中与 v2 选择不同的次数。 */
  readonly decisions: number;
  readonly changed: number;
}

const options = readOptions(process.argv.slice(2));
const start = options.integer("start", 1, 0);
const deals = options.integer("deals", 100, 1);
const job = options.integer("job", 0, 0);
const jobs = options.integer("jobs", 1, 1);
const variants = options.text("a", "v2").split(",");
const against = options.text("b", "v2");

type Judge = typeof rolloutScores;
type Choose = (
  game: TableGame,
  ranked: () => readonly TacticalDecision[],
  judge: Judge
) => TacticalDecision;
/**
 * `v2`、`v1`，v3 打开的修正（用 + 连接，如 `endgame+bomb-timing`），或 `all`（即 tactical-v3）。
 * 后面可加设置，如 `after-finish:margin=0.2:worlds=120`，对列出的修正都生效，项目见 SecondLookSettings。
 */
function strategyOf(text: string): Choose {
  if (text === "v2") return (_game, ranked) => ranked()[0];
  if (text === "v1")
    return (game) => rankTacticalDecisions(tacticalView(game), FORMULA_PARAMETERS, 1)[0];
  const [name, ...changes] = text.split(":");
  const names = (
    name === "all" ? Object.keys(SECOND_LOOK_FIXES) : name.split("+")
  ) as SecondLookFix[];
  const override: Partial<Record<keyof SecondLookSettings, number>> = {};
  for (const change of changes) {
    const [key, value] = change.split("=") as [keyof SecondLookSettings, string];
    if (!(key in SECOND_LOOK_FIXES["after-finish"]) || !Number.isFinite(Number(value)))
      throw new Error(`看不懂的设置 ${change}`);
    override[key] = Number(value);
  }
  const plan: Partial<Record<SecondLookFix, SecondLookSettings>> = {};
  for (const item of names) {
    if (!(item in SECOND_LOOK_FIXES)) throw new Error(`没有名为 ${item} 的修正`);
    plan[item] = { ...SECOND_LOOK_FIXES[item], ...override };
  }
  return (game, ranked, judge) =>
    chooseSecondLookAction(tacticalView(game), plan, ranked(), judge)!;
}
const contestants = variants.map((name) => ({ name, choose: strategyOf(name) }));
const rival = strategyOf(against);
const keyOf = ({ action }: TacticalDecision) =>
  action.type === "pass" ? "-" : action.cardIds.join();

for (let seed = start + job; seed < start + deals; seed += jobs) {
  // 同一副牌里，走到同一步的局面只算一次 v2 的排名：换座的两局和各个版本共用。
  const cache = new Map<string, readonly TacticalDecision[]>();
  // 每种出法的模拟结果与同时比较的其他出法无关，也可以共用。
  const simulated = new Map<string, RolloutScore>();
  for (const { name, choose } of contestants) {
    let decisions = 0;
    let changed = 0;
    const swings = (["eastWest", "northSouth"] as const).map((side: ArenaTeam) => {
      let game = newGame(seed);
      let history = "";
      while (!settled(game)) {
        const at = history;
        const ranked = () => {
          let known = cache.get(at);
          if (!known) {
            known = rankTacticalDecisions(tacticalView(game), DEFAULT_PARAMETERS);
            cache.set(at, known);
          }
          return known;
        };
        const judge: Judge = (view, items, worlds) => {
          const keys = items.map((item) => `${at}#${worlds}#${keyOf(item)}`);
          const missing = items.filter((_, index) => !simulated.has(keys[index]));
          if (missing.length > 0)
            rolloutScores(view, missing, worlds).forEach((score, index) =>
              simulated.set(`${at}#${worlds}#${keyOf(missing[index])}`, score)
            );
          return keys.map((key) => simulated.get(key)!);
        };
        const mine = teamOf(game.state.current) === side;
        const decision = (mine ? choose : rival)(game, ranked, judge);
        if (mine) {
          decisions += 1;
          if (keyOf(decision) !== keyOf(ranked()[0])) changed += 1;
        }
        history += `|${keyOf(decision)}`;
        game = step(game, decision.action);
      }
      return levelSwing(game.state.finished, side);
    });
    const pair: EvalPair = {
      variant: name,
      seed,
      swings: [swings[0], swings[1]],
      decisions,
      changed
    };
    process.send?.(pair);
  }
}
process.disconnect?.();
