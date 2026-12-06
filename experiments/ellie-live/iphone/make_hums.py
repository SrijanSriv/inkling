"""Rebuild the hum in Voice/hum-4.f32 (see `Ack` in VoiceSession.swift).

Source: Kokoro af_heart (Python) saying "Hmmm," at speed 0.6. hum-4 is
  make_hums.py <source.wav> <out.wav> 1.2 "0:205,0.6:200,0.85:214,1:242" 0.02 1.0 0.12
The earlier hum-2 and hum-3 fell at the end ("0:205,0.25:210,1:170", 0.85 s).
Arguments: <source.wav> <out.wav> <seconds> <pitch points> [breath tail fade]. Write the result's samples as
little-endian float32 at 24 kHz. Needs numpy and soundfile.
"""
import sys, numpy as np, soundfile as sf
src, out, dur, pts = sys.argv[1], sys.argv[2], float(sys.argv[3]), sys.argv[4]
breath = float(sys.argv[5]) if len(sys.argv) > 5 else 0.02
# How loud the end stays (1 = as loud as the start) and how long it fades: a hum that rises at its end must not
# fade away while it rises.
tail = float(sys.argv[6]) if len(sys.argv) > 6 else 0.75
fade = float(sys.argv[7]) if len(sys.argv) > 7 else 0.2
x, sr = sf.read(src, dtype='float32'); n = 1024; hop = 256
def per(f):
    f = f - f.mean(); ac = np.correlate(f, f, 'full')[len(f)-1:]; lo, hi = sr // 400, sr // 70
    k = lo + np.argmax(ac[lo:hi]); return ac[k] / (ac[0] + 1e-9), sr / k
frames = []
for i in range(0, len(x) - n, hop):
    f = x[i:i+n]
    if np.sqrt(np.mean(f*f)) < 0.02: continue
    v, hz = per(f)
    if v < 0.7: continue
    sp = np.abs(np.fft.rfft(f * np.hanning(n))) + 1e-7; fr = np.fft.rfftfreq(n, 1/sr)
    frames.append(((sp*fr).sum()/sp.sum(), np.log(sp), hz))
frames.sort(key=lambda t: t[0]); keep = frames[:max(2, len(frames) * 3 // 10)]   # the most closed-mouth frames
logs = np.mean([k[1] for k in keep], axis=0); base_hz = np.median([k[2] for k in keep])
# Envelope by cepstral smoothing (drops the harmonics of the source pitch), then a minimum-phase filter.
c = np.fft.irfft(logs); L = int(sr / base_hz * 0.6); lift = np.zeros_like(c); lift[0] = 1; lift[1:L] = 2
env_c = c * lift; H = np.exp(np.fft.rfft(env_c)); h = np.fft.irfft(H)[:n // 2] * np.hanning(n)[n // 2:]
T = np.array([[float(v) for v in p.split(':')] for p in pts.split(',')])
N = int(dur * sr); t = np.arange(N) / sr
f0 = np.interp(t / dur, T[:, 0], T[:, 1]) * (1 + 0.003 * np.sin(2 * np.pi * 5.2 * t))  # slight natural vibrato
rng = np.random.default_rng(3)
phase = np.cumsum(f0 / sr); src_sig = np.zeros(N)
# Rosenberg glottal pulses, one per period, with a little jitter in amplitude.
idx = np.where(np.diff(np.floor(phase)) > 0)[0]
for k, i in enumerate(idx):
    P = int(sr / f0[i]); op = int(P * 0.6); tp = int(op * 0.7)
    g = np.concatenate([0.5 * (1 - np.cos(np.pi * np.arange(tp) / tp)), np.cos(np.pi / 2 * np.arange(op - tp) / (op - tp))])
    g = np.diff(np.concatenate([[0], g]))  # flow derivative excites the tract
    a = 1 + 0.03 * rng.standard_normal(); e = min(N, i + len(g)); src_sig[i:e] += a * g[:e - i]
src_sig += breath * rng.standard_normal(N) * np.abs(src_sig).max()
y = np.convolve(src_sig, h)[:N]
env = np.ones(N); fi, fo = int(.06 * sr), int(fade * sr)
env[:fi] = np.linspace(0, 1, fi) ** 2; env[-fo:] = np.linspace(1, 0, fo) ** 1.5; env *= np.linspace(1, tail, N)
y = y * env; y *= 0.8 * np.abs(x).max() / (np.abs(y).max() + 1e-9)
sf.write(out, np.concatenate([np.zeros(int(.03 * sr)), y, np.zeros(int(.02 * sr))]).astype(np.float32), sr)
print(f"{out.split('/')[-1]}: {len(keep)} frames, base {base_hz:.0f} Hz")
