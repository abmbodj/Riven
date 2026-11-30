// The database trigger guard_recording_session_state enforces the same transitions as
// recordingSessionV2.js; this keeps the two declarations from drifting apart.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { allowedNextRecordingStates, RECORDING_SESSION_STATES } from './recordingSessionV2';

const migration = readFileSync(
  path.resolve(__dirname, '../../../supabase/migrations/20261130120000_guard_recording_session_state.sql'),
  'utf8',
);

const sqlMap = () => {
  const block = migration.split('-- ALLOWED_TRANSITIONS_BEGIN')[1].split('-- ALLOWED_TRANSITIONS_END')[0];
  const map: Record<string, string[]> = {};
  for (const match of block.matchAll(/when '([a-z_]+)' then array\[([^\]]*)\]/g)) {
    map[match[1]] = [...match[2].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort();
  }
  return map;
};

describe('recording session transitions', () => {
  it('the SQL trigger allows exactly what applyRecordingEvent allows', () => {
    const states = Object.values(RECORDING_SESSION_STATES).filter((state) => state !== 'idle');
    const expected = Object.fromEntries(states.map((state) => [state, allowedNextRecordingStates(state)]));
    expect(sqlMap()).toEqual(expected);
  });

  it('declares the server writers: stop before recording, enhancement saved in one step', () => {
    expect(allowedNextRecordingStates('preflight')).toContain('stopped');
    expect(allowedNextRecordingStates('stopped')).toContain('complete');
    expect(allowedNextRecordingStates('transcript_ready')).toContain('complete');
    expect(allowedNextRecordingStates('complete')).not.toContain('paused');
  });
});
