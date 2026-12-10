import { useEffect, useRef, useState } from 'react';
import { Animated, Easing, Platform, Pressable, ScrollView, StyleSheet, Switch, Text, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import Svg, { Circle, Line, Path, Polygon, Polyline, Rect } from 'react-native-svg';
import { createAudioPlayer, preload, type AudioPlayer } from 'expo-audio';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import { useFonts } from 'expo-font';
import { Montserrat_700Bold, Montserrat_800ExtraBold } from '@expo-google-fonts/montserrat';
import { SPRITE, SPRITE_SRC } from './voiceSprite';

// Fetch the voice file as soon as the app opens so it is ready by the first tap.
Promise.resolve(preload(SPRITE_SRC)).catch(() => {});

// Soft background music. Its low level is set in the file itself (scripts/build_music.py).
const MUSIC_SRC = require('./assets/voice/music.m4a');
const MUSIC_KEY = 'breathgym.music';
const INTRO_KEY = 'breathgym.intro';

// Inside Bettermode, the page that holds this tool tells it which member is logged in and
// hands over a signed pass (a "ticket") from the MLM database's login checker. Only
// messages from the MLM+ community are accepted. The member's login itself never comes here.
const HOST_ORIGINS = ['https://app.brandonguyer.com'];
const CLOUD_URL = 'https://xycxtnvggcckvmdxzlae.supabase.co/functions/v1/breathwork';
type Member = { id: string; name: string; ticket: string };
const PASS_RENEW_MS = 6 * 60 * 60 * 1000; // renew the 12-hour pass well before it runs out
const embedded = () => Platform.OS === 'web' && typeof window !== 'undefined' && window.parent !== window;
// "I'm loaded, who is this?" Asked again whenever the pass is missing, old or refused,
// but never more than once every few seconds.
let lastAsk = 0;
const askHost = () => {
  if (!embedded() || Date.now() - lastAsk < 4000) return;
  lastAsk = Date.now();
  window.parent.postMessage({ type: 'mlm-breathwork-ready' }, '*');
};
function useHostMember() {
  const [member, setMember] = useState<Member | null>(null);
  useEffect(() => {
    if (!embedded()) return;
    let gotAt = 0;
    const onMessage = (e: MessageEvent) => {
      const d = e.data as { type?: string; id?: unknown; name?: unknown; ticket?: unknown } | null;
      if (!HOST_ORIGINS.includes(e.origin) || !d || d.type !== 'mlm-member') return;
      if (typeof d.id !== 'string' || typeof d.ticket !== 'string') return;
      gotAt = Date.now();
      setMember({ id: d.id, name: typeof d.name === 'string' ? d.name : '', ticket: d.ticket });
    };
    window.addEventListener('message', onMessage);
    askHost();
    // One unanswered question used to mean nothing saved until the page was reloaded.
    // Now it keeps asking: quickly at first, then every five minutes, and again when the
    // athlete comes back to a page that has been open for hours.
    const waits = [5, 15, 45];
    let tries = 1;
    let timer: ReturnType<typeof setTimeout>;
    const needsPass = () => !gotAt || Date.now() - gotAt > PASS_RENEW_MS;
    const check = () => {
      if (needsPass() && document.visibilityState !== 'hidden') askHost();
      const wait = needsPass() ? (waits[tries] ?? 300) : 300;
      tries += 1;
      timer = setTimeout(check, wait * 1000);
    };
    timer = setTimeout(check, waits[0] * 1000);
    const onShow = () => {
      if (document.visibilityState === 'visible' && needsPass()) askHost();
    };
    document.addEventListener('visibilitychange', onShow);
    return () => {
      window.removeEventListener('message', onMessage);
      document.removeEventListener('visibilitychange', onShow);
      clearTimeout(timer);
    };
  }, []);
  return member;
}

// Sessions waiting to be saved to the member's account. They sit on the device until the
// save goes through, so a dropped connection never loses one.
type CloudSession = { client_id: string; exercise: string; seconds: number; score: number | null; local_day: string };
type CloudState = { days?: string[]; focus?: { day: string; minutes: number; score: number | null }[] };
const OUTBOX_KEY = 'breathgym.outbox';
const SAVE_TIMEOUT_MS = 20000;
const RETRY_EVERY_MS = 60000;
const newId = () => Array.from({ length: 16 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
async function readOutbox(): Promise<CloudSession[]> {
  try {
    const raw = await AsyncStorage.getItem(OUTBOX_KEY);
    return raw ? (JSON.parse(raw) as CloudSession[]) : [];
  } catch {
    return [];
  }
}
// The waiting list is changed one step at a time, so two changes can never overwrite each other.
let outboxTurn: Promise<unknown> = Promise.resolve();
function withOutbox<T>(change: () => Promise<T>): Promise<T> {
  const run = outboxTurn.then(change, change);
  outboxTurn = run.catch(() => {});
  return run;
}
const addToOutbox = (session: CloudSession) =>
  withOutbox(async () => {
    const box = (await readOutbox()).filter((x) => x.client_id !== session.client_id);
    await AsyncStorage.setItem(OUTBOX_KEY, JSON.stringify([...box, session].slice(-100))).catch(() => {});
  });
// Sends anything waiting, and returns what the account has on record. Null means "try later".
async function sendOutbox(ticket: string): Promise<CloudState | null> {
  try {
    const box = (await readOutbox()).slice(0, 25);
    // Give up on a save that hangs (weak signal), so it can never hold up the ones behind
    // it. Whatever was not confirmed stays on the waiting list and is sent again.
    const giveUp = new AbortController();
    const timer = setTimeout(() => giveUp.abort(), SAVE_TIMEOUT_MS);
    const res = await fetch(CLOUD_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(box.length ? { action: 'sync', ticket, sessions: box } : { action: 'state', ticket }),
      signal: giveUp.signal,
    }).finally(() => clearTimeout(timer));
    if (res.status === 401) askHost(); // the pass ran out: get a new one, and the save runs again when it arrives
    if (!res.ok) return null;
    // Cross off only what was sent, exactly as it was sent. A grade added to the same
    // session while this was on its way is different, so it stays and goes out next.
    const sent = new Set(box.map((x) => JSON.stringify(x)));
    await withOutbox(async () => {
      const left = (await readOutbox()).filter((x) => !sent.has(JSON.stringify(x)));
      await AsyncStorage.setItem(OUTBOX_KEY, JSON.stringify(left)).catch(() => {});
    });
    return (await res.json()) as CloudState;
  } catch {
    return null;
  }
}
// One save at a time, in order. A Focus Reps session is saved first without a grade and
// again with it; sent side by side, the ungraded copy could land last and erase the grade.
let syncTurn: Promise<unknown> = Promise.resolve();
function cloudSync(ticket: string): Promise<CloudState | null> {
  const run = syncTurn.then(() => sendOutbox(ticket));
  syncTurn = run;
  return run;
}

// Keep the phone from locking mid-session (a locked phone stops the timer and the voice).
const stayAwake = (on: boolean) => {
  try {
    if (on) activateKeepAwakeAsync('breathwork').catch(() => {});
    else Promise.resolve(deactivateKeepAwake('breathwork')).catch(() => {});
  } catch {
    // Not every browser supports this; the session still runs.
  }
};

// Voice. Every line Brandon recorded lives in one audio file, and one player plays one
// line at a time, so two voices can never overlap. A tap is what lets a phone play it.
// Runs when the page goes out of sight: the phone locks, or the athlete switches apps or tabs.
// Phones freeze the page then, so anything that must stop has to be stopped right here.
function useOnHidden(run: () => void) {
  const latest = useRef(run);
  latest.current = run;
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof document === 'undefined') return;
    const onChange = () => {
      if (document.visibilityState === 'hidden') latest.current();
    };
    const onLeave = () => latest.current();
    document.addEventListener('visibilitychange', onChange);
    window.addEventListener('pagehide', onLeave);
    return () => {
      document.removeEventListener('visibilitychange', onChange);
      window.removeEventListener('pagehide', onLeave);
    };
  }, []);
}

function useVoice() {
  const player = useRef<AudioPlayer | null>(null);
  const watch = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  useEffect(() => {
    const p = createAudioPlayer(SPRITE_SRC);
    player.current = p;
    return () => {
      clearInterval(watch.current);
      p.remove();
      player.current = null;
    };
  }, []);
  // Plays one line. It watches where the audio actually is and stops only when the line
  // has finished, so a slow phone never chops the end off. onDone runs when it finishes.
  const say = (key: string, onDone?: () => void) => {
    const p = player.current;
    const clip = SPRITE[key];
    clearInterval(watch.current);
    if (!p || !clip) {
      onDone?.();
      return;
    }
    const [start, len] = clip;
    const from = Math.max(0, start - 0.12); // begin in the silence just before the line
    const end = start + len + 0.15; // and run a touch past it, into the silence after
    const began = Date.now();
    let retried = false;
    const finish = () => {
      clearInterval(watch.current);
      p.pause();
      onDone?.();
    };
    p.seekTo(from);
    p.play();
    watch.current = setInterval(() => {
      const at = p.currentTime;
      const waited = (Date.now() - began) / 1000;
      if (at < from - 0.5 || at > end + 0.5) {
        // The jump has not landed yet (the file may still be loading). Try once more.
        if (waited > 0.4 && !retried) {
          retried = true;
          p.seekTo(from);
        }
        if (waited > len + 5) finish();
        return;
      }
      if (at >= end || waited > len + 5) finish();
    }, 50);
  };
  const hush = () => {
    clearInterval(watch.current);
    player.current?.pause();
  };
  // All the lines sit in one audio file. If the page freezes mid-line, nothing would stop
  // the audio and it would run on into the next lines, so stop it before the freeze.
  useOnHidden(hush);
  return { say, hush };
}

// ---------------------------------------------------------------------------
// Exercises. Everything Brandon may want to change lives in this one list:
// names, taglines, colors, and the breathing pattern (seconds per step).
// ---------------------------------------------------------------------------
type Step = { label: string; seconds: number; move: 'grow' | 'shrink' | 'stay' };
type IconName = 'target' | 'wave' | 'bolt' | 'battery' | 'moon' | 'sliders' | 'repeat';
// Seconds for each part of one breath: in, hold, out, hold. 0 means that part is skipped.
type Counts = { in: number; hold1: number; out: number; hold2: number };
type Exercise = {
  id: string;
  name: string;
  tagline: string; // when to use it
  icon: IconName;
  pattern: string;
  color: string;
  steps: Step[];
  maxSeconds?: number; // longest session offered
  startSeconds?: number; // session length picked by default
  note?: string;
};

function stepsOf(c: Counts): Step[] {
  const steps: Step[] = [{ label: 'Breathe in', seconds: c.in, move: 'grow' }];
  if (c.hold1 > 0) steps.push({ label: 'Hold', seconds: c.hold1, move: 'stay' });
  steps.push({ label: 'Breathe out', seconds: c.out, move: 'shrink' });
  if (c.hold2 > 0) steps.push({ label: 'Hold', seconds: c.hold2, move: 'stay' });
  return steps;
}
function patternOf(c: Counts) {
  const parts = [`In ${c.in}`];
  if (c.hold1 > 0) parts.push(`Hold ${c.hold1}`);
  parts.push(`Out ${c.out}`);
  if (c.hold2 > 0) parts.push(`Hold ${c.hold2}`);
  return parts.join(' · ');
}
type Preset = Omit<Exercise, 'steps' | 'pattern'> & { counts: [number, number, number, number] };
const make = (p: Preset): Exercise => {
  const c: Counts = { in: p.counts[0], hold1: p.counts[1], out: p.counts[2], hold2: p.counts[3] };
  return { ...p, steps: stepsOf(c), pattern: patternOf(c) };
};

// counts = [in, hold, out, hold] in seconds, from Brandon (2026-11-26, updated 2026-11-27).
const EXERCISES: Exercise[] = [
  make({ id: 'focused', name: 'Focused', tagline: 'Lock in', icon: 'target', color: '#4DA3FF', counts: [4, 4, 4, 4] }),
  make({ id: 'calm', name: 'Calm', tagline: 'Settle your nerves', icon: 'wave', color: '#3DD6C3', counts: [4, 2, 6, 0] }),
  make({
    id: 'energized',
    name: 'Energized',
    tagline: 'Wake up',
    icon: 'bolt',
    color: '#FF8A3D',
    counts: [3, 1, 3, 0],
    note: 'Sit tall. Stop if you feel dizzy.',
  }),
  make({ id: 'recovered', name: 'Recovered', tagline: 'Reset and recharge', icon: 'battery', color: '#9B8CFF', counts: [4, 2, 7, 2] }),
  // Brandon's table has 4-7-8. The hold is shortened to 4 for young athletes; change the
  // second number to 7 for the full version.
  make({ id: 'rested', name: 'Rested', tagline: 'Wind down for sleep', icon: 'moon', color: '#F5C451', counts: [4, 4, 8, 0] }),
];

// "Pick your own": the athlete sets the count for each part of the breath.
const DEFAULT_COUNTS: Counts = { in: 4, hold1: 0, out: 6, hold2: 0 };
const CUSTOM_COLOR = '#E5484D';
function customExercise(c: Counts): Exercise {
  return {
    id: 'custom',
    name: 'Your breath',
    tagline: 'Set your breath count',
    icon: 'sliders',
    pattern: patternOf(c),
    color: CUSTOM_COLOR,
    steps: stepsOf(c),
  };
}

// Simple line icons, drawn in the tile's own color.
function Icon({ name, color, size = 22 }: { name: IconName; color: string; size?: number }) {
  const line = { stroke: color, strokeWidth: 2, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, fill: 'none' };
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24">
      {name === 'target' && (
        <>
          <Circle cx={12} cy={12} r={10} {...line} />
          <Circle cx={12} cy={12} r={6} {...line} />
          <Circle cx={12} cy={12} r={2} {...line} />
        </>
      )}
      {name === 'wave' && (
        <>
          <Path d="M2 9c2.5-4 5-4 7.5 0s5 4 7.5 0 3.5-3 5-2" {...line} />
          <Path d="M2 16c2.5-4 5-4 7.5 0s5 4 7.5 0 3.5-3 5-2" {...line} />
        </>
      )}
      {name === 'bolt' && <Polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" {...line} />}
      {name === 'battery' && (
        <>
          <Rect x={1} y={6} width={18} height={12} rx={2} ry={2} {...line} />
          <Line x1={23} y1={11} x2={23} y2={13} {...line} />
          <Line x1={5} y1={10} x2={5} y2={14} {...line} />
          <Line x1={9} y1={10} x2={9} y2={14} {...line} />
          <Line x1={13} y1={10} x2={13} y2={14} {...line} />
        </>
      )}
      {name === 'moon' && <Path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" {...line} />}
      {name === 'repeat' && (
        <>
          <Polyline points="23 4 23 10 17 10" {...line} />
          <Path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" {...line} />
        </>
      )}
      {name === 'sliders' && (
        <>
          <Line x1={4} y1={7} x2={20} y2={7} {...line} />
          <Line x1={4} y1={17} x2={20} y2={17} {...line} />
          <Circle cx={9} cy={7} r={2.5} {...line} fill={CARD} />
          <Circle cx={15} cy={17} r={2.5} {...line} fill={CARD} />
        </>
      )}
    </Svg>
  );
}

const DURATIONS = [
  { label: '1 min', seconds: 60 },
  { label: '3 min', seconds: 180 },
  { label: '5 min', seconds: 300 },
  { label: '10 min', seconds: 600 },
];
// "Custom" length: the athlete picks any whole number of minutes in this range.
const CUSTOM_MIN = 1;
const CUSTOM_MAX = 30;
const CUSTOM_START = 15;

const BG = '#070F24';
const CARD = '#101B3A';
const TEXT = '#FFFFFF';
const MUTED = '#8E9BB8';
// The choosing screens are white, like the Champion Journal and Concentration Grids.
const PAGE = '#FFFFFF';
const INK = '#0B1E3F';
const INK_MUTED = '#5B6B8C';
const FOCUS_COLOR = '#F472B6';
const SMALL = 0.68;
const ON = '#34C759'; // switch on: green
const OFF = '#E5484D'; // switch off: red

const STAGE = 300;
const RING_R = 138;
const RING_STROKE = 6;
const RING_LEN = 2 * Math.PI * RING_R;

// ---------------------------------------------------------------------------
// Streak: days in a row with at least one finished session. Saved on this
// device for the beta; the real app will save it to the member's account.
// ---------------------------------------------------------------------------
type Streak = { count: number; lastDay: string };
const STREAK_KEY = 'breathgym.streak';
const COUNTS_KEY = 'breathgym.custom';
const dayKey = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const today = () => dayKey(new Date());
const yesterday = () => {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  return dayKey(d);
};
// A streak only counts if the last session was today or yesterday.
const liveCount = (s: Streak | null) =>
  s && (s.lastDay === today() || s.lastDay === yesterday()) ? s.count : 0;
async function loadStreak(): Promise<Streak | null> {
  try {
    const raw = await AsyncStorage.getItem(STREAK_KEY);
    return raw ? (JSON.parse(raw) as Streak) : null;
  } catch {
    return null;
  }
}
// Every day with a finished session, for the calendar.
const DAYS_KEY = 'breathgym.days';
async function loadDays(): Promise<string[]> {
  let days: string[] = [];
  try {
    const raw = await AsyncStorage.getItem(DAYS_KEY);
    if (raw) days = JSON.parse(raw) as string[];
  } catch {
    // fall through to the streak below
  }
  // Streaks earned before the calendar existed still show up on it.
  const s = await loadStreak();
  if (s && s.count > 0) {
    const [y, m, d] = s.lastDay.split('-').map(Number);
    const day = new Date(y, m - 1, d);
    for (let i = 0; i < Math.min(s.count, 400); i += 1) {
      days.push(dayKey(day));
      day.setDate(day.getDate() - 1);
    }
  }
  return [...new Set(days)];
}
async function addDays(more: string[]): Promise<string[]> {
  const all = [...new Set([...(await loadDays()), ...more])].sort().slice(-800);
  await AsyncStorage.setItem(DAYS_KEY, JSON.stringify(all)).catch(() => {});
  return all;
}
async function recordSession(): Promise<Streak> {
  const prev = await loadStreak();
  let next: Streak;
  if (prev && prev.lastDay === today()) next = prev;
  else if (prev && prev.lastDay === yesterday()) next = { count: prev.count + 1, lastDay: today() };
  else next = { count: 1, lastDay: today() };
  try {
    await AsyncStorage.setItem(STREAK_KEY, JSON.stringify(next));
  } catch {
    // Saving can fail in private windows; the session still counts on screen.
  }
  return next;
}
const streakLine = (n: number) =>
  n <= 0 ? 'Start your streak today' : n === 1 ? '1 day in a row. Keep it going.' : `${n} days in a row. Keep it going.`;

// Days in a row, worked out from the days the account has on record.
function streakFromDays(days: string[]) {
  const have = new Set(days);
  const d = new Date();
  if (!have.has(dayKey(d))) d.setDate(d.getDate() - 1);
  let count = 0;
  while (have.has(dayKey(d))) {
    count += 1;
    d.setDate(d.getDate() - 1);
  }
  return count;
}

function clock(totalSeconds: number) {
  const s = Math.max(0, Math.ceil(totalSeconds));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// Home: pick how you want to feel, or set your own breath.
// ---------------------------------------------------------------------------
function Home({
  onPick,
  onCustom,
  onFocus,
  onStreak,
  streak,
  member,
}: {
  onPick: (e: Exercise) => void;
  onCustom: () => void;
  onFocus: () => void;
  onStreak: () => void;
  streak: number;
  member: Member | null;
}) {
  return (
    <ScrollView contentContainerStyle={styles.homeScroll}>
      <View style={styles.column}>
        <Text style={styles.h1}>Breathwork</Text>
        <Text style={styles.sub}>Control your breath. Control your mind.</Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${streakLine(streak)} Open calendar`}
          style={styles.streakPill}
          onPress={onStreak}
        >
          <Text style={styles.streakNum}>{streak}</Text>
          <Text style={styles.streakText}>{streakLine(streak)}</Text>
          <Text style={styles.streakGo}>›</Text>
        </Pressable>

        <Text style={styles.question}>How do you want to feel?</Text>
        <View style={styles.grid}>
          {EXERCISES.map((e) => (
            <Pressable
              key={e.id}
              accessibilityRole="button"
              style={styles.card}
              onPress={() => onPick(e)}
            >
              <View style={[styles.iconChip, { backgroundColor: e.color + '26' }]}>
                <Icon name={e.icon} color={e.color} />
              </View>
              <Text style={styles.cardName}>{e.name}</Text>
              <Text style={styles.cardTag}>{e.tagline}</Text>
            </Pressable>
          ))}
          <Pressable accessibilityRole="button" style={styles.card} onPress={onFocus}>
            <View style={[styles.iconChip, { backgroundColor: FOCUS_COLOR + '26' }]}>
              <Icon name="repeat" color={FOCUS_COLOR} />
            </View>
            <Text style={styles.cardName}>Focus Reps</Text>
            <Text style={styles.cardTag}>Train your attention</Text>
          </Pressable>
        </View>

        <Pressable accessibilityRole="button" style={styles.wideCard} onPress={onCustom}>
          <View style={[styles.iconChip, { backgroundColor: CUSTOM_COLOR + '26', marginBottom: 0 }]}>
            <Icon name="sliders" color={CUSTOM_COLOR} />
          </View>
          <View style={{ flex: 1 }}>
            <Text style={styles.cardName}>Pick your own</Text>
            <Text style={styles.cardTag}>Set your breath count</Text>
          </View>
          <Text style={styles.wideGo}>›</Text>
        </Pressable>

      </View>
    </ScrollView>
  );
}

// ---------------------------------------------------------------------------
// Pick your own: set the seconds for each part of the breath.
// ---------------------------------------------------------------------------
// Breathing in and out can go up to 12 seconds; holds stay capped at 10.
const COUNT_ROWS: { key: keyof Counts; label: string; min: number; max: number }[] = [
  { key: 'in', label: 'Breathe in', min: 2, max: 12 },
  { key: 'hold1', label: 'Hold', min: 0, max: 10 },
  { key: 'out', label: 'Breathe out', min: 2, max: 12 },
  { key: 'hold2', label: 'Hold', min: 0, max: 10 },
];
const BAR_PARTS: { key: keyof Counts; color: string }[] = [
  { key: 'in', color: '#4DA3FF' },
  { key: 'hold1', color: '#D9A441' },
  { key: 'out', color: '#3DBE9B' },
  { key: 'hold2', color: '#8E9BB8' },
];

function CustomSetup({
  counts,
  onChange,
  onBack,
  onStart,
}: {
  counts: Counts;
  onChange: (c: Counts) => void;
  onBack: () => void;
  onStart: () => void;
}) {
  return (
    <ScrollView contentContainerStyle={styles.session}>
      <View style={styles.column}>
        <View style={styles.topBar}>
          <Pressable accessibilityRole="button" accessibilityLabel="Back" style={styles.back} onPress={onBack}>
            <Text style={styles.backText}>‹</Text>
          </Pressable>
          <Text style={[styles.topTitle, styles.onPage]}>Pick your own</Text>
          <View style={{ width: 44 }} />
        </View>

        <Text style={[styles.setupHelp, styles.onPageMuted]}>Set the seconds for each part of your breath.</Text>

        {COUNT_ROWS.map((row) => {
          const value = counts[row.key];
          const set = (v: number) => onChange({ ...counts, [row.key]: v });
          return (
            <View key={row.key} style={styles.countRow}>
              <Text style={styles.countLabel}>{row.label}</Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Less ${row.label}`}
                disabled={value <= row.min}
                style={[styles.stepBtn, value <= row.min && styles.stepBtnOff]}
                onPress={() => set(value - 1)}
              >
                <Text style={styles.stepBtnText}>−</Text>
              </Pressable>
              <Text style={styles.countValue}>{value === 0 ? 'Off' : value}</Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`More ${row.label}`}
                disabled={value >= row.max}
                style={[styles.stepBtn, value >= row.max && styles.stepBtnOff]}
                onPress={() => set(value + 1)}
              >
                <Text style={styles.stepBtnText}>+</Text>
              </Pressable>
            </View>
          );
        })}

        <View style={styles.bar}>
          {BAR_PARTS.filter((part) => counts[part.key] > 0).map((part) => (
            <View key={part.key} style={[styles.barPart, { flex: counts[part.key], backgroundColor: part.color }]}>
              <Text style={styles.barText}>{counts[part.key]}s</Text>
            </View>
          ))}
        </View>
        <View style={styles.summary}>
          <View>
            <Text style={[styles.summaryLabel, styles.onPageMuted]}>Your pattern</Text>
            <Text style={[styles.summaryValue, styles.onPage]}>
              {counts.in}-{counts.hold1}-{counts.out}-{counts.hold2}
            </Text>
          </View>
          <View style={{ alignItems: 'flex-end' }}>
            <Text style={[styles.summaryLabel, styles.onPageMuted]}>One breath</Text>
            <Text style={[styles.summaryValue, styles.onPage]}>{counts.in + counts.hold1 + counts.out + counts.hold2}s</Text>
          </View>
        </View>

        <Text style={[styles.note, styles.onPageMuted]}>Keep it comfortable. Stop if you feel dizzy.</Text>

        <Pressable
          accessibilityRole="button"
          style={[styles.button, { backgroundColor: CUSTOM_COLOR }]}
          onPress={onStart}
        >
          <Text style={styles.buttonText}>Continue</Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}

// ---------------------------------------------------------------------------
// Session: the breathing circle.
// ---------------------------------------------------------------------------
function Session({
  exercise,
  onBack,
  streak,
  onComplete,
}: {
  exercise: Exercise;
  onBack: () => void;
  streak: number;
  onComplete: (exercise: string, seconds: number) => void;
}) {
  const [duration, setDuration] = useState(exercise.startSeconds ?? 60);
  const [status, setStatus] = useState<'ready' | 'prep' | 'running' | 'done'>('ready');
  const [elapsed, setElapsed] = useState(0);
  const maxSeconds = exercise.maxSeconds ?? CUSTOM_MAX * 60;
  const [customOn, setCustomOn] = useState(false);
  const [customMin, setCustomMin] = useState(CUSTOM_START);
  const pickCustom = (minutes: number) => {
    setCustomOn(true);
    setCustomMin(minutes);
    setDuration(minutes * 60);
    if (status === 'done') setStatus('ready');
  };
  const startedAt = useRef(0);
  const lastStep = useRef(-1);
  const size = useRef(new Animated.Value(SMALL)).current;

  // Brandon's voice, and whether his longer intro plays before the first breath.
  const [voiceOn, setVoiceOn] = useState(true);
  const [introOn, setIntroOn] = useState(true);
  const voice = useVoice();
  const say = (key: string) => {
    if (voiceOn) voice.say(key);
  };
  const hush = voice.hush;
  const saidMid = useRef(false);
  // The opening sequence: name, length, intro, "get comfortable", then three tones.
  // Each line waits for the one before it to finish, plus a calm pause.
  const runId = useRef(0);
  const prepTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [tonesStart, setTonesStart] = useState(0);
  const [now, setNow] = useState(0);
  useEffect(() => () => clearTimeout(prepTimer.current), []);
  useEffect(() => {
    AsyncStorage.getItem(INTRO_KEY)
      .then((v) => v === 'off' && setIntroOn(false))
      .catch(() => {});
  }, []);
  const toggleIntro = () => {
    const next = !introOn;
    setIntroOn(next);
    AsyncStorage.setItem(INTRO_KEY, next ? 'on' : 'off').catch(() => {});
  };
  // Background music: off unless the athlete turns it on. It has its own player so it
  // can run under the voice, and it starts from a tap like the voice does.
  const [musicOn, setMusicOn] = useState(false);
  const music = useRef<AudioPlayer | null>(null);
  const musicStop = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    AsyncStorage.getItem(MUSIC_KEY)
      .then((v) => v === 'on' && setMusicOn(true))
      .catch(() => {});
    return () => {
      clearTimeout(musicStop.current);
      clearInterval(musicWatch.current);
      music.current?.remove();
      music.current = null;
    };
  }, []);
  // The music file is 6 minutes long and sessions can run longer. Phones do not always
  // repeat it on their own, so this checks once a second and starts it again when it has
  // reached the end or gone quiet. The file fades out and in, so the restart is gentle.
  const musicWatch = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const endMusic = () => {
    clearInterval(musicWatch.current);
    music.current?.pause();
  };
  const playMusic = () => {
    clearTimeout(musicStop.current);
    clearInterval(musicWatch.current);
    if (!music.current) {
      music.current = createAudioPlayer(MUSIC_SRC);
      music.current.loop = true;
    }
    music.current.seekTo(0);
    music.current.play();
    let lastAt = -1;
    let stuck = 0;
    musicWatch.current = setInterval(() => {
      const p = music.current;
      if (!p) return;
      const at = p.currentTime;
      const len = p.duration;
      stuck = at === lastAt ? stuck + 1 : 0;
      lastAt = at;
      if ((len > 1 && at >= len - 0.3) || stuck >= 3) {
        stuck = 0;
        lastAt = -1;
        p.seekTo(0);
        p.play();
      }
    }, 1000);
  };
  const stopMusic = (afterMs = 0) => {
    clearTimeout(musicStop.current);
    if (afterMs > 0) musicStop.current = setTimeout(endMusic, afterMs);
    else endMusic();
  };
  const toggleMusic = () => {
    const next = !musicOn;
    setMusicOn(next);
    AsyncStorage.setItem(MUSIC_KEY, next ? 'on' : 'off').catch(() => {});
    if (status === 'running' || status === 'prep') {
      if (next) playMusic();
      else stopMusic();
    }
  };

  const closeKey = `close-${exercise.id}`;

  const cycle = exercise.steps.reduce((sum, s) => sum + s.seconds, 0);

  // Where are we in the pattern right now?
  let stepIndex = 0;
  let stepLeft = exercise.steps[0].seconds;
  {
    let pos = Math.max(0, elapsed) % cycle;
    for (let i = 0; i < exercise.steps.length; i++) {
      if (pos < exercise.steps[i].seconds) {
        stepIndex = i;
        stepLeft = exercise.steps[i].seconds - pos;
        break;
      }
      pos -= exercise.steps[i].seconds;
    }
  }
  const step = exercise.steps[stepIndex];
  const gettingReady = status === 'prep';
  const active = status === 'prep' || status === 'running';
  const tonesLen = SPRITE.tones[1];
  const toneCount =
    gettingReady && tonesStart > 0 && now - tonesStart < tonesLen * 1000
      ? Math.max(1, Math.ceil(tonesLen - (now - tonesStart) / 1000))
      : 0;
  // Tick while getting ready, so the 3-2-1 on screen follows the tones.
  useEffect(() => {
    if (status !== 'prep') return;
    const timer = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(timer);
  }, [status]);

  // The clock runs off real time, so it stays accurate even if the browser slows timers.
  useEffect(() => {
    if (status !== 'running') return;
    const timer = setInterval(() => {
      const t = (Date.now() - startedAt.current) / 1000;
      if (t >= duration) {
        setElapsed(duration);
        setStatus('done');
      } else {
        setElapsed(t);
      }
    }, 100);
    return () => clearInterval(timer);
  }, [status, duration]);

  // Grow or shrink the circle, and speak the cue, each time a new step begins.
  useEffect(() => {
    if (status !== 'running' || gettingReady) return;
    if (lastStep.current === stepIndex) return;
    lastStep.current = stepIndex;
    // Skip the cue when it would not finish before the step or the session ends.
    if (duration - elapsed > 2 && step.seconds >= 2) {
      if (!saidMid.current && elapsed >= duration / 2 && step.move !== 'stay' && step.seconds >= 3) {
        saidMid.current = true;
        say('mid');
      } else {
        say(step.move === 'grow' ? 'in' : step.move === 'shrink' ? 'out' : 'hold');
      }
    }
    if (step.move === 'stay') return;
    Animated.timing(size, {
      toValue: step.move === 'grow' ? 1 : SMALL,
      duration: stepLeft * 1000,
      easing: Easing.inOut(Easing.ease),
      useNativeDriver: false,
    }).start();
  }, [status, stepIndex, gettingReady]);

  const rest = (to: number = SMALL) => {
    size.stopAnimation();
    Animated.timing(size, { toValue: to, duration: 500, useNativeDriver: false }).start();
  };

  useEffect(() => {
    if (status === 'done') {
      rest(1); // full-size circle so the finish text fits inside it
      // Keep the screen awake until his closing line has finished, so the phone cannot lock
      // in the middle of it.
      const run = runId.current;
      const closeLen = voiceOn && SPRITE[closeKey] ? SPRITE[closeKey][1] : 0;
      say(closeKey);
      stopMusic(6000); // let the music carry through the closing line
      setTimeout(() => {
        if (run === runId.current) stayAwake(false);
      }, (closeLen + 1.5) * 1000);
      onComplete(exercise.id, duration);
    }
  }, [status]);

  const beginBreathing = () => {
    startedAt.current = Date.now();
    lastStep.current = -1;
    saidMid.current = false;
    setElapsed(0);
    setStatus('running');
  };

  const start = () => {
    const run = ++runId.current;
    clearTimeout(prepTimer.current);
    setTonesStart(0);
    setElapsed(0);
    rest(); // back to the small circle before the first breath in
    if (musicOn) playMusic();
    stayAwake(true);
    if (!voiceOn) {
      beginBreathing();
      return;
    }
    // With his intro on, the intro itself opens the session ("For focused breathwork...").
    // With it off, or where there is no intro (Pick your own), the short name and length
    // lines open it. Either way it ends with "We start after three tones" and the tones.
    const intro = `intro-${exercise.id}`;
    const opening =
      introOn && SPRITE[intro] ? [intro] : [`name-${exercise.id}`, customOn ? 'len-custom' : `len-${duration}`];
    const queue = [...opening, 'ready', 'tones'].filter((k) => SPRITE[k]);
    // A calm pause after each line, so short lines never run into each other.
    const pauseAfter = (clip: string) =>
      clip.startsWith('name-') ? 0.7 : clip.startsWith('len-') ? 1.2 : clip.startsWith('intro-') ? 1.0 : clip === 'ready' ? 0.9 : 0.6;
    const playFrom = (i: number) => {
      if (run !== runId.current) return; // stopped, or started again
      const clip = queue[i];
      if (clip === 'tones') setTonesStart(Date.now());
      voice.say(clip, () => {
        if (run !== runId.current) return;
        prepTimer.current = setTimeout(() => {
          if (run !== runId.current) return;
          if (i + 1 < queue.length) playFrom(i + 1);
          else beginBreathing();
        }, pauseAfter(clip) * 1000);
      });
    };
    setStatus('prep');
    playFrom(0); // the first line plays inside the tap, which is what unlocks sound on phones
  };

  const stop = () => {
    runId.current += 1;
    clearTimeout(prepTimer.current);
    setStatus('ready');
    setElapsed(0);
    hush();
    stopMusic();
    stayAwake(false);
    rest();
  };

  // Screen locked or app switched: stop everything. A session never carries on, and no
  // sound keeps playing, while the athlete is not looking at it.
  useOnHidden(() => {
    if (active) stop();
    else {
      hush();
      stopMusic();
      stayAwake(false);
    }
  });

  const progress = status === 'ready' ? 0 : Math.max(0, Math.min(1, elapsed / duration));
  const angle = progress * 2 * Math.PI - Math.PI / 2;
  const breaths = Math.floor(Math.max(0, elapsed) / cycle);

  return (
    <ScrollView contentContainerStyle={styles.session}>
      <View style={styles.column}>
        <View style={styles.topBar}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Back"
            style={styles.back}
            onPress={() => {
              runId.current += 1;
              clearTimeout(prepTimer.current);
              hush();
              stopMusic();
              stayAwake(false);
              onBack();
            }}
          >
            <Text style={styles.backText}>‹</Text>
          </Pressable>
          <Text style={styles.topTitle}>{exercise.name}</Text>
          <View style={{ width: 44 }} />
        </View>

        <Text style={styles.timeLabel}>{status === 'done' ? 'Session complete' : 'Time left'}</Text>
        <Text style={styles.time}>{clock(duration - (status === 'ready' ? 0 : Math.max(0, elapsed)))}</Text>

        <View style={styles.stage}>
          <Svg width={STAGE} height={STAGE} style={StyleSheet.absoluteFill}>
            <Circle
              cx={STAGE / 2}
              cy={STAGE / 2}
              r={RING_R}
              stroke="#1C2A52"
              strokeWidth={RING_STROKE}
              fill="none"
            />
            <Circle
              cx={STAGE / 2}
              cy={STAGE / 2}
              r={RING_R}
              stroke={exercise.color}
              strokeWidth={RING_STROKE}
              strokeLinecap="round"
              fill="none"
              strokeDasharray={`${RING_LEN} ${RING_LEN}`}
              strokeDashoffset={RING_LEN * (1 - progress)}
              transform={`rotate(-90 ${STAGE / 2} ${STAGE / 2})`}
            />
            {status === 'running' && !gettingReady && (
              <Circle
                cx={STAGE / 2 + RING_R * Math.cos(angle)}
                cy={STAGE / 2 + RING_R * Math.sin(angle)}
                r={9}
                fill={TEXT}
                stroke={exercise.color}
                strokeWidth={4}
              />
            )}
          </Svg>
          <Animated.View
            style={[
              styles.circle,
              { backgroundColor: exercise.color, transform: [{ scale: size }] },
            ]}
          />
          <View style={styles.center}>
            {status === 'ready' && <Text style={styles.stepLabel}>READY</Text>}
            {gettingReady && toneCount === 0 && <Text style={styles.stepLabel}>GET READY</Text>}
            {toneCount > 0 && <Text style={styles.count}>{toneCount}</Text>}
            {status === 'running' && !gettingReady && (
              <>
                <Text style={styles.stepLabel}>{step.label.toUpperCase()}</Text>
                <Text style={styles.count}>{Math.ceil(stepLeft)}</Text>
              </>
            )}
            {status === 'done' && (
              <>
                <Text style={styles.stepLabel}>Nice work</Text>
                <Text style={styles.doneSub}>{breaths} {breaths === 1 ? 'breath' : 'breaths'}</Text>
                {streak > 0 && (
                  <Text style={styles.doneStreak}>
                    {streak === 1 ? 'Day 1 of your streak' : `Congrats, ${streak} days in a row`}
                  </Text>
                )}
              </>
            )}
          </View>
        </View>

        <Text style={styles.pattern}>{exercise.pattern}</Text>
        {exercise.note && <Text style={styles.note}>{exercise.note}</Text>}

        {!active && (
          <View style={styles.chips}>
            {DURATIONS.filter((d) => d.seconds <= maxSeconds).map((d) => {
              const on = !customOn && d.seconds === duration;
              return (
                <Pressable
                  key={d.seconds}
                  accessibilityRole="button"
                  accessibilityState={{ selected: on }}
                  style={[styles.chip, on && { borderColor: exercise.color, backgroundColor: CARD }]}
                  onPress={() => {
                    setCustomOn(false);
                    setDuration(d.seconds);
                    if (status === 'done') setStatus('ready');
                  }}
                >
                  <Text style={[styles.chipText, on && { color: TEXT }]}>{d.label}</Text>
                </Pressable>
              );
            })}
            {maxSeconds >= CUSTOM_MAX * 60 && (
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: customOn }}
                style={[styles.chip, customOn && { borderColor: exercise.color, backgroundColor: CARD }]}
                onPress={() => pickCustom(customMin)}
              >
                <Text style={[styles.chipText, customOn && { color: TEXT }]}>Custom</Text>
              </Pressable>
            )}
          </View>
        )}
        {!active && customOn && (
          <View style={styles.lengthRow}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Fewer minutes"
              disabled={customMin <= CUSTOM_MIN}
              style={[styles.stepBtn, customMin <= CUSTOM_MIN && styles.stepBtnOff]}
              onPress={() => pickCustom(customMin - 1)}
            >
              <Text style={styles.stepBtnText}>−</Text>
            </Pressable>
            <Text style={styles.lengthValue}>{customMin} min</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="More minutes"
              disabled={customMin >= CUSTOM_MAX}
              style={[styles.stepBtn, customMin >= CUSTOM_MAX && styles.stepBtnOff]}
              onPress={() => pickCustom(customMin + 1)}
            >
              <Text style={styles.stepBtnText}>+</Text>
            </Pressable>
          </View>
        )}

        <Pressable
          accessibilityRole="button"
          style={[styles.button, { backgroundColor: active ? '#2A3760' : exercise.color }]}
          onPress={active ? stop : start}
        >
          <Text style={styles.buttonText}>
            {active ? 'STOP' : status === 'done' ? 'REPEAT' : 'START'}
          </Text>
        </Pressable>

        <View style={styles.toggles}>
          <View style={styles.toggleRow}>
            <Text style={styles.toggleLabel}>Brandon's voice</Text>
            <Text style={[styles.toggleState, { color: voiceOn ? ON : OFF }]}>{voiceOn ? 'On' : 'Off'}</Text>
            <Switch
              accessibilityLabel="Brandon's voice"
              value={voiceOn}
              disabled={active}
              onValueChange={setVoiceOn}
              trackColor={{ false: OFF, true: ON }}
              ios_backgroundColor={OFF}
              thumbColor={TEXT}
              {...({ activeThumbColor: TEXT } as object)}
            />
          </View>
          <View style={[styles.toggleRow, !voiceOn && { opacity: 0.45 }]}>
            <Text style={styles.toggleLabel}>Intro</Text>
            <Text style={[styles.toggleState, { color: introOn ? ON : OFF }]}>{introOn ? 'On' : 'Off'}</Text>
            <Switch
              accessibilityLabel="Intro"
              value={introOn}
              disabled={active || !voiceOn}
              onValueChange={toggleIntro}
              trackColor={{ false: OFF, true: ON }}
              ios_backgroundColor={OFF}
              thumbColor={TEXT}
              {...({ activeThumbColor: TEXT } as object)}
            />
          </View>
          <View style={styles.toggleRow}>
            <Text style={styles.toggleLabel}>Background music</Text>
            <Text style={[styles.toggleState, { color: musicOn ? ON : OFF }]}>{musicOn ? 'On' : 'Off'}</Text>
            <Switch
              accessibilityLabel="Background music"
              value={musicOn}
              onValueChange={toggleMusic}
              trackColor={{ false: OFF, true: ON }}
              ios_backgroundColor={OFF}
              thumbColor={TEXT}
              {...({ activeThumbColor: TEXT } as object)}
            />
          </View>
        </View>
      </View>
    </ScrollView>
  );
}

// ---------------------------------------------------------------------------
// Focus Reps: Brandon's counting-numbers exercise. Eyes closed, count in your head, and
// every time your mind wanders, bring it back. No music and no voice once it starts.
// ---------------------------------------------------------------------------
type FocusEntry = { day: string; minutes: number; score: number | null };
const FOCUS_LOG_KEY = 'breathgym.focus.log';
const FOCUS_INTRO_KEY = 'breathgym.focus.intro';
const FOCUS_LENGTHS = [1, 3, 5, 10];
const GRADES = [1, 2, 3, 4, 5, 6, 8, 9, 10]; // Brandon's rule: no 7s
async function loadFocusLog(): Promise<FocusEntry[]> {
  try {
    const raw = await AsyncStorage.getItem(FOCUS_LOG_KEY);
    return raw ? (JSON.parse(raw) as FocusEntry[]) : [];
  } catch {
    return [];
  }
}
const saveFocusLog = (log: FocusEntry[]) =>
  AsyncStorage.setItem(FOCUS_LOG_KEY, JSON.stringify(log.slice(-400))).catch(() => {});

function FocusReps({
  onBack,
  onComplete,
  onGrade,
  logVersion,
}: {
  onBack: () => void;
  onComplete: (exercise: string, seconds: number, clientId: string) => void;
  onGrade: (clientId: string, seconds: number, score: number) => void;
  logVersion: number; // goes up when the account sends a newer history
}) {
  const sessionId = useRef('');
  const [minutes, setMinutes] = useState(3);
  const [customOn, setCustomOn] = useState(false);
  const [customMin, setCustomMin] = useState(CUSTOM_START);
  const pickCustom = (m: number) => {
    setCustomOn(true);
    setCustomMin(m);
    setMinutes(m);
  };
  const [introOn, setIntroOn] = useState(true);
  const [status, setStatus] = useState<'ready' | 'intro' | 'running' | 'grade' | 'done'>('ready');
  const [left, setLeft] = useState(0);
  const [log, setLog] = useState<FocusEntry[]>([]);
  const [score, setScore] = useState<number | null>(null);
  const endsAt = useRef(0);
  const runId = useRef(0);
  const voice = useVoice();

  // Pick up the history on the start screen only. A newer history from the account can
  // arrive at any moment, including the second a session ends, and it must never
  // interrupt a running session or the grade screen.
  useEffect(() => {
    if (status === 'ready') loadFocusLog().then(setLog);
  }, [status, logVersion]);
  useEffect(() => {
    AsyncStorage.getItem(FOCUS_INTRO_KEY)
      .then((v) => v === 'off' && setIntroOn(false))
      .catch(() => {});
  }, []);
  const toggleIntro = () => {
    const next = !introOn;
    setIntroOn(next);
    AsyncStorage.setItem(FOCUS_INTRO_KEY, next ? 'on' : 'off').catch(() => {});
  };

  // A soft chime opens the session, then it is silent until the closing chime.
  const begin = () => {
    runId.current += 1;
    voice.say('chime');
    endsAt.current = Date.now() + minutes * 60 * 1000;
    setLeft(minutes * 60);
    setStatus('running');
  };
  const start = () => {
    stayAwake(true);
    setScore(null);
    if (introOn) {
      const run = ++runId.current;
      // Played inside the tap, which unlocks sound on phones. The session begins a moment
      // after his last word, however long the audio really takes.
      voice.say('focusreps-intro', () => {
        setTimeout(() => {
          if (run === runId.current) begin();
        }, 900);
      });
      endsAt.current = Date.now() + (SPRITE['focusreps-intro'][1] + 0.9) * 1000;
      setLeft(SPRITE['focusreps-intro'][1]);
      setStatus('intro');
    } else {
      begin();
    }
  };
  const stop = () => {
    runId.current += 1;
    voice.hush();
    stayAwake(false);
    setStatus('ready');
  };

  useEffect(() => {
    if (status !== 'intro' && status !== 'running') return;
    const timer = setInterval(() => {
      const remaining = (endsAt.current - Date.now()) / 1000;
      if (remaining > 0) {
        setLeft(remaining);
      } else if (status === 'intro') {
        setLeft(0); // the intro's own ending starts the session
      } else {
        clearInterval(timer); // the session is recorded exactly once
        voice.say('chime-end');
        stayAwake(false);
        const next = [...log, { day: today(), minutes, score: null }];
        setLog(next);
        saveFocusLog(next);
        sessionId.current = newId();
        onComplete('focusreps', minutes * 60, sessionId.current);
        setStatus('grade');
      }
    }, 200);
    return () => clearInterval(timer);
  }, [status, minutes, log]);

  const grade = (value: number | null) => {
    if (value !== null && log.length) {
      const next = [...log.slice(0, -1), { ...log[log.length - 1], score: value }];
      setLog(next);
      saveFocusLog(next);
      onGrade(sessionId.current, minutes * 60, value);
    }
    setScore(value);
    setStatus('done');
  };

  // Leaving during his intro stops it. The silent timer itself is left alone.
  useOnHidden(() => {
    if (status === 'intro') stop();
  });

  const totalMinutes = log.reduce((sum, e) => sum + e.minutes, 0);
  const lastScore = [...log].reverse().find((e) => e.score !== null)?.score ?? null;

  return (
    <ScrollView contentContainerStyle={styles.session}>
      <View style={styles.column}>
        <View style={styles.topBar}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Back"
            style={styles.back}
            onPress={() => {
              runId.current += 1;
              voice.hush();
              stayAwake(false);
              onBack();
            }}
          >
            <Text style={styles.backText}>‹</Text>
          </Pressable>
          <Text style={styles.topTitle}>Focus Reps</Text>
          <View style={{ width: 44 }} />
        </View>

        {status === 'ready' && (
          <>
            <Text style={styles.focusHead}>Counting Numbers Meditation</Text>
            <Text style={styles.focusHow}>
              <Text style={{ fontWeight: '800' }}>The Drill: </Text>
              Close your eyes and count up slowly from 1, visualizing each number. When your mind wanders,
              notice it and return to your number. Every return is a mental rep.
            </Text>
            {log.length > 0 && (
              <Text style={styles.focusStats}>
                Total focus time: {totalMinutes} min · Sessions: {log.length}
                {lastScore !== null ? ` · Last grade: ${lastScore}` : ''}
              </Text>
            )}
            <View style={styles.chips}>
              {FOCUS_LENGTHS.map((m) => {
                const on = !customOn && m === minutes;
                return (
                  <Pressable
                    key={m}
                    accessibilityRole="button"
                    accessibilityState={{ selected: on }}
                    style={[styles.chip, on && { borderColor: FOCUS_COLOR, backgroundColor: CARD }]}
                    onPress={() => {
                      setCustomOn(false);
                      setMinutes(m);
                    }}
                  >
                    <Text style={[styles.chipText, on && { color: TEXT }]}>{m} min</Text>
                  </Pressable>
                );
              })}
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: customOn }}
                style={[styles.chip, customOn && { borderColor: FOCUS_COLOR, backgroundColor: CARD }]}
                onPress={() => pickCustom(customMin)}
              >
                <Text style={[styles.chipText, customOn && { color: TEXT }]}>Custom</Text>
              </Pressable>
            </View>
            {customOn && (
              <View style={styles.lengthRow}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Fewer minutes"
                  disabled={customMin <= CUSTOM_MIN}
                  style={[styles.stepBtn, customMin <= CUSTOM_MIN && styles.stepBtnOff]}
                  onPress={() => pickCustom(customMin - 1)}
                >
                  <Text style={styles.stepBtnText}>−</Text>
                </Pressable>
                <Text style={styles.lengthValue}>{customMin} min</Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="More minutes"
                  disabled={customMin >= CUSTOM_MAX}
                  style={[styles.stepBtn, customMin >= CUSTOM_MAX && styles.stepBtnOff]}
                  onPress={() => pickCustom(customMin + 1)}
                >
                  <Text style={styles.stepBtnText}>+</Text>
                </Pressable>
              </View>
            )}
            <Pressable accessibilityRole="button" style={[styles.button, { backgroundColor: FOCUS_COLOR }]} onPress={start}>
              <Text style={styles.buttonText}>START</Text>
            </Pressable>
            <View style={styles.toggles}>
              <View style={styles.toggleRow}>
                <Text style={styles.toggleLabel}>Brandon's intro</Text>
                <Text style={[styles.toggleState, { color: introOn ? ON : OFF }]}>{introOn ? 'On' : 'Off'}</Text>
                <Switch
                  accessibilityLabel="Brandon's intro"
                  value={introOn}
                  onValueChange={toggleIntro}
                  trackColor={{ false: OFF, true: ON }}
                  ios_backgroundColor={OFF}
                  thumbColor={TEXT}
                  {...({ activeThumbColor: TEXT } as object)}
                />
              </View>
            </View>
            <Text style={styles.focusFoot}>No music. No distractions. Just you and your mind.</Text>
          </>
        )}

        {status === 'intro' && (
          <>
            <Text style={styles.timeLabel}>Listen to Brandon</Text>
            <Text style={styles.focusClock}>{clock(left)}</Text>
            <Text style={styles.focusSub}>Your session starts on the chime.</Text>
            <Pressable accessibilityRole="button" style={[styles.button, { backgroundColor: FOCUS_COLOR }]} onPress={begin}>
              <Text style={styles.buttonText}>Skip intro</Text>
            </Pressable>
            <Pressable accessibilityRole="button" style={styles.textBtn} onPress={stop}>
              <Text style={styles.textBtnText}>Stop</Text>
            </Pressable>
          </>
        )}

        {status === 'running' && (
          <>
            <Text style={styles.timeLabel}>Time left</Text>
            <Text style={styles.focusClock}>{clock(left)}</Text>
            <Text style={styles.focusMantra}>Notice. Return. Repeat.</Text>
            <Text style={styles.focusSub}>Eyes closed. A chime will tell you when you're done.</Text>
            <Pressable accessibilityRole="button" style={[styles.button, { backgroundColor: '#2A3760' }]} onPress={stop}>
              <Text style={styles.buttonText}>STOP</Text>
            </Pressable>
          </>
        )}

        {status === 'grade' && (
          <>
            <Text style={styles.focusHead}>Grade your focus</Text>
            <Text style={styles.focusHow}>
              How well did you manage your attention and bring it back when it wandered?
            </Text>
            <View style={styles.grades}>
              {GRADES.map((g) => (
                <Pressable
                  key={g}
                  accessibilityRole="button"
                  accessibilityLabel={`Grade ${g}`}
                  style={styles.gradeBtn}
                  onPress={() => grade(g)}
                >
                  <Text style={styles.gradeText}>{g}</Text>
                </Pressable>
              ))}
            </View>
            <Text style={styles.focusFoot}>
              {'1 to 3: I struggled to notice and return.\n4 to 6: I noticed and returned some of the time.\n8 to 9: I noticed and returned most of the time.\n10: I managed my attention really well.\nThere is no 7.'}
            </Text>
            <Pressable accessibilityRole="button" style={styles.textBtn} onPress={() => grade(null)}>
              <Text style={styles.textBtnText}>Skip</Text>
            </Pressable>
          </>
        )}

        {status === 'done' && (
          <>
            <Text style={styles.focusHead}>Nice work</Text>
            <Text style={styles.focusSub}>
              {score !== null ? `You graded this session ${score}. ` : ''}
              {`That was ${minutes} ${minutes === 1 ? 'minute' : 'minutes'} of focus training.`}
            </Text>
            <Text style={styles.focusStats}>
              Total focus time: {totalMinutes} min · Sessions: {log.length}
            </Text>
            <Pressable
              accessibilityRole="button"
              style={[styles.button, { backgroundColor: FOCUS_COLOR }]}
              onPress={() => setStatus('ready')}
            >
              <Text style={styles.buttonText}>REPEAT</Text>
            </Pressable>
            <Pressable accessibilityRole="button" style={styles.textBtn} onPress={onBack}>
              <Text style={styles.textBtnText}>Done</Text>
            </Pressable>
          </>
        )}
      </View>
    </ScrollView>
  );
}

// ---------------------------------------------------------------------------
// Calendar: tap the streak to see which days you practiced.
// ---------------------------------------------------------------------------
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const WEEKDAYS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
function StreakCalendar({ days, streak, onBack }: { days: string[]; streak: number; onBack: () => void }) {
  const now = new Date();
  const [view, setView] = useState({ y: now.getFullYear(), m: now.getMonth() });
  const have = new Set(days);
  const first = new Date(view.y, view.m, 1).getDay();
  const count = new Date(view.y, view.m + 1, 0).getDate();
  const cells: (number | null)[] = [...Array(first).fill(null), ...Array.from({ length: count }, (_, i) => i + 1)];
  while (cells.length % 7) cells.push(null);
  const key = (d: number) => `${view.y}-${String(view.m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const inMonth = cells.filter((d) => d !== null && have.has(key(d))).length;
  const atNow = view.y === now.getFullYear() && view.m === now.getMonth();
  const move = (by: number) => {
    const d = new Date(view.y, view.m + by, 1);
    setView({ y: d.getFullYear(), m: d.getMonth() });
  };
  return (
    <ScrollView contentContainerStyle={styles.homeScroll}>
      <View style={styles.column}>
        <View style={styles.topBar}>
          <Pressable accessibilityRole="button" accessibilityLabel="Back" style={[styles.back, styles.calBack]} onPress={onBack}>
            <Text style={[styles.backText, styles.onPage]}>‹</Text>
          </Pressable>
          <Text style={[styles.topTitle, styles.onPage]}>Your streak</Text>
          <View style={{ width: 44 }} />
        </View>

        <Text style={styles.calBig}>{streak}</Text>
        <Text style={styles.calBigLabel}>{streak === 1 ? 'day in a row' : 'days in a row'}</Text>

        <View style={styles.calCard}>
          <View style={styles.calHead}>
            <Pressable accessibilityRole="button" accessibilityLabel="Previous month" style={styles.calArrow} onPress={() => move(-1)}>
              <Text style={styles.calArrowText}>‹</Text>
            </Pressable>
            <Text style={styles.calMonth}>{MONTHS[view.m]} {view.y}</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Next month"
              disabled={atNow}
              style={[styles.calArrow, atNow && { opacity: 0.25 }]}
              onPress={() => move(1)}
            >
              <Text style={styles.calArrowText}>›</Text>
            </Pressable>
          </View>
          <View style={styles.calRow}>
            {WEEKDAYS.map((w, i) => (
              <Text key={i} style={styles.calWeekday}>{w}</Text>
            ))}
          </View>
          {Array.from({ length: cells.length / 7 }, (_, r) => (
            <View key={r} style={styles.calRow}>
              {cells.slice(r * 7, r * 7 + 7).map((d, i) => {
                const done = d !== null && have.has(key(d));
                const isToday = d !== null && key(d) === today();
                return (
                  <View key={i} style={styles.calCell}>
                    {d !== null && (
                      <View
                        accessibilityLabel={`${MONTHS[view.m]} ${d}${done ? ', practiced' : ''}`}
                        style={[styles.calDay, done && styles.calDayDone, isToday && !done && styles.calDayToday]}
                      >
                        <Text style={[styles.calDayText, done && { color: TEXT, fontWeight: '800' }]}>{d}</Text>
                      </View>
                    )}
                  </View>
                );
              })}
            </View>
          ))}
        </View>

        <Text style={styles.calNote}>
          {inMonth === 0
            ? 'No sessions this month yet.'
            : `${inMonth} ${inMonth === 1 ? 'day' : 'days'} practiced in ${MONTHS[view.m]}.`}
        </Text>
        <Text style={styles.calNote}>A red day means you finished at least one session. Miss a day and the streak starts over.</Text>
      </View>
    </ScrollView>
  );
}

export default function App() {
  const [screen, setScreen] = useState<'home' | 'custom' | 'session' | 'focus' | 'calendar'>('home');
  const [days, setDays] = useState<string[]>([]);
  const [exercise, setExercise] = useState<Exercise | null>(null);
  const [counts, setCounts] = useState<Counts>(DEFAULT_COUNTS);
  const [streak, setStreak] = useState(0);
  const member = useHostMember();
  // Brandon's display font for the breathing words and buttons. The app shows right away
  // and the lettering switches over as soon as the font arrives.
  useFonts({ Montserrat_700Bold, Montserrat_800ExtraBold });
  useEffect(() => {
    loadStreak().then((s) => setStreak(liveCount(s)));
    loadDays().then(setDays);
    AsyncStorage.getItem(COUNTS_KEY)
      .then((raw) => raw && setCounts({ ...DEFAULT_COUNTS, ...JSON.parse(raw) }))
      .catch(() => {});
  }, []);
  const [focusVersion, setFocusVersion] = useState(0);

  // Take in what the member's account has on record: their streak and Focus Reps history.
  const applyCloud = async (state: CloudState | null) => {
    if (!state) return;
    if (state.days) {
      setDays(await addDays(state.days));
      const count = streakFromDays(state.days);
      const local = liveCount(await loadStreak());
      if (count > local && state.days.length) {
        await AsyncStorage.setItem(STREAK_KEY, JSON.stringify({ count, lastDay: state.days[0] })).catch(() => {});
      }
      setStreak(Math.max(count, local));
    }
    // Skip this while a Focus Reps session or grade is still waiting to be sent, so the
    // account's older copy never wipes a grade that was just given.
    const waiting = (await readOutbox()).some((x) => x.exercise === 'focusreps');
    if (state.focus && state.focus.length && !waiting) {
      await saveFocusLog([...state.focus].reverse());
      setFocusVersion((v) => v + 1);
    }
  };
  const ticket = member?.ticket;
  // Saves always use the newest pass, even when a session started before it arrived.
  const ticketNow = useRef(ticket);
  ticketNow.current = ticket;
  useEffect(() => {
    if (ticket) cloudSync(ticket).then(applyCloud);
  }, [ticket]);
  const saveToAccount = async (session: CloudSession) => {
    await addToOutbox(session);
    const pass = ticketNow.current;
    if (pass) applyCloud(await cloudSync(pass));
    else askHost(); // no pass yet: ask again now, and the session is sent the moment one arrives
  };
  // A save that failed (no signal, a server hiccup) is tried again by itself: once a
  // minute while the app is open, when the connection returns, and when the member comes
  // back to the app. It only runs when something is actually waiting.
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof document === 'undefined') return;
    const retry = async () => {
      const pass = ticketNow.current;
      if (!pass || document.visibilityState === 'hidden') return;
      if ((await readOutbox()).length) applyCloud(await cloudSync(pass));
    };
    const timer = setInterval(retry, RETRY_EVERY_MS);
    window.addEventListener('online', retry);
    document.addEventListener('visibilitychange', retry);
    return () => {
      clearInterval(timer);
      window.removeEventListener('online', retry);
      document.removeEventListener('visibilitychange', retry);
    };
  }, []);

  const onComplete = (exerciseId: string, seconds: number, clientId: string = newId()) => {
    recordSession().then((s) => setStreak((n) => Math.max(n, s.count)));
    addDays([today()]).then(setDays);
    saveToAccount({ client_id: clientId, exercise: exerciseId, seconds, score: null, local_day: today() });
  };
  const onGrade = (clientId: string, seconds: number, score: number) =>
    saveToAccount({ client_id: clientId, exercise: 'focusreps', seconds, score, local_day: today() });
  const fromCustom = exercise?.id === 'custom';
  // Choosing screens are white; the breathing and focus screens stay dark and calm.
  const light = screen === 'home' || screen === 'custom' || screen === 'calendar';
  return (
    <View style={[styles.app, { backgroundColor: light ? PAGE : BG }]}>
      {screen === 'home' && (
        <Home
          streak={streak}
          member={member}
          onPick={(e) => {
            setExercise(e);
            setScreen('session');
          }}
          onCustom={() => setScreen('custom')}
          onFocus={() => setScreen('focus')}
          onStreak={() => setScreen('calendar')}
        />
      )}
      {screen === 'calendar' && <StreakCalendar days={days} streak={streak} onBack={() => setScreen('home')} />}
      {screen === 'custom' && (
        <CustomSetup
          counts={counts}
          onChange={setCounts}
          onBack={() => setScreen('home')}
          onStart={() => {
            AsyncStorage.setItem(COUNTS_KEY, JSON.stringify(counts)).catch(() => {});
            setExercise(customExercise(counts));
            setScreen('session');
          }}
        />
      )}
      {screen === 'session' && exercise && (
        <Session
          key={exercise.id + exercise.pattern}
          exercise={exercise}
          onBack={() => setScreen(fromCustom ? 'custom' : 'home')}
          streak={streak}
          onComplete={onComplete}
        />
      )}
      {screen === 'focus' && (
        <FocusReps logVersion={focusVersion} onBack={() => setScreen('home')} onComplete={onComplete} onGrade={onGrade} />
      )}
      <StatusBar style={light ? 'dark' : 'light'} />
    </View>
  );
}

const styles = StyleSheet.create({
  app: { flex: 1, backgroundColor: BG },
  column: { width: '100%', maxWidth: 420, alignSelf: 'center', alignItems: 'center' },

  homeScroll: { padding: 20, paddingTop: 32, paddingBottom: 40 },
  h1: { color: INK, fontSize: 32, fontWeight: '800' },
  sub: { color: INK_MUTED, fontSize: 15, marginTop: 6, textAlign: 'center' },
  onPage: { color: INK },
  onPageMuted: { color: INK_MUTED },

  streakPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: CARD,
    borderRadius: 999,
    paddingVertical: 8,
    paddingLeft: 8,
    paddingRight: 16,
    marginTop: 16,
  },
  streakNum: {
    color: TEXT,
    fontSize: 15,
    fontWeight: '800',
    minWidth: 30,
    textAlign: 'center',
    backgroundColor: '#E5484D',
    borderRadius: 999,
    paddingVertical: 4,
    paddingHorizontal: 8,
    overflow: 'hidden',
  },
  streakText: { color: TEXT, fontSize: 14, fontWeight: '600' },
  streakGo: { color: TEXT, fontSize: 20, fontWeight: '300', opacity: 0.7, marginLeft: 2, marginTop: -2 },

  calBack: { backgroundColor: '#EEF1F6' },
  calBig: { color: INK, fontSize: 64, fontWeight: '800', marginTop: 20, fontVariant: ['tabular-nums'] },
  calBigLabel: { color: INK_MUTED, fontSize: 15, fontWeight: '600', marginTop: -4 },
  calCard: {
    width: '100%',
    backgroundColor: '#F4F6FA',
    borderRadius: 20,
    padding: 14,
    marginTop: 22,
  },
  calHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 },
  calArrow: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  calArrowText: { color: INK, fontSize: 28, lineHeight: 30 },
  calMonth: { color: INK, fontSize: 17, fontWeight: '800' },
  calRow: { flexDirection: 'row' },
  calWeekday: { flex: 1, textAlign: 'center', color: INK_MUTED, fontSize: 12, fontWeight: '700', paddingVertical: 6 },
  calCell: { flex: 1, alignItems: 'center', paddingVertical: 3 },
  calDay: { width: 38, height: 38, borderRadius: 19, alignItems: 'center', justifyContent: 'center' },
  calDayDone: { backgroundColor: '#E5484D' },
  calDayToday: { borderWidth: 2, borderColor: INK },
  calDayText: { color: INK, fontSize: 15, fontWeight: '600', fontVariant: ['tabular-nums'] },
  calNote: { color: INK_MUTED, fontSize: 13, lineHeight: 19, marginTop: 14, textAlign: 'center' },


  question: {
    color: INK,
    fontSize: 18,
    fontWeight: '700',
    alignSelf: 'flex-start',
    marginTop: 28,
    marginBottom: 12,
  },
  grid: { width: '100%', flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  card: {
    flexGrow: 1,
    flexBasis: '45%',
    backgroundColor: CARD,
    borderRadius: 18,
    padding: 16,
    minHeight: 132,
  },
  iconChip: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 12,
  },
  cardName: { color: TEXT, fontSize: 18, fontWeight: '800' },
  cardTag: { color: MUTED, fontSize: 13, marginTop: 4 },
  wideCard: {
    width: '100%',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    backgroundColor: CARD,
    borderRadius: 18,
    padding: 16,
    marginTop: 12,
  },
  wideGo: { color: MUTED, fontSize: 30, fontWeight: '300' },
  beta: { color: INK_MUTED, fontSize: 12, marginTop: 24, textAlign: 'center' },

  focusHead: { color: TEXT, fontSize: 26, fontWeight: '800', marginTop: 36, textAlign: 'center' },
  focusSub: { color: MUTED, fontSize: 15, marginTop: 8, textAlign: 'center' },
  focusHow: { color: TEXT, fontSize: 15, lineHeight: 22, marginTop: 18, textAlign: 'center', opacity: 0.9 },
  focusStats: { color: MUTED, fontSize: 13, marginTop: 18, textAlign: 'center' },
  focusFoot: { color: MUTED, fontSize: 13, lineHeight: 20, marginTop: 22, textAlign: 'center' },
  focusClock: {
    color: TEXT,
    fontSize: 64,
    fontWeight: '800',
    marginTop: 8,
    fontVariant: ['tabular-nums'],
  },
  focusMantra: { color: TEXT, fontSize: 20, fontWeight: '700', marginTop: 28, letterSpacing: 0.5 },
  grades: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 10, marginTop: 22, maxWidth: 300 },
  gradeBtn: {
    width: 56,
    height: 56,
    borderRadius: 28,
    backgroundColor: CARD,
    borderWidth: 1.5,
    borderColor: '#24325C',
    alignItems: 'center',
    justifyContent: 'center',
  },
  gradeText: { color: TEXT, fontSize: 20, fontWeight: '800' },
  textBtn: { marginTop: 14, paddingVertical: 10, paddingHorizontal: 20 },
  textBtnText: { color: MUTED, fontSize: 15, fontWeight: '700' },

  setupHelp: { color: MUTED, fontSize: 15, marginTop: 28, marginBottom: 12, textAlign: 'center' },
  countRow: {
    width: '100%',
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: CARD,
    borderRadius: 16,
    paddingVertical: 12,
    paddingHorizontal: 16,
    marginTop: 10,
  },
  countLabel: { flex: 1, color: TEXT, fontSize: 17, fontWeight: '700' },
  countValue: {
    color: TEXT,
    fontSize: 20,
    fontWeight: '800',
    width: 56,
    textAlign: 'center',
    fontVariant: ['tabular-nums'],
  },
  stepBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: '#24325C',
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepBtnOff: { opacity: 0.35 },
  bar: { width: '100%', flexDirection: 'row', gap: 4, marginTop: 18, height: 40 },
  barPart: { borderRadius: 8, alignItems: 'center', justifyContent: 'center', minWidth: 30 },
  barText: { color: '#06122B', fontSize: 14, fontWeight: '800' },
  summary: { width: '100%', flexDirection: 'row', justifyContent: 'space-between', marginTop: 12 },
  summaryLabel: { color: MUTED, fontSize: 12 },
  summaryValue: { color: TEXT, fontSize: 17, fontWeight: '800', marginTop: 2, fontVariant: ['tabular-nums'] },
  stepBtnText: { color: TEXT, fontSize: 24, fontWeight: '600', lineHeight: 28 },

  // Scrolls, so the switches stay reachable on short screens.
  session: { padding: 20, paddingTop: 24, paddingBottom: 32 },
  topBar: {
    width: '100%',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  back: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: CARD,
    alignItems: 'center',
    justifyContent: 'center',
  },
  backText: { color: TEXT, fontSize: 28, lineHeight: 30, marginTop: -2 },
  topTitle: { color: TEXT, fontSize: 17, fontWeight: '700' },

  timeLabel: { color: MUTED, fontSize: 14, marginTop: 28 },
  time: { color: TEXT, fontSize: 22, fontWeight: '700', marginTop: 4, fontVariant: ['tabular-nums'] },

  stage: {
    width: STAGE,
    height: STAGE,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 24,
  },
  circle: { position: 'absolute', width: 224, height: 224, borderRadius: 112, opacity: 0.92 },
  center: { alignItems: 'center', maxWidth: 190 },
  stepLabel: { color: TEXT, fontFamily: 'Montserrat_700Bold', fontSize: 15, letterSpacing: 1, textAlign: 'center' },
  count: { color: TEXT, fontFamily: 'Montserrat_800ExtraBold', fontSize: 40, marginTop: 2 },
  doneSub: { color: TEXT, fontSize: 15, marginTop: 4, opacity: 0.9 },
  doneStreak: { color: TEXT, fontSize: 13, fontWeight: '700', marginTop: 6, textAlign: 'center' },

  pattern: { color: MUTED, fontSize: 14, marginTop: 20 },
  note: { color: MUTED, fontSize: 13, marginTop: 14, textAlign: 'center' },

  chips: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 8, marginTop: 18 },
  lengthRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 12 },
  lengthValue: {
    color: TEXT,
    fontSize: 18,
    fontWeight: '800',
    width: 84,
    textAlign: 'center',
    fontVariant: ['tabular-nums'],
  },
  chip: {
    borderWidth: 1.5,
    borderColor: '#24325C',
    borderRadius: 999,
    paddingVertical: 10,
    paddingHorizontal: 14,
  },
  chipText: { color: MUTED, fontSize: 14, fontWeight: '600' },

  button: {
    marginTop: 22,
    paddingVertical: 16,
    paddingHorizontal: 64,
    borderRadius: 999,
  },
  buttonText: { color: TEXT, fontFamily: 'Montserrat_700Bold', fontSize: 17, letterSpacing: 1 },
  toggles: { width: '100%', maxWidth: 320, marginTop: 18, gap: 10 },
  toggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: CARD,
    borderRadius: 14,
    paddingVertical: 10,
    paddingHorizontal: 14,
  },
  toggleLabel: { flex: 1, color: TEXT, fontSize: 15, fontWeight: '600' },
  toggleState: { fontSize: 13, fontWeight: '700', marginRight: 10 },
});
