# 离线脚本

只在开发时运行，不进入游戏。命令都在仓库根目录执行，输出写到 `temp/`（不提交）。

## 新旧机器人对战

```bash
npm --prefix frontend run guandan:arena                                     # 快速档：26 副牌、52 局，约 1–2 分钟
npm --prefix frontend run guandan:arena -- --mode=full                      # 完整档：208 副牌，约 10 分钟
npm --prefix frontend run guandan:arena -- --a=tactical-v1 --b=normal-vNext --start=1 --deals=100
```

- 比较两组参数：`--a-parameters=文件 --b-parameters=文件`，文件是调参的输出，路径相对 `frontend/`。
- 策略名：`tactical-v1`（当前使用）、`normal-vNext`（旧策略，原样保留）。要比较改动后的策略，先在 `strategy-arena-strategies.ts` 的 `STRATEGIES` 里登记一个新名称。
- 每副牌打两局、双方互换座位；级牌和首出者轮换；事件格式与正式游戏相同。
- 置信区间以“一副牌”为单位计算，因为同一副牌的两局并不独立。
- 旧策略占了绝大部分耗时：两张逢人配时它单次要数秒。`strategy-arena-legal.ts` 是仅供擂台使用的加速枚举，结果与产品枚举逐项一致，由 `strategy-arena.test.ts` 保证。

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

## 旧策略

`normal-vNext` 只用于离线对照，以及 `tactical-v1` 意外给不出合法动作时的兜底，产品里没有切换开关。线上版需要退回时，在 Vercel 重新发布之前的部署。
