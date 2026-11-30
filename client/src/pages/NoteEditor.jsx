import React, { useEffect, useState, useCallback, useRef, useContext } from 'react';
import { useParams, useNavigate, useSearchParams } from 'react-router-dom';
import { motion, AnimatePresence } from 'motion/react';
import {
    ChevronLeft, Check, Loader2, Layers, BookOpen, ClipboardCheck, Trash2, X, ChevronDown,
    Mic, Sparkles, AlertCircle, Share2, Play, Pause, Paperclip
} from 'lucide-react';
import { api } from '../api';
import { useToast } from '../hooks/useToast';
import useRecordingSession from '../hooks/useRecordingSession.js';
import TiptapEditor from '../components/editor/TiptapEditor';
import ConfirmModal from '../components/ConfirmModal';
import PricingModal from '../components/ui/PricingModal';
import { createArrayStreamParser } from '../utils/streamingJsonParser';
import ShareToFriendModal from '../components/ShareToFriendModal';
import WaveformBars from '../components/audio/WaveformBars.jsx';
import RecordingRail from '../components/audio/RecordingRail.jsx';
import TranscriptReview from '../components/audio/TranscriptReview.jsx';
import StudySignalsPanel from '../components/audio/StudySignalsPanel.jsx';
import SectionedPreview from '../components/audio/SectionedPreview';
import { formatRecordingDuration } from '../utils/audioRecording.js';
import { extractPdfText } from '../utils/pdfText.js';
import { UIContext } from '../context/UIContext';
import {
    buildShareMessageContent,
    buildSharedPreviewText,
    cloneRichTextDoc,
    EMPTY_RICH_TEXT_DOC,
    extractTextFromDoc,
    normalizeRichTextDoc,
    serializeSharedPayload,
} from '../utils/sharedResources';

const ACTIVE_AI_JOB_STATUSES = ['queued', 'running', 'streaming', 'saving'];
const ENHANCEMENT_POLL_MS = 3000;
const ENHANCEMENT_SAVING_POLL_MS = 1500;
const ENHANCEMENT_LOCAL_COMPLETION_GRACE_POLLS = 2;
const ENHANCEMENT_STALE_AFTER_MS = 5 * 60 * 1000;

const ENHANCEMENT_PHASE_LABELS = {
    accepted: 'Accepted enhancement job',
    uploading_audio: 'Uploading lecture audio',
    fetching_audio: 'Fetching lecture audio',
    processing_media: 'Preparing lecture audio',
    drafting: 'Drafting enhanced notes',
    enriching: 'Refining notes for clarity',
    saving: 'Saving enhanced notes',
    done: 'Enhanced notes ready',
    error: 'Enhancement failed',
};

const createDocFromSections = (sections) => normalizeRichTextDoc({
    type: 'doc',
    content: Array.isArray(sections) ? sections : [],
});

const normalizeOptionalDoc = (doc) => (doc ? normalizeRichTextDoc(doc) : null);

const isEnhancementJobActive = (job) => ACTIVE_AI_JOB_STATUSES.includes(job?.status);

const isEnhancementJobStalled = (job, now = Date.now()) => {
    if (!isEnhancementJobActive(job)) return false;

    const recovery = job?.result_payload?.recovery;
    if (recovery?.stage === 'awaiting_callback') {
        // The checkpoint field is callback_deadline_at (audioJobRecoveryCore buildRecoveryCheckpoint);
        // reading callback_deadline showed "stalled" while a long lecture waited for Deepgram.
        const callbackDeadline = Date.parse(recovery.callback_deadline_at || recovery.callback_deadline || '');
        if (Number.isFinite(callbackDeadline) && callbackDeadline > now) return false;
    }

    const heartbeatAt = Date.parse(recovery?.heartbeat_at || job?.updated_at || '');
    return Number.isFinite(heartbeatAt) && now - heartbeatAt >= ENHANCEMENT_STALE_AFTER_MS;
};

const getJobPreviewDoc = (job) => {
    const payload = job?.result_payload || {};
    if (payload.preview_doc) return normalizeRichTextDoc(payload.preview_doc);
    if (payload.final_doc) return normalizeRichTextDoc(payload.final_doc);
    if (Array.isArray(payload.preview_sections) && payload.preview_sections.length > 0) {
        return createDocFromSections(payload.preview_sections);
    }
    return null;
};

const getJobFinalDoc = (job) => {
    const payload = job?.result_payload || {};
    if (payload.final_doc) return normalizeRichTextDoc(payload.final_doc);
    return null;
};

const getEnhancementStatusText = (job) => (
    job?.progress_message
    || ENHANCEMENT_PHASE_LABELS[job?.phase]
    || 'Enhancing notes'
);

export default function NoteEditor() {
    const { id } = useParams();
    const navigate = useNavigate();
    const [searchParams] = useSearchParams();
    const toast = useToast();
    const isNew = id === 'new';

    const [noteId, setNoteId] = useState(isNew ? null : id);
    const [title, setTitle] = useState('');
    const [content, setContent] = useState(null);
    const [classId, setClassId] = useState(searchParams.get('classId') || null);
    const [classes, setClasses] = useState([]);
    const [studySignals, setStudySignals] = useState([]);
    const [recordingAssets, setRecordingAssets] = useState([]);
    const [assetUploading, setAssetUploading] = useState(false);
    const [includeTabAudio, setIncludeTabAudio] = useState(false);
    const [recordingProfile, setRecordingProfile] = useState(null);
    const [keepRecordingFor30Days, setKeepRecordingFor30Days] = useState(false);
    const [loading, setLoading] = useState(!isNew);
    const [saving, setSaving] = useState(false);
    const [saved, setSaved] = useState(true);
    const [showClassPicker, setShowClassPicker] = useState(false);
    const [deleteConfirm, setDeleteConfirm] = useState(false);
    const [discardAudioConfirmOpen, setDiscardAudioConfirmOpen] = useState(false);
    const [discardingAudio, setDiscardingAudio] = useState(false);
    const [showPricingModal, setShowPricingModal] = useState(false);
    const [showShareModal, setShowShareModal] = useState(false);
    const [friends, setFriends] = useState([]);
    const [loadingFriends, setLoadingFriends] = useState(false);
    const [sharingTo, setSharingTo] = useState(null);

    const [generating, setGenerating] = useState(null);
    const [streamingCards, setStreamingCards] = useState([]);
    const [generatingStatus, setGeneratingStatus] = useState('');

    const [showEnhanceBanner, setShowEnhanceBanner] = useState(false);
    const [enhancing, setEnhancing] = useState(false);
    const [retryingEnhancement, setRetryingEnhancement] = useState(false);
    const [enhanceError, setEnhanceError] = useState(null);
    const [audioPath, setAudioPath] = useState(null);
    // Retained audio for a polished note — separate from pre-enhancement tracking so it
    // never accidentally triggers the "discard" flow or gets deleted on cancel.
    const [retainedAudioPath, setRetainedAudioPath] = useState(null);
    const [retainedAudioSignedUrl, setRetainedAudioSignedUrl] = useState(null);
    const [audioPlaying, setAudioPlaying] = useState(false);
    const [audioCurrentTime, setAudioCurrentTime] = useState(0);
    const [audioDuration, setAudioDuration] = useState(0);
    const audioPlayerRef = useRef(null);
    const recordingAssetInputRef = useRef(null);
    const [activeEnhancementJob, setActiveEnhancementJob] = useState(null);
    const [enhancementCompletionRail, setEnhancementCompletionRail] = useState(null);
    const [streamedEnhancementDoc, setStreamedEnhancementDoc] = useState(null);
    const [streamedEnhancementPulseKey, setStreamedEnhancementPulseKey] = useState(0);
    const [prefersReducedMotion, setPrefersReducedMotion] = useState(false);
    const [_enhancementPreviewDoc, setEnhancementPreviewDoc] = useState(null);
    const [enhancementSections, setEnhancementSections] = useState([]);
    const [enhancementSectionsTotal, setEnhancementSectionsTotal] = useState(0);

    const toastRef = useRef(toast);
    const navigateRef = useRef(navigate);
    navigateRef.current = navigate;
    const saveTimerRef = useRef(null);
    const contentRef = useRef(content);
    const titleRef = useRef(title);
    const activeSaveRef = useRef(Promise.resolve(null));
    const enhancementUnsubscribeRef = useRef(null);
    const enhancementPollTimerRef = useRef(null);
    const trackedEnhancementJobIdRef = useRef(null);
    const originalContentRef = useRef(null);
    const originalSavedRef = useRef(true);
    const streamedEnhancementSignatureRef = useRef('');
    const prefersReducedMotionRef = useRef(false);
    const locallyResolvedEnhancementJobsRef = useRef(new Set());
    const savingGraceStateRef = useRef(new Map());
    const resolvedEnhancementRefreshAttemptedRef = useRef(new Set());
    const completionRailTimerRef = useRef(null);
    const enhancementContentAppliedRef = useRef(false);
    const handledJobStatesRef = useRef(new Set());
    // Bumped on every handled job update; an update that awaited (saving branch) checks it so
    // its late continuation cannot undo a newer update, e.g. re-set enhancing after completed.
    const enhancementUpdateSeqRef = useRef(0);
    const completionRefreshAttemptedRef = useRef(new Set());
    const enhancementMetricsRef = useRef({
        clickAt: null,
        ackMs: null,
        firstPhaseMs: null,
        firstPreviewMs: null,
    });

    useEffect(() => {
        toastRef.current = toast;
    }, [toast]);

    useEffect(() => {
        prefersReducedMotionRef.current = prefersReducedMotion;
    }, [prefersReducedMotion]);

    useEffect(() => {
        if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
            return undefined;
        }

        const mediaQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
        const syncPreference = () => setPrefersReducedMotion(mediaQuery.matches);

        syncPreference();

        if (typeof mediaQuery.addEventListener === 'function') {
            mediaQuery.addEventListener('change', syncPreference);
            return () => mediaQuery.removeEventListener('change', syncPreference);
        }

        mediaQuery.addListener(syncPreference);
        return () => mediaQuery.removeListener(syncPreference);
    }, []);

    const recorder = useRecordingSession({
        noteId,
        noteTitle: title || titleRef.current || 'Untitled',
    });

    useEffect(() => {
        if (!noteId) return undefined;
        let cancelled = false;
        api.getStudySignalsForNote(noteId).then((signals) => {
            if (!cancelled) setStudySignals(signals || []);
        }).catch(() => {});
        return () => { cancelled = true; };
    }, [noteId, enhancementCompletionRail?.id]);

    useEffect(() => {
        if (!classId) {
            setRecordingProfile(null);
            return undefined;
        }
        let cancelled = false;
        api.getClassNoteProfile?.(classId).then((profile) => {
            if (!cancelled) setRecordingProfile(profile || null);
        }).catch(() => {});
        return () => { cancelled = true; };
    }, [classId]);

    useEffect(() => {
        if (!recorder.recordingSessionId) {
            setRecordingAssets([]);
            return undefined;
        }
        let cancelled = false;
        api.getRecordingAssets?.(recorder.recordingSessionId).then((assets) => {
            if (!cancelled) setRecordingAssets(assets || []);
        }).catch(() => {});
        return () => { cancelled = true; };
    }, [recorder.recordingSessionId]);

    const { setContextToolbar, clearContextToolbar } = useContext(UIContext) || {};

    const clearEnhancementSubscription = useCallback(() => {
        if (enhancementUnsubscribeRef.current) {
            enhancementUnsubscribeRef.current();
            enhancementUnsubscribeRef.current = null;
        }
    }, []);

    const clearEnhancementPoll = useCallback(() => {
        if (enhancementPollTimerRef.current) {
            window.clearTimeout(enhancementPollTimerRef.current);
            enhancementPollTimerRef.current = null;
        }
    }, []);

    const clearEnhancementCompletionRailTimer = useCallback(() => {
        if (completionRailTimerRef.current) {
            window.clearTimeout(completionRailTimerRef.current);
            completionRailTimerRef.current = null;
        }
    }, []);

    const stopEnhancementTracking = useCallback(() => {
        trackedEnhancementJobIdRef.current = null;
        clearEnhancementPoll();
        clearEnhancementSubscription();
        savingGraceStateRef.current.clear();
    }, [clearEnhancementPoll, clearEnhancementSubscription]);

    const extractText = useCallback((doc) => {
        return extractTextFromDoc(normalizeRichTextDoc(doc)).replace(/\s+/g, ' ').trim();
    }, []);

    // Create a short-lived signed URL whenever the retained audio path changes so the
    // <audio> element can play the recording from Supabase Storage.
    useEffect(() => {
        if (!retainedAudioPath) {
            setRetainedAudioSignedUrl(null);
            return;
        }
        let cancelled = false;
        api.createNoteAudioSignedUrl(retainedAudioPath).then((url) => {
            if (!cancelled) setRetainedAudioSignedUrl(url);
        }).catch(() => {
            if (!cancelled) setRetainedAudioSignedUrl(null);
        });
        return () => { cancelled = true; };
    }, [retainedAudioPath]);

    const resetStreamedEnhancementDoc = useCallback(() => {
        streamedEnhancementSignatureRef.current = '';
        setStreamedEnhancementDoc(null);
    }, []);

    const syncStreamedEnhancementDoc = useCallback((nextDoc) => {
        if (!nextDoc) {
            resetStreamedEnhancementDoc();
            return;
        }

        const normalizedDoc = normalizeRichTextDoc(nextDoc);
        const nextSignature = JSON.stringify(normalizedDoc);

        setStreamedEnhancementDoc(normalizedDoc);

        if (streamedEnhancementSignatureRef.current !== nextSignature) {
            streamedEnhancementSignatureRef.current = nextSignature;
            if (!prefersReducedMotionRef.current) {
                setStreamedEnhancementPulseKey((current) => current + 1);
            }
        }
    }, [resetStreamedEnhancementDoc]);

    const docsMatch = useCallback((leftDoc, rightDoc) => {
        if (!leftDoc || !rightDoc) return false;

        try {
            return JSON.stringify(normalizeRichTextDoc(leftDoc)) === JSON.stringify(normalizeRichTextDoc(rightDoc));
        } catch {
            return false;
        }
    }, []);

    const showEnhancementCompletionRail = useCallback((job) => {
        if (!job?.id) return;

        clearEnhancementCompletionRailTimer();
        setEnhancementCompletionRail({
            id: job.id,
            progress_message: job.progress_message || 'Notes enhanced successfully',
            progress_percent: 100,
        });

        completionRailTimerRef.current = window.setTimeout(() => {
            completionRailTimerRef.current = null;
            setEnhancementCompletionRail((current) => (current?.id === job.id ? null : current));
        }, prefersReducedMotionRef.current ? 0 : 180);
    }, [clearEnhancementCompletionRailTimer]);

    useEffect(() => () => {
        clearEnhancementCompletionRailTimer();
    }, [clearEnhancementCompletionRailTimer]);

    const hydrateEnhancedContentFromNote = useCallback(async (job, fallbackNoteId) => {
        const jobId = job?.id;
        if (!jobId || completionRefreshAttemptedRef.current.has(jobId)) {
            return null;
        }

        completionRefreshAttemptedRef.current.add(jobId);
        const persistedNoteId = job?.result_payload?.note_id || fallbackNoteId;
        if (!persistedNoteId) return null;

        try {
            const note = await api.getNote(persistedNoteId);
            return normalizeOptionalDoc(note?.enhanced_content);
        } catch (error) {
            console.warn('[NoteEditor] Failed to refresh enhanced note content', error?.message || error);
            return null;
        }
    }, []);

    const logEnhancementMetrics = useCallback((job) => {
        const payload = job?.result_payload || {};
        const serverMetrics = payload.metrics || {};
        const clientMetrics = enhancementMetricsRef.current;
        if (clientMetrics.clickAt == null) return;

        console.info('[ai-latency]', {
            ai_job_kind: 'note_enhancement',
            ai_ack_ms: clientMetrics.ackMs,
            ai_first_phase_ms: clientMetrics.firstPhaseMs,
            ai_first_preview_ms: clientMetrics.firstPreviewMs,
            ai_done_ms: Math.round(performance.now() - clientMetrics.clickAt),
            ai_model_stage: serverMetrics.ai_model_stage || null,
            ai_failure_phase: job?.status === 'failed' ? job?.phase || null : null,
        });
    }, []);

    const getTrackedAudioPath = useCallback(() => {
        const localPath = typeof audioPath === 'string' ? audioPath.trim() : '';
        if (localPath) return localPath;

        const recorderPath = typeof recorder.audioPath === 'string' ? recorder.audioPath.trim() : '';
        return recorderPath || null;
    }, [audioPath, recorder.audioPath]);

    const refreshResolvedEnhancementNote = useCallback(async (job, fallbackNoteId) => {
        const jobId = job?.id;
        if (!jobId || resolvedEnhancementRefreshAttemptedRef.current.has(jobId)) {
            return null;
        }

        resolvedEnhancementRefreshAttemptedRef.current.add(jobId);
        const persistedNoteId = job?.result_payload?.note_id || fallbackNoteId;
        if (!persistedNoteId) return null;

        try {
            return await api.getNote(persistedNoteId);
        } catch (error) {
            console.warn('[NoteEditor] Failed to refresh resolved enhanced note', error?.message || error);
            return null;
        }
    }, []);

    const resolveEnhancementLocally = useCallback((job, finalDoc, fallbackNoteId, options = {}) => {
        const { backgroundRefresh = true } = options;
        const jobId = job?.id;
        if (!jobId || locallyResolvedEnhancementJobsRef.current.has(jobId)) {
            return false;
        }

        const resolvedDoc = cloneRichTextDoc(finalDoc || getJobPreviewDoc(job) || EMPTY_RICH_TEXT_DOC);
        if (!resolvedDoc || typeof resolvedDoc !== 'object') {
            return false;
        }

        locallyResolvedEnhancementJobsRef.current.add(jobId);
        savingGraceStateRef.current.delete(jobId);
        completionRefreshAttemptedRef.current.delete(jobId);

        const completionJob = {
            ...job,
            status: 'completed',
            phase: 'done',
            progress_percent: 100,
            progress_message: 'Notes enhanced successfully',
            result_payload: {
                ...(job?.result_payload || {}),
                final_doc: resolvedDoc,
                note_id: job?.result_payload?.note_id || fallbackNoteId || null,
            },
        };

        enhancementContentAppliedRef.current = true;
        setContent(resolvedDoc);
        contentRef.current = resolvedDoc;
        originalContentRef.current = null;
        originalSavedRef.current = true;
        setSaved(true);
        setEnhancing(false);
        setEnhanceError(null);
        setShowEnhanceBanner(false);
        resetStreamedEnhancementDoc();
        setActiveEnhancementJob(null);
        showEnhancementCompletionRail(completionJob);
        setAudioPath(null);
        recorder.setAudioPath(null);
        recorder.setProcessingState('complete');
        stopEnhancementTracking();
        logEnhancementMetrics(completionJob);
        toast.success('Notes enhanced');

        if (backgroundRefresh) {
            void refreshResolvedEnhancementNote(completionJob, fallbackNoteId).then((persistedNote) => {
                if (!persistedNote || !locallyResolvedEnhancementJobsRef.current.has(jobId)) {
                    return;
                }

                const persistedDoc = normalizeOptionalDoc(persistedNote?.enhanced_content || persistedNote?.content);
                if (!persistedNote?.enhanced_content && !docsMatch(persistedDoc, resolvedDoc)) {
                    return;
                }

                const refreshedDoc = cloneRichTextDoc(persistedDoc);
                if (!refreshedDoc || typeof refreshedDoc !== 'object') {
                    return;
                }

                setContent(refreshedDoc);
                contentRef.current = refreshedDoc;

                // Pick up retained audio from the freshly persisted note.
                if (persistedNote.polish_status === 'polished' && persistedNote.audio_url) {
                    setRetainedAudioPath(persistedNote.audio_url);
                }
            });
        }

        return true;
    }, [
        logEnhancementMetrics,
        recorder,
        refreshResolvedEnhancementNote,
        resetStreamedEnhancementDoc,
        showEnhancementCompletionRail,
        stopEnhancementTracking,
        toast,
        docsMatch,
    ]);

    const maybeResolveSavingEnhancementJob = useCallback(async (job, fallbackNoteId, options = {}) => {
        const { countGracePoll = false, allowNoteRead = true } = options;
        if (job?.status !== 'saving') {
            if (job?.id) {
                savingGraceStateRef.current.delete(job.id);
            }
            return false;
        }

        const payload = job?.result_payload || {};
        const finalDoc = getJobFinalDoc(job);
        const persistedNoteId = payload.note_id || fallbackNoteId;

        if (payload.note_persisted && finalDoc) {
            return resolveEnhancementLocally(job, finalDoc, fallbackNoteId);
        }

        if (persistedNoteId && allowNoteRead) {
            try {
                const savedNote = await api.getNote(persistedNoteId);
                const persistedDoc = normalizeOptionalDoc(savedNote?.enhanced_content || savedNote?.content);

                if (savedNote?.enhanced_content && persistedDoc) {
                    return resolveEnhancementLocally(job, persistedDoc, persistedNoteId, {
                        backgroundRefresh: false,
                    });
                }

                if (finalDoc && persistedDoc && docsMatch(persistedDoc, finalDoc)) {
                    return resolveEnhancementLocally(job, finalDoc, persistedNoteId, {
                        backgroundRefresh: false,
                    });
                }
            } catch {
                // Fall through to grace-based local completion.
            }
        }

        if (!countGracePoll || !finalDoc) {
            if (job?.id && !finalDoc) {
                savingGraceStateRef.current.delete(job.id);
            }
            return false;
        }

        const finalDocSignature = JSON.stringify(finalDoc);
        const currentGraceState = savingGraceStateRef.current.get(job.id);
        const nextPollCount = currentGraceState?.signature === finalDocSignature
            ? currentGraceState.polls + 1
            : 1;

        savingGraceStateRef.current.set(job.id, {
            signature: finalDocSignature,
            polls: nextPollCount,
        });

        if (nextPollCount >= ENHANCEMENT_LOCAL_COMPLETION_GRACE_POLLS) {
            return resolveEnhancementLocally(job, finalDoc, persistedNoteId);
        }

        return false;
    }, [docsMatch, resolveEnhancementLocally]);

    const handleEnhancementJobUpdate = useCallback(async (job) => {
        if (job?.id && locallyResolvedEnhancementJobsRef.current.has(job.id)) {
            return;
        }
        const updateSeq = ++enhancementUpdateSeqRef.current;

        setActiveEnhancementJob(job || null);
        const previewDoc = getJobPreviewDoc(job);
        setEnhancementPreviewDoc(previewDoc);
        const payload = job?.result_payload || {};
        if (Array.isArray(payload.preview_sections) && typeof payload.sections_total === 'number') {
            setEnhancementSections(payload.preview_sections.filter(Boolean).map(normalizeRichTextDoc));
            setEnhancementSectionsTotal(payload.sections_total);
        }

        if (!job) {
            setEnhancing(false);
            resetStreamedEnhancementDoc();
            return;
        }

        const metrics = enhancementMetricsRef.current;
        if (metrics.clickAt != null && metrics.firstPhaseMs == null && job.phase && job.phase !== 'accepted') {
            metrics.firstPhaseMs = Math.round(performance.now() - metrics.clickAt);
        }
        if (metrics.clickAt != null && metrics.firstPreviewMs == null && previewDoc) {
            metrics.firstPreviewMs = Math.round(performance.now() - metrics.clickAt);
        }

        if (isEnhancementJobActive(job)) {
            if (job.status === 'saving') {
                const resolvedWhileSaving = await maybeResolveSavingEnhancementJob(job, noteId, {
                    allowNoteRead: Boolean(job?.result_payload?.note_persisted),
                });
                if (resolvedWhileSaving) {
                    return;
                }
                // A newer update (or a local resolve) was handled during the await.
                if (updateSeq !== enhancementUpdateSeqRef.current
                    || (job?.id && locallyResolvedEnhancementJobsRef.current.has(job.id))) {
                    return;
                }
            }
            if (previewDoc) {
                syncStreamedEnhancementDoc(previewDoc);
            }
            setEnhancing(true);
            setShowEnhanceBanner(false);
            setEnhanceError(null);
            if (job.phase === 'uploading_audio') {
                recorder.setProcessingState('uploading');
            } else {
                recorder.setProcessingState('processing');
            }
            return;
        }

        const handledKey = `${job.id}:${job.status}`;
        if (handledJobStatesRef.current.has(handledKey)) {
            return;
        }
        handledJobStatesRef.current.add(handledKey);

        if (job.status === 'completed') {
            let finalDoc = getJobFinalDoc(job);
            if (!finalDoc) {
                finalDoc = await hydrateEnhancedContentFromNote(job, noteId);
            }
            if (!finalDoc) {
                finalDoc = previewDoc;
            }

            if (finalDoc) {
                const normalizedFinalDoc = normalizeRichTextDoc(finalDoc);
                enhancementContentAppliedRef.current = true;
                setContent(normalizedFinalDoc);
                contentRef.current = normalizedFinalDoc;
            }
            originalContentRef.current = null;
            originalSavedRef.current = true;
            setSaved(true);
            setEnhancing(false);
            setEnhanceError(null);
            setShowEnhanceBanner(false);
            resetStreamedEnhancementDoc();
            setEnhancementPreviewDoc(null);
            setEnhancementSections([]);
            setEnhancementSectionsTotal(0);
            setActiveEnhancementJob(null);
            setAudioPath(null);
            recorder.setAudioPath(null);
            recorder.setProcessingState('complete');
            stopEnhancementTracking();
            logEnhancementMetrics(job);
            toast.success('Notes enhanced');
            return;
        }

        if (job.status === 'failed' || job.status === 'cancelled') {
            const pathToClean = job?.result_payload?.audio_path || getTrackedAudioPath();
            if (pathToClean) {
                api.deleteNoteAudio(pathToClean).catch(() => {});
            }
                const restoredContent = cloneRichTextDoc(originalContentRef.current || contentRef.current || EMPTY_RICH_TEXT_DOC);
            if (restoredContent) {
                enhancementContentAppliedRef.current = false;
                setContent(restoredContent);
                contentRef.current = restoredContent;
            }
            setSaved(originalSavedRef.current);
            setEnhancing(false);
            resetStreamedEnhancementDoc();
            setEnhancementPreviewDoc(null);
            setEnhancementSections([]);
            setEnhancementSectionsTotal(0);
            setActiveEnhancementJob(null);
            recorder.setProcessingState('error');
            stopEnhancementTracking();
            logEnhancementMetrics(job);
            setEnhanceError(
                job?.error_payload?.message
                || job?.progress_message
                || 'Enhancement failed',
            );
        }
    }, [
        getTrackedAudioPath,
        hydrateEnhancedContentFromNote,
        logEnhancementMetrics,
        maybeResolveSavingEnhancementJob,
        noteId,
        recorder,
        resetStreamedEnhancementDoc,
        stopEnhancementTracking,
        syncStreamedEnhancementDoc,
        toast,
    ]);

    const hasDiscardableAudio = useCallback(() => (
        Boolean(getTrackedAudioPath() || recorder.getBlob())
    ), [getTrackedAudioPath, recorder]);

    const clearDiscardableAudioState = useCallback(() => {
        recorder.reset();
        recorder.setAudioPath(null);
        setAudioPath(null);
        setShowEnhanceBanner(false);
        setEnhanceError(null);
    }, [recorder]);

    const openDiscardAudioConfirm = useCallback(() => {
        if (!hasDiscardableAudio()) {
            setShowEnhanceBanner(false);
            setEnhanceError(null);
            return;
        }

        setDiscardAudioConfirmOpen(true);
    }, [hasDiscardableAudio]);

    const handleDiscardAudio = useCallback(async () => {
        if (discardingAudio) return;

        setDiscardingAudio(true);
        try {
            const trackedAudioPath = getTrackedAudioPath();
            if (trackedAudioPath) {
                await api.deleteNoteAudio(trackedAudioPath);
            }

            clearDiscardableAudioState();
        } catch (err) {
            toast.error(err?.message || 'Failed to delete audio recording');
        } finally {
            setDiscardAudioConfirmOpen(false);
            setDiscardingAudio(false);
        }
    }, [clearDiscardableAudioState, discardingAudio, getTrackedAudioPath, toast]);

    const processTrackedEnhancementJob = useCallback((jobId, job) => {
        if (!jobId || trackedEnhancementJobIdRef.current !== jobId || !job) {
            return;
        }

        void handleEnhancementJobUpdate(job);
    }, [handleEnhancementJobUpdate]);

    const trackEnhancementJob = useCallback(async (jobId, fallbackJob = null) => {
        if (!jobId) return;

        stopEnhancementTracking();
        locallyResolvedEnhancementJobsRef.current.clear();
        resolvedEnhancementRefreshAttemptedRef.current.delete(jobId);
        trackedEnhancementJobIdRef.current = jobId;
        completionRefreshAttemptedRef.current.delete(jobId);
        savingGraceStateRef.current.delete(jobId);

        enhancementUnsubscribeRef.current = api.subscribeToAiJob(jobId, {
            onUpdate: (job) => processTrackedEnhancementJob(jobId, job),
            onComplete: (job) => processTrackedEnhancementJob(jobId, job),
            onError: (job) => processTrackedEnhancementJob(jobId, job),
        });

        if (fallbackJob) {
            processTrackedEnhancementJob(jobId, fallbackJob);
        }

        try {
            const latestJob = await api.getAiJob(jobId);
            if (latestJob) {
                processTrackedEnhancementJob(jobId, latestJob);
            }
        } catch (error) {
            console.warn('[NoteEditor] Failed to reconcile enhancement job', error?.message || error);
        }
    }, [processTrackedEnhancementJob, stopEnhancementTracking]);

    const handleRetryEnhancementJob = useCallback(async () => {
        const stalledJob = activeEnhancementJob;
        if (!stalledJob?.id || retryingEnhancement) return;

        setRetryingEnhancement(true);
        try {
            const response = await api.createAiJob('note_enhancement', stalledJob.input_payload || {});
            const jobId = response?.jobId || stalledJob.id;
            await trackEnhancementJob(jobId, {
                ...stalledJob,
                id: jobId,
                status: response?.status || 'queued',
                phase: response?.phase || stalledJob.phase || 'accepted',
                progress_message: 'Saved lecture recovery resumed',
                updated_at: new Date().toISOString(),
            });
        } catch (error) {
            toast.error(error?.message || 'Could not retry the enhancement yet');
        } finally {
            setRetryingEnhancement(false);
        }
    }, [activeEnhancementJob, retryingEnhancement, toast, trackEnhancementJob]);

    useEffect(() => {
        api.warmupAiFunctions(
            'generate-deck',
            'generate-guide',
            'generate-exam',
            'enhance-notes',
            'create-ai-job',
            'run-ai-job',
        );
        api.primeEdgeFunctionAuth().catch(() => {});
    }, []);

    useEffect(() => {
        const load = async () => {
            try {
                const classesData = await api.getClasses().catch(() => []);
                setClasses(classesData);

                if (!isNew) {
                    const note = await api.getNote(id);
                    const initialContent = normalizeRichTextDoc(note.enhanced_content || note.content || EMPTY_RICH_TEXT_DOC);
                    const preserveEnhancedContent = enhancementContentAppliedRef.current && contentRef.current;

                    setTitle(note.title || '');
                    setClassId(note.class_id || null);
                    titleRef.current = note.title || '';
                    if (!preserveEnhancedContent) {
                        setContent(initialContent);
                        contentRef.current = initialContent;
                        if (note.polish_status === 'polished' && note.audio_url) {
                            // Retained recording — keep it separate from pre-enhancement tracking.
                            setRetainedAudioPath(note.audio_url);
                            setAudioPath(null);
                        } else {
                            setAudioPath(note.audio_url || null);
                            setRetainedAudioPath(null);
                        }
                    } else if (!note.audio_url) {
                        setAudioPath(null);
                    }
                }
            } catch {
                toastRef.current.error('Failed to load note');
                navigateRef.current('/notes');
            } finally {
                setLoading(false);
            }
        };
        load();
    }, [id, isNew]);

    useEffect(() => {
        const hasAudio = Boolean(recorder.getBlob?.());
        const readyToEnhance = recorder.state === 'stopped'
            || (recorder.state === 'error' && hasAudio);
        if (readyToEnhance && !isEnhancementJobActive(activeEnhancementJob)) {
            setShowEnhanceBanner(true);
        }
    }, [activeEnhancementJob, recorder, recorder.state, recorder.getBlob]);

    useEffect(() => {
        clearEnhancementPoll();

        const trackedJobId = trackedEnhancementJobIdRef.current;
        if (!trackedJobId || !activeEnhancementJob || activeEnhancementJob.id !== trackedJobId || !isEnhancementJobActive(activeEnhancementJob)) {
            return undefined;
        }

        const delay = activeEnhancementJob.status === 'saving' || activeEnhancementJob.phase === 'saving'
            ? ENHANCEMENT_SAVING_POLL_MS
            : ENHANCEMENT_POLL_MS;

        let cancelled = false;
        const pollEnhancement = async () => {
            enhancementPollTimerRef.current = null;
            if (trackedEnhancementJobIdRef.current !== trackedJobId) {
                return;
            }

            try {
                const latestJob = await api.getAiJob(trackedJobId);
                if (latestJob?.status === 'saving') {
                    const resolvedWhileSaving = await maybeResolveSavingEnhancementJob(latestJob, noteId, {
                        countGracePoll: true,
                    });
                    if (resolvedWhileSaving) {
                        return;
                    }
                }
                processTrackedEnhancementJob(trackedJobId, latestJob);
            } catch (error) {
                if (!cancelled && trackedEnhancementJobIdRef.current === trackedJobId) {
                    console.warn('[NoteEditor] Failed to poll enhancement job', error?.message || error);
                    enhancementPollTimerRef.current = window.setTimeout(pollEnhancement, delay);
                }
            }
        };
        enhancementPollTimerRef.current = window.setTimeout(pollEnhancement, delay);

        return () => { cancelled = true; clearEnhancementPoll(); };
    }, [activeEnhancementJob, clearEnhancementPoll, maybeResolveSavingEnhancementJob, noteId, processTrackedEnhancementJob]);

    // The restore effect must run once per note, not whenever the tracking callbacks get
    // a new identity. They change on every job update (recorder.setProcessingState makes a
    // new recorder object), and re-running the effect tore down tracking mid-enhancement:
    // a job that completed in that gap was never re-tracked and the rail stayed stuck
    // (docs/state-machines/findings.md #3, verify-note-enhancement U1/U3).
    const trackEnhancementJobRef = useRef(trackEnhancementJob);
    const stopEnhancementTrackingRef = useRef(stopEnhancementTracking);
    useEffect(() => {
        trackEnhancementJobRef.current = trackEnhancementJob;
        stopEnhancementTrackingRef.current = stopEnhancementTracking;
    }, [trackEnhancementJob, stopEnhancementTracking]);

    useEffect(() => {
        if (!noteId) return undefined;

        let cancelled = false;

        const restoreEnhancementJob = async () => {
            try {
                const [job] = await api.listAiJobs({
                    kind: 'note_enhancement',
                    targetType: 'note',
                    targetId: noteId,
                    statuses: ACTIVE_AI_JOB_STATUSES,
                    limit: 1,
                });

                if (cancelled) return;

                if (job) {
                    trackEnhancementJobRef.current(job.id, job);
                }
            } catch (error) {
                console.warn('[NoteEditor] Failed to restore enhancement job', error?.message || error);
            }
        };

        restoreEnhancementJob();

        return () => {
            cancelled = true;
            stopEnhancementTrackingRef.current();
        };
    }, [noteId]);

    const saveNote = useCallback(async () => {
        if (!noteId && !isNew) return;

        setSaving(true);
        try {
            if (!noteId) {
                const contentSnapshot = cloneRichTextDoc(contentRef.current || EMPTY_RICH_TEXT_DOC);
                const newNote = await api.createNote(
                    titleRef.current || 'Untitled',
                    contentSnapshot,
                    classId,
                );
                setNoteId(newNote.id);
                window.history.replaceState(null, '', `/note/${newNote.id}`);
                setSaved(true);
                return newNote;
            } else {
                const contentSnapshot = cloneRichTextDoc(contentRef.current);
                const updatedNote = await api.updateNote(noteId, {
                    title: titleRef.current || 'Untitled',
                    content: contentSnapshot,
                    class_id: classId,
                });
                setSaved(true);
                return updatedNote;
            }
        } catch {
            toast.error('Failed to save');
            throw new Error('Failed to save');
        } finally {
            setSaving(false);
        }
    }, [classId, isNew, noteId, toast]);

    const commitSave = useCallback(() => {
        saveTimerRef.current = null;
        const pendingSave = saveNote();
        activeSaveRef.current = pendingSave;
        return pendingSave;
    }, [saveNote]);

    const debounceSave = useCallback(() => {
        setSaved(false);
        if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
        saveTimerRef.current = setTimeout(() => {
            commitSave().catch(() => {});
        }, 800);
    }, [commitSave]);

    const handleTitleChange = (e) => {
        const val = e.target.value;
        setTitle(val);
        titleRef.current = val;
        debounceSave();
    };

    const handleContentUpdate = useCallback((json) => {
        const normalizedDoc = normalizeRichTextDoc(json);
        setContent(normalizedDoc);
        contentRef.current = normalizedDoc;
        debounceSave();
    }, [debounceSave]);

    const handleClassChange = async (newClassId) => {
        setClassId(newClassId);
        setShowClassPicker(false);
        if (noteId) {
            try {
                await api.updateNote(noteId, { class_id: newClassId });
            } catch {
                // Ignore class save failures here.
            }
        }
    };

    const flushPendingSave = useCallback(async () => {
        if (saveTimerRef.current) {
            return commitSave();
        }

        if (saving) {
            return activeSaveRef.current;
        }

        if (!saved || !noteId) {
            return commitSave();
        }

        return { id: noteId };
    }, [commitSave, noteId, saved, saving]);

    const handleShareNote = async () => {
        setShowShareModal(true);
        setLoadingFriends(true);
        try {
            const friendsData = await api.getFriends();
            setFriends(friendsData);
        } catch (err) {
            toast.error(err?.message || 'Failed to load friends');
        } finally {
            setLoadingFriends(false);
        }
    };

    const handleSendNoteToFriend = async (friendId) => {
        if (sharingTo) return;
        setSharingTo(friendId);

        try {
            const savedNote = await flushPendingSave();
            const sharedNoteId = savedNote?.id || noteId;
            const contentSnapshot = cloneRichTextDoc(contentRef.current);

            await api.sendMessage(
                friendId,
                buildShareMessageContent('note', titleRef.current || 'Untitled'),
                'note',
                serializeSharedPayload({
                    kind: 'note',
                    sourceId: sharedNoteId,
                    title: titleRef.current || 'Untitled',
                    previewText: buildSharedPreviewText(contentSnapshot),
                })
            );

            toast.success('Note shared successfully!');
            setShowShareModal(false);
        } catch (err) {
            toast.error(err?.message || 'Failed to share note');
        } finally {
            setSharingTo(null);
        }
    };

    const handleMicToggle = async () => {
        if (recorder.isAnotherNoteRecording) {
            return;
        }

        if (recorder.state === 'recording' || recorder.state === 'paused') {
            recorder.stop();
            return;
        }

        if (recorder.state !== 'idle' && recorder.state !== 'error') {
            return;
        }

        let resolvedNoteId = noteId;

        if (!resolvedNoteId) {
            setSaving(true);
            try {
                const newNote = await api.createNote(
                    titleRef.current || 'Untitled',
                    cloneRichTextDoc(contentRef.current || EMPTY_RICH_TEXT_DOC),
                    classId,
                );
                resolvedNoteId = newNote.id;
                setNoteId(newNote.id);
                window.history.replaceState(null, '', `/note/${newNote.id}`);
                setSaved(true);
            } catch {
                toast.error('Save note before recording');
                setSaving(false);
                return;
            }
            setSaving(false);
        }

        const selectedClassData = classes.find((candidate) => candidate.id === classId);
        const [profile, memoryTerms] = classId
            ? await Promise.all([
                api.getClassNoteProfile?.(classId).catch(() => null),
                api.getClassMemoryTerms?.(classId).catch(() => []),
            ])
            : [null, []];
        if (profile?.recording_policy_status === 'restricted') {
            toast.error('Recording is marked as restricted for this class. Update the class recording policy before starting.');
            return;
        }
        setRecordingProfile(profile || null);
        await recorder.start(resolvedNoteId, titleRef.current || 'Untitled', {
            classId,
            sessionKind: 'lecture',
            includeTabAudio,
            languageConfig: {
                primary: profile?.primary_language || 'en',
                secondary: profile?.secondary_languages || [],
            },
            keyterms: [
                selectedClassData?.name,
                selectedClassData?.subject,
                ...(memoryTerms || []).flatMap((term) => [term.corrected_form, term.term]),
            ].filter(Boolean).slice(0, 100),
        });
    };

    const handleRecordingAssetUpload = useCallback(async (event) => {
        const files = [...(event.target.files || [])];
        event.target.value = '';
        if (!files.length || !recorder.recordingSessionId || assetUploading) return;

        setAssetUploading(true);
        try {
            const uploaded = [];
            for (const file of files) {
                const extractedText = file.type === 'application/pdf'
                    ? await extractPdfText(file)
                    : null;
                uploaded.push(await api.uploadRecordingAsset(recorder.recordingSessionId, file, {
                    capturedAtMs: recorder.duration * 1000,
                    extractedText,
                }));
            }
            setRecordingAssets((current) => [...current, ...uploaded]);
            toast.success(`${uploaded.length} class source${uploaded.length === 1 ? '' : 's'} added`);
        } catch (error) {
            toast.error(error?.message || 'Could not add this class source');
        } finally {
            setAssetUploading(false);
        }
    }, [assetUploading, recorder.duration, recorder.recordingSessionId, toast]);

    const handleRecordingMark = useCallback(async () => {
        if (!recorder.recordingSessionId) return;
        try {
            await api.createRecordingMark(recorder.recordingSessionId, recorder.duration * 1000);
            toast.success('Moment marked');
        } catch {
            toast.error('Could not mark this moment');
        }
    }, [recorder.duration, recorder.recordingSessionId, toast]);

    const handleTranscriptCorrection = useCallback(async (segment) => {
        if (!recorder.recordingSessionId || !segment?.id) return;
        try {
            await api.correctTranscriptSegment(segment.id, {
                sessionId: recorder.recordingSessionId,
                correctedText: segment.correctedText,
                originalText: segment.originalText,
                speakerRole: segment.speakerRole,
                revision: segment.revision || 1,
                classId,
            });
            toast.success('Transcript correction saved');
        } catch {
            toast.error('Could not save transcript correction');
        }
    }, [classId, recorder.recordingSessionId, toast]);

    const handleStudySignalUpdate = useCallback(async (signalId, updates) => {
        const previous = studySignals;
        setStudySignals((current) => current.map((signal) => (
            signal.id === signalId ? { ...signal, ...updates } : signal
        )));
        try {
            await api.updateStudySignal(signalId, updates);
        } catch {
            setStudySignals(previous);
            toast.error('Could not update study signal');
        }
    }, [studySignals, toast]);

    const handleRetentionToggle = useCallback(async () => {
        if (!recorder.recordingSessionId) return;
        const next = !keepRecordingFor30Days;
        setKeepRecordingFor30Days(next);
        try {
            await api.updateRecordingSession(recorder.recordingSessionId, {
                audioRetentionPolicy: next ? 'keep_30_days' : 'standard',
            });
        } catch {
            setKeepRecordingFor30Days(!next);
            toast.error('Could not update audio retention');
        }
    }, [keepRecordingFor30Days, recorder.recordingSessionId, toast]);

    const handleUndoEnhancement = useCallback(async () => {
        if (!noteId) return;
        try {
            const restored = await api.undoLatestAudioEnhancement(noteId);
            const restoredDoc = normalizeRichTextDoc(restored?.content || EMPTY_RICH_TEXT_DOC);
            contentRef.current = restoredDoc;
            setContent(restoredDoc);
            setStreamedEnhancementDoc(null);
            setEnhancementCompletionRail(null);
            setSaved(true);
            toast.success('Enhancement undone');
        } catch (error) {
            toast.error(error?.message || 'Could not restore the previous note');
        }
    }, [noteId, toast]);

    const handleEnhance = async () => {
        const recordingSessionId = recorder.recordingSessionId;
        const blob = recorder.getBlob();
        if (!recordingSessionId && !blob) {
            toast.error('No recording found. Please record again.');
            return;
        }
        if (!noteId) return;

        const MAX_AUDIO_BYTES = 24 * 1024 * 1024; // 24MB — 1MB below Groq's 25MB limit
        if (!recordingSessionId && blob.size > MAX_AUDIO_BYTES) {
            setEnhanceError('Recording is too large to process (max ~90 min at standard quality). Please try a shorter recording.');
            return;
        }

        locallyResolvedEnhancementJobsRef.current.clear();
        resolvedEnhancementRefreshAttemptedRef.current.clear();
        savingGraceStateRef.current.clear();
        enhancementContentAppliedRef.current = false;
        clearEnhancementCompletionRailTimer();
        setEnhancementCompletionRail(null);
        originalContentRef.current = cloneRichTextDoc(contentRef.current || EMPTY_RICH_TEXT_DOC);
        originalSavedRef.current = saved;
        resetStreamedEnhancementDoc();
        setEnhancing(true);
        setEnhanceError(null);
        setShowEnhanceBanner(false);
        recorder.setProcessingState('uploading');
        enhancementMetricsRef.current = {
            clickAt: performance.now(),
            ackMs: null,
            firstPhaseMs: null,
            firstPreviewMs: null,
        };

        setActiveEnhancementJob({
            id: 'pending-note-enhancement',
            status: 'queued',
            phase: recordingSessionId ? 'processing_media' : 'uploading_audio',
            progress_percent: 2,
            progress_message: ENHANCEMENT_PHASE_LABELS.uploading_audio,
            result_payload: {},
        });
        setEnhancementPreviewDoc(null);
        setEnhancementSections([]);
        setEnhancementSectionsTotal(0);

        try {
            const userNotesSnapshot = extractText(contentRef.current).trim() || null;
            const selectedClassData = classes.find((c) => c.id === classId);
            const selectedClassName = selectedClassData?.name || null;
            let jobResponse;
            if (recordingSessionId) {
                jobResponse = await api.enhanceRecordedNote({
                    noteId,
                    sessionId: recordingSessionId,
                    userNotes: userNotesSnapshot || '',
                    titleSnapshot: titleRef.current || 'Untitled',
                    className: selectedClassName,
                    subject: selectedClassData?.subject || null,
                    preferredFormat: recordingProfile?.preferred_format || 'auto',
                });
            } else {
                const uploadResult = await api.uploadNoteAudio(noteId, blob);
                const storagePath = uploadResult.path;
                setAudioPath(storagePath);
                recorder.setAudioPath(storagePath);
                jobResponse = await api.createAiJob('note_enhancement', {
                    noteId,
                    audioPath: storagePath,
                    userNotesSnapshot,
                    titleSnapshot: titleRef.current || 'Untitled',
                    className: selectedClassName,
                    subject: selectedClassData?.subject || null,
                });
            }

            enhancementMetricsRef.current.ackMs = Math.round(
                performance.now() - enhancementMetricsRef.current.clickAt,
            );

            await trackEnhancementJob(jobResponse.jobId, {
                id: jobResponse.jobId,
                status: jobResponse.status,
                phase: jobResponse.phase,
                progress_message: getEnhancementStatusText(jobResponse),
                result_payload: {},
            });
        } catch (err) {
            stopEnhancementTracking();
            setActiveEnhancementJob(null);
            resetStreamedEnhancementDoc();
            setEnhancementPreviewDoc(null);
            setEnhancementSections([]);
            setEnhancementSectionsTotal(0);
            setEnhancing(false);
            recorder.setProcessingState('error');
            if (err.status === 429) {
                setShowPricingModal(true);
            } else {
                setEnhanceError(err.message || 'Enhancement failed');
            }
        }
    };

    // Text-only enhancement: clean up and enrich the user's typed notes without a recording.
    // Runs the same enhancement job (no audioPath) and reuses the streamed-preview/apply flow.
    const handleEnhanceText = async () => {
        const text = extractText(contentRef.current).trim();
        if (!text) {
            toast.error('Add some notes to enhance');
            return;
        }

        // Ensure the note is persisted so the job can write the enhanced doc back into it.
        let resolvedNoteId = noteId;
        if (!resolvedNoteId) {
            try {
                const savedNote = await flushPendingSave();
                resolvedNoteId = savedNote?.id || noteId;
            } catch {
                // fall through to the guard below
            }
        }
        if (!resolvedNoteId) {
            toast.error('Could not save note. Please try again.');
            return;
        }

        locallyResolvedEnhancementJobsRef.current.clear();
        resolvedEnhancementRefreshAttemptedRef.current.clear();
        savingGraceStateRef.current.clear();
        enhancementContentAppliedRef.current = false;
        clearEnhancementCompletionRailTimer();
        setEnhancementCompletionRail(null);
        originalContentRef.current = cloneRichTextDoc(contentRef.current || EMPTY_RICH_TEXT_DOC);
        originalSavedRef.current = saved;
        resetStreamedEnhancementDoc();
        setEnhancing(true);
        setEnhanceError(null);
        setShowEnhanceBanner(false);
        enhancementMetricsRef.current = {
            clickAt: performance.now(),
            ackMs: null,
            firstPhaseMs: null,
            firstPreviewMs: null,
        };

        setActiveEnhancementJob({
            id: 'pending-note-enhancement',
            status: 'queued',
            phase: 'drafting',
            progress_percent: 2,
            progress_message: 'Enhancing your notes',
            result_payload: {},
        });
        setEnhancementPreviewDoc(null);
        setEnhancementSections([]);
        setEnhancementSectionsTotal(0);

        try {
            const selectedClassData = classes.find((c) => c.id === classId);
            const jobResponse = await api.createAiJob('note_enhancement', {
                noteId: resolvedNoteId,
                userNotesSnapshot: text,
                titleSnapshot: titleRef.current || 'Untitled',
                className: selectedClassData?.name || null,
                subject: selectedClassData?.subject || null,
            });

            enhancementMetricsRef.current.ackMs = Math.round(
                performance.now() - enhancementMetricsRef.current.clickAt,
            );

            await trackEnhancementJob(jobResponse.jobId, {
                id: jobResponse.jobId,
                status: jobResponse.status,
                phase: jobResponse.phase,
                progress_message: getEnhancementStatusText(jobResponse),
                result_payload: {},
            });
        } catch (err) {
            stopEnhancementTracking();
            setActiveEnhancementJob(null);
            resetStreamedEnhancementDoc();
            setEnhancementPreviewDoc(null);
            setEnhancementSections([]);
            setEnhancementSectionsTotal(0);
            setEnhancing(false);
            if (err.status === 429) {
                setShowPricingModal(true);
            } else {
                setEnhanceError(err.message || 'Enhancement failed');
            }
        }
    };

    const handleGenerateFlashcards = async () => {
        const text = extractText(contentRef.current);
        if (!text.trim()) {
            toast.error('Note is empty');
            return;
        }

        setGenerating('flashcards');
        setStreamingCards([]);
        try {
            const selectedClassName = classes.find((c) => c.id === classId)?.name || null;
            const stream = await api.generateAiDeckStream(
                text,
                null,
                `${titleRef.current || 'Note'} - Practice Deck`,
                classId,
                selectedClassName,
                null,
                noteId,
            );

            const parser = createArrayStreamParser((card) => {
                setStreamingCards((prev) => [...prev, card]);
            });

            for await (const event of stream.chunks()) {
                if (event.type === 'chunk') {
                    parser.feed(event.data.text);
                } else if (event.type === 'error') {
                    const error = new Error(event.data.message);
                    error.status = event.data.status;
                    error.canWatchAd = event.data.canWatchAd;
                    throw error;
                } else if (event.type === 'done') {
                    toast.success(`Generated ${event.data.card_count} flashcards!`);
                    navigate(`/deck/${event.data.deck_id}`);
                    return;
                }
            }
        } catch (err) {
            if (err.status === 429) setShowPricingModal(true);
            else toast.error(err.message || 'Failed to generate flashcards');
        } finally {
            setGenerating(null);
            setStreamingCards([]);
        }
    };

    const handleGenerateGuide = async () => {
        const text = extractText(contentRef.current);
        if (!text.trim()) {
            toast.error('Note is empty');
            return;
        }

        setGenerating('guide');
        setGeneratingStatus('Drafting tutor session');
        try {
            const selectedClassName = classes.find((c) => c.id === classId)?.name || null;
            const stream = await api.generateAiGuideStream(
                text,
                null,
                `${titleRef.current || 'Note'} Tutor Session`,
                noteId,
                classId,
                selectedClassName,
            );

            for await (const event of stream.chunks()) {
                if (event.type === 'chunk') {
                    if (event.data.text.includes('"mini_quiz"')) {
                        setGeneratingStatus('Adding checkpoints');
                    } else if (event.data.text.includes('"common_traps"')) {
                        setGeneratingStatus('Polishing review cues');
                    }
                } else if (event.type === 'error') {
                    const error = new Error(event.data.message);
                    error.status = event.data.status;
                    error.canWatchAd = event.data.canWatchAd;
                    error.code = event.data.code;
                    throw error;
                } else if (event.type === 'done') {
                    toast.success('Tutor session generated!');
                    navigate(`/guide/${event.data.guide_id}`);
                    return;
                }
            }
        } catch (err) {
            // Pricing modal only for genuine entitlement exhaustion — provider throttling
            // (503/rate_limit_exceeded) and our rate limiter just show a retry toast.
            if (err.code === 'QUOTA_EXCEEDED') setShowPricingModal(true);
            else toast.error(err.message || 'Failed to generate tutor session');
        } finally {
            setGenerating(null);
            setGeneratingStatus('');
        }
    };

    const handleGenerateExam = async () => {
        const text = extractText(contentRef.current);
        if (!text.trim()) {
            toast.error('Note is empty');
            return;
        }

        setGenerating('exam');
        setStreamingCards([]);
        try {
            const selectedClassName = classes.find((c) => c.id === classId)?.name || null;
            const stream = await api.generateAiExamStream(
                text,
                null,
                `${titleRef.current || 'Note'} Exam`,
                'notes',
                noteId,
                classId,
                selectedClassName,
            );

            const parser = createArrayStreamParser((question) => {
                setStreamingCards((prev) => [...prev, question]);
            });

            for await (const event of stream.chunks()) {
                if (event.type === 'chunk') {
                    parser.feed(event.data.text);
                } else if (event.type === 'error') {
                    const error = new Error(event.data.message);
                    error.status = event.data.status;
                    error.canWatchAd = event.data.canWatchAd;
                    throw error;
                } else if (event.type === 'done') {
                    toast.success(`Generated ${event.data.question_count} questions!`);
                    navigate(`/exam/${event.data.exam_id}`);
                    return;
                }
            }
        } catch (err) {
            if (err.status === 429) setShowPricingModal(true);
            else toast.error(err.message || 'Failed to generate exam');
        } finally {
            setGenerating(null);
            setStreamingCards([]);
        }
    };

    const handleDelete = async () => {
        if (!noteId) {
            navigate('/notes');
            return;
        }
        try {
            await api.deleteNote(noteId);
            toast.success('Note deleted');
            navigate('/notes');
        } catch (err) {
            toast.error(err?.message || 'Failed to delete');
        }
    };

    // Refs for handlers so the context toolbar effect doesn't need them as deps
    const handleMicToggleRef = useRef(handleMicToggle);
    handleMicToggleRef.current = handleMicToggle;
    const handleGenerateFlashcardsRef = useRef(handleGenerateFlashcards);
    handleGenerateFlashcardsRef.current = handleGenerateFlashcards;
    const handleGenerateGuideRef = useRef(handleGenerateGuide);
    handleGenerateGuideRef.current = handleGenerateGuide;
    const handleGenerateExamRef = useRef(handleGenerateExam);
    handleGenerateExamRef.current = handleGenerateExam;

    // Push study tools into bottom nav context toolbar (mobile)
    useEffect(() => {
        if (!setContextToolbar) return;

        const isRec = recorder.state === 'recording' || recorder.state === 'paused';
        const recProcessing = recorder.state === 'uploading' || recorder.state === 'processing';
        const enhLocked = isEnhancementJobActive(activeEnhancementJob);
        const micOff = recorder.isAnotherNoteRecording || enhancing || enhLocked || !!generating || recProcessing;
        const genOff = enhLocked || !!generating;

        setContextToolbar([
            {
                id: 'audio',
                label: isRec ? formatRecordingDuration(recorder.duration)
                    : recProcessing ? 'Processing'
                    : 'Audio',
                icon: isRec ? WaveformBars : recProcessing ? Loader2 : Mic,
                onClick: () => handleMicToggleRef.current(),
                disabled: micOff,
                active: isRec,
                loading: recProcessing,
            },
            {
                id: 'flashcards',
                label: generating === 'flashcards' && streamingCards.length > 0
                    ? `${streamingCards.length} cards` : 'Flashcards',
                icon: generating === 'flashcards' ? Loader2 : Layers,
                onClick: () => handleGenerateFlashcardsRef.current(),
                disabled: genOff,
                active: false,
                loading: generating === 'flashcards',
            },
            {
                id: 'guide',
                label: generating === 'guide' && generatingStatus ? generatingStatus : 'Tutor Session',
                icon: generating === 'guide' ? Loader2 : BookOpen,
                onClick: () => handleGenerateGuideRef.current(),
                disabled: genOff,
                active: false,
                loading: generating === 'guide',
            },
            {
                id: 'exam',
                label: generating === 'exam' && streamingCards.length > 0
                    ? `${streamingCards.length} questions` : 'Mock Exam',
                icon: generating === 'exam' ? Loader2 : ClipboardCheck,
                onClick: () => handleGenerateExamRef.current(),
                disabled: genOff,
                active: false,
                loading: generating === 'exam',
            },
        ]);
    }, [
        setContextToolbar,
        recorder.state, recorder.duration, recorder.isAnotherNoteRecording,
        enhancing, activeEnhancementJob, generating, generatingStatus, streamingCards,
    ]);

    // Clear context toolbar on unmount
    useEffect(() => {
        return () => clearContextToolbar?.();
    }, [clearContextToolbar]);

    if (loading) {
        return (
            <div className="min-h-screen flex items-center justify-center">
                <Loader2 className="w-8 h-8 text-claude-accent animate-spin" />
            </div>
        );
    }

    const selectedClass = classes.find((c) => c.id === classId);
    const isRecording = recorder.state === 'recording' || recorder.state === 'paused';
    const isRecordingInAnotherNote = recorder.isAnotherNoteRecording;
    const enhancementLocked = isEnhancementJobActive(activeEnhancementJob);
    const micDisabled = isRecordingInAnotherNote || enhancing || enhancementLocked || !!generating || recorder.state === 'uploading' || recorder.state === 'processing';
    const generationDisabled = enhancementLocked || !!generating;
    const visibleEnhancementRail = enhancementLocked ? activeEnhancementJob : enhancementCompletionRail;
    const enhancementStatusText = visibleEnhancementRail?.progress_message || getEnhancementStatusText(visibleEnhancementRail);
    const enhancementProgressPercent = visibleEnhancementRail?.progress_percent ?? null;
    const enhancementRailIsCompleting = !enhancementLocked && Boolean(enhancementCompletionRail);
    const enhancementJobIsStalled = enhancementLocked && isEnhancementJobStalled(activeEnhancementJob);
    const editorContent = streamedEnhancementDoc ?? content;
    const showImportSweep = enhancementLocked && streamedEnhancementDoc && !prefersReducedMotion;
    const supportsTabAudio = !isRecording
        && typeof navigator !== 'undefined'
        && typeof navigator.mediaDevices?.getDisplayMedia === 'function';

    const micLabel = isRecording
        ? `Stop recording (${formatRecordingDuration(recorder.duration)})`
        : isRecordingInAnotherNote ? `Recording in ${recorder.activeNoteTitle || 'another note'}`
        : recorder.state === 'uploading' ? 'Uploading audio'
        : recorder.state === 'processing' ? enhancementStatusText
        : 'Record lecture';

    return (
        <>
            <div className="relative min-h-screen pb-8">
                <PricingModal isOpen={showPricingModal} onClose={() => setShowPricingModal(false)} />
                <ConfirmModal
                    isOpen={deleteConfirm}
                    title="Delete this note?"
                    message="This note will be permanently deleted."
                    onConfirm={handleDelete}
                    onCancel={() => setDeleteConfirm(false)}
                />
                <ConfirmModal
                    isOpen={discardAudioConfirmOpen}
                    title="Discard this recording?"
                    message="This removes the captured audio for this note. You’ll need to record again to enhance from audio."
                    confirmText={discardingAudio ? 'Discarding...' : 'Discard audio'}
                    cancelText="Keep audio"
                    onConfirm={handleDiscardAudio}
                    onCancel={() => {
                        if (!discardingAudio) {
                            setDiscardAudioConfirmOpen(false);
                        }
                    }}
                />
                <ShareToFriendModal
                    isOpen={showShareModal}
                    onClose={() => setShowShareModal(false)}
                    friends={friends}
                    loading={loadingFriends}
                    sendingTo={sharingTo}
                    onSend={handleSendNoteToFriend}
                    resourceLabel="Note"
                    resourceTitle={title || 'Untitled'}
                />

                <div className="sticky top-0 z-30 bg-claude-bg/80 backdrop-blur-md border-b border-claude-border/10 px-4 pt-3 pb-2">
                    <div className="flex items-center justify-between max-w-3xl mx-auto mb-2">
                        <button onClick={() => navigate('/notes')} className="flex items-center gap-1 text-claude-secondary hover:text-claude-accent transition-colors tap-action">
                            <ChevronLeft className="w-5 h-5" />
                            <span className="text-[10px] font-mono font-bold uppercase tracking-widest hidden sm:inline">Notes</span>
                        </button>

                        <div className="flex items-center gap-3">
                            <div className="flex items-center gap-1.5">
                                {saving ? (
                                    <Loader2 className="w-3.5 h-3.5 text-claude-secondary animate-spin" />
                                ) : saved ? (
                                    <Check className="w-3.5 h-3.5 text-claude-accent" />
                                ) : null}
                                <span className="text-[9px] font-mono uppercase tracking-widest text-claude-secondary">
                                    {saving ? 'Saving' : saved ? 'Saved' : 'Unsaved'}
                                </span>
                            </div>
                            <button onClick={handleShareNote} className="p-2 text-claude-secondary hover:text-claude-accent transition-colors tap-action" aria-label="Share note">
                                <Share2 className="w-4 h-4" />
                            </button>
                            <button type="button" aria-label="Delete note" onClick={() => setDeleteConfirm(true)} className="p-2 text-claude-secondary hover:text-red-400 transition-colors tap-action">
                                <Trash2 className="w-4 h-4" />
                            </button>
                        </div>
                    </div>

                    <div className="max-w-3xl mx-auto hidden md:flex items-center gap-1.5 overflow-x-auto scrollbar-hide">
                        <button
                            onClick={handleMicToggle}
                            disabled={micDisabled}
                            aria-label={micLabel}
                            className={`inline-flex items-center gap-1.5 px-3 min-h-[36px] rounded-lg text-[10px] font-mono font-bold uppercase tracking-wider glass-panel border transition-all tap-action shrink-0 disabled:opacity-50 ${
                                isRecording
                                    ? 'text-claude-accent border-claude-accent/40 bg-claude-accent/10'
                                    : 'border-claude-border text-claude-secondary hover:text-claude-accent hover:border-claude-accent/30'
                            }`}
                        >
                            {isRecording ? (
                                <><WaveformBars /><span className="tabular-nums">{formatRecordingDuration(recorder.duration)}</span></>
                            ) : recorder.state === 'uploading' || recorder.state === 'processing' ? (
                                <><Loader2 className="w-3.5 h-3.5 animate-spin" /><span>Processing</span></>
                            ) : (
                                <><Mic className="w-3.5 h-3.5" /><span>Audio</span></>
                            )}
                        </button>

                        {!showEnhanceBanner && (
                            <button
                                onClick={handleEnhanceText}
                                disabled={enhancing || enhancementLocked}
                                className="inline-flex items-center gap-1.5 px-3 min-h-[36px] rounded-lg text-[10px] font-mono font-bold uppercase tracking-wider glass-panel border border-claude-accent/30 text-claude-accent hover:border-claude-accent/60 transition-all tap-action shrink-0 disabled:opacity-50"
                            >
                                {enhancing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
                                <span>Enhance</span>
                            </button>
                        )}

                        <button
                            onClick={handleGenerateFlashcards}
                            disabled={generationDisabled}
                            className="inline-flex items-center gap-1.5 px-3 min-h-[36px] rounded-lg text-[10px] font-mono font-bold uppercase tracking-wider glass-panel border border-claude-border text-claude-secondary hover:text-claude-accent hover:border-claude-accent/30 transition-all tap-action shrink-0 disabled:opacity-50"
                        >
                            {generating === 'flashcards' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Layers className="w-3.5 h-3.5" />}
                            <span>{generating === 'flashcards' && streamingCards.length > 0 ? `${streamingCards.length} cards` : 'Flashcards'}</span>
                        </button>

                        <button
                            onClick={handleGenerateGuide}
                            disabled={generationDisabled}
                            className="inline-flex items-center gap-1.5 px-3 min-h-[36px] rounded-lg text-[10px] font-mono font-bold uppercase tracking-wider glass-panel border border-claude-border text-claude-secondary hover:text-claude-accent hover:border-claude-accent/30 transition-all tap-action shrink-0 disabled:opacity-50"
                        >
                            {generating === 'guide' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <BookOpen className="w-3.5 h-3.5" />}
                            <span>{generating === 'guide' && generatingStatus ? generatingStatus : 'Tutor Session'}</span>
                        </button>

                        <button
                            onClick={handleGenerateExam}
                            disabled={generationDisabled}
                            className="inline-flex items-center gap-1.5 px-3 min-h-[36px] rounded-lg text-[10px] font-mono font-bold uppercase tracking-wider glass-panel border border-claude-border text-claude-secondary hover:text-claude-accent hover:border-claude-accent/30 transition-all tap-action shrink-0 disabled:opacity-50"
                        >
                            {generating === 'exam' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ClipboardCheck className="w-3.5 h-3.5" />}
                            <span>{generating === 'exam' && streamingCards.length > 0 ? `${streamingCards.length} questions` : 'Mock Exam'}</span>
                        </button>
                    </div>
                </div>

                <div className="max-w-3xl mx-auto px-4 pt-6">
                    {recorder.state === 'error' && recorder.error === 'update_required' && (
                        <div
                            role="alert"
                            className="mb-4 rounded-xl border border-amber-400/35 bg-amber-400/10 px-4 py-3"
                        >
                            <p className="font-mono text-[10px] font-bold uppercase tracking-[0.16em] text-amber-300">
                                Update Riven to record classes
                            </p>
                            <p className="mt-1 text-[12px] leading-relaxed text-claude-text">
                                This version cannot use the new reliable classroom recorder. Your notes are still available; update the app to start a new recording.
                            </p>
                        </div>
                    )}
                    {supportsTabAudio && (recorder.state === 'idle' || recorder.state === 'error') && (
                        <label className="mb-3 flex cursor-pointer items-center gap-2 rounded-xl border border-claude-border/40 bg-claude-surface/35 px-3 py-2 text-[11px] text-claude-secondary">
                            <input
                                type="checkbox"
                                checked={includeTabAudio}
                                onChange={(event) => setIncludeTabAudio(event.target.checked)}
                                className="accent-claude-accent"
                            />
                            Also capture audio from a shared browser tab (select “Share tab audio” when prompted)
                        </label>
                    )}
                    {(recorder.state === 'recording' || recorder.state === 'paused' || recorder.state === 'reconnecting') && recorder.isActiveNote && (
                        <RecordingRail recorder={recorder} onMark={handleRecordingMark} />
                    )}
                    {recorder.recordingSessionId && recorder.isActiveNote && ['recording', 'paused', 'reconnecting', 'stopped'].includes(recorder.state) && (
                        <div className="mb-4 flex flex-wrap items-center gap-2 rounded-xl border border-claude-border/35 bg-claude-surface/35 px-3 py-2">
                            <input
                                ref={recordingAssetInputRef}
                                type="file"
                                accept="image/png,image/jpeg,image/webp,application/pdf"
                                multiple
                                className="hidden"
                                onChange={handleRecordingAssetUpload}
                            />
                            <button
                                type="button"
                                disabled={assetUploading}
                                onClick={() => recordingAssetInputRef.current?.click()}
                                className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-claude-border px-2.5 font-mono text-[9px] font-bold uppercase tracking-wider text-claude-text hover:border-claude-accent/40 disabled:opacity-50"
                            >
                                {assetUploading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Paperclip className="h-3.5 w-3.5" />}
                                Add photo or PDF
                            </button>
                            <span className="text-[11px] text-claude-secondary">
                                {recordingAssets.length
                                    ? `${recordingAssets.length} timestamped class source${recordingAssets.length === 1 ? '' : 's'}`
                                    : 'Attach the board, slides, diagrams, or handouts at the moment they appear.'}
                            </span>
                        </div>
                    )}
                    {recorder.state === 'stopped' && recorder.isActiveNote && recorder.transcriptSegments?.length > 0 && (
                        <TranscriptReview segments={recorder.transcriptSegments} onCorrect={handleTranscriptCorrection} />
                    )}
                    <StudySignalsPanel signals={studySignals} onUpdate={handleStudySignalUpdate} />
                    <AnimatePresence>
                        {isRecordingInAnotherNote && (
                            <motion.div
                                initial={{ opacity: 0, y: -8 }}
                                animate={{ opacity: 1, y: 0 }}
                                exit={{ opacity: 0, y: -8 }}
                                className="mb-4 flex items-center justify-between gap-3 rounded-xl border border-claude-accent/25 bg-claude-surface/65 px-3 py-3"
                            >
                                <div className="min-w-0">
                                    <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-claude-accent">Lecture Recording Active</p>
                                    <p className="mt-1 text-[12px] text-claude-text">
                                        {recorder.activeNoteTitle || 'Another note'} is still recording. Jump back there to stop or review it.
                                    </p>
                                </div>
                                <button
                                    type="button"
                                    onClick={recorder.goToActiveNote}
                                    className="shrink-0 rounded-lg bg-claude-accent px-3 py-2 text-[10px] font-mono font-bold uppercase tracking-[0.16em] text-claude-bg transition-colors hover:bg-claude-accent/90 tap-action"
                                >
                                    Back to recording
                                </button>
                            </motion.div>
                        )}
                    </AnimatePresence>

                    <AnimatePresence>
                        {showEnhanceBanner && !enhancementLocked && (
                            <motion.div
                                initial={{ opacity: 0, y: -8 }}
                                animate={{ opacity: 1, y: 0 }}
                                exit={{ opacity: 0, y: -8 }}
                                className="mb-4 p-3 rounded-xl glass-panel border border-claude-accent/20 flex items-center justify-between gap-3"
                            >
                                <div className="flex items-center gap-2">
                                    <Sparkles className="w-4 h-4 text-claude-accent shrink-0" />
                                    <span className="text-[11px] font-mono text-claude-text">
                                        {recorder.duration < 10
                                            ? 'Recording may be too short for reliable notes'
                                            : 'Lecture captured - enhance your notes'}
                                    </span>
                                </div>
                                <div className="flex items-center gap-2">
                                    {recorder.recordingSessionId && (
                                        <button
                                            type="button"
                                            onClick={handleRetentionToggle}
                                            className={`rounded-lg border px-2.5 py-1.5 font-mono text-[9px] font-bold uppercase tracking-wider transition-colors ${keepRecordingFor30Days
                                                ? 'border-claude-accent/50 bg-claude-accent/10 text-claude-accent'
                                                : 'border-claude-border text-claude-secondary hover:text-claude-text'}`}
                                            title="Audio is deleted 24 hours after enhancement unless kept"
                                        >
                                            {keepRecordingFor30Days ? 'Keeping 30 days' : 'Keep audio 30 days'}
                                        </button>
                                    )}
                                    <button
                                        onClick={handleEnhance}
                                        disabled={enhancing}
                                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[10px] font-mono font-bold uppercase tracking-wider bg-claude-accent text-claude-bg hover:bg-claude-accent/90 transition-colors tap-action disabled:opacity-50"
                                    >
                                        {enhancing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
                                        Enhance
                                    </button>
                                    <button
                                        type="button"
                                        aria-label="Discard recording"
                                        onClick={openDiscardAudioConfirm}
                                        className="p-1 text-claude-secondary hover:text-claude-text transition-colors tap-action"
                                    >
                                        <X className="w-3.5 h-3.5" />
                                    </button>
                                </div>
                            </motion.div>
                        )}
                    </AnimatePresence>

                    <AnimatePresence>
                        {visibleEnhancementRail && (
                            <motion.div
                                initial={{ opacity: 0, y: -8 }}
                                animate={{ opacity: 1, y: 0 }}
                                exit={prefersReducedMotion
                                    ? { opacity: 0 }
                                    : {
                                        opacity: 0,
                                        y: -6,
                                        transition: { duration: 0.18, ease: [0.22, 1, 0.36, 1] },
                                    }}
                                className="mb-4 rounded-2xl border border-claude-accent/15 bg-claude-surface/45 px-3 py-3"
                            >
                                <div className="flex items-start justify-between gap-3">
                                    <div className="min-w-0">
                                        <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-claude-accent">
                                            Importing into note
                                        </p>
                                        <p className="mt-1 text-[11px] text-claude-secondary truncate">
                                            {enhancementStatusText}
                                        </p>
                                    </div>
                                    <div className="inline-flex items-center gap-2 shrink-0">
                                        {enhancementJobIsStalled && (
                                            <button
                                                type="button"
                                                onClick={handleRetryEnhancementJob}
                                                disabled={retryingEnhancement}
                                                className="rounded-lg border border-claude-accent/35 px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-claude-accent hover:border-claude-accent/70 disabled:opacity-50"
                                            >
                                                {retryingEnhancement ? 'Retrying…' : 'Retry enhancement'}
                                            </button>
                                        )}
                                        {enhancementRailIsCompleting && (
                                            <button
                                                type="button"
                                                onClick={handleUndoEnhancement}
                                                className="rounded-lg border border-claude-border px-2 py-1 font-mono text-[9px] font-bold uppercase tracking-wider text-claude-secondary hover:text-claude-text"
                                            >
                                                Undo
                                            </button>
                                        )}
                                        <span className="text-[9px] font-mono uppercase tracking-[0.14em] text-claude-secondary">
                                            {enhancementProgressPercent != null ? `${enhancementProgressPercent}%` : 'Live'}
                                        </span>
                                        {enhancementRailIsCompleting ? (
                                            <Check className="w-3.5 h-3.5 text-claude-accent" />
                                        ) : (
                                            <Loader2 className="w-3.5 h-3.5 text-claude-accent animate-spin" />
                                        )}
                                    </div>
                                </div>
                                <div className="mt-2 h-px overflow-hidden rounded-full bg-claude-border/30">
                                    <motion.div
                                        className="h-full bg-claude-accent/70"
                                        initial={false}
                                        animate={{ width: `${Math.max(enhancementProgressPercent ?? 12, 12)}%` }}
                                        transition={prefersReducedMotion
                                            ? { duration: 0 }
                                            : { duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
                                    />
                                </div>
                            </motion.div>
                        )}
                    </AnimatePresence>

                    <AnimatePresence>
                        {enhanceError && (
                            <motion.div
                                initial={{ opacity: 0, y: -8 }}
                                animate={{ opacity: 1, y: 0 }}
                                exit={{ opacity: 0, y: -8 }}
                                className="mb-4 p-3 rounded-xl glass-panel border border-red-400/20 flex items-center justify-between gap-3"
                            >
                                <div className="flex items-center gap-2">
                                    <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
                                    <span className="text-[11px] font-mono text-claude-text">
                                        {enhanceError}
                                    </span>
                                </div>
                                <div className="flex items-center gap-2">
                                    <button
                                        onClick={handleEnhance}
                                        disabled={enhancing}
                                        className="px-3 py-1.5 rounded-lg text-[10px] font-mono font-bold uppercase tracking-wider text-claude-accent hover:bg-claude-accent/10 transition-colors tap-action"
                                    >
                                        Retry
                                    </button>
                                    <button
                                        type="button"
                                        aria-label="Discard recording"
                                        onClick={openDiscardAudioConfirm}
                                        className="p-1 text-claude-secondary hover:text-claude-text transition-colors tap-action"
                                    >
                                        <X className="w-3.5 h-3.5" />
                                    </button>
                                </div>
                            </motion.div>
                        )}
                    </AnimatePresence>

                    <AnimatePresence>
                        {enhancementLocked && enhancementSections.length > 1 && (
                            <SectionedPreview
                                sections={enhancementSections}
                                sectionsTotal={enhancementSectionsTotal}
                                statusText={enhancementStatusText}
                            />
                        )}
                    </AnimatePresence>

                    <div className="mb-4 relative">
                        <button
                            onClick={() => setShowClassPicker(!showClassPicker)}
                            disabled={enhancementLocked}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[10px] font-mono font-bold uppercase tracking-wider glass-panel border border-claude-border text-claude-secondary hover:text-claude-accent transition-colors tap-action disabled:opacity-50"
                            style={selectedClass ? { borderColor: selectedClass.color + '40', color: selectedClass.color, backgroundColor: selectedClass.color + '10' } : {}}
                        >
                            {selectedClass ? selectedClass.name : 'No class'}
                            <ChevronDown className="w-3 h-3" />
                        </button>

                        <AnimatePresence>
                            {showClassPicker && !enhancementLocked && (
                                <>
                                    <div className="fixed inset-0 z-10" onClick={() => setShowClassPicker(false)} />
                                    <motion.div
                                        initial={{ opacity: 0, y: -4 }}
                                        animate={{ opacity: 1, y: 0 }}
                                        exit={{ opacity: 0, y: -4 }}
                                        className="absolute left-0 top-full mt-2 w-56 glass-panel border border-claude-border rounded-xl z-20 p-1.5 shadow-[0_8px_32px_rgba(0,0,0,0.4)]"
                                    >
                                        <button
                                            onClick={() => handleClassChange(null)}
                                            className={`w-full p-2.5 rounded-lg text-left text-[11px] font-mono uppercase tracking-wider transition-colors ${!classId ? 'bg-claude-accent/10 text-claude-accent' : 'text-claude-secondary hover:bg-claude-surface'}`}
                                        >
                                            No class
                                        </button>
                                        {classes.map((cls) => (
                                            <button
                                                key={cls.id}
                                                onClick={() => handleClassChange(cls.id)}
                                                className={`w-full p-2.5 rounded-lg text-left text-[11px] font-mono uppercase tracking-wider transition-colors flex items-center gap-2 ${classId === cls.id ? 'bg-claude-accent/10 text-claude-accent' : 'text-claude-secondary hover:bg-claude-surface'}`}
                                            >
                                                <div className="w-2 h-2 rounded-full" style={{ backgroundColor: cls.color }} />
                                                {cls.name}
                                            </button>
                                        ))}
                                    </motion.div>
                                </>
                            )}
                        </AnimatePresence>
                    </div>

                    <input
                        type="text"
                        value={title}
                        onChange={handleTitleChange}
                        placeholder="Untitled"
                        readOnly={enhancementLocked}
                        className="w-full bg-transparent text-3xl sm:text-4xl font-serif font-bold italic text-claude-text placeholder:text-claude-secondary/30 outline-none mb-2 tracking-tight leading-tight disabled:opacity-60"
                    />

                    <div className={`note-editor-study-surface relative overflow-hidden rounded-[1.75rem] transition-all ${enhancementLocked ? 'border border-claude-accent/12 bg-claude-surface/20' : ''}`}>
                        <AnimatePresence initial={false}>
                            {showImportSweep && (
                                <motion.div
                                    key={streamedEnhancementPulseKey}
                                    aria-hidden="true"
                                    className="pointer-events-none absolute inset-y-0 -left-1/3 z-10 w-1/3 bg-gradient-to-r from-transparent via-claude-accent/12 to-transparent"
                                    initial={{ x: '0%', opacity: 0 }}
                                    animate={{ x: '420%', opacity: [0, 0.95, 0] }}
                                    exit={{ opacity: 0 }}
                                    transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
                                />
                            )}
                        </AnimatePresence>
                        <div className="relative z-0">
                            <TiptapEditor
                                content={editorContent}
                                onUpdate={handleContentUpdate}
                                editable={!enhancementLocked}
                                placeholder={enhancementLocked ? 'Importing enhanced notes...' : 'Start writing, or type / for commands...'}
                            />
                        </div>
                    </div>

                    {retainedAudioSignedUrl && (
                        <div className="mt-6 rounded-2xl border border-claude-border/30 bg-claude-surface/30 p-3">
                            {/* Hidden native audio element — all playback goes through audioPlayerRef */}
                            <audio
                                ref={audioPlayerRef}
                                src={retainedAudioSignedUrl}
                                preload="metadata"
                                onPlay={() => setAudioPlaying(true)}
                                onPause={() => setAudioPlaying(false)}
                                onEnded={() => { setAudioPlaying(false); setAudioCurrentTime(0); }}
                                onTimeUpdate={() => setAudioCurrentTime(audioPlayerRef.current?.currentTime ?? 0)}
                                onLoadedMetadata={() => setAudioDuration(audioPlayerRef.current?.duration ?? 0)}
                            />
                            <div className="flex items-center gap-3">
                                <button
                                    type="button"
                                    aria-label={audioPlaying ? 'Pause lecture' : 'Play lecture'}
                                    onClick={() => {
                                        const el = audioPlayerRef.current;
                                        if (!el) return;
                                        if (audioPlaying) { el.pause(); } else { el.play(); }
                                    }}
                                    className="shrink-0 flex items-center justify-center w-8 h-8 rounded-full bg-claude-accent/10 hover:bg-claude-accent/20 text-claude-accent transition-colors tap-action"
                                >
                                    {audioPlaying
                                        ? <Pause className="w-3.5 h-3.5" />
                                        : <Play className="w-3.5 h-3.5 translate-x-px" />}
                                </button>

                                <span className="shrink-0 font-mono text-[10px] text-claude-secondary tabular-nums w-10 text-right">
                                    {formatRecordingDuration(Math.floor(audioCurrentTime))}
                                </span>

                                <input
                                    type="range"
                                    min={0}
                                    max={audioDuration || 0}
                                    step={0.5}
                                    value={audioCurrentTime}
                                    onChange={(e) => {
                                        const t = parseFloat(e.target.value);
                                        setAudioCurrentTime(t);
                                        if (audioPlayerRef.current) audioPlayerRef.current.currentTime = t;
                                    }}
                                    className="flex-1 h-1 accent-claude-accent cursor-pointer"
                                />

                                <span className="shrink-0 font-mono text-[10px] text-claude-secondary tabular-nums w-10">
                                    {formatRecordingDuration(Math.floor(audioDuration))}
                                </span>
                            </div>

                            <p className="mt-2 font-mono text-[9px] uppercase tracking-[0.16em] text-claude-secondary/60">
                                Lecture recording · tap a section heading to skip to it
                            </p>
                        </div>
                    )}
                </div>
            </div>

            <AnimatePresence>
                {generating === 'flashcards' && streamingCards.length > 0 && (
                    <motion.div
                        initial={{ y: 40, opacity: 0 }}
                        animate={{ y: 0, opacity: 1 }}
                        exit={{ y: 40, opacity: 0 }}
                        className="fixed bottom-0 left-0 right-0 max-h-[40vh] overflow-auto bg-claude-bg/95 backdrop-blur-md border-t border-claude-border/20 p-4 space-y-2 z-40"
                    >
                        <p className="text-[9px] font-mono uppercase tracking-widest text-claude-secondary mb-2">
                            {streamingCards.length} card{streamingCards.length !== 1 ? 's' : ''} generated
                        </p>
                        {streamingCards.slice(-3).map((card, index) => (
                            <motion.div
                                key={index}
                                initial={{ opacity: 0, x: -8 }}
                                animate={{ opacity: 1, x: 0 }}
                                className="glass-panel border border-claude-border rounded-xl p-3"
                            >
                                <p className="text-xs font-semibold text-claude-text">{card.front}</p>
                                <p className="text-xs text-claude-secondary mt-1">{card.back}</p>
                            </motion.div>
                        ))}
                    </motion.div>
                )}
            </AnimatePresence>
        </>
    );
}
