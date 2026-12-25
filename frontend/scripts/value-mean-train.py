"""在“运行时的样子”上微调终局估值：每个候选的得分是几副假设牌面的平均，按平均值的误差训练。

用法：python value-mean-train.py --rows 前缀...（value-worlds.ts 的输出）--init 权重.npz --out 权重.npz
      [--worlds 8] [--steps 1500] [--rate 1e-4] [--anchor 0] [--teachers 网络.npz ...]
真实手牌训练的网络在假设的手牌上会失准；这里直接以最终用法的误差为目标。
组号末位为 9 的组只作验证。--anchor 为拉回初始权重的强度。
"""
import argparse, os, sys, time
os.environ.setdefault("OPENBLAS_NUM_THREADS", "3")
import numpy as np

sys.stdout.reconfigure(encoding="utf8")
ap = argparse.ArgumentParser()
ap.add_argument("--rows", nargs="+", required=True)
ap.add_argument("--init", required=True)
ap.add_argument("--out", required=True)
ap.add_argument("--own", type=int, default=277)
ap.add_argument("--each", type=int, default=278)
ap.add_argument("--worlds", type=int, default=8)
ap.add_argument("--steps", type=int, default=1500)
ap.add_argument("--groups", type=int, default=96)
ap.add_argument("--rate", type=float, default=1e-4)
ap.add_argument("--anchor", type=float, default=0.0)
ap.add_argument("--state-weight", type=float, default=0.25)
ap.add_argument("--teachers", nargs="*", default=[], help="给出时改为学它们输出的平均（把几个网络压缩成一个）")
ap.add_argument("--seed", type=int, default=1)
a = ap.parse_args()
OWN, EACH, K = a.own, a.each, a.worlds
rng = np.random.default_rng(a.seed)

files, train, held = [], [], []
for number, prefix in enumerate(a.rows):
    y = np.fromfile(prefix + ".y", np.float32).reshape(-1, 4)
    n = min(len(y), os.path.getsize(prefix + ".w") // (2 * (OWN + K * EACH)))
    y = y[:n]
    x = np.memmap(prefix + ".w", np.float16, "r", shape=(n, OWN + K * EACH))
    first = np.concatenate([[0], np.flatnonzero(np.diff(y[:, 3])) + 1, [n]])
    files.append((x, y))
    for g, (lo, hi) in enumerate(zip(first[:-1], first[1:])):
        (held if int(y[lo, 3]) % 10 == 9 else train).append((number, lo, hi))
print(f"训练 {len(train)} 组，验证 {len(held)} 组", flush=True)


def fetch(groups):
    x = np.concatenate([files[f][0][lo:hi] for f, lo, hi in groups]).astype(np.float32)
    y = np.concatenate([files[f][1][lo:hi] for f, lo, hi in groups])
    t = np.stack([y[:, 0] / 3, np.sign(y[:, 0])], 1).astype(np.float32)
    return x, t, np.repeat(np.arange(len(groups)), [hi - lo for _, lo, hi in groups])


def centered(v, g):
    count = np.bincount(g)
    return v - (np.stack([np.bincount(g, v[:, k]) for k in range(v.shape[1])], 1) / count[:, None])[g]


def forward(w, x):
    """返回平均后的输出和反向所需的中间量；公开输入只算一次。"""
    own, worlds = x[:, :OWN], x[:, OWN:].reshape(-1, EACH)
    base = own @ w["w1"][:OWN] + w["b1"]
    h1 = np.maximum(np.repeat(base, K, 0) + worlds @ w["w1"][OWN:], 0)
    h2 = np.maximum(h1 @ w["w2"] + w["b2"], 0)
    out = (h2 @ w["w3"] + worlds @ w["skip"][OWN:]).reshape(-1, K, 2).mean(1)
    return own, worlds, h1, h2, out + own @ w["skip"][:OWN] + w["b3"]


def gradient(w, own, worlds, h1, h2, g):
    g = g.astype(np.float32)
    each = np.repeat(g, K, 0) / K
    g2 = (each @ w["w3"].T) * (h2 > 0)
    g1 = (g2 @ w["w2"].T) * (h1 > 0)
    return {"w3": h2.T @ each, "b3": g.sum(0), "w2": h1.T @ g2, "b2": g2.sum(0), "b1": g1.sum(0),
            "skip": np.concatenate([own.T @ g, worlds.T @ each]),
            "w1": np.concatenate([own.T @ g1.reshape(-1, K, g1.shape[1]).sum(1), worlds.T @ g1])}


def evaluate(w):
    """验证组内差别的相关，以及 0.35 倍先验合用后的相关。"""
    pick = lambda p: 3 * p[:, 0] + p[:, 1]
    net, actual, prior, base = [], [], [], 0
    for i in range(0, len(held), 400):
        x, t, g = fetch(held[i : i + 400])
        p = forward(w, x)[-1]
        net.append(pick(centered(p, g))); actual.append(pick(centered(t, g)))
        prior.append(centered(np.clip(x[:, :1] * 8, -12, 12), g)[:, 0])
    net, actual, prior = map(np.concatenate, (net, actual, prior))
    corr = lambda v: float(v @ actual / np.sqrt((v @ v) * (actual @ actual)))
    k = float(net @ actual / (net @ net))
    return " ".join(f"先验{c}: {corr(net + c * prior):.4f}" for c in (0, 0.2, 0.35, 1)) + f" 系数 {k:.2f}"


w = {k: v.astype(np.float32) for k, v in np.load(a.init).items()}
start = {k: v.copy() for k, v in w.items()}
teachers = [{k: v.astype(np.float32) for k, v in np.load(f).items()} for f in a.teachers]
m = {k: np.zeros_like(v) for k, v in w.items()}
s = {k: np.zeros_like(v) for k, v in w.items()}
print("起点", evaluate(w), flush=True)
began = time.time(); loss = 0.0; every = max(1, a.steps // 6)
for step in range(1, a.steps + 1):
    x, t, g = fetch([train[i] for i in rng.choice(len(train), a.groups, replace=False)])
    if teachers:
        t = sum(forward(net, x)[-1] for net in teachers) / len(teachers)
    own, worlds, h1, h2, p = forward(w, x)
    e = p - t
    d = centered(e, g)
    loss += float(np.mean(d * d))
    grad = gradient(w, own, worlds, h1, h2, (a.state_weight * e + 2 * d) / len(e))
    rate = a.rate * min(1, step / 100) * (0.02 + 0.49 * (1 + np.cos(np.pi * step / a.steps)))
    for k in w:
        m[k] += 0.1 * (grad[k] - m[k]); s[k] += 0.001 * (grad[k] ** 2 - s[k])
        w[k] -= rate * (m[k] / (1 - 0.9 ** step) / (np.sqrt(s[k] / (1 - 0.999 ** step)) + 1e-8) + a.anchor * (w[k] - start[k]))
    if step % every == 0:
        print(f"{step}/{a.steps} 组内 {loss / every:.4f}（{time.time() - began:.0f} 秒） {evaluate(w)}", flush=True)
        loss = 0.0
        np.savez(a.out, **w)
np.savez(a.out, **w)
