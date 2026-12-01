"""Builds assets/voice/sprite.m4a and voiceSprite.ts from Brandon's own recordings.

The six WAV files he recorded live in recordings-raw/ (kept off the public repo). Each
line below says which file a line is in and where it starts and ends, taken from the
transcript in recordings-raw/clip-map.md. Every line is cut out, cleaned at the edges,
set to the same loudness, and joined into ONE audio file.

Why one file: phones only let a web page start sound from a tap, and iPhones ignore
volume changes made by the page. One file started by the Start tap avoids both problems.

Run on a Mac from the project folder:  python3 scripts/build_voice.py
"""
import math, os, struct, subprocess, tempfile, wave

SR = 44100
TARGET_DB = -24.0      # Brandon's natural speaking level; every line is set to this
GAP = 1.2              # silence between lines, seconds
LEAD = 1.0             # silence at the very start of the file

# key: (file, start, end) in seconds
CLIPS = {
    'in':    ('sectionA', 1.84, 2.50),
    'out':   ('sectionA', 4.96, 5.64),
    'hold':  ('sectionA', 7.66, 8.12),
    'mid':   ('sectionA', 10.02, 11.74),
    # Brandon's line is "Get comfortable. We start after three tones." He asked to drop the
    # first sentence, so this starts after the pause between the two (2026-12-01).
    'ready': ('sectionA', 15.38, 16.88),
    'name-focused':   ('sectionB', 2.18, 3.36),
    'name-calm':      ('sectionB', 5.28, 6.42),
    'name-energized': ('sectionB', 7.94, 9.28),
    'name-recovered': ('sectionB', 11.28, 12.56),
    'name-rested':    ('sectionB', 14.84, 16.10),
    'name-custom':    ('sectionB', 17.56, 18.86),
    'len-30':     ('sectionC', 2.00, 2.94),
    'len-60':     ('sectionC', 4.80, 5.44),
    'len-180':    ('sectionC', 7.44, 8.22),
    'len-300':    ('sectionC', 10.12, 10.98),
    'len-600':    ('sectionC', 13.28, 14.12),
    'len-custom': ('sectionC', 16.00, 16.52),
    'intro-focused':   ('sectionDwav', 1.96, 17.42),
    'intro-calm':      ('sectionDwav', 20.62, 37.74),
    'intro-energized': ('sectionDwav', 39.58, 55.90),
    'intro-recovered': ('sectionDwav', 58.42, 74.70),
    'intro-rested':    ('sectionDwav', 78.14, 96.14),
    'close-focused':   ('sectionE', 3.40, 6.48),
    'close-calm':      ('sectionE', 8.46, 13.26),
    'close-energized': ('sectionE', 15.26, 18.90),
    'close-recovered': ('sectionE', 21.46, 26.08),
    'close-rested':    ('sectionE', 28.88, 30.68),
    'close-custom':    ('sectionE', 33.78, 38.74),
    'focusreps-intro': ('countingnumbersintro', 1.86, 68.80),
}

def read_wav(path):
    w = wave.open(path); n = w.getnframes(); ch = w.getnchannels()
    assert w.getframerate() == SR and w.getsampwidth() == 2, path
    raw = struct.unpack('<%dh' % (n * ch), w.readframes(n))
    return [raw[i] / 32768 for i in range(0, len(raw), ch)]

def speech_db(d):
    fl = int(SR * 0.02); sq = []
    for i in range(0, len(d) - fl, fl):
        r = sum(x * x for x in d[i:i + fl]) / fl
        if r > (10 ** (-45 / 20)) ** 2: sq.append(r)
    return 10 * math.log10(sum(sq) / len(sq)) if sq else -99

def cut(d, start, end):
    """Cut one line with room to breathe.

    The transcript times mark roughly where the words are. Soft sounds at the edges
    ("F" in Focused, "s" in minutes) are quieter than the middle of a word, so we walk
    outward from those times for as long as there is any sound above the room noise,
    then keep a little silence on each side. Cutting tight here clips words.
    """
    fl = int(SR * 0.01)
    quiet = 10 ** (-47 / 20)
    def loud(i):
        seg = d[max(0, i):i + fl]
        return bool(seg) and math.sqrt(sum(x * x for x in seg) / len(seg)) > quiet
    a = int(start * SR); b = int(end * SR)
    lo = a - int(0.30 * SR); hi = b + int(0.50 * SR)
    while a - fl >= max(0, lo) and loud(a - fl): a -= fl
    while b + fl <= min(len(d), hi) and loud(b): b += fl
    a = max(0, a - int(0.10 * SR)); b = min(len(d), b + int(0.22 * SR))
    return d[a:b]

def fade(d, sec_in=0.03, sec_out=0.09):
    n = min(int(sec_in * SR), len(d) // 2); m = min(int(sec_out * SR), len(d) // 2)
    for i in range(n): d[i] *= i / n
    for i in range(m): d[-1 - i] *= i / m
    return d

def tones():
    """Three low, soft tones, one per second."""
    out = [0.0] * int(SR * 3.0)
    for k in range(3):
        s = k * SR
        for i in range(int(SR * 0.9)):
            t = i / SR
            env = min(1.0, t / 0.06) * math.exp(-t * 3.2)
            out[s + i] += 0.14 * env * (math.sin(2 * math.pi * 196 * t) + 0.25 * math.sin(2 * math.pi * 392 * t))
    return out

def chime(times):
    """A soft bell, used to open and close a Focus Reps session."""
    out = [0.0] * int(SR * (times[-1] + 2.6))
    for start in times:
        s = int(start * SR)
        for i in range(int(SR * 2.5)):
            t = i / SR
            env = min(1.0, t / 0.01) * math.exp(-t * 2.2)
            v = math.sin(2 * math.pi * 528 * t) + 0.35 * math.sin(2 * math.pi * 1056 * t) + 0.12 * math.sin(2 * math.pi * 1584 * t)
            out[s + i] += 0.09 * env * v
    return out

def main():
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    raw = {}
    clips = {}
    for key, (name, start, end) in CLIPS.items():
        if name not in raw:
            raw[name] = read_wav(os.path.join(root, 'recordings-raw', name + '.wav'))
        d = cut(raw[name], start, end)
        gain = 10 ** ((TARGET_DB - speech_db(d)) / 20)
        clips[key] = fade([max(-1.0, min(1.0, x * gain)) for x in d])
    clips['tones'] = tones()
    clips['chime'] = chime([0.0])
    clips['chime-end'] = chime([0.0, 1.1])
    out = [0.0] * int(LEAD * SR); index = {}
    for key in sorted(clips):
        index[key] = (len(out) / SR, len(clips[key]) / SR)
        out += clips[key] + [0.0] * int(GAP * SR)
    with tempfile.TemporaryDirectory() as tmp:
        wav = os.path.join(tmp, 'sprite.wav')
        w = wave.open(wav, 'w'); w.setnchannels(1); w.setsampwidth(2); w.setframerate(SR)
        step = SR * 10
        for a in range(0, len(out), step):
            part = out[a:a + step]
            w.writeframes(struct.pack('<%dh' % len(part), *[int(x * 32767) for x in part]))
        w.close()
        os.makedirs(os.path.join(root, 'assets', 'voice'), exist_ok=True)
        subprocess.run(['afconvert', '-f', 'm4af', '-d', 'aac', '-b', '72000', wav,
                        os.path.join(root, 'assets', 'voice', 'sprite.m4a')], check=True)
    lines = ['// Generated by scripts/build_voice.py. Do not edit by hand.',
             "export const SPRITE_SRC = require('./assets/voice/sprite.m4a');",
             '// key: [start, length] in seconds within the one audio file',
             'export const SPRITE: Record<string, [number, number]> = {']
    for key in sorted(index):
        lines.append("  '%s': [%.2f, %.2f]," % (key, index[key][0], index[key][1]))
    lines.append('};')
    open(os.path.join(root, 'voiceSprite.ts'), 'w').write('\n'.join(lines) + '\n')
    print('%d clips, %.0f seconds' % (len(index), len(out) / SR))
    for key in sorted(index):
        print('  %-18s %5.2fs' % (key, index[key][1]))

main()
