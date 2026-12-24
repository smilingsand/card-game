"""训练终局估值（两层小型神经网络，只依赖 numpy）。

用法：python value-train.py --data 前缀1 前缀2 --out 权重.npz [--hidden 128 48] [--epochs 6]
数据由 value-dump.ts 产生。目标 = (升级数 + 头游奖励 × 胜负) / 4；最后一个数据前缀的末尾留作验证。
"""
import argparse, os, sys, time
os.environ.setdefault("OPENBLAS_NUM_THREADS", "2")
import numpy as np

sys.stdout.reconfigure(encoding="utf8")

ap = argparse.ArgumentParser()
ap.add_argument("--data", nargs="+", required=True)
ap.add_argument("--out", required=True)
ap.add_argument("--hidden", type=int, nargs=2, default=[128, 48])
ap.add_argument("--epochs", type=int, default=6)
ap.add_argument("--batch", type=int, default=1024)
ap.add_argument("--rate", type=float, default=1.5e-3)
ap.add_argument("--decay", type=float, default=1e-5)
ap.add_argument("--bonus", type=float, default=1.0)
ap.add_argument("--init", default="")
ap.add_argument("--inputs", type=int, default=0, help="只用前若干项输入，用于对照")
a = ap.parse_args()

labels = [np.fromfile(p + ".y", np.float32).reshape(-1, 4) for p in a.data]
inputs = []
for p, y in zip(a.data, labels):
    x = np.memmap(p + ".x", np.float16, "r")
    inputs.append(x.reshape(len(y), -1))
if a.inputs:
    inputs = [x[:, :a.inputs] for x in inputs]
features = inputs[0].shape[1]
target = lambda y: (y[:, 0] + a.bonus * np.sign(y[:, 0])) / 4
held = min(60000, len(labels[-1]) // 8)
vx = np.asarray(inputs[-1][-held:], np.float32)
vy = labels[-1][-held:]
inputs[-1] = inputs[-1][:-held]
labels[-1] = labels[-1][:-held]
rng = np.random.default_rng(1)

if a.init:
    w = dict(np.load(a.init))
else:
    h1, h2 = a.hidden
    he = lambda n, m: (rng.standard_normal((n, m)) * np.sqrt(1.5 / n)).astype(np.float32)
    w = dict(w1=he(features, h1), b1=np.zeros(h1, np.float32), w2=he(h1, h2), b2=np.zeros(h2, np.float32),
             w3=he(h2, 1) * 0.1, b3=np.zeros(1, np.float32), skip=np.zeros((features, 1), np.float32))
m = {k: np.zeros_like(v) for k, v in w.items()}
s = {k: np.zeros_like(v) for k, v in w.items()}

def forward(x):
    z1 = x @ w["w1"] + w["b1"]; h1 = np.maximum(z1, 0)
    z2 = h1 @ w["w2"] + w["b2"]; h2 = np.maximum(z2, 0)
    return h1, h2, (h2 @ w["w3"] + x @ w["skip"] + w["b3"])[:, 0]

def evaluate():
    p = np.concatenate([forward(vx[i:i + 8192])[2] for i in range(0, len(vx), 8192)])
    t = target(vy)
    parts = []
    for low, high in ((22, 27), (16, 21), (10, 15), (5, 9), (0, 4)):
        k = (vy[:, 1] >= low) & (vy[:, 1] <= high)
        parts.append(f"{low}-{high}:{np.corrcoef(p[k], t[k])[0, 1]:.4f}")
    return np.mean((p - t) ** 2), " ".join(parts)

total = sum(len(y) for y in labels)
steps = a.epochs * (total // a.batch)
step = 0
print(f"样本 {total}，输入 {features} 项", flush=True)
# 分块读入并在块内打乱，内存占用约 200 MB。
CHUNK = 160000
for epoch in range(a.epochs):
    began = time.time(); loss = []
    chunks = [(d, i) for d in range(len(inputs)) for i in range(0, len(labels[d]), CHUNK)]
    rng.shuffle(chunks)
    for d, i in chunks:
        x = np.asarray(inputs[d][i:i + CHUNK], np.float32); t = target(labels[d][i:i + CHUNK])
        order = rng.permutation(len(t))
        for j in range(0, len(t) - a.batch + 1, a.batch):
            pick = order[j:j + a.batch]
            bx = x[pick]; bt = t[pick]
            h1, h2, p = forward(bx)
            e = p - bt; loss.append(float(np.mean(e * e)))
            g = (2 * e / len(e))[:, None]
            gr = {"w3": h2.T @ g, "b3": g.sum(0), "skip": bx.T @ g}
            g2 = (g @ w["w3"].T) * (h2 > 0)
            gr["w2"] = h1.T @ g2; gr["b2"] = g2.sum(0)
            g1 = (g2 @ w["w2"].T) * (h1 > 0)
            gr["w1"] = bx.T @ g1; gr["b1"] = g1.sum(0)
            step += 1
            rate = a.rate * min(1, step / 200) * (0.02 + 0.98 * 0.5 * (1 + np.cos(np.pi * min(1, step / max(1, steps)))))
            for k in w:
                m[k] += 0.1 * (gr[k] - m[k]); s[k] += 0.001 * (gr[k] ** 2 - s[k])
                w[k] -= rate * (m[k] / (1 - 0.9 ** step) / (np.sqrt(s[k] / (1 - 0.999 ** step)) + 1e-8) + a.decay * w[k] * 100)
        del x
    mse, parts = evaluate()
    print(f"第 {epoch + 1} 轮 训练 {np.mean(loss):.4f} 验证 {mse:.4f} 相关 {parts}（{time.time() - began:.0f} 秒）", flush=True)
    np.savez(a.out, **w)
base = np.corrcoef(vx[:, 0], target(vy))[0, 1]
print(f"对照：先验得分与结果的相关 {base:.4f}")
