// Classroom audio notes v2: durable recording sessions and chunks, transcript segments and
// corrections, recording marks and class sources, study signals, per-class note profiles and
// the enhancement job (RIV-025: split out of authApi.js, re-exported from it).
import { supabase } from '../lib/supabaseClient';
import type { Json, TablesUpdate } from '../types/database';
import { createAiJob } from './aiApi';
import { getAppUserId } from './core/appUser';
import { throwPostgrestError } from './core/postgrestError';
import { edgeFunctionFetch } from './core/session';

type Opt<T> = T | null | undefined;

const recordingExtensionForMimeType = (mimeType = '') => {
  if (mimeType.includes('ogg')) return 'ogg';
  if (mimeType.includes('mp4') || mimeType.includes('m4a')) return 'm4a';
  if (mimeType.includes('aac')) return 'aac';
  return 'webm';
};

// ---------- recording sessions ----------
export const createRecordingSession = async ({
  noteId,
  classId = null,
  clientSessionId,
  sessionKind = 'lecture',
  sourceConfig = {},
  languageConfig = {},
}: {
  noteId: string;
  classId?: Opt<string>;
  clientSessionId: string;
  sessionKind?: string;
  sourceConfig?: Json;
  languageConfig?: Json;
}) => {
  const userId = await getAppUserId();
  const { data, error } = await supabase
    .from('recording_sessions')
    .upsert({
      user_id: userId,
      note_id: noteId,
      class_id: classId || null,
      client_session_id: clientSessionId,
      session_kind: sessionKind,
      source_config: sourceConfig,
      language_config: languageConfig,
    }, { onConflict: 'user_id,client_session_id' })
    .select()
    .single();
  if (error) throwPostgrestError(error);
  return data;
};

export const getRecordingSession = async (sessionId: string) => {
  const { data, error } = await supabase.from('recording_sessions').select('*').eq('id', sessionId).single();
  if (error) throwPostgrestError(error);
  return data;
};

export const getVerifiedRecordingChunkCount = async (sessionId: string) => {
  const { count, error } = await supabase
    .from('recording_chunks')
    .select('id', { count: 'exact', head: true })
    .eq('session_id', sessionId)
    .eq('upload_state', 'verified');
  if (error) throwPostgrestError(error);
  return Number(count || 0);
};

type Row = TablesUpdate<'recording_sessions'>;
export type RecordingSessionUpdates = {
  state?: Row['state'];
  startedAt?: Row['started_at'];
  stoppedAt?: Row['stopped_at'];
  durationMs?: Row['duration_ms'];
  manifestChunkCount?: Row['manifest_chunk_count'];
  manifestUploadedCount?: Row['manifest_uploaded_count'];
  transcriptRevision?: Row['transcript_revision'];
  sourceSnapshotHash?: Row['source_snapshot_hash'];
  enhancementCompletedAt?: Row['enhancement_completed_at'];
  audioRetentionPolicy?: Row['audio_retention_policy'];
  audioExpiresAt?: Row['audio_expires_at'];
  lastErrorCode?: Row['last_error_code'];
  sourceConfig?: Row['source_config'];
  languageConfig?: Row['language_config'];
};

/** Only the listed camelCase fields are sent; anything else is ignored. */
const toRecordingSessionPayload = (updates: RecordingSessionUpdates) => {
  // Only fields the caller passed are sent (same request body as the old key-filtered map).
  const payload: Row = {};
  if (updates.state !== undefined) payload.state = updates.state;
  if (updates.startedAt !== undefined) payload.started_at = updates.startedAt;
  if (updates.stoppedAt !== undefined) payload.stopped_at = updates.stoppedAt;
  if (updates.durationMs !== undefined) payload.duration_ms = updates.durationMs;
  if (updates.manifestChunkCount !== undefined) payload.manifest_chunk_count = updates.manifestChunkCount;
  if (updates.manifestUploadedCount !== undefined) payload.manifest_uploaded_count = updates.manifestUploadedCount;
  if (updates.transcriptRevision !== undefined) payload.transcript_revision = updates.transcriptRevision;
  if (updates.sourceSnapshotHash !== undefined) payload.source_snapshot_hash = updates.sourceSnapshotHash;
  if (updates.enhancementCompletedAt !== undefined) payload.enhancement_completed_at = updates.enhancementCompletedAt;
  if (updates.audioRetentionPolicy !== undefined) payload.audio_retention_policy = updates.audioRetentionPolicy;
  if (updates.audioExpiresAt !== undefined) payload.audio_expires_at = updates.audioExpiresAt;
  if (updates.lastErrorCode !== undefined) payload.last_error_code = updates.lastErrorCode;
  if (updates.sourceConfig !== undefined) payload.source_config = updates.sourceConfig;
  if (updates.languageConfig !== undefined) payload.language_config = updates.languageConfig;
  return payload;
};

export const updateRecordingSession = async (sessionId: string, updates: RecordingSessionUpdates = {}) => {
  const { data, error } = await supabase
    .from('recording_sessions')
    .update(toRecordingSessionPayload(updates))
    .eq('id', sessionId)
    .select()
    .single();
  if (error) throwPostgrestError(error);
  return data;
};

// 'failed' is left out on purpose: only the server marks a session failed (after stop, when
// transcription or enhancement fails), and a late recorder update must not revive it.
const LIVE_RECORDING_STATES = ['preflight', 'recording', 'paused', 'reconnecting'];

/**
 * An update from the live recorder (start/pause/resume, live-transcription health): applied
 * only while the session is still being recorded, judged when the request reaches the
 * database, so one that arrives after the recording was stopped changes nothing.
 * Resolves to the updated row, or null when the session is no longer live.
 */
export const updateLiveRecordingSession = async (sessionId: string, updates: RecordingSessionUpdates = {}) => {
  const { data, error } = await supabase
    .from('recording_sessions')
    .update(toRecordingSessionPayload(updates))
    .eq('id', sessionId)
    .in('state', LIVE_RECORDING_STATES)
    .select()
    .maybeSingle();
  if (error) throwPostgrestError(error);
  return data;
};

/**
 * Stops the session. sourceConfig, when given, is written in the same request as 'stopped',
 * so no live update can land between the final source config and the stop.
 */
export const finalizeRecordingSession = (sessionId: string, {
  durationMs,
  chunkCount,
  uploadedCount,
  sourceConfig,
  stoppedAt = new Date().toISOString(),
}: {
  durationMs?: number;
  chunkCount?: number;
  uploadedCount?: number;
  sourceConfig?: RecordingSessionUpdates['sourceConfig'];
  stoppedAt?: string;
} = {}) => updateRecordingSession(sessionId, {
  state: 'stopped',
  stoppedAt,
  durationMs,
  manifestChunkCount: chunkCount,
  manifestUploadedCount: uploadedCount,
  ...(sourceConfig !== undefined ? { sourceConfig } : {}),
});

// ---------- chunks ----------
export type ChunkDescriptor = {
  sequence: number;
  startedAtMs: number;
  endedAtMs: number;
  durationMs: number;
  mimeType?: string;
  source?: string;
  checksum: string;
  byteSize?: number;
};

export const uploadRecordingChunk = async (sessionId: string, descriptor: ChunkDescriptor, audioBlob: Blob) => {
  if (!(audioBlob instanceof Blob) || audioBlob.size === 0) {
    throw new Error('A non-empty audio chunk is required');
  }
  const userId = await getAppUserId();
  const mimeType = descriptor.mimeType || audioBlob.type || 'audio/webm';
  const extension = recordingExtensionForMimeType(mimeType);
  const storagePath = `${userId}/${sessionId}/${descriptor.sequence}.${extension}`;
  const { error: uploadError } = await supabase.storage
    .from('recording-chunks')
    .upload(storagePath, audioBlob, { contentType: mimeType, upsert: true });
  if (uploadError) throwPostgrestError(uploadError);

  const { data, error } = await supabase
    .from('recording_chunks')
    .upsert({
      user_id: userId,
      session_id: sessionId,
      sequence: descriptor.sequence,
      started_at_ms: descriptor.startedAtMs,
      ended_at_ms: descriptor.endedAtMs,
      duration_ms: descriptor.durationMs,
      source: descriptor.source || 'microphone',
      storage_path: storagePath,
      sha256: descriptor.checksum,
      mime_type: mimeType,
      byte_size: descriptor.byteSize ?? audioBlob.size,
      upload_state: 'verified',
    }, { onConflict: 'session_id,sequence' })
    .select()
    .single();
  if (error) throwPostgrestError(error);
  return data;
};

// ---------- transcript ----------
export type TranscriptSegmentInput = {
  id: string;
  startMs?: number;
  endMs?: number;
  source?: string;
  speaker?: unknown;
  speakerRole?: string | null;
  language?: string | null;
  confidence?: number;
  text?: string;
  revision?: number;
  isDeleted?: boolean;
};

export const upsertTranscriptSegments = async (sessionId: string, segments: TranscriptSegmentInput[] = []) => {
  if (!segments.length) return [];
  const userId = await getAppUserId();
  const rows = segments.map((segment) => ({
    user_id: userId,
    session_id: sessionId,
    provider_segment_id: segment.id,
    started_at_ms: Math.max(0, Math.round(segment.startMs || 0)),
    ended_at_ms: Math.max(0, Math.round(segment.endMs || segment.startMs || 0)),
    source: segment.source || 'microphone',
    speaker_key: segment.speaker == null ? null : String(segment.speaker),
    speaker_role: segment.speakerRole || null,
    language_code: segment.language || null,
    confidence: Number.isFinite(segment.confidence) ? segment.confidence : null,
    original_text: String(segment.text || '').trim(),
    revision: Math.max(1, Math.round(segment.revision || 1)),
    is_deleted: Boolean(segment.isDeleted),
  }));
  const { data, error } = await supabase
    .from('transcript_segments')
    .upsert(rows, { onConflict: 'session_id,provider_segment_id' })
    .select();
  if (error) throwPostgrestError(error);
  return data || [];
};

export const getTranscriptSegments = async (sessionId: string) => {
  const { data, error } = await supabase
    .from('transcript_segments')
    .select('*')
    .eq('session_id', sessionId)
    .eq('is_deleted', false)
    .order('started_at_ms', { ascending: true });
  if (error) throwPostgrestError(error);
  return data || [];
};

export const correctTranscriptSegment = async (providerSegmentId: string, {
  sessionId,
  correctedText,
  originalText,
  speakerRole = null,
  revision = 1,
  classId = null,
}: {
  sessionId: string;
  correctedText?: Opt<string>;
  originalText?: Opt<string>;
  speakerRole?: Opt<string>;
  revision?: number;
  classId?: Opt<string>;
}) => {
  if (!sessionId) throw new Error('Recording session is required to correct a transcript');
  const payload = {
    corrected_text: String(correctedText || '').trim() || null,
    speaker_role: speakerRole?.trim() || null,
    revision: Math.max(1, Math.round(revision || 1) + 1),
  };
  const { data, error } = await supabase
    .from('transcript_segments')
    .update(payload)
    .eq('provider_segment_id', providerSegmentId)
    .eq('session_id', sessionId)
    .select()
    .single();
  if (error) throwPostgrestError(error);

  const sourceTerm = String(originalText || '').trim();
  const correctedTerm = String(correctedText || '').trim();
  if (classId && sourceTerm && correctedTerm && sourceTerm !== correctedTerm) {
    const userId = await getAppUserId();
    const { error: memoryError } = await supabase
      .from('class_memory_terms')
      .upsert({
        user_id: userId,
        class_id: classId,
        term: sourceTerm,
        corrected_form: correctedTerm,
        speaker_role: speakerRole?.trim() || null,
        source_kind: 'transcript_correction',
        confirmed_at: new Date().toISOString(),
      }, { onConflict: 'class_id,term' })
      .select()
      .single();
    if (memoryError) throwPostgrestError(memoryError);
  }
  return data;
};

// ---------- marks and class sources ----------
export const createRecordingMark = async (sessionId: string, markedAtMs: Opt<number>, label: Opt<string> = null) => {
  const userId = await getAppUserId();
  const { data, error } = await supabase
    .from('recording_marks')
    .insert({
      user_id: userId,
      session_id: sessionId,
      marked_at_ms: Math.max(0, Math.round(markedAtMs || 0)),
      label: label?.trim() || null,
    })
    .select()
    .single();
  if (error) throwPostgrestError(error);
  return data;
};

const MAX_PHOTO_BYTES = 4 * 1024 * 1024;
const MAX_SOURCE_BYTES = 50 * 1024 * 1024;

export const uploadRecordingAsset = async (sessionId: string, file: Blob & { name?: string }, {
  capturedAtMs = null,
  extractedText = null,
}: { capturedAtMs?: Opt<number>; extractedText?: Opt<string> } = {}) => {
  if (!sessionId || !(file instanceof Blob) || file.size === 0) {
    throw new Error('A recording session and non-empty class source are required');
  }
  const mimeType = file.type || '';
  const isPhoto = ['image/png', 'image/jpeg', 'image/webp'].includes(mimeType);
  const isPdf = mimeType === 'application/pdf';
  if (!isPhoto && !isPdf) throw new Error('Class sources must be a photo or PDF');
  if (isPhoto && file.size > MAX_PHOTO_BYTES) {
    throw new Error('Photos must be 4MB or smaller so they can be analyzed reliably');
  }
  if (file.size > MAX_SOURCE_BYTES) throw new Error('Class sources must be 50MB or smaller');

  const { data: existingAssets, error: existingAssetsError } = await supabase
    .from('recording_assets')
    .select('byte_size')
    .eq('session_id', sessionId);
  if (existingAssetsError) throwPostgrestError(existingAssetsError);
  const existingBytes = (existingAssets || []).reduce(
    (total, asset) => total + Math.max(0, Number(asset.byte_size || 0)),
    0,
  );
  if (existingBytes + file.size > MAX_SOURCE_BYTES) {
    throw new Error('Class sources are limited to 50MB total for each recording');
  }

  const userId = await getAppUserId();
  const extension = mimeType === 'application/pdf'
    ? 'pdf'
    : mimeType === 'image/png' ? 'png' : mimeType === 'image/webp' ? 'webp' : 'jpg';
  const assetId = globalThis.crypto?.randomUUID?.()
    || `asset-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const storagePath = `${userId}/${sessionId}/${assetId}.${extension}`;
  const { error: uploadError } = await supabase.storage
    .from('note-assets')
    .upload(storagePath, file, { contentType: mimeType, upsert: false });
  if (uploadError) throwPostgrestError(uploadError);

  const { data, error } = await supabase
    .from('recording_assets')
    .insert({
      user_id: userId,
      session_id: sessionId,
      asset_kind: isPhoto ? 'photo' : 'slide_pdf',
      captured_at_ms: capturedAtMs == null ? null : Math.max(0, Math.round(capturedAtMs)),
      storage_path: storagePath,
      mime_type: mimeType,
      byte_size: file.size,
      extracted_text: String(extractedText || '').trim() || null,
      accessible_label: String(file.name || (isPhoto ? 'Class photo' : 'Class PDF')).slice(0, 240),
    })
    .select()
    .single();
  if (error) {
    await supabase.storage.from('note-assets').remove([storagePath]).catch(() => {});
    throwPostgrestError(error);
  }
  return data;
};

export const getRecordingAssets = async (sessionId: string) => {
  const { data, error } = await supabase
    .from('recording_assets')
    .select('*')
    .eq('session_id', sessionId)
    .order('captured_at_ms', { ascending: true, nullsFirst: false });
  if (error) throwPostgrestError(error);
  return data || [];
};

// ---------- study signals ----------
export const getStudySignalsForNote = async (noteId: string) => {
  const { data, error } = await supabase
    .from('study_signals')
    .select('*')
    .eq('note_id', noteId)
    .order('created_at', { ascending: true });
  if (error) throwPostgrestError(error);
  return data || [];
};

export const updateStudySignal = async (signalId: string, updates: { status?: string; shareVisibility?: string } = {}) => {
  const payload: TablesUpdate<'study_signals'> = {};
  if (updates.status !== undefined) payload.status = updates.status;
  if (updates.shareVisibility !== undefined) payload.share_visibility = updates.shareVisibility;
  const { data, error } = await supabase
    .from('study_signals')
    .update(payload)
    .eq('id', signalId)
    .select()
    .single();
  if (error) throwPostgrestError(error);
  return data;
};

// ---------- enhancement ----------
export const undoLatestAudioEnhancement = async (noteId: string) => {
  const userId = await getAppUserId();
  const { data: revision, error: revisionError } = await supabase
    .from('note_revisions')
    .select('revision')
    .eq('note_id', noteId)
    .eq('change_kind', 'manual')
    .order('revision', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (revisionError) throwPostgrestError(revisionError);
  if (!revision) throw new Error('No pre-enhancement revision is available');

  const { data, error } = await supabase.rpc('restore_audio_note_revision', {
    p_user_id: userId,
    p_note_id: noteId,
    p_revision: revision.revision,
  });
  if (error) throwPostgrestError(error);
  return Array.isArray(data) ? data[0] : data;
};

export const createTranscriptionToken = () => edgeFunctionFetch('transcription-token', { body: {} });

export const enhanceRecordedNote = ({ noteId, sessionId, userNotes = '', ...context }: {
  noteId: string;
  sessionId: string;
  userNotes?: string;
  [key: string]: unknown;
}) => createAiJob('note_enhancement', {
  noteId,
  sessionId,
  userNotesSnapshot: userNotes,
  ...context,
  schemaVersion: 2,
});

export const enhanceNoteWithAudio = (noteId: string, audioPath: Opt<string>, userNotes: unknown, title?: Opt<string>, className?: Opt<string>, subject?: Opt<string>) =>
  edgeFunctionFetch('enhance-notes', { body: { noteId, audioPath, userNotes, title, className, subject } });

// ---------- per-class note profile and vocabulary ----------
export const getClassNoteProfile = async (classId: string) => {
  const { data, error } = await supabase.from('class_note_profiles').select('*').eq('class_id', classId).maybeSingle();
  if (error) throwPostgrestError(error);
  return data || null;
};

export const getClassMemoryTerms = async (classId: Opt<string>) => {
  if (!classId) return [];
  const { data, error } = await supabase
    .from('class_memory_terms')
    .select('term, corrected_form, speaker_role, confirmed_at')
    .eq('class_id', classId)
    .order('confirmed_at', { ascending: false })
    .limit(100);
  if (error) throwPostgrestError(error);
  return data || [];
};

export type ClassNoteProfileInput = {
  primaryLanguage?: string;
  secondaryLanguages?: string[];
  translationMode?: string;
  preferredFormat?: string;
  detailLevel?: string;
  customInstruction?: string | null;
  recordingPolicyStatus?: string;
  cellularBehavior?: string;
};

export const upsertClassNoteProfile = async (classId: string, profile: ClassNoteProfileInput = {}) => {
  const userId = await getAppUserId();
  const { data, error } = await supabase
    .from('class_note_profiles')
    .upsert({
      user_id: userId,
      class_id: classId,
      primary_language: profile.primaryLanguage || 'en',
      secondary_languages: profile.secondaryLanguages || [],
      translation_mode: profile.translationMode || 'original',
      preferred_format: profile.preferredFormat || 'auto',
      detail_level: profile.detailLevel || 'detailed',
      custom_instruction: profile.customInstruction?.trim() || null,
      recording_policy_status: profile.recordingPolicyStatus || 'unknown',
      cellular_behavior: profile.cellularBehavior || 'stream',
    }, { onConflict: 'class_id' })
    .select()
    .single();
  if (error) throwPostgrestError(error);
  return data;
};
