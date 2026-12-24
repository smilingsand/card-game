"""把 inference-train.py 或 world-train.py 训练好的权重写成 ts。

用法：python inference-export.py 权重.npz 目标目录 [INFERENCE_NET|WORLD_WEIGHTS]"""
import base64, sys
import numpy as np

w = np.load(sys.argv[1])
name = sys.argv[3] if len(sys.argv) > 3 else "INFERENCE_NET"
source, target = {"INFERENCE_NET": ("inference-train.py", "inference-net-weights.ts"),
                  "WORLD_WEIGHTS": ("world-train.py", "world-weights.ts")}[name]
lines = ["// Shared Guandan core source.",
         f"/** 由 frontend/scripts/{source} 与 inference-export.py 生成，请勿手改。 */",
         "/* prettier-ignore */", f"export const {name} = {{"]
for layer in ("w1", "b1", "w2", "b2", "w3", "b3", "skip"):
    v = w[layer].astype(np.float64).ravel()
    scale = max(float(np.abs(v).max()), 1e-9) / 32767
    data = base64.b64encode(np.round(v / scale).astype("<i2").tobytes()).decode().rstrip("=")
    lines.append(f'  {layer}: {{ scale: {scale!r}, data: "{data}" }},')
lines.append("} as const;")
open(sys.argv[2] + "/" + target, "w", encoding="utf8", newline="\n").write("\n".join(lines) + "\n")
