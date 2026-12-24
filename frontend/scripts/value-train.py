"""训练终局估值（两层小型神经网络，只依赖 numpy）。

用法：python value-train.py --data 普通行前缀... --pairs 分叉行前缀... --out 权重.npz
      [--hidden 128 48] [--epochs 3] [--pair-weight 1] [--init 旧权重.npz]
普通行学“局面好坏”，分叉行（同组只差一步）另加一项“组内差别”的误差，专门学候选之间的差别。
两个输出：升级数 / 3 与胜负（−1、1）。最后一成的分叉组只作验证，不参与训练。
"""
import argparse, os, sys, time
os.environ.setdefault("OPENBLAS_NUM_THREADS", "2")
import numpy as np

sys.stdout.reconfigure(encoding="utf8")
ap = argparse.ArgumentParser()
ap.add_argument("--data", nargs="*", default=[])
ap.add_argument("--pairs", nargs="+", required=True)
ap.add_argument("--out", required=True)
ap.add_argument("--features", type=int, default=555)
ap.add_argument("--hidden", type=int, nargs=2, default=[128, 48])
ap.add_argument("--epochs", type=float, default=2, help="按普通行计的轮数")
ap.add_argument("--steps", type=int, default=0, help="直接指定步数，优先于 epochs")
ap.add_argument("--batch", type=int, default=512)
ap.add_argument("--groups", type=int, default=96, help="每步的分叉组数")
ap.add_argument("--pair-weight", type=float, default=2.0)
ap.add_argument("--rate", type=float, default=1.5e-3)
ap.add_argument("--decay", type=float, default=0.02, help="权重衰减（乘以学习率）")
ap.add_argument("--init", default="")
ap.add_argument("--seed", type=int, default=1)
ap.add_argument("--share", type=float, default=1.0, help="只用这一比例的分叉组训练，画学习曲线用")
a = ap.parse_args()
F = a.features
rng = np.random.default_rng(a.seed)


def load(prefix):
    """两个文件可能因中途停止而长短不一，取共同的行数。"""
    n = min(os.path.getsize(prefix + ".x") // (2 * F), os.path.getsize(prefix + ".y") // 16)
    x = np.memmap(prefix + ".x", np.float16, "r", shape=(n, F))
    y = np.fromfile(prefix + ".y", np.float32, n * 4).reshape(-1, 4)
    return x, y


target = lambda y: np.stack([y[:, 0] / 3, np.sign(y[:, 0])], 1)

# 分叉行：整体读入内存，按组编号；最后一成的组留作验证。
parts, marks, base = [], [], 0
labels = []
for prefix in a.pairs:
    x, y = load(prefix)
    group = y[:, 3].astype(np.int64)
    keep = group < group.max()  # 末组可能不完整
    group = group[keep] - group.min()
    parts.append(np.asarray(x[: len(y)])[keep]); labels.append(y[keep]); marks.append(group + base)
    base += group.max() + 1
px = np.concatenate(parts); py = np.concatenate(labels); group = np.concatenate(marks)
del parts
_, first_row, group, sizes = np.unique(group, return_index=True, return_inverse=True, return_counts=True)
local_mark = py[first_row, 3].astype(np.int64)
starts = np.concatenate([[0], np.cumsum(sizes)[:-1]])
pt = target(py).astype(np.float32)
# 每个文件内每十组取一组验证；数据变多时旧的验证组不变，结果可前后比较。
held, used = np.flatnonzero(local_mark % 10 == 9), np.flatnonzero(local_mark % 10 != 9)
used = used[rng.random(len(used)) < a.share]
rows_of = lambda groups: np.concatenate([np.arange(starts[g], starts[g] + sizes[g]) for g in groups])


def centered(v, g, n):
    mean = np.stack([np.bincount(g, v[:, k], minlength=n) for k in range(v.shape[1])], 1)
    return v - (mean / np.bincount(g, minlength=n)[:, None])[g]


hr = rows_of(np.sort(held))
hg = np.unique(group[hr], return_inverse=True)[1]
hx = px[hr].astype(np.float32); ht = pt[hr]; hc = centered(ht, hg, len(held))
data = [load(prefix) for prefix in a.data]
total = sum(len(y) for _, y in data)
print(f"普通行 {total}，分叉组 {len(sizes)}（验证 {len(held)}），输入 {F} 项", flush=True)

if a.init:
    w = dict(np.load(a.init))
else:
    h1, h2 = a.hidden
    he = lambda n, m: (rng.standard_normal((n, m)) * np.sqrt(1.5 / n)).astype(np.float32)
    w = dict(w1=he(F, h1), b1=np.zeros(h1, np.float32), w2=he(h1, h2), b2=np.zeros(h2, np.float32),
             w3=he(h2, 2) * 0.1, b3=np.zeros(2, np.float32), skip=np.zeros((F, 2), np.float32))
m = {k: np.zeros_like(v) for k, v in w.items()}
s = {k: np.zeros_like(v) for k, v in w.items()}


def forward(x):
    h1 = np.maximum(x @ w["w1"] + w["b1"], 0)
    h2 = np.maximum(h1 @ w["w2"] + w["b2"], 0)
    return h1, h2, h2 @ w["w3"] + x @ w["skip"] + w["b3"]


def gradient(x, h1, h2, g):
    g = g.astype(np.float32)
    g2 = (g @ w["w3"].T) * (h2 > 0)
    g1 = (g2 @ w["w2"].T) * (h1 > 0)
    return {"w3": h2.T @ g, "b3": g.sum(0), "skip": x.T @ g, "w2": h1.T @ g2, "b2": g2.sum(0),
            "w1": x.T @ g1, "b1": g1.sum(0)}


def predict(x):
    return np.concatenate([forward(x[i : i + 8192])[2] for i in range(0, len(x), 8192)])


def evaluate():
    """组内差别：估值、先验以及两者合用后剩余的方差（越小越好），单位为级（含一份头游奖励）。"""
    p = predict(hx)
    state = float(np.mean((p - ht) ** 2))
    c = centered(p, hg, len(held))
    net = 3 * c[:, 0] + c[:, 1]
    actual = 3 * hc[:, 0] + hc[:, 1]
    prior = centered(np.clip(hx[:, :1] * 8, -12, 12), hg, len(held))[:, 0]
    rest = lambda cols: float(np.mean((actual - cols @ np.linalg.lstsq(cols, actual, rcond=None)[0]) ** 2))
    both = np.stack([net, prior], 1)
    k = np.linalg.lstsq(both, actual, rcond=None)[0]
    first = np.concatenate([[0], np.flatnonzero(np.diff(hg)) + 1])
    ends = np.append(first[1:], len(hg))
    gains = []
    for mix in (net, net + prior * 0.5, net + prior):
        gain = [py[hr[f + np.argmax(mix[f:e])], 0] - py[hr[f + np.argmax(prior[f:e])], 0] for f, e in zip(first, ends)]
        gains.append(f"{np.mean(gain):+.3f}±{1.96 * np.std(gain) / np.sqrt(len(gain)):.3f}")
    return (f"局面误差 {state:.4f} | 差别方差 {np.mean(actual ** 2):.3f} 先验后 {rest(prior[:, None]):.3f} "
            f"估值后 {rest(net[:, None]):.3f} 合用后 {rest(both):.3f} 系数 {k[0]:.2f},{k[1]:.2f} | "
            f"比先验首选多升 先验0:{gains[0]} 0.5:{gains[1]} 1:{gains[2]}")


def ordinary():
    """无限供给普通行：分块读入并在块内打乱。"""
    chunk = 60000
    while True:
        chunks = [(d, i) for d in range(len(data)) for i in range(0, len(data[d][1]), chunk)]
        rng.shuffle(chunks)
        for lot in range(0, len(chunks), 3):
            some = chunks[lot : lot + 3]
            x = np.concatenate([np.asarray(data[d][0][i : i + chunk]) for d, i in some])
            t = np.concatenate([target(data[d][1][i : i + chunk]) for d, i in some]).astype(np.float32)
            shuffled = rng.permutation(len(t))
            for j in range(0, len(t) - a.batch + 1, a.batch):
                pick = shuffled[j : j + a.batch]
                yield x[pick].astype(np.float32), t[pick]


steps = a.steps or int(a.epochs * total / a.batch)
feed = ordinary() if total else None
began = time.time(); loss = [0.0, 0.0]; every = max(1, steps // 6)
for step in range(1, steps + 1):
    groups = rng.choice(used, a.groups, replace=False)
    rows = rows_of(groups); local = np.repeat(np.arange(a.groups), sizes[groups])
    x = px[rows].astype(np.float32); t = pt[rows]
    h1, h2, p = forward(x)
    e = p - t
    d = centered(e, local, a.groups)
    loss[1] += float(np.mean(d * d))
    # 分叉行同时学局面好坏（权重较低）和组内差别。
    grad = gradient(x, h1, h2, (0.25 * e + a.pair_weight * d) * 2 / len(rows) / 2)
    if feed:
        x, t = next(feed)
        h1, h2, p = forward(x)
        e = p - t
        loss[0] += float(np.mean(e * e))
        for k, v in gradient(x, h1, h2, e * 2 / len(e) / 2).items():
            grad[k] += v
    rate = a.rate * min(1, step / 200) * (0.02 + 0.49 * (1 + np.cos(np.pi * step / steps)))
    for k in w:
        m[k] += 0.1 * (grad[k] - m[k]); s[k] += 0.001 * (grad[k] ** 2 - s[k])
        w[k] -= rate * (m[k] / (1 - 0.9 ** step) / (np.sqrt(s[k] / (1 - 0.999 ** step)) + 1e-8) + a.decay * w[k])
    if step % every == 0:
        print(f"{step}/{steps} 训练 {loss[0] / every:.4f} 组内 {loss[1] / every:.4f}（{time.time() - began:.0f} 秒）{evaluate()}", flush=True)
        loss = [0.0, 0.0]
        np.savez(a.out, **w)
np.savez(a.out, **w)
