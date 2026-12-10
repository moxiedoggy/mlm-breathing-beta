// "breathwork" checker for MLM+.
//
// It does two jobs:
//   1. ticket: the MLM+ (Bettermode) page sends the member's login. We ask Bettermode
//      whether that login is real. If it is, we hand back a signed pass (a "ticket")
//      that names the member and expires after 12 hours.
//   2. sync / state: the breathing tool sends that ticket with finished sessions.
//      We check our own signature on the ticket, then save or read that member's rows only.
//
// The Bettermode login never reaches the breathing tool, and nobody can save or read
// another member's sessions, because the member ID always comes from the signed ticket.
//
// Deploy with "Verify JWT" turned OFF: this function does its own checking.
import { createClient } from 'jsr:@supabase/supabase-js@2';

const NETWORK_ID = 'oAe2twO0GP'; // the MLM+ community
const ORIGINS = ['https://app.brandonguyer.com', 'https://moxiedoggy.github.io'];
const TICKET_HOURS = 12;
const EXERCISES = ['focused', 'calm', 'energized', 'recovered', 'rested', 'custom', 'focusreps'];

const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const db = createClient(Deno.env.get('SUPABASE_URL')!, SERVICE_KEY, { auth: { persistSession: false } });

const enc = new TextEncoder();
const b64 = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = (s: string) =>
  Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

// The signing key is derived from the project's own secret, so no extra secret is stored.
let signingKey: CryptoKey | null = null;
async function key() {
  if (!signingKey) {
    const seed = await crypto.subtle.digest('SHA-256', enc.encode(SERVICE_KEY + ':breathwork-ticket'));
    signingKey = await crypto.subtle.importKey('raw', seed, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  }
  return signingKey;
}
async function makeTicket(memberId: string) {
  const body = b64(enc.encode(JSON.stringify({ m: memberId, e: Date.now() + TICKET_HOURS * 3600 * 1000 })));
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await key(), enc.encode(body)));
  return `${body}.${b64(sig)}`;
}
async function readTicket(ticket: unknown): Promise<string | null> {
  if (typeof ticket !== 'string' || ticket.length > 600) return null;
  const [body, sig] = ticket.split('.');
  if (!body || !sig) return null;
  try {
    const ok = await crypto.subtle.verify('HMAC', await key(), unb64(sig), enc.encode(body));
    if (!ok) return null;
    const data = JSON.parse(new TextDecoder().decode(unb64(body)));
    return typeof data.m === 'string' && typeof data.e === 'number' && data.e > Date.now() ? data.m : null;
  } catch {
    return null;
  }
}

// Ask Bettermode who this login belongs to. A fake or expired login gets no member back.
async function memberFromBettermode(token: unknown): Promise<string | null> {
  if (typeof token !== 'string' || token.length < 20 || token.length > 4000) return null;
  const res = await fetch('https://api.bettermode.com', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ query: 'query { authMember { id } network { id } }' }),
  });
  const json = await res.json().catch(() => null);
  const id = json?.data?.authMember?.id;
  const network = json?.data?.network?.id;
  // Guests are not members, and a login from any other community is refused.
  if (typeof id !== 'string' || network !== NETWORK_ID) return null;
  const claims = JSON.parse(new TextDecoder().decode(unb64(token.split('.')[1] ?? '')) || '{}');
  return claims.tokenType === 'GUEST' ? null : id;
}

const dayOk = (d: unknown) => {
  if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  const ago = Date.now() - new Date(d + 'T12:00:00Z').getTime();
  const DAY = 24 * 3600 * 1000;
  // Up to 30 days back, so a session that was stuck on a device still counts when it
  // finally arrives. Never more than a day or so ahead (time zones).
  return ago < 30 * DAY && ago > -2 * DAY;
};

async function state(memberId: string) {
  const { data } = await db
    .from('breathwork_sessions')
    .select('exercise, seconds, score, local_day')
    .eq('member_id', memberId)
    .order('local_day', { ascending: false })
    .order('created_at', { ascending: false }) // newest first within a day, so "last grade" is right
    .limit(2000);
  const rows = data ?? [];
  const focus = rows.filter((r) => r.exercise === 'focusreps');
  return {
    days: [...new Set(rows.map((r) => r.local_day))].slice(0, 400),
    focus: focus.slice(0, 400).map((r) => ({ day: r.local_day, minutes: Math.round(r.seconds / 60), score: r.score })),
  };
}

Deno.serve(async (req) => {
  const origin = req.headers.get('origin') ?? '';
  const cors = {
    'Access-Control-Allow-Origin': ORIGINS.includes(origin) ? origin : ORIGINS[0],
    'Access-Control-Allow-Headers': 'content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    Vary: 'Origin',
  };
  const reply = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (req.method !== 'POST') return reply(405, { error: 'POST only' });

  const body = await req.json().catch(() => null);
  if (!body || typeof body !== 'object') return reply(400, { error: 'bad request' });

  // A harmless self-check: says whether the function can reach the table. Shows no data.
  if (body.action === 'health') {
    const { error } = await db.from('breathwork_sessions').select('id', { count: 'exact', head: true });
    return reply(200, { ok: !error && SERVICE_KEY.length > 0, hasKey: SERVICE_KEY.length > 0, table: !error });
  }

  if (body.action === 'ticket') {
    const memberId = await memberFromBettermode(body.token);
    if (!memberId) return reply(401, { error: 'not a logged-in MLM+ member' });
    return reply(200, { ticket: await makeTicket(memberId), ...(await state(memberId)) });
  }

  const memberId = await readTicket(body.ticket);
  if (!memberId) return reply(401, { error: 'ticket missing or expired' });

  if (body.action === 'sync') {
    const sessions = Array.isArray(body.sessions) ? body.sessions.slice(0, 25) : [];
    const rows = [];
    for (const s of sessions) {
      const seconds = Math.round(Number(s?.seconds));
      const score = s?.score == null ? null : Math.round(Number(s.score));
      if (typeof s?.client_id !== 'string' || s.client_id.length < 8 || s.client_id.length > 64) continue;
      if (!EXERCISES.includes(s.exercise) || !(seconds >= 10 && seconds <= 3600) || !dayOk(s.local_day)) continue;
      if (score !== null && !(score >= 1 && score <= 10 && score !== 7)) continue;
      rows.push({ member_id: memberId, client_id: s.client_id, exercise: s.exercise, seconds, score, local_day: s.local_day });
    }
    // A Focus Reps session arrives twice: first without a grade, then with it. A copy
    // without a grade only ever adds a new session; it can never replace one already
    // saved. So a late or repeated ungraded copy cannot erase a grade.
    const graded = rows.filter((r) => r.score !== null);
    const ungraded = rows.filter((r) => r.score === null);
    if (ungraded.length) {
      const { error } = await db
        .from('breathwork_sessions')
        .upsert(ungraded, { onConflict: 'member_id,client_id', ignoreDuplicates: true });
      if (error) return reply(500, { error: 'could not save' });
    }
    if (graded.length) {
      const { error } = await db.from('breathwork_sessions').upsert(graded, { onConflict: 'member_id,client_id' });
      if (error) return reply(500, { error: 'could not save' });
    }
    return reply(200, { saved: rows.length, ...(await state(memberId)) });
  }

  if (body.action === 'state') return reply(200, await state(memberId));
  return reply(400, { error: 'unknown action' });
});
