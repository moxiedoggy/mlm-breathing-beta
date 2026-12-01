"""Finds the spoken lines in one of Brandon's recordings by looking for the pauses.

Prints each stretch of speech with its start, length, the pause before it, and its level.
Usage: python3 scripts/split_recording.py recordings-raw/sectionA.wav [min_pause_seconds]
"""
import math, struct, sys, wave

def load(path):
    w = wave.open(path); n = w.getnframes(); sr = w.getframerate(); ch = w.getnchannels()
    raw = struct.unpack('<%dh' % (n * ch), w.readframes(n))
    return [raw[i] / 32768 for i in range(0, len(raw), ch)], sr

def segments(d, sr, min_pause):
    fl = int(sr * 0.02)
    rms = [math.sqrt(sum(x * x for x in d[i:i + fl]) / fl) for i in range(0, len(d) - fl, fl)]
    floor = sorted(rms)[len(rms) // 10]
    thr = max(floor * 4, 10 ** (-45 / 20))
    loud = [r > thr for r in rms]
    segs = []; start = None; quiet = 0
    need = int(min_pause / 0.02)
    for i, on in enumerate(loud):
        if on:
            if start is None: start = i
            quiet = 0
        elif start is not None:
            quiet += 1
            if quiet >= need:
                segs.append((start, i - quiet + 1)); start = None; quiet = 0
    if start is not None: segs.append((start, len(loud)))
    out = []
    for a, b in segs:
        if (b - a) * 0.02 < 0.12: continue
        act = [r for r in rms[a:b] if r > thr]
        lvl = 20 * math.log10(math.sqrt(sum(r * r for r in act) / len(act)))
        out.append((a * 0.02, b * 0.02, lvl))
    return out, 20 * math.log10(max(floor, 1e-9))

if __name__ == '__main__':
    d, sr = load(sys.argv[1]); mp = float(sys.argv[2]) if len(sys.argv) > 2 else 0.9
    segs, floor = segments(d, sr, mp)
    print('%s  %.1fs  noise floor %.0f dB  %d parts' % (sys.argv[1].split('/')[-1], len(d) / sr, floor, len(segs)))
    prev = 0
    for i, (a, b, lvl) in enumerate(segs, 1):
        print('  %2d  start %6.2f  len %5.2f  pause before %4.2f  level %5.1f dB' % (i, a, b - a, a - prev, lvl)); prev = b
