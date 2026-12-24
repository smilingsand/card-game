"""训练假设牌面的可信度（world-weight.ts），只依赖 numpy。

用法：python world-train.py --data 前缀1 前缀2 --out 权重.npz [--worlds 11] [--hidden 48 16] [--epochs 8]
数据由 world-dump.ts 产生：每组 1 副真实牌面 + worlds 副抽样牌面。三家各自过同一个小网络，
相加为该副牌面的得分；目标是在一组里认出真实的那副（对数损失，乱猜为 ln(worlds+1)）。
输出的权重格式与估值网络相同，可用 inference-export.py 写成 ts。
"""
import argparse, os, sys, time
os.environ.setdefault("OPENBLAS_NUM_THREADS", "2")
import numpy as np

sys.stdout.reconfigure(encoding="utf8")
ap = argparse.ArgumentParser()
ap.add_argument("--data", nargs="+", required=True)
ap.add_argument("--out", required=True)
ap.add_argument("--worlds", type=int, default=11)
ap.add_argument("--items", type=int, default=110)
ap.add_argument("--hidden", type=int, nargs=2, default=[48, 16])
ap.add_argument("--epochs", type=int, default=8)
ap.add_argument("--batch", type=int, default=128)
ap.add_argument("--rate", type=float, default=1.5e-3)
ap.add_argument("--decay", type=float, default=1e-5)
ap.add_argument("--eval", action="store_true")
a = ap.parse_args()
W, D = a.worlds + 1, a.items
xs = [np.memmap(p + ".x", np.uint8, "r").reshape(-1, W, 3, D) for p in a.data]
cut = [int(len(x) * 0.94) for x in xs]
pairs = lambda f: np.concatenate([np.stack([np.full(len(r), i), r], 1) for i, r in enumerate(map(f, range(len(xs))))])
train = pairs(lambda i: np.arange(cut[i]))
valid = pairs(lambda i: np.arange(cut[i], len(xs[i])))
if a.eval:
    valid = pairs(lambda i: np.arange(len(xs[i])))

def load(index):
    x = np.empty((len(index), W, 3, D), np.float32)
    for part in range(len(xs)):
        at = np.flatnonzero(index[:, 0] == part)
        at = at[np.argsort(index[at, 1])]
        x[at] = xs[part][index[at, 1]]
    return x / 40

rng = np.random.default_rng(1)
h1, h2 = a.hidden
he = lambda n, m: (rng.standard_normal((n, m)) * np.sqrt(1.5 / n)).astype(np.float32)
z = lambda *s: np.zeros(s, np.float32)
w = dict(w1=he(D, h1), b1=z(h1), w2=he(h1, h2), b2=z(h2), w3=he(h2, 1) * 0.1, b3=z(1), skip=z(D, 1))
if a.eval:
    w = dict(np.load(a.out))
m = {k: np.zeros_like(v) for k, v in w.items()}
s = {k: np.zeros_like(v) for k, v in w.items()}

def forward(x):
    f1 = np.maximum(x @ w["w1"] + w["b1"], 0)
    f2 = np.maximum(f1 @ w["w2"] + w["b2"], 0)
    return f1, f2, (f2 @ w["w3"] + x @ w["skip"])[:, 0]

def soft(t, n):
    t = t.reshape(n, W, 3).sum(-1).astype(np.float64)
    p = np.exp(t - t.max(1, keepdims=True))
    return p / p.sum(1, keepdims=True)

def evaluate():
    p = []
    for i in range(0, len(valid), 1024):
        x = load(valid[i:i + 1024])
        p.append(soft(forward(x.reshape(-1, D))[2], len(x)))
    p = np.concatenate(p)
    # 有效样本数：抽样牌面权重的集中程度。
    q = p[:, 1:] / p[:, 1:].sum(1, keepdims=True)
    return -np.log(p[:, 0]).mean(), (1 / (q ** 2).sum(1)).mean() / a.worlds

if a.eval:
    print("损失 %.4f 有效样本占比 %.2f" % evaluate(), "乱猜 %.4f" % np.log(W)); sys.exit()
print(f"训练 {len(train)} 组，验证 {len(valid)} 组；乱猜 {np.log(W):.4f}")
step, best, steps, began = 0, 9, a.epochs * (len(train) // a.batch), time.time()
for epoch in range(a.epochs):
    order, total, n = train[rng.permutation(len(train))], 0, 0
    for i in range(0, len(order) - a.batch + 1, a.batch):
        x = load(order[i:i + a.batch])
        x = x.reshape(-1, D)
        f1, f2, t = forward(x)
        p = soft(t, a.batch)
        total -= np.log(p[:, 0]).sum(); n += a.batch
        g = -p
        g[:, 0] += 1
        g = (np.repeat(g[:, :, None], 3, 2).reshape(-1, 1) / a.batch).astype(np.float32)
        g2 = (g @ w["w3"].T) * (f2 > 0)
        g1 = (g2 @ w["w2"].T) * (f1 > 0)
        grads = dict(skip=x.T @ g, w3=f2.T @ g, w2=f1.T @ g2, b2=g2.sum(0), w1=x.T @ g1, b1=g1.sum(0))
        step += 1
        rate = a.rate * min(1, step / 200) * (0.5 + 0.5 * np.cos(np.pi * step / steps)) + 1e-5
        for k, d in grads.items():
            d = d - a.decay * w[k]
            m[k] = 0.9 * m[k] + 0.1 * d
            s[k] = 0.999 * s[k] + 0.001 * d * d
            w[k] = w[k] + (rate * m[k] / (1 - 0.9 ** step) / (np.sqrt(s[k] / (1 - 0.999 ** step)) + 1e-8)).astype(np.float32)
    held, spread = evaluate()
    print(f"第 {epoch + 1} 遍 训练 {total / n:.4f} 验证 {held:.4f} 有效样本占比 {spread:.2f} {time.time() - began:.0f} 秒", flush=True)
    if held < best:
        best = held
        np.savez(a.out, **w)
