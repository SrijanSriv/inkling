"""Converts Silero VAD (16 kHz ONNX, opset 15) to Core ML with the sample rate fixed, and checks it against
onnxruntime frame by frame over a whole turn, carrying the recurrent state as the app will.

Input per frame: 64 samples of context plus 512 new samples, and the state (2, 1, 128).
Run: .venv/bin/python convert_vad.py ../iphone/Bench/models
"""
import json
import os
import sys
from pathlib import Path

import coremltools as ct
import numpy as np
import onnxruntime as ort
import silero_vad
import soundfile as sf
import torch
from onnx2torch import convert

ONNX = os.path.join(os.path.dirname(silero_vad.__file__), "data/silero_vad_16k_op15.onnx")


class ReflectRight64(torch.nn.Module):
    """The graph's Pad: reflect 64 samples on the right of (1, 576). onnx2torch cannot reflect-pad a 2D tensor."""

    def forward(self, x, pads=None):
        return torch.nn.functional.pad(x.unsqueeze(1), (0, 64), mode="reflect").squeeze(1)


class Fixed16k(torch.nn.Module):
    def __init__(self, net):
        super().__init__()
        self.net = net

    def forward(self, x, state):
        return self.net(x, state, torch.tensor(16000, dtype=torch.int64))


def main():
    out = Path(sys.argv[1])
    inner = convert(ONNX).eval()
    for name, mod in list(inner.named_children()):  # onnx2torch puts every node at the top level
        if type(mod).__name__ == "OnnxPadDynamic":
            setattr(inner, name, ReflectRight64())
    net = Fixed16k(inner).eval()
    x, st = torch.zeros(1, 576), torch.zeros(2, 1, 128)
    traced = torch.jit.trace(net, (x, st))
    ml = ct.convert(traced, inputs=[ct.TensorType(name="input", shape=(1, 576)), ct.TensorType(name="vad_state", shape=(2, 1, 128))],
                    outputs=[ct.TensorType(name="probability"), ct.TensorType(name="state_out")],
                    minimum_deployment_target=ct.target.iOS17, compute_precision=ct.precision.FLOAT32)
    ml.save(out / "SileroVad.mlpackage")
    sess = ort.InferenceSession(ONNX)
    src = Path(__file__).parent.parent / "iphone/Bench/turns"
    a = sf.read(src / json.loads((src / "manifest.json").read_text())["turns"][4]["file"], dtype="float32")[0]
    ctx, s_o, s_m, worst = np.zeros(64, np.float32), np.zeros((2, 1, 128), np.float32), np.zeros((2, 1, 128), np.float32), 0.0
    probs = []
    for i in range(0, len(a) - 512 + 1, 512):
        inp = np.concatenate([ctx, a[i:i + 512]])[None, :].astype(np.float32)
        p_o, s_o = sess.run(None, {"input": inp, "state": s_o, "sr": np.array(16000, np.int64)})
        r = ml.predict({"input": inp, "vad_state": s_m})
        p_m, s_m = float(np.asarray(r["probability"]).reshape(-1)[0]), np.asarray(r["state_out"]).astype(np.float32)
        worst = max(worst, abs(float(p_o.reshape(-1)[0]) - p_m))
        probs.append(round(float(p_o.reshape(-1)[0]), 5))
        ctx = inp[0, -64:]
    print(f"{len(probs)} frames, worst difference {worst:.2e}")
    assert worst < 1e-3
    (out / "vad_parity.json").write_text(json.dumps({"file": "turn-004.wav", "probs": probs}))


if __name__ == "__main__":
    main()
