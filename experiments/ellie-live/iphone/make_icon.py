"""Draws the Ellie app icon: the voice-mode orb (soft blue-white sphere with a swirl) on near-black. 1024 px, no alpha.
Run: turn/.venv/bin/python iphone/make_icon.py iphone/Voice/Assets.xcassets/AppIcon.appiconset/icon.png"""
import sys
import numpy as np
from PIL import Image, ImageFilter

N = 1024
y, x = np.mgrid[0:N, 0:N].astype(np.float32)
cx = cy = N / 2
r = np.hypot(x - cx, y - cy) / (N * 0.34)          # 1.0 at the orb's edge
ang = np.arctan2(y - cy, x - cx)

bg = np.stack([np.full((N, N), v) for v in (0.035, 0.04, 0.07)], -1)
# soft clouds of colour inside the sphere, blurred together: sky blue base, white light, deep blue and violet depths
def blob(px, py, size):
    return np.exp(-(((x - px * N) ** 2 + (y - py * N) ** 2) / (2 * (size * N) ** 2)))[..., None]
base = np.array([0.42, 0.66, 1.0]) * (1 - (y / N)[..., None] * 0.35)
orb = base
orb = orb + blob(0.40, 0.36, 0.16) * (np.array([1.0, 1.0, 1.0]) - orb) * 0.95      # light, upper left
orb = orb + blob(0.66, 0.62, 0.15) * (np.array([0.22, 0.32, 0.95]) - orb) * 0.85    # depth, lower right
orb = orb + blob(0.36, 0.70, 0.11) * (np.array([0.55, 0.92, 1.0]) - orb) * 0.7      # cyan, lower left
orb = orb + blob(0.68, 0.33, 0.10) * (np.array([0.62, 0.55, 1.0]) - orb) * 0.55     # violet, upper right
orb = np.clip(orb, 0, 1)
mask = np.clip((1.0 - r) * 18, 0, 1)[..., None]     # soft edge
img = bg * (1 - mask) + orb * mask
# outer glow
glow = np.exp(-np.clip(r - 1, 0, None) ** 2 / 0.06)[..., None] * (1 - mask) * np.array([0.35, 0.55, 1.0]) * 0.55
img = np.clip(img + glow, 0, 1)
im = Image.fromarray((img * 255).astype(np.uint8), "RGB")
inner = im.filter(ImageFilter.GaussianBlur(6))      # the orb is soft, like the animated one
im = Image.composite(inner, im, Image.fromarray((mask[..., 0] * 255).astype(np.uint8)))
im.save(sys.argv[1])
