"""把训练好的权重写成 value-weights.ts。用法：python value-export.py 权重.npz 目标目录"""
import base64, sys
import numpy as np

w = np.load(sys.argv[1])
lines = ["// Shared Guandan core source.",
         "/** 由 frontend/scripts/value-train.py 与 value-export.py 生成，请勿手改。 */",
         "/* prettier-ignore */", "export const VALUE_WEIGHTS = {"]
for name in ("w1", "b1", "w2", "b2", "w3", "b3", "skip"):
    v = w[name].astype(np.float64).ravel()  # 按行展开，与 value-net.ts 的下标一致
    scale = max(float(np.abs(v).max()), 1e-9) / 32767
    data = base64.b64encode(np.round(v / scale).astype("<i2").tobytes()).decode().rstrip("=")
    lines.append(f'  {name}: {{ scale: {scale!r}, data: "{data}" }},')
lines.append("} as const;")
open(sys.argv[2] + "/value-weights.ts", "w", encoding="utf8", newline="\n").write("\n".join(lines) + "\n")
