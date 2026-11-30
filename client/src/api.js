import * as db from './db/indexedDB';
import * as serverApi from './api/authApi';
import { cache } from './utils/cache';
import { groupKeys } from './utils/groupCacheKeys';
import { calendarKeys } from './utils/calendarCacheKeys';

// Check if user is logged in (has valid token)
const isLoggedIn = () => !!serverApi.getToken();

// Cache keys helper
const cacheKey = (resource, id = '') => `${resource}${id ? `:${id}` : ''}`;
const CACHE_TTL = {
    short: 10000,   // 10s - for frequently changing data
    medium: 60000,  // 60s - for semi-static data (tags, folders)
    long: 300000    // 5m - for rarely changing data
};

// Persisted stale-while-revalidate read. Serves the cached snapshot WITHOUT a network
// round-trip while it is still fresh (within the medium TTL) — this is the primary
// egress guard — and only revalidates once the snapshot is stale or missing. Group
// pages still seed first paint synchronously from cache.peek(key). Writes call the
// matching invalidate* helper, which deletes the key so the next read refetches.
const swrRead = (key, fn) => {
    const { value, revalidate } = cache.swr(key, fn, { ttl: CACHE_TTL.medium, persist: true });
    if (value !== null && cache.isFresh(key, CACHE_TTL.medium)) return Promise.resolve(value);
    return revalidate();
};

// Run a mutation, then drop the affected cache seeds so the next read/seed is correct.
const mutate = (fn, invalidate) => { invalidate(); return fn(); };

// Full cache sweep for a group the user no longer has (delete/leave).
const invalidateGroup = (id) => {
    cache.delete(groupKeys.groups());
    cache.delete(groupKeys.info(id));
    cache.delete(groupKeys.members(id));
    cache.delete(groupKeys.decks(id));
    cache.delete(groupKeys.folders(id));
    cache.delete(groupKeys.share(id));
    cache.delete(groupKeys.sessions(id));
    cache.deletePrefix(groupKeys.filesPrefix(id));
    cache.deletePrefix(groupKeys.schedulePrefix(id));
};

// Meetup mutations only carry a meetupId, so we can't target one group's schedule.
const invalidateMeetups = () => {
    cache.deletePrefix(groupKeys.allSchedulesPrefix());
    cache.deletePrefix(groupKeys.joinedMeetupsPrefix());
};

// Personal-calendar seeds: drop on any mutation that changes the underlying rows
// so the next cache.peek() seed (and revalidation) reflects the change instead of
// flashing stale data. Assignments clear by prefix because they're keyed per-class.
const invalidateAssignments = () => cache.deletePrefix(calendarKeys.assignmentsPrefix());
const invalidateSchedule = () => cache.delete(calendarKeys.schedule());
const invalidateCalendarSources = () => cache.delete(calendarKeys.calendarSources());

// Study-dashboard reads (notes / guides / exams / insights) are cached per-class via
// cache.wrap, so a write must drop every per-class variant by prefix. These keys live
// under their own namespaces ('notes', 'study-guides', 'mock-exams', 'exam-insights')
// and don't collide with folders/tags/classes/decks or the group/calendar keyspaces.
const invalidateNotes = () => cache.deletePrefix('notes');
const invalidateStudyGuides = () => cache.deletePrefix('study-guides');
const invalidateExamInsights = () => cache.deletePrefix('exam-insights');
const invalidateExams = () => { cache.deletePrefix('mock-exams'); invalidateExamInsights(); };

// Hybrid API - uses server when logged in, IndexedDB otherwise
export const api = {
    // ============ FOLDERS ============
    getFolders: () => cache.wrap(
        cacheKey('folders'),
        () => isLoggedIn() ? serverApi.getFolders() : db.getFolders(),
        CACHE_TTL.medium
    ),
    createFolder: async (name, color, icon) => {
        cache.delete(cacheKey('folders'));
        return isLoggedIn()
            ? serverApi.createFolder(name, color, icon)
            : db.createFolder(name, color, icon);
    },
    updateFolder: async (id, name, color, icon) => {
        cache.delete(cacheKey('folders'));
        return isLoggedIn()
            ? serverApi.updateFolder(id, name, color, icon)
            : db.updateFolder(id, name, color, icon);
    },
    deleteFolder: async (id) => {
        cache.delete(cacheKey('folders'));
        return isLoggedIn()
            ? serverApi.deleteFolder(id)
            : db.deleteFolder(id);
    },

    // ============ TAGS ============
    getTags: () => cache.wrap(
        cacheKey('tags'),
        () => isLoggedIn() ? serverApi.getTags() : db.getTags(),
        CACHE_TTL.medium
    ),
    createTag: async (name, color) => {
        cache.delete(cacheKey('tags'));
        return isLoggedIn()
            ? serverApi.createTag(name, color)
            : db.createTag(name, color);
    },
    deleteTag: async (id) => {
        cache.delete(cacheKey('tags'));
        return isLoggedIn()
            ? serverApi.deleteTag(id)
            : db.deleteTag(id);
    },

    // ============ CLASSES ============
    getClasses: () => isLoggedIn()
        ? cache.wrap(cacheKey('classes'), () => serverApi.getClasses(), CACHE_TTL.medium)
        : Promise.resolve([]),
    createClass: (name, color, professor, room, zoom_link, subject) => {
        cache.delete(cacheKey('classes'));
        return isLoggedIn()
            ? serverApi.createClass(name, color, professor, room, zoom_link, subject)
            : Promise.reject(new Error('Must be logged in to manage classes'));
    },
    updateClass: (id, name, color, professor, room, zoom_link, subject) => {
        cache.delete(cacheKey('classes'));
        return isLoggedIn()
            ? serverApi.updateClass(id, name, color, professor, room, zoom_link, subject)
            : Promise.reject(new Error('Must be logged in to manage classes'));
    },
    deleteClass: (id) => {
        cache.delete(cacheKey('classes'));
        // Deleting a class cascades to its assignments and schedule slots.
        invalidateAssignments();
        invalidateSchedule();
        return isLoggedIn()
            ? serverApi.deleteClass(id)
            : Promise.reject(new Error('Must be logged in to manage classes'));
    },

    // ============ ASSIGNMENTS ============
    getAssignments: (classId) => isLoggedIn()
        ? swrRead(calendarKeys.assignments(classId), () => serverApi.getAssignments(classId))
        : Promise.resolve([]),
    createAssignment: (class_id, title, description, due_date, type) => isLoggedIn()
        ? mutate(() => serverApi.createAssignment(class_id, title, description, due_date, type), invalidateAssignments)
        : Promise.reject(new Error('Must be logged in to manage assignments')),
    updateAssignment: (id, updates) => isLoggedIn()
        ? mutate(() => serverApi.updateAssignment(id, updates), invalidateAssignments)
        : Promise.reject(new Error('Must be logged in to manage assignments')),
    deleteAssignment: (id) => isLoggedIn()
        ? mutate(() => serverApi.deleteAssignment(id), invalidateAssignments)
        : Promise.reject(new Error('Must be logged in to manage assignments')),
    // ============ LMS (Canvas) ============
    connectCanvas: (icalUrl) => isLoggedIn() ? serverApi.connectCanvas(icalUrl) : Promise.reject(new Error('Must be logged in to connect LMS')),
    disconnectCanvas: () => isLoggedIn() ? serverApi.disconnectCanvas() : Promise.reject(new Error('Must be logged in')),
    getCanvasSettings: () => isLoggedIn()
        ? serverApi.getCanvasSettings()
        : Promise.resolve({
            isConnected: false,
            canvasUrl: '',
            autoSyncEnabled: false,
            lastSyncAt: null,
            lastAutoSyncError: '',
        }),
    setCanvasAutoSync: (enabled) => isLoggedIn() ? serverApi.setCanvasAutoSync(enabled) : Promise.reject(new Error('Must be logged in')),
    syncCanvas: (adGranted) => {
        if (!isLoggedIn()) return Promise.reject(new Error('Must be logged in to sync LMS'));
        return serverApi.syncCanvas(adGranted).then(res => {
            cache.delete(cacheKey('classes'));
            invalidateAssignments();
            return res;
        });
    },
    previewCanvasSemesterCleanup: () => isLoggedIn()
        ? serverApi.previewCanvasSemesterCleanup()
        : Promise.reject(new Error('Must be logged in to manage Canvas classes')),
    archiveCanvasSemesterClasses: (classIds) => {
        if (!isLoggedIn()) return Promise.reject(new Error('Must be logged in to manage Canvas classes'));
        return serverApi.archiveCanvasSemesterClasses(classIds).then(res => {
            cache.delete(cacheKey('classes'));
            invalidateAssignments();
            invalidateSchedule();
            return res;
        });
    },
    restoreArchivedClass: (classId) => {
        if (!isLoggedIn()) return Promise.reject(new Error('Must be logged in to manage Canvas classes'));
        return serverApi.restoreArchivedClass(classId).then(res => {
            cache.delete(cacheKey('classes'));
            invalidateAssignments();
            invalidateSchedule();
            return res;
        });
    },
    searchCanvasSchools: (q) => isLoggedIn()
        ? serverApi.searchCanvasSchools(q)
        : Promise.reject(new Error('Must be logged in to search Canvas schools')),
    requestSchoolSupport: (info) => isLoggedIn()
        ? serverApi.requestSchoolSupport(info)
        : Promise.reject(new Error('Must be logged in')),

    // AI Generation
    getAILimits: () => isLoggedIn()
        ? serverApi.getAILimits()
        : Promise.resolve({ remaining: 10, max: 10, characterLimit: 15000, flashcardRange: [5, 15] }),
    generateAiDeck: (notes, file, deckName, classId, className) => isLoggedIn()
        ? serverApi.generateAiDeck(notes, file, deckName, classId, className)
        : Promise.reject(new Error('Must be logged in to generate AI flashcards')),
    generateAiClass: (notes, file) => isLoggedIn()
        ? serverApi.generateAiClass(notes, file)
        : Promise.reject(new Error('Must be logged in to generate AI class')),
    generateAiGuide: async (notes, file, title, noteId, classId, className, replaceGuideId, coachConfig) => {
        if (!isLoggedIn()) return Promise.reject(new Error('Must be logged in to generate a tutor session'));
        const result = await serverApi.generateAiGuide(notes, file, title, noteId, classId, className, replaceGuideId, coachConfig);
        invalidateStudyGuides();
        return result;
    },
    generateAiExam: async (notes, file, title, sourceType, sourceId, classId, className, opts) => {
        if (!isLoggedIn()) return Promise.reject(new Error('Must be logged in to generate AI exam'));
        const result = await serverApi.generateAiExam(notes, file, title, sourceType, sourceId, classId, className, opts);
        invalidateExams();
        return result;
    },
    gradeShortAnswer: (question, studentAnswer, correctAnswer, gradingRubric) => isLoggedIn()
        ? serverApi.gradeShortAnswer(question, studentAnswer, correctAnswer, gradingRubric)
        : Promise.reject(new Error('Must be logged in to grade answers')),
    gradeTutorAnswer: (payload) => isLoggedIn()
        ? serverApi.gradeTutorAnswer(payload)
        : Promise.reject(new Error('Must be logged in to grade answers')),
    tutorChat: (payload) => isLoggedIn()
        ? serverApi.tutorChat(payload)
        : Promise.reject(new Error('Must be logged in to use Ask River')),
    generateFromYoutube: (youtubeUrl, type, options) => isLoggedIn()
        ? serverApi.generateFromYoutube(youtubeUrl, type, options)
        : Promise.reject(new Error('Must be logged in to generate from YouTube')),

    // AI Generation (Streaming)
    generateAiDeckStream: (notes, file, deckName, classId, className) => isLoggedIn()
        ? serverApi.generateAiDeckStream(notes, file, deckName, classId, className)
        : Promise.reject(new Error('Must be logged in to generate AI flashcards')),
    generateAiGuideStream: (notes, file, title, noteId, classId, className, replaceGuideId, coachConfig) => isLoggedIn()
        ? serverApi.generateAiGuideStream(notes, file, title, noteId, classId, className, replaceGuideId, coachConfig)
        : Promise.reject(new Error('Must be logged in to generate a tutor session')),
    generateAiExamStream: (notes, file, title, sourceType, sourceId, classId, className, opts) => isLoggedIn()
        ? serverApi.generateAiExamStream(notes, file, title, sourceType, sourceId, classId, className, opts)
        : Promise.reject(new Error('Must be logged in to generate AI exam')),
    generateFromYoutubeStream: (youtubeUrl, type, options) => isLoggedIn()
        ? serverApi.generateFromYoutubeStream(youtubeUrl, type, options)
        : Promise.reject(new Error('Must be logged in to generate from YouTube')),
    enhanceNoteWithAudioStream: (noteId, audioPath, userNotes, title, className, subject) => isLoggedIn()
        ? serverApi.enhanceNoteWithAudioStream(noteId, audioPath, userNotes, title, className, subject)
        : Promise.reject(new Error('Must be logged in to enhance notes')),
    createAiJob: (kind, payload) => isLoggedIn()
        ? serverApi.createAiJob(kind, payload)
        : Promise.reject(new Error('Must be logged in to create AI jobs')),
    getAiJob: (jobId) => isLoggedIn()
        ? serverApi.getAiJob(jobId)
        : Promise.reject(new Error('Must be logged in to view AI jobs')),
    listAiJobs: (filters) => isLoggedIn()
        ? serverApi.listAiJobs(filters)
        : Promise.reject(new Error('Must be logged in to view AI jobs')),
    subscribeToAiJob: (jobId, handlers) => isLoggedIn()
        ? serverApi.subscribeToAiJob(jobId, handlers)
        : () => {},
    subscribeToAiJobsForUser: (handlers) => isLoggedIn()
        ? serverApi.subscribeToAiJobsForUser(handlers)
        : () => {},
    primeEdgeFunctionAuth: () => isLoggedIn()
        ? serverApi.primeEdgeFunctionAuth()
        : Promise.resolve(null),
    warmupAiFunctions: (...fns) => isLoggedIn() ? serverApi.warmupAiFunctions(...fns) : undefined,

    // ============ NOTES ============
    getNotes: (classId) => isLoggedIn()
        ? cache.wrap(cacheKey('notes', classId), () => serverApi.getNotes(classId), CACHE_TTL.medium)
        : Promise.resolve([]),
    getNote: (id) => isLoggedIn()
        ? serverApi.getNote(id)
        : Promise.reject(new Error('Must be logged in to view notes')),
    createNote: (title, content, classId) => {
        if (!isLoggedIn()) return Promise.reject(new Error('Must be logged in to create notes'));
        return mutate(() => serverApi.createNote(title, content, classId), invalidateNotes);
    },
    updateNote: (id, updates) => {
        if (!isLoggedIn()) return Promise.reject(new Error('Must be logged in to update notes'));
        return mutate(() => serverApi.updateNote(id, updates), invalidateNotes);
    },
    deleteNote: (id) => {
        if (!isLoggedIn()) return Promise.reject(new Error('Must be logged in to delete notes'));
        return mutate(() => serverApi.deleteNote(id), invalidateNotes);
    },
    bulkDeleteNotes: async (ids) => {
        if (!isLoggedIn()) return Promise.reject(new Error('Must be logged in to delete notes'));
        invalidateNotes();
        return Promise.all(ids.map(id => serverApi.deleteNote(id)));
    },
    uploadNoteAudio: (noteId, audioBlob) => isLoggedIn()
        ? serverApi.uploadNoteAudio(noteId, audioBlob)
        : Promise.reject(new Error('Must be logged in to upload audio')),
    createNoteAudioSignedUrl: (audioPath, expiresIn) => isLoggedIn()
        ? serverApi.createNoteAudioSignedUrl(audioPath, expiresIn)
        : Promise.resolve(null),
    deleteNoteAudio: (audioPath) => isLoggedIn()
        ? serverApi.deleteNoteAudio(audioPath)
        : Promise.reject(new Error('Must be logged in to delete note audio')),
    createRecordingSession: (payload) => isLoggedIn()
        ? serverApi.createRecordingSession(payload)
        : Promise.reject(new Error('Must be logged in to record audio')),
    getRecordingSession: (sessionId) => isLoggedIn()
        ? serverApi.getRecordingSession(sessionId)
        : Promise.reject(new Error('Must be logged in to view recordings')),
    updateRecordingSession: (sessionId, updates) => isLoggedIn()
        ? serverApi.updateRecordingSession(sessionId, updates)
        : Promise.reject(new Error('Must be logged in to update recordings')),
    updateLiveRecordingSession: (sessionId, updates) => isLoggedIn()
        ? serverApi.updateLiveRecordingSession(sessionId, updates)
        : Promise.reject(new Error('Must be logged in to update recordings')),
    uploadRecordingChunk: (sessionId, descriptor, blob) => isLoggedIn()
        ? serverApi.uploadRecordingChunk(sessionId, descriptor, blob)
        : Promise.reject(new Error('Must be logged in to upload recordings')),
    upsertTranscriptSegments: (sessionId, segments) => isLoggedIn()
        ? serverApi.upsertTranscriptSegments(sessionId, segments)
        : Promise.reject(new Error('Must be logged in to save a transcript')),
    getTranscriptSegments: (sessionId) => isLoggedIn()
        ? serverApi.getTranscriptSegments(sessionId)
        : Promise.resolve([]),
    correctTranscriptSegment: (segmentId, updates) => isLoggedIn()
        ? serverApi.correctTranscriptSegment(segmentId, updates)
        : Promise.reject(new Error('Must be logged in to correct a transcript')),
    createRecordingMark: (sessionId, markedAtMs, label) => isLoggedIn()
        ? serverApi.createRecordingMark(sessionId, markedAtMs, label)
        : Promise.reject(new Error('Must be logged in to mark a recording')),
    uploadRecordingAsset: (sessionId, file, options) => isLoggedIn()
        ? serverApi.uploadRecordingAsset(sessionId, file, options)
        : Promise.reject(new Error('Must be logged in to add a class source')),
    getRecordingAssets: (sessionId) => isLoggedIn()
        ? serverApi.getRecordingAssets(sessionId)
        : Promise.resolve([]),
    finalizeRecordingSession: (sessionId, payload) => isLoggedIn()
        ? serverApi.finalizeRecordingSession(sessionId, payload)
        : Promise.reject(new Error('Must be logged in to finish a recording')),
    getStudySignalsForNote: (noteId) => isLoggedIn()
        ? serverApi.getStudySignalsForNote(noteId)
        : Promise.resolve([]),
    updateStudySignal: (signalId, updates) => isLoggedIn()
        ? serverApi.updateStudySignal(signalId, updates)
        : Promise.reject(new Error('Must be logged in to update a study signal')),
    undoLatestAudioEnhancement: (noteId) => isLoggedIn()
        ? mutate(() => serverApi.undoLatestAudioEnhancement(noteId), invalidateNotes)
        : Promise.reject(new Error('Must be logged in to restore a note revision')),
    getClassNoteProfile: (classId) => isLoggedIn()
        ? serverApi.getClassNoteProfile(classId)
        : Promise.resolve(null),
    getClassMemoryTerms: (classId) => isLoggedIn()
        ? serverApi.getClassMemoryTerms(classId)
        : Promise.resolve([]),
    upsertClassNoteProfile: (classId, profile) => isLoggedIn()
        ? serverApi.upsertClassNoteProfile(classId, profile)
        : Promise.reject(new Error('Must be logged in to update class note settings')),
    createTranscriptionToken: () => isLoggedIn()
        ? serverApi.createTranscriptionToken()
        : Promise.reject(new Error('Must be logged in to transcribe audio')),
    enhanceRecordedNote: (payload) => {
        if (!isLoggedIn()) return Promise.reject(new Error('Must be logged in to enhance notes'));
        return mutate(() => serverApi.enhanceRecordedNote(payload), invalidateNotes);
    },
    enhanceNoteWithAudio: (noteId, audioPath, userNotes, title, className, subject) => {
        if (!isLoggedIn()) return Promise.reject(new Error('Must be logged in to enhance notes'));
        return mutate(() => serverApi.enhanceNoteWithAudio(noteId, audioPath, userNotes, title, className, subject), invalidateNotes);
    },

    // ============ STUDY GUIDES ============
    getStudyGuides: (classId) => isLoggedIn()
        ? cache.wrap(cacheKey('study-guides', classId), () => serverApi.getStudyGuides(classId), CACHE_TTL.medium)
        : Promise.resolve([]),
    getStudyGuide: (id) => isLoggedIn()
        ? serverApi.getStudyGuide(id)
        : Promise.reject(new Error('Must be logged in to view tutor sessions')),
    getStudyCoach: () => isLoggedIn()
        ? serverApi.getStudyCoach()
        : Promise.resolve(null),
    getDashboardBootstrap: (timeZone) => isLoggedIn()
        ? serverApi.getDashboardBootstrap(timeZone)
        : Promise.reject(new Error('Must be logged in to load the dashboard')),
    getStudyCoverageMap: (classId = null) => isLoggedIn()
        ? serverApi.getStudyCoverageMap(classId)
        : Promise.resolve(null),
    completeExamAttempt: (attemptId) => {
        if (!isLoggedIn()) return Promise.resolve(null);
        return mutate(() => serverApi.completeExamAttempt(attemptId), invalidateExamInsights);
    },
    updateStudyGuide: (id, updates) => {
        if (!isLoggedIn()) return Promise.reject(new Error('Must be logged in to update tutor sessions'));
        return mutate(() => serverApi.updateStudyGuide(id, updates), invalidateStudyGuides);
    },
    completeStudyCoachSession: (payload) => isLoggedIn()
        ? serverApi.completeStudyCoachSession(payload)
        : Promise.reject(new Error('Must be logged in to save tutor session progress')),
    assistStudyCoach: (payload) => isLoggedIn()
        ? serverApi.assistStudyCoach(payload)
        : Promise.reject(new Error('Must be logged in to use tutor session assist')),
    deleteStudyGuide: (id) => {
        if (!isLoggedIn()) return Promise.reject(new Error('Must be logged in to delete tutor sessions'));
        return mutate(() => serverApi.deleteStudyGuide(id), invalidateStudyGuides);
    },
    bulkDeleteStudyGuides: async (ids) => {
        if (!isLoggedIn()) return Promise.reject(new Error('Must be logged in to delete tutor sessions'));
        invalidateStudyGuides();
        return Promise.all(ids.map(id => serverApi.deleteStudyGuide(id)));
    },

    // ============ MOCK EXAMS ============
    getMockExams: (classId) => isLoggedIn()
        ? cache.wrap(cacheKey('mock-exams', classId), () => serverApi.getMockExams(classId), CACHE_TTL.medium)
        : Promise.resolve([]),
    getMockExam: (id) => isLoggedIn()
        ? serverApi.getMockExam(id)
        : Promise.reject(new Error('Must be logged in to view mock exams')),
    deleteMockExam: (id) => {
        if (!isLoggedIn()) return Promise.reject(new Error('Must be logged in to delete mock exams'));
        return mutate(() => serverApi.deleteMockExam(id), invalidateExams);
    },
    bulkDeleteMockExams: async (ids) => {
        if (!isLoggedIn()) return Promise.reject(new Error('Must be logged in to delete mock exams'));
        invalidateExams();
        return Promise.all(ids.map(id => serverApi.deleteMockExam(id)));
    },

    // ============ EXAM BLUEPRINTS ============
    extractExamBlueprint: (payload) => isLoggedIn()
        ? serverApi.extractExamBlueprint(payload)
        : Promise.reject(new Error('Must be logged in to build a blueprint')),
    getExamBlueprints: (classId) => isLoggedIn()
        ? serverApi.getExamBlueprints(classId)
        : Promise.resolve([]),
    deleteExamBlueprint: (id) => isLoggedIn()
        ? serverApi.deleteExamBlueprint(id)
        : Promise.reject(new Error('Must be logged in to delete a blueprint')),

    // ============ EXAM ATTEMPTS ============
    createExamAttempt: (examId, score, total, answers, opts) => {
        if (!isLoggedIn()) return Promise.reject(new Error('Must be logged in to save exam attempts'));
        return mutate(() => serverApi.createExamAttempt(examId, score, total, answers, opts), invalidateExamInsights);
    },
    getExamAttempts: (examId) => isLoggedIn()
        ? serverApi.getExamAttempts(examId)
        : Promise.resolve([]),
    getAllExamAttempts: (classId) => isLoggedIn()
        ? serverApi.getAllExamAttempts(classId)
        : Promise.resolve([]),
    getExamInsights: ({ classId = null } = {}) => isLoggedIn()
        ? cache.wrap(cacheKey('exam-insights', classId), () => serverApi.getExamInsights({ classId }), CACHE_TTL.medium)
        : Promise.resolve({
            hubReady: false,
            minAttemptsRequired: 3,
            summary: {
                totalAttempts: 0,
                averageScore: null,
                bestScore: null,
                averagePaceSeconds: null,
                trendDelta: null,
            },
            persona: {
                key: 'getting-started',
                label: 'Getting Started',
                description: 'Your mock exam hub will start filling in after three completed mock exams.',
                evidence: [],
                improvements: [],
            },
            habits: {
                retryRate: 0,
                strongestStudyDay: null,
                averageDurationMinutes: null,
            },
            recentAttempts: [],
            recommendedActions: [],
            classOptions: [],
        }),

    // ============ TOPIC MASTERY ============
    getTopicMastery: (classId) => isLoggedIn()
        ? serverApi.getTopicMastery(classId)
        : Promise.resolve([]),
    upsertTopicMastery: (classId, topicBreakdown) => isLoggedIn()
        ? serverApi.upsertTopicMastery(classId, topicBreakdown)
        : Promise.reject(new Error('Must be logged in to update topic mastery')),

    // ============ SCHEDULE ============
    getSchedule: () => isLoggedIn()
        ? swrRead(calendarKeys.schedule(), () => serverApi.getSchedule())
        : Promise.resolve([]),
    createScheduleSlot: (class_id, day_of_week, start_time, end_time) => isLoggedIn()
        ? mutate(() => serverApi.createScheduleSlot(class_id, day_of_week, start_time, end_time), invalidateSchedule)
        : Promise.reject(new Error('Must be logged in to manage schedule')),
    deleteScheduleSlot: (id) => isLoggedIn()
        ? mutate(() => serverApi.deleteScheduleSlot(id), invalidateSchedule)
        : Promise.reject(new Error('Must be logged in to manage schedule')),

    // ============ DECKS ============
    getDecks: () => cache.wrap(
        cacheKey('decks'),
        () => isLoggedIn() ? serverApi.getDecks() : db.getDecks(),
        CACHE_TTL.short
    ),
    getDeck: (id) => isLoggedIn()
        ? serverApi.getDeck(id)
        : db.getDeck(id),
    createDeck: (title, description, folderId, tagIds, classId) => {
        cache.delete(cacheKey('decks'));
        return isLoggedIn()
            ? serverApi.createDeck(title, description, folderId, tagIds || [], classId)
            : db.createDeck(title, description, folderId, tagIds || [], classId);
    },
    updateDeck: (id, title, description, folderId, tagIds, classId) => {
        cache.delete(cacheKey('decks'));
        return isLoggedIn()
            ? serverApi.updateDeck(id, title, description, folderId, tagIds || [], classId)
            : db.updateDeck(id, title, description, folderId, tagIds || [], classId);
    },
    deleteDeck: (id) => {
        cache.delete(cacheKey('decks'));
        return isLoggedIn()
            ? serverApi.deleteDeck(id)
            : db.deleteDeck(id);
    },
    bulkDeleteDecks: async (ids) => {
        cache.delete(cacheKey('decks'));
        const loggedIn = isLoggedIn();
        return Promise.all(ids.map(id =>
            loggedIn ? serverApi.deleteDeck(id) : db.deleteDeck(id)
        ));
    },
    duplicateDeck: (id) => {
        cache.delete(cacheKey('decks'));
        return isLoggedIn()
            ? serverApi.duplicateDeck(id)
            : db.duplicateDeck(id);
    },
    exportDeck: (id, format) => isLoggedIn()
        ? serverApi.getDeck(id).then(deck => deck)
        : db.exportDeck(id, format),

    moveDeck: async (id, folderId) => {
        if (isLoggedIn()) {
            const deck = await serverApi.getDeck(id);
            return serverApi.updateDeck(id, deck.title, deck.description, folderId, deck.tags?.map(t => t.id) || []);
        }
        const deck = await db.getDeck(id);
        return db.updateDeck(id, deck.title, deck.description, folderId, deck.tags?.map(t => t.id) || []);
    },

    // ============ CARDS ============
    addCard: (deckId, front, back, front_image, back_image) => isLoggedIn()
        ? serverApi.addCard(deckId, front, back, front_image, back_image)
        : db.addCard(deckId, front, back, front_image, back_image),
    updateCard: (id, front, back, front_image, back_image) => isLoggedIn()
        ? serverApi.updateCard(id, front, back, front_image, back_image)
        : db.updateCard(id, front, back, front_image, back_image),
    deleteCard: (id) => isLoggedIn()
        ? serverApi.deleteCard(id)
        : db.deleteCard(id),

    // ============ SPACED REPETITION ============
    reviewCard: (id, rating) => isLoggedIn()
        ? serverApi.reviewCard(id, rating)
        : db.reviewCard(id, rating),
    reorderCards: (deckId, cardIds) => isLoggedIn()
        ? serverApi.reorderCards(deckId, cardIds)
        : db.reorderCards(deckId, cardIds),

    // ============ STUDY SESSIONS ============
    saveStudySession: (deckId, cardsStudied, cardsCorrect, durationSeconds, sessionType) => isLoggedIn()
        ? serverApi.saveStudySession(deckId, cardsStudied, cardsCorrect, durationSeconds, sessionType)
        : db.saveStudySession(deckId, cardsStudied, cardsCorrect, durationSeconds, sessionType),
    updateStudySession: (sessionId, deckId, cardsStudied, cardsCorrect, durationSeconds) => isLoggedIn()
        ? serverApi.updateStudySession(sessionId, deckId, cardsStudied, cardsCorrect, durationSeconds)
        : db.updateStudySession(sessionId, deckId, cardsStudied, cardsCorrect, durationSeconds),
    getDeckStats: (deckId) => isLoggedIn()
        ? serverApi.getDeckStats(deckId)
        : db.getDeckStats(deckId),
    getWeeklySummary: (timeZone) => isLoggedIn()
        ? serverApi.getWeeklySummary(timeZone)
        : Promise.resolve({
            cards_studied: 0,
            accuracy: null,
            total_minutes: 0,
            daily_breakdown: [],
        }),

    // ============ THEMES ============
    getThemes: () => isLoggedIn()
        ? serverApi.getThemes()
        : db.getThemes(),
    activateTheme: (id) => isLoggedIn()
        ? serverApi.activateTheme(id)
        : db.setActiveTheme(id),
    createTheme: (themeData) => isLoggedIn()
        ? serverApi.createTheme(themeData)
        : db.createTheme(themeData),
    updateTheme: (id, themeData) => isLoggedIn()
        ? serverApi.updateTheme(id, themeData)
        : db.updateTheme(id, themeData),
    deleteTheme: (id) => isLoggedIn()
        ? serverApi.deleteTheme(id)
        : db.deleteTheme(id),

    // ============ STUDY GROUPS ============
    // Reads are persisted + stale-while-revalidate so pages paint instantly from
    // cache.peek(...) and refresh silently. Mutations invalidate the affected seeds.
    getGroups: () => isLoggedIn()
        ? swrRead(groupKeys.groups(), () => serverApi.getGroups())
        : Promise.resolve([]),
    createGroup: (name, classId) => isLoggedIn()
        ? mutate(() => serverApi.createGroup(name, classId), () => cache.delete(groupKeys.groups()))
        : Promise.reject(new Error('Must be logged in')),
    getGroupInfo: (id) => isLoggedIn()
        ? swrRead(groupKeys.info(id), () => serverApi.getGroup(id))
        : Promise.reject(new Error('Must be logged in')),
    updateGroup: (id, updates) => isLoggedIn()
        ? mutate(() => serverApi.updateGroup(id, updates), () => {
            cache.delete(groupKeys.groups());
            cache.delete(groupKeys.info(id));
        })
        : Promise.reject(new Error('Must be logged in')),
    deleteGroup: (id) => isLoggedIn()
        ? mutate(() => serverApi.deleteGroup(id), () => invalidateGroup(id))
        : Promise.reject(new Error('Must be logged in')),
    joinGroup: (joinCode) => isLoggedIn()
        ? mutate(() => serverApi.joinGroup(joinCode), () => cache.delete(groupKeys.groups()))
        : Promise.reject(new Error('Must be logged in')),
    leaveGroup: (id) => isLoggedIn()
        ? mutate(() => serverApi.leaveGroup(id), () => invalidateGroup(id))
        : Promise.reject(new Error('Must be logged in')),
    getGroupMembers: (id) => isLoggedIn()
        ? swrRead(groupKeys.members(id), () => serverApi.getGroupMembers(id))
        : Promise.resolve([]),
    removeGroupMember: (id, userId) => isLoggedIn()
        ? mutate(() => serverApi.removeGroupMember(id, userId), () => cache.delete(groupKeys.members(id)))
        : Promise.reject(new Error('Must be logged in')),
    getGroupDecks: (id) => isLoggedIn()
        ? swrRead(groupKeys.decks(id), () => serverApi.getGroupDecks(id))
        : Promise.resolve([]),
    shareDeckToGroup: (id, deckId) => isLoggedIn()
        ? mutate(() => serverApi.shareDeckToGroup(id, deckId), () => cache.delete(groupKeys.decks(id)))
        : Promise.reject(new Error('Must be logged in')),
    removeDeckFromGroup: (id, deckId) => isLoggedIn()
        ? mutate(() => serverApi.removeDeckFromGroup(id, deckId), () => cache.delete(groupKeys.decks(id)))
        : Promise.reject(new Error('Must be logged in')),

    getGroupFolders: (id) => isLoggedIn()
        ? swrRead(groupKeys.folders(id), () => serverApi.getGroupFolders(id))
        : Promise.resolve([]),
    createGroupFolder: (id, name) => isLoggedIn()
        ? mutate(() => serverApi.createGroupFolder(id, name), () => cache.delete(groupKeys.folders(id)))
        : Promise.reject(new Error('Must be logged in')),
    renameGroupFolder: (id, folderId, name) => isLoggedIn()
        ? mutate(() => serverApi.renameGroupFolder(id, folderId, name), () => cache.delete(groupKeys.folders(id)))
        : Promise.reject(new Error('Must be logged in')),
    deleteGroupFolder: (id, folderId) => isLoggedIn()
        ? mutate(() => serverApi.deleteGroupFolder(id, folderId), () => {
            cache.delete(groupKeys.folders(id));
            cache.deletePrefix(groupKeys.filesPrefix(id));
        })
        : Promise.reject(new Error('Must be logged in')),

    getGroupFiles: (id, folderId) => isLoggedIn()
        ? swrRead(groupKeys.files(id, folderId), () => serverApi.getGroupFiles(id, folderId))
        : Promise.resolve([]),
    uploadGroupFile: (id, fileData) => isLoggedIn()
        ? mutate(() => serverApi.uploadGroupFile(id, fileData), () => cache.deletePrefix(groupKeys.filesPrefix(id)))
        : Promise.reject(new Error('Must be logged in')),
    deleteGroupFile: (id, fileId) => isLoggedIn()
        ? mutate(() => serverApi.deleteGroupFile(id, fileId), () => cache.deletePrefix(groupKeys.filesPrefix(id)))
        : Promise.reject(new Error('Must be logged in')),

    getGroupScheduleCalendar: (id, rangeStart, rangeEnd) => isLoggedIn()
        ? swrRead(groupKeys.schedule(id, rangeStart, rangeEnd), () => serverApi.getGroupScheduleCalendar(id, rangeStart, rangeEnd))
        : Promise.reject(new Error('Must be logged in')),
    getGroupScheduleShare: (id) => isLoggedIn()
        ? cache.wrap(groupKeys.share(id), () => serverApi.getGroupScheduleShare(id), CACHE_TTL.medium)
        : Promise.reject(new Error('Must be logged in')),
    setGroupScheduleShare: (id, visibilityMode) => isLoggedIn()
        ? mutate(() => serverApi.setGroupScheduleShare(id, visibilityMode), () => {
            cache.delete(groupKeys.share(id));
            cache.deletePrefix(groupKeys.schedulePrefix(id));
        })
        : Promise.reject(new Error('Must be logged in')),
    setGroupAvailability: (id, cells) => isLoggedIn()
        ? mutate(() => serverApi.setGroupAvailability(id, cells), () => {
            cache.deletePrefix(groupKeys.schedulePrefix(id));
        })
        : Promise.reject(new Error('Must be logged in')),
    createGroupMeetup: (id, meetup) => isLoggedIn()
        ? mutate(() => serverApi.createGroupMeetup(id, meetup), () => {
            cache.deletePrefix(groupKeys.schedulePrefix(id));
            cache.deletePrefix(groupKeys.joinedMeetupsPrefix());
        })
        : Promise.reject(new Error('Must be logged in')),
    updateGroupMeetup: (meetupId, updates) => isLoggedIn()
        ? mutate(() => serverApi.updateGroupMeetup(meetupId, updates), invalidateMeetups)
        : Promise.reject(new Error('Must be logged in')),
    cancelGroupMeetup: (meetupId) => isLoggedIn()
        ? mutate(() => serverApi.cancelGroupMeetup(meetupId), invalidateMeetups)
        : Promise.reject(new Error('Must be logged in')),
    joinGroupMeetup: (meetupId) => isLoggedIn()
        ? mutate(() => serverApi.joinGroupMeetup(meetupId), invalidateMeetups)
        : Promise.reject(new Error('Must be logged in')),
    leaveGroupMeetup: (meetupId) => isLoggedIn()
        ? mutate(() => serverApi.leaveGroupMeetup(meetupId), invalidateMeetups)
        : Promise.reject(new Error('Must be logged in')),
    listJoinedGroupMeetups: (rangeStart, rangeEnd) => isLoggedIn()
        ? cache.wrap(groupKeys.joinedMeetups(rangeStart, rangeEnd), () => serverApi.listJoinedGroupMeetups(rangeStart, rangeEnd), CACHE_TTL.short)
        : Promise.resolve([]),
    // Cram Sessions — realtime is the source of truth, so sessions use a short
    // in-memory cache only (never persisted: a stale "Live" badge would mislead).
    getGroupSessions: (id) => isLoggedIn()
        ? cache.wrap(groupKeys.sessions(id), () => serverApi.getGroupSessions(id), CACHE_TTL.short)
        : Promise.resolve([]),
    startGroupSession: (id, deckId) => isLoggedIn()
        ? mutate(() => serverApi.startGroupSession(id, deckId), () => cache.delete(groupKeys.sessions(id)))
        : Promise.reject(new Error('Must be logged in')),
    joinGroupSession: (sessionId) => isLoggedIn() ? serverApi.joinGroupSession(sessionId) : Promise.reject(new Error('Must be logged in')),
    respondToSessionCard: (sessionId, cardId, knewIt) => isLoggedIn() ? serverApi.respondToSessionCard(sessionId, cardId, knewIt) : Promise.reject(new Error('Must be logged in')),
    getSessionResults: (sessionId) => isLoggedIn() ? serverApi.getSessionResults(sessionId) : Promise.reject(new Error('Must be logged in')),
    endGroupSession: (sessionId) => isLoggedIn() ? serverApi.endGroupSession(sessionId) : Promise.reject(new Error('Must be logged in')),

    // Group chat
    getGroupMessages: (groupId, opts) => isLoggedIn()
        ? serverApi.getGroupMessages(groupId, opts)
        : Promise.resolve([]),
    sendGroupMessage: (groupId, content) => isLoggedIn()
        ? serverApi.sendGroupMessage(groupId, content)
        : Promise.reject(new Error('Must be logged in')),
    editGroupMessage: (groupId, messageId, content) => isLoggedIn()
        ? serverApi.editGroupMessage(groupId, messageId, content)
        : Promise.reject(new Error('Must be logged in')),
    deleteGroupMessage: (groupId, messageId) => isLoggedIn()
        ? serverApi.deleteGroupMessage(groupId, messageId)
        : Promise.reject(new Error('Must be logged in')),

    // ============ FRIENDS & MESSAGES ============
    getFriends: () => isLoggedIn() ? serverApi.getFriends() : Promise.resolve([]),
    acceptSharedResource: (messageId) => isLoggedIn()
        ? serverApi.acceptSharedResource(messageId)
        : Promise.reject(new Error('Must be logged in to accept shared items')),
    sendMessage: (toUserId, content, messageType, sharedData, imageUrl, currentUserOverride, replyToId, imagePath) => isLoggedIn()
        ? serverApi.sendMessage(toUserId, content, messageType, sharedData, imageUrl, currentUserOverride, replyToId, imagePath)
        : Promise.reject(new Error('Must be logged in to send messages')),

    // Hearts API
    getHeartsStatus: () => isLoggedIn() ? serverApi.getHeartsStatus() : Promise.resolve({ hearts: 'Unlimited', max: 'Unlimited', isUnlimited: true }),
    getSessionHearts: (deckId) => isLoggedIn() ? serverApi.getSessionHearts(deckId) : Promise.resolve({ hearts: 'Unlimited', max: 'Unlimited', isUnlimited: true }),
    decrementHeart: () => isLoggedIn() ? serverApi.decrementHeart() : Promise.resolve({ hearts: 'Unlimited', max: 'Unlimited', isUnlimited: true }),
    refillHearts: (amount) => isLoggedIn() ? serverApi.refillHearts(amount) : Promise.resolve({ hearts: 'Unlimited', max: 'Unlimited', isUnlimited: true }),
    practiceRefill: () => isLoggedIn() ? serverApi.practiceRefill() : Promise.resolve({ hearts: 'Unlimited', max: 'Unlimited', isUnlimited: true }),

    // Referrals API
    getReferralInfo: () => isLoggedIn() ? serverApi.getReferralInfo() : Promise.resolve(null),
    applyReferralCode: (code) => isLoggedIn() ? serverApi.applyReferralCode(code) : Promise.reject(new Error('Must be logged in')),
    submitFeedback: (content) => isLoggedIn()
        ? serverApi.submitFeedback(content)
        : Promise.reject(new Error('Must be logged in')),

    // RevenueCat API
    syncRevenueCat: (opts) => isLoggedIn() ? serverApi.syncRevenueCat(opts) : Promise.reject(new Error('Must be logged in')),

    // ============ CALENDAR SOURCES ============
    getCalendarSources: () => isLoggedIn()
        ? swrRead(calendarKeys.calendarSources(), () => serverApi.getCalendarSources())
        : Promise.resolve([]),
    addCalendarSource: (data) => isLoggedIn()
        ? mutate(() => serverApi.addCalendarSource(data), invalidateCalendarSources)
        : Promise.reject(new Error('Must be logged in to add calendar sources')),
    deleteCalendarSource: (id) => isLoggedIn()
        ? mutate(() => serverApi.deleteCalendarSource(id), () => { invalidateCalendarSources(); invalidateAssignments(); })
        : Promise.reject(new Error('Must be logged in to delete calendar sources')),
    // Sync/import create assignment rows, so they must also drop the assignment seeds.
    syncCalendarSource: (id) => isLoggedIn()
        ? mutate(() => serverApi.syncCalendarSource(id), () => { invalidateCalendarSources(); invalidateAssignments(); })
        : Promise.reject(new Error('Must be logged in to sync calendar sources')),
    importCalendarSourceFile: (data) => isLoggedIn()
        ? mutate(() => serverApi.importCalendarSourceFile(data), () => { invalidateCalendarSources(); invalidateAssignments(); })
        : Promise.reject(new Error('Must be logged in to import calendar files')),
    replaceCalendarSourceFile: (data) => isLoggedIn()
        ? mutate(() => serverApi.replaceCalendarSourceFile(data), () => { invalidateCalendarSources(); invalidateAssignments(); })
        : Promise.reject(new Error('Must be logged in to replace calendar files')),
};
