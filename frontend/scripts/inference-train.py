"""训练手牌推断网络（两层，只依赖 numpy）。

用法：python inference-train.py --data 前缀1 前缀2 --out 权重.npz [--hidden 64 32] [--epochs 8]
数据由 inference-dump.ts 产生。网络给每个“座 × 点数”输出持有 1、2、3、4、5、6 张以上的倾向，
再与 inference.ts 的 Allocation 一样归一化：三家之和等于未见张数、各家预期等于剩牌。
损失 = 每格（某家某点数）真实张数的对数损失。每个前缀末尾 6% 的对局留作验证。
"""
import argparse, os, sys, time
os.environ.setdefault("OPENBLAS_NUM_THREADS", "2")
import numpy as np

sys.stdout.reconfigure(encoding="utf8")
ap = argparse.ArgumentParser()
ap.add_argument("--data", nargs="+", required=True)
ap.add_argument("--out", required=True)
ap.add_argument("--hidden", type=int, nargs=2, default=[64, 32])
ap.add_argument("--epochs", type=int, default=8)
ap.add_argument("--batch", type=int, default=256)
ap.add_argument("--rate", type=float, default=2e-3)
ap.add_argument("--decay", type=float, default=1e-6)
ap.add_argument("--linear", type=int, default=0, help="只用前若干项证据且不用隐藏层，作对照")
ap.add_argument("--eval", action="store_true", help="只评估 --out 里的权重")
a = ap.parse_args()

CLASSES, COPIES, KINDS = 6, 9, 16
FACT = np.cumprod([1, 1, 2, 3, 4, 5, 6, 7, 8]).astype(np.float64)
GROUP = np.minimum(np.arange(COPIES), CLASSES) - 1          # 张数 → 类；0 张为 -1

ys = [np.fromfile(p + ".y", np.uint8).reshape(-1, 70) for p in a.data]
xs = [np.memmap(p + ".x", np.float16, "r").reshape(len(y), 3, KINDS, -1) for p, y in zip(a.data, ys)]
D = xs[0].shape[-1]
cut = [int(len(y) * 0.94) for y in ys]
train = np.concatenate([np.stack([np.full(c, i), np.arange(c)], 1) for i, c in enumerate(cut)])
valid = np.concatenate([np.stack([np.full(len(y) - c, i), np.arange(c, len(y))], 1) for i, (c, y) in enumerate(zip(cut, ys))])

def load(index):
    x = np.empty((len(index), 3, KINDS, D), np.float32)
    y = np.empty((len(index), 70), np.uint8)
    for part in range(len(xs)):
        at = np.flatnonzero(index[:, 0] == part)
        if len(at):
            rows = index[at, 1]
            order = np.argsort(rows)
            x[at[order]] = xs[part][rows[order]]
            y[at] = ys[part][rows]
    return x, y

def allocate(tilt, unseen, hands):
    """tilt: B×3×16×6 → 各家持有 0–8 张的概率 B×3×16×9。"""
    B = len(tilt)
    count = np.arange(COPIES)
    base = np.zeros((B, 3, KINDS, COPIES))
    base[..., 1:] = tilt[..., GROUP[1:]]
    base -= np.log(FACT)
    allowed = (count <= unseen[:, None, :, None]) & (count <= hands[:, :, None, None])
    total = np.maximum(hands.sum(1), 1)
    lam = np.log(np.maximum(hands, 1e-9) / total[:, None])
    active = hands > 0
    # 剩牌较少的两家作为未知数，另一家由总和决定。
    order = np.argsort(np.where(active, hands, 999), 1)
    one, two, other = order.T
    rows = np.arange(B)
    n = unseen[:, :, None].astype(int)
    spare = np.maximum(n - count, 0)
    for step in range(9):
        logits = base + lam[:, :, None, None] * count
        logits = np.where(allowed, logits, -np.inf)
        top = logits.max(-1, keepdims=True)
        w = np.exp(logits - top)
        shares = np.zeros_like(w)
        for s in range(3):
            p, q = w[:, (s + 1) % 3], w[:, (s + 2) % 3]
            both = np.zeros((B, KINDS, COPIES))         # 另两家合计 m 张的权重
            for j in range(COPIES):
                both[..., j:] += p[..., j:j + 1] * q[..., :COPIES - j]
            shares[:, s] = w[:, s] * np.take_along_axis(both, spare, -1) * (n >= count)
        shares /= np.maximum(shares.sum(-1, keepdims=True), 1e-300)
        mean = (shares * count).sum(-1)
        var = (shares * count ** 2).sum(-1) - mean ** 2
        gap = hands - mean.sum(-1)
        V = var.sum(-1)
        if np.abs(gap[active]).max() < 0.02 or step == 8:
            break
        v1, v2, v3 = V[rows, one], V[rows, two], V[rows, other]
        cross = (v3 - v1 - v2) / 2
        area = v1 * v2 - cross ** 2
        g1, g2 = gap[rows, one], gap[rows, two]
        alone = ~(area > 1e-9 * v1 * v2) | ~active[rows, other]
        with np.errstate(all="ignore"):
            s1 = np.where(alone, g1 / np.maximum(v1, 1e-9), (g1 * v2 - g2 * cross) / area)
            s2 = np.where(alone, 0, (g2 * v1 - g1 * cross) / area)
        lam[rows, one] += np.clip(np.nan_to_num(s1), -2, 2)
        lam[rows, two] += np.clip(np.nan_to_num(s2), -2, 2)
    return shares

def batches(size, block=800, blocks=16):
    """数据比内存大，机械硬盘随机读又太慢：随机挑若干连续块读进来，再在其中打乱。"""
    starts = [(i, at) for i, c in enumerate(cut) for at in range(0, c, block)]
    starts = [starts[i] for i in rng.permutation(len(starts))]
    for group in range(0, len(starts), blocks):
        part = starts[group:group + blocks]
        x = np.concatenate([np.array(xs[i][at:min(at + block, cut[i])]) for i, at in part])
        y = np.concatenate([ys[i][at:min(at + block, cut[i])] for i, at in part])
        order = rng.permutation(len(x))
        for at in range(0, len(x) - size + 1, size):
            pick = order[at:at + size]
            yield x[pick].astype(np.float32), y[pick]

rng = np.random.default_rng(1)
h1, h2 = a.hidden
he = lambda n, m: (rng.standard_normal((n, m)) * np.sqrt(1.5 / n)).astype(np.float32)
z = lambda *s: np.zeros(s, np.float32)
w = dict(w1=he(D, h1), b1=z(h1), w2=he(h1, h2), b2=z(h2), w3=he(h2, CLASSES) * 0.1, b3=z(CLASSES), skip=z(D, CLASSES))
if a.eval:
    w = dict(np.load(a.out))
m = {k: np.zeros_like(v) for k, v in w.items()}
s = {k: np.zeros_like(v) for k, v in w.items()}
mask = np.ones(D, np.float32)
if a.linear:
    mask[a.linear:] = 0

def forward(x):
    if a.linear:
        return None, None, x @ w["skip"] + w["b3"]
    f1 = np.maximum(x @ w["w1"] + w["b1"], 0)
    f2 = np.maximum(f1 @ w["w2"] + w["b2"], 0)
    return f1, f2, f2 @ w["w3"] + x @ w["skip"] + w["b3"]

def split(y):
    return y[:, :16], y[:, 16:19].astype(np.float64), y[:, 19:67].reshape(-1, 3, 16)

def score(y, shares):
    unseen, hands, truth = split(y)
    live = (unseen[:, None] > 0) & (hands[:, :, None] > 0)
    p = np.take_along_axis(shares, truth[..., None].astype(int), -1)[..., 0]
    return -np.log(np.maximum(p, 1e-9)) * live, live, truth

STYLES = {0: "当前", 1: "公式", 2: "旧版", 3: "随机", 4: "vNext", 5: "随意", 9: "混合"}
def evaluate(index, detail=False):
    loss, live, style = [], [], []
    for i in range(0, len(index), 1024):
        x, y = load(index[i:i + 1024])
        x *= mask
        _, _, t = forward(x.reshape(-1, D))
        l, v, _ = score(y, allocate(t.reshape(len(y), 3, 16, CLASSES), y[:, :16], y[:, 16:19].astype(np.float64)))
        loss.append(l.sum((1, 2))); live.append(v.sum((1, 2))); style.append(y[:, 67])
    loss, live, style = map(np.concatenate, (loss, live, style))
    parts = [f"{STYLES[k]} {loss[style == k].sum() / live[style == k].sum():.4f}" for k in STYLES if (style == k).any()] if detail else []
    return loss.sum() / live.sum(), " ".join(parts)

zero = {k: v * 0 for k, v in w.items()}
if a.eval:
    every = np.concatenate([np.stack([np.full(len(y), i), np.arange(len(y))], 1) for i, y in enumerate(ys)])
    print("网络", evaluate(every, True)); w = zero; print("均匀", evaluate(every, True)); sys.exit()
keep, w = w, zero
print(f"训练 {len(train)} 点，验证 {len(valid)} 点，每行 {D} 项；均匀 {evaluate(valid, True)}", flush=True)
w = keep
step, best = 0, 9
steps = a.epochs * (len(train) // a.batch)
began = time.time()
for epoch in range(a.epochs):
    total = cells = 0
    for x, y in batches(a.batch):
        x = (x * mask).reshape(-1, D)
        f1, f2, t = forward(x)
        shares = allocate(t.reshape(-1, 3, 16, CLASSES), y[:, :16], y[:, 16:19].astype(np.float64))
        l, live, truth = score(y, shares)
        total += l.sum(); cells += live.sum()
        # 归一化因子固定时，梯度 = 实际落在该类 − 预期概率。
        g = np.zeros((len(y), 3, 16, CLASSES))
        for k in range(1, COPIES):
            g[..., GROUP[k]] += (truth == k) - shares[..., k]
        # 全体张数同时增减的方向由剩牌数决定，不产生信息，不必处理。
        g = (g * live[..., None] / live.sum()).reshape(-1, CLASSES).astype(np.float32)
        grads = dict(skip=x.T @ g, b3=g.sum(0))
        if not a.linear:
            g2 = (g @ w["w3"].T) * (f2 > 0)
            g1 = (g2 @ w["w2"].T) * (f1 > 0)
            grads |= dict(w3=f2.T @ g, w2=f1.T @ g2, b2=g2.sum(0), w1=x.T @ g1, b1=g1.sum(0))
        step += 1
        rate = a.rate * min(1, step / 200) * (0.5 + 0.5 * np.cos(np.pi * step / steps)) + 1e-5
        for k, d in grads.items():
            d = d - a.decay * w[k]
            m[k] = 0.9 * m[k] + 0.1 * d
            s[k] = 0.999 * s[k] + 0.001 * d * d
            w[k] = w[k] + (rate * m[k] / (1 - 0.9 ** step) / (np.sqrt(s[k] / (1 - 0.999 ** step)) + 1e-8)).astype(np.float32)
    held, detail = evaluate(valid, True)
    print(f"第 {epoch + 1} 遍 训练 {total / cells:.4f} 验证 {held:.4f}（{detail}）{time.time() - began:.0f} 秒", flush=True)
    if held < best:
        best = held
        np.savez(a.out, **w)
