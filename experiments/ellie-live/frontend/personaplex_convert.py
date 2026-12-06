"""Converts nvidia/personaplex-7b-v1 (PyTorch, bf16) to the 4-bit MLX layout moshi_mlx loads for moshiko.

PersonaPlex is moshiko's architecture with a 16-step depformer (it also predicts the user's 8 codebooks during
training). At inference only the first 8 steps run: they produce the assistant's own audio. moshi_mlx's
`load_pytorch_weights` splits the depformer's stacked attention weights into `num_slices` (8) chunks, which is wrong
for a 16-step checkpoint, so the mapping is done here with 16 chunks and the first 8 kept.

Each tensor is quantized on its own (4 bits, group 32, as in kyutai/moshiko-mlx-q4), so the 16.7 GB file is never
fully in memory. The output must match moshiko-mlx-q4's tensor names and shapes exactly; the script checks that.
Run: .venv/bin/python personaplex_convert.py <personaplex dir> <moshiko-mlx-q4 model.q4.safetensors> <out file>
"""
import json
import struct
import sys
import time

import mlx.core as mx

PEAK = getattr(mx, "get_peak_memory", None) or mx.metal.get_peak_memory
SLICES, CHUNKS, DEP_LAYERS, BITS, GROUP = 8, 16, 6, 4, 32


def header(path: str) -> dict:
    with open(path, "rb") as f:
        n = struct.unpack("<Q", f.read(8))[0]
        h = json.loads(f.read(n))
    h.pop("__metadata__", None)
    return h


def mapping(src: dict) -> dict[str, tuple[str, int | None]]:
    """MLX name -> (PyTorch name, chunk index or None). Norm alphas are reshaped in convert()."""
    m: dict[str, tuple[str, int | None]] = {"out_norm.weight": ("out_norm.alpha", None),
                                            "text_emb.weight": ("text_emb.weight", None),
                                            "text_linear.weight": ("text_linear.weight", None)}
    for i in range(16):
        m[f"audio_embs.{i}.weight"] = (f"emb.{i}.weight", None)
    for k in src:
        if k.startswith("transformer."):
            m[k.replace(".alpha", ".weight").replace(".in_proj_weight", ".in_proj.weight")] = (k, None)
    for s in range(SLICES):
        p = f"depformer.slices.{s}"
        m[f"{p}.linear_in.weight"] = (f"depformer_in.{s}.weight", None)
        m[f"{p}.linear_out.weight"] = (f"linears.{s}.weight", None)
        m[f"{p}.emb.weight"] = ("depformer_text_emb.weight" if s == 0 else f"depformer_emb.{s - 1}.weight", None)
        for layer in range(DEP_LAYERS):
            q, d = f"{p}.transformer.layers.{layer}", f"depformer.layers.{layer}"
            m[f"{q}.norm1.weight"] = (f"{d}.norm1.alpha", None)
            m[f"{q}.norm2.weight"] = (f"{d}.norm2.alpha", None)
            m[f"{q}.gating.linear_in.weight"] = (f"{d}.gating.{s}.linear_in.weight", None)
            m[f"{q}.gating.linear_out.weight"] = (f"{d}.gating.{s}.linear_out.weight", None)
            m[f"{q}.self_attn.in_proj.weight"] = (f"{d}.self_attn.in_proj_weight", s)
            m[f"{q}.self_attn.out_proj.weight"] = (f"{d}.self_attn.out_proj.weight", s)
    return m


def convert(src_dir: str, reference: str, out: str) -> None:
    src_file = f"{src_dir}/model.safetensors"
    src_h, ref_h = header(src_file), header(reference)
    m = mapping(src_h)
    by_src: dict[str, list[tuple[str, int | None]]] = {}
    for name, (pth, chunk) in m.items():
        by_src.setdefault(pth, []).append((name, chunk))
    # CPU: no Metal command-buffer timeouts, and each source tensor is dropped as soon as its outputs exist, so
    # memory holds the 4-bit result plus one bf16 tensor at a time.
    mx.set_default_device(mx.cpu)
    t = mx.load(src_file)
    result: dict[str, mx.array] = {}
    t0 = time.monotonic()
    for i, (pth, outs) in enumerate(sorted(by_src.items())):
        w = t.pop(pth)
        parts = mx.split(w, CHUNKS) if any(c is not None for _, c in outs) else None
        for name, chunk in outs:
            x = w if chunk is None else parts[chunk]
            if pth.endswith(".alpha"):
                result[name] = x.reshape(-1).astype(mx.bfloat16)
                mx.eval(result[name])
                continue
            q, scales, biases = mx.quantize(x.astype(mx.bfloat16), group_size=GROUP, bits=BITS)
            base = name[: -len(".weight")]
            result[f"{base}.weight"], result[f"{base}.scales"], result[f"{base}.biases"] = q, scales, biases
            mx.eval(q, scales, biases)
        del w, parts
        if i % 50 == 0:
            print(f"{i}/{len(by_src)} source tensors, {time.monotonic() - t0:.0f} s, peak {PEAK() / 1e9:.1f} GB", flush=True)
    del t
    # Same names, shapes and dtypes as moshiko-mlx-q4, or the session cannot load it.
    want = {k: (tuple(v["shape"]), v["dtype"]) for k, v in ref_h.items()}
    got = {k: (tuple(v.shape), {mx.uint32: "U32", mx.bfloat16: "BF16"}.get(v.dtype, str(v.dtype))) for k, v in result.items()}
    missing, extra = sorted(set(want) - set(got)), sorted(set(got) - set(want))
    wrong = sorted(k for k in set(want) & set(got) if want[k] != got[k])
    if missing or extra or wrong:
        raise SystemExit(f"layout mismatch: missing {missing[:5]} ({len(missing)}), extra {extra[:5]} ({len(extra)}), "
                         f"wrong {[(k, want[k], got[k]) for k in wrong[:5]]} ({len(wrong)})")
    mx.save_safetensors(out, result, metadata={"source": "nvidia/personaplex-7b-v1@fdaf4090a61cb315c138a1faee287ffd6c716309",
                                               "quantization": f"{BITS} bit, group {GROUP}, depformer steps 0-7"})
    print(f"wrote {out}: {len(result)} tensors, {time.monotonic() - t0:.0f} s, peak {PEAK() / 1e9:.1f} GB")


if __name__ == "__main__":
    convert(*sys.argv[1:4])
