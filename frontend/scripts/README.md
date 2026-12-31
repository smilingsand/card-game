# 离线脚本

只在开发时运行，不进入游戏。命令都在仓库根目录执行，输出写到 `temp/`（不提交）。

## 新旧机器人对战

```bash
npm --prefix frontend run guandan:arena                                     # 快速档：26 副牌、52 局，约 1–2 分钟
npm --prefix frontend run guandan:arena -- --mode=full                      # 完整档：208 副牌，约 10 分钟
npm --prefix frontend run guandan:arena -- --a=current --b=P8-06 --start=500000000 --deals=2000 --jobs=4
```

- 参赛者：
  - `current`（同 `tactical-v2`）：工作区里的策略。
  - `tactical-v1`：冻结的原版策略，即 `P8-06`；游戏里的 v1 另含 P14 对逢人配的修正。
  - `P8-06`（P9 之前的线上版，主基准）、`P8-02`、`P8-01`：冻结的历史版本。
  - `git:<提交或分支>`：任意历史版本；`dir:<仓库目录>`：另一个工作区。
  - `normal-vNext`：更早的旧策略，很慢，只用少量副数。
  - `tactical-v3`：游戏里的默认策略，v2 选牌后再复核（ADR-0044）。
  - `casual`：随意玩家，粗略模拟业余打法，不能当作真人水平。
- 开赛时先把策略打包成独立文件，之后改源码不影响正在进行的对战。
- 比较两组参数：`--a-parameters=文件 --b-parameters=文件`，内容为 `{"parameters": {…}}`，只写要改的项，路径相对 `frontend/`。
- `--jobs` 是进程数。多进程时耗时数字偏大；量耗时用 `--jobs=1`，且机器上没有别的任务。
- 判断标准：头游率 95% 区间下限高于 50% 才算提升。调参用小种子，验收用 5 亿以上的种子，且每段只用一次。
- 每副牌打两局、双方互换座位；级牌和首出者轮换；事件格式与正式游戏相同。
- 置信区间以“一副牌”为单位计算，因为同一副牌的两局并不独立。
- 旧策略占了绝大部分耗时：两张逢人配时它单次要数秒。`strategy-arena-legal.ts` 是仅供擂台使用的加速枚举，结果与产品枚举逐项一致，由 `strategy-arena.test.ts` 保证。

## 与随意玩家搭档

```bash
cd frontend
npx vite-node --script scripts/strategy-partner.ts -- --a=current --b=P8-06 --start=64100000 --deals=300
```

双方各由一名随意玩家加一名机器人组成，只有机器人的版本不同，用来检查换了队友是否仍有优势。

## 整场比赛

```bash
cd frontend
npx vite-node --script scripts/strategy-match.ts -- --a=current --b=P8-06 --b-return=lowest --start=64200000 --matches=20
```

从 2 打到过 A，含贡牌，走与产品相同的赛局流程；同一种子双方换边各打一场。`P9-12` 之前的版本要加 `--b-return=lowest`，因为当时一律还最小的牌。

`npm run typecheck` 不检查本目录，改脚本后请实际跑一次。

## 输局复盘

```bash
cd frontend
npx vite-node --script scripts/strategy-review.ts 61000000 12 ../temp/review.jsonl
```

让当前策略对“只用评估公式”的策略，挑出输掉的局，逐手把其他出法在重新发过的隐藏牌上打完，列出明显更好的选择。结果只是线索，改动仍要用对战证明。

## 还贡选牌测量

```bash
cd frontend
npx vite-node --script scripts/tribute-return-lab.ts -- --start=62500000 --deals=1000 [--full=1]
```

擂台不含贡牌。这里用同一副牌各打一遍，只换还贡的那张，比较还贡方的升级数。

## 训练终局估值

```bash
cd frontend
npx vite-node --script scripts/value-branch.ts -- --start=12000000 --games=2000 --out=../temp/b1
python scripts/value-train.py --pairs ../temp/b1-p --data ../temp/b1-r --out ../temp/value.npz
python scripts/value-export.py ../temp/value.npz <tactical 目录>
npx vite-node --script scripts/value-judge.ts -- --strategy=<策略打包文件> --in=<留出牌谱>
```

- `value-branch.ts`：在对局中途让几种出法各走一步，再用同一副真实牌打完；同组结果之差就是训练目标。
- 真实手牌只出现在离线训练里；游戏中同样位置填的是抽样得到的假设手牌。
- 改了 `value-features.ts`、`world-features.ts` 或 `playout.ts` 后，输入含义随之改变，必须重新提取数据并重训。

## 调参

```bash
npm --prefix frontend run guandan:tune -- --iterations=50 --out=../temp/strategy-tune.json
```

- 让方向相反的两组参数互相对战，沿胜出方向移动；`--out` 已存在时从其中的参数继续。
- 结果不会自动生效：确认后手动写入 `packages/guandan-core/src/games/guandan/tactical/parameters.ts`，跑固定牌例，再用没用过的种子段对战验收。

## 手牌推断与配合检查

```bash
cd frontend
npx vite-node --script scripts/inference-lab.ts --mode=measure --start=30900000 --matchups=<策略打包文件>*80
npx vite-node --script scripts/teamwork-lab.ts --module=<策略打包文件> --start=33000000 --deals=300
```

- `inference-lab.ts`：`fit` 拟合 `inference-weights.ts` 的系数，`measure` 与均匀假设比较对数损失和 Brier 分。
- `teamwork-lab.ts`：把首选换成另一种出法打完整局，按情形统计哪类选择有系统性错误。
- 策略打包文件：擂台把历史版本留在 `temp/strategy-baselines/`。

重新训练推断网络（`inference-net-weights.ts`）和整手牌加权（`world-weights.ts`）：

```bash
npx vite-node --script scripts/inference-games.ts --start=30300000 --games=2400 --old=<旧版打包文件> --out=g.jsonl
npx vite-node --script scripts/inference-dump.ts --in=g.jsonl --out=d --every=5
python scripts/inference-train.py --data d --out net.npz --epochs 5
python scripts/inference-export.py net.npz <tactical 目录>
npx vite-node --script scripts/world-dump.ts --in=g.jsonl --out=w --every=6
python scripts/world-train.py --data w --out world.npz
python scripts/inference-export.py world.npz <tactical 目录> WORLD_WEIGHTS
npx vite-node --script scripts/world-check.ts --in=<留出牌谱> --drafts=120,180 --trusts=0.5,1
```

- 牌谱混合多种打法（含随机扰动和不用本项目公式的“随意玩家”），避免只适应机器人的习惯；`--mix=vnext:1` 的牌谱只作留出检验，不参与训练。
- 换网络后，抽样分布随之改变，整手牌加权必须重新导出数据并重训。
- 改了证据或加权的输入项数后，工作区里的机器人在重训完成前不能用；这期间的牌谱要用改动前的代码副本生成。
- 新证据要在 `vnext` 与 `casual` 的留出牌谱上分别检验：只在自己的打法上变好，多半是贴合了自己的分牌习惯。

## 自对弈评测和找失误（P19）

```bash
cd frontend
npx vite-node --script scripts/strategy-eval.ts -- --a=all,endgame --start=71030000 --deals=600
npx vite-node --script scripts/mistake-show.ts -- --at=70000232:60,70000176:47
```

- `strategy-eval.ts`：同牌换座自对弈，报告胜率、每局净升级、双上率和 95% 区间，以及与 v2 不同的选择占多少。几个 v3 变体共用 v2 的计算，改动少时比擂台快得多；600 副、5 个版本约 4 分钟。版本可以是 `v2`、`v1`、`all`（即 `tactical-v3`），或用 `+` 连接的修正名，后面可加设置，如 `endgame:margin=0.2:worlds=48`。
- `mistake-show.ts`：把“种子:第几手”的牌局摆出来，列出 v2 和 v3 的选择。
- 找失误的步骤：`mistake-games.ts` 生成 v2 自对弈牌谱 → `mistake-review.ts` 重发隐藏牌找出疑似选错的局面（`--finish=v2` 复核）。`mistake-rows.ts` 展开成表格供统计，`mistake-probe.ts` 看模拟能否认出这些失误。后两者的离线数字偏乐观，结论以对战为准。
- 改动只在头游产生之后起作用时，同牌胜率必为 50%，要看每局净升级。

## 旧策略

`normal-vNext` 只用于离线对照，以及所选策略意外给不出合法动作时的兜底；产品里只能在 `tactical-v3`、`tactical-v2` 和 `tactical-v1` 之间切换。线上版需要退回时，在 Vercel 重新发布之前的部署。
