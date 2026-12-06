"""Converts Smart Turn v3.2 (ONNX) to Core ML for the iPhone app, and writes what the Swift side needs to match
Python: the Whisper mel filters and a few parity clips with Python's features and probabilities.

The ONNX graph goes through onnx2torch, then coremltools. A converted model counts only if its probabilities match
onnxruntime's on the parity clips.
Run: .venv/bin/python convert_coreml.py ../iphone/Bench/models
"""
import json
import sys
from pathlib import Path

import coremltools as ct
import numpy as np
import onnxruntime as ort
import soundfile as sf
import torch
from onnx2torch import convert

import onnx
from onnx import numpy_helper

from eval_synthetic import MODEL
from turn import SR, TurnDetector

FP32 = MODEL.replace("-cpu.onnx", "-gpu.onnx")  # unquantized; onnx2torch cannot read int8 DequantizeLinear


def without_allowzero(path: str) -> onnx.ModelProto:
    """onnx2torch rejects Reshape allowzero=1. It only matters when a target shape holds a 0, so check none does."""
    m = onnx.load(path)
    consts = {i.name: numpy_helper.to_array(i) for i in m.graph.initializer}
    consts.update({n.output[0]: numpy_helper.to_array(n.attribute[0].t) for n in m.graph.node if n.op_type == "Constant"})
    for n in m.graph.node:
        if n.op_type != "Reshape":
            continue
        for a in n.attribute:
            if a.name == "allowzero" and a.i == 1:
                shape = consts.get(n.input[1])
                # A computed shape comes from real tensor sizes, never 0 here; the parity run on the patched graph checks it.
                assert shape is None or 0 not in shape.tolist(), f"{n.name}: constant shape {shape} holds a 0"
                a.i = 0
    return m


def main():
    out = Path(sys.argv[1])
    out.mkdir(parents=True, exist_ok=True)
    det = TurnDetector(model_path=MODEL)
    patched = without_allowzero(FP32)
    net = convert(patched).eval()
    x = torch.zeros(1, 80, 800)
    traced = torch.jit.trace(net, x)
    ml = ct.convert(traced, inputs=[ct.TensorType(name="input_features", shape=(1, 80, 800))],
                    outputs=[ct.TensorType(name="probability")], minimum_deployment_target=ct.target.iOS17,
                    compute_precision=ct.precision.FLOAT32)
    ml.save(out / "SmartTurn.mlpackage")

    # Parity: five turn clips cut at points inside and after speech, plus 200 ms of silence.
    src = Path(__file__).parent.parent / "iphone/Bench/turns"
    turns = json.loads((src / "manifest.json").read_text())["turns"]
    sess = ort.InferenceSession(FP32)
    sess_patched = ort.InferenceSession(patched.SerializeToString())
    sess_int8 = ort.InferenceSession(MODEL)
    clips = []
    for t in (turns[4], turns[0], turns[8], turns[20], turns[15]):
        a = sf.read(src / t["file"], dtype="float32")[0]
        for cut in ((t["pauses"][0][0] if t["pauses"] else t["speech_end"] // 2), t["speech_end"]):
            clip = np.concatenate([a[:cut], np.zeros(SR // 5, np.float32)])
            det.audio = [clip]
            feats = det.features(clip[-8 * SR:], sampling_rate=SR, return_tensors="np", padding="max_length",
                                 max_length=8 * SR, truncation=True, do_normalize=True).input_features.astype(np.float32)
            p_onnx = float(sess.run(None, {"input_features": feats})[0].reshape(-1)[0])
            assert abs(float(sess_patched.run(None, {"input_features": feats})[0].reshape(-1)[0]) - p_onnx) < 1e-6
            p_int8 = float(sess_int8.run(None, {"input_features": feats})[0].reshape(-1)[0])
            p_ml = float(np.asarray(ml.predict({"input_features": feats})["probability"]).reshape(-1)[0])
            clips.append({"file": t["file"], "cut": int(cut), "prob": p_onnx, "coreml_prob": p_ml, "int8_prob": p_int8,
                          "features_head": feats[0, :, :4].round(5).tolist()})
            print(f'{t["file"]} cut {cut}: fp32 {p_onnx:.4f} coreml {p_ml:.4f} int8 {p_int8:.4f}')
    worst = max(abs(c["prob"] - c["coreml_prob"]) for c in clips)
    assert worst < 1e-3, f"Core ML differs from ONNX by {worst}"
    mel = det.features.mel_filters.astype(np.float32)  # (201, 80)
    (out / "mel_filters.f32").write_bytes(mel.tobytes())
    (out / "parity.json").write_text(json.dumps({"mel_shape": list(mel.shape), "clips": clips}, indent=1))
    print("worst difference", worst)


if __name__ == "__main__":
    main()
