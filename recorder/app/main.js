// Clipwise recorder — Electron menu bar shell.
// Main process only. Spawns tap + mic + poller directly (no bash wrapper),
// tracks a four-label state machine, and tears everything down on Stop or
// Quit. Filenames, timestamp format and output directory match what
// recorder/transcribe.py expects.
//
// On Stop it also spawns the capture→moments pipeline, which is what makes
// the loop unattended: nothing between a capture ending and moments existing
// is a human. The recorder is the trigger; the manifest it wrote at capture
// start is the record the pipeline keys on.

const { app, BrowserWindow, Tray, Menu, Notification, ipcMain, nativeImage, shell, dialog, clipboard, safeStorage, systemPreferences, powerMonitor, autoUpdater, screen } = require('electron');
const { spawn, execFile, execFileSync } = require('child_process');
const { randomUUID, randomBytes, createHash } = require('crypto');
const zlib = require('zlib');
const fs = require('fs');
const os = require('os');
const path = require('path');
// The identity window's rules (identity-rules.js, which the page loads too) and
// the files its answers live in (identity-answer.js, main.js's only).
const {
    IDENTITY_WINDOW, contentHeightFor, selfNameFrom,
    buildAnswerDoc, answerChanged, carriedMicShared, answerForPage, namingDataForPage, correctsFor,
    CALENDAR_PREVIEW_WAIT_MS, calendarPrefillFrom, calendarPreviewBody, calendarPreviewRecordFrom, calendarInviteesFrom, buildInviteeNamesDoc,
    buildVoiceNamesDoc, assignVoice, peopleField, addPerson, answerGuests,
} = require('./identity-rules.js');
const {
    writeAnswer, readAnswer, writeInviteeNames, writeCalendarPreview, writeVoiceDecision, readVoiceDecision, removeVoiceDecision,
    writeLaterMarker, readLaterMarker, deleteLaterMarker,
    recentPendingIdentityStems,
    writeVoiceNamesAnswer, readNamingData, roomFacts, roomVoiceIndexes, hasVoicesToName, voicesToName, recentPendingVoiceNamingStems,
    readVoiceNamesAnswer, mostRecentNamedStem, mostRecentCaptureStem,
} = require('./identity-answer.js');
const { stopMessageFor, MIC_SPLIT_WAIT_MS, namingReady, roomVoicesForWindow, windowVoices } = require('./voice-naming-wait.js');
// What state a capture is in (SAA-199), for Recent meetings' Save transcript
// and trash, and the server job poll.
const {
    classifyCapture, stemTimeMs, isTrashed, writeCalendarMatchFile, calendarTitle, writeTitleFile, applyTitles, renameOutcome,
    jobPollStep, JOB_POLL_MS, JOB_POLL_LIMIT_MS, JOB_SETTLED,
    failureResolved,
} = require('./last-meeting.js');
// The recent-meetings window's rows (SAA-217).
const { listMeetings, listTrashed, inBatches, confirmationList } = require('./meetings.js');
const { removeCaptureFiles } = require('./capture-files.js');
// The body of POST /captures (SAA-260 step 3 moved it out for its check).
const { buildCapturePayload: buildCapturePayloadIn } = require('./capture-payload.js');
// Voice prints on this Mac, watch only (SAA-260 step 3): the store, enrolment,
// deletion and the matcher's score log. Never uploaded.
const voicePrintsModule = require('./voice-prints.js');
const micSplitModule = require('./mic-split.js');
const { matchCapture, rankAmong } = require('./voice-match.js');
// Who each voice is before anyone is asked, and when a stop's window is shown
// (SAA-260 step 5).
const namingDecision = require('./naming-decision.js');
const promptFlow = require('./prompt-flow.js');
// The day log's lines where call content is at hand: counts and kinds only.
const logLines = require('./log-lines.js');
// Day logs kept for 30 days (SAA-243 item 7).
const { pruneDayLogs } = require('./day-logs.js');
// Setup's FileVault warning (SAA-243 item 7).
const filevault = require('./filevault.js');
// The permission gate at start and its resume, and the system audio prompt's
// process (SAA-124).
const startGate = require('./start-gate.js');
const { createPromptChild } = require('./prompt-child.js');
const { loadAppScope, scopeForKey } = require('./app-scope.js');
// The auto-stop decision (SAA-184). Pure: it returns what should happen, and
// autostopFeed carries out the one effect that stops a capture.
const autostop = require('./autostop.js');
// Whether a downloaded update may be applied now (SAA-253). Pure, like
// autostop.js; updateIdle below gathers its inputs.
const updateGate = require('./update-gate.js');
// The "Still recording?" reminder: the decision only. This file reads the tap,
// shows the notification and carries out the one effect, a stop.
const silenceReminder = require('./silence-reminder.js');
// The first-run acknowledgement and the notice line (SAA-216). Pure; the gate
// that uses it is startRecording.
const consent = require('./consent.js');
const teamNotice = require('./team-notice.js');
// First-run setup, launch at login, the move to Applications and the recording
// time in the menu bar (SAA-198 step 4). Pure; the window is below.
const setup = require('./setup.js');
// The menu bar menu's order and its one status line (SAA-281). Pure.
const trayMenu = require('./tray-menu.js');
// The tray's Sign out revokes the refresh token on the server (SAA-198 step 5).
const { revokeRefreshToken, signOutDialog } = require('./capture-sign-out.js');
// The capture token's form post to the token endpoint, and one refresh.
const { postCaptureTokenForm, refreshCaptureTokens } = require('./capture-refresh.js');
// The sign-in's loopback listener (SAA-268).
const { createSignInListener } = require('./capture-sign-in.js');
// Whether a detection prompt's answer starts a capture, and its trigger (SAA-269).
const { startForAnswer } = require('./detect-answer.js');
// The prompt panel's text, answers and position (SAA-291). Pure; the window is
// showPromptPanel below.
const promptPanelRules = require('./prompt-panel.js');

// --- constants ------------------------------------------------------------
// All measurements come from 5-second captures on 2026-08-09. A long
// recording may tear down or flush differently — these are provisional.

// SIGINT to all children, wait, then SIGKILL survivors. Observed exit:
// tap 5–15 ms, ffmpeg 10–30 ms. 750 ms is ~25× the observed max. miccap
// replaced ffmpeg on the mic (SAA-106); its stop path is the same shape —
// stop the IOProc, patch the WAV header, close — and has not been re-timed,
// so the same grace applies until it is.
const KILL_GRACE_MS = 750;

// Starting → Recording deadline. First-byte observed: tap ~100 ms,
// mic ~1700 ms (mic is the binding constraint). Generous deliberately —
// failing early refuses a recording that would have worked.
const STARTING_TIMEOUT_MS = 9000;

// File-size poll interval and per-child staleness windows.
// Observed growth cadence: tap ~50 ms, ffmpeg flushed every ~1550 ms —
// per-tick growth cannot be the test. A child counts as growing if it
// grew within its own window. miccap writes every IOProc callback (~10.7 ms
// at 48 kHz), so the mic is now far smoother than the window assumes; the
// window is left as-is because it is an upper bound and a smoother writer
// cannot trip it. Staleness switches the tray label to
// "Recording (stalled)" but does not kill children — losing the rest of
// a call to a possibly-wrong constant is worse than a misleading label.
const POLL_INTERVAL_MS = 250;
// "Still recording?" (silence-reminder.js). The tap is read in pieces of at
// most SILENCE_CHUNK_BYTES, up to SILENCE_MAX_CHUNKS_PER_TICK per poll, so a
// poll that finds a backlog catches up without holding the main process. An
// unanswered reminder is withdrawn after SILENCE_REMINDER_TTL_MS.
const SILENCE_CHUNK_BYTES = 262144;
const SILENCE_MAX_CHUNKS_PER_TICK = 8;
const SILENCE_REMINDER_TTL_MS = 5 * 60 * 1000;
const TAP_STALE_MS = 1000;
const MIC_STALE_MS = 3200;

// Manifest schema version. Bump on any change that is not purely additive.
const MANIFEST_VERSION = 1;

// Minimum gap between recording↔stalled notifications. Every other transition
// notifies unconditionally, but this pair can oscillate: staleness is evaluated
// every POLL_INTERVAL_MS against a 1 s window, so a marginal tap can cross the
// line several times a minute and would otherwise produce a notification each
// time. The tray label still flips immediately; only the notification is held.
const FLAP_NOTIFY_MIN_MS = 30000;

// How long a detection prompt stays answerable (SAA-113). A prompt that is
// never answered expires to "not now", which writes nothing — so this is the
// window in which a durable answer can be given, not a deadline on the call.
// Generous because the prompt arrives exactly when someone is joining a call
// and has other things to do for the first minute of it.
const DETECT_PROMPT_TTL_MS = 180000;

// The prompt panel's check-only switch (check-prompt-panel.js), read here and
// nowhere else. Unset in normal use. See openPromptPanelForCheck.
const CHECK_PROMPT_PANEL = process.env.CLIPWISE_CHECK_PROMPT_PANEL || null;

// The prompt's expiry as this process uses it: DETECT_PROMPT_TTL_MS, unless the
// panel's check switch is set AND CLIPWISE_CHECK_PROMPT_TTL_MS gives a whole
// number of milliseconds from 500 up to DETECT_PROMPT_TTL_MS, so the check can
// see an expiry without waiting three minutes. Without the switch the override
// is not read at all. Read once, at launch; when it applies, one line says so.
const DETECT_PROMPT_EXPIRY_MS = (() => {
    if (!CHECK_PROMPT_PANEL) return DETECT_PROMPT_TTL_MS;
    const raw = process.env.CLIPWISE_CHECK_PROMPT_TTL_MS;
    if (!raw) return DETECT_PROMPT_TTL_MS;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 500 || n > DETECT_PROMPT_TTL_MS) {
        console.error('[clipwise-recorder] check switch: prompt expiry override ignored — not a whole number of ms from 500 to 180000');
        return DETECT_PROMPT_TTL_MS;
    }
    console.error(`[clipwise-recorder] check switch: prompt expiry ${n} ms`);
    return n;
})();

// The identity window check's switch, read here and nowhere else (see
// openIdentityWindowForCheck). Unset in normal use.
const CHECK_PROMPT_STEM = process.env.CLIPWISE_CHECK_PROMPT_STEM || null;

// The stop prompt's wait (SAA-260 step 5) as this process uses it:
// prompt-flow.js's WAIT_CAP_MS, unless the identity window check's switch
// (CHECK_PROMPT_STEM) is set AND CLIPWISE_CHECK_WAIT_CAP_MS gives a whole
// number of milliseconds from 500 up to WAIT_CAP_MS, so the check's fixtures
// don't each wait five minutes. Without the switch the override is not read at
// all. Read once, at launch; when it applies, one line says so.
const PROMPT_WAIT_CAP_MS = (() => {
    if (!CHECK_PROMPT_STEM) return promptFlow.WAIT_CAP_MS;
    const raw = process.env.CLIPWISE_CHECK_WAIT_CAP_MS;
    if (!raw) return promptFlow.WAIT_CAP_MS;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 500 || n > promptFlow.WAIT_CAP_MS) {
        console.error('[clipwise-recorder] check override: wait cap ignored — not a whole number of ms from 500 to 300000');
        return promptFlow.WAIT_CAP_MS;
    }
    console.error(`[clipwise-recorder] check override: wait cap ${n} ms`);
    return n;
})();

// Minimum gap between prompts for the same application. Without it an app
// that opens and closes the microphone repeatedly — a browser tab being
// reloaded — would queue a prompt each time. A declined app going quiet and
// noisy again inside this window is the same episode, not a new one.
const DETECT_REPROMPT_MS = 120000;

// Executable names belonging to Clipwise's own capture. miccap holds the
// microphone for the whole of a recording, so without this the detector sees
// its own capture and offers to record it — observed on the SAA-113 probe run
// as exactly what Fathom does when it auto-starts on a call. Matched on the
// executable name because these are bare SPM binaries with no bundle ID.
const DETECT_SELF_EXES = new Set(['miccap', 'systemtap', 'audiodevs', 'micwatch']);

// The tap is created with isMono=true, so its stream is one channel whatever
// the output device carries. Recorded here because the tap track is headerless
// PCM: a consumer cannot recover channel count from the file.
const TAP_CHANNELS = 1;

// --- paths ----------------------------------------------------------------

// Two layouts, told apart by one file. Run from a checkout (`npm start`),
// every path is relative to this one. Run from the .app that build-app.sh
// produces, everything the app and its capture pipeline run ships inside the
// bundle and is found relative to it (SAA-198): nothing is read from a checkout.
// build-app.sh writes build-info.json into the bundle, and the presence of that
// file is what says which layout this is.
//
// Presence of the file rather than app.isPackaged: isPackaged is derived from
// the name of the executable, which is a fact about how the bundle was
// assembled rather than a statement about where this app expects to find
// anything. A rename would silently move every path below.
const BUILD_INFO = (() => {
    try {
        return JSON.parse(fs.readFileSync(path.join(__dirname, 'build-info.json'), 'utf8'));
    } catch {
        return null;
    }
})();

// The .app this process runs from (Contents/MacOS/Clipwise, three levels down).
// Meaningful only from a bundle. The launch line names it so a day log says which
// copy ran as well as which build: on 2026-10-26 a 274f52b build ran while
// cb8795d was installed, and nothing in the log said where it was.
const APP_BUNDLE_PATH = path.resolve(process.execPath, '..', '..', '..');

const RECORDER_DIR = path.resolve(__dirname, '..');
const BUNDLED_BIN = path.resolve(__dirname, '..', 'bin');
const SYSTEMTAP_BIN = BUILD_INFO
    ? path.join(BUNDLED_BIN, 'systemtap')
    : path.join(RECORDER_DIR, 'systemtap', '.build', 'release', 'systemtap');
const MICCAP_BIN = BUILD_INFO
    ? path.join(BUNDLED_BIN, 'miccap')
    : path.join(RECORDER_DIR, 'miccap', '.build', 'release', 'miccap');
const AUDIODEVS_BIN = BUILD_INFO
    ? path.join(BUNDLED_BIN, 'audiodevs')
    : path.join(RECORDER_DIR, 'audiodevs');
const MICWATCH_BIN = BUILD_INFO
    ? path.join(BUNDLED_BIN, 'micwatch')
    : path.join(RECORDER_DIR, 'micwatch');

// CLIPWISE_SUPPORT_DIR is for testing a fresh install without touching a real
// one (SAA-216): everything that is state — the acknowledgement, detected apps,
// the captures — hangs off this directory. Unset in normal use. When set, the
// launch log says so, so a stray value in an environment cannot go unnoticed.
const SUPPORT_DIR = process.env.CLIPWISE_SUPPORT_DIR
    ? path.resolve(process.env.CLIPWISE_SUPPORT_DIR)
    : path.join(os.homedir(), 'Library', 'Application Support', 'clipwise');
if (process.env.CLIPWISE_SUPPORT_DIR) {
    console.error(`[clipwise-recorder] SUPPORT_DIR overridden by CLIPWISE_SUPPORT_DIR: ${SUPPORT_DIR}`);
}
const OUTDIR = path.join(SUPPORT_DIR, 'recordings');

// Which applications may start a capture, learned one answer at a time
// (SAA-113). No list ships: this file does not exist until the first durable
// answer is given. It lives beside the recordings rather than in the bundle
// so it survives both an app restart and a rebuild — build-app.sh writes only
// recorder/app/dist, and never touches this directory.
const DETECT_STORE_PATH = path.join(SUPPORT_DIR, 'detected-apps.json');

// The capture pipeline. They need no database and no API key: the server ingests
// and extracts (SAA-227).
//
// From a checkout, its scripts run through the server's own tsx so the seam
// always executes current source. From the bundle (SAA-198), build-app.sh has
// compiled them into Resources/pipeline, and they run on this app's own
// executable as Node (ELECTRON_RUN_AS_NODE). Every tool they run is the bundle's
// copy, named in PIPELINE_TOOLS_ENV, so nothing comes from a checkout or PATH.
const SERVER_DIR = path.resolve(RECORDER_DIR, '..', 'server');
const RESOURCES_DIR = path.resolve(__dirname, '..');
const BUNDLED_PIPELINE_DIR = path.join(RESOURCES_DIR, 'pipeline');
const PIPELINE_TOOLS_ENV = BUILD_INFO ? {
    CLIPWISE_PYTHON: path.join(RESOURCES_DIR, 'python', 'bin', 'python3'),
    // The bundle's Python writes no compiled files: they would land inside the
    // signed bundle and break its signature. capture-cli also passes -B, because
    // it runs Python with -I, which ignores this variable; the variable covers a
    // Python started without -I.
    PYTHONDONTWRITEBYTECODE: '1',
    CLIPWISE_TRANSCRIBE_PY: path.join(BUNDLED_PIPELINE_DIR, 'transcribe.py'),
    FFMPEG_BIN: path.join(BUNDLED_BIN, 'ffmpeg'),
    PARAKEET_BIN: path.join(BUNDLED_BIN, 'parakeet'),
    PARAKEET_MODELS: path.join(RESOURCES_DIR, 'models', 'parakeet'),
    AEC_BIN: path.join(BUNDLED_BIN, 'aec'),
    DIARIZE_BIN: path.join(BUNDLED_BIN, 'diarize'),
    DIARIZE_MODELS: path.join(RESOURCES_DIR, 'models', 'diarize'),
} : null;

// --- log ------------------------------------------------------------------
//
// Everything this process reports about itself goes to stdout/stderr, and a
// double-clicked app has neither — launchd sends them nowhere a person can
// read. That is the whole diagnostic surface of the recorder disappearing at
// exactly the point it stops being launched from a terminal, which is what
// packaging is for. Every notification-delivery line, every child spawn
// failure and every pipeline error is in there — console.log too (SAA-197):
// a live run needs everything it printed to be diagnosable afterwards, not
// only the error-level half. (This replaced an error-only, single-ever-
// growing-file version of the same idea.)
//
// In the recordings folder, not SUPPORT_DIR's root: it sits beside the
// captures and sidecars it explains. One file per day (recorder-
// YYYY-MM-DD.log, local date, append) rather than one file that grows
// forever, so a single day's run is readable without external log rotation.
//
// Only when packaged. A terminal run already shows this, and writing a file
// nobody asked for would be a change to how development works.
function recorderLogPathFor(d = new Date()) {
    const pad = (n) => String(n).padStart(2, '0');
    return path.join(OUTDIR, `recorder-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.log`);
}
if (BUILD_INFO) {
    const toStdout = console.log.bind(console);
    const toStderr = console.error.bind(console);
    const appendToLogFile = (line) => {
        try {
            fs.mkdirSync(OUTDIR, { recursive: true });
            fs.appendFileSync(recorderLogPathFor(), `${new Date().toISOString()} ${line}\n`);
        } catch {
            // A log that cannot be written is not worth losing a capture over.
        }
    };
    console.log = (...args) => {
        toStdout(...args);
        appendToLogFile(args.map(a => String(a)).join(' '));
    };
    console.error = (...args) => {
        toStderr(...args);
        appendToLogFile(args.map(a => String(a)).join(' '));
    };
    console.error(
        `[clipwise-recorder] launched from bundle — built ${BUILD_INFO.built_at} ` +
        `commit ${BUILD_INFO.commit}${BUILD_INFO.dirty ? '+dirty' : ''} ` +
        `app ${APP_BUNDLE_PATH}`);
}

// One Clipwise at a time (SAA-198, Jon's call 6). A second launch quits here and
// the running one hears of it ('second-instance', in app boot). The capture
// pipeline runs this same executable as Node (ELECTRON_RUN_AS_NODE), which never
// loads this file, so the lock cannot turn the pipeline away.
const GOT_SINGLE_INSTANCE_LOCK = app.requestSingleInstanceLock();
if (!GOT_SINGLE_INSTANCE_LOCK) {
    console.error('[clipwise-recorder] another Clipwise is already running — this launch quits');
    app.quit();
}
const TSX_BIN = path.join(SERVER_DIR, 'node_modules', '.bin', 'tsx');
// The capture pipeline (SAA-227): transcribe, classify, diarize and naming data,
// on this Mac and from files only. The upload at its exit hands the rest to the server.
const CAPTURE_PIPELINE_ENTRY = BUILD_INFO
    ? path.join(BUNDLED_PIPELINE_DIR, 'pipeline', 'capture-cli.js')
    : path.join(SERVER_DIR, 'src', 'pipeline', 'capture-cli.ts');
// Finds captures whose pipeline never finished, or never started, and finishes
// them (SAA-136, SAA-227). Spawned on launch and after a pipeline run fails.
// Driven by the files in OUTDIR.
const CAPTURE_RECOVER_ENTRY = BUILD_INFO
    ? path.join(BUNDLED_PIPELINE_DIR, 'pipeline', 'capture-recover.js')
    : path.join(SERVER_DIR, 'src', 'pipeline', 'capture-recover.ts');
// How often the identity window polls for diarize's naming data while its
// voices part reads "Finding voices…" (SAA-195, SAA-260 step 4). Diarize itself is fast (single-digit
// seconds), but it runs after transcribe (transcribe and the old on-Mac ingest
// together took 37-82s on the two captures this was measured against) — so what
// this window actually waits through is the whole preceding pipeline, not
// just diarize. 3s keeps the wait itself cheap without polling pointlessly
// often.
const VOICE_NAMING_POLL_MS = 3000;
// Hard cap on that wait (SAA-195 fix, 2026-09-25): past this the window stops
// polling and leaves the window as it is. If diarize finishes after this, its
// naming-data file just sits on disk until the "Name N voices…" tray item
// picks it up. Save never waits on any of it (SAA-260 step 4).
const VOICE_NAMING_WAIT_CAP_MS = 15 * 60 * 1000;

// The identity prompt's page, and the file that remembers what the person
// answering is called. The name is asked for once and reused; it is never
// derived from the account — `id -F` on this machine answers "JD", which is
// what the OS knows and not what a person would type. Guessing it would put a
// name nobody chose on every recording.
const IDENTITY_HTML = path.join(__dirname, 'identity.html');
const SETUP_HTML = path.join(__dirname, 'setup.html');
const MEETINGS_HTML = path.join(__dirname, 'meetings.html');
const VOICE_PRINTS_HTML = path.join(__dirname, 'voice-prints.html');
const TEAM_NOTICE_HTML = path.join(__dirname, 'team-notice.html');
const PROMPT_PANEL_HTML = path.join(__dirname, 'prompt-panel.html');
// How long the prompt panel's page has to draw before the panel is given up
// on. It is never shown empty: an empty panel has no answers on it.
const PROMPT_PANEL_DRAW_GRACE_MS = 5000;
// How long the prompt waits for the page to report its height before showing
// itself anyway. Short enough not to be noticed after a capture, long enough
// for a local file: the measurement is sent from the page's first script run.
const IDENTITY_REVEAL_GRACE_MS = 400;
const SELF_PATH = path.join(SUPPORT_DIR, 'identity-self.json');

// The Clipwise server each capture is sent to (SAA-227):
// {"url": "https://<team>.clipwiseapp.com"}. No file, or no usable URL in it,
// means no upload: the capture stays on this Mac.
const CAPTURE_SERVER_PATH = path.join(SUPPORT_DIR, 'capture-server.json');
// The recorder's OAuth client on every instance (server/src/auth/recorder-client.ts):
// public, PKCE S256, loopback redirect on any port. The capture token it gets is
// for <server>/capture with the capture scope, and a refresh token.
const CAPTURE_CLIENT_ID = 'clipwise-recorder';
const CAPTURE_SCOPES = 'openid offline_access clipwise:capture';
// The capture token and its refresh token, encrypted with Electron's safeStorage
// (a key the Keychain holds for this app). Never written in the clear.
const CAPTURE_TOKEN_PATH = path.join(SUPPORT_DIR, 'capture-token.bin');
// How long before the access token runs out (600 s on the server) it is refreshed.
const CAPTURE_REFRESH_EARLY_MS = 60 * 1000;
// After a refresh whose every request failed on the network, the next is tried
// after this delay, doubled after each such failure up to the cap.
const CAPTURE_RETRY_FIRST_MS = 60 * 1000;
const CAPTURE_RETRY_MAX_MS = 60 * 60 * 1000;

// From a checkout, a GUI-launched Electron inherits a minimal PATH with no
// Homebrew on it, and the pipeline shells out to python3 and ffmpeg by name, so
// Homebrew is added. From the bundle every tool is named by full path
// (PIPELINE_TOOLS_ENV), so PATH is left as the app received it.
const PIPELINE_PATH = BUILD_INFO ? (process.env.PATH || '') : [
    ...new Set([
        ...(process.env.PATH || '').split(':').filter(Boolean),
        '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin',
    ]),
].join(':');

// How a pipeline script is started: the command, its arguments before the
// script's own, the working directory and the environment.
function pipelineSpawn(entry, args) {
    if (BUILD_INFO) {
        return {
            cmd: process.execPath,
            args: [entry, ...args],
            cwd: RESOURCES_DIR,
            env: withHostPrintFlag({ ...process.env, PATH: PIPELINE_PATH, ELECTRON_RUN_AS_NODE: '1', ...PIPELINE_TOOLS_ENV }),
        };
    }
    return { cmd: TSX_BIN, args: [entry, ...args], cwd: SERVER_DIR, env: withHostPrintFlag({ ...process.env, PATH: PIPELINE_PATH }) };
}

// diarize writes the member's own print (host-print-<stem>.json) only with
// this set, and it is set only while voice prints are on (SAA-260 step 3). A
// value inherited from this process's own environment is never passed on.
function withHostPrintFlag(env) {
    delete env.CLIPWISE_SAVE_HOST_PRINT;
    if (voicePrintsOn()) env.CLIPWISE_SAVE_HOST_PRINT = '1';
    return env;
}

// --- state ----------------------------------------------------------------

let tray = null;
// Set once quitApp has started tearing down, so anything that restarts
// itself on death — the detector — knows not to.
let isQuitting = false;
// 'stopped' | 'starting' | 'recording' | 'stalled'
let state = 'stopped';
let session = null;
// What caused the capture that is about to start, when it was not a person.
// Set immediately before the detection path calls startRecording() and
// consumed unconditionally there, so it can never survive to label a later,
// unrelated start. Carries the fact the removed "call detected" notification
// used to carry (SAA-151).
let pendingStartTrigger = null;
let teardownInFlight = false;

// Pipeline state is tracked separately from capture state, not folded into
// it. Transcription can take minutes and outlives the capture that
// triggered them; a single state variable would leave the tray claiming to be
// busy and refusing to start the next meeting's recording for no reason.
// { stem, state: 'running' | 'failed', proc }
let pipeline = null;

// Most recent permission finding, shown in the tray until dismissed.
// { denied: ['System Audio', …], blocked: bool, note: string|null }
let permissionIssue = null;

// Last time a recording↔stalled transition was allowed to notify.
let lastFlapNotifyMs = 0;

// Call detection (SAA-113). `detectApps` is the learned list, mirrored from
// DETECT_STORE_PATH; `detectProc` is the micwatch subprocess; `detectPending`
// is the prompt currently awaiting an answer, if any; `detectLastPrompt` maps
// a bundle ID to when it was last asked about, for DETECT_REPROMPT_MS.
//
// detectPending is deliberately in memory only. It is the whole of the
// "not now" answer: if this process dies, or the prompt is never answered, it
// disappears and nothing was written. { key, name, pid, at, timer, panel }
let detectApps = null;
let detectProc = null;
let detectPending = null;
const detectLastPrompt = new Map();

// The prompt panel on screen, if any (SAA-291): one at a time.
// { win, kind, token, view, key, shown, reason, drawTimer }. reason is set when
// it starts closing and is what the closed line says.
let promptPanel = null;
// The "signed out" notice is owed: set when a refresh signs this Mac out,
// cleared by its Sign in… or Later, or by signing in. While a detect prompt is
// up the notice waits, and comes back once the prompt closes.
let signedOutPanelWanted = false;

// App -> scope inference (SAA-170). Logic lives in app-scope.js (no
// Electron in it, same reason identity-answer.js is split out); this is
// just the lazy load and the lookup main.js's capture path calls.
let appScope = null;
function scopeForDetectedKey(key) {
    if (!key) return null;
    if (!appScope) appScope = loadAppScope(SUPPORT_DIR);
    return scopeForKey(key, appScope);
}

// The human-recognisable name for a detected-apps entry, preferring the
// app-scope store's `label` (e.g. "FaceTime" for the avconferenced daemon)
// over the process-derived `name` detectApps itself carries, and falling
// back to the raw key when neither is set. Read path only — the label lives
// in app-scope.js's store, not duplicated into detected-apps.json.
function displayNameForDetectedKey(key, entry) {
    if (!appScope) appScope = loadAppScope(SUPPORT_DIR);
    const scoped = appScope[key];
    return (scoped && scoped.label) || (entry && entry.name) || key;
}

// Which application keys are using the microphone right now, maintained from
// micwatch's in_start/in_stop pairs: key -> Map(pid -> { name, path }). A key
// is present only while at least one of its processes holds the microphone.
//
// A pid set rather than one entry per key (SAA-184): Chrome can run more than
// one helper process under the same bundle ID, and one entry per key let a
// second helper overwrite the first, so either one releasing emptied the key.
// Read for two questions: is a late-answered prompt's call still going, and
// which pids held the trigger's microphone when a capture started.
const detectActive = new Map();

function detectActiveName(key) {
    const pids = detectActive.get(key);
    if (!pids) return null;
    for (const v of pids.values()) return v.name;
    return null;
}

// The stop prompts (SAA-260 step 5): prompt-flow.js decides when each stopped
// capture is decided and when its window is on screen; main.js feeds it events
// (flowStep) and carries out its actions (runFlowAction). flowCaptures is what
// each token stands for, from the stop until the capture is answered, sent to
// the tray or its window closes: { capture, decision, external }, capture being
// { stem, recordingId, inferredScope, auto, durationMs, token }. external marks
// a window the member opened (tray, correction, voices), which the flow knows
// only as open and touched.
let flowState = promptFlow.initialState({ capMs: PROMPT_WAIT_CAP_MS });
const flowCaptures = new Map();
let flowTimer = null;
// The identity window on screen (SAA-114), at most one.
let identityWindow = null;
// The calendar's guests for a capture's stop window (SAA-221), by window
// token: calendarPrefillFrom's { title, named, unnamed }. Kept here and never on
// the capture object, because the later-marker is written from that object and
// a preview holds invitee addresses. Dropped when the window closes.
const calendarPreviews = new Map();
// The preview's invitees by person id, for the naming decision (SAA-260 step
// 5), by token: { inviteePersonIds, inviteePeople: [{ personId, name }],
// unnamedCount }, kept only when the preview matched an event. In memory only,
// as calendarPreviews, and dropped with the capture's turn.
const calendarInvitees = new Map();

// Menu-item text, not title text — see renderTray. These were tray-title
// suffixes and were the same overflow hazard as the permission suffix that
// actually triggered it.
// Functions rather than strings because the failed line names a file, and a
// file name that is not built from the stem is a literal `<stem>` on screen —
// which is what it read as, while the Retry item directly below it carried the
// real one (SAA-150).
const PIPELINE_NOTE = {
    running: () => 'Processing capture…',
    failed:  stem => `Processing failed — see pipeline-${stem}.json`,
};

// --- helpers --------------------------------------------------------------

function utcStamp() {
    const d = new Date();
    const p = n => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}` +
           `T${p(d.getUTCHours())}-${p(d.getUTCMinutes())}-${p(d.getUTCSeconds())}Z`;
}

function fileSize(p) {
    try { return fs.statSync(p).size; } catch { return 0; }
}

// One pre-flight CoreAudio snapshot: the device identity and nominal rate that
// seed the manifest. Taken before the children spawn, because neither child has
// reported its own format yet at the moment the manifest is written — see
// writeManifest. Since SAA-106 the mic entry is no longer final at that point:
// finalizeMicFormat overwrites it at teardown with the device and format miccap
// read back off the written file. These values remain what the manifest carries
// if that readback is unavailable.
function readDevices() {
    const out = execFileSync(AUDIODEVS_BIN, ['--once'], { encoding: 'utf8' });
    const field = (re, label) => {
        const m = out.match(re);
        if (!m) throw new Error(`audiodevs --once: could not parse ${label} from: ${out}`);
        return m[1];
    };
    // audiodevs reports 0 when the rate query fails. Unknown is null in the
    // manifest, never a plausible-looking number.
    const rate = (re, label) => {
        const n = Number(field(re, label));
        return Number.isFinite(n) && n > 0 ? n : null;
    };
    return {
        inName:  field(/\bin_name="([^"]*)"/, 'in_name'),
        inUid:   field(/\bin_uid="([^"]*)"/, 'in_uid'),
        inRate:  rate(/\bin_rate=(\S+)/, 'in_rate'),
        outName: field(/\bout_name="([^"]*)"/, 'out_name'),
        outUid:  field(/\bout_uid="([^"]*)"/, 'out_uid'),
        outRate: rate(/\bout_rate=(\S+)/, 'out_rate'),
        micPerm: field(/\bmic_perm=(\S+)/, 'mic_perm'),
        tapPerm: field(/\btap_perm=(\S+)/, 'tap_perm'),
    };
}

// Settings panes, for the affordance offered when a grant is missing. Telling
// someone permission is off without a way to fix it is only half an answer.
const SETTINGS_PANE = {
    'System Audio': 'x-apple.systempreferences:com.apple.preference.security?Privacy_AudioCapture',
    'Microphone':   'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
};

// Only an explicit denial counts. notDetermined resolves with a click (the
// prompt fires on first use, and SAA-90's start gate covers a non-answer), and
// unavailable/restricted are not statements about this user's grant.
function deniedServices(dev) {
    const out = [];
    if (dev.micPerm === 'denied') out.push('Microphone');
    if (dev.tapPerm === 'denied') out.push('System Audio');
    return out;
}

// The tray's and the notification's line for the services deniedServices found.
function deniedNote(denied) {
    return denied.length === 2
        ? 'Both audio permissions are off — capture would record nothing'
        : `${denied[0]} permission is off — fix it to record`;
}

// The manifest is what makes a capture a thing rather than a naming
// convention: an opaque id that does not depend on a correct clock, and the
// per-track device and rate that are otherwise recoverable only from child
// stderr that nothing preserves.
//
// Rates come from the CoreAudio query above, not from the children. systemtap
// and miccap both report their real format milliseconds after they start;
// waiting for that would make this a post-hoc artifact rather than something
// written at capture start. sample_rate_source records that provenance in the
// file so a consumer never has to guess which it is holding — and for the mic
// track it is rewritten to wav_fmt_chunk_readback once the file is finished.
function buildManifest(stamp, startedAt, dev, paths, trigger) {
    return {
        manifest_version: MANIFEST_VERSION,
        recording_id: randomUUID().toUpperCase(),
        started_at: startedAt,
        // The filename stem stays the human-readable handle. It is recorded,
        // not derived from — recording_id is the identifier.
        stem: stamp,
        // Which application's microphone use started this capture, or null
        // for a manual start (SAA-170). This is step one of that issue:
        // nothing downstream can be verified about app-inferred scope until
        // the app that triggered a capture is on the record somewhere other
        // than a variable that dies with the process.
        trigger_app: trigger ? { key: trigger.key, name: trigger.name } : null,
        // The recording-notice acknowledgement in force when this capture started
        // (SAA-227 part I), copied from consent.json. startRecording's gate has
        // already passed, so it is never null for a capture made by this build.
        notice: consent.noticeStamp(SUPPORT_DIR),
        tracks: [
            {
                track: 'system',
                file: path.basename(paths.tap),
                encoding: 'f32le',
                container: 'raw',
                channels: TAP_CHANNELS,
                sample_rate: dev.outRate,
                sample_rate_source: 'coreaudio_nominal_output',
                // The tap captures the default output device, so that is the
                // device this track belongs to.
                device_name: dev.outName,
                device_uid: dev.outUid,
            },
            {
                track: 'mic',
                file: path.basename(paths.mic),
                encoding: 'f32le',
                container: 'wav',
                sample_rate: dev.inRate,
                sample_rate_source: 'coreaudio_nominal_input',
                device_name: dev.inName,
                device_uid: dev.inUid,
            },
        ],
        logs: [paths.tapLog, paths.micLog, paths.pollLog].map(p => path.basename(p)),
        // Permission state at capture start. This is the only thing that can
        // tell a denied tap from a tap with nothing playing — the two are
        // bitwise identical in the audio itself (SAA-87). The classifier
        // downstream reads these; without them a silent tap is indeterminate.
        permissions: {
            mic: dev.micPerm,
            tap: dev.tapPerm,
            mic_source: 'avcapturedevice_authorization_status',
            tap_source: 'tcc_access_preflight_kTCCServiceAudioCapture',
        },
    };
}

// Rewrite the manifest's mic track from the format miccap read back off the
// finished WAV, replacing the CoreAudio nominal rate captured at start.
//
// The two are not always the same. A 2026-08-14 capture shipped a manifest
// declaring 24000 Hz for a track written at 48000 — anything trusting it read
// that timeline at half speed. The nominal rate is what the device said it
// would do; the fmt chunk is what it did. Only the second is a fact about the
// file, so it becomes authoritative and the first is kept alongside it under
// requested_sample_rate rather than discarded.
//
// Runs after the children are gone, because the readback line is written by
// miccap's SIGINT handler once the header has been patched. A failure here is
// logged and swallowed: the audio is already on disk and refusing to finish
// the capture over a metadata rewrite would be a worse outcome than a manifest
// that still carries the requested value.
function finalizeMicFormat(paths) {
    try {
        const log = fs.readFileSync(paths.micLog, 'utf8');
        const m = [...log.matchAll(
            /^readback format_tag=0x([0-9a-fA-F]+) channels=(\d+) sample_rate=(\d+) bits=(\d+) block_align=(\d+) data_bytes=(\d+) frames=(\d+) duration_s=([\d.]+)/gm,
        )].pop();
        if (!m) {
            console.error(`manifest: no readback line in ${paths.micLog} — mic format left as requested`);
            return;
        }
        const manifest = JSON.parse(fs.readFileSync(paths.manifest, 'utf8'));
        const track = (manifest.tracks || []).find(t => t.track === 'mic');
        if (!track) {
            console.error('manifest: no mic track to update');
            return;
        }
        // The device, from the same source, for the same reason. miccap
        // resolves kAudioHardwarePropertyDefaultInputDevice itself, so the name
        // readDevices() saw at start is a prediction — and the default input
        // can change between the two. A manifest naming a device that was not
        // the one recorded is the same class of lie as a wrong sample rate.
        // Last match, not first: logs are opened in append mode, so a reused
        // stem leaves earlier captures in the same file. Taking the first
        // device line and the last format line would describe two different
        // captures in one manifest entry.
        const d = [...log.matchAll(/^device=(.*) uid=(\S+) id=(\d+)$/gm)].pop();
        if (d) {
            track.requested_device_name = track.device_name;
            track.requested_device_uid = track.device_uid;
            track.device_name = d[1];
            track.device_uid = d[2];
            track.device_id = Number(d[3]);
            track.device_source = 'miccap_resolved_default_input';
            if (track.requested_device_uid !== track.device_uid) {
                console.error(
                    `manifest: mic device corrected ${track.requested_device_uid} -> ${track.device_uid} (default input changed between start and spawn)`);
            }
        } else {
            console.error(`manifest: no device line in ${paths.micLog} — mic device left as requested`);
        }

        track.requested_sample_rate = track.sample_rate;
        track.requested_sample_rate_source = track.sample_rate_source;
        track.sample_rate = Number(m[3]);
        track.sample_rate_source = 'wav_fmt_chunk_readback';
        track.format_tag = `0x${m[1].toLowerCase().padStart(4, '0')}`;
        track.channels = Number(m[2]);
        track.bits = Number(m[4]);
        track.block_align = Number(m[5]);
        track.data_bytes = Number(m[6]);
        track.frames = Number(m[7]);
        track.duration_s = Number(m[8]);
        fs.writeFileSync(paths.manifest, JSON.stringify(manifest, null, 2) + '\n');
        if (track.requested_sample_rate !== track.sample_rate) {
            console.error(
                `manifest: mic rate corrected ${track.requested_sample_rate} -> ${track.sample_rate} from the written file`);
        }
    } catch (err) {
        console.error(`manifest: mic format readback failed: ${String(err)}`);
    }
}

// The same treatment for the tap track, and the more urgent half of it: the
// 2026-08-14 capture that declared 24000 Hz for a track written at 48000 was
// this field, not the mic's. coreaudio_nominal_output is what the output device
// said its rate was at capture start; systemtap reports the format of the tap
// stream it actually opened (kAudioTapPropertyFormat), which is what the bytes
// on disk are in.
//
// The tap file is headerless, so there is no fmt chunk to re-read — the format
// comes from systemtap's log and the byte count comes from the file itself,
// which is the part no log can be wrong about. If the two disagree the file
// wins and the discrepancy is logged.
//
// The tap's device is not read back: systemtap logs no device identity, so
// device_name/device_uid stay as readDevices() saw them. Noted rather than
// silently implied to be verified.
function finalizeTapFormat(paths) {
    try {
        const log = fs.readFileSync(paths.tapLog, 'utf8');
        const m = [...log.matchAll(
            /^format sample_rate=(\d+) channels=(\d+) bits=(\d+) is_float=(\w+) is_packed=(\w+)/gm,
        )].pop();
        if (!m) {
            console.error(`manifest: no format line in ${paths.tapLog} — tap format left as requested`);
            return;
        }
        const manifest = JSON.parse(fs.readFileSync(paths.manifest, 'utf8'));
        const track = (manifest.tracks || []).find(t => t.track === 'system');
        if (!track) {
            console.error('manifest: no system track to update');
            return;
        }
        const rate = Number(m[1]);
        const channels = Number(m[2]);
        const bits = Number(m[3]);

        // Ground truth for length. bytes_written is also logged, but a log line
        // is a claim about the file and the file is the file.
        let dataBytes = null;
        try { dataBytes = fs.statSync(paths.tap).size; } catch {}
        const claimed = [...log.matchAll(/^system_tap_stopped wall_ns=\d+ bytes_written=(\d+)/gm)].pop();
        if (claimed && dataBytes !== null && Number(claimed[1]) !== dataBytes) {
            console.error(
                `manifest: tap bytes_written=${claimed[1]} but file is ${dataBytes} — using the file`);
        }

        track.requested_sample_rate = track.sample_rate;
        track.requested_sample_rate_source = track.sample_rate_source;
        track.sample_rate = rate;
        track.sample_rate_source = 'systemtap_reported_tap_format';
        track.requested_channels = track.channels;
        track.channels = channels;
        track.bits = bits;
        track.is_float = m[4] === 'true';
        track.is_packed = m[5] === 'true';
        track.device_source = 'coreaudio_default_output_at_start';
        if (dataBytes !== null) {
            const blockAlign = (bits / 8) * channels;
            track.data_bytes = dataBytes;
            track.frames = blockAlign > 0 ? Math.floor(dataBytes / blockAlign) : null;
            track.duration_s = (rate > 0 && track.frames !== null)
                ? Number((track.frames / rate).toFixed(3))
                : null;
        }
        fs.writeFileSync(paths.manifest, JSON.stringify(manifest, null, 2) + '\n');
        if (track.requested_sample_rate !== track.sample_rate) {
            console.error(
                `manifest: tap rate corrected ${track.requested_sample_rate} -> ${track.sample_rate} from systemtap's reported format`);
        }
    } catch (err) {
        console.error(`manifest: tap format readback failed: ${String(err)}`);
    }
}

function spawnChild(cmd, args, env, logPath) {
    const fd = fs.openSync(logPath, 'a');
    const proc = spawn(cmd, args, {
        env,
        stdio: ['ignore', 'ignore', fd],
    });
    fs.closeSync(fd);
    return proc;
}

// --- tray icon ------------------------------------------------------------
//
// The tray was title-only, and a title-only item is sized by its text. When
// the status string grew from "Starting" to "Starting · Partial capture" the
// item silently disappeared from a full menu bar — macOS drops what does not
// fit, with no error and the app still running. An icon gives the item a fixed
// width it can never outgrow, so the failure cannot recur however the status
// vocabulary changes later. Status detail lives in the menu; the title stays
// down to a few characters.
//
// The icon is generated rather than shipped as an asset: a coloured dot is a
// few lines of PNG encoding, and that beats a binary file in the repo that
// nothing can diff.

const CRC_TABLE = (() => {
    const t = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        t[n] = c;
    }
    return t;
})();

function crc32(buf) {
    let c = -1;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ -1) >>> 0;
}

function pngChunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
}

// 32x32 RGBA dot, rendered at 16pt via scaleFactor 2.
function dotIcon(hex) {
    const size = 32, radius = 10, centre = (size - 1) / 2;
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    const raw = Buffer.alloc(size * (size * 4 + 1));
    let o = 0;
    for (let y = 0; y < size; y++) {
        raw[o++] = 0; // filter: none
        for (let x = 0; x < size; x++) {
            const d = Math.hypot(x - centre, y - centre);
            // One pixel of feather at the edge, so it does not look jagged.
            const a = Math.max(0, Math.min(1, radius + 0.5 - d));
            raw[o++] = r; raw[o++] = g; raw[o++] = b; raw[o++] = Math.round(a * 255);
        }
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(size, 0);
    ihdr.writeUInt32BE(size, 4);
    ihdr[8] = 8;   // bit depth
    ihdr[9] = 6;   // colour type: RGBA
    const png = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', zlib.deflateSync(raw)),
        pngChunk('IEND', Buffer.alloc(0)),
    ]);
    return nativeImage.createFromBuffer(png, { scaleFactor: 2 });
}

// Still here, and still the state palette — the drawn assets below use these
// same four hex values, and dotIcon remains the fallback when an asset cannot
// be read.
const DOT = {
    stopped:   '#8E8E93',
    starting:  '#FF9F0A',
    recording: '#FF453A',
    stalled:   '#FFD60A',
};

// --- the drawn marks (SAA-130) --------------------------------------------
//
// A hybrid, not a single variant, and the split is deliberate:
//
//   stopped    template   the resting state, and the one the icon spends
//   starting   template   almost all its life in. Its neighbours in the menu
//                         bar are all monochrome, so it should sit among them
//                         quietly and follow the bar from light to dark.
//   recording  colour     colour means "this needs you". Red while recording
//   stalled    colour     is macOS's own idiom, and yellow says attention.
//
// The colour variant was measured as nearly invisible in the stopped state —
// grey bars on a grey bar — and that is exactly the state in which finding
// Clipwise in the menu bar is already a known problem (SAA-105).
//
// Mixing the two on one Tray is only possible because template-ness is a
// property of each NativeImage rather than of the Tray. Confirmed rather than
// assumed, on both layers: AppKit redraws the same status item's button as
// colour -> template -> colour with no latching, and Electron preserves each
// image's flag across four alternating setImage calls. Tray exposes no
// template API at all, which is the structural reason there is nothing to
// latch.
//
// Both full variants stay on disk. Switching to all-template or all-colour is
// this table, and nothing else.
const TRAY_VARIANT = {
    stopped:   'template',
    starting:  'template',
    recording: 'colour',
    stalled:   'colour',
};

const TRAY_ASSET_DIR = BUILD_INFO
    ? path.resolve(__dirname, '..', 'tray')
    : path.join(__dirname, 'assets', 'tray');

// createFromPath picks up the @2x sibling on its own — verified, the loaded
// image reports scaleFactors [1,2] where a file with no sibling reports [1].
// So only the base name is ever named here.
function loadTrayIcon(s) {
    const template = TRAY_VARIANT[s] === 'template';
    const file = path.join(TRAY_ASSET_DIR, `${s}${template ? 'Template' : ''}.png`);
    let img = null;
    try {
        img = nativeImage.createFromPath(file);
    } catch (err) {
        console.error(`tray: ${file} failed to load: ${String(err)}`);
    }
    // createFromPath does NOT throw on a missing or unreadable file: it returns
    // an EMPTY image, and an empty image renders as no menu bar icon at all.
    // That is the same shape of silent failure this whole area keeps producing,
    // so it is checked rather than trusted, and the generated dot is still here
    // to fall back to. A plain icon beats an invisible one.
    if (!img || img.isEmpty()) {
        console.error(`tray: ${file} missing or empty — falling back to the generated dot`);
        return dotIcon(DOT[s]);
    }
    img.setTemplateImage(template);
    return img;
}

const ICON = {};
function iconFor(s) {
    if (!ICON[s]) ICON[s] = loadTrayIcon(s);
    return ICON[s];
}

// --- tray -----------------------------------------------------------------

// The learned list, and the way back from any answer given to it. This is what
// makes "never ask" reversible rather than a trap, so it is not optional
// decoration — a durable decline with no visible way to undo it would be the
// worst outcome of the whole design.
//
// A control surface only: which applications may start a capture, and nothing
// about meetings, recordings or transcripts. That is the line the milestone
// guardrail draws, and it is the reason this is allowed to exist at all.
function detectedAppsMenu() {
    if (!detectApps) detectApps = loadDetectApps();
    const displayName = key => displayNameForDetectedKey(key, detectApps[key]);
    const keys = Object.keys(detectApps).sort((a, b) =>
        displayName(a).localeCompare(displayName(b)));
    if (keys.length === 0) {
        return {
            label: 'Detected applications',
            submenu: [{ label: 'None yet — Clipwise asks the first time', enabled: false }],
        };
    }
    return {
        label: 'Detected applications',
        submenu: keys.map(key => {
            const entry = detectApps[key];
            const decisionLabel = entry.decision === 'record' ? 'Always record' : 'Never ask';
            return {
                label: `${displayName(key)} — ${decisionLabel}`,
                submenu: [
                    { label: 'Always record', type: 'radio', checked: entry.decision === 'record',
                      click: () => setAppDecision(key, 'record', entry.name) },
                    { label: 'Never ask', type: 'radio', checked: entry.decision === 'never',
                      click: () => setAppDecision(key, 'never', entry.name) },
                    { type: 'separator' },
                    // Back to unknown: the next time it uses the microphone
                    // Clipwise asks again, as if it had never been answered.
                    { label: 'Forget this app', click: () => setAppDecision(key, null) },
                ],
            };
        }),
    };
}

// Compact relative time for a stem, for the tray item's label — same
// escalating precision as identity.html's own formatCaptureStem, kept
// separate rather than shared: that one runs in the renderer and measures
// duration too, this one is main-process-only and just needs "when."
function stemRelativeTime(stem) {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})Z$/.exec(stem || '');
    if (!m) return stem || '';
    const d = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`);
    if (Number.isNaN(d.getTime())) return stem;
    const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    const now = new Date();
    const midnight = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate());
    const daysAgo = Math.round((midnight(now) - midnight(d)) / 86400000);
    if (daysAgo <= 0) return time;
    if (daysAgo === 1) return `Yesterday ${time}`;
    if (daysAgo <= 6) return `${d.toLocaleDateString(undefined, { weekday: 'short' })} ${time}`;
    return `${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} ${time}`;
}

// "<Mon> <day>" for a stem, e.g. "Sep 14" — the "Fix speaker names…" tray
// item names the call by date only (SAA-195), not time: it identifies which
// call is being corrected, and a call has at most one named-voices answer,
// so the date alone is unambiguous.
function stemDateLabel(stem) {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})Z$/.exec(stem || '');
    if (!m) return stem || '';
    const d = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`);
    if (Number.isNaN(d.getTime())) return stem;
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

// --- save transcript (SAA-199) --------------------------------------------

let savingTranscript = false;

// Recent meetings' Save transcript (SAA-281 took it off the menu: a long title
// pushed the date out of view). The file is built by the server, into a
// temporary path; the person then picks where it goes, in a Save dialog
// opening on Downloads.
function saveTranscript(meeting) {
    if (savingTranscript || meeting.state !== 'ready') return;
    savingTranscript = true;
    renderTray();
    sendMeetingsData();
    const tmp = path.join(os.tmpdir(), `clipwise-transcript-${randomUUID()}.txt`);
    const done = () => {
        try { fs.rmSync(tmp, { force: true }); } catch {}
        savingTranscript = false;
        renderTray();
        sendMeetingsData();
    };
    // The day log gets the error's code only: an fs error's message names the
    // file, and the file is named after the meeting. The notification keeps it.
    const failed = (err) => {
        console.error(logLines.saveTranscriptFailedLine(meeting.stem, err));
        notify('transcript-not-built', 'Clipwise: transcript not saved', `Couldn't build the transcript for ${meeting.stem}: ${(err && err.message) || String(err)}`);
    };
    buildTranscriptFromServer(meeting.stem, tmp)
        .then((meta) => offerTranscriptSave(meeting, tmp, meta), (err) => failed(err))
        .catch((e) => {
            console.error(logLines.saveTranscriptFailedLine(meeting.stem, e));
            notify('transcript-not-saved', 'Clipwise: transcript not saved', String(e.message || e));
        })
        .finally(done);
}

// The file the server builds for this capture (GET /captures/:captureId/transcript,
// the same builder get_transcript reads through), in this Mac's time zone, written
// to `tmp`. Resolves the file's fields (suggestedFileName, turns,
// unattributedTurns); only the text's SHA-256 is logged.
async function buildTranscriptFromServer(stem, tmp) {
    const server = signedInServer();
    // Each with a code, since the code is all the day log keeps of it.
    const fail = (code, message) => Object.assign(new Error(message), { code });
    if (!server) throw fail('not_signed_in', 'not signed in to the capture server');
    const captureId = captureIdFor(stem);
    if (!captureId) throw fail('no_recording_id', `manifest-${stem}.json has no recording_id`);
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const reply = await captureServerRequest(server, 'GET', `/captures/${captureId}/transcript?tz=${encodeURIComponent(tz)}`);
    if (reply.status !== 200 || typeof reply.json.text !== 'string') {
        throw fail(`server_${reply.status ?? 'no_reply'}${reply.json.error ? `_${reply.json.error}` : ''}`,
            `server ${reply.status ?? 'no reply'} ${reply.json.error || ''}`.trim());
    }
    const hash = createHash('sha256').update(Buffer.from(reply.json.text, 'utf8')).digest('hex');
    console.error(`[clipwise-recorder] save-transcript ${stem}: server 200 sha256=${hash}`);
    fs.writeFileSync(tmp, reply.json.text, 'utf8');
    return reply.json;
}

// The Save dialog for a transcript file built at `tmp`, and the copy to where the
// person picks.
async function offerTranscriptSave(meeting, tmp, meta) {
    app.focus({ steal: true });
    const { canceled, filePath } = await dialog.showSaveDialog({
        title: 'Save transcript',
        defaultPath: path.join(app.getPath('downloads'), meta.suggestedFileName),
        filters: [{ name: 'Text', extensions: ['txt'] }],
    });
    if (canceled || !filePath) return;
    fs.copyFileSync(tmp, filePath);
    console.error(logLines.saveTranscriptSavedLine(meeting.stem, meta.turns, meta.unattributedTurns));
    notify('transcript-saved', 'Clipwise: transcript saved', path.basename(filePath));
}

// --- recent meetings window (SAA-217) -------------------------------------
//
// The past week's captures, to pick the right meeting before acting on it
// (Architecture Decision 18). Rows come from meetings.js — files only, no
// transcript is read. The window offers the two actions that need a chosen
// meeting: save its transcript (the same path as the tray item) and fix its
// speaker names (the naming window, reopened for that recording).

let meetingsWindow = null;
let meetingsTimer = null;
const STEM_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z$/;

function sendMeetingsData() {
    if (!meetingsWindow || meetingsWindow.isDestroyed()) return;
    meetingsWindow.webContents.send('meetings:data', {
        rows: listMeetings(OUTDIR, undefined, undefined, { ...captureStateOpts(), notes: Object.fromEntries(renameNotes) }),
        trashed: listTrashed(OUTDIR),
        saving: savingTranscript,
        busy: trashBusy,
    });
}

// --- trash (SAA-154) --------------------------------------------------------
// Move to trash, Restore and Delete permanently, one or several at once. The
// server decides (runTrashOnServer): this asks, sends it, and reports what it
// said. One batch at a time.

let trashBusy = false;

// One line of the delete confirmation: title, who was on the call, when. Most
// are "Untitled", and calls minutes apart look alike without the names.
function meetingLine(r) {
    const when = new Date(r.startedAtMs).toLocaleString(undefined, {
        weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
    });
    const who = r.participants && r.participants.length ? r.participants.join(', ') : 'No one named';
    return `\u2022 ${r.title || 'Untitled'} \u00b7 ${who} \u2014 ${when}`;
}

// How many captures go to the server in one run (SAA-262). Select-all in the
// trash can pick more: they go in runs of this many until every one is done.
const TRASH_BATCH = 100;

async function changeTrash(action, rawStems) {
    if (trashBusy) return;
    if (!Array.isArray(rawStems)) return;
    // No count limit (SAA-262): what the window sent is re-checked against the
    // disk just below, so only captures this Mac has go on.
    const unique = Array.from(new Set(rawStems.filter((s) => typeof s === 'string' && STEM_PATTERN.test(s))));
    // Re-checked at click time: what the window showed may be stale.
    let stems;
    if (action === 'trash') {
        stems = unique.filter((s) => !isTrashed(OUTDIR, s) && classifyCapture(OUTDIR, s, undefined, captureStateOpts()).state !== 'pending');
    } else {
        stems = unique.filter((s) => isTrashed(OUTDIR, s));
    }
    if (stems.length === 0) { sendMeetingsData(); return; }

    if (action === 'delete') {
        // The confirmation names the first 10 meetings (confirmationList) and
        // counts the rest, from what is on disk, not from what the window sent.
        // Cancel is the default and deletes nothing.
        const byStem = new Map(listTrashed(OUTDIR).map((r) => [r.stem, r]));
        const lines = stems.map((s) => meetingLine(byStem.get(s) || { startedAtMs: stemTimeMs(s), title: null, participants: [] }));
        try { app.focus({ steal: true }); } catch {}
        const { response } = await dialog.showMessageBox(meetingsWindow && !meetingsWindow.isDestroyed() ? meetingsWindow : undefined, {
            type: 'warning',
            buttons: ['Cancel', 'Delete permanently'],
            defaultId: 0,
            cancelId: 0,
            message: stems.length === 1 ? 'Permanently delete this meeting?' : `Permanently delete these ${stems.length} meetings?`,
            detail: `${confirmationList(lines).join('\n')}\n\nThe audio, the transcript and everything taken from it are deleted. This can't be undone.`,
        });
        if (response !== 1) return;
        // Restored while the dialog was open? Only what is still in the trash.
        stems = stems.filter((s) => isTrashed(OUTDIR, s));
        if (stems.length === 0) { sendMeetingsData(); return; }
    }

    // The server decides and this Mac follows it (SAA-227 part L decision 8),
    // in runs of TRASH_BATCH, the window redrawn after each. A run in which the
    // server couldn't be reached at all ends it: the rest are reported as not
    // done rather than each waiting out its own timeout.
    trashBusy = true;
    sendMeetingsData();
    const results = [];
    try {
        let unreachable = false;
        for (const batch of inBatches(stems, TRASH_BATCH)) {
            if (unreachable) {
                results.push(...batch.map((stem) => ({ action, stem, ok: false, code: 'server_unreachable', message: 'not tried: the server could not be reached' })));
                continue;
            }
            const done = await runTrashOnServer(action, batch);
            results.push(...done);
            unreachable = done.length > 0 && done.every((r) => r.code === 'server_unreachable');
            sendMeetingsData();
        }
    } finally {
        trashBusy = false;
    }
    const failed = results.filter((r) => !r.ok);
    for (const r of results) {
        console.error(`[clipwise-recorder] trash ${action} ${r.stem}: ${r.ok ? 'ok' : `failed (${r.code}) ${r.message}`}`);
    }
    if (failed.length > 0) {
        const verb = { trash: 'moved to trash', restore: 'restored', delete: 'deleted' }[action];
        // "Nothing was …" only when nothing was: a run that reached the server
        // for some before it dropped says how many were not done (SAA-262).
        if (failed.length === results.length && failed.every((r) => r.code === 'server_unreachable')) {
            notify('trash-unreachable', `Clipwise: not ${verb}`, `Couldn't reach the Clipwise server. Nothing was ${verb}.`);
        } else {
            notify('trash-refused', `Clipwise: ${failed.length} not ${verb}`, `${failed[0].message || failed[0].code}`);
        }
    }
    renderTray();
    sendMeetingsData();
}

// Every window's page runs with no Node (SAA-243 window hardening): isolated
// from its preload, sandboxed, no nodeIntegration. Its preload, beside main.js,
// exposes that window's IPC channels and nothing else.
function windowPreferences(preload) {
    return { preload: path.join(__dirname, preload), contextIsolation: true, sandbox: true, nodeIntegration: false };
}

function openMeetingsWindow() {
    // A row whose status is unknown gets its answer while the window is open.
    askJobsAgain('Recent meetings opened');
    // And every row its title as the server holds it now (SAA-135).
    void syncTitles();
    if (meetingsWindow && !meetingsWindow.isDestroyed()) {
        meetingsWindow.show();
        try { app.focus({ steal: true }); } catch {}
        return;
    }
    meetingsWindow = new BrowserWindow({
        width: 640,
        height: 560,
        minWidth: 520,
        minHeight: 320,
        title: 'Recent meetings',
        show: false,
        webPreferences: windowPreferences('meetings-preload.js'),
    });
    const win = meetingsWindow;
    win.once('ready-to-show', () => {
        win.show();
        try { app.focus({ steal: true }); } catch {}
    });
    win.on('closed', () => {
        if (meetingsTimer) { clearInterval(meetingsTimer); meetingsTimer = null; }
        if (meetingsWindow === win) meetingsWindow = null;
    });
    // A capture still being processed becomes ready on its own.
    meetingsTimer = setInterval(sendMeetingsData, 5000);
    win.loadFile(MEETINGS_HTML).catch((err) => {
        console.error(`meetings: window failed to load: ${String(err)}`);
        try { win.close(); } catch {}
    });
}

function registerMeetingsIpc() {
    ipcMain.on('meetings:ready', () => sendMeetingsData());
    ipcMain.on('meetings:save', (_event, payload) => {
        const stem = payload && payload.stem;
        if (typeof stem !== 'string' || !STEM_PATTERN.test(stem)) return;
        // Re-classified at click time: what the row showed may be stale.
        const c = classifyCapture(OUTDIR, stem, undefined, captureStateOpts());
        if (c.state !== 'ready' || isTrashed(OUTDIR, stem)) {
            notify('transcript-not-ready', 'Clipwise: nothing to save', `The capture ${stem} has no transcript to save yet.`);
            sendMeetingsData();
            return;
        }
        saveTranscript(c);
    });
    ipcMain.on('meetings:trash', (_event, payload) => { changeTrash('trash', payload && payload.stems); });
    ipcMain.on('meetings:restore', (_event, payload) => { changeTrash('restore', payload && payload.stems); });
    ipcMain.on('meetings:delete', (_event, payload) => { changeTrash('delete', payload && payload.stems); });
    ipcMain.on('meetings:fix', (_event, payload) => {
        const stem = payload && payload.stem;
        if (typeof stem !== 'string' || !STEM_PATTERN.test(stem)) return;
        if (isTrashed(OUTDIR, stem)) return; // in the trash: not acted on (SAA-154)
        // A rename only when names were already saved; otherwise it is the
        // first naming of this call's voices.
        reopenVoiceNaming(stem, { rename: readVoiceNamesAnswer(OUTDIR, stem) !== null });
    });
    ipcMain.on('meetings:rename', (_event, payload) => {
        void renameMeeting(payload && payload.stem, payload && payload.title);
    });
    ipcMain.on('meetings:change-identity', (_event, payload) => {
        const stem = payload && payload.stem;
        if (typeof stem !== 'string' || !STEM_PATTERN.test(stem)) return;
        if (isTrashed(OUTDIR, stem)) return; // in the trash: not acted on (SAA-154)
        reopenIdentityForCorrection(stem);
    });
}

// --- voice prints, watch only (SAA-260 step 3) ------------------------------
//
// Off by default; the tray's "Recognize voices…" opens the opt-in screen. While
// on: after a capture's pipeline, the member's own print diarize wrote is taken
// into the store and every voice is scored against the prints (voice-match.js,
// logged only, nobody named); after each send, the server's person ids enrol
// the confirmed voices (voice-prints.js). The store is encrypted with
// safeStorage, as the capture token is. Nothing in it is ever uploaded. The
// day log gets counts and words only.
let voicePrintsStore = null;
let voicePrintsWindow = null;

function voicePrints() {
    if (!voicePrintsStore) {
        voicePrintsStore = voicePrintsModule.createVoicePrints({
            supportDir: SUPPORT_DIR,
            outdir: OUTDIR,
            encrypt: (s) => safeStorage.encryptString(s),
            decrypt: (b) => safeStorage.decryptString(b),
        });
    }
    return voicePrintsStore;
}

function voicePrintsOn() {
    try { return voicePrints().isEnabled(); } catch { return false; }
}

// After a capture's pipeline (or a recovery pass) finished it.
function voicePrintsAfterPipeline(stem) {
    try {
        const vp = voicePrints();
        const host = vp.ingestHostPrint(stem);
        const m = matchCapture(vp, OUTDIR, stem);
        if (host !== 'none' || !m.skipped) {
            console.error(`[clipwise-recorder] voice prints ${stem}: host print ${host}, ${m.skipped ? `match skipped (${m.skipped})` : `matched ${m.voices} voice(s) against ${m.profiles} print(s)`}`);
        }
    } catch (err) {
        console.error(`[clipwise-recorder] voice prints ${stem}: after pipeline failed (${err.code || err.name})`);
    }
}

// The member's mic split (SAA-405 P3), after a capture's pipeline: which mic
// voice is the member's and which voice each mic line goes to, written to
// mic-split-<stem>.json for the send (capture-payload.js) and the own print
// (voice-prints.js). Runs whether prints are on or off; with them on, the
// member's own print (less this capture's contribution) picks the member on a
// call that isn't solo, and the scores go to the score log. The day log gets
// one line of counts. Never throws. The file is written on every run, split
// null when there is none (SAA-405 P5 R2b); with no split, or no file (a write
// that failed), the capture is sent without one, as today.
function micSplitAfterPipeline(stem) {
    try {
        let self = null;
        const on = voicePrintsOn();
        if (on) {
            try { self = voicePrints().matchProfiles(stem).self; } catch { self = null; }
        }
        const r = micSplitModule.writeMicSplitFor({ outdir: OUTDIR, stem, self });
        console.error(logLines.micSplitLine(stem, r.decision, r.sent, r.reason));
        const line = on ? micSplitModule.micMatchScoreLine({ stem, decision: r.decision, modelRevision: r.modelRevision, at: new Date().toISOString() }) : null;
        if (line) voicePrints().appendScoreLines([line]);
    } catch (err) {
        console.error(`[clipwise-recorder] mic split ${stem}: failed (${err.code || err.name})`);
    }
}

// At a capture's pipeline exit, normal or recovery: the mic split first, then
// the voice prints, which read it (decided 12-06; mic-split.js
// afterPipelineInOrder holds the order, and check-mic-split.js checks it).
function afterPipeline(stem) {
    micSplitModule.afterPipelineInOrder(stem, { writeMicSplit: micSplitAfterPipeline, voicePrintsAfter: voicePrintsAfterPipeline });
}

// After a send the server answered 200 or 201: its person ids for the voices.
// The voices named with no question (SAA-260 step 5, decision 2) are left out:
// readVoiceDecision's list, or null for a file that can't be read, which
// enrols nothing from the call (voice-prints.js enrolFromMapping).
function voicePrintsAfterSend(stem, people) {
    try {
        const automatic = readVoiceDecision(OUTDIR, stem);
        if (automatic === null) console.error(`[clipwise-recorder] voice prints ${stem}: voice-decision unreadable — nothing enrolled from this call`);
        const r = voicePrints().enrolFromMapping(stem, people, { automatic });
        if (!r.skipped) console.error(`[clipwise-recorder] voice prints ${stem}: enrolled ${r.enrolled}, counted ${r.deferred}, refused ${r.refused}, replaced ${r.removed}`);
        sendVoicePrintsData();
    } catch (err) {
        console.error(`[clipwise-recorder] voice prints ${stem}: enrolment failed (${err.code || err.name})`);
    }
}

// While prints are off (SAA-243 item 7): at launch and at a recovery exit, every
// capture's diarize embeddings, plus a store or waiting host print a turn-off
// cut short left; at a pipeline exit, that capture's. Never throws
// (runRemovalWhileOff), so a launch always finishes. endedProc: the pipeline
// process whose exit this is, so its own stem is not skipped.
function voicePrintsRemoveWhileOff(reason, stem = null, endedProc = null) {
    return voicePrintsModule.runRemovalWhileOff(voicePrints, {
        reason, stem,
        skip: voicePrintsModule.removalSkip({ pipeline, recovering: !!recoveryProc, endedProc }),
        log: (line) => console.error(line),
    });
}

// Before a capture's files are deleted from the trash.
function voicePrintsRemoveRecording(stem) {
    try {
        const r = voicePrints().removeRecording(stem);
        if (r.contributions || r.scoreLines) console.error(`[clipwise-recorder] voice prints ${stem}: removed ${r.contributions} contribution(s), ${r.scoreLines} score line(s)`);
        sendVoicePrintsData();
    } catch (err) {
        console.error(`[clipwise-recorder] voice prints ${stem}: removal failed (${err.code || err.name})`);
    }
}

// The opt-in statement for a page: this build's version of notice/voice-prints-
// statement-v<N>.txt (voice-prints.js readStatement). Missing or unreadable is
// logged and gives null: the page then shows that it couldn't be loaded, with
// "Turn on" off, and the enable handler turns nothing on.
function voicePrintsStatementForPage() {
    try {
        return voicePrintsModule.readStatement();
    } catch (err) {
        console.error(`[clipwise-recorder] voice prints: could not read the statement v${voicePrintsModule.STATEMENT_VERSION} (${err.code || err.name})`);
        return null;
    }
}

function sendVoicePrintsData() {
    if (!voicePrintsWindow || voicePrintsWindow.isDestroyed()) return;
    const text = { statement: voicePrintsStatementForPage(), advice: voicePrintsModule.ADVICE };
    let data = { enabled: false, profiles: null, ...text };
    try {
        const vp = voicePrints();
        data = { enabled: vp.isEnabled(), profiles: vp.isEnabled() ? vp.listProfiles() : null, ...text };
    } catch (err) {
        console.error(`[clipwise-recorder] voice prints: could not read the store (${err.code || err.name})`);
    }
    // The member's name for their own print's row (SAA-405 R5), the copy the
    // identity window last saved from the account (identity-self.json). No
    // network here; with none saved, the page shows "You".
    voicePrintsWindow.webContents.send('voice-prints:data', { ...data, selfName: readSelfName() });
}

function openVoicePrintsWindow() {
    if (voicePrintsWindow && !voicePrintsWindow.isDestroyed()) {
        voicePrintsWindow.show();
        try { app.focus({ steal: true }); } catch {}
        return;
    }
    voicePrintsWindow = new BrowserWindow({
        width: 520,
        height: 470,
        minWidth: 440,
        minHeight: 360,
        title: 'Recognize voices',
        show: false,
        webPreferences: windowPreferences('voice-prints-preload.js'),
    });
    const win = voicePrintsWindow;
    win.once('ready-to-show', () => {
        win.show();
        try { app.focus({ steal: true }); } catch {}
    });
    win.on('closed', () => {
        if (voicePrintsWindow === win) voicePrintsWindow = null;
    });
    win.loadFile(VOICE_PRINTS_HTML).catch((err) => {
        console.error(`voice prints: window failed to load: ${String(err)}`);
        try { win.close(); } catch {}
    });
}

function registerVoicePrintsIpc() {
    const parent = () => (voicePrintsWindow && !voicePrintsWindow.isDestroyed() ? voicePrintsWindow : undefined);
    ipcMain.on('voice-prints:ready', () => sendVoicePrintsData());
    ipcMain.on('voice-prints:enable', async (_event, payload) => {
        const version = payload && payload.statementVersion;
        // A statement that could not be read can't be agreed to, whatever the
        // page sent: its button is off, and nothing is turned on here either.
        if (!voicePrintsModule.statementAgreeable(voicePrintsStatementForPage())) {
            console.error('[clipwise-recorder] voice prints: not turned on (the statement could not be loaded)');
            sendVoicePrintsData();
            return;
        }
        if (!safeStorage.isEncryptionAvailable()) {
            await dialog.showMessageBox(parent(), {
                type: 'warning', buttons: ['OK'],
                message: 'Voice recognition can’t be turned on',
                detail: 'This Mac can’t encrypt the prints right now, so none will be kept.',
            });
            return;
        }
        try {
            voicePrints().enable(version);
            console.error(`[clipwise-recorder] voice prints: turned on (statement ${version})`);
        } catch (err) {
            console.error(`[clipwise-recorder] voice prints: not turned on (${err.code || err.name})`);
        }
        sendVoicePrintsData();
    });
    // One row's Delete sends one id; the checkboxes' "Delete N…" send several
    // (SAA-275 part 1). Either way: one confirmation, Cancel the default,
    // naming each print from the store, not from what the window sent.
    ipcMain.on('voice-prints:delete', async (_event, payload) => {
        const sent = payload && Array.isArray(payload.personIds) ? payload.personIds.filter((x) => typeof x === 'string') : [];
        if (sent.length === 0) return;
        let picked;
        try {
            const byId = new Map(voicePrints().listProfiles().people.map((p) => [p.personId, p]));
            picked = Array.from(new Set(sent)).filter((id) => byId.has(id)).map((id) => byId.get(id));
        } catch { return; }
        if (picked.length === 0) { sendVoicePrintsData(); return; }
        const detail = 'Clipwise stops comparing new calls against it. A new print is kept if you name this person on two more calls.';
        const detailMany = 'Clipwise stops comparing new calls against them. A new print is kept for anyone you name on two more calls.';
        const { response } = await dialog.showMessageBox(parent(), picked.length === 1 ? {
            type: 'warning', buttons: ['Cancel', 'Delete'], defaultId: 0, cancelId: 0,
            message: picked[0].name ? `Delete ${picked[0].name}’s voice print?` : 'Delete this voice print?',
            detail,
        } : {
            type: 'warning', buttons: ['Cancel', 'Delete'], defaultId: 0, cancelId: 0,
            message: `Delete these ${picked.length} voice prints?`,
            detail: `${confirmationList(picked.map((p) => `• ${p.name || 'Someone (no name kept)'}`)).join('\n')}\n\n${detailMany}`,
        });
        if (response !== 1) return;
        try {
            const n = voicePrints().deleteProfiles(picked.map((p) => p.personId));
            console.error(`[clipwise-recorder] voice prints: ${n} print(s) deleted`);
        } catch (err) {
            console.error(`[clipwise-recorder] voice prints: delete failed (${err.code || err.name})`);
        }
        sendVoicePrintsData();
    });
    ipcMain.on('voice-prints:disable', async () => {
        // The dialog counts the prints in the store now, not what the window
        // showed (SAA-275); an unreadable store leaves the count out.
        let listing = null;
        try { listing = voicePrints().listProfiles(); } catch {}
        const { response } = await dialog.showMessageBox(parent(), voicePrintsModule.turnOffDialog(listing));
        if (response !== 1) return;
        try {
            // A running pipeline's capture, or every capture while recovery
            // runs, is left to that process's exit (voicePrintsRemoveWhileOff).
            const gone = voicePrints().disable({ skip: voicePrintsModule.removalSkip({ pipeline, recovering: !!recoveryProc }) });
            const e = gone.embeddings;
            console.error(`[clipwise-recorder] voice prints: turned off (prints ${gone.profiles ? 'deleted' : 'none'}, scores ${gone.scores ? 'deleted' : 'none'}, tally ${gone.tally ? 'deleted' : 'none'}, host prints ${gone.hostPrints}, `
                + `embeddings removed from ${e.changed} of ${e.files} diarize file(s), ${e.skipped} skipped, ${e.failed} failed)`);
        } catch (err) {
            console.error(`[clipwise-recorder] voice prints: turn off failed (${err.code || err.name})`);
        }
        sendVoicePrintsData();
    });
}

// The one "Who was on this call?" window (SAA-260 step 4). Every way into a
// call's people and voices opens it, identity.html, in one of four modes:
//   stop     a capture just stopped (promptForIdentity, through the prompt flow, SAA-260 step 5)
//   later    the tray's "Who was on the <date> call…" item, for a capture whose
//            window was closed unanswered (SAA-197)
//   correct  "Change attendees…" in Recent meetings (SAA-258): the saved answer
//            as chips. Save sends a correction; Cancel or a close writes nothing
//   voices   "Name N voices…" in the tray, or Fix names in Recent meetings: the
//            saved answer as chips and the voice rows. Save names the voices,
//            and sends a correction only when a chip or the scope changed
// The page asks for what it shows (identity:init, identity:me, identity:search);
// the calendar preview (stop only) and the voices, once ready, are pushed to it.
// Only one identity window is shown at a time: a second request brings the open
// one forward.
function newIdentityWindow() {
    const win = new BrowserWindow({
        // Content box, not frame, created at the full height and only ever
        // shrunk (SAA-186): see showStopWindow.
        useContentSize: true,
        width: IDENTITY_WINDOW.width,
        height: IDENTITY_WINDOW.maxHeight,
        show: false,
        resizable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        // A panel that floats over other apps' windows in every case, an
        // auto-stop's included (SAA-260 step 5, the 11-30 design; Jon, 12-01),
        // and takes keys, since the member types into it. After an auto-stop it
        // still opens without taking focus (showStopWindow's reveal).
        type: 'panel',
        focusable: true,
        alwaysOnTop: true,
        title: 'Who was on this call?',
        webPreferences: windowPreferences('identity-preload.js'),
    });
    win.setAlwaysOnTop(true, 'floating');
    console.error(`[clipwise-recorder] identity window: panel, on top ${win.isAlwaysOnTop() ? 'yes' : 'no'}, focusable ${win.isFocusable() ? 'yes' : 'no'}`);
    // Never taller than the screen it opens on (SAA-283). Still only a shrink.
    const cap = identityContentCap(win);
    if (cap < IDENTITY_WINDOW.maxHeight) win.setContentSize(IDENTITY_WINDOW.width, cap);
    return win;
}

// The tallest content box the window's screen allows: its usable height (the
// work area, without the menu bar and Dock) less the window's title bar, and
// never above IDENTITY_WINDOW.maxHeight. Past it, the page's middle scrolls.
function identityContentCap(win) {
    try {
        const area = screen.getDisplayMatching(win.getBounds()).workArea;
        const frame = win.getSize()[1] - win.getContentSize()[1];
        return Math.max(IDENTITY_WINDOW.minHeight, Math.min(IDENTITY_WINDOW.maxHeight, area.height - frame));
    } catch {
        return IDENTITY_WINDOW.maxHeight;
    }
}

// What the page is loaded with. Everything else it asks for.
function identityQuery(capture, mode) {
    return {
        token: capture.token,
        stem: capture.stem,
        mode,
        // SAA-170: the scope the triggering app implies, or '' for none.
        inferredScope: capture.inferredScope === 'work' || capture.inferredScope === 'personal' ? capture.inferredScope : '',
        // SAA-187: milliseconds, '' when unknown.
        duration: Number.isFinite(capture.durationMs) ? String(capture.durationMs) : '',
    };
}

// The capture's length from its manifest, for a window reopened after the stop.
function durationMsFor(stem) {
    try {
        const manifest = JSON.parse(fs.readFileSync(path.join(OUTDIR, `manifest-${stem}.json`), 'utf8'));
        const tracks = Array.isArray(manifest.tracks) ? manifest.tracks : [];
        const secs = Math.max(0, ...tracks.map((t) => (t && Number.isFinite(t.duration_s) ? t.duration_s : 0)));
        return secs > 0 ? Math.round(secs * 1000) : null;
    } catch {
        return null;
    }
}

// The three reopen paths share this: shown once ready, the voices watched from
// the moment the page loads, and onClosed for a native close that was neither
// Save nor Skip.
// The flow (SAA-260 step 5) knows a window the member opened as open and
// touched (reopened), so a stop prompt that becomes due waits behind it.
function showReopenedIdentityWindow(win, capture, mode, onClosed) {
    identityWindow = { win, capture, mode, shown: false, resolved: false, pollTimer: null, loaded: false, calendarSent: true, flowHidden: false };
    flowCaptures.set(capture.token, { capture, decision: null, external: true });
    flowStep({ type: 'reopened', token: capture.token });
    const reveal = () => {
        if (!identityWindow || identityWindow.win !== win || identityWindow.shown) return;
        if (identityWindow.flowHidden) return;
        identityWindow.shown = true;
        win.show();
        try { app.focus({ steal: true }); } catch {}
    };
    identityWindow.reveal = reveal;
    win.once('ready-to-show', () => setTimeout(reveal, IDENTITY_REVEAL_GRACE_MS));
    win.webContents.once('did-finish-load', () => {
        if (!identityWindow || identityWindow.win !== win) return;
        identityWindow.loaded = true;
        beginNamingDataWait(capture);
    });
    win.once('closed', () => {
        if (identityWindow && identityWindow.win === win && !identityWindow.resolved) {
            onClosed();
            resolveIdentityWindow();
        }
        if (identityWindow && identityWindow.win === win) identityWindow = null;
        dropFlowCapture(capture.token);
        flowStep({ type: 'closed', token: capture.token });
    });
}

// "Change attendees…" in Recent meetings (SAA-258): the window in correct mode,
// filled from the saved answer. Saving writes a correction and sends it through
// the upload queue; Cancel or closing the window writes nothing, and leaves no
// Later marker, since the call was answered.
function reopenIdentityForCorrection(stem) {
    if (identityWindow) {
        try { identityWindow.win.show(); app.focus({ steal: true }); } catch {}
        return;
    }
    const saved = readAnswer(OUTDIR, stem);
    if (!saved) {
        console.error(`identity: no saved answer for ${stem} — nothing to change`);
        notify('identity-change-missing', 'Clipwise: could not change who was on this call',
            `The saved answer for ${stem} could not be read.`);
        return;
    }
    const capture = { stem, recordingId: saved.recording_id || null, correcting: true, token: randomUUID(), durationMs: durationMsFor(stem) };
    let win;
    try {
        win = newIdentityWindow();
    } catch (err) {
        console.error(`identity: could not open the correction: ${String(err)}`);
        notify('identity-change-failed', 'Clipwise: could not change who was on this call', `${stem} could not be opened.`);
        return;
    }
    showReopenedIdentityWindow(win, capture, 'correct', () => {
        console.error(`[clipwise-recorder] identity ${stem}: correction closed — saved answer kept`);
    });
    win.loadFile(IDENTITY_HTML, { query: identityQuery(capture, 'correct') }).catch((err) => {
        console.error(`identity: correction failed to open: ${String(err)}`);
        notify('identity-change-load-failed', 'Clipwise: could not change who was on this call', `${stem} could not be opened.`);
        identityWindow = null;
        try { win.close(); } catch {}
    });
}

// The tray's "Who was on the <date> call…" item (SAA-197): the window in later
// mode, for a capture whose window was closed unanswered, built from the
// later-marker's saved fields. Answering it goes through identity:submit as at
// stop. Closing it again is Later again: the marker is rewritten, never
// consumed. A missing or unreadable marker notifies rather than doing nothing
// (SAA-195's rule: a menu bar item is never a dead end).
function reopenIdentityPrompt(stem) {
    if (identityWindow) {
        try { identityWindow.win.show(); app.focus({ steal: true }); } catch {}
        return;
    }
    const marker = readLaterMarker(OUTDIR, stem);
    if (!marker) {
        console.error(`identity: no later-marker for ${stem} — nothing to reopen`);
        notify('identity-reopen-answer-missing', 'Clipwise: could not reopen prompt',
            `Who was on ${stem} could not be reopened — the deferred answer is missing.`);
        return;
    }
    const capture = { ...marker, stem, token: randomUUID() };
    let win;
    try {
        win = newIdentityWindow();
    } catch (err) {
        console.error(`identity: could not reopen the prompt: ${String(err)}`);
        notify('identity-reopen-failed', 'Clipwise: could not reopen prompt', `Who was on ${stem} could not be reopened.`);
        return;
    }
    showReopenedIdentityWindow(win, capture, 'later', () => {
        console.error(`[clipwise-recorder] identity ${stem}: closed unanswered — treated as Later`);
        deferIdentityPrompt(capture);
    });
    win.loadFile(IDENTITY_HTML, { query: identityQuery(capture, 'later') }).catch((err) => {
        console.error(`identity: prompt failed to reopen: ${String(err)}`);
        notify('identity-reopen-load-failed', 'Clipwise: could not reopen prompt', `Who was on ${stem} could not be reopened.`);
        identityWindow = null;
        try { win.close(); } catch {}
    });
}

// "Name N voices…" in the tray, or Fix names in Recent meetings (SAA-195,
// SAA-255): the window in voices mode, with the saved answer's people as chips
// (none if the call was skipped) and the voice rows. opts.rename: the call's
// voices were named before, so the save may overwrite or clear a name
// (voice-names.ts applyVoiceNames). The naming data, or room voices to name
// (SAA-405 P5 R2c, hasVoicesToName), must already be on disk: a menu bar item
// never opens a window with nothing in it.
function reopenVoiceNaming(stem, opts = {}) {
    if (identityWindow) {
        try { identityWindow.win.show(); app.focus({ steal: true }); } catch {}
        return;
    }
    if (!hasVoicesToName(OUTDIR, stem)) {
        console.error(`voice-names: no naming data for ${stem} — nothing to reopen`);
        notify('naming-reopen-data-missing', 'Clipwise: could not reopen naming',
            `Naming the voices on ${stem} could not be reopened — the naming data is missing.`);
        return;
    }
    // No answer file means the call was skipped: the window opens with no chips.
    // One that exists but can't be read stops here, as before step 4: saving
    // over it would replace an answer nobody has seen.
    const saved = readAnswer(OUTDIR, stem);
    if (!saved && fs.existsSync(path.join(OUTDIR, `identity-${stem}.json`))) {
        console.error(`voice-names: identity-${stem}.json exists but could not be read`);
        notify('naming-reopen-answer-unreadable', 'Clipwise: could not reopen naming',
            `Naming the voices on ${stem} could not be reopened — the identity answer is unreadable.`);
        return;
    }
    const capture = { stem, recordingId: (saved && saved.recording_id) || captureIdFor(stem), token: randomUUID(), durationMs: durationMsFor(stem) };
    let win;
    try {
        win = newIdentityWindow();
    } catch (err) {
        console.error(`voice-names: could not reopen the naming window: ${String(err)}`);
        notify('naming-reopen-failed', 'Clipwise: could not reopen naming', `Naming the voices on ${stem} could not be reopened.`);
        return;
    }
    showReopenedIdentityWindow(win, capture, 'voices', () => {
        console.error(`[clipwise-recorder] identity ${stem}: voice naming closed — left for later`);
    });
    identityWindow.isRename = Boolean(opts.rename);
    win.loadFile(IDENTITY_HTML, { query: identityQuery(capture, 'voices') }).catch((err) => {
        console.error(`voice-names: naming window failed to load: ${String(err)}`);
        notify('naming-reopen-load-failed', 'Clipwise: could not reopen naming', `Naming the voices on ${stem} could not be reopened.`);
        identityWindow = null;
        try { win.close(); } catch {}
    });
}

// The window check's switch (check-identity-window.js), read here and nowhere
// else. Unset in normal use. Set to "<stem>", "<stem>:auto", "<stem>:correct"
// or "<stem>:voices", it opens, for that capture in this support folder, the
// stop window (":auto" as after an auto-stop, SAA-260 step 5), Change
// attendees… or Name voices / Fix names: the same window each
// time, through the same function a real stop, menu item or button calls. It
// opens only. Unset, it returns at once. Set, it logs exactly one line: what it
// opened, or why it opened nothing (a malformed value, no capture with that
// stem, no saved answer to correct, no voices to name), checked before anything
// is opened, so a bad value never reaches a notification.
function openIdentityWindowForCheck() {
    const raw = CHECK_PROMPT_STEM;
    if (!raw) return;
    const m = /^(.+?)(?::(auto|correct|voices))?$/.exec(raw);
    const stem = m && STEM_PATTERN.test(m[1]) ? m[1] : null;
    const how = stem ? m[2] || 'stop' : null;
    let manifest = null;
    if (stem) {
        try { manifest = JSON.parse(fs.readFileSync(path.join(OUTDIR, `manifest-${stem}.json`), 'utf8')); } catch {}
    }
    const why = !stem ? 'not "<stem>", "<stem>:auto", "<stem>:correct" or "<stem>:voices"'
        : !manifest ? `no capture ${stem} in this support folder`
            : how === 'correct' && !readAnswer(OUTDIR, stem) ? `no saved answer for ${stem} to correct`
                : how === 'voices' && !hasVoicesToName(OUTDIR, stem) ? `no voices for ${stem} to name`
                    : null;
    if (why) {
        console.error(`[clipwise-recorder] check switch: nothing opened — ${why}`);
        return;
    }
    console.error(`[clipwise-recorder] check switch: opening the identity window (${how}) for ${stem}`);
    if (how === 'correct') { reopenIdentityForCorrection(stem); return; }
    if (how === 'voices') { reopenVoiceNaming(stem, { rename: readVoiceNamesAnswer(OUTDIR, stem) !== null }); return; }
    const key = manifest.trigger_app && manifest.trigger_app.key;
    promptForIdentity({
        stem,
        recordingId: manifest.recording_id || null,
        inferredScope: key ? scopeForDetectedKey(key) : null,
        durationMs: durationMsFor(stem),
        ...(how === 'auto' ? { auto: true } : {}),
    });
}

// The window-hardening check's switch (check-identity-window.js, its hardening
// fixture), read here and nowhere else: the windows no other switch opens.
// Unset in normal use. Set to a comma-separated list of "meetings",
// "voice-prints" and "team-notice", it opens each through the function its tray
// item calls, and logs one line naming them. Any other value opens nothing and
// logs one line saying so, without the value. It opens only; it does nothing else.
function openWindowsForCheck() {
    const raw = process.env.CLIPWISE_CHECK_OPEN_WINDOWS;
    if (!raw) return;
    const OPEN = { meetings: openMeetingsWindow, 'voice-prints': openVoicePrintsWindow, 'team-notice': openTeamNoticeWindow };
    const windows = raw.split(',').map((s) => s.trim());
    if (!windows.every((w) => Object.prototype.hasOwnProperty.call(OPEN, w))) {
        console.error('[clipwise-recorder] check switch: nothing opened — not a list of "meetings", "voice-prints" and "team-notice"');
        return;
    }
    console.error(`[clipwise-recorder] check switch: opening ${windows.join(', ')}`);
    for (const w of windows) OPEN[w]();
}

// The prompt panel's check-only switch (check-prompt-panel.js, SAA-291), read
// once at the top (CHECK_PROMPT_PANEL) and acted on here. Unset in normal use.
// Set, it opens panels through the same functions a real detection and a real
// refresh sign-out call, and logs one line naming what it opened:
//   detect             promptForApp, for a made-up app that is not using the
//                      microphone, so an "Always record" answer starts nothing
//   signed-out         signOutAfterRefresh
//   signed-out,detect  both in that order: the detect prompt replaces the
//                      notice, which comes back once the prompt closes
//   notice             recordingNoticeStep('starting', 'recording'), the call
//                      notifyStateChange makes when both tracks start writing
//                      (SAA-299). No capture runs and the state is not changed.
//   notice,stop        the same, then recordingNoticeStep('recording',
//                      'stopped') 3 s after the notice is shown, with one line
//                      saying so
//   detect,notice      the notice replaces the detect prompt, which comes back
//                      once the notice closes if it is still live
//   detect,notice,expire
//                      the same, then the prompt is ended through
//                      expireDetectPrompt (the function its timer calls) once
//                      the notice is shown, with one line saying so; nothing
//                      comes back once the notice closes
//   signed-out,notice  the notice replaces the signed-out notice, which comes
//                      back once the notice closes
//   notice,signed-out  signOutAfterRefresh 3 s after the notice is shown, with
//                      one line saying so: the signed-out notice waits behind
//                      the recording notice and shows once it closes
// Any other value opens nothing and logs one line saying so, without the value.
// It opens only, except for the stop, expire and late sign-out steps above.
const CHECK_PANEL_APP = { pid: 0, bundle: 'com.example.panelcheck', exe: 'Panel Check Helper',
    path: '/Applications/Panel Check.app/Contents/MacOS/Panel Check Helper' };
const CHECK_STEP_AFTER_MS = 3000;
function openPromptPanelForCheck() {
    if (!CHECK_PROMPT_PANEL) return;
    const OPEN = ['detect', 'signed-out', 'signed-out,detect', 'notice', 'notice,stop', 'detect,notice',
        'detect,notice,expire', 'signed-out,notice', 'notice,signed-out'];
    if (!OPEN.includes(CHECK_PROMPT_PANEL)) {
        console.error('[clipwise-recorder] check switch: nothing opened — not one of the values check-prompt-panel.js uses');
        return;
    }
    console.error(`[clipwise-recorder] check switch: opening ${CHECK_PROMPT_PANEL}`);
    const steps = CHECK_PROMPT_PANEL.split(',');
    for (const [i, what] of steps.entries()) {
        // A sign-out after the notice waits until the notice is on screen.
        if (what === 'signed-out' && steps.slice(0, i).includes('notice')) afterNoticeShownForCheck('signed out', () => checkSwitchStep(what));
        else checkSwitchStep(what);
    }
}

function checkSwitchStep(what) {
    if (what === 'signed-out') signOutAfterRefresh('check switch');
    else if (what === 'notice') recordingNoticeStep('starting', 'recording');
    else if (what === 'stop') afterNoticeShownForCheck('recording stopped', () => recordingNoticeStep('recording', 'stopped'));
    else if (what === 'expire') afterNoticeShownForCheck('detect prompt ended', () => expireDetectPrompt(detectKey(CHECK_PANEL_APP)));
    else promptForApp(CHECK_PANEL_APP, detectKey(CHECK_PANEL_APP));
}

// The stop, expire and late sign-out steps: CHECK_STEP_AFTER_MS after the notice is on screen
// (so the check can read it first), one line naming the step, then the step.
// Waits up to 15 s for the notice; one that never shows is left alone, and the
// check fails on the missing lines.
function afterNoticeShownForCheck(what, fn) {
    const t0 = Date.now();
    const iv = setInterval(() => {
        const p = promptPanel;
        const up = !!(p && p.kind === 'recording-notice' && p.shown);
        if (!up && Date.now() - t0 < 15000) return;
        clearInterval(iv);
        if (!up) return;
        setTimeout(() => {
            console.error(`[clipwise-recorder] check switch: ${what}`);
            fn();
        }, CHECK_STEP_AFTER_MS);
    }, 100);
}

// Opens the THIRD_PARTY_NOTICES file bundled inside the packaged app
// (Contents/Resources/THIRD_PARTY_NOTICES, copied there by build-app.sh —
// see that script's THIRD_PARTY_NOTICES line), not the repo's copy: the
// running app should point at the file it actually shipped with, which for
// an unbuilt/unpackaged run is process.resourcesPath itself. A menu bar
// item must never be a dead end (SAA-195's rule, applied here too) — a
// missing file notifies rather than doing nothing.
function openAcknowledgements() {
    const noticesPath = path.join(process.resourcesPath, 'THIRD_PARTY_NOTICES');
    shell.openPath(noticesPath).then((err) => {
        if (err) {
            notify('acknowledgements-open-failed', 'Clipwise: could not open acknowledgements', `${noticesPath}: ${err}`);
        }
    });
}

// "About Clipwise", from the menu bar and the application menu (SAA-281):
// trayMenu.aboutDialog's message box, whose "Acknowledgements…" opens the
// bundled notices. One at a time, like Quit's question.
let aboutOpen = false;
async function showAbout() {
    if (aboutOpen) return;
    aboutOpen = true;
    try { app.focus({ steal: true }); } catch {}
    let response;
    try {
        ({ response } = await dialog.showMessageBox(trayMenu.aboutDialog({
            version: app.getVersion(),
            commit: BUILD_INFO ? BUILD_INFO.commit : null,
            dirty: !!(BUILD_INFO && BUILD_INFO.dirty),
        })));
    } finally {
        aboutOpen = false;
    }
    if (response === 0) openAcknowledgements();
}

// Title stays down to a few characters whatever the state vocabulary grows
// into: the recording time while a capture runs ("Rec 3:52", Jon's call 8,
// counting up from the spawn), and single glyphs for anything wanting
// attention. Everything wordy is a menu item, which has room for it.
function trayTitle() {
    // A dismissed permission warning shows no ⚠ (SAA-271 edge 2).
    const attention = trayMenu.permissionView(permissionIssue).attention || (pipeline && pipeline.state === 'failed');
    const rec = state === 'stopped'
        ? ''
        : (session && session.startedAtMs ? `Rec ${setup.formatElapsed(Date.now() - session.startedAtMs)}` : 'Rec');
    const title = [
        rec,
        pipeline && pipeline.state === 'running' ? '⚙' : '',
        // A live detection prompt is visible in the menu bar itself, so a
        // notification that never appeared is still recoverable (Decision #17).
        detectPending ? '?' : '',
        attention ? '⚠' : '',
    ].filter(Boolean).join(' ');
    return title ? ` ${title}` : '';
}

// Redraws only the title, once a second while a capture runs, so the time
// counts up. The menu is left alone: rebuilding it every second would close it
// under the person reading it.
let trayClock = null;
function syncTrayClock() {
    if (state !== 'stopped' && !trayClock) {
        trayClock = setInterval(() => { if (tray) tray.setTitle(trayTitle()); }, 1000);
    } else if (state === 'stopped' && trayClock) {
        clearInterval(trayClock);
        trayClock = null;
    }
}

// Set once at launch (whenReady) from setup.locationWarning: the tray's line for
// a built app running from outside Applications, or from a copy this account
// can't replace, null otherwise.
let locationNote = null;

// The status line names the day of a call that wasn't today (SAA-285), and the
// menu is built once per renderTray, so it is drawn again when the Mac's local
// date changes (tray-menu.js localDateChanged). Checked each minute rather than
// with a timer set for midnight, which would fire late after sleep. Only on a
// change of date, so an open menu is not rebuilt under the person reading it.
// A plain timer: it does not keep the Mac awake or wake it, and it is cleared
// at will-quit.
let trayDrawnAtMs = null;
let trayDayTimer = null;
function redrawTrayOnNewDay() {
    if (tray && trayMenu.localDateChanged(trayDrawnAtMs, Date.now())) renderTray();
}

// The menu (SAA-281): tray-menu.js decides which items show and in what order;
// this turns each key into its Electron item(s).
function renderTray() {
    const pipelineNote = pipeline && PIPELINE_NOTE[pipeline.state]
        ? PIPELINE_NOTE[pipeline.state](pipeline.stem)
        : null;
    // Dismissed: no note, no Dismiss, the settings items kept (SAA-271 edge 2).
    const perm = trayMenu.permissionView(permissionIssue);

    tray.setImage(iconFor(state));
    tray.setTitle(trayTitle());

    const active = state !== 'stopped';
    const status = setupStatus();
    // A start waiting on the audio grants (SAA-124): one click brings the setup
    // window forward at its permissions screen, so a window lost behind the
    // meeting is never a dead end (SAA-259). Right under the status line.
    const blocked = blockedStartFresh();
    // Identity step left for later (SAA-197) by closing the window — one
    // item per capture, same file-on-disk derivation as the voice-naming
    // block below. Capped to the 3 most recent calls from the last 7 days
    // (recentPendingIdentityStems): a call prompted for weeks ago and never
    // answered is not a "who was on this call" question worth asking today.
    // Older markers are untouched on disk — recovery can still apply a late
    // identity-<stem>.json answer whenever one arrives; this only bounds
    // what the tray lists.
    const recentPendingIdentity = recentPendingIdentityStems(OUTDIR);
    // Naming step left for later (SAA-195), one item per capture — derived
    // from files on disk (pendingVoiceNamingStems), the same way the failed-
    // pipeline block is derived from `pipeline` rather than a separate store,
    // and for the same reason: this has to survive a quit and relaunch, not
    // just live in memory.
    //
    // Excludes any stem still pending on identity (the block above): naming
    // voices before knowing who was on the call isn't useful, and the two
    // items together would be confusing about which to answer first (SAA-197
    // decision). It becomes visible again once identity is answered or
    // explicitly skipped — both clear the identity pending marker.
    //
    // Capped like the identity block: the 3 most recent calls from the last
    // 7 days (recentPendingVoiceNamingStems, SAA-255). Older ones stay in
    // Recent meetings only.
    const pendingVoiceNaming = recentPendingVoiceNamingStems(OUTDIR);
    // "Fix speaker names…" (SAA-195): the most recent named call only, never
    // a list of past ones. Independent of the pending block above. A call can
    // be in both: mostRecentNamedStem needs only a saved voice-names answer,
    // and that answer settles the call side but not a room voice it has no
    // entry for (voicesToName, SAA-416), so the call stays pending for its
    // room voices.
    //
    // Shown only while that named call is also the most recent recording —
    // hidden once any newer capture exists. The item corrects one specific
    // recording's speaker names and re-extracts its moments; once a newer
    // call has been captured, "Fix speaker names…" with no call named in
    // the item itself would be ambiguous about which recording it acts on.
    const namedStem = mostRecentNamedStem(OUTDIR);
    const renameStem = namedStem && namedStem === mostRecentCaptureStem(OUTDIR) ? namedStem : null;
    // The account items (setup.js trayAccountItems). Until setup has been
    // finished once, one item leads back into the setup window, which can be
    // closed at any screen, and a menu bar item must never be a dead end
    // (SAA-195's rule). After that: the recording notice while it is not agreed
    // to, the sign-in (SAA-227 part B) while a server is set and this app holds
    // no capture token for it, and Sign out while it does.
    const accountItems = setup.trayAccountItems({ setupCompleted: setupCompleted(), ...setupStatus() });

    const order = trayMenu.trayMenuOrder({
        'allow-audio': !!(blocked && blocked.reason === 'permissions'),
        'location-note': !!locationNote,
        update: !!updateReady,
        'pipeline-note': !!pipelineNote,
        'permission-note': !!perm.note,
        'detect-prompt': !!detectPending,
        'permission-fixes': perm.open.length > 0 || perm.dismiss,
        'retry-pipeline': !!(pipeline && pipeline.state === 'failed'),
        'pending-identity': recentPendingIdentity.length > 0,
        'voice-naming': pendingVoiceNaming.length > 0,
        'fix-speaker-names': !!renameStem,
        active,
        accountItems,
    });
    // The one status line (SAA-281), in place of "Status: …" and the three
    // upload lines; the history stays in Recent meetings.
    // The Mac's local formats, for the status line and the unanswered calls' items.
    const trayTime = (ms) => new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    const trayDay = {
        weekday: (ms) => new Date(ms).toLocaleDateString(undefined, { weekday: 'short' }),
        date: (ms) => new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }),
    };
    const statusLine = trayMenu.trayStatusLine({
        state,
        startedAtMs: session ? (session.startedAtMs || stemTimeMs(session.stem)) : null,
        pipeline: pipeline ? pipeline.state : null,
        server: !!status.server,
        signedIn: status.signedIn,
        lastUpload: status.server ? (listUploadQueue().slice(-1)[0] || null) : null,
        nowMs: Date.now(),
    }, trayTime, stemTimeMs, trayDay);
    trayDrawnAtMs = Date.now();

    const items = [];
    for (const item of order) {
        if (item === '-') {
            items.push({ type: 'separator' });
        } else if (item === 'status') {
            items.push({ label: statusLine, enabled: false });
        } else if (item === 'allow-audio') {
            items.push({ label: 'Allow audio access…', click: () => showSetupWindow('permissions') });
        } else if (item === 'location-note') {
            items.push({ label: locationNote.tray, enabled: false });
        } else if (item === 'update') {
            items.push({ label: `Restart to update to ${updateReady}`, click: restartToUpdate });
        } else if (item === 'pipeline-note') {
            items.push({ label: pipelineNote, enabled: false });
        } else if (item === 'permission-note') {
            items.push({ label: perm.note, enabled: false });
        } else if (item === 'detect-prompt') {
            // The live prompt, carried here as well as in the prompt panel. These
            // are the same three answers, and answering here closes the panel too.
            // "Not now" writes nothing; the other two write a rule for the app.
            const { key, name } = detectPending;
            items.push(
                { label: `${name} is using the microphone`, enabled: false },
                { label: 'Always record this app', click: () => answerDetectPrompt(key, 'record') },
                { label: 'Not now', click: () => answerDetectPrompt(key, 'not_now') },
                { label: `Never ask about ${name}`, click: () => answerDetectPrompt(key, 'never') },
            );
        } else if (item === 'permission-fixes') {
            for (const svc of perm.open) {
                items.push({
                    label: `Open ${svc} settings…`,
                    click: () => shell.openExternal(SETTINGS_PANE[svc]),
                });
            }
            // Takes away the warning, not the way to fix it (SAA-271 edge 2).
            if (perm.dismiss) {
                items.push({ label: 'Dismiss warning', click: () => { if (permissionIssue) permissionIssue.dismissed = true; renderTray(); } });
            }
        } else if (item === 'retry-pipeline') {
            // A failed run is a menu item, not just a line in a log. Retry re-enters
            // the pipeline for that stem; it resumes from the first incomplete step.
            items.push(
                { label: `Retry processing (${pipeline.stem})`, click: retryPipeline },
                { label: 'Dismiss failure', click: dismissPipelineFailure },
            );
        } else if (item === 'pending-identity') {
            for (const stem of recentPendingIdentity) {
                const marker = readLaterMarker(OUTDIR, stem);
                items.push({
                    // Start time, and title once known (SAA-284). Oldest first:
                    // recentPendingIdentityStems is in start order.
                    label: trayMenu.pendingIdentityLabel({
                        startedAtMs: stemTimeMs(stem),
                        title: calendarTitle(OUTDIR, stem),
                        autoStopped: !!marker && marker.stopped_by === 'auto',
                        nowMs: Date.now(),
                    }, trayTime, trayDay),
                    click: () => reopenIdentityPrompt(stem),
                });
            }
        } else if (item === 'voice-naming') {
            for (const stem of pendingVoiceNaming) {
                // The call's voices and the room's still to name (SAA-416).
                items.push({
                    label: trayMenu.voiceNamingLabel(voicesToName(OUTDIR, stem), stemRelativeTime(stem)),
                    click: () => reopenVoiceNaming(stem),
                });
            }
        } else if (item === 'fix-speaker-names') {
            items.push({
                label: `Fix speaker names — ${stemDateLabel(renameStem)} call`,
                click: () => reopenVoiceNaming(renameStem, { rename: true }),
            });
        } else if (item === 'start-stop') {
            // One item, whose label and action follow the capture (SAA-281).
            items.push({ label: trayMenu.startStopLabel(active), click: active ? () => stopRecording('manual') : startRecording });
        } else if (item === 'copy-notice') {
            // During a capture only: a line to paste into the meeting chat, since
            // nothing in the meeting shows that Clipwise is recording (SAA-216).
            items.push({ label: 'Copy recording notice', click: copyRecordingNotice });
        } else if (item === 'recent-meetings') {
            items.push({ label: 'Recent meetings…', click: openMeetingsWindow });
        } else if (item === 'recognize-voices') {
            items.push({ label: 'Recognize voices…', click: openVoicePrintsWindow });
        } else if (item === 'detected-apps') {
            items.push(detectedAppsMenu());
        } else if (item === 'open-at-login') {
            // On by default from the first run in Applications (applyLoginDefault),
            // and only offered there: launch at login needs a path that stays put.
            items.push({ label: 'Open at login', type: 'checkbox', checked: openAtLogin(),
                enabled: app.isInApplicationsFolder(), click: (box) => setOpenAtLogin(box.checked) });
        } else if (item === 'finish-setup') {
            items.push({ label: 'Finish setting up Clipwise…', click: () => showSetupWindow(blockedStartFresh() ? 'blocked' : 'launch') });
        } else if (item === 'recording-notice') {
            items.push({ label: 'Recording notice…', click: () => showSetupWindow(blockedStartFresh() ? 'blocked' : 'launch') });
        } else if (item === 'read-notice') {
            items.push({ label: 'Read the recording notice…', click: () => showSetupWindow('reread') });
        } else if (item === 'team-notice') {
            items.push({ label: 'Team members…', click: openTeamNoticeWindow });
        } else if (item === 'sign-in') {
            items.push({ label: 'Sign in to Clipwise…', click: signInToCaptureServer });
        } else if (item === 'sign-out') {
            items.push({ label: 'Sign out', click: signOutFromTray });
        } else if (item === 'about') {
            items.push({ label: 'About Clipwise', click: showAbout });
        } else if (item === 'quit') {
            items.push({ label: 'Quit…', click: confirmQuit });
        }
    }
    tray.setContextMenu(Menu.buildFromTemplate(items));
}

// --- notifications --------------------------------------------------------
//
// With the tray item evicted there is no permanent readout, so a notification
// is the only thing that says whether a capture started or stopped. Every
// notification here is therefore load-bearing rather than decorative, and
// every path that declines to start a capture has to fire one too — this is
// SAA-105's actual subject, and it is still open.
//
// Delivery is checked, not assumed. show() is fire-and-forget and returns
// nothing, so the obvious version of this function cannot tell a notification
// that appeared from one macOS dropped — which would be the same silent
// failure one layer further down. Measured on macOS 15 /
// Electron 43.3.0: with the signature the electron package ships, every single
// notification failed with UNErrorDomain error 1 and nothing was displayed
// while isSupported() still answered true. isSupported() is therefore not
// evidence of anything; the 'show' and 'failed' events are.
//
// fix-electron-signature.sh removes that cause at install time. The fallback
// below is for when it has not run, or when authorization is off for some other
// reason: osascript posts through a signed Apple binary that does not depend on
// how this app is signed. It is a worse notification — attributed to Script
// Editor rather than Clipwise — and it is still far better than silence, which
// is the only other option at that point.
//
// A failure of the fallback too is logged and swallowed. It is never worth
// losing a capture over.
function notifyFallback(title, body, why) {
    console.error(`notify: falling back to osascript (${why})`);
    // AppleScript has only double-quoted strings, and the status report is
    // multi-line. Backslash first, then the characters whose escapes are
    // backslashes, so the escaping is not itself re-escaped.
    const esc = s => String(s)
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/\r/g, '\\r')
        .replace(/\n/g, '\\n');
    const script =
        `display notification "${esc(body)}" with title "${esc(title)}"`;
    try {
        const proc = spawn('/usr/bin/osascript', ['-e', script], { stdio: 'ignore' });
        proc.once('error', err => console.error(`notify fallback spawn failed: ${String(err)}`));
        proc.once('exit', code => {
            if (code !== 0) console.error(`notify fallback exited code=${code}`);
        });
    } catch (err) {
        console.error(`notify fallback failed: ${String(err)}`);
    }
}

// Notifications that have a click handler, held until they are clicked, closed
// or fail: a Notification with no reference can be collected before the click
// arrives, and the handler would never run.
const clickableNotifications = new Set();

// onClick is optional and only reachable through a real Electron notification;
// the osascript fallback cannot report a click.
// kind is a fixed identifier for the call site, and the only part logged: a
// title or body can carry a meeting title or an app's name (SAA-243 item 7).
function notify(kind, title, body, onClick) {
    console.error(logLines.notifyLine(kind));
    if (!Notification.isSupported()) {
        notifyFallback(title, body, 'Notification.isSupported() is false');
        return;
    }
    try {
        const n = new Notification({ title, body });
        if (typeof onClick === 'function') {
            clickableNotifications.add(n);
            const release = () => clickableNotifications.delete(n);
            n.once('click', () => {
                release();
                try { onClick(); } catch (err) { console.error(`notify: click handler threw ${String(err)}`); }
            });
            n.once('close', release);
        }
        n.once('failed', (_event, err) => {
            clickableNotifications.delete(n);
            notifyFallback(title, body, String(err));
        });
        // The positive half of the same rule. No 'failed' line in the log is
        // absence of evidence — it reads identically to a notify() that was
        // never reached. 'show' is the event that says delivered, and once
        // this runs from a bundle the log is the only place anyone can see
        // either of them.
        n.once('show', () => console.error(logLines.notifyDeliveredLine(kind)));
        n.show();
    } catch (err) {
        notifyFallback(title, body, String(err));
    }
}

// "Clipwise: capture not started" for a denied grant (SAA-271 edge 1): says
// where to fix it, and a click opens that page of System Settings.
function notifyDenied(kind, denied) {
    const notice = startGate.deniedNotice(denied, deniedNote(denied));
    if (!notice) return;
    notify(kind, 'Clipwise: capture not started', notice.body, () => {
        console.error(`[clipwise-recorder] permissions: notification clicked — opening ${notice.pane} settings`);
        shell.openExternal(SETTINGS_PANE[notice.pane]);
    });
}

// Natural-language duration for the stopped notification (SAA-187). Not
// reused by the identity prompt, which needs its own compact form ("23
// min") — this one spells the unit out because the notification has the
// room and nothing else on the line competing for it.
function formatDurationWords(ms) {
    const totalSeconds = Math.max(0, Math.round(ms / 1000));
    if (totalSeconds < 60) {
        return `${totalSeconds} second${totalSeconds === 1 ? '' : 's'}`;
    }
    const minutes = Math.round(totalSeconds / 60);
    return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

// Both halves of the started/stopped distinction the issue asks for, plus the
// two states in between. Reads `session` directly: every setState call happens
// while the session it describes is still assigned (teardown clears it only
// after stopRecording has already flipped the state).
function notifyStateChange(prev, next) {
    // The recording notice opens when both tracks start writing and closes on
    // any stop (SAA-299). First, so every state change passes through it.
    recordingNoticeStep(prev, next);
    // 'starting' is deliberately silent (SAA-151). It fired roughly a second
    // before 'recording started' and said less: the useful fact is that both
    // tracks are writing, and until they are there is nothing to report that
    // the next notification does not report better. The tray already shows the
    // starting state, and a start that never reaches 'recording' still gets a
    // notification — the stopped branch below says nothing was saved.
    if (next === 'starting') return;
    if (next === 'recording' && prev === 'starting') {
        // Neither the stem nor a stop-style duration belongs here (SAA-187):
        // this fires while the person is sitting at the call being announced,
        // so it identifies nothing and doesn't need to — the recorder's
        // internal filename is not a fact about the call worth reading aloud
        // at the moment it starts.
        //
        // "Both tracks are writing" was Clipwise's internal model (mic +
        // system-audio tap), not what a user standing at the call wants to
        // know — which is whether it's getting the other side or only them.
        // That is exactly what the both-tracks check guarantees, so say that
        // instead. Not "the meeting" or "everyone on the call": there is
        // only ever one mixed far-side stream, not per-person audio
        // (SAA-94), and it only covers from this moment on (SAA-105) — both
        // would be over-claims in a notification the user is trusting.
        //
        // SAA-216: nothing in the meeting shows that Clipwise is recording, so
        // this is also where the host is handed the line to say aloud (Jon,
        // 2026-10-07). The body is the notice itself, the same line "Copy
        // recording notice" puts on the clipboard. What this used to say — which
        // app triggered the capture and that both tracks are going — is no longer
        // in this notification; the triggering app is recorded in the capture's
        // autostop-<stem>.log (capture_start).
        //
        // SAA-299: that line is now the recording notice panel, opened above
        // (recordingNoticeStep), and there is no notification for it: with
        // Clipwise's notifications off it was never seen, and the app can't
        // tell (Architecture Decision 17). The branch stays so this move never
        // reaches the stalled/resumed pair below.
        return;
    }
    // The flapping pair.
    if (next === 'recording' || next === 'stalled') {
        const now = Date.now();
        if (now - lastFlapNotifyMs < FLAP_NOTIFY_MIN_MS) return;
        lastFlapNotifyMs = now;
        if (next === 'stalled') {
            notify('recording-stalled', 'Clipwise: recording stalled',
                'A track stopped growing. The capture is still running.');
        } else {
            notify('recording-resumed', 'Clipwise: recording resumed', 'Both tracks are writing again.');
        }
        return;
    }
    if (next === 'stopped') {
        // reachedRecording is what decides whether the pipeline runs, so it is
        // the honest thing to report: a capture that never got both tracks
        // going produced nothing and will not be processed. Unchanged by
        // SAA-187 — the stem is dropped from the branch above it, but a
        // duration on a capture that produced nothing would be its own kind
        // of wrong answer, so this stays its own branch rather than folding
        // a zero into the same sentence.
        const kept = session && session.reachedRecording;
        if (kept && session.stopCause === 'auto') {
            // The only notification for an auto-stop: it says why the capture
            // ended and what is being asked, instead of two within a second.
            // Clicking raises the question: the window opens behind everything
            // else after an auto-stop (showInactive, and this is an accessory
            // app), so the notification is how a person finds it.
            const stem = session.stem;
            notify('auto-stopped', 'Auto-stopped — who was on this call?',
                `Recorded ${formatDurationWords(Date.now() - session.startedAtMs)}. Processing now.`,
                () => {
                    if (identityWindow && identityWindow.capture && identityWindow.capture.stem === stem) {
                        try { identityWindow.win.show(); app.focus({ steal: true }); } catch {}
                    } else {
                        reopenIdentityPrompt(stem);
                    }
                });
        } else {
            notify('recording-stopped', 'Clipwise: recording stopped', kept
                ? `Recorded ${formatDurationWords(Date.now() - session.startedAtMs)}. Processing now.`
                : 'The capture never started — nothing was saved.');
        }
    }
}

function setState(next) {
    const prev = state;
    state = next;
    renderTray();
    syncTrayClock();
    if (prev !== next) notifyStateChange(prev, next);
    // Decision 4 (SAA-260 step 5): a stop prompt is hidden while a capture
    // records, and the flow settles what shows at its stop. Entering recording
    // from anything but a stall starts it; any change to stopped ends it,
    // before stopRecording's teardown queues the new capture's own wait.
    if (next === 'recording' && prev !== 'recording' && prev !== 'stalled') flowStep({ type: 'recording_started' });
    if (next === 'stopped' && prev !== 'stopped') flowStep({ type: 'recording_stopped' });
}

// --- call detection (SAA-113) ---------------------------------------------
//
// A process starts using the microphone; if it is an application we have been
// told to record, a capture starts; if we have never seen it, we ask. The
// signal comes from micwatch, which holds no policy — everything below is the
// policy, and all of it lives here rather than in the detector so that a
// change to it does not mean rebuilding a Swift binary.
//
// The sequence is detect -> ask -> capture -> ask who was on it at stop. It is
// deliberately not auto-record: a false positive costs a dismissable prompt
// rather than a wrong recording, which is what makes a bundle-ID filter
// adequate. Chrome cannot be distinguished from Chrome, so a browser voice
// message looks exactly like a Meet call and always will.

// A bundle ID where there is one, and the executable name where there is not.
// miccap and the other bare binaries have no bundle ID, and two different
// unbundled tools must not collapse onto the same empty key.
function detectKey(ev) {
    return ev.bundle ? ev.bundle : (ev.exe ? `exe:${ev.exe}` : null);
}

// The name a person would recognise, derived from the executable path rather
// than guessed from a table. Audio runs in helper processes, so both the
// bundle ID and the executable name describe the helper: Chrome's microphone
// is "Google Chrome Helper" / com.google.Chrome.helper, and Fathom's is
// "Fathom Helper". The parent application is the FIRST .app component of the
// path, which is exactly what those two nest inside:
//
//   /Applications/Google Chrome.app/Contents/Frameworks/…/Google Chrome Helper.app/…
//   /Applications/Fathom.app/Contents/Frameworks/Fathom Helper.app/…
//
// A process in no bundle at all — ffmpeg from Homebrew — has no .app in its
// path and keeps its own name, which is the honest answer for it. Only the
// displayed name changes; the bundle ID remains the matching key, so nothing
// about which process matched is affected by this.
function detectName(ev) {
    const full = ev.path || '';
    for (const part of full.split('/')) {
        if (part.endsWith('.app')) return part.slice(0, -4);
    }
    return ev.exe || ev.bundle || 'Unknown application';
}

function loadDetectApps() {
    try {
        const raw = JSON.parse(fs.readFileSync(DETECT_STORE_PATH, 'utf8'));
        if (raw && typeof raw === 'object' && raw.apps && typeof raw.apps === 'object') {
            return raw.apps;
        }
        console.error('detect: store has no apps object — starting empty');
    } catch (err) {
        // ENOENT is the normal first-run state: no list ships, so the file
        // does not exist until the first durable answer.
        if (err.code !== 'ENOENT') console.error(`detect: store unreadable (${String(err)}) — starting empty`);
    }
    return {};
}

// Written whole and only on a deliberate answer. Nothing on this path is
// reachable from a dismissed, ignored or expired prompt.
function saveDetectApps() {
    try {
        fs.mkdirSync(SUPPORT_DIR, { recursive: true });
        fs.writeFileSync(DETECT_STORE_PATH,
            JSON.stringify({ version: 1, apps: detectApps }, null, 2) + '\n');
        return true;
    } catch (err) {
        console.error(`detect: could not write store: ${String(err)}`);
        return false;
    }
}

function setAppDecision(key, decision, name) {
    if (!detectApps) detectApps = loadDetectApps();
    if (decision === null) delete detectApps[key];
    else detectApps[key] = { decision, name: name || (detectApps[key] && detectApps[key].name) || key,
                             updated_at: new Date().toISOString() };
    saveDetectApps();
    console.error(`detect: ${key} -> ${decision === null ? 'forgotten' : decision}`);
    renderTray();
}

function appDecision(key) {
    if (!detectApps) detectApps = loadDetectApps();
    const e = detectApps[key];
    return e ? e.decision : null;
}

// Clipwise's own capture, which holds the microphone for the whole recording.
// Checked by executable name and by the PIDs of the children this process
// spawned — the name alone would miss a renamed build, and the PIDs alone
// would miss a capture left running by a previous instance.
function isSelfCapture(ev) {
    if (ev.exe && DETECT_SELF_EXES.has(ev.exe)) return true;
    if (ev.pid === process.pid) return true;
    if (session) {
        for (const k of ['tap', 'mic', 'poller']) {
            const child = session[k];
            if (child && child.pid === ev.pid) return true;
        }
    }
    return false;
}

// Take the prompt's panel off the screen, saying why: an answer (from the
// panel or the tray) or the expiry. The panel is this process's own window, so
// unlike the notification it replaced, closing it is something the app can see
// happen (the closed line, from the window's own 'closed' event).
function withdrawPrompt(p, reason) {
    if (!p || !p.panel) return;
    closePromptPanel(p.panel, reason);
}

// The prompt. Two surfaces on purpose: the panel and the tray.
//
// The question is asked in a small Clipwise panel (SAA-291), not a
// notification. Architecture Decision #17 (2026-08-30 amendment): whether a
// notification was shown can't be seen from inside the app, and with
// Clipwise's notifications off the question never appeared and the call went
// unrecorded. The panel is a window of the app's own, which doesn't depend on
// that setting. There is no notification for this prompt: it is asked in one
// place only.
//
// The tray still carries the same three choices for as long as the prompt is
// live, and the tray title shows a marker, so a panel that couldn't be made
// leaves the question answerable. If neither is noticed, the prompt expires to
// "not now", which writes nothing, so the next call asks again. A missed
// prompt and a declined one are different states and only one of them is
// durable.
function promptForApp(ev, key) {
    const name = detectName(ev);
    detectLastPrompt.set(key, Date.now());
    detectPending = {
        key, name, pid: ev.pid, at: Date.now(),
        timer: setTimeout(() => expireDetectPrompt(key), DETECT_PROMPT_EXPIRY_MS),
    };
    renderTray();
    console.error(`detect: prompting for ${key} (pid ${ev.pid})`);

    // The buttons say what they do (prompt-panel.js). Both durable answers
    // write a rule for the application, so neither is labelled as being about
    // this one call: "Record" over a rule that means "always record" is the
    // same mismatch as a decline that silently becomes permanent. Recording a
    // single call without deciding anything is what "Not now" is for: start
    // it manually from the tray if this one call should still be recorded.
    showDetectPromptPanel();
}

// The prompt's expiry: "not now", nothing written. From the prompt's timer, and
// from the panel check's "expire" step (openPromptPanelForCheck).
function expireDetectPrompt(key) {
    if (!(detectPending && detectPending.key === key)) return;
    clearTimeout(detectPending.timer);
    console.error(`detect: prompt for ${key} expired — treated as "not now", nothing written`);
    withdrawPrompt(detectPending, 'expiry');
    detectPending = null;
    renderTray();
}

// The live prompt's panel: from promptForApp, and again when the recording
// notice that took its place closes while the prompt is still live (SAA-299).
function showDetectPromptPanel() {
    const d = detectPending;
    if (!d) return;
    const view = promptPanelRules.panelView('detect-prompt', { appName: displayNameForDetectedKey(d.key, { name: d.name }) });
    const panel = showPromptPanel('detect-prompt', view, { key: d.key });
    // Kept so the prompt can be taken down again when it lapses or is answered.
    if (panel && detectPending === d) d.panel = panel;
}

// --- the prompt panel (SAA-291) ---------------------------------------------
//
// A small window that floats above other windows, appears on the current
// desktop space including over a full-screen app, and never takes keyboard
// focus. Electron 43's type 'panel' makes an NSPanel-style window whose style
// mask always carries NSWindowStyleMaskNonactivatingPanel, at the floating
// level, joining all spaces and allowed over full-screen apps; focusable false
// means it never becomes the key window; showInactive orders it front without
// activating Clipwise. acceptFirstMouse, because a window that is never key
// would otherwise spend the first click on itself rather than the button.
// Following the person between spaces while it is up is accepted (Jon,
// 2026-11-14). It goes on the display under the cursor, top right.
//
// One panel at a time. A detect prompt replaces the signed-out notice, which
// comes back once the prompt closes (closed handler). The recording notice
// (SAA-299) replaces either; once it closes, the detect prompt comes back if
// it is still live, and otherwise the signed-out notice if it is still owed.
// Returns the panel, or null when the window could not be made (the tray still
// has the question).
function showPromptPanel(kind, view, { key = null } = {}) {
    if (promptPanel) closePromptPanel(promptPanel, 'replaced');
    const size = promptPanelRules.panelSize(kind);
    let win;
    try {
        const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
        const at = promptPanelRules.panelPosition(display.workArea, size);
        win = new BrowserWindow({
            type: 'panel',
            x: at.x,
            y: at.y,
            width: size.width,
            height: size.height,
            useContentSize: true,
            frame: false,
            focusable: false,
            acceptFirstMouse: true,
            show: false,
            resizable: false,
            movable: false,
            minimizable: false,
            maximizable: false,
            fullscreenable: false,
            skipTaskbar: true,
            hiddenInMissionControl: true,
            alwaysOnTop: true,
            title: 'Clipwise',
            webPreferences: windowPreferences('prompt-panel-preload.js'),
        });
        win.setAlwaysOnTop(true, 'floating');
        // The process is already an accessory app (app.dock.hide() at launch),
        // so the dock transform this would otherwise do is skipped.
        win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    } catch (err) {
        console.error(`panel: ${kind} could not be made: ${err && err.name ? err.name : 'error'}`);
        try { if (win && !win.isDestroyed()) win.destroy(); } catch {}
        return null;
    }
    const p = { win, kind, token: randomBytes(16).toString('base64url'), view, key, shown: false, reason: null, drawTimer: null };
    promptPanel = p;
    // Never shown empty: shown when the page says it has drawn the view
    // (prompt-panel:drawn). A page that never draws is given up on.
    p.drawTimer = setTimeout(() => {
        if (p.shown || p.reason) return;
        console.error(`panel: ${kind} page did not draw — not shown`);
        closePromptPanel(p, 'closed');
    }, PROMPT_PANEL_DRAW_GRACE_MS);
    win.on('closed', () => {
        clearTimeout(p.drawTimer);
        if (promptPanel === p) promptPanel = null;
        console.error(logLines.panelClosedLine(kind, p.reason || 'closed'));
        if (promptPanel || isQuitting) return;
        // The detect prompt the recording notice replaced, if it hasn't lapsed
        // or been answered from the tray meanwhile (SAA-299).
        if (kind === 'recording-notice' && detectPending) showDetectPromptPanel();
        // The signed-out notice waited for this panel.
        else if ((kind === 'detect-prompt' || kind === 'recording-notice') && signedOutPanelWanted) showSignedOutPanel();
    });
    win.loadFile(PROMPT_PANEL_HTML, { query: { token: p.token } }).catch((err) => {
        // A panel closed on purpose while its page loads (replaced, answered
        // from the tray, expired) aborts the load; that is not a failure.
        if (p.reason) return;
        console.error(`panel: ${kind} page failed to load: ${err && err.name ? err.name : 'error'}`);
        closePromptPanel(p, 'closed');
    });
    return p;
}

// Shown inactive, then the window's own report of itself logged: visible and
// focused are what it says, not proof it is on the space being looked at.
function revealPromptPanel(p) {
    if (p.shown || p.reason || p.win.isDestroyed()) return;
    p.shown = true;
    clearTimeout(p.drawTimer);
    p.win.showInactive();
    console.error(logLines.panelShownLine(p.kind, p.win.isVisible(), p.win.isFocused()));
}

// Closes it once; the reason is what the closed line says, and a missing one
// is 'closed', so the guard is always set. A second call while it is already
// closing changes nothing.
function closePromptPanel(p, reason) {
    if (!p || p.reason) return;
    p.reason = reason || 'closed';
    clearTimeout(p.drawTimer);
    try { if (!p.win.isDestroyed()) p.win.close(); } catch (err) {
        console.error(`panel: ${p.kind} could not be closed: ${err && err.name ? err.name : 'error'}`);
    }
}

// What a button on the panel means. The detect prompt's three go to
// answerDetectPrompt, the same function the tray's items call, which closes
// the panel; the close here only matters if that found no live prompt.
function answerPromptPanel(p, choice) {
    if (p.kind === 'detect-prompt') {
        answerDetectPrompt(p.key, choice);
        closePromptPanel(p, `answer ${choice}`);
        return;
    }
    // The recording notice's OK only closes it.
    if (p.kind === 'recording-notice') {
        closePromptPanel(p, `answer ${choice}`);
        return;
    }
    // signed-out: either answer settles it for this session.
    signedOutPanelWanted = false;
    closePromptPanel(p, `answer ${choice}`);
    if (choice === 'sign_in') signInToCaptureServer();
}

// The signed-out notice, owed until it is answered or this Mac signs in. Waits
// behind a detect prompt; one already up is left as it is.
function showSignedOutPanel() {
    signedOutPanelWanted = true;
    if (promptPanel) return;
    showPromptPanel('signed-out', promptPanelRules.panelView('signed-out'));
}

// The recording notice (SAA-299), from notifyStateChange on every state change:
// opened when both tracks start writing, closed when the capture stops
// (prompt-panel.js noticeStep). It replaces whatever panel is up. OK closes it
// too (answerPromptPanel); nothing else does, and there is no timer.
function recordingNoticeStep(prev, next) {
    const step = promptPanelRules.noticeStep(prev, next);
    if (step === 'show') {
        showPromptPanel('recording-notice', promptPanelRules.panelView('recording-notice'));
    } else if (step === 'close' && promptPanel && promptPanel.kind === 'recording-notice') {
        closePromptPanel(promptPanel, 'stopped');
    }
}

// Signed in by any route: the notice is no longer owed, and one on screen goes.
function settleSignedOutPanel() {
    signedOutPanelWanted = false;
    if (promptPanel && promptPanel.kind === 'signed-out') closePromptPanel(promptPanel, 'signed-in');
}

// Messages from the panel's page count only from the panel open now, with its
// token, and an answer only if it is one of that panel's answers.
function registerPromptPanelIpc() {
    const current = (event, payload) => {
        const p = promptPanel;
        if (!p || p.reason || p.win.isDestroyed() || event.sender !== p.win.webContents) return null;
        if (!payload || typeof payload.token !== 'string' || payload.token !== p.token) return null;
        return p;
    };
    ipcMain.on('prompt-panel:ready', (event, payload) => {
        const p = current(event, payload);
        if (!p) return;
        try { p.win.webContents.send('prompt-panel:data', p.view); } catch {}
    });
    ipcMain.on('prompt-panel:drawn', (event, payload) => {
        const p = current(event, payload);
        if (p) revealPromptPanel(p);
    });
    ipcMain.on('prompt-panel:answer', (event, payload) => {
        const p = current(event, payload);
        const choice = payload && payload.choice;
        if (!p || !promptPanelRules.isAnswer(p.kind, choice)) {
            console.error('panel: an answer was ignored — not from the open panel, or not one of its answers');
            return;
        }
        answerPromptPanel(p, choice);
    });
}

// The only path that writes durable state, and it is only ever reached from a
// panel button or a tray click.
//
// An answer can arrive after its prompt has lapsed. With the notification this
// replaced, that was a person clicking a button left on screen after the
// expiry (SAA-113, 08-30); the panel closes itself on expiry, so now it is
// only a click racing the expiry timer, but the handling stays. Discarding it
// silently is what lost a capture: a person clicked a visible button and
// nothing happened, with no way to tell that from a recording that had started.
//
// So a late answer is honoured rather than dropped. Both durable answers are
// about the application rather than about one call, so neither is made wrong
// by arriving three minutes later — "never ask about this app" means the same
// thing whenever it is clicked. What lateness changes is only whether there is
// still a call to record, and that is checked rather than assumed.
//
// This does not alter what the expiry itself does. Expiry is still "not now"
// and still writes nothing; it is a subsequent deliberate click that writes,
// exactly as it would have inside the window.
function answerDetectPrompt(key, choice) {
    const live = !!(detectPending && detectPending.key === key);
    let name;
    if (live) {
        name = detectPending.name;
        clearTimeout(detectPending.timer);
        withdrawPrompt(detectPending, `answer ${choice}`);
        detectPending = null;
    } else {
        const known = detectApps && detectApps[key];
        name = detectActiveName(key) || (known && known.name) || key;
        console.error(`detect: answer "${choice}" for ${key} arrived after its prompt lapsed`);
    }
    // name is what gets stored (setAppDecision, below) — the raw process-
    // derived name, matching what detectApps itself carries. displayName is
    // what the user reads: the same label preference as the tray (SAA-135).
    const displayName = displayNameForDetectedKey(key, { name });

    if (choice === 'not_now') {
        console.error(`detect: "not now" for ${key} — nothing written`);
        renderTray();
        return;
    }
    if (choice === 'never') {
        setAppDecision(key, 'never', name);
        // The one line of explanation the design allows, and it belongs here
        // rather than in the prompt: the prompt fires as a call is starting,
        // which is the worst moment to ask anyone to read anything.
        notify('detect-never', 'Clipwise: will not ask about this app',
            `${displayName} will no longer offer to record. Turn it back on from the Clipwise menu bar.`);
        return;
    }
    if (choice === 'record') {
        setAppDecision(key, 'record', name);
        // Whether this starts a capture, and with which trigger app
        // (detect-answer.js, SAA-269). If the application is still holding the
        // microphone the call is still going, so the click means what it said
        // and the capture starts, live or late.
        const answer = startForAnswer({ choice, live, holding: detectActive.has(key), key, name });
        if (answer.start) {
            if (!live) {
                notify('detect-lapsed-started', 'Clipwise: starting now',
                    `That prompt had lapsed, but ${displayName} is still using the microphone — recording now.`);
            }
            pendingStartTrigger = answer.trigger;
            startRecording();
            return;
        }
        // The call is genuinely over: after the prompt lapsed (the case the
        // expiry exists for), or while it was still up (SAA-269). Nothing is
        // recorded — there is nothing left to record — and the one thing that
        // must not happen is silence about it. Only the title differs: a prompt
        // still up had not lapsed.
        notify('detect-lapsed-nothing', live ? 'Clipwise: nothing to record' : 'Clipwise: that prompt had lapsed',
            `${displayName} is no longer using the microphone, so nothing was recorded. `
            + 'Clipwise will record it automatically from now on.');
    }
}

function handleDetectEvent(ev) {
    if (ev.event === 'ready') {
        // A restarted detector has no memory of what was running, and neither
        // should this: anything still holding the microphone reports again on
        // its first poll.
        detectActive.clear();
        console.error(`detect: micwatch ready (poll ${ev.poll_ms}ms)`);
        autostopFeed(session && session.autostop, { type: 'detector_ready', t: Date.now() });
        return;
    }
    if (ev.event === 'in_stop') {
        const stopKey = detectKey(ev);
        if (stopKey) {
            const pids = detectActive.get(stopKey);
            if (pids) {
                pids.delete(ev.pid);
                if (pids.size === 0) detectActive.delete(stopKey);
            }
            autostopFeed(session && session.autostop, { type: 'in_stop', t: Date.now(),
                key: stopKey, pid: ev.pid, path: ev.path || null, mw_t: ev.t || null });
        }
        return;
    }
    if (ev.event !== 'in_start') return;
    if (isSelfCapture(ev)) {
        console.error(`detect: ignoring own capture — ${ev.exe || ev.bundle} pid ${ev.pid}`);
        return;
    }
    const key = detectKey(ev);
    if (!key) return;
    const name = detectName(ev);
    if (!detectActive.has(key)) detectActive.set(key, new Map());
    detectActive.get(key).set(ev.pid, { name, path: ev.path || null });
    autostopFeed(session && session.autostop, { type: 'in_start', t: Date.now(),
        key, pid: ev.pid, path: ev.path || null, mw_t: ev.t || null });

    const decision = appDecision(key);
    // Refresh a stored display name once a better one can be derived. Entries
    // written before the name came from the bundle path still read "Google
    // Chrome Helper", and the tray would go on showing that forever because an
    // application that is not running offers no path to derive from. Display
    // only: the key, the decision and everything matched on are untouched.
    const known = detectApps && detectApps[key];
    if (known && known.name !== name) {
        console.error(`detect: display name for ${key} refreshed "${known.name}" -> "${name}"`);
        known.name = name;
        saveDetectApps();
        renderTray();
    }
    if (decision === 'never') {
        console.error(`detect: ${key} is set to never ask — ignored`);
        return;
    }
    // A capture already running is the answer to "should we record this".
    if (state !== 'stopped' || session) {
        console.error(`detect: ${key} started input while already ${state} — no action`);
        return;
    }
    if (decision === 'record') {
        console.error(`detect: ${key} is allowed — starting capture`);
        // No notification here (SAA-151). This fired, then 'capture starting',
        // then 'recording started' — three for one event, all within about a
        // second. The one fact this carried that the others did not is the
        // application name, which now rides on 'recording started'.
        //
        // Carries the key alongside the name (SAA-170): the name is what a
        // person reads, the key is what the scope mapping matches on — the
        // same distinction detectApps already draws, for the same reason
        // (a display name can be refreshed later; the bundle ID cannot).
        pendingStartTrigger = { key, name: detectName(ev) };
        startRecording();
        return;
    }
    if (detectPending) {
        console.error(`detect: ${key} seen while a prompt for ${detectPending.key} is live — skipped`);
        return;
    }
    const last = detectLastPrompt.get(key);
    if (last && Date.now() - last < DETECT_REPROMPT_MS) {
        console.error(`detect: ${key} asked about ${Math.round((Date.now() - last) / 1000)}s ago — not re-asking`);
        return;
    }
    promptForApp(ev, key);
}

// Long-lived, and restarted if it dies: a detector that quietly stopped is the
// same shape of silent failure this file works to avoid elsewhere. Its death
// never touches a capture in progress.
let detectRestartTimer = null;
function startDetector() {
    if (detectProc || detectRestartTimer) return;
    if (!fs.existsSync(MICWATCH_BIN)) {
        console.error(`detect: ${MICWATCH_BIN} missing — call detection disabled`);
        return;
    }
    let proc;
    try {
        proc = spawn(MICWATCH_BIN, [], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
        console.error(`detect: could not spawn micwatch: ${String(err)}`);
        return;
    }
    detectProc = proc;
    console.error(`detect: micwatch spawned pid=${proc.pid}`);
    let buf = '';
    proc.stdout.on('data', chunk => {
        buf += chunk.toString('utf8');
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            let ev;
            try { ev = JSON.parse(line); } catch { console.error(`detect: unparsed line ${line}`); continue; }
            try { handleDetectEvent(ev); } catch (err) { console.error(`detect: handler threw ${String(err)}`); }
        }
    });
    proc.stderr.on('data', d => console.error(`micwatch: ${d.toString('utf8').trim()}`));
    proc.once('error', err => console.error(`detect: micwatch error ${String(err)}`));
    proc.once('exit', (code, signal) => {
        console.error(`detect: micwatch exited code=${code} signal=${signal}`);
        if (detectProc === proc) detectProc = null;
        autostopFeed(session && session.autostop, { type: 'detector_exit', t: Date.now(), code, signal });
        if (isQuitting) return;
        detectRestartTimer = setTimeout(() => { detectRestartTimer = null; startDetector(); }, 3000);
    });
}

function stopDetector() {
    if (detectRestartTimer) { clearTimeout(detectRestartTimer); detectRestartTimer = null; }
    if (detectProc) { try { detectProc.kill('SIGTERM'); } catch {} detectProc = null; }
}

// --- auto-stop (SAA-184) ---------------------------------------------------
//
// Carries out what autostop.step() asks for: append its log lines, run the
// grace timer, run the fresh holder check, and — only after the grace period
// and the expiry re-check, never at the first release — stop the capture.
// Live for every app that triggered a capture; a hand-started capture has no
// trigger and never auto-stops.
//
// Each capture gets its own tracker object, and callbacks (timer, holder
// check, stop) are bound to that object rather than read from `session`, so a
// late callback can never land on the next capture.
//
// stopRecording('auto') ends the way every stop does, in the identity prompt,
// but with nobody necessarily at the machine: see promptForIdentity (marker
// written at the stop) and showStopWindow (no always-on-top, no focus).

function autostopLogLine(a, entry) {
    try { fs.appendFileSync(a.logPath, JSON.stringify(entry) + '\n'); } catch (err) {
        console.error(`autostop: could not write ${a.logPath}: ${String(err)}`);
    }
}

function autostopFeed(a, ev) {
    if (!a) return;
    const r = autostop.step(a.state, ev);
    a.state = r.state;
    for (const o of r.out) {
        if (o.kind === 'log') autostopLogLine(a, o.entry);
        else if (o.kind === 'schedule') {
            if (a.timer) clearTimeout(a.timer);
            a.timer = setTimeout(() => {
                a.timer = null;
                autostopFeed(a, { type: 'expiry', t: Date.now(), token: o.token });
            }, Math.max(0, o.at - Date.now()));
        } else if (o.kind === 'cancel_timer') {
            if (a.timer) { clearTimeout(a.timer); a.timer = null; }
        } else if (o.kind === 'check_holders') {
            autostopCheckHolders(a, o.token);
        } else if (o.kind === 'stop') {
            // Deferred a tick so the stop does not re-enter this loop, and
            // checked against the tracker rather than `session` alone: a manual
            // Stop in between nulls session.autostop, and a later capture has a
            // different tracker, so neither can be stopped by this callback.
            setImmediate(() => {
                if (session && session.autostop === a && state !== 'stopped') {
                    console.error(`[clipwise-recorder] auto-stop: ${a.logPath}`);
                    stopRecording(o.cause);
                }
            });
        }
    }
}

// The fresh check at expiry: micwatch's own one-shot dump of every process
// running input right now, keyed the same way as the stream. A failed or
// unreadable check reports null keys, which the rule treats as "do not stop".
function autostopCheckHolders(a, token) {
    execFile(MICWATCH_BIN, ['--once'], { timeout: 5000 }, (err, stdout) => {
        let keys = null;
        let error = null;
        if (err) error = String(err);
        else {
            const r = autostop.parseHoldersOnce(stdout, detectKey);
            keys = r.keys;
            error = r.error;
        }
        autostopFeed(a, { type: 'holders', t: Date.now(), token, keys, error });
    });
}

function autostopBegin(stem, trigger) {
    const a = {
        logPath: path.join(OUTDIR, `autostop-${stem}.log`),
        state: autostop.initialState(),
        timer: null,
    };
    const held = trigger && detectActive.get(trigger.key);
    const pids = held ? [...held.keys()] : [];
    // Which processes the trigger is, as micwatch reported them (SAA-184 item
    // 4): the first real call in an untested app shows here whether it was
    // recognised. exe is the path's last component, as micwatch derives it.
    const pidInfo = held ? [...held.entries()].map(([pid, info]) => ({
        pid, name: info.name || null, path: info.path || null,
        exe: info.path ? path.basename(info.path) : null,
    })) : [];
    const first = pidInfo[0] || null;
    const detail = trigger
        ? { ...trigger, exe: first ? first.exe : null, path: first ? first.path : null }
        : null;
    autostopFeed(a, { type: 'capture_start', t: Date.now(), trigger: detail, pids, pidInfo });
    // Everything else holding the microphone right now, as its own log line and
    // asynchronous, so it can neither delay the start nor change a decision.
    if (trigger) {
        execFile(MICWATCH_BIN, ['--once'], { timeout: 5000 }, (err, stdout) => {
            // Nothing here may throw inside the main process.
            try {
                const r = err ? { holders: [], error: String(err) } : autostop.parseHoldersOnce(stdout, detectKey);
                autostopLogLine(a, { event: 'holders_at_start', t: new Date().toISOString(),
                    holders: r.holders || [], error: r.error });
            } catch (cbErr) {
                console.error(`autostop: holders_at_start failed: ${String(cbErr)}`);
            }
        });
    }
    return a;
}

// --- "Still recording?" (silence-reminder.js) ---------------------------------
//
// If the tap has had no sound for 60s of audio time, ask. The tap file is the
// only source: systemtap reports no levels (its log carries lifecycle and byte
// counts only), but the file grows continuously and pollTick already stats it.
// So each poll reads the bytes appended since the last one and hands them to
// silence-reminder.js, which decides. Nothing here can stop a capture except
// the reminder's own Stop button, and a failure anywhere in this section turns
// the detector off for that capture rather than affecting it.

function silenceBegin(s) {
    return {
        st: silenceReminder.initialState(s.startedAtMs),
        fd: null, offset: 0, bytesPerSecond: null, formatTries: 0,
        off: null,           // why the detector is off for this capture, if it is
        notification: null, ttl: null,
    };
}

// The format systemtap says it is writing, from its own log. The tap has been
// 48000 Hz mono float32 in all 108 logs on record; read here rather than
// assumed, so a different format turns the detector off instead of being
// misread as audio.
function silenceTapFormat(tapLogPath) {
    let text;
    try { text = fs.readFileSync(tapLogPath, 'utf8'); } catch { return null; }
    const m = text.match(/^format sample_rate=(\d+) channels=(\d+) bits=(\d+) is_float=(true|false)/m);
    if (!m) return null;
    return {
        ok: m[3] === '32' && m[4] === 'true' && Number(m[1]) > 0 && Number(m[2]) > 0,
        rate: Number(m[1]), channels: Number(m[2]), line: m[0],
    };
}

function silenceLog(s, entry) {
    if (s && s.autostop) autostopLogLine(s.autostop, entry);
}

function silenceDisable(s, why) {
    const z = s.silence;
    if (!z || z.off) return;
    z.off = why;
    console.error(`silence: reminder off for this capture — ${why}`);
    silenceLog(s, { event: 'silence_detector_off', t: new Date().toISOString(), why });
    if (z.fd !== null) { try { fs.closeSync(z.fd); } catch {} z.fd = null; }
}

function silenceWithdraw(s) {
    const z = s.silence;
    if (z.ttl) { clearTimeout(z.ttl); z.ttl = null; }
    if (z.notification) {
        try { z.notification.close(); } catch (err) {
            console.error(`silence: could not withdraw notification: ${String(err)}`);
        }
        z.notification = null;
    }
}

function silenceShow(s) {
    const z = s.silence;
    const title = 'Still recording?';
    const body = 'No call audio for a minute. Recording continues unless you press Stop.';
    console.error(logLines.notifyLine('silence-reminder'));
    z.ttl = setTimeout(() => silenceFeed(s, { type: 'expire', t: Date.now() }), SILENCE_REMINDER_TTL_MS);
    if (!Notification.isSupported()) {
        console.error('silence: Notification.isSupported() is false — reminder cannot be shown');
        return;
    }
    try {
        // silent: the tap hears everything the Mac plays, so the reminder's own
        // sound would count as sound and reset the very count it came from. Keep
        // is first: it is the button macOS shows, and a stray click on it costs
        // nothing, where a stray Stop ends a call's recording. There is no
        // osascript fallback for this one: it cannot carry buttons and it plays
        // a sound.
        const n = new Notification({
            title, body, silent: true,
            actions: [
                { type: 'button', text: 'Keep' },
                { type: 'button', text: 'Stop' },
            ],
        });
        n.on('action', (_e, index) => {
            // An answer for a capture that has since ended does nothing.
            if (session !== s) return;
            silenceFeed(s, { type: 'response', t: Date.now(), response: index === 0 ? 'keep' : 'stop' });
        });
        n.once('failed', (_e, err) => console.error(`silence: notification failed: ${String(err)}`));
        n.once('show', () => console.error(logLines.notifyDeliveredLine('silence-reminder')));
        z.notification = n;
        n.show();
    } catch (err) {
        console.error(`silence: could not show the reminder: ${String(err)}`);
    }
}

function silenceFeed(s, ev) {
    const z = s && s.silence;
    if (!z) return;
    const r = silenceReminder.step(z.st, ev);
    silenceApply(s, r);
}

function silenceApply(s, r) {
    const z = s.silence;
    z.st = r.state;
    for (const o of r.out) {
        if (o.kind === 'log') silenceLog(s, o.entry);
        else if (o.kind === 'show') silenceShow(s);
        else if (o.kind === 'withdraw') silenceWithdraw(s);
        else if (o.kind === 'stop') stopRecording(o.cause);
    }
}

// Called by pollTick while the state is 'recording'. tapSize is the size
// pollTick has just read.
function silenceTick(s, tapSize) {
    const z = s.silence;
    if (!z || z.off) return;
    try {
        if (!z.bytesPerSecond) {
            const fmt = silenceTapFormat(s.paths.tapLog);
            if (!fmt) {
                if (++z.formatTries > 20) silenceDisable(s, 'no format line in the systemtap log');
                return;
            }
            if (!fmt.ok) { silenceDisable(s, `tap is not 32-bit float (${fmt.line})`); return; }
            z.bytesPerSecond = fmt.rate * fmt.channels * 4;
        }
        if (z.fd === null) z.fd = fs.openSync(s.paths.tap, 'r');
        for (let i = 0; i < SILENCE_MAX_CHUNKS_PER_TICK; i++) {
            const whole = Math.floor((tapSize - z.offset) / 4) * 4;
            if (whole <= 0) break;
            const n = Math.min(whole, SILENCE_CHUNK_BYTES);
            const buf = Buffer.alloc(n);
            const got = fs.readSync(z.fd, buf, 0, n, z.offset);
            if (got <= 0) break;
            const usable = got - (got % 4);
            z.offset += usable;
            silenceApply(s, silenceReminder.feedBytes(z.st, buf.subarray(0, usable), Date.now(), z.bytesPerSecond));
            // A stop from the reminder ends the session; nothing more to read.
            if (session !== s) break;
        }
    } catch (err) {
        silenceDisable(s, String(err));
    }
}

// At every stop (autostopFinish calls this first): close the tracker, which
// withdraws a pending reminder and makes any later click inert.
function silenceEnd(s, cause) {
    const z = s && s.silence;
    if (!z) return;
    silenceFeed(s, { type: 'end', t: Date.now(), cause });
    silenceWithdraw(s);
    if (z.fd !== null) { try { fs.closeSync(z.fd); } catch {} z.fd = null; }
}

// At stop: close the tracker and write its record into the manifest, which
// transcribe.py carries into the transcript and ingest into
// recordings.metadata.autostop — the same route as the aec block. Runs before
// teardown, whose manifest rewrites read-modify-write and keep this key.
function autostopFinish(s, cause) {
    // First, so a pending reminder is withdrawn and its entry closed before the
    // block is written, whichever way the capture is ending.
    silenceEnd(s, cause);
    const a = s && s.autostop;
    if (!a) return;
    autostopFeed(a, { type: 'stop', t: Date.now(), cause });
    if (a.timer) { clearTimeout(a.timer); a.timer = null; }
    const block = autostop.autostopBlock(a.state);
    // The reminders ride in the same block, so they reach the transcript and
    // recordings.metadata.autostop with no change to either.
    if (s.silence) Object.assign(block, silenceReminder.silenceBlock(s.silence.st, s.silence.off));
    autostopLogLine(a, { event: 'block', ...block });
    try {
        const manifest = JSON.parse(fs.readFileSync(s.paths.manifest, 'utf8'));
        manifest.autostop = block;
        fs.writeFileSync(s.paths.manifest, JSON.stringify(manifest, null, 2) + '\n');
    } catch (err) {
        console.error(`autostop: could not write block to manifest: ${String(err)}`);
        autostopLogLine(a, { event: 'manifest_write_failed', error: String(err) });
    }
    s.autostop = null;
}

// --- pipeline -------------------------------------------------------------

// Spawned detached and unref'd so it survives the app quitting: a capture
// that has already ended should still become moments even if the user quits
// while it is being transcribed. The exit listener still fires for as long as
// this process is alive, which is what drives the tray.
//
// It is the database-free pipeline (capture-cli.ts), which needs no database and
// no API key; the upload at its exit hands the rest to the server.
function startPipeline(stem) {
    if (!stem) return;
    const logPath = path.join(OUTDIR, `pipeline-${stem}.log`);
    const run = pipelineSpawn(CAPTURE_PIPELINE_ENTRY, [OUTDIR, '--stem', stem]);
    let fd;
    try {
        fd = fs.openSync(logPath, 'a');
        fs.writeSync(
            fd,
            `\n[clipwise-recorder] ${new Date().toISOString()} pipeline start stem=${stem}\n`,
        );
    } catch (err) {
        console.error(`pipeline log ${logPath}: ${String(err)}`);
        return;
    }
    const proc = spawn(run.cmd, run.args, {
        cwd: run.cwd,
        env: run.env,
        stdio: ['ignore', fd, fd],
        detached: true,
    });
    fs.closeSync(fd);
    proc.unref();
    pipeline = { stem, state: 'running', proc };
    // Queued now, not at exit, so that a quit right after Stop still sends it.
    enqueueUpload(stem);
    renderTray();

    proc.once('error', (err) => {
        try {
            fs.appendFileSync(logPath, `[clipwise-recorder] spawn failed: ${String(err)}\n`);
        } catch {}
        if (pipeline && pipeline.proc === proc) {
            pipeline = { stem, state: 'failed', proc: null };
            renderTray();
        }
    });
    proc.once('exit', (code, signal) => {
        // The upload queue (SAA-227), whatever the exit code: the drain sends a
        // capture only once its record shows its steps settled. Drained after
        // `pipeline` is updated below, so this capture counts as settled.
        setImmediate(() => drainUploadQueue('pipeline exit'));
        // Whatever the exit code, and before the early return below: with
        // prints off, this capture's diarize embeddings (SAA-243 item 7), for
        // a pipeline started while they were on or a turn-off that skipped it.
        voicePrintsRemoveWhileOff('pipeline exit', stem, proc);
        if (!pipeline || pipeline.proc !== proc) return;
        if (code === 0) {
            pipeline = null;
            // Before the drain above runs (setImmediate), so a capture is
            // matched before its first send can enrol it (SAA-260 step 3),
            // and its mic split is written before the send reads it (SAA-405).
            afterPipeline(stem);
        } else {
            try {
                fs.appendFileSync(
                    logPath,
                    `[clipwise-recorder] pipeline exited code=${code} signal=${signal} — ` +
                    `see pipeline-${stem}.json for the failing step\n`,
                );
            } catch {}
            pipeline = { stem, state: 'failed', proc: null };
            // The unattended retry (SAA-136). The tray still shows the failure
            // and still offers Retry, but neither is now the only way back:
            // this capture's record shows a step that did not finish, so the
            // recovery pass will pick it up and finish it. Bounded at
            // three attempts per capture with a cooldown between them, so a
            // capture that fails for a reason retrying cannot fix stops on its
            // own rather than spinning.
            //
            // watchStem is what withdraws the failure once recovery actually
            // lands it (SAA-183) — see startRecovery's own comment for the
            // exact condition. Recovery running, or even completing without
            // reporting this stem complete, changes nothing here.
            startRecovery(`pipeline failed stem=${stem}`, { watchStem: stem });
        }
        renderTray();
    });
}

// --- recovery (SAA-136) ---------------------------------------------------
//
// The unattended half of processing. Runs on launch and after a pipeline run
// fails, works out what is outstanding from the capture records on disk
// (capture-recover.ts), and finishes it. Nothing here touches the tray: the point is that a capture whose
// processing died gets finished without the user learning it ever happened.
//
// Detached and unref'd for the same reason the pipeline is — a recovery that
// started should not be killed by the user quitting a minute later. No exit
// listener: nothing in the UI depends on the outcome, and the pass reports
// itself into recovery.log.
//
// Deliberately never spawned from the recovery pass's own result. It runs the
// pipeline in-process rather than through startPipeline, so a failure inside
// it cannot re-enter here; the only triggers are launch and a foreground
// pipeline run failing.
let recoveryProc = null;

function startRecovery(reason, opts = {}) {
    // One at a time. The pass is sequential and can take minutes on a backlog;
    // a second one would race it for the same captures.
    if (recoveryProc) {
        console.error(`[clipwise-recorder] recovery already running — skipping trigger (${reason})`);
        return;
    }
    const logPath = path.join(OUTDIR, 'recovery.log');
    const entry = CAPTURE_RECOVER_ENTRY;
    let fd;
    try {
        fd = fs.openSync(logPath, 'a');
        fs.writeSync(fd, `\n[clipwise-recorder] ${new Date().toISOString()} recovery start (${reason}) ${path.basename(entry)}\n`);
    } catch (err) {
        console.error(`recovery log ${logPath}: ${String(err)}`);
        return;
    }
    // Recorded here, before spawn, not read from the recovery file's own
    // last_action_at: a pass that aborts before reaching this stem at all
    // leaves the file holding whatever a PREVIOUS pass wrote. Comparing against this instant
    // is what stops that stale value from being read as "this pass cleared
    // it" (SAA-183).
    const triggeredAtMs = Date.now();
    // stdout and stderr both go straight to the log fd, as before recovery
    // was ever watched for anything: recovery is spawned detached specifically
    // so it survives the app quitting mid-pass, and a piped stdout would leave
    // it writing to a closed pipe (EPIPE) if that happens — a mid-write crash
    // in exactly the process this exists to make crashes safe from. The
    // withdrawal check below reads a file after the fact instead (SAA-183).
    const run = pipelineSpawn(entry, [OUTDIR]);
    const proc = spawn(run.cmd, run.args, {
        cwd: run.cwd,
        env: run.env,
        stdio: ['ignore', fd, fd],
        detached: true,
    });
    fs.closeSync(fd);
    proc.unref();
    recoveryProc = proc;
    proc.once('error', (err) => {
        try {
            fs.appendFileSync(logPath, `[clipwise-recorder] recovery spawn failed: ${String(err)}\n`);
        } catch {}
        if (recoveryProc === proc) recoveryProc = null;
    });
    proc.once('exit', (code, signal) => {
        try {
            fs.appendFileSync(
                logPath,
                `[clipwise-recorder] recovery exited code=${code} signal=${signal}\n`,
            );
        } catch {}
        if (recoveryProc === proc) recoveryProc = null;
        // With prints off, every capture's diarize embeddings: the pass skipped
        // them all while this ran (SAA-243 item 7).
        voicePrintsRemoveWhileOff('recovery exit');
        // The captures this pass finished are sent, whether or not their own
        // pipeline ever queued them: only those whose record says "recovered"
        // at or after this pass began, never every capture recovery looked at
        // ("complete" is written for each one already done, on every pass).
        // Matched before the drain sends them, as at a pipeline exit (SAA-260 step 3).
        for (const recovered of queueRecoveredCaptures(triggeredAtMs)) afterPipeline(recovered);
        drainUploadQueue('recovery exit');
        // Read after the process is gone, not during — recovery.ts writes
        // recovery-<stem>.json and the capture's record before this exits, so
        // there is no race. Only withdraw a failure that is still this exact
        // stem: Retry, a new capture, or a later recovery pass could have
        // replaced `pipeline` with something else in the meantime. Withdrawn
        // when the record shows every step finished, or this pass reports the
        // capture complete (last-meeting.js failureResolved, SAA-238).
        if (opts.watchStem && pipeline && pipeline.stem === opts.watchStem && pipeline.state === 'failed') {
            if (failureResolved(OUTDIR, opts.watchStem, triggeredAtMs)) {
                console.error(`[clipwise-recorder] recovery: pipeline failure withdrawn (${opts.watchStem})`);
                pipeline = null;
                renderTray();
            }
        }
    });
}

function retryPipeline() {
    if (!pipeline || pipeline.state !== 'failed') return;
    startPipeline(pipeline.stem);
}

// Clears the tray badge only. The sidecar keeps the failure — dismissing is
// about the menu bar, not about deciding the capture was fine.
function dismissPipelineFailure() {
    if (!pipeline || pipeline.state !== 'failed') return;
    pipeline = null;
    renderTray();
}

// --- the capture server (SAA-227) -------------------------------------------
//
// Each finished capture is sent to POST /captures on the server named in
// capture-server.json, which ingests and extracts it. With no server set,
// captures stay on this Mac and nothing is sent.

// The server's origin, or null when none is set. Read on each use, so writing or
// removing the file takes effect without a restart. Any other key in the file
// (an older `mode`) is ignored.
function readCaptureServerUrl() {
    try {
        const doc = JSON.parse(fs.readFileSync(CAPTURE_SERVER_PATH, 'utf8'));
        const url = new URL(doc.url);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
        return url.origin;
    } catch {
        return null;
    }
}

// The capture token, once signed in: { server, access, refresh, expiresAt }.
let captureTokens = null;
// This member's role on the team, 'admin' or 'member' as GET /captures/me last
// said (refreshTeamRole), or null while unknown or signed out. It only decides
// whether the tray offers the admin's "Team members…"; the
// server answers that list to admins only, whatever this says.
let teamRole = null;
// The loopback listener of a sign-in in progress, if any.
let captureSignIn = null;

// Sign-in, the way a native app does it (RFC 8252): a listener on 127.0.0.1 at
// a port the OS picks, the browser to the server's authorize page, then the code
// it redirects back with exchanged for tokens. The person signs in on the
// server's own login page; this process never sees a password.
function signInToCaptureServer() {
    const server = readCaptureServerUrl();
    if (!server) return;
    // A second click starts over rather than leaving the first listener open.
    if (captureSignIn) captureSignIn.close();
    const verifier = randomBytes(32).toString('base64url');
    const state = randomBytes(16).toString('base64url');
    let redirectUri = null;
    const listener = createSignInListener({
        state,
        onNoCode: (error) => {
            if (captureSignIn === listener) captureSignIn = null;
            console.error(`[clipwise-recorder] sign-in: ${error}`);
            setupSignInFinished(false);
        },
        onCode: (code) => {
            if (captureSignIn === listener) captureSignIn = null;
            exchangeCaptureCode(server, code, redirectUri, verifier);
        },
        // The browser came back again with this sign-in's state (SAA-268): not
        // exchanged. A fixed line: no code, state or token.
        onRepeat: () => {
            console.error('[clipwise-recorder] sign-in: repeat callback ignored');
        },
    });
    listener.listen(0, '127.0.0.1', () => {
        redirectUri = `http://127.0.0.1:${listener.address().port}/callback`;
        const query = new URLSearchParams({
            response_type: 'code',
            client_id: CAPTURE_CLIENT_ID,
            redirect_uri: redirectUri,
            scope: CAPTURE_SCOPES,
            state,
            code_challenge: createHash('sha256').update(verifier).digest('base64url'),
            code_challenge_method: 'S256',
            resource: `${server}/capture`,
        });
        shell.openExternal(`${server}/api/auth/oauth2/authorize?${query}`);
    });
    captureSignIn = listener;
}

async function exchangeCaptureCode(server, code, redirectUri, verifier) {
    try {
        const { status, body } = await postCaptureTokenForm(server, {
            grant_type: 'authorization_code',
            code,
            redirect_uri: redirectUri,
            client_id: CAPTURE_CLIENT_ID,
            code_verifier: verifier,
            resource: `${server}/capture`,
        });
        if (!body.access_token || !body.refresh_token) {
            console.error(`[clipwise-recorder] sign-in: token ${status} ${body.error || 'no_token'}`);
            setupSignInFinished(false);
            return;
        }
        setCaptureTokens({
            server,
            access: body.access_token,
            refresh: body.refresh_token,
            expiresAt: Date.now() + Number(body.expires_in) * 1000,
        });
        console.error(`[clipwise-recorder] sign-in: signed in to ${server}`);
        sendUploadsWaitingOnSignIn();
        setupSignInFinished(true);
        // A signed-out notice still up, or still owed, is settled (SAA-291).
        settleSignedOutPanel();
        // Setup asks for the notice before sign-in, so this is its first chance.
        void reportNoticeToServer('signed in');
        void refreshTeamRole('signed in');
    } catch (err) {
        console.error(`[clipwise-recorder] sign-in: failed: ${err.cause?.code || err.name}`);
        setupSignInFinished(false);
    }
    renderTray();
}

// Stored first, then used: a token this process holds is always one the file
// also holds, so a quit at any moment never leaves only a rotated-away refresh
// token on disk. Throws when it cannot store, and then nothing changes.
function setCaptureTokens(tokens) {
    fs.mkdirSync(SUPPORT_DIR, { recursive: true });
    const tmp = `${CAPTURE_TOKEN_PATH}.tmp`;
    fs.writeFileSync(tmp, safeStorage.encryptString(JSON.stringify(tokens)), { mode: 0o600 });
    fs.renameSync(tmp, CAPTURE_TOKEN_PATH);
    captureTokens = tokens;
    scheduleCaptureRefresh();
}

// At launch. No file is the ordinary signed-out state, logged once so a launch
// that starts signed out says so (SAA-419); nothing is logged when a token loads.
function loadCaptureTokens() {
    try {
        captureTokens = JSON.parse(safeStorage.decryptString(fs.readFileSync(CAPTURE_TOKEN_PATH)));
        scheduleCaptureRefresh();
    } catch (err) {
        if (err.code === 'ENOENT') console.error('[clipwise-recorder] capture token: none at launch (signed out)');
        else console.error(`[clipwise-recorder] capture token: could not read it: ${err.name}`);
    }
}

// The tray's Sign out: asked first (SAA-419; signOutDialog), and on Sign out
// the refresh token is revoked on the server (capture-sign-out.js), then the
// Mac's copy goes whatever the outcome, which is logged as a word and a status,
// never the token (SAA-198 step 5). Cancel or Escape: nothing is revoked,
// removed or logged. One dialog at a time: a second click while it is open
// does nothing.
let signOutConfirmOpen = false;
async function signOutFromTray() {
    if (signOutConfirmOpen) return;
    signOutConfirmOpen = true;
    let response;
    try {
        try { app.focus({ steal: true }); } catch {}
        ({ response } = await dialog.showMessageBox(signOutDialog()));
    } finally {
        signOutConfirmOpen = false;
    }
    if (response !== 0) return;
    const held = captureTokens;
    if (held && held.refresh && held.server) {
        const outcome = await revokeRefreshToken(held.server, held.refresh, CAPTURE_CLIENT_ID);
        console.error(`[clipwise-recorder] capture token: revoke on the server: ${outcome}`);
    }
    signOutOfCaptureServer('tray');
}

function signOutOfCaptureServer(reason) {
    captureTokens = null;
    teamRole = null;
    clearTimeout(captureRefreshTimer);
    captureRetryMs = CAPTURE_RETRY_FIRST_MS;
    try { fs.unlinkSync(CAPTURE_TOKEN_PATH); } catch {}
    console.error(`[clipwise-recorder] capture token: signed out (${reason})`);
    renderTray();
}

// Signed out by a refresh (the grant refused, or the new tokens not stored):
// the prompt panel's signed-out notice (SAA-291), whose Sign in… starts the
// same sign-in as the tray's item. Not a notification: with notifications off
// it was never seen (11-14). It has no expiry; Later closes it for this
// session, and the tray's signed-out state is the way back.
function signOutAfterRefresh(reason) {
    signOutOfCaptureServer(reason);
    showSignedOutPanel();
}

let captureRefreshTimer = null;
let captureRetryMs = CAPTURE_RETRY_FIRST_MS;
// How long until the held capture token's refresh is due, from the clock.
function captureRefreshDelay() {
    return Math.max(0, captureTokens.expiresAt - CAPTURE_REFRESH_EARLY_MS - Date.now());
}
function scheduleCaptureRefresh() {
    clearTimeout(captureRefreshTimer);
    if (!captureTokens) return;
    captureRefreshTimer = setTimeout(refreshCaptureToken, captureRefreshDelay());
}

// One refresh at a time: the server rotates refresh tokens, and a second request
// with the one the first just used would invalidate the whole family. A caller
// that arrives during a refresh gets that refresh's outcome. Resolves true when
// a new access token is stored.
let captureRefreshing = null;
function refreshCaptureToken() {
    if (!captureRefreshing) {
        captureRefreshing = refreshCaptureTokenOnce().finally(() => { captureRefreshing = null; });
    }
    return captureRefreshing;
}

// One refresh with the tokens held now (capture-refresh.js). After one that
// ends kept on a network failure, the next is scheduled after captureRetryMs,
// which then doubles up to its cap; one that stores new tokens resets it, and
// setCaptureTokens schedules the next refresh as before.
async function refreshCaptureTokenOnce() {
    const tokens = captureTokens;
    if (!tokens) return false;
    // With no server set, no server is called, this one included; the stored
    // tokens are kept.
    if (!readCaptureServerUrl()) return false;
    const outcome = await refreshCaptureTokens(tokens, CAPTURE_CLIENT_ID, { signOut: signOutAfterRefresh, store: setCaptureTokens });
    if (outcome === 'refreshed') captureRetryMs = CAPTURE_RETRY_FIRST_MS;
    if (outcome === 'kept-network') {
        clearTimeout(captureRefreshTimer);
        captureRefreshTimer = setTimeout(refreshCaptureToken, captureRetryMs);
        captureRetryMs = Math.min(captureRetryMs * 2, CAPTURE_RETRY_MAX_MS);
    }
    return outcome === 'refreshed';
}

// The body of POST /captures, from the capture's files in OUTDIR
// (capture-payload.js, moved there for its check; SAA-260 step 3).
function buildCapturePayload(stem) {
    return buildCapturePayloadIn(OUTDIR, stem);
}

// One POST /captures with the token held now. Resolves { status, error }, with
// status null when the request never got a reply.
async function postCapture(server, body) {
    try {
        const res = await fetch(`${server}/captures`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${captureTokens ? captureTokens.access : ''}`,
            },
            body,
        });
        const reply = await res.json().catch(() => ({}));
        // people: each voice's person id, for the voice prints on this Mac
        // (SAA-260 step 3). Ids only; absent from a server before step 3.
        const people = reply.people && typeof reply.people === 'object' ? reply.people : null;
        return { status: res.status, error: reply.error || null, recordingId: reply.recordingId || null, people };
    } catch (err) {
        return { status: null, error: err.cause?.code || err.name, recordingId: null, people: null };
    }
}

// --- upload queue (SAA-227 decision 9) ------------------------------------
//
// One file per capture in SUPPORT_DIR/upload-queue/<stem>.json, sent oldest
// first. A capture goes in when its pipeline starts, so a quit right after Stop
// still leaves it queued; it goes when that pipeline has settled (in this
// process or, after a relaunch, a detached one that has exited), whether the
// pipeline or the recovery pass finished it. The queue is drained at launch,
// after each pipeline, after recovery, and on a backoff from 1 minute doubling
// to 1 hour. A 401 refreshes the token and tries once more. A 409 or 422 is
// marked failed and never sent again; any other outcome is tried again later.
// Nothing expires. Each entry:
//   { stem, state: queued | sent | failed, queuedAt, attempts, nextAttemptAt,
//     lastStatus, lastError, recordingId, sentAt }
// Every log line is the stem, a status and an error code, never call content.

const UPLOAD_QUEUE_DIR = path.join(SUPPORT_DIR, 'upload-queue');
const UPLOAD_BACKOFF_FIRST_MS = 60 * 1000;
const UPLOAD_BACKOFF_MAX_MS = 60 * 60 * 1000;
// A pipeline still running gets looked at again after this, with no attempt counted.
const UPLOAD_WAIT_FOR_PIPELINE_MS = 60 * 1000;

// What last-meeting.js needs to classify a capture the database-free pipeline
// handled: where its queue entry, with its server job state, is.
function captureStateOpts() {
    return { uploadQueueDir: UPLOAD_QUEUE_DIR };
}

function uploadQueuePathFor(stem) {
    return path.join(UPLOAD_QUEUE_DIR, `${stem}.json`);
}

function readUploadEntry(stem) {
    try {
        return JSON.parse(fs.readFileSync(uploadQueuePathFor(stem), 'utf8'));
    } catch {
        return null;
    }
}

function writeUploadEntry(entry) {
    fs.mkdirSync(UPLOAD_QUEUE_DIR, { recursive: true });
    const finalPath = uploadQueuePathFor(entry.stem);
    fs.writeFileSync(`${finalPath}.tmp`, JSON.stringify(entry, null, 2) + '\n');
    fs.renameSync(`${finalPath}.tmp`, finalPath);
}

// Oldest first, by when each capture was first queued.
function listUploadQueue() {
    let names = [];
    try { names = fs.readdirSync(UPLOAD_QUEUE_DIR); } catch { return []; }
    return names
        .filter((n) => n.endsWith('.json'))
        .map((n) => readUploadEntry(n.slice(0, -'.json'.length)))
        .filter(Boolean)
        .sort((a, b) => String(a.queuedAt).localeCompare(String(b.queuedAt)));
}

// Into the queue, or back into it: a new answer sends the whole capture again
// (the server applies it once). A failed capture stays failed, since a 409 or
// 422 would be the same again. Only while a server is set.
// -> true when a queued entry was written, false when nothing was queued (no
// server address, an earlier upload that failed for good, or the entry could
// not be written). Only the automatic answer reads it (SAA-260 step 5).
function enqueueUpload(stem) {
    if (!readCaptureServerUrl()) return false;
    const prior = readUploadEntry(stem);
    if (prior && prior.state === 'failed') return false;
    const now = new Date().toISOString();
    try {
        writeUploadEntry({
            stem,
            state: 'queued',
            queuedAt: prior ? prior.queuedAt : now,
            attempts: 0,
            nextAttemptAt: now,
            lastStatus: prior ? prior.lastStatus : null,
            lastError: null,
            recordingId: prior ? prior.recordingId : null,
            sentAt: prior ? prior.sentAt : null,
            // The identity answer the server last accepted (sendQueuedCapture),
            // which a correction corrects (identity-rules.js correctsFor).
            identityAcceptedAt: prior ? prior.identityAcceptedAt || null : null,
        });
        console.error(`[clipwise-recorder] upload ${stem}: queued`);
        return true;
    } catch (err) {
        console.error(`[clipwise-recorder] upload ${stem}: could not queue: ${err.code || err.name}`);
        return false;
    }
}

// Whether a capture's pipeline has finished with it: not running in this
// process, and its record shows no step running, or one whose process is gone
// (killed mid-step). No record yet means it has not started.
function pipelineSettled(stem) {
    if (pipeline && pipeline.stem === stem && pipeline.state === 'running') return false;
    let doc;
    try {
        doc = JSON.parse(fs.readFileSync(path.join(OUTDIR, `pipeline-${stem}.json`), 'utf8'));
    } catch {
        return false;
    }
    const running = Object.values(doc.steps || {}).some((st) => st && st.state === 'running');
    if (!running) return true;
    try {
        process.kill(doc.pid, 0);
        return false;
    } catch {
        return true;
    }
}

function uploadBackoffMs(attempts) {
    return Math.min(UPLOAD_BACKOFF_MAX_MS, UPLOAD_BACKOFF_FIRST_MS * 2 ** Math.max(0, attempts - 1));
}

// One try for one queued capture. Returns the entry as it now stands.
async function sendQueuedCapture(server, entry) {
    const stem = entry.stem;
    const retryLater = (status, error) => {
        const attempts = entry.attempts + 1;
        const wait = uploadBackoffMs(attempts);
        console.error(`[clipwise-recorder] upload ${stem}: ${status ?? 'no reply'}${error ? ` ${error}` : ''} (attempt ${attempts}, next in ${Math.round(wait / 1000)} s)`);
        return { ...entry, attempts, lastStatus: status, lastError: error, nextAttemptAt: new Date(Date.now() + wait).toISOString() };
    };
    if (!captureTokens || captureTokens.server !== server) return retryLater(null, 'not_signed_in');
    let body;
    let sentAnsweredAt = null;
    try {
        const payload = buildCapturePayload(stem);
        sentAnsweredAt = (payload.identity && payload.identity.answered_at) || null;
        body = JSON.stringify(payload);
    } catch (err) {
        return retryLater(null, `not_built ${err.message}`);
    }
    let reply = await postCapture(server, body);
    if (reply.status === 401 && await refreshCaptureToken()) {
        reply = await postCapture(server, body);
    }
    // Asked again from the start: a new send makes the job state unknown.
    const jobStateReset = { jobState: null, jobAnsweredMs: 0, jobPolledAt: null, jobUnanswered: 0, nextJobPollAt: null };
    if (reply.status === 200 || reply.status === 201) {
        console.error(`[clipwise-recorder] upload ${stem}: ${reply.status}`);
        if (reply.people) voicePrintsAfterSend(stem, reply.people);
        return {
            ...entry, state: 'sent', lastStatus: reply.status, lastError: null, recordingId: reply.recordingId || entry.recordingId, sentAt: new Date().toISOString(),
            identityAcceptedAt: sentAnsweredAt || entry.identityAcceptedAt || null,
            ...jobStateReset,
        };
    }
    // A correction of an answer the server no longer holds (SAA-258). The
    // capture itself is stored, so this is not a failed upload: the entry stays
    // sent, and only the correction is refused. Not retried, since it would be
    // refused the same way.
    if (reply.status === 409 && reply.error === 'identity_correction_stale') {
        console.error(`[clipwise-recorder] upload ${stem}: 409 identity_correction_stale (correction refused, capture still sent)`);
        notify('identity-correction-refused', 'Clipwise: change not saved',
            `Who was on the ${stemDateLabel(stem)} call wasn't changed: the server holds a different answer than the one this change replaced.`);
        return { ...entry, state: 'sent', lastStatus: 409, lastError: 'identity_correction_stale', ...jobStateReset };
    }
    if (reply.status === 409 || reply.status === 422) {
        console.error(`[clipwise-recorder] upload ${stem}: ${reply.status} ${reply.error || ''} (failed, not retried)`);
        return { ...entry, state: 'failed', lastStatus: reply.status, lastError: reply.error };
    }
    return retryLater(reply.status, reply.error);
}

let uploadDraining = null;
let uploadDrainAgain = false;
let uploadTimer = null;

// Sends every queued capture that is due, oldest first, one at a time. A call
// while a drain runs makes that drain go round once more.
function drainUploadQueue(reason) {
    if (uploadDraining) {
        uploadDrainAgain = true;
        return uploadDraining;
    }
    uploadDraining = (async () => {
        do {
            uploadDrainAgain = false;
            const server = readCaptureServerUrl();
            if (!server) return;
            for (const entry of listUploadQueue()) {
                if (entry.state !== 'queued' || Date.parse(entry.nextAttemptAt) > Date.now()) continue;
                let next;
                if (!pipelineSettled(entry.stem)) {
                    next = { ...entry, nextAttemptAt: new Date(Date.now() + UPLOAD_WAIT_FOR_PIPELINE_MS).toISOString() };
                    console.error(`[clipwise-recorder] upload ${entry.stem}: waiting for its pipeline`);
                } else {
                    next = await sendQueuedCapture(server, entry);
                }
                // A newer answer may have queued it again while this was sending,
                // or a delete from the trash removed it: gone stays gone.
                if (!fs.existsSync(uploadQueuePathFor(entry.stem))) continue;
                const current = readUploadEntry(entry.stem);
                if (current && current.nextAttemptAt !== entry.nextAttemptAt && current.state === 'queued') {
                    uploadDrainAgain = true;
                    continue;
                }
                try { writeUploadEntry(next); } catch (err) {
                    console.error(`[clipwise-recorder] upload ${entry.stem}: could not record the outcome: ${err.code || err.name}`);
                }
            }
        } while (uploadDrainAgain);
    })()
        .catch((err) => console.error(`[clipwise-recorder] upload queue (${reason}): ${err.name}`))
        .finally(() => {
            uploadDraining = null;
            scheduleUploadTimer();
            scheduleJobPoll(0);
            renderTray();
            // Each pipeline and recovery exit ends here (SAA-253).
            maybeApplyUpdate('upload queue drained');
        });
    return uploadDraining;
}

// --- job status in the tray (SAA-227 decision 11) ---------------------------
//
// Each sent capture's jobs on the server (GET /captures/:captureId/jobs), folded
// into one state on its queue entry by last-meeting.js jobStateOf, which counts
// the extraction jobs only (part F decision 18): running while any is queued or
// running, failed when none is and one failed, done when all are done. Asked only
// while some sent capture's state is not settled (unknown or running), or its
// calendar match is still to finish (matchPending), each when its entry says it
// is next due (last-meeting.js jobPollStep: JOB_POLL_MS while the server answers,
// backing off to an hour while it does not); with none, no timer and no request,
// so an idle Mac never wakes the server's database. A finished match's title and
// invitees come back in the same reply and are written to
// calendar-match-<stem>.json for Recent Meetings (decision 15). jobPollStep has
// the limit: past JOB_POLL_LIMIT_MS of answers, a state still unsettled is
// "stale" (status unknown) and is asked about again only by askJobsAgain, at
// launch, on wake and when Recent meetings opens (SAA-183). That pass also asks
// about a failed capture from the last JOB_FAILED_ASK_MS, since a server retry
// can finish it later; a reply that still says failed leaves it failed. A new
// send of a capture (an answer) makes its state unknown again, which starts the
// asking, and the limit, again.

const JOB_FAILED_ASK_MS = 7 * 24 * 60 * 60 * 1000;

let jobPollTimer = null;
let jobPolling = false;
// Set by askJobsAgain: the next pass asks about every sent capture whose state
// is unsettled or stale, or failed within JOB_FAILED_ASK_MS, due or not.
let jobAskAll = false;

function unsettledUploads() {
    return listUploadQueue().filter((e) => e.state === 'sent' && (!JOB_SETTLED.has(e.jobState) || e.matchPending === true));
}

function scheduleJobPoll(delayMs) {
    if (jobPollTimer || jobPolling) return;
    let waitMs = delayMs;
    if (!jobAskAll) {
        const due = unsettledUploads().map((e) => Date.parse(e.nextJobPollAt));
        if (due.length === 0) return;
        waitMs = Math.max(delayMs, Math.min(...due.map((t) => (Number.isFinite(t) ? t : 0))) - Date.now());
    }
    jobPollTimer = setTimeout(() => { jobPollTimer = null; pollJobStates(); }, waitMs);
}

// Asks once about every sent capture not known to be finished, stale ones and
// failed ones from the last JOB_FAILED_ASK_MS included, without waiting for any
// backoff (SAA-183). A pass already running leaves it to the next one.
function askJobsAgain(reason) {
    jobAskAll = true;
    console.error(`[clipwise-recorder] jobs: asking again (${reason})`);
    clearTimeout(jobPollTimer);
    jobPollTimer = null;
    scheduleJobPoll(0);
}

async function pollJobStates() {
    const server = signedInServer();
    if (!server) return;
    jobPolling = true;
    const askAll = jobAskAll;
    jobAskAll = false;
    try {
        const now = Date.now();
        const asking = listUploadQueue().filter((e) => e.state === 'sent' && (
            (askAll && (e.jobState === 'stale' || (e.jobState === 'failed' && stemTimeMs(e.stem) >= now - JOB_FAILED_ASK_MS))) ||
            ((!JOB_SETTLED.has(e.jobState) || e.matchPending === true) && (askAll || !(Date.parse(e.nextJobPollAt) > now)))));
        for (const entry of asking) {
            const captureId = captureIdFor(entry.stem);
            if (!captureId) continue;
            const reply = await captureServerRequest(server, 'GET', `/captures/${captureId}/jobs`);
            const { gaveUp, ...next } = jobPollStep(entry, reply, Date.now());
            let wroteMatch = false;
            if (reply.status === 200 && reply.json && Array.isArray(reply.json.jobs)) {
                try {
                    wroteMatch = writeCalendarMatchFile(OUTDIR, entry.stem, reply.json.calendar);
                } catch (err) {
                    console.error(`[clipwise-recorder] upload ${entry.stem}: calendar match not written: ${err.code || err.name}`);
                }
                // The title as the server holds it (SAA-135), match or not. A server
                // from before it sends none, and nothing is written.
                if (Object.prototype.hasOwnProperty.call(reply.json, 'title')) {
                    try {
                        writeTitleFile(OUTDIR, entry.stem, reply.json.title);
                    } catch (err) {
                        console.error(`[clipwise-recorder] upload ${entry.stem}: title not written: ${err.code || err.name}`);
                    }
                }
            }
            // Ids, states and whether a match was written; never the title or a name.
            const retry = reply.status == null ? ` (next in ${Math.round((Date.parse(next.nextJobPollAt) - Date.now()) / 1000)} s)` : '';
            console.error(`[clipwise-recorder] upload ${entry.stem}: jobs ${reply.status ?? 'no reply'} ${next.jobState ?? 'unknown'}${next.matchPending ? ', match pending' : ''}${wroteMatch ? ', calendar match written' : ''}${retry}`);
            if (gaveUp === 'jobs') console.error(`[clipwise-recorder] upload ${entry.stem}: jobs unsettled after ${JOB_POLL_LIMIT_MS / 60000} min of replies, status unknown (asked again at launch, on wake and when Recent meetings opens)`);
            if (gaveUp === 'match') console.error(`[clipwise-recorder] upload ${entry.stem}: calendar match not asked any more (${JOB_POLL_LIMIT_MS / 60000} min of replies)`);
            // A send that happened meanwhile wins: its state starts unknown again.
            const current = readUploadEntry(entry.stem);
            if (!current || current.state !== 'sent' || current.sentAt !== entry.sentAt) continue;
            writeUploadEntry({
                ...current,
                jobState: next.jobState,
                matchPending: next.matchPending,
                jobAnsweredMs: next.jobAnsweredMs,
                jobPolledAt: next.jobPolledAt,
                jobUnanswered: next.jobUnanswered,
                nextJobPollAt: next.nextJobPollAt,
            });
        }
    } finally {
        jobPolling = false;
        renderTray();
        scheduleJobPoll(JOB_POLL_MS);
    }
}

// Wakes the queue when its earliest queued capture is next due. None queued, no timer.
function scheduleUploadTimer() {
    clearTimeout(uploadTimer);
    uploadTimer = null;
    const due = listUploadQueue().filter((e) => e.state === 'queued').map((e) => Date.parse(e.nextAttemptAt)).filter(Number.isFinite);
    if (due.length === 0) return;
    uploadTimer = setTimeout(() => drainUploadQueue('backoff'), Math.max(0, Math.min(...due) - Date.now()));
}

// After a sign-in: the queued captures that waited because no one was signed in
// are made due now with their attempts reset, each logged, and the queue is
// drained. The others keep their backoff.
function sendUploadsWaitingOnSignIn() {
    for (const entry of listUploadQueue()) {
        if (entry.state !== 'queued' || entry.lastError !== 'not_signed_in') continue;
        try {
            writeUploadEntry({ ...entry, attempts: 0, nextAttemptAt: new Date().toISOString() });
            console.error(`[clipwise-recorder] upload ${entry.stem}: due now (signed in)`);
        } catch (err) {
            console.error(`[clipwise-recorder] upload ${entry.stem}: could not make it due: ${err.code || err.name}`);
        }
    }
    drainUploadQueue('sign-in');
}

// Queues the captures one recovery pass ran to the end (capture-recover.ts writes
// last_action "recovered" in recovery-<stem>.json when it does).
// -> the stems queued.
function queueRecoveredCaptures(passStartedAtMs) {
    const queued = [];
    let names = [];
    try { names = fs.readdirSync(OUTDIR); } catch { return queued; }
    for (const name of names) {
        const m = /^recovery-(.+)\.json$/.exec(name);
        if (!m) continue;
        let record;
        try { record = JSON.parse(fs.readFileSync(path.join(OUTDIR, name), 'utf8')); } catch { continue; }
        if (record.last_action === 'recovered' && Date.parse(record.last_action_at) >= passStartedAtMs) {
            enqueueUpload(m[1]);
            queued.push(m[1]);
        }
    }
    return queued;
}

// --- the capture-scope routes (SAA-227) --------------------------------------
//
// Save transcript and trash, restore, delete permanently, over the server's
// routes for the owner's own captures (routes/capture-scope.ts). The log holds
// the stem, a status and, for a transcript, the SHA-256 of the server's file,
// never its text.

// The capture's id on the server: the manifest's recording_id, as sent.
function captureIdFor(stem) {
    try {
        return JSON.parse(fs.readFileSync(path.join(OUTDIR, `manifest-${stem}.json`), 'utf8')).recording_id || null;
    } catch {
        return null;
    }
}

// One request to a capture-scope route with the token held now; a 401 refreshes
// the token and tries once more. Resolves { status, json }, status null with no reply.
async function captureServerRequest(server, method, route, json) {
    const once = async () => {
        try {
            const res = await fetch(`${server}${route}`, {
                method,
                headers: {
                    ...(json !== undefined ? { 'content-type': 'application/json' } : {}),
                    authorization: `Bearer ${captureTokens ? captureTokens.access : ''}`,
                },
                body: json !== undefined ? JSON.stringify(json) : undefined,
            });
            return { status: res.status, json: await res.json().catch(() => ({})) };
        } catch (err) {
            return { status: null, json: { error: err.cause?.code || err.name } };
        }
    };
    let reply = await once();
    if (reply.status === 401 && await refreshCaptureToken()) reply = await once();
    return reply;
}

// The server, when calls to it should go (a server set and this app signed in to
// it); null otherwise.
function signedInServer() {
    const server = readCaptureServerUrl();
    return server && captureTokens && captureTokens.server === server ? server : null;
}

// The recording notice's acknowledgement, on the server at once (Gate 1, the
// member notice): POST /captures/notice with the version and when it was agreed
// to. Best effort and idempotent on the server: not signed in, not agreed to, or
// no reply changes nothing here, and each capture's notice stamp still carries
// it. Logs the status only.
async function reportNoticeToServer(reason) {
    const server = signedInServer();
    const report = consent.noticeReport(SUPPORT_DIR);
    if (!server || !report) return;
    try {
        const reply = await captureServerRequest(server, 'POST', '/captures/notice', report);
        console.error(`[clipwise-recorder] notice: reported v${report.version} (${reason}): server ${reply.status ?? 'no reply'}${reply.json && reply.json.error ? ` ${reply.json.error}` : ''}`);
    } catch (err) {
        console.error(`[clipwise-recorder] notice: report failed (${reason}): ${err.code || err.name}`);
    }
}

// This member's role, from GET /captures/me (Gate 1, item 2), for the tray's
// admin item. At launch and at sign-in; forgotten at sign-out. Only 'admin' or
// 'member' is kept; anything else, no reply, or not signed in leaves it unknown,
// which offers nothing. Logs the role, never the reply.
async function refreshTeamRole(reason) {
    const server = signedInServer();
    let next = null;
    if (server) {
        try {
            const reply = await captureServerRequest(server, 'GET', '/captures/me');
            const role = reply.status === 200 && reply.json ? reply.json.role : null;
            next = role === 'admin' || role === 'member' ? role : null;
        } catch {
            next = null;
        }
    }
    if (next === teamRole) return;
    teamRole = next;
    console.error(`[clipwise-recorder] team: role ${teamRole || 'unknown'} (${reason})`);
    renderTray();
}

// The admin's window: who accepted the recording notice (Gate 1, item 2).
let teamNoticeWindow = null;
function openTeamNoticeWindow() {
    if (teamNoticeWindow && !teamNoticeWindow.isDestroyed()) {
        teamNoticeWindow.show();
        try { app.focus({ steal: true }); } catch {}
        void sendTeamNoticeData();
        return;
    }
    teamNoticeWindow = new BrowserWindow({
        width: 560,
        height: 420,
        minWidth: 420,
        minHeight: 260,
        title: 'Team members',
        show: false,
        webPreferences: windowPreferences('team-notice-preload.js'),
    });
    const win = teamNoticeWindow;
    win.once('ready-to-show', () => {
        win.show();
        try { app.focus({ steal: true }); } catch {}
    });
    win.on('closed', () => {
        if (teamNoticeWindow === win) teamNoticeWindow = null;
    });
    win.loadFile(TEAM_NOTICE_HTML).catch((err) => {
        console.error(`team: window failed to load: ${String(err)}`);
        try { win.close(); } catch {}
    });
}

// Asks the server and sends the window its lines (team-notice.js), or one error
// line. A 403 means this member is not an admin (any more): the role is dropped
// and the tray no longer offers the item. Logs counts and statuses only.
async function sendTeamNoticeData() {
    const win = teamNoticeWindow;
    if (!win || win.isDestroyed()) return;
    const send = (data) => { try { if (!win.isDestroyed()) win.webContents.send('team-notice:data', data); } catch {} };
    const server = signedInServer();
    if (!server) {
        send({ heading: '', lines: [], error: 'Sign in to Clipwise to see this.' });
        return;
    }
    let reply;
    try {
        reply = await captureServerRequest(server, 'GET', '/captures/members/notice');
    } catch (err) {
        reply = { status: null, json: {} };
    }
    if (reply.status === 403) {
        console.error('[clipwise-recorder] team: the server answered 403 — not an admin');
        teamRole = 'member';
        renderTray();
        send({ heading: '', lines: [], error: 'Only an admin of your team can see this.' });
        return;
    }
    if (reply.status !== 200 || !reply.json || !Array.isArray(reply.json.members)) {
        console.error(`[clipwise-recorder] team: list not loaded: server ${reply.status ?? 'no reply'}`);
        send({ heading: '', lines: [], error: 'The list couldn’t be loaded. Try again in a moment.' });
        return;
    }
    const view = teamNotice.formatTeamNotice(reply.json.members, consent.STATEMENT_VERSION, consent.NOTICE_UPDATED[consent.STATEMENT_VERSION]);
    console.error(`[clipwise-recorder] team: list of ${view.lines.length} member(s) shown`);
    send({ ...view, error: '' });
}

// Add and Remove (SAA-348), from the team window: POST /captures/members and
// POST /captures/members/remove. What the page sent is checked first
// (teamNotice.addPayload, removePayload) and nothing is sent when it fails.
// Remove asks first, in a dialog shown from here (teamNotice.removeDialog), so
// nothing the page does can skip it; only its Remove button sends. The window is
// told what happened in plain words (team-notice:result), and after every answer,
// or none, the list is asked for again. One change at a time. Logs the action,
// status, code and counts, never the address.
let teamChangeBusy = false;
function fromTeamWindow(event) {
    return !!teamNoticeWindow && !teamNoticeWindow.isDestroyed() && event.sender === teamNoticeWindow.webContents;
}
async function teamChange(action, payload) {
    const win = teamNoticeWindow;
    if (!win || win.isDestroyed()) return;
    const result = (r) => { try { if (!win.isDestroyed()) win.webContents.send('team-notice:result', r); } catch {} };
    const checked = action === 'add' ? teamNotice.addPayload(payload) : teamNotice.removePayload(payload);
    if (!checked) {
        console.error(`[clipwise-recorder] team: ${action} not sent: not a valid request from the page`);
        result({ ok: false, lines: ['That couldn’t be sent. Check the address and try again.'] });
        return;
    }
    if (teamChangeBusy) return;
    teamChangeBusy = true;
    try {
        const server = signedInServer();
        if (!server) {
            result({ ok: false, lines: ['Sign in to Clipwise to do this.'] });
            return;
        }
        if (action === 'remove') {
            const { response } = await dialog.showMessageBox(win, teamNotice.removeDialog(checked.email));
            if (response !== 1) {
                console.error('[clipwise-recorder] team: remove cancelled at the confirmation');
                result({ ok: true, lines: ['Nothing was changed.'] });
                return;
            }
        }
        const route = action === 'add' ? '/captures/members' : '/captures/members/remove';
        const reply = await captureServerRequest(server, 'POST', route, checked);
        const code = reply.json && typeof reply.json.error === 'string' ? reply.json.error : null;
        if (reply.status === 403) {
            teamRole = 'member';
            renderTray();
        }
        const removed = action === 'remove' && reply.status === 200 && reply.json && reply.json.removed ? reply.json.removed : null;
        if (action === 'add' && reply.status === 201) {
            console.error('[clipwise-recorder] team: add: server 201');
            result({ ok: true, clear: true, lines: [teamNotice.addedMessage(checked.email, reply.json && reply.json.added)] });
        } else if (removed) {
            const g = removed.calendar && Array.isArray(removed.calendar.google) ? removed.calendar.google.map((x) => x && x.outcome).join(',') : '';
            console.error(`[clipwise-recorder] team: remove: server 200, deleted ${removed.deleted ? removed.deleted.recordings : '?'}, google ${g || 'none'}`);
            result({ ok: true, lines: teamNotice.removalLines(checked.email, removed) });
        } else {
            console.error(`[clipwise-recorder] team: ${action}: server ${reply.status ?? 'no reply'}${code ? ` ${code}` : ''}`);
            result({ ok: false, lines: [teamNotice.refusalMessage(checked.email, reply.status, code)] });
        }
    } catch (err) {
        console.error(`[clipwise-recorder] team: ${action} failed: ${(err && err.name) || 'Error'}`);
        result({ ok: false, lines: [teamNotice.refusalMessage(checked.email, null, null)] });
    } finally {
        teamChangeBusy = false;
        await sendTeamNoticeData();
    }
}

function registerTeamNoticeIpc() {
    ipcMain.on('team-notice:ready', () => { void sendTeamNoticeData(); });
    ipcMain.on('team-notice:add', (event, payload) => {
        if (fromTeamWindow(event)) void teamChange('add', payload);
    });
    ipcMain.on('team-notice:remove', (event, payload) => {
        if (fromTeamWindow(event)) void teamChange('remove', payload);
    });
}

// The server owns trash state (SAA-227 part L decision 8), and this Mac's marker
// (trashed-<stem>.json, server/src/lib/trash-marker.ts's format) and files follow
// what it answered. One result per stem: { action, stem, ok, code?, message? }.
//   trash    POST …/trash, then the marker, holding the server's trashedAt
//   restore  POST …/restore, then the marker goes
//   delete   DELETE, then the files, the manifest last, then the marker: a crash
//            part way leaves a capture still in the trash, and deleting it again
//            finishes it
// A 404 means the server has no such capture of this member's (never uploaded,
// or already deleted), and the Mac side still follows. Anything else changes
// nothing on this Mac.
async function runTrashOnServer(action, stems) {
    const server = signedInServer();
    const results = [];
    for (const stem of stems) {
        const fail = (code, message) => results.push({ action, stem, ok: false, code, message });
        if (!server) { fail('not_signed_in', 'not signed in to the Clipwise server'); continue; }
        const captureId = captureIdFor(stem);
        if (!captureId) { fail('no_manifest', `no readable manifest for ${stem}`); continue; }
        const reply = action === 'trash'
            ? await captureServerRequest(server, 'POST', `/captures/${captureId}/trash`, {})
            : action === 'restore'
                ? await captureServerRequest(server, 'POST', `/captures/${captureId}/restore`, {})
                : await captureServerRequest(server, 'DELETE', `/captures/${captureId}`);
        console.error(`[clipwise-recorder] trash ${action} ${stem}: server ${reply.status ?? 'no reply'}${reply.json.error ? ` ${reply.json.error}` : ''}`);
        if (reply.status === null) { fail('server_unreachable', `couldn't reach the Clipwise server (${reply.json.error || 'no reply'})`); continue; }
        if (reply.status !== 200 && reply.status !== 404) { fail('server_refused', `the server answered ${reply.status} ${reply.json.error || ''}`.trim()); continue; }
        try {
            if (action === 'trash') {
                const trashedAt = reply.status === 200 && typeof reply.json.trashedAt === 'string' ? reply.json.trashedAt : new Date().toISOString();
                writeTrashMarker(stem, { stem, source_id: captureId, trashed_at: trashedAt });
                results.push({ action, stem, ok: true });
            } else if (action === 'restore') {
                fs.rmSync(trashMarkerPath(stem), { force: true });
                results.push({ action, stem, ok: true });
            } else {
                // Its voice prints' contributions and score lines go first, while
                // nothing else is gone (SAA-260 step 3).
                voicePrintsRemoveRecording(stem);
                const files = removeCaptureFiles(OUTDIR, UPLOAD_QUEUE_DIR, stem);
                results.push({ action, stem, ok: true, files });
            }
        } catch (err) {
            fail('error', `the server ${action === 'delete' ? 'deleted' : action === 'trash' ? 'trashed' : 'restored'} it, but this Mac could not follow: ${err.code || err.name}`);
        }
    }
    return results;
}

// --- titles (SAA-135) --------------------------------------------------------
// Rename… in Recent meetings: POST /captures/:captureId/title. On success the
// title file holds the server's answer; on a refusal the title is left as it was
// and the row shows why (renameNotes, until the next rename of that row). The
// log line is the status only, never the title.

const renameNotes = new Map(); // stem -> the line under its row
const TITLES_SYNC_DAYS = 8;

async function renameMeeting(stem, title) {
    if (typeof stem !== 'string' || !STEM_PATTERN.test(stem) || typeof title !== 'string') return;
    const server = signedInServer();
    const captureId = captureIdFor(stem);
    if (!captureId) {
        // Nothing to send: this Mac has no server id for the capture.
        console.error(`[clipwise-recorder] rename ${stem}: no capture id here, not sent`);
        renameNotes.set(stem, "Couldn't rename: this call has no server id on this Mac.");
        sendMeetingsData();
        return;
    }
    const reply = server ? await captureServerRequest(server, 'POST', `/captures/${captureId}/title`, { title }) : null;
    const outcome = renameOutcome(reply, !!server);
    console.error(`[clipwise-recorder] rename ${stem}: ${server ? `server ${reply.status ?? 'no reply'}${reply.json && reply.json.error ? ` ${reply.json.error}` : ''}` : 'not signed in'}`);
    if (outcome.ok) {
        try {
            writeTitleFile(OUTDIR, stem, outcome.title);
            renameNotes.delete(stem);
        } catch (err) {
            renameNotes.set(stem, "Renamed on the server, but this Mac couldn't save the new title. It will show after the next refresh.");
            console.error(`[clipwise-recorder] rename ${stem}: title not written here: ${err.code || err.name}`);
        }
    } else {
        renameNotes.set(stem, outcome.message);
    }
    sendMeetingsData();
}

// When Recent meetings opens: the server's titles for this Mac's recent
// captures, in one request, so a title set after this Mac stopped asking (a
// backfill, a rename elsewhere) is shown. Best effort: no reply changes nothing.
async function syncTitles() {
    const server = signedInServer();
    if (!server) return;
    const since = new Date(Date.now() - TITLES_SYNC_DAYS * 24 * 60 * 60 * 1000).toISOString();
    const reply = await captureServerRequest(server, 'GET', `/captures/titles?since=${encodeURIComponent(since)}`);
    if (reply.status !== 200) {
        console.error(`[clipwise-recorder] titles: server ${reply.status ?? 'no reply'}`);
        return;
    }
    try {
        console.error(`[clipwise-recorder] titles: ${applyTitles(OUTDIR, reply.json)} written`);
    } catch (err) {
        console.error(`[clipwise-recorder] titles: not written: ${err.code || err.name}`);
    }
    sendMeetingsData();
}

function trashMarkerPath(stem) {
    return path.join(OUTDIR, `trashed-${stem}.json`);
}

// Written whole or not at all, as trash-marker.ts writes it.
function writeTrashMarker(stem, marker) {
    const finalPath = trashMarkerPath(stem);
    fs.writeFileSync(`${finalPath}.tmp`, JSON.stringify(marker, null, 2) + '\n');
    fs.renameSync(`${finalPath}.tmp`, finalPath);
}

// An identity answer or voice names just written. The capture is queued again
// with its answer; while its pipeline is still running, the send at its exit
// carries the answer in the first POST. Otherwise the whole capture goes again
// and the server applies the answer once (captures.ts).
// -> enqueueUpload's answer: whether it was queued. Save ignores it.
function uploadAnswer(stem) {
    const queued = enqueueUpload(stem);
    if (pipeline && pipeline.stem === stem && pipeline.state === 'running') return queued;
    drainUploadQueue('answer');
    return queued;
}

// --- identity (SAA-114) ---------------------------------------------------
//
// The prompt is strictly downstream of the audio. It is created from
// teardown's completion callback, after the children are gone, after the
// manifest has been finalised and after the pipeline has been spawned — so
// there is no path by which answering it, ignoring it, or failing to draw it
// can stop, delay, shorten or discard a capture. Dismissed or ignored, the
// recording is unidentified and otherwise intact.
//
// The trigger is the capture stopping, whatever stopped it: the tray item, a
// child dying, the start deadline expiring. All three already funnel through
// stopRecording, and nothing here detects anything on its own.
//
// Quit is the one stop that cannot prompt — the process is on its way out and
// a window cannot outlive it. That capture is unidentified, which is the
// tolerated outcome rather than a special case worth blocking a quit over.

// Writing the answer is identity-answer.js's job — see the note there on why
// the file is where it is and why a rename is what puts it in place. This is
// the reporting half: what was written, for the log a packaged app leaves
// behind.
function writeIdentityAnswer(capture, answer) {
    const doc = buildAnswerDoc({
        stem: capture.stem,
        recordingId: capture.recordingId,
        // One per chip: { name, personId? } (SAA-260 step 4).
        guests: answer.guests,
        selfName: answer.selfName,
        scope: answer.scope,
        corrects: answer.corrects,
        micShared: answer.micShared,
    });
    const finalPath = writeAnswer(OUTDIR, doc);
    console.error(logLines.identityLine(capture.stem, !!doc.self.name, doc.guests.length, doc.scope, finalPath));
    return finalPath;
}

// The host's name, cached (SAA-260 step 4): identity-self.json holds the last
// display name GET /captures/me returned, for a window opened while the server
// can't be reached. It is no longer typed: the window has no host field. Kept
// beside the recordings rather than in the capture directory: it is a fact
// about the person, not about one capture.
function readSelfName() {
    try {
        const doc = JSON.parse(fs.readFileSync(SELF_PATH, 'utf8'));
        return typeof doc.name === 'string' && doc.name.trim() ? doc.name.trim() : null;
    } catch {
        return null;
    }
}

function writeSelfName(name) {
    if (!name || name === readSelfName()) return;
    try {
        fs.mkdirSync(SUPPORT_DIR, { recursive: true });
        fs.writeFileSync(
            SELF_PATH,
            JSON.stringify({ name, set_at: new Date().toISOString() }, null, 2) + '\n');
    } catch (err) {
        console.error(`identity: could not remember your name: ${String(err)}`);
    }
}

// A capture just stopped (SAA-260 step 5): its wait starts. The window opens,
// or the answer is written with none, once the naming decision is made
// (decideForCapture), which prompt-flow.js asks for once the naming data and
// the calendar preview are in, or at the wait's cap.
function promptForIdentity(capture) {
    if (!capture || !capture.stem) return;
    const queued = { ...capture, token: randomUUID() };
    // The later-marker is written now, before the wait, not when a window is
    // closed. An unanswered window, a quit or a sleep during the wait, a crash,
    // or a window that could not be drawn at all then leaves the capture as a
    // menu bar item instead of silently unidentified. Save, Skip and an
    // automatic answer delete it. This is what makes an auto-stop with nobody
    // at the Mac safe, and it closes the same gap for a manual stop.
    deferIdentityPrompt(queued);
    flowCaptures.set(queued.token, { capture: queued, decision: null, external: false });
    flowStep({ type: 'stopped', token: queued.token });
    requestCalendarPreview(queued);
    if (!flowTimer) flowTimer = setInterval(flowPoll, VOICE_NAMING_POLL_MS);
    flowPoll();
}

// --- the stop prompt's flow (SAA-260 step 5) -----------------------------------
//
// Events go through one queue, so an action that feeds the flow another event
// (a decision, a failed automatic answer) is handled after the step that asked
// for it, never inside it.
const flowEvents = [];
let flowBusy = false;
function flowStep(event) {
    flowEvents.push(event);
    if (flowBusy) return;
    flowBusy = true;
    try {
        while (flowEvents.length) {
            const r = promptFlow.step(flowState, flowEvents.shift(), Date.now());
            flowState = r.state;
            for (const a of r.actions) {
                try { runFlowAction(a); } catch (err) {
                    console.error(`[clipwise-recorder] prompt-flow: ${a.do} failed (${err.code || err.name})`);
                }
            }
        }
    } finally {
        flowBusy = false;
    }
}

// Every VOICE_NAMING_POLL_MS while a capture waits, at each stop, and at wake:
// a waiting capture's naming data is in once voices-<stem>.json is on disk or
// the pipeline's record says there will be none (the two tests the window's
// own wait uses), and mic-split-<stem>.json is on disk or MIC_SPLIT_WAIT_MS
// has passed since that was first seen (namingReady, SAA-405 P5 R2c); then the
// wait's clock is checked. Wall-clock time, so a sleep counts towards the cap.
function flowPoll() {
    for (const w of flowState.waiting.slice()) {
        if (w.naming) continue;
        const entry = flowCaptures.get(w.token);
        if (!entry) continue;
        const stem = entry.capture.stem;
        const callReady = !!(readNamingData(OUTDIR, stem) || stopMessageFor(readPipelineSidecar(OUTDIR, stem)));
        if (callReady && !Number.isFinite(entry.callReadyAtMs)) entry.callReadyAtMs = Date.now();
        const ready = namingReady({ mode: 'stop', callReady, micSplitOnDisk: fs.existsSync(path.join(OUTDIR, `mic-split-${stem}.json`)),
            callReadyAtMs: entry.callReadyAtMs, nowMs: Date.now() });
        if (!ready.ready) continue;
        if (ready.capped) {
            // Carry on as before, with no room voices: decideForCapture reads none.
            entry.micSplitCapped = true;
            console.error(`[clipwise-recorder] prompt-flow ${stem}: no mic split after ${MIC_SPLIT_WAIT_MS / 1000}s, going on without room voices`);
        }
        flowStep({ type: 'naming', token: w.token });
    }
    flowStep({ type: 'tick' });
    if (flowState.waiting.length === 0 && flowTimer) {
        clearInterval(flowTimer);
        flowTimer = null;
    }
}

function dropFlowCapture(token) {
    flowCaptures.delete(token);
    calendarPreviews.delete(token);
    calendarInvitees.delete(token);
}

function runFlowAction(a) {
    const entry = flowCaptures.get(a.token);
    const stem = entry ? entry.capture.stem : null;
    const mine = identityWindow && identityWindow.capture.token === a.token;
    switch (a.do) {
    case 'decide':
        decideForCapture(entry);
        break;
    case 'answer':
        answerAutomatically(entry);
        break;
    case 'show':
        if (!entry || entry.external) break;
        console.error(logLines.promptFlowLine(stem, 'show'));
        showStopWindow(entry.capture);
        break;
    case 'hide':
        if (!mine) break;
        console.error(logLines.promptFlowLine(stem, 'hide'));
        identityWindow.flowHidden = true;
        try { identityWindow.win.hide(); } catch {}
        break;
    case 'reveal':
        if (!mine) break;
        console.error(logLines.promptFlowLine(stem, 'reveal'));
        identityWindow.flowHidden = false;
        identityWindow.shown = true;
        try { identityWindow.win.showInactive(); } catch {}
        break;
    case 'to_tray':
        if (stem) console.error(logLines.promptFlowLine(stem, 'to_tray'));
        if (mine) {
            // Later, as a close by the window's own controls is (SAA-197): the
            // marker stays and the tray offers the call. Let go of here, before
            // the close lands, so the flow's next window can open in this step.
            const { win, capture } = identityWindow;
            deferIdentityPrompt(capture);
            resolveIdentityWindow();
            identityWindow = null;
            try { win.close(); } catch {}
        }
        dropFlowCapture(a.token);
        renderTray();
        break;
    default:
        break;
    }
}

// What naming-decision.js decides from, for one stopped capture: each voice's
// ranking against every print on this Mac (none of this capture's own
// contributions), the print ids, the calendar's invitees by id, the sound-alike
// pairs the score log shows, and the scope. The voices are the naming data's;
// their vectors, diarize's. With prints off nothing is read but the naming data.
function namingInputs(capture) {
    const stem = capture.stem;
    const printsOn = voicePrintsOn();
    const naming = readNamingData(OUTDIR, stem);
    const indexes = (naming && Array.isArray(naming.voices) ? naming.voices : []).map((v) => v && v.voiceIndex).filter(Number.isInteger);
    let people = [];
    let lines = [];
    const vectors = new Map();
    if (printsOn) {
        const vp = voicePrints();
        people = vp.matchProfiles(stem).people;
        lines = vp.readScoreLines();
        try {
            const d = JSON.parse(fs.readFileSync(path.join(OUTDIR, `diarize-${stem}.json`), 'utf8'));
            for (const v of Array.isArray(d.voices) ? d.voices : []) if (v && Array.isArray(v.embedding)) vectors.set(v.voiceIndex, v.embedding);
        } catch {}
    }
    return {
        voices: indexes.map((i) => ({ voiceIndex: i, ranking: vectors.has(i) ? rankAmong(vectors.get(i), people) : [] })),
        printsOn,
        printIds: people.map((p) => p.id),
        calendar: calendarInvitees.get(capture.token) || null,
        soundAlike: printsOn ? namingDecision.soundAlikePeople(lines, new Date().toISOString()) : new Set(),
        scope: capture.inferredScope || null,
    };
}

// A person's name for this capture's answer or suggestions: the preview's
// invitee name first, then the name the voice prints keep for them; none with
// an @. -> (personId) -> name | null.
function personNamesFor(capture) {
    const invitees = calendarInvitees.get(capture.token) || null;
    const profileNames = new Map();
    try {
        for (const p of voicePrints().listProfiles().people) if (p.name) profileNames.set(p.personId, p.name);
    } catch {}
    return (personId) => {
        const inv = invitees && invitees.inviteePeople.find((p) => p.personId === personId);
        const name = (inv && inv.name) || profileNames.get(personId) || null;
        return name && !name.includes('@') ? name : null;
    };
}

// What the stop window starts from (SAA-260 step 5; Jon, 12-01), each with its
// person's name:
//   prefilled    voices the decision named: chosen on their rows as if the
//                member had chosen them, removable as any choice. So too when
//                the window opens because the automatic answer failed
//   suggestions  voices it suggested: a dashed chip, chosen only by a tap
// -> { prefilled: [{ voiceIndex, personId, name }], suggestions: [...] }
function suggestionsFor(capture, decision) {
    const nameOf = personNamesFor(capture);
    const of = (outcome) => (decision && Array.isArray(decision.voices) ? decision.voices : [])
        .filter((v) => v.personId && v.outcome === outcome)
        .map((v) => ({ voiceIndex: v.voiceIndex, personId: v.personId, name: nameOf(v.personId) }))
        .filter((s) => s.name);
    return { prefilled: of('named'), suggestions: of('suggested') };
}

// The flow asked for a decision: made, logged (the day log's counts; the score
// log's decision lines while prints are on), and handed back. An automatic
// answer needs the host's name: without one cached, the member is asked.
function decideForCapture(entry) {
    if (!entry) return;
    const { capture } = entry;
    let decision;
    try {
        decision = namingDecision.decideNaming(namingInputs(capture));
    } catch (err) {
        console.error(`[clipwise-recorder] naming-decision ${capture.stem}: could not decide (${err.code || err.name}), asking`);
        decision = { voices: [], prompt: true, why: 'decide_failed' };
    }
    // Room voices to name and no member picked: asked, so "This is me" can be
    // answered (SAA-405 P5 R2c). None when the mic split's wait ran out.
    const room = entry.micSplitCapped ? { voices: [], memberPicked: false } : roomFacts(OUTDIR, capture.stem);
    decision = namingDecision.withRoomVoices(decision, { roomCount: room.voices.length, memberPicked: room.memberPicked });
    entry.decision = decision;
    try { namingDecision.logDecision(voicePrints(), capture.stem, decision); } catch (err) {
        console.error(`[clipwise-recorder] naming-decision ${capture.stem}: decision lines not written (${err.code || err.name})`);
    }
    let prompt = decision.prompt;
    let why = decision.why;
    if (!prompt && !readSelfName()) { prompt = true; why = 'self_unknown'; }
    console.error(logLines.namingDecisionLine(capture.stem, !prompt, why, decision.voices));
    flowStep({ type: 'decided', token: capture.token, prompt });
}

// The answer with no window (SAA-260 step 5): every voice named, the scope
// known. Written as Save would write it, in this order, each whole or not at
// all: voice-decision-<stem>.json (which voices were named automatically, for
// enrolment; never uploaded), voice-names-<stem>.json, identity-<stem>.json.
// The guests are the people named by voice, each with its person id, and no
// invitee who didn't speak; the host's name is the cached one. Any failure removes what
// this step wrote, keeps the later-marker, and asks instead: the flow gets
// `decided` with a prompt. So does an answer the upload queue did not take
// (NOT_QUEUED): the later-marker goes only once the answer is queued. A capture
// that already has an answer or voice names on disk is never answered
// automatically.
function answerAutomatically(entry) {
    if (!entry || !entry.decision) return;
    const { capture, decision } = entry;
    const stem = capture.stem;
    const written = [];
    try {
        if (readAnswer(OUTDIR, stem) || readVoiceNamesAnswer(OUTDIR, stem)) {
            throw Object.assign(new Error('already answered'), { code: 'ALREADY_ANSWERED' });
        }
        // Every voice named with a person id, each person with a name; refused
        // otherwise, and the member is asked (naming-decision.js).
        const plan = namingDecision.planAutoAnswer(decision, personNamesFor(capture));
        if (plan.refused) throw Object.assign(new Error(plan.refused), { code: plan.refused.toUpperCase() });
        const named = plan.named;
        const selfName = readSelfName();
        // The people named by voice, and no one else (the 11-30 design; the
        // attendance rule, server/src/db/schema.ts): an invitee who didn't
        // speak stays an invitee row on the server, not a guest.
        const field = peopleField({ hostNames: selfName ? [selfName] : [] });
        for (const v of named) addPerson(field, { id: v.personId, name: v.name });
        written.push(writeVoiceDecision(OUTDIR, stem, named.map((v) => v.voiceIndex)));
        const voicesDoc = buildVoiceNamesDoc({ stem, recordingId: capture.recordingId, voices: named.map((v) => ({ voiceIndex: v.voiceIndex, name: v.name })) });
        written.push(writeVoiceNamesAnswer(OUTDIR, voicesDoc));
        console.error(logLines.voiceNamesLine(stem, voicesDoc.voices.length, voicesDoc.voices.filter((v) => v.name).length, written[written.length - 1]));
        written.push(writeIdentityAnswer(capture, { guests: answerGuests(field), selfName, scope: capture.inferredScope || null, micShared: false }));
        // Queued, or not answered at all: an answer nothing will send must not
        // take the call out of the tray (no server address, an earlier upload
        // that failed for good, a queue entry that could not be written).
        if (!uploadAnswer(stem)) throw Object.assign(new Error('not queued'), { code: 'NOT_QUEUED' });
    } catch (err) {
        for (const f of written) { try { fs.rmSync(f, { force: true }); } catch {} }
        console.error(logLines.namingAnswerFailedLine(stem, err));
        flowStep({ type: 'decided', token: capture.token, prompt: true });
        return;
    }
    deleteLaterMarker(OUTDIR, stem);
    dropFlowCapture(capture.token);
    console.error(`[clipwise-recorder] identity ${stem}: answered automatically, sent with the upload queue`);
    renderTray();
}

// Who the calendar says a capture that just stopped was with (SAA-221). Asked
// once, here at stop, and never for a window reopened from the tray or a
// correction. A reply is applied unless the capture's turn has ended, or its
// window is already up and the reply came after CALENDAR_PREVIEW_WAIT_MS (the
// window now opens after the decision, which waits for the preview, so that is
// only after the wait's cap); the page gets it now if it is loaded, or when it
// loads. The log is the outcome and counts only.
// For the naming decision (SAA-260 step 5), a matched reply's invitees by
// person id are kept too (calendarInvitees), and the flow is told the preview
// has settled, whatever came of it.
// The request carries the capture's length (durationSec, SAA-260 step 5), so the
// server finds the event as its match job will. Any 200 reply, late or not, is
// kept as calendar-preview-<stem>.json for the upload to carry (the event id,
// or null for none); no reply, or any other status, keeps nothing, and the
// capture goes without it.
function requestCalendarPreview(capture) {
    const server = signedInServer();
    let body = null;
    try {
        body = calendarPreviewBody(JSON.parse(fs.readFileSync(path.join(OUTDIR, `manifest-${capture.stem}.json`), 'utf8')));
    } catch {}
    const settled = () => flowStep({ type: 'preview', token: capture.token });
    if (!server || !body) {
        console.error(logLines.calendarPreviewLine(capture.stem, server ? 'no_start_time' : 'not_signed_in'));
        settled();
        return;
    }
    const askedAt = Date.now();
    captureServerRequest(server, 'POST', '/captures/calendar-preview', body).then((reply) => {
        const ms = Date.now() - askedAt;
        const line = (outcome, prefill) => console.error(logLines.calendarPreviewLine(capture.stem, outcome, ms, prefill));
        if (reply.status === 200) {
            const record = calendarPreviewRecordFrom(reply.json);
            if (record) {
                try {
                    writeCalendarPreview(OUTDIR, capture.stem, record);
                } catch (err) {
                    console.error(`[clipwise-recorder] calendar-preview ${capture.stem}: could not keep the event — ${err.code || err.name}`);
                }
            }
            const invitees = calendarInviteesFrom(reply.json);
            if (invitees && flowCaptures.has(capture.token)) calendarInvitees.set(capture.token, invitees);
        }
        const windowUp = !!identityWindow && identityWindow.capture.token === capture.token && identityWindow.loaded;
        if (ms > CALENDAR_PREVIEW_WAIT_MS && windowUp) return line('late');
        if (reply.status === null) return line('no_reply');
        if (reply.status !== 200) return line(`status_${reply.status}`);
        const prefill = calendarPrefillFrom(reply.json);
        if (!prefill) return line('no_match');
        if (!flowCaptures.has(capture.token)) return line('window_gone');
        calendarPreviews.set(capture.token, prefill);
        line('applied', prefill);
        sendCalendarPreview(capture.token);
    }).catch(() => {}).finally(settled);
}

// To the page, if this token's window is the stop window with its page loaded.
// Sent at most once per window: the page also ignores a second one.
function sendCalendarPreview(token) {
    const prefill = calendarPreviews.get(token);
    if (!prefill || !identityWindow || identityWindow.capture.token !== token) return;
    if (!identityWindow.loaded || identityWindow.mode !== 'stop' || identityWindow.calendarSent) return;
    identityWindow.calendarSent = true;
    identityWindow.win.webContents.send('identity:calendar', prefill);
}

// Records that the stop window is unanswered (SAA-197; also written when the
// capture is queued, see promptForIdentity). `capture` carries exactly the
// fields the window needs to reopen the same way later; everything else is
// asked for fresh when it does. Failure just means the tray item won't appear;
// the capture is unaffected either way, so this only logs.
function deferIdentityPrompt(capture) {
    try {
        // `auto` only shapes how the window is shown and must not outlive it;
        // what is kept, as stopped_by, is the fact that explains the tray item.
        const { auto, ...fields } = capture;
        writeLaterMarker(OUTDIR, auto ? { ...fields, stopped_by: 'auto' } : fields);
        // Without this the tray item only appears at the next unrelated
        // refresh (SAA-197 fix, 2026-09-25) — observed live: it didn't show
        // until the pipeline's extract step happened to trigger one.
        renderTray();
    } catch (err) {
        console.error(`identity: could not defer ${capture.stem}: ${String(err)}`);
    }
}

// Ends this window's turn for good: stops its naming-data poll if one is
// running. What shows next is the flow's (prompt-flow.js), told when the
// window closes.
function resolveIdentityWindow() {
    if (!identityWindow) return;
    identityWindow.resolved = true;
    if (identityWindow.pollTimer) {
        clearInterval(identityWindow.pollTimer);
        identityWindow.pollTimer = null;
    }
}

// The pipeline's own per-step record (pipeline-<stem>.json, capture-cli.ts's, or
// the direct pipeline's before the cut-over)
// — read directly, no database access, same reason every other file this
// process reads is a file.
function readPipelineSidecar(dir, stem) {
    try {
        return JSON.parse(fs.readFileSync(path.join(dir, `pipeline-${stem}.json`), 'utf8'));
    } catch {
        return null;
    }
}

// Each voice's talk time from diarize's file, for the voice rows: its index and
// total seconds, nothing else (the file also holds every voice's embedding,
// which never goes to the page).
function readDiarizeVoices(stem) {
    try {
        const doc = JSON.parse(fs.readFileSync(path.join(OUTDIR, `diarize-${stem}.json`), 'utf8'));
        const voices = Array.isArray(doc.voices) ? doc.voices : [];
        return { voices: voices.filter((v) => v && Number.isInteger(v.voiceIndex))
            .map((v) => ({ voiceIndex: v.voiceIndex, totalSeconds: Number(v.totalSeconds) || 0 })) };
    } catch {
        return { voices: [] };
    }
}

// The voices part's wait, from the moment the page loads (SAA-260 step 4: the
// voices are named in this same window, and fill in late). Every tick: naming
// data found -> sent to the page. Otherwise stopMessageFor (voice-naming-wait.js,
// whose comment says which pipeline-record fields it reads) decides whether
// there will be none, and why; the page shows that in place of "Finding
// voices…". Neither closes the window: Save never waits for voices, and voices
// not ready by then stay pending for the tray (pendingVoiceNamingStems).
//
// The room's voices (SAA-405 P5 R2c): in the stop window the call side being
// ready isn't enough; mic-split-<stem>.json is waited for too, for at most
// MIC_SPLIT_WAIT_MS from then, and past that the window goes on with none. Any
// other window (a call processed earlier) waits for nothing more, and room
// voices to name are enough on their own (namingReady). Which room
// voices this window gets (roomVoicesForWindow) and what is sent
// (windowVoices) are voice-naming-wait.js's.
function beginNamingDataWait(capture) {
    if (!identityWindow || identityWindow.pollTimer) return;
    const startedAt = Date.now();
    let callReadyAtMs = null;
    const tick = () => {
        if (!identityWindow || identityWindow.capture.token !== capture.token) return;
        const stop = () => {
            clearInterval(identityWindow.pollTimer);
            identityWindow.pollTimer = null;
        };
        // Only the fields the voice rows use (namingDataForPage), whatever else
        // the file holds.
        const data = namingDataForPage(readNamingData(OUTDIR, capture.stem));
        const stopMessage = data ? null : stopMessageFor(readPipelineSidecar(OUTDIR, capture.stem));
        const callReady = !!data || !!stopMessage;
        if (callReady && callReadyAtMs === null) callReadyAtMs = Date.now();
        const ready = namingReady({ mode: identityWindow.mode, callReady, roomToName: roomVoiceIndexes(OUTDIR, capture.stem).length > 0,
            micSplitOnDisk: fs.existsSync(path.join(OUTDIR, `mic-split-${capture.stem}.json`)), callReadyAtMs, nowMs: Date.now() });
        if (ready.ready) {
            stop();
            // micVoices: the room's voices, which the page ignores until the
            // window groups them (R3).
            const facts = ready.capped ? null : roomFacts(OUTDIR, capture.stem);
            const room = facts ? roomVoicesForWindow(identityWindow.mode, facts) : [];
            const out = windowVoices({ namingData: data, stopMessage, micVoices: room });
            if (out && out.kind === 'voices') {
                // meOffered: "This is me" on the room's rows (R4), only with no
                // member picked (identity-answer.js roomFacts).
                identityWindow.win.webContents.send('identity:voices', { namingData: out.namingData, diarize: readDiarizeVoices(capture.stem), micVoices: out.micVoices,
                    meOffered: !!facts && facts.meOffered === true && out.micVoices.length > 0 });
            } else if (out) {
                identityWindow.win.webContents.send('identity:voices-stopped', { message: out.message });
            }
            return;
        }
        if (Date.now() - startedAt > VOICE_NAMING_WAIT_CAP_MS) stop();
    };
    identityWindow.pollTimer = setInterval(tick, VOICE_NAMING_POLL_MS);
    tick();
}

// The stop window, when the flow says show (SAA-260 step 5). A window already
// on screen has been let go of by the step that asked for this one (to_tray),
// or was closed before it: the flow shows one at a time.
function showStopWindow(capture) {
    if (identityWindow) {
        console.error(`[clipwise-recorder] identity ${capture.stem}: another window is open — left for the tray`);
        flowStep({ type: 'closed', token: capture.token });
        dropFlowCapture(capture.token);
        return;
    }
    let win;
    try {
        // Content box, not frame: the page measures its own content and asks
        // for a height (identity:resize), and a frame-sized window would apply
        // that measurement to the wrong box and clip by the height of the title
        // bar. Created at the full height from the start, then shrunk once the
        // page reports its real size (SAA-186): starting small and growing after
        // load showed a stale, torn composite in the newly exposed band on first
        // show(), on both the dev Electron binary and the signed packaged app.
        // Creating at maxHeight and only ever shrinking never exposes unpainted
        // territory. The window is hidden until reveal(), so a short window
        // never visibly flashes the taller size. On top in every case (SAA-260
        // step 5); after an auto-stop it is shown without taking focus.
        win = newIdentityWindow();
    } catch (err) {
        // A prompt that cannot be drawn leaves the recording unidentified. The
        // capture is already on disk and already in the pipeline.
        // The later-marker written at the stop keeps it in the tray.
        console.error(`identity: could not open the prompt: ${String(err)}`);
        flowStep({ type: 'closed', token: capture.token });
        dropFlowCapture(capture.token);
        return;
    }
    identityWindow = { win, capture, mode: 'stop', shown: false, resolved: false, pollTimer: null, loaded: false, calendarSent: false, flowHidden: false };
    // Shown once, by whichever comes first: the page's own height message, or
    // a deadline. The deadline is what stops a broken measurement from leaving
    // the prompt invisible — a window nobody can see is worse than one sized
    // to the minimum.
    const reveal = () => {
        if (!identityWindow || identityWindow.win !== win || identityWindow.shown) return;
        // Hidden by the flow (a recording started before it was first shown):
        // the flow's reveal shows it, at the stop.
        if (identityWindow.flowHidden) return;
        identityWindow.shown = true;
        // After an auto-stop the window appears without taking focus.
        if (capture.auto) win.showInactive(); else win.show();
        console.error(`[clipwise-recorder] identity ${capture.stem}: stop window shown ${capture.auto ? 'without focus' : 'with focus'}`);
        // An accessory app's window opens behind whatever is in front. The
        // question is about the call that just ended, so it is asked now or
        // not at all.
        if (!capture.auto) { try { app.focus({ steal: true }); } catch {} }
    };
    identityWindow.reveal = reveal;
    win.once('ready-to-show', () => setTimeout(reveal, IDENTITY_REVEAL_GRACE_MS));
    // A calendar preview that came before the page could receive it (SAA-221),
    // and the voices, watched from now on.
    win.webContents.once('did-finish-load', () => {
        if (!identityWindow || identityWindow.win !== win) return;
        identityWindow.loaded = true;
        sendCalendarPreview(capture.token);
        beginNamingDataWait(capture);
        // What the naming decision found (SAA-260 step 5): named voices
        // pre-filled, suggested ones as chips. Counts only in the log.
        const entry = flowCaptures.get(capture.token);
        if (entry && entry.decision) {
            const start = suggestionsFor(capture, entry.decision);
            if (start.prefilled.length || start.suggestions.length) {
                win.webContents.send('identity:suggestions', start);
                console.error(`[clipwise-recorder] identity ${capture.stem}: voices pre-filled ${start.prefilled.length}, suggested ${start.suggestions.length}`);
            }
        }
    });
    win.once('closed', () => {
        // SAA-197: a close by the window's own controls is Later, never a
        // silent reopen and never Skip's permanence: the marker stays, so a
        // tray item offers the call again. Voices not named stay pending as
        // they are (voices-<stem>.json without voice-names-<stem>.json).
        // A window the flow sent to the tray was let go of already (to_tray):
        // nothing more here.
        if (!identityWindow || identityWindow.win !== win) return;
        if (!identityWindow.resolved) {
            console.error(`[clipwise-recorder] identity ${identityWindow.capture.stem}: closed unanswered — treated as Later`);
            deferIdentityPrompt(identityWindow.capture);
            resolveIdentityWindow();
        }
        identityWindow = null;
        dropFlowCapture(capture.token);
        flowStep({ type: 'closed', token: capture.token });
    });
    win.loadFile(IDENTITY_HTML, { query: identityQuery(capture, 'stop') }).catch((err) => {
        console.error(`identity: prompt failed to load: ${String(err)}`);
        try { win.close(); } catch {}
    });
}

// Validates that `token` names the window currently on screen and returns its
// capture, without resolving anything.
function currentCapture(token) {
    if (!identityWindow || identityWindow.capture.token !== token) return null;
    return identityWindow.capture;
}

// Terminal for this capture: resolves the queue/poll bookkeeping, then closes
// the window. Every path that ends this capture's turn — Save, Skip, Cancel —
// goes through this, so exactly one thing ever advances the queue for it.
function finishIdentityWindow() {
    resolveIdentityWindow();
    try { identityWindow.win.close(); } catch {}
}

// The page's chips, as sent: [{ name, personId? }], at most 50 (the server's
// bound, captures.ts identitySchema), names as strings.
function guestsFromPage(raw) {
    return (Array.isArray(raw) ? raw : []).slice(0, 50)
        .filter((g) => g && typeof g.name === 'string')
        .map((g) => (typeof g.personId === 'string' ? { name: g.name, personId: g.personId } : { name: g.name }));
}

// The voice rows' choices, as sent: [{ voiceIndex, name | null }].
function voicesFromPage(raw) {
    return (Array.isArray(raw) ? raw : []).slice(0, 64)
        .filter((v) => v && Number.isInteger(v.voiceIndex) && v.voiceIndex > 0)
        .map((v) => ({ voiceIndex: v.voiceIndex, name: typeof v.name === 'string' && v.name.trim() ? v.name : null }));
}

function registerIdentityIpc() {
    // The member did something in the window (SAA-260 step 5, decision 3): it
    // is no longer an untouched prompt a newer one may send to the tray. The
    // page sends it once, on its first key or click.
    ipcMain.on('identity:touched', (_event, payload) => {
        const capture = currentCapture(payload && payload.token);
        if (capture) flowStep({ type: 'touched', token: capture.token });
    });

    // The page reporting how tall it needs to be. Sized before it is shown, so
    // the prompt never appears at one height and jumps to another.
    ipcMain.on('identity:resize', (_event, payload) => {
        if (!identityWindow || !payload || identityWindow.capture.token !== payload.token) return;
        const height = contentHeightFor(payload.height, identityContentCap(identityWindow.win));
        try {
            identityWindow.win.setContentSize(IDENTITY_WINDOW.width, height);
        } catch (err) {
            console.error(`identity: could not size the prompt: ${String(err)}`);
        }
        console.error(
            `[clipwise-recorder] identity ${identityWindow.capture.stem}: ` +
            `prompt content ${IDENTITY_WINDOW.width}x${height} (page asked for ${payload.height})`);
        identityWindow.reveal();
    });

    // What the page starts from: the saved answer when it reopens one (correct,
    // voices), with any guest or self name holding an @ dropped (answerForPage),
    // the voice names already saved, the cached host name, and whether voice
    // prints are on (the voices part's "Recognize voices…" shows while off).
    ipcMain.handle('identity:init', (_event, payload) => {
        const capture = currentCapture(payload && payload.token);
        if (!capture) return null;
        const mode = identityWindow.mode;
        return {
            mode,
            saved: mode === 'correct' || mode === 'voices' ? answerForPage(readAnswer(OUTDIR, capture.stem)) : null,
            voiceNames: readVoiceNamesAnswer(OUTDIR, capture.stem),
            cachedSelf: readSelfName(),
            printsOn: voicePrintsOn(),
        };
    });

    // The host's name for the footer and the answer (SAA-260 step 1's GET
    // /captures/me). Cached in identity-self.json each time it is read, for a
    // window opened while the server can't be reached. The log says where the
    // name came from, never the name. Anything thrown on the way to the server
    // (the refresh path's sign-out included) counts as no reply: the page gets
    // the cached name, never an error.
    ipcMain.handle('identity:me', async (_event, payload) => {
        const capture = currentCapture(payload && payload.token);
        if (!capture) return null;
        const window = identityWindow;
        const cached = readSelfName();
        const server = signedInServer();
        let me = null;
        if (server) {
            try {
                const reply = await captureServerRequest(server, 'GET', '/captures/me');
                if (reply.status === 200) me = reply.json;
            } catch {
                me = null;
            }
        }
        const name = selfNameFrom(me, cached);
        const source = me && selfNameFrom(me, null) ? 'account' : name ? 'cache' : 'none';
        if (source === 'account') writeSelfName(name);
        if (identityWindow === window) identityWindow.selfName = name;
        console.error(`[clipwise-recorder] identity ${capture.stem}: host name from ${source}`);
        return { displayName: name, source };
    });

    // The field's search (SAA-260 step 1's GET /captures/people). An empty q is
    // the Recent row. searched: false means the server could not answer
    // (signed out, offline, a refused token), and the page tags a typed name
    // "not checked" instead of "new". Anything thrown on the way to the server
    // counts the same. Nothing about the query or the people is logged.
    // Recent's scope (SAA-260 11-07): sent with an empty q only, and only a
    // scope the member picked; a typed search is never scoped, and with no
    // scope picked Recent is unfiltered, as before.
    ipcMain.handle('identity:search', async (_event, payload) => {
        const capture = currentCapture(payload && payload.token);
        if (!capture) return { searched: false, results: [] };
        const q = typeof payload.q === 'string' ? payload.q.slice(0, 256) : '';
        const scope = !q.trim() && (payload.scope === 'work' || payload.scope === 'personal') ? payload.scope : null;
        const server = signedInServer();
        if (!server) return { searched: false, results: [] };
        let reply;
        try {
            reply = await captureServerRequest(server, 'GET', `/captures/people?q=${encodeURIComponent(q)}${scope ? `&scope=${scope}` : ''}`);
        } catch {
            return { searched: false, results: [] };
        }
        if (reply.status !== 200 || !reply.json || !Array.isArray(reply.json.people)) return { searched: false, results: [] };
        const results = reply.json.people
            .filter((p) => p && typeof p.id === 'string' && typeof p.name === 'string')
            .map((p) => ({ id: p.id, name: p.name }));
        return { searched: true, results };
    });

    // The voices part's "Recognize voices…", shown while prints are off (SAA-260
    // 11-07): the tray item's opt-in window, for this window's token only. The
    // identity window is let go from on top, so the opt-in opens in front of it;
    // it stays open behind.
    ipcMain.on('identity:open-voice-prints', (_event, payload) => {
        const capture = currentCapture(payload && payload.token);
        if (!capture) return;
        try { identityWindow.win.setAlwaysOnTop(false); } catch {}
        console.error(`[clipwise-recorder] identity ${capture.stem}: opening Recognize voices from the voices part`);
        openVoicePrintsWindow();
    });

    // Save: the people and the scope, and the voices if their rows were on
    // screen. Never waits for voices (B.5): ones not ready stay pending.
    //   stop, later  the answer is written (and invitee names typed for
    //                addresses, stop only, SAA-221)
    //   correct      a correction of the saved answer is written (SAA-258)
    //   voices       a correction only if a chip or the scope changed; with
    //                no saved answer (the call was skipped), an answer only if
    //                it names anyone or a scope
    // The mic is the saved answer's (carriedMicShared, R6): never set by Save.
    // Rows the member didn't touch are saved as null, which settles the naming
    // (decided 2026-11-01).
    ipcMain.on('identity:submit', (_event, payload) => {
        const capture = currentCapture(payload && payload.token);
        if (!capture) return;
        const mode = identityWindow.mode;
        const guests = guestsFromPage(payload.guests);
        // SAA-170: no default. Only a button actually active counts.
        const scope = payload.scope === 'personal' || payload.scope === 'work' ? payload.scope : null;
        const selfName = identityWindow.selfName !== undefined ? identityWindow.selfName : readSelfName();
        const saved = readAnswer(OUTDIR, capture.stem);
        // The mic as saved (SAA-405 P5 R6): the box is gone, and the page sends
        // nothing for it. A new answer is never shared; a saved true is carried
        // forward, so a correction never names an old shared call's mic lines.
        const micShared = carriedMicShared(saved);
        let writeIdentity = true;
        let corrects;
        if (mode === 'correct' || (mode === 'voices' && saved)) {
            writeIdentity = mode === 'correct' || answerChanged(saved, guests, scope);
            // A correction corrects the answer the server holds, which is not
            // always the one on disk (correctsFor, SAA-258).
            if (writeIdentity) corrects = correctsFor(saved, (readUploadEntry(capture.stem) || {}).identityAcceptedAt || null);
        } else if (mode === 'voices') {
            writeIdentity = guests.length > 0 || scope !== null;
        }
        let wrote = false;

        // Names typed for invitees the calendar could not name (SAA-221): their
        // own file, and only for addresses this window's preview offered. A
        // failure loses those names, not the answer.
        const prefill = calendarPreviews.get(capture.token);
        if (prefill && mode === 'stop') {
            const doc = buildInviteeNamesDoc({
                stem: capture.stem,
                recordingId: capture.recordingId,
                pairs: Array.isArray(payload.inviteeNames) ? payload.inviteeNames : [],
                allowed: prefill.unnamed,
            });
            if (doc.invitees.length > 0) {
                try {
                    console.error(logLines.inviteeNamesLine(capture.stem, doc.invitees.length, writeInviteeNames(OUTDIR, doc)));
                    wrote = true;
                } catch (err) {
                    console.error(logLines.inviteeNamesFailedLine(capture.stem, err));
                }
            }
        }
        if (writeIdentity) {
            try {
                writeIdentityAnswer(capture, { guests, selfName, scope, corrects, micShared });
                wrote = true;
                // Answered now, deferred or not (SAA-197): a marker left from an
                // earlier close no longer describes this capture.
                deleteLaterMarker(OUTDIR, capture.stem);
            } catch (err) {
                // The answer is lost; the capture is not. Say so where it can be
                // read rather than pretending it was written.
                console.error(`identity: could not write the answer for ${capture.stem}: ${String(err)}`);
                notify('identity-not-saved', 'Clipwise: identity not saved',
                    `Who was on ${capture.stem} could not be written — the recording is unidentified.`);
            }
        } else {
            console.error(`[clipwise-recorder] identity ${capture.stem}: people and scope unchanged — no correction sent`);
        }

        // "This is me" (SAA-405 P5 R4): the member's own voice among the room's,
        // chosen with the line saying it can't be changed later. The split is
        // made again with it as the member, and goes with the upload below (a
        // repeat, when the capture was sent already). The page leaves that
        // voice out of the voice rows, so it is never sent as a room name.
        if (Number.isInteger(payload.meVoice) && payload.meVoice > 0) {
            const r = micSplitModule.setMemberFor({ outdir: OUTDIR, stem: capture.stem, voiceIndex: payload.meVoice });
            console.error(logLines.memberSetLine(capture.stem, r));
            if (r.set) wrote = true;
        }

        // The voice rows, when they were on screen. An empty list is never sent
        // by the page; one would write a voice-names file that names nothing.
        const voices = voicesFromPage(payload.voices);
        if (voices.length > 0) {
            const doc = buildVoiceNamesDoc({
                stem: capture.stem,
                recordingId: capture.recordingId,
                voices,
                // A new answered_at every save, so the server applies it; rename
                // when this call's voices were named before (voice-names.ts).
                rename: identityWindow.isRename === true || readVoiceNamesAnswer(OUTDIR, capture.stem) !== null,
            });
            try {
                const finalPath = writeVoiceNamesAnswer(OUTDIR, doc);
                console.error(logLines.voiceNamesLine(capture.stem, doc.voices.length,
                    doc.voices.filter((v) => v.name).length, finalPath));
                wrote = true;
            } catch (err) {
                console.error(`voice-names: could not write the answer for ${capture.stem}: ${String(err)}`);
                notify('voice-names-not-saved', 'Clipwise: voice names not saved',
                    `Naming the voices on ${capture.stem} could not be written.`);
            }
        }

        // The member saved this call themselves (SAA-260 step 5): every name on
        // it is confirmed now, so names that were automatic may enrol. Before
        // the upload, whose reply is what enrols.
        try {
            if (removeVoiceDecision(OUTDIR, capture.stem)) console.error(`[clipwise-recorder] voice prints ${capture.stem}: automatic names confirmed by the member's save`);
        } catch (err) {
            console.error(`[clipwise-recorder] voice prints ${capture.stem}: voice-decision not removed (${err.code || err.name})`);
        }
        // The answer goes with the capture; the server applies it (SAA-227).
        if (wrote) uploadAnswer(capture.stem);
        console.error(`[clipwise-recorder] identity ${capture.stem}: saved (${mode})${wrote ? ', sent with the upload queue' : ', nothing to send'}`);
        finishIdentityWindow();
        renderTray();
    });

    // Skip (stop, later): the recording stays unidentified, as before (SAA-197:
    // nothing written; a marker a previous close left is cleared). Cancel
    // (correct): the saved answer stands. In voices mode it is Later: the voices
    // stay pending.
    ipcMain.on('identity:skip', (_event, payload) => {
        const capture = currentCapture(payload && payload.token);
        if (!capture) return;
        const mode = identityWindow.mode;
        if (mode === 'correct') {
            console.error(`[clipwise-recorder] identity ${capture.stem}: correction cancelled — saved answer kept`);
        } else if (mode === 'voices') {
            console.error(`[clipwise-recorder] identity ${capture.stem}: voice naming left for later`);
        } else {
            console.error(`[clipwise-recorder] identity ${capture.stem}: skipped — recording is unidentified`);
            deleteLaterMarker(OUTDIR, capture.stem);
        }
        finishIdentityWindow();
        renderTray();
    });
}

// --- first-run setup (SAA-198 step 4) and the recording notice (SAA-216) ------
//
// setup.js and consent.js hold the rules; this is the window, the gate's memory
// and the clipboard. The gate itself is at the top of startRecording.
//
// One window, setup.html. Until setup has been finished once it is "Set up
// Clipwise": the notice, the team's address, sign-in and the two audio
// permissions, opening at the first screen not yet done. After that it only
// ever shows the notice, when the notice is not agreed to (a raised version).

// What a gate last turned away: { trigger, at, reason }, trigger null for a
// manual start, reason 'notice' (the recording notice) or 'permissions' (an
// unanswered audio grant, SAA-124). Kept for a while, not forever: a start
// refused long ago is not something agreeing or answering now should quietly
// carry out. One expiry for both, start-gate.js's.
let blockedStart = null;
const { BLOCKED_START_TTL_MS } = startGate;
// { win, token, mode, noticeOnly, override, busy, waiting, error, asking, address }
//   mode       'launch' or 'blocked' (consent.buttonLabel)
//   noticeOnly setup was finished before this window opened
//   override   a screen asked for by name ("Use a different address")
//   busy       the address is being checked
//   waiting    a sign-in is open in the browser
//   asking     'mic' or 'tap' while macOS's prompt is up
let setupWindow = null;
// How long the team's address has to answer.
const TEAM_ADDRESS_TIMEOUT_MS = 10000;
// How long the system audio prompt is waited on before the probe gives up.
const SYSTEM_AUDIO_PROMPT_WAIT_MS = 120000;

function blockedStartFresh() {
    if (blockedStart && Date.now() - blockedStart.at > BLOCKED_START_TTL_MS) blockedStart = null;
    return blockedStart;
}

// The two grants as audiodevs reports them (granted, denied, notDetermined, …),
// for the setup window and setup.settleSetup. Read at launch, whenever the setup
// window comes to the front and after each request; a failed read keeps the
// last answer.
let lastPermissions = { mic: 'notDetermined', tap: 'notDetermined' };
function readPermissions() {
    try {
        const dev = readDevices();
        lastPermissions = { mic: dev.micPerm, tap: dev.tapPerm };
    } catch (err) {
        console.error(`setup: could not read the permissions: ${String(err)}`);
    }
    return lastPermissions;
}

function setupStatus() {
    const server = readCaptureServerUrl();
    return {
        acknowledged: consent.isAcknowledged(SUPPORT_DIR),
        server,
        signedIn: !!(server && captureTokens && captureTokens.server === server),
        mic: lastPermissions.mic,
        tap: lastPermissions.tap,
        teamRole,
        // The voices step (SAA-260 proposal 7): answered in setup, or prints
        // already on and agreed to this build's statement, so it isn't asked.
        voicesAnswered: setup.isVoicesAnswered(SUPPORT_DIR) || voicePrintsOn(),
    };
}

// Finished once, or all four done now (and then recorded as finished).
function setupCompleted() {
    const before = setup.isSetupCompleted(SUPPORT_DIR);
    const now = setup.settleSetup(SUPPORT_DIR, setupStatus());
    if (!before && now) console.error('[clipwise-recorder] setup: all four done — recorded as finished');
    return now;
}

// mode 'permissions' (SAA-124): a start is waiting on an unanswered audio grant,
// so the full window opens at the permissions screen, even when setup was
// finished before; it is drawn as a 'launch' window from there on.
// mode 'reread' (Gate 1): opened from the tray to read the notice again once it
// is agreed to. It is the notice alone, its one button is Close, and nothing it
// does writes an answer. A notice that is not agreed to (a raised version) is
// shown as an ordinary 'launch' instead, so it asks.
function showSetupWindow(mode = 'launch') {
    const forPermissions = mode === 'permissions';
    if (forPermissions) mode = 'launch';
    if (mode === 'reread' && !consent.isAcknowledged(SUPPORT_DIR)) mode = 'launch';
    const noticeOnly = setupCompleted() && !forPermissions;
    if (noticeOnly && mode !== 'reread' && consent.isAcknowledged(SUPPORT_DIR)) return;
    // The notice alone has no permissions screen: replaced by the full window.
    if (forPermissions && setupWindow && setupWindow.noticeOnly) closeSetupWindow();
    // Already open: bring it forward, and if a start has been blocked since it
    // opened by itself, say so on the notice's button.
    if (setupWindow) {
        if (forPermissions) setupWindow.override = 'permissions';
        if (forPermissions && setup.isSetupCompleted(SUPPORT_DIR)) setupWindow.permissionsOnly = true;
        if (mode === 'blocked') setupWindow.mode = 'blocked';
        sendSetupState();
        try {
            setupWindow.win.show();
            app.focus({ steal: true });
        } catch {}
        return;
    }
    const token = randomUUID();
    let win;
    try {
        win = new BrowserWindow({
            useContentSize: true,
            width: 460,
            // Setup's last screen (Use Clipwise in Claude) is the longest; the
            // notice alone keeps its size.
            height: noticeOnly ? 360 : 520,
            show: false,
            resizable: false,
            minimizable: false,
            maximizable: false,
            fullscreenable: false,
            // The notice alone stays on top, as it always has. Setup does not:
            // the browser's sign-in page and macOS's prompts have to come in front.
            alwaysOnTop: noticeOnly,
            title: noticeOnly ? 'Recording notice' : 'Set up Clipwise',
            webPreferences: windowPreferences('setup-preload.js'),
        });
    } catch (err) {
        // Nothing records while the gate is shut, so a window that cannot be
        // drawn has to be said out loud rather than leave a button that does nothing.
        console.error(`setup: could not open the window: ${String(err)}`);
        notify('setup-window-failed', 'Clipwise: could not show the setup window',
            'Recording stays off until the recording notice is agreed to. Try the Clipwise menu bar item.');
        return;
    }
    // permissionsOnly: opened for a blocked start after setup was finished, so it
    // ends once both grants are answered (startGate.permissionsWindowNext).
    setupWindow = { win, token, mode, noticeOnly, override: forPermissions ? 'permissions' : null, busy: false, waiting: false, error: '', asking: null, address: undefined, fileVault: null,
        permissionsOnly: forPermissions && setup.isSetupCompleted(SUPPORT_DIR) };
    // Setup only, not the notice alone. A warning, never a step: read in the
    // background and drawn when it answers.
    if (!noticeOnly) {
        const w = setupWindow;
        filevault.readFileVault().then((state) => {
            console.error(`[clipwise-recorder] setup: filevault ${state}`);
            if (setupWindow !== w) return;
            w.fileVault = state;
            sendSetupState();
        });
    }
    console.error(`[clipwise-recorder] setup: window opened (${noticeOnly ? 'notice only' : `setup, at "${setupView().screen}"`}, as "${mode}")`);
    // Keeps the title set above: setup.html's <title> would replace it.
    win.on('page-title-updated', (e) => e.preventDefault());
    win.once('ready-to-show', () => {
        win.show();
        // An accessory app's window opens behind whatever is in front.
        try { app.focus({ steal: true }); } catch {}
    });
    // Back from System Settings or the browser: what is done may have changed.
    win.on('focus', () => {
        if (!setupWindow || setupWindow.win !== win || setupWindow.noticeOnly) return;
        readPermissions();
        sendSetupState();
        // An answer given in System Settings. Waits while the prompt's child is
        // still running; its exit resumes instead.
        resumePermissionBlockedStart('focus');
    });
    // Closing the window is "Not now": nothing is written, and the gate stays shut
    // if the notice was not agreed to.
    win.once('closed', () => {
        if (setupWindow && setupWindow.win === win) setupWindow = null;
        renderTray();
    });
    win.loadFile(SETUP_HTML, { query: { token } }).catch((err) => {
        console.error(`setup: window failed to load: ${String(err)}`);
        try { win.close(); } catch {}
    });
}

// The notice for the page: the repo copy for the current version (consent.js
// readNotice). The window in mode 'reread' shows the full notice; every other
// mode is the acknowledgement and shows the short one (Gate 1, SAA-280). A file
// that is missing or unreadable is logged, once per window state sent, and
// gives null: the page then shows "The notice couldn't be loaded" with its
// button off, and the acknowledge handler records nothing.
function noticeForPage(mode) {
    const kind = mode === 'reread' ? 'full' : 'ack';
    try {
        return consent.readNotice(consent.STATEMENT_VERSION, consent.NOTICE_DIR, kind);
    } catch (err) {
        console.error(`consent: could not read the recording notice v${consent.STATEMENT_VERSION} (${kind}): ${err.code || err.message}`);
        return null;
    }
}

// What the page draws: the screen, and everything on it.
function setupView() {
    const w = setupWindow;
    const status = setupStatus();
    // With the four done, the voices step until it is answered (SAA-260
    // proposal 7), then the last screen: Use Clipwise in Claude (SAA-198 step 6).
    const screen = w.noticeOnly
        ? 'notice'
        : (w.override || setup.nextScreen(status));
    const host = status.server ? new URL(status.server).host : '';
    return {
        screen,
        stepText: w.noticeOnly ? '' : `Step ${setup.SCREENS.indexOf(screen) + 1} of ${setup.SCREENS.length}`,
        noticeLabel: consent.buttonLabel(w.mode),
        notice: noticeForPage(w.mode),
        // The acknowledgement's "Read the full notice": the full text, which the
        // page shows in place of the short one and back again on its own. It
        // sends nothing for either, so reading it records nothing.
        fullNotice: screen === 'notice' && w.mode !== 'reread' ? noticeForPage('reread') : null,
        // Read again from the tray once agreed: Close only, no "Not now".
        rereading: w.mode === 'reread',
        address: w.address !== undefined ? w.address : host,
        host,
        busy: w.busy,
        waiting: w.waiting,
        error: w.error,
        asking: w.asking,
        mic: status.mic,
        tap: status.tap,
        permissionsSettled: setup.permissionSettled(status.mic) && setup.permissionSettled(status.tap),
        claudeAddress: setup.claudeAddress(status.server),
        // The voices step's text: the statement and the advice above it, read as
        // the Recognize voices window reads them. Null on every other screen.
        voicesStatement: screen === 'voices' ? voicePrintsStatementForPage() : null,
        voicesAdvice: screen === 'voices' ? voicePrintsModule.ADVICE : null,
        // Null until fdesetup has answered, and for the notice alone.
        fileVaultWarning: w.noticeOnly || !w.fileVault ? null : filevault.fileVaultWarning(w.fileVault),
    };
}

function sendSetupState() {
    if (!setupWindow) return;
    try { setupWindow.win.webContents.send('setup:state', setupView()); } catch {}
}

function closeSetupWindow() {
    if (!setupWindow) return;
    const { win } = setupWindow;
    setupWindow = null;
    try { win.close(); } catch {}
}

// Screen 2. The address is kept only once it answers as Clipwise
// (setup.isClipwiseDiscovery); what was typed is logged as the origin it became,
// and the reply only as a verdict and a status.
async function checkTeamAddress(input) {
    const w = setupWindow;
    w.error = '';
    w.address = input;
    const parsed = setup.normalizeTeamAddress(input);
    if (!parsed.ok) {
        w.error = parsed.error;
        sendSetupState();
        return;
    }
    w.busy = true;
    sendSetupState();
    let verdict;
    try {
        const res = await fetch(`${parsed.origin}/.well-known/oauth-protected-resource`, {
            signal: AbortSignal.timeout(TEAM_ADDRESS_TIMEOUT_MS),
            redirect: 'error',
        });
        const body = await res.json().catch(() => null);
        verdict = setup.isClipwiseDiscovery(parsed.origin, res.status, body) ? 'clipwise' : `not Clipwise (${res.status})`;
    } catch (err) {
        verdict = `unreachable (${err.cause?.code || err.name})`;
    }
    console.error(`[clipwise-recorder] setup: team address ${parsed.origin}: ${verdict}`);
    if (setupWindow !== w) return;
    w.busy = false;
    if (verdict === 'clipwise') {
        try {
            writeCaptureServer(parsed.origin);
            w.override = null;
            w.address = undefined;
        } catch (err) {
            console.error(`setup: could not save the address: ${String(err)}`);
            w.error = 'Couldn’t save the address. Try again.';
        }
        renderTray();
    } else if (verdict.startsWith('not Clipwise')) {
        w.error = `${parsed.host} answered, but it isn’t a Clipwise server.`;
    } else {
        w.error = `Couldn’t reach ${parsed.host}. Check the address and your connection.`;
    }
    sendSetupState();
}

// capture-server.json, as readCaptureServerUrl reads it. Atomic, like the others.
function writeCaptureServer(origin) {
    fs.mkdirSync(SUPPORT_DIR, { recursive: true });
    const tmp = `${CAPTURE_SERVER_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ url: origin }) + '\n');
    fs.renameSync(tmp, CAPTURE_SERVER_PATH);
}

// Screen 3's answer, from the sign-in's loopback listener or token exchange.
function setupSignInFinished(ok) {
    if (!setupWindow || !setupWindow.waiting) return;
    setupWindow.waiting = false;
    setupWindow.error = ok ? '' : 'Sign-in didn’t finish. Try again.';
    sendSetupState();
    if (ok) {
        try {
            setupWindow.win.show();
            app.focus({ steal: true });
        } catch {}
    }
}

// Screen 4. macOS's own prompt, asked for while the person is on this screen and
// nothing is recording, so the 9 s start timer never races it (SAA-124).
async function requestPermission(which) {
    const w = setupWindow;
    w.error = '';
    w.asking = which;
    sendSetupState();
    console.error(`[clipwise-recorder] setup: asking for ${which === 'mic' ? 'the microphone' : 'system audio'}`);
    try {
        if (which === 'mic') await systemPreferences.askForMediaAccess('microphone');
        else await promptForSystemAudio();
    } catch (err) {
        console.error(`setup: asking for ${which} failed: ${String(err)}`);
    }
    readPermissions();
    console.error(`[clipwise-recorder] setup: permissions now mic=${lastPermissions.mic} tap=${lastPermissions.tap}`);
    resumePermissionBlockedStart('request');
    if (setupWindow !== w) return;
    w.asking = null;
    sendSetupState();
    // macOS's prompt has closed; an accessory app is not given focus back, so the
    // window would be left behind whatever was in front (SAA-259).
    try { w.win.show(); app.focus({ steal: true }); } catch {}
}

// There is no call that asks for system audio: macOS asks when a process of this
// app first opens a tap. So the bundled systemtap runs until the answer is in
// (at most SYSTEM_AUDIO_PROMPT_WAIT_MS), writing to /dev/null, so nothing it
// hears is kept anywhere. The person is on the setup screen, not on a call.
// prompt-child.js runs it and knows until it has exited; no capture starts
// while it runs (SAA-124), and its exit is one of the places a start waiting on
// the grants is resumed from.
const systemAudioPrompt = createPromptChild();
function promptForSystemAudio() {
    return systemAudioPrompt.run(
        SYSTEMTAP_BIN, [], { ...process.env, SYSTEMTAP_OUT: '/dev/null' },
        () => readPermissions().tap !== 'notDetermined',
        {
            pollMs: 1000,
            waitMs: SYSTEM_AUDIO_PROMPT_WAIT_MS,
            graceMs: KILL_GRACE_MS,
            onExit: () => {
                readPermissions();
                resumePermissionBlockedStart('prompt exit');
            },
        },
    );
}

// "Done": setup is recorded as finished, launch at login gets its default, and
// one notification says the app is ready.
function finishSetup() {
    if (setup.firstIncompleteScreen(setupStatus()) !== null) {
        sendSetupState();
        return;
    }
    try {
        setup.recordSetupCompleted(SUPPORT_DIR);
    } catch (err) {
        console.error(`setup: could not record it as finished: ${String(err)}`);
    }
    console.error('[clipwise-recorder] setup: finished');
    closeSetupWindow();
    applyLoginDefault();
    renderTray();
    notify('setup-finished', 'Clipwise is ready', 'Start a recording from the menu bar.');
}

// After "I understand" has been saved. Whether a capture starts is
// consent.shouldStartAfterAcknowledgement's decision; this carries it out.
function resumeBlockedStart(mode) {
    const blocked = blockedStartFresh();
    // A start waiting on the audio grants is resumePermissionBlockedStart's.
    if (blocked && blocked.reason === 'permissions') return;
    blockedStart = null;
    const holds = (key) => detectActive.has(key);
    if (!consent.shouldStartAfterAcknowledgement(mode, blocked, holds)) {
        // The call that asked for a capture is over: the one thing that must
        // not happen is silence about it.
        if (mode === 'blocked' && blocked && blocked.trigger) {
            notify('blocked-start-call-ended', 'Clipwise: nothing to record',
                'The call that tried to start recording has ended.');
        }
        return;
    }
    // Restores what startRecording consumed when it was turned away, so the
    // capture is attributed to its trigger app exactly as it would have been.
    pendingStartTrigger = blocked.trigger || null;
    startRecording();
}

// The setup window opened for a blocked start, once the grants have been read
// again: kept while one is unanswered; then, if setup was finished before it
// opened, closed, and otherwise sent on to setup's next unfinished screen.
function settlePermissionsWindow() {
    const w = setupWindow;
    if (!w || w.override !== 'permissions') return;
    const next = startGate.permissionsWindowNext(w.permissionsOnly, lastPermissions.mic, lastPermissions.tap);
    if (next === 'stay') return;
    console.error(`[clipwise-recorder] setup: permissions answered — window ${next === 'close' ? 'closed (setup was finished)' : 'goes on with setup'}`);
    if (next === 'close') {
        closeSetupWindow();
        renderTray();
        return;
    }
    w.override = null;
    sendSetupState();
}

// A start the permission gate turned away (SAA-124), after the grants were read
// again: from requestPermission, the setup window's focus, or the system audio
// prompt's exit. Whether it starts is startGate.resumeAfterPermissions's
// decision; never while the prompt's child is running.
function resumePermissionBlockedStart(source) {
    settlePermissionsWindow();
    const blocked = blockedStartFresh();
    const decision = startGate.resumeAfterPermissions(blocked, lastPermissions.mic, lastPermissions.tap,
        (key) => detectActive.has(key), { promptRunning: systemAudioPrompt.running() });
    if (decision === 'none') return;
    if (decision === 'wait') {
        if (systemAudioPrompt.running()) console.error(`[clipwise-recorder] permissions: blocked start waits for the prompt's child (${source})`);
        return;
    }
    blockedStart = null;
    // The tray's "Allow audio access…" goes with it (SAA-259).
    renderTray();
    console.error(`[clipwise-recorder] permissions: blocked start — ${decision} (${source})`);
    if (decision === 'drop-denied') {
        const denied = deniedServices({ micPerm: lastPermissions.mic, tapPerm: lastPermissions.tap });
        permissionIssue = { denied, blocked: true, note: deniedNote(denied) };
        renderTray();
        notifyDenied('permissions-denied-dropped', denied);
        return;
    }
    if (decision === 'call-ended') {
        notify('permissions-blocked-call-ended', 'Clipwise: nothing to record',
            'The call that tried to start recording has ended.');
        return;
    }
    // As resumeBlockedStart: the capture is attributed to its trigger app exactly
    // as it would have been, and startRecording reads the grants again.
    pendingStartTrigger = blocked.trigger || null;
    startRecording();
}

function registerSetupIpc() {
    const fromWindow = (payload) => !!setupWindow && !!payload && payload.token === setupWindow.token;
    ipcMain.on('setup:ready', (_event, payload) => {
        if (fromWindow(payload)) sendSetupState();
    });
    ipcMain.on('setup:acknowledge', (_event, payload) => {
        if (!fromWindow(payload)) return;
        // A notice that could not be read can't be agreed to, whatever the page
        // sent: its button is off, and nothing is written here either. The text
        // checked is the one the window showed: the short one (Gate 1, SAA-280).
        if (!consent.noticeAgreeable(noticeForPage(setupWindow.mode))) {
            console.error('[clipwise-recorder] consent: "I understand" refused: the recording notice could not be loaded');
            sendSetupState();
            return;
        }
        try {
            consent.recordAcknowledgement(SUPPORT_DIR);
        } catch (err) {
            // Not saved means not agreed to, as far as the gate is concerned. Say
            // so, and give the person their button back.
            console.error(`consent: could not save the acknowledgement: ${String(err)}`);
            notify('notice-not-saved', 'Clipwise: could not save your answer',
                'Nothing was recorded. Try again.');
            sendSetupState();
            return;
        }
        const mode = setupWindow.mode;
        console.error(`[clipwise-recorder] consent: recording notice agreed to (opened as "${mode}")`);
        // On the server at once when signed in; otherwise at sign-in, and the
        // next capture carries it regardless.
        void reportNoticeToServer('acknowledged');
        if (setupWindow.noticeOnly) closeSetupWindow();
        else {
            setupWindow.mode = 'launch';
            sendSetupState();
        }
        renderTray();
        resumeBlockedStart(mode);
    });
    ipcMain.on('setup:later', (_event, payload) => {
        if (!fromWindow(payload)) return;
        const screen = setupView().screen;
        console.error(setupWindow.mode === 'reread'
            ? '[clipwise-recorder] consent: recording notice reread, closed'
            : screen === 'notice'
                ? '[clipwise-recorder] consent: "Not now" — gate stays shut'
                : `[clipwise-recorder] setup: "Not now" at "${screen}"`);
        closeSetupWindow();
        renderTray();
    });
    // The voices step (SAA-260 proposal 7). Both answers are recorded as
    // answered, and the window moves on to Use Clipwise in Claude. "Not now"
    // turns nothing on. "Turn on" does what the Recognize voices window's does,
    // with the version this window showed. Closing the window answers nothing.
    ipcMain.on('setup:voices', (_event, payload) => {
        if (!fromWindow(payload) || setupView().screen !== 'voices') return;
        const w = setupWindow;
        if (payload.answer === 'later') {
            try {
                setup.recordVoicesAnswered(SUPPORT_DIR);
            } catch (err) {
                console.error(`setup: could not save the voices answer: ${String(err)}`);
                w.error = 'Couldn’t save your answer. Try again.';
                sendSetupState();
                return;
            }
            console.error('[clipwise-recorder] setup: voices "Not now"');
            w.error = '';
            sendSetupState();
            return;
        }
        if (payload.answer !== 'on') return;
        if (!voicePrintsModule.statementAgreeable(voicePrintsStatementForPage()) || payload.statementVersion !== voicePrintsModule.STATEMENT_VERSION) {
            console.error('[clipwise-recorder] voice prints: not turned on from setup (the statement could not be loaded, or was not this build\'s)');
            sendSetupState();
            return;
        }
        if (!safeStorage.isEncryptionAvailable()) {
            w.error = 'This Mac can’t encrypt the prints right now, so none will be kept.';
            sendSetupState();
            return;
        }
        try {
            voicePrints().enable(payload.statementVersion);
        } catch (err) {
            console.error(`[clipwise-recorder] voice prints: not turned on from setup (${err.code || err.name})`);
            w.error = 'Couldn’t turn it on. Try again, or choose Not now.';
            sendSetupState();
            return;
        }
        console.error(`[clipwise-recorder] voice prints: turned on (statement ${payload.statementVersion}, from setup)`);
        // Already counted as answered by voicePrintsOn; written so it stays
        // answered if prints are turned off later.
        try { setup.recordVoicesAnswered(SUPPORT_DIR); } catch (err) {
            console.error(`setup: could not save the voices answer: ${String(err)}`);
        }
        w.error = '';
        sendVoicePrintsData();
        sendSetupState();
    });
    ipcMain.on('setup:address', (_event, payload) => {
        if (!fromWindow(payload) || setupWindow.busy) return;
        checkTeamAddress(String(payload.address || ''));
    });
    ipcMain.on('setup:change-address', (_event, payload) => {
        if (!fromWindow(payload)) return;
        Object.assign(setupWindow, { override: 'address', address: undefined, error: '', waiting: false });
        sendSetupState();
    });
    ipcMain.on('setup:signin', (_event, payload) => {
        if (!fromWindow(payload)) return;
        if (!readCaptureServerUrl()) {
            setupWindow.override = 'address';
            sendSetupState();
            return;
        }
        Object.assign(setupWindow, { error: '', waiting: true });
        signInToCaptureServer();
        sendSetupState();
    });
    ipcMain.on('setup:permission-request', (_event, payload) => {
        // Never before the notice is agreed to: the system audio prompt runs a tap.
        if (!fromWindow(payload) || setupWindow.asking || !consent.isAcknowledged(SUPPORT_DIR)) return;
        if (payload.which === 'mic' || payload.which === 'tap') requestPermission(payload.which);
    });
    ipcMain.on('setup:permission-settings', (_event, payload) => {
        if (!fromWindow(payload)) return;
        const pane = SETTINGS_PANE[payload.which === 'mic' ? 'Microphone' : 'System Audio'];
        if (!pane) return;
        console.error(`[clipwise-recorder] setup: opening System Settings for ${payload.which}`);
        shell.openExternal(pane);
    });
    ipcMain.on('setup:filevault-settings', (_event, payload) => {
        if (!fromWindow(payload)) return;
        console.error('[clipwise-recorder] setup: opening System Settings for FileVault');
        shell.openExternal(filevault.SETTINGS_PANE);
    });
    ipcMain.on('setup:done', (_event, payload) => {
        if (fromWindow(payload)) finishSetup();
    });
    // The last screen's Copy: the team's Claude address, to paste into Claude's
    // custom connector. Nothing checks the connection.
    ipcMain.on('setup:copy-claude-address', (_event, payload) => {
        if (!fromWindow(payload)) return;
        const address = setup.claudeAddress(readCaptureServerUrl());
        if (!address) return;
        clipboard.writeText(address);
        console.error('[clipwise-recorder] setup: Claude address copied to the clipboard');
    });
}

// --- launch at login and the move to Applications (SAA-198 step 4) ----------

function openAtLogin() {
    try { return !!app.getLoginItemSettings().openAtLogin; } catch { return false; }
}

// The tray's "Open at login". Once the person has chosen either way, the
// default is never applied over it (login-item.json).
function setOpenAtLogin(on) {
    try {
        app.setLoginItemSettings({ openAtLogin: !!on });
    } catch (err) {
        console.error(`login item: could not change it: ${String(err)}`);
    }
    try { setup.recordLoginDefaultApplied(SUPPORT_DIR); } catch {}
    console.error(`[clipwise-recorder] login item: ${on ? 'on' : 'off'} (tray)`);
    renderTray();
}

// On by default (Jon's call 6): once, the first time this app runs from
// Applications with setup finished (setup.shouldApplyLoginDefault).
function applyLoginDefault() {
    const decision = {
        inApplications: app.isInApplicationsFolder(),
        setupCompleted: setupCompleted(),
        defaultApplied: setup.loginDefaultApplied(SUPPORT_DIR),
    };
    if (!setup.shouldApplyLoginDefault(decision)) return;
    try {
        app.setLoginItemSettings({ openAtLogin: true });
        setup.recordLoginDefaultApplied(SUPPORT_DIR);
        console.error('[clipwise-recorder] login item: on by default (first run from Applications with setup finished)');
    } catch (err) {
        console.error(`login item: could not turn it on: ${String(err)}`);
    }
}

// The copy an install puts in Applications, read only when this app runs from
// somewhere else (offerMoveToApplications). Its path rather than this app's own,
// which outside Applications is by definition another bundle.
const INSTALLED_APP = '/Applications/Clipwise.app';
function readInstalledBuildInfo() {
    const file = path.join(INSTALLED_APP, 'Contents', 'Resources', 'app', 'build-info.json');
    try {
        const info = JSON.parse(fs.readFileSync(file, 'utf8'));
        console.error(`[clipwise-recorder] move: installed app read from ${file} — built ${info.built_at} commit ${info.commit}`);
        return info;
    } catch (err) {
        console.error(`[clipwise-recorder] move: installed app not read from ${file} — ${err.code || err.name}`);
        return null;
    }
}

// Run from anywhere but Applications (straight from the .dmg, or translocated),
// the built app offers to move itself there and relaunch, since launch at login
// needs a path that stays put. Not when the installed copy is this build or a
// newer one (setup.shouldOfferMove): the move would replace it. Resolves true
// when the move has started and this process is about to quit, so nothing else
// should start.
async function offerMoveToApplications() {
    const bundled = !!BUILD_INFO;
    const inApplications = app.isInApplicationsFolder();
    if (!bundled || inApplications) return false;
    const installed = readInstalledBuildInfo();
    if (!setup.shouldOfferMove({ bundled, inApplications, running: BUILD_INFO, installed })) {
        console.error('[clipwise-recorder] move: not offered — the installed app is this build or newer');
        return false;
    }
    console.error(`[clipwise-recorder] move: running from ${app.getPath('exe')}, not Applications — offering to move`);
    try { app.focus({ steal: true }); } catch {}
    const { response } = await dialog.showMessageBox({
        type: 'question',
        buttons: ['Move and relaunch', 'Not now'],
        defaultId: 0,
        cancelId: 1,
        message: 'Move Clipwise to Applications?',
        detail: 'Clipwise needs to run from your Applications folder to start when you log in.',
    });
    if (response !== 0) {
        console.error('[clipwise-recorder] move: "Not now"');
        return false;
    }
    try {
        if (app.moveToApplicationsFolder()) {
            console.error('[clipwise-recorder] move: moved to Applications, relaunching');
            return true;
        }
        console.error('[clipwise-recorder] move: not moved');
    } catch (err) {
        console.error(`move: failed: ${String(err)}`);
        notify('move-to-applications-failed', 'Clipwise: could not move to Applications', 'Drag Clipwise into your Applications folder instead.');
    }
    return false;
}

function copyRecordingNotice() {
    clipboard.writeText(consent.NOTICE_LINE);
    console.error('[clipwise-recorder] consent: recording notice copied to the clipboard');
    notify('notice-copied', 'Recording notice copied', 'Paste it into the meeting chat.');
}

// --- lifecycle ------------------------------------------------------------

function startRecording() {
    // Consumed before the guard, not after: a trigger describes the start
    // attempt being made now. Leaving it set when this returns early would
    // label some later manual start with an application that had nothing to
    // do with it.
    const trigger = pendingStartTrigger;
    pendingStartTrigger = null;
    // SAA-170: computed once, here, from whichever app (if any) triggered
    // this specific start — never re-derived later from a stale global, for
    // the same reason `trigger` itself is consumed immediately above.
    const inferredScope = trigger ? scopeForDetectedKey(trigger.key) : null;
    if (state !== 'stopped' || session) return;
    // SAA-216: nothing records until the person has agreed to the recording
    // notice. Every way of starting a capture comes through here, so this is the
    // only place the gate needs to be. What was turned away is remembered so
    // that agreeing can start it (resumeBlockedStart).
    if (!consent.isAcknowledged(SUPPORT_DIR)) {
        blockedStart = { trigger, at: Date.now(), reason: 'notice' };
        console.error(`[clipwise-recorder] consent: start blocked until the recording notice is agreed to `
            + `(${trigger ? `triggered by ${trigger.key}` : 'manual start'})`);
        showSetupWindow('blocked');
        // A capture an app asked for would otherwise just not happen, silently.
        if (trigger) {
            notify('notice-start-blocked', 'Clipwise: agree to the recording notice',
                'Recording starts when you do, if the call is still going.');
        }
        return;
    }
    fs.mkdirSync(OUTDIR, { recursive: true });
    const stamp = utcStamp();
    const startedAt = new Date().toISOString();
    const paths = {
        tap:      path.join(OUTDIR, `system-${stamp}.f32le.pcm`),
        tapLog:   path.join(OUTDIR, `systemtap-${stamp}.log`),
        mic:      path.join(OUTDIR, `mic-${stamp}.wav`),
        micLog:   path.join(OUTDIR, `mic-${stamp}.log`),
        pollLog:  path.join(OUTDIR, `poller-${stamp}.log`),
        manifest: path.join(OUTDIR, `manifest-${stamp}.json`),
    };
    let dev, manifest;
    try {
        dev = readDevices();
    } catch (err) {
        console.error(String(err));
        notify('start-no-devices', 'Clipwise: capture not started',
            'Could not read the audio devices — see the recorder log.');
        return;
    }

    // Any denied grant refuses the capture.
    //
    // The earlier policy started anyway on one denial, reasoning that half a
    // conversation beats none. A denied microphone cannot produce a half:
    // avfoundation refuses the device outright — "Failed to create AV capture
    // input device" — so no mic file is ever created, the start gate never
    // sees both tracks grow, and the capture is torn down at the timeout
    // having discarded the real system audio it did capture. Measured: 8.9s,
    // 99.3% nonzero, thrown away while the tray said the capture never
    // started. Making that half reachable means changing the start gate, the
    // timeout, the child-death teardown and the transcribe step, for a
    // one-sided track of low standalone value.
    //
    // Start is always a manual click, so someone is present to act: one toggle
    // buys a whole recording rather than half of one. This is only about
    // START — a track dying mid-capture is a different case, and the
    // classifier's keep-with-flag path still exists for it.
    //
    // startGate.permissionGate decides (SAA-124): refuse on a denial, as above;
    // wait for a grant nobody has answered; and start without the gate when the
    // system audio grant cannot be read at all.
    const gate = startGate.permissionGate(dev.micPerm, dev.tapPerm);
    if (gate === 'refuse') {
        const denied = deniedServices(dev);
        permissionIssue = { denied, blocked: true, note: deniedNote(denied) };
        renderTray();
        console.error(`start refused: denied permissions: ${denied.join(', ')}`);
        notifyDenied('start-permission-denied', denied);
        return;
    }
    // Unanswered: nothing is started, so the 9 s start timeout cannot run while
    // macOS's prompt is up. Setup opens at the permissions screen, and answering
    // there starts this capture (resumePermissionBlockedStart).
    if (gate === 'block') {
        blockedStart = { trigger, at: Date.now(), reason: 'permissions' };
        console.error(`[clipwise-recorder] start blocked until the audio permissions are answered `
            + `(mic_perm=${dev.micPerm} tap_perm=${dev.tapPerm}, ${trigger ? `triggered by ${trigger.key}` : 'manual start'})`);
        showSetupWindow('permissions');
        renderTray();
        // A capture an app asked for would otherwise just not happen, silently.
        // A click on it brings the setup window forward at permissions (SAA-259).
        if (trigger) {
            notify('permissions-start-blocked', 'Clipwise: allow audio access',
                'Recording starts when you answer, if the call is still going.',
                () => showSetupWindow('permissions'));
        }
        return;
    }
    // A private API that vanished must never stop every capture: today's path,
    // with the start timeout's blocked-in-setup detection, and a line saying so.
    if (gate === 'fallback') {
        console.error(`start: system audio permission unreadable (tap_perm=${dev.tapPerm}) — starting without the permission gate`);
    }
    permissionIssue = null;

    try {
        manifest = buildManifest(stamp, startedAt, dev, paths, trigger);
        // Written before the children spawn, so no audio file can exist
        // without one. OUTDIR was just created, so a failure here means the
        // directory is unwritable and the capture would have been lost
        // anyway — refusing is honest, and leaves nothing half-formed.
        fs.writeFileSync(paths.manifest, JSON.stringify(manifest, null, 2) + '\n');
    } catch (err) {
        console.error(String(err));
        notify('start-no-manifest', 'Clipwise: capture not started',
            'Could not write the capture manifest — see the recorder log.');
        return;
    }
    const tapProc = spawnChild(
        SYSTEMTAP_BIN, [],
        { ...process.env, SYSTEMTAP_OUT: paths.tap },
        paths.tapLog,
    );
    // miccap, not ffmpeg (SAA-106). ffmpeg's avfoundation input delivered a
    // rate-independent ~42,000 samples/s ceiling, losing 10.7–12.0% of every
    // built-in-mic capture and silently compressing the mic timeline against
    // the tap. miccap reads the default input device off the Core Audio HAL
    // directly — same API family as systemtap — and measured +0.029% over 60 s
    // against ffmpeg's +11.72% on the same test.
    //
    // It takes the device from kAudioHardwarePropertyDefaultInputDevice itself
    // rather than being handed a name, so dev.inName is no longer passed. The
    // two can only disagree if the default input changes between readDevices()
    // and the spawn, which the poller already watches for.
    const micProc = spawnChild(
        MICCAP_BIN, [paths.mic],
        process.env,
        paths.micLog,
    );
    const pollProc = spawnChild(
        AUDIODEVS_BIN, ['--poll'],
        process.env,
        paths.pollLog,
    );
    session = {
        tap: tapProc, mic: micProc, poller: pollProc,
        paths,
        stem: stamp,
        recordingId: manifest.recording_id,
        // Which application's microphone use started this, or null when a
        // person did. Read by the 'recording started' notification (.name)
        // and, at stop, carried onto the identity prompt (SAA-170).
        trigger,
        inferredScope,
        // Wall clock at spawn, for the elapsed figure the stop notification
        // reports. Separate from the manifest's started_at, which is an ISO
        // string for consumers downstream.
        startedAtMs: Date.now(),
        perms: { mic: dev.micPerm, tap: dev.tapPerm },
        // Set once both tracks have produced bytes. A capture that never got
        // there has nothing worth transcribing, so it does not trigger the
        // pipeline — see stopRecording.
        reachedRecording: false,
        growth: { tap: { size: 0, ts: 0 }, mic: { size: 0, ts: 0 } },
        timers: {},
    };
    // Per-capture would-stop tracker and its autostop-<stem>.log (SAA-184).
    // Logging only.
    session.autostop = autostopBegin(stamp, trigger);
    session.silence = silenceBegin(session);
    // Only capture-child exits drive state. Poller death is not fatal.
    tapProc.once('exit', () => onCaptureChildExit('tap'));
    micProc.once('exit', () => onCaptureChildExit('mic'));
    session.timers.starting = setTimeout(onStartingTimeout, STARTING_TIMEOUT_MS);
    session.timers.poll = setInterval(pollTick, POLL_INTERVAL_MS);
    setState('starting');
}

function onCaptureChildExit(which) {
    if (state === 'stopped' || teardownInFlight) return;
    // Record the unexpected exit in the child's own log — otherwise the
    // teardown that follows leaves no trace of who died.
    if (session) {
        const proc    = which === 'tap' ? session.tap    : session.mic;
        const logPath = which === 'tap' ? session.paths.tapLog : session.paths.micLog;
        const line = `[clipwise-recorder] ${new Date().toISOString()} ` +
                     `recording_id=${session.recordingId} ` +
                     `child=${which} exited unexpectedly ` +
                     `code=${proc.exitCode} signal=${proc.signalCode}\n`;
        try { fs.appendFileSync(logPath, line); } catch {}
    }
    stopRecording('child_exit');
}

// A capture that never produced a byte on both tracks. SAA-90 already catches
// and tears this down; all that is added here is saying why it probably
// happened. A tap blocked inside Core Audio setup waiting on an unanswered
// prompt looks exactly like this, and the permission state read at start is
// the evidence that distinguishes it from a plain failure to start.
function onStartingTimeout() {
    if (state !== 'starting') return;
    const perms = session ? session.perms : null;
    const pending = perms
        ? ['mic', 'tap'].filter(k => perms[k] === 'notDetermined')
        : [];
    const why = pending.length
        ? `a permission prompt may be waiting (${pending.map(k => `${k}_perm=notDetermined`).join(' ')})`
        : 'no bytes on either track before the deadline';
    if (session) {
        const line = `[clipwise-recorder] ${new Date().toISOString()} ` +
                     `capture never started — ${why}\n`;
        try { fs.appendFileSync(session.paths.tapLog, line); } catch {}
    }
    if (pending.length) {
        permissionIssue = {
            denied: [],
            blocked: false,
            note: 'Capture never started — a permission prompt may be waiting',
        };
    }
    stopRecording('start_timeout');
}

function pollTick() {
    if (!session) return;
    const now = Date.now();
    const s = session;
    const tapSize = fileSize(s.paths.tap);
    const micSize = fileSize(s.paths.mic);
    if (tapSize > s.growth.tap.size) s.growth.tap = { size: tapSize, ts: now };
    if (micSize > s.growth.mic.size) s.growth.mic = { size: micSize, ts: now };

    if (state === 'starting') {
        if (s.growth.tap.size > 0 && s.growth.mic.size > 0) {
            clearTimeout(s.timers.starting);
            s.reachedRecording = true;
            setState('recording');
        }
    } else if (state === 'recording' || state === 'stalled') {
        const tapStale = (now - s.growth.tap.ts) > TAP_STALE_MS;
        const micStale = (now - s.growth.mic.ts) > MIC_STALE_MS;
        const isStalled = tapStale || micStale;
        if (state === 'recording' && isStalled)      setState('stalled');
        else if (state === 'stalled' && !isStalled)  setState('recording');
        // Only while both tracks are writing: a stalled capture has its own
        // notification, and its audio time is not trustworthy.
        if (state === 'recording') silenceTick(s, tapSize);
    }
}

function teardown(cb) {
    if (!session) { if (cb) cb(); return; }
    teardownInFlight = true;
    const s = session;
    session = null;
    if (s.timers.poll) clearInterval(s.timers.poll);
    if (s.timers.starting) clearTimeout(s.timers.starting);
    const kids = [s.tap, s.mic, s.poller].filter(Boolean);
    for (const k of kids) {
        try { k.kill('SIGINT'); } catch {}
    }
    setTimeout(() => {
        for (const k of kids) {
            if (k.exitCode === null && k.signalCode === null) {
                try { k.kill('SIGKILL'); } catch {}
            }
        }
        // After the children are gone and before the callback, which is what
        // starts the pipeline — the pipeline keys off the manifest, so the
        // manifest has to be true by the time it reads it.
        finalizeMicFormat(s.paths);
        finalizeTapFormat(s.paths);
        teardownInFlight = false;
        if (cb) cb();
    }, KILL_GRACE_MS);
}

// `cause` is what stopped it, recorded on the capture's autostop block:
// 'manual' (the tray), 'auto' (the trigger app released the mic and stayed
// gone, SAA-184), 'silence-reminder' (Stop on the "Still recording?"
// notification), 'child_exit', 'start_timeout'.
function stopRecording(cause) {
    if (state === 'stopped') return;
    const stopCause = typeof cause === 'string' ? cause : 'manual';
    // Read by notifyStateChange, which runs inside setState('stopped') below.
    if (session) session.stopCause = stopCause;
    autostopFinish(session, stopCause);
    // Tray flips to Stopped up to KILL_GRACE_MS before children actually
    // exit. Accepted: Stop is user-initiated and nobody is watching the
    // gap. Record the gap here so it isn't rediscovered as a bug later.
    const capture = session && session.reachedRecording
        ? {
            stem: session.stem,
            recordingId: session.recordingId,
            inferredScope: session.inferredScope,
            // True only for an auto-stop: the identity window then opens
            // without taking focus or sitting on top (see showStopWindow).
            auto: stopCause === 'auto',
            // SAA-187: computed here, where startedAtMs already lives for the
            // stop notification, and carried through to the identity prompt
            // rather than having the page re-derive it — the page has no
            // access to session state and answering late must not change
            // what a capture's own duration was.
            durationMs: session.startedAtMs ? Date.now() - session.startedAtMs : null,
          }
        : null;
    const stem = capture ? capture.stem : null;
    setState('stopped');
    // The pipeline starts from teardown's completion callback, never from
    // this click. miccap patches the WAV header when it handles SIGINT, so a
    // transcribe kicked off before it exits reads a file whose RIFF and data
    // sizes are still zero — and teardown is also where the manifest gets its
    // mic format, which the pipeline reads.
    //
    // The identity prompt goes last, after the audio is finalised and the
    // pipeline is already running. Everything a capture needs has happened by
    // the time the question is asked, which is what makes the answer optional.
    teardown(() => {
        startPipeline(stem);
        promptForIdentity(capture);
    });
}

// The application menu, which shows while one of Clipwise's windows is in front.
// Electron's default has Quit (Cmd+Q) as role 'quit', which calls app.quit() and
// skips both the question and quitApp: on 2026-10-28 Cmd+Q from Recent meetings
// quit with no dialog and no quit: line. This is that default with Quit sent
// through confirmQuit. Edit stays, for paste into setup's team address.
function installAppMenu() {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
        { label: app.name, submenu: [
            { label: 'About Clipwise', click: showAbout },
            { type: 'separator' },
            { role: 'services' },
            { type: 'separator' },
            { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' },
            { type: 'separator' },
            { label: 'Quit Clipwise…', accelerator: 'Command+Q', click: confirmQuit },
        ] },
        { role: 'fileMenu' },
        { role: 'editMenu' },
        { role: 'viewMenu' },
        { role: 'windowMenu' },
    ]));
}

// The tray's Quit… and Cmd+Q (installAppMenu) ask first: a quit stops all
// recording until Clipwise is opened again, and nothing else says so. While a
// capture is starting or running the message says so. Only those two come
// through here; a logout or restart still quits through Electron's own quit
// events and never comes through here, though macOS refuses that quit while
// this dialog is open (errn -128, live check 2026-10-28).
//
// The tray's Restart to update comes through here too while a capture is on
// (restartToUpdate, SAA-253), with opts.install: the same question, worded as a
// restart, and a yes installs the downloaded update as the app quits. A menu
// click passes its menu item as opts, which has no install.
let quitConfirmOpen = false;
async function confirmQuit(opts = {}) {
    if (quitConfirmOpen) return;
    quitConfirmOpen = true;
    const install = !!opts.install && !!updateReady;
    // starting: the capture children are up but no track has written yet, so a
    // quit now hands nothing to the pipeline (quitApp passes it no stem).
    const phase = state === 'stopped' ? 'stopped' : state === 'starting' ? 'starting' : 'capture';
    const quitTexts = {
        stopped:  { message: "Clipwise won't record meetings until you open it again", detail: '' },
        starting: { message: 'Clipwise is about to record this call',
                    detail: "Quitting now stops it before anything is recorded, so nothing from this call is processed. Clipwise won't record meetings until you open it again." },
        capture:  { message: 'Clipwise is recording this call',
                    detail: "Quitting stops the recording now. What's been recorded so far is still processed. Clipwise won't record meetings until you open it again." },
    };
    const restartTexts = {
        stopped:  { message: 'Clipwise restarts to update', detail: 'Clipwise opens again once it has updated.' },
        starting: { message: 'Clipwise is about to record this call',
                    detail: 'Restarting now stops it before anything is recorded, so nothing from this call is processed. Clipwise opens again once it has updated.' },
        capture:  { message: 'Clipwise is recording this call',
                    detail: "Restarting stops the recording now. What's been recorded so far is still processed. Clipwise opens again once it has updated." },
    };
    const text = (install ? restartTexts : quitTexts)[phase];
    try { app.focus({ steal: true }); } catch {}
    let response;
    try {
        ({ response } = await dialog.showMessageBox({
            type: 'warning', buttons: [install ? 'Restart' : 'Quit', 'Cancel'], defaultId: 1, cancelId: 1,
            message: text.message, detail: text.detail,
        }));
    } finally {
        // A failed dialog must not leave Quit… doing nothing until a relaunch.
        quitConfirmOpen = false;
    }
    const during = { stopped: '', starting: ' (while starting)', capture: ' (during a capture)' }[phase];
    console.error(`[clipwise-recorder] quit: ${response === 0 ? 'confirmed' : 'cancelled'}${during}${install ? ' to update' : ''}`);
    if (response === 0) quitApp({ install });
}

// opts.install (SAA-253): install the downloaded update as the app quits, and
// relaunch on it. Only from a Restart answered yes, or from applyUpdateNow once
// the idle gate has passed. Any other quit exits; Squirrel still installs a
// downloaded update on that exit, without relaunching.
function quitApp(opts = {}) {
    // A capture that already happened should still become moments, so quitting
    // mid-recording hands off rather than discards. The child is detached, so
    // it outlives this process.
    //
    // No identity prompt on this path: the window would be destroyed with the
    // process before anyone could type into it, and holding the quit open
    // until it was answered would make the prompt something a person has to
    // get past. That capture is unidentified — the same outcome as dismissing
    // the prompt, and correctable the same way.
    isQuitting = true;
    autostopFinish(session, 'quit');
    stopDetector();
    const stem = session && session.reachedRecording ? session.stem : null;
    if (state !== 'stopped') setState('stopped');
    teardown(() => {
        startPipeline(stem);
        // After the handoff, so a capture stopped by Restart is still handed
        // on. The pipeline is detached and runs from this bundle, which the
        // install replaces under it; whether it or the relaunch's recovery
        // finishes the capture is what the Restart-mid-capture run reads.
        if (opts.install && updateReady) {
            updateLog(`installing ${updateReady} and relaunching`);
            try {
                autoUpdater.quitAndInstall();
                return;
            } catch (err) {
                updateLog(`install failed — ${err.message}; quitting instead`);
            }
        }
        app.exit(0);
    });
}

// --- launch sweep (SAA-152) -------------------------------------------------
//
// Parent-death detection in systemtap/miccap/micwatch/audiodevs only protects
// a stray created after that fix ships. Anything orphaned earlier — or by a
// binary built before the fix — is still sitting on disk at the next launch,
// so this finds and ends those too. audiodevs was not one of the three named
// when this issue was written — the three were only the ones observed, and
// the scope is "ending the recorder ends its children," which audiodevs is
// one of (spawned as the --poll stall detector alongside tap/mic — see
// startRecording) and orphans exactly the same way, confirmed 2026-09-24.
//
// Two paths per binary, dev checkout and packaged bundle, because a stray can
// predate a layout switch as easily as a rebuild — RECORDER_DIR/BUNDLED_BIN
// are both already computed above regardless of which layout this instance
// is running under.
//
// PPID 1 is the whole safety property: a child of a currently running
// recorder has that recorder's own live pid as its parent, never 1, so this
// can never reach into a running instance's own children. It runs before
// anything below spawns its own children, so there is no race with those
// either.
const STRAY_BIN_PATHS = new Set([
    path.join(RECORDER_DIR, 'systemtap', '.build', 'release', 'systemtap'),
    path.join(BUNDLED_BIN, 'systemtap'),
    path.join(RECORDER_DIR, 'miccap', '.build', 'release', 'miccap'),
    path.join(BUNDLED_BIN, 'miccap'),
    path.join(RECORDER_DIR, 'micwatch'),
    path.join(BUNDLED_BIN, 'micwatch'),
    path.join(RECORDER_DIR, 'audiodevs'),
    path.join(BUNDLED_BIN, 'audiodevs'),
]);

function sweepStrayChildren() {
    let out;
    try {
        out = execFileSync('ps', ['-A', '-ww', '-o', 'pid=,ppid=,args='], { encoding: 'utf8' });
    } catch (err) {
        console.error(`launch sweep: ps failed: ${String(err)}`);
        return;
    }
    for (const line of out.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const m = trimmed.match(/^(\d+)\s+(\d+)\s+(.*)$/);
        if (!m) continue;
        const pid = Number(m[1]);
        const ppid = Number(m[2]);
        if (ppid !== 1) continue;
        const exe = m[3].split(' ')[0];
        if (!STRAY_BIN_PATHS.has(exe)) continue;
        console.error(`launch sweep: killing stray pid=${pid} ppid=${ppid} exe=${exe}`);
        try { process.kill(pid, 'SIGKILL'); } catch (err) {
            console.error(`launch sweep: kill ${pid} failed: ${String(err)}`);
        }
    }
}

// --- auto-update (SAA-253) ------------------------------------------------
//
// Squirrel.Mac, through Electron's autoUpdater, against update.electronjs.org,
// which serves the newest GitHub Release of looprite/clipwise whose zip is
// newer than this build's version. Only a built app in Applications that this
// account can replace asks (setup.updateBlocker); anything else logs why not.
//
// Checks run only while idle (update-gate.js), every 4 hours, and a check
// that comes due while busy waits for the minute tick to find it idle. Once a
// download has landed it is applied at the first idle moment: when the
// download lands, after each upload drain, and on the minute tick. The tray
// then offers Restart to update; during a capture that asks first, and
// otherwise it is one more try through the same gate.
const UPDATE_FEED_BASE = 'https://update.electronjs.org/looprite/clipwise/darwin-arm64';
const UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
const UPDATE_TICK_MS = 60 * 1000;

// The downloaded release's name, once Squirrel has it staged; null before.
let updateReady = null;
let updateChecking = false;
let updateCheckDue = false;
let updateLastCheckAt = 0;
// The last deferral logged, so a busy minute tick logs a reason once.
let updateDeferredReason = null;

function updateLog(msg) { console.error(`[clipwise-recorder] update: ${msg}`); }

function folderWritable(dir) {
    try {
        fs.accessSync(dir, fs.constants.W_OK);
        return true;
    } catch {
        return false;
    }
}

// EPERM is a process that exists under another user: alive.
function isAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return err.code === 'EPERM';
    }
}

// Every pipeline record in OUTDIR, doc null when it can't be read or parsed.
function readPipelineRecords() {
    let names;
    try { names = fs.readdirSync(OUTDIR); } catch { return []; }
    const out = [];
    for (const name of names) {
        const m = name.match(/^pipeline-(.+)\.json$/);
        if (!m) continue;
        let doc = null;
        try { doc = JSON.parse(fs.readFileSync(path.join(OUTDIR, name), 'utf8')); } catch {}
        out.push({ stem: m[1], doc });
    }
    return out;
}

// Gathered and decided in one synchronous tick, so nothing can start between
// the answer and what is done with it. A ps that fails passes null: busy.
function updateIdle() {
    let psOut = null;
    try { psOut = execFileSync('ps', ['-A', '-ww', '-o', 'pid=,args='], { encoding: 'utf8' }); } catch {}
    return updateGate.idleState({
        state, session, teardownInFlight,
        anyWindowOpen: BrowserWindow.getAllWindows().some((w) => !w.isDestroyed() && w.isVisible()),
        pipelineRunning: !!(pipeline && pipeline.state === 'running'),
        recoveryRunning: !!recoveryProc,
        pipelineRecords: readPipelineRecords(),
        isAlive,
        psOut,
        entries: [CAPTURE_PIPELINE_ENTRY, CAPTURE_RECOVER_ENTRY],
        uploadDraining: !!uploadDraining,
    });
}

function requestUpdateCheck(reason) {
    if (updateReady || updateChecking) return;
    const g = updateIdle();
    if (!g.idle) {
        if (!updateCheckDue) updateLog(`check deferred (${reason}) — ${g.reason}`);
        updateCheckDue = true;
        return;
    }
    updateCheckDue = false;
    updateChecking = true;
    updateLastCheckAt = Date.now();
    try {
        autoUpdater.checkForUpdates();
    } catch (err) {
        updateChecking = false;
        updateLog(`check failed — ${err.message}`);
    }
}

function maybeApplyUpdate(trigger) {
    if (!updateReady || isQuitting) return;
    const g = updateIdle();
    if (!g.idle) {
        if (g.reason !== updateDeferredReason || trigger === 'tray') updateLog(`apply deferred (${trigger}) — ${g.reason}`);
        updateDeferredReason = g.reason;
        return;
    }
    updateLog(`idle (${trigger}), applying ${updateReady}`);
    applyUpdateNow();
}

// The one place an update is applied, and only maybeApplyUpdate calls it.
function applyUpdateNow() {
    quitApp({ install: true });
}

function updateTick() {
    if (updateReady) { maybeApplyUpdate('minute tick'); return; }
    if (updateCheckDue) requestUpdateCheck('due');
    else if (Date.now() - updateLastCheckAt >= UPDATE_CHECK_INTERVAL_MS) requestUpdateCheck('every 4 hours');
}

// The tray's Restart to update. During a capture it asks, as Quit… does;
// otherwise it waits for idle like any other try, and the log says what for.
function restartToUpdate() {
    if (state !== 'stopped' || session) { confirmQuit({ install: true }); return; }
    maybeApplyUpdate('tray');
}

function startUpdates(parentWritable) {
    if (!BUILD_INFO) { updateLog('not checked — not a built app'); return; }
    const blocker = setup.updateBlocker({
        bundled: true, inApplications: app.isInApplicationsFolder(),
        appPath: APP_BUNDLE_PATH, parentWritable,
    });
    if (blocker) { updateLog(`not checked — ${blocker}: ${APP_BUNDLE_PATH}`); return; }
    const url = `${UPDATE_FEED_BASE}/${app.getVersion()}`;
    autoUpdater.on('checking-for-update', () => updateLog(`checking ${url}`));
    autoUpdater.on('update-available', () => updateLog('newer version found, downloading'));
    autoUpdater.on('update-not-available', () => { updateChecking = false; updateLog(`up to date at ${app.getVersion()}`); });
    autoUpdater.on('update-downloaded', (_event, _notes, releaseName) => { updateLog(`downloaded ${releaseName}`);
        updateChecking = false;
        updateReady = releaseName || 'a new version';
        renderTray();
        maybeApplyUpdate('update-downloaded');
    });
    autoUpdater.on('error', (err) => { updateChecking = false; updateLog(`error — ${err.message}`); });
    autoUpdater.on('before-quit-for-update', () => updateLog('quitting to install'));
    try {
        autoUpdater.setFeedURL({ url });
    } catch (err) {
        updateLog(`not checked — feed refused: ${err.message}`);
        return;
    }
    requestUpdateCheck('launch');
    setInterval(updateTick, UPDATE_TICK_MS);
}

// --- app boot -------------------------------------------------------------

const DAY_LOG_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

// day-logs.js does the pruning. Nothing it does may stop the app or the timer,
// so any failure is logged by its code and the next run tries again. No
// recordings folder yet means no day logs.
function pruneDayLogsNow() {
    try {
        if (!fs.existsSync(OUTDIR)) return;
        const { removed, failed } = pruneDayLogs(OUTDIR);
        if (removed > 0) console.error(`[clipwise-recorder] day logs: pruned ${removed}`);
        for (const code of failed) console.error(`[clipwise-recorder] day logs: prune failed — ${code}`);
    } catch (err) {
        console.error(`[clipwise-recorder] day logs: prune failed — ${err.code || err.name}`);
    }
}

app.whenReady().then(async () => {
    // A second launch has already quit (the single-instance lock, above).
    if (!GOT_SINGLE_INSTANCE_LOCK) return;
    // Menu bar only, no Dock icon (Jon's call 6). LSUIElement in build-app.sh
    // keeps a launch from showing one at all; this is the runtime half, and the
    // two only mean something together (SAA-105).
    if (app.dock) app.dock.hide();
    installAppMenu();
    // First, before the tray or any child exists: a move relaunches the app from
    // Applications, and this process quits.
    if (await offerMoveToApplications()) return;
    // Outside Applications, a copy still records (a stale build beats none) and
    // says where it runs from: a line in the tray, and once in a notification.
    // So does one in Applications that this account can't replace, since it
    // can't update itself (SAA-253). Read once; the updater gets the same answer.
    const parentWritable = folderWritable(path.dirname(APP_BUNDLE_PATH));
    locationNote = setup.locationWarning({
        bundled: !!BUILD_INFO, inApplications: app.isInApplicationsFolder(),
        appPath: APP_BUNDLE_PATH, home: os.homedir(), parentWritable,
    });
    if (locationNote) notify('not-in-applications', locationNote.title, locationNote.body);
    tray = new Tray(iconFor('stopped'));
    {
        const server = readCaptureServerUrl();
        console.error(`[clipwise-recorder] capture server: ${server || 'none (no usable capture-server.json; captures stay on this Mac)'}`);
    }
    // Before the first render, so the tray knows whether to offer sign-in, and
    // whether setup is done (setupCompleted needs the token and the grants).
    loadCaptureTokens();
    void refreshTeamRole('launch');
    // On wake from sleep, with capture tokens held, the refresh is logged and
    // rescheduled from the clock: one that came due during sleep runs at once.
    powerMonitor.on('resume', () => {
        if (!captureTokens) return;
        console.error(`[clipwise-recorder] capture token: resumed from sleep, refresh in ${captureRefreshDelay()} ms`);
        scheduleCaptureRefresh();
    });
    // And every sent capture not known to be finished, stale ones included, is
    // asked about again (SAA-183).
    powerMonitor.on('resume', () => askJobsAgain('resume'));
    // A stop prompt's wait counts sleep towards its cap (SAA-260 step 5): looked
    // at again on waking, rather than at the next timer tick.
    powerMonitor.on('resume', () => flowPoll());
    readPermissions();
    setState('stopped');
    // Whatever was queued before this launch, including a capture whose app quit
    // right after Stop.
    drainUploadQueue('launch');
    askJobsAgain('launch');
    // At launch and then once a day: an app left running for weeks prunes too.
    pruneDayLogsNow();
    setInterval(pruneDayLogsNow, DAY_LOG_PRUNE_INTERVAL_MS);
    // A new local date redraws the menu, so the status line's day is right.
    trayDayTimer = setInterval(redrawTrayOnNewDay, 60 * 1000);
    registerIdentityIpc();
    // Unset in normal use: see openIdentityWindowForCheck.
    openIdentityWindowForCheck();
    registerMeetingsIpc();
    registerVoicePrintsIpc();
    registerTeamNoticeIpc();
    registerSetupIpc();
    registerPromptPanelIpc();
    // Unset in normal use: see openWindowsForCheck.
    openWindowsForCheck();
    // Unset in normal use: see openPromptPanelForCheck.
    openPromptPanelForCheck();
    // Before any call can start a capture, so that a new person has read the
    // notice by the time their first one is turned away (SAA-216). Opens setup
    // if it was never finished, the notice alone if setup was finished and the
    // notice is not agreed to, and nothing otherwise.
    showSetupWindow('launch');
    // At launch as well as from Done, so an install that finished setup before
    // it was in Applications gets the default the first time it runs there.
    applyLoginDefault();
    // Before anything spawns its own children (SAA-152) — see
    // sweepStrayChildren's comment for why that ordering matters.
    sweepStrayChildren();
    // Last, and after the tray exists: a launch that has to recover a backlog
    // should still show a working menu bar immediately. Spawning is cheap —
    // the pass itself runs in another process — but ordering it here means a
    // throw from it can never cost the user their tray icon.
    // A fresh install has no recordings directory yet, and the recovery log
    // lives in it: without this the pass was skipped with an ENOENT line (seen
    // 2026-10-07 on a fresh CLIPWISE_SUPPORT_DIR). A packaged app only escaped
    // by accident, because its log file writer creates the directory first.
    try { fs.mkdirSync(OUTDIR, { recursive: true }); } catch (err) {
        console.error(`launch: could not create ${OUTDIR}: ${String(err)}`);
    }
    // With prints off, every capture's diarize embeddings and anything a
    // turn-off cut short left (SAA-243 item 7). Before recovery starts, which
    // would make it skip every capture. Never throws.
    voicePrintsRemoveWhileOff('launch');
    startRecovery('app launch');
    // After the tray, for the same reason: call detection must never be able
    // to cost someone their menu bar icon. A missing or crashing micwatch
    // disables detection and changes nothing else.
    startDetector();
    // Last of all: its idle gate reads the capture state, the pipeline,
    // recovery and the upload drain, all set up above (SAA-253).
    startUpdates(parentWritable);
});

// A second launch was turned away by the lock: an unfinished setup is the one
// thing it could have been for, so the window comes forward.
app.on('second-instance', () => {
    console.error('[clipwise-recorder] a second launch was turned away');
    if (tray && !setupCompleted()) showSetupWindow('launch');
});

app.on('will-quit', () => {
    isQuitting = true;
    stopDetector();
    if (trayDayTimer) { clearInterval(trayDayTimer); trayDayTimer = null; }
});

app.on('window-all-closed', (e) => { e.preventDefault?.(); });

// Every window shows one bundled page and nothing else (SAA-243, window
// hardening). App-wide, so a window added later is covered without remembering
// to: no page may open a new window, and none may navigate away from its own
// file. A query or fragment change on the same file is not "away". loadFile is
// not a navigation the page asked for, so it never reaches will-navigate. The
// log line says only that something was refused, never the URL: a link's
// address can carry a meeting's text.
function samePageFile(target, current) {
    try {
        const to = new URL(target);
        const from = new URL(current);
        return to.protocol === 'file:' && from.protocol === 'file:' && to.pathname === from.pathname;
    } catch {
        return false;
    }
}
app.on('web-contents-created', (_event, contents) => {
    contents.setWindowOpenHandler(() => {
        console.error('[clipwise-recorder] window: a new window was refused');
        return { action: 'deny' };
    });
    contents.on('will-navigate', (event, url) => {
        if (samePageFile(url, contents.getURL())) return;
        event.preventDefault();
        console.error('[clipwise-recorder] window: a navigation away from the page was refused');
    });
    contents.on('did-finish-load', () => logAppliedPreferences(contents));
});

// What Electron applied to a window's page, as it reports it
// (getLastWebPreferences), not what main.js asked for: the line that shows on a
// built app that the hardening is in force. Only the settings that decide
// whether the page reaches Node. The page is named by its file only: the URL's
// query carries a token and a capture's stem. A setting Electron does not
// report reads as undefined, not as its default.
const HARDENING_PREFERENCES = ['contextIsolation', 'sandbox', 'nodeIntegration', 'nodeIntegrationInWorker',
    'nodeIntegrationInSubFrames', 'webviewTag'];
function logAppliedPreferences(contents) {
    let page = '(unknown)';
    try { page = path.basename(new URL(contents.getURL()).pathname); } catch {}
    let prefs = null;
    try { prefs = contents.getLastWebPreferences(); } catch {}
    if (!prefs) {
        console.error(`[clipwise-recorder] window ${page}: applied preferences unreadable`);
        return;
    }
    const settings = HARDENING_PREFERENCES.map((k) => `${k}=${String(prefs[k])}`).join(' ');
    console.error(`[clipwise-recorder] window ${page}: applied ${settings}`);
}
