// recording_sessions.state only moves along the declared transitions (findings #8,
// verify-recording-session R1/R2). Sends the writes an old app build or a late request can
// make, through PostgREST as the student, and checks the trigger keeps the row correct.
import { PASSWORD, SUPABASE } from '../lib/config.mjs';

export const meta = {
  feature: 'audio-to-notes',
  covers: 'Late paused/recording writes cannot move a stopped or completed recording back; stop-before-start and stopped -> complete are allowed; other columns of a refused write still apply',
  doc: 'docs/features/audio-to-notes.md',
};

export default async function ({ step, expect, sql }) {
  const auth = await (await fetch(`${SUPABASE.url}/auth/v1/token?grant_type=password`, {
    method: 'POST', headers: { apikey: SUPABASE.anonKey, 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'student@riven.test', password: PASSWORD }),
  })).json();
  const headers = { apikey: SUPABASE.anonKey, authorization: `Bearer ${auth.access_token}`, 'content-type': 'application/json', Prefer: 'return=representation' };
  const [{ id: userId }] = await sql("select id from public.users where email = 'student@riven.test'");
  const [{ id: noteId }] = await sql("select id from public.notes where user_id = $1 limit 1", [userId]);
  const newSession = async () => (await sql("insert into public.recording_sessions (user_id, note_id, client_session_id) values ($1, $2, gen_random_uuid()::text) returning id", [userId, noteId]))[0].id;
  const patch = async (id, body) => {
    const res = await fetch(`${SUPABASE.url}/rest/v1/recording_sessions?id=eq.${id}`, { method: 'PATCH', headers, body: JSON.stringify(body) });
    expect(res.ok).toBe(true); // refused state changes never fail the request
    return (await res.json())[0];
  };
  const state = async (id) => (await sql('select state from public.recording_sessions where id = $1', [id]))[0].state;

  await step('normal lifecycle: preflight -> recording -> paused -> recording -> stopped', async () => {
    const id = await newSession();
    for (const next of ['recording', 'paused', 'recording', 'stopped']) {
      expect((await patch(id, { state: next })).state).toBe(next);
    }
  });

  await step('stop before the first recording write landed is allowed', async () => {
    const id = await newSession();
    expect((await patch(id, { state: 'stopped' })).state).toBe('stopped');
  });

  await step('a late paused/recording after stop or completion keeps the newer state', async () => {
    const id = await newSession();
    await patch(id, { state: 'recording' });
    await patch(id, { state: 'stopped' });
    const late = await patch(id, { state: 'paused', duration_ms: 1234 });
    expect(late.state).toBe('stopped');
    expect(Number(late.duration_ms)).toBe(1234); // the rest of the write still applied

    // The enhancement RPC completes from stopped; then late client writes and a duplicate
    // Deepgram callback cannot move it back.
    await sql("update public.recording_sessions set state = 'complete' where id = $1", [id]);
    expect(await state(id)).toBe('complete');
    await patch(id, { state: 'recording' });
    await sql("update public.recording_sessions set state = 'transcript_ready' where id = $1", [id]);
    expect(await state(id)).toBe('complete');
  });
}
