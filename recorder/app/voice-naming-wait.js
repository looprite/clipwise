// Step 2's stop conditions (SAA-195, 2026-09-25 fix), pulled out of main.js
// so this decision can be exercised directly against fixture data — no
// Electron, no window, no timer — rather than only through the live poll.
//
// Reads exactly two facts off the pipeline record (pipeline-<stem>.json, as
// the direct pipeline wrote it before the cut-over): steps.diarize.state and, only when that is
// "skipped", steps.diarize.detail.model_revision, plus steps.transcribe.state
// and steps.ingest.state. No text parsing of any `reason` string anywhere
// here.
//
// steps.diarize.state is "skipped" for every non-split outcome alike, benign
// or not (the direct pipeline's diarize step used that one state either way).
// model_revision is what tells them apart: it is only ever non-null when the
// diarize tool actually ran and produced a real sidecar — the two-party gate
// and the identity-already-named skip both pass it through from that real
// result. Every other skip (Apple Silicon, a missing binary or audio file, a
// timeout, a tool error) left it null.
//
// A capture-pipeline record (`pipeline: "capture"`, capture-cli.ts, SAA-227) has
// no ingest step and no model_revision. Its diarize step is "ok" whenever the
// tool ran, with detail.voices_found, and "skipped" only when it could not run.
// The caller has already looked for naming data, so "ok" here means none was
// written: one voice or none is the one-voice message, anything else (the
// `them` track excluded, or naming data that failed to build) is the
// couldn't-separate one. A classifier refusal stops the pipeline before
// diarize. Everything else falls through to the rules below.
function stopMessageFor(sidecar) {
    const diarizeStep = sidecar && sidecar.steps && sidecar.steps.diarize;
    const transcribeState = sidecar && sidecar.steps && sidecar.steps.transcribe && sidecar.steps.transcribe.state;
    const ingestState = sidecar && sidecar.steps && sidecar.steps.ingest && sidecar.steps.ingest.state;

    if (sidecar && sidecar.pipeline === 'capture') {
        const classifyState = sidecar.steps && sidecar.steps.classify && sidecar.steps.classify.state;
        if (classifyState === 'failed') return "Couldn't separate the voices on this call.";
        if (diarizeStep && diarizeStep.state === 'ok') {
            const voicesFound = diarizeStep.detail && diarizeStep.detail.voices_found;
            return typeof voicesFound === 'number' && voicesFound <= 1
                ? 'Only one other voice on this call — nothing to name.'
                : "Couldn't separate the voices on this call.";
        }
        if (diarizeStep && diarizeStep.state === 'skipped') return "Couldn't separate the voices on this call.";
    }

    if (diarizeStep && diarizeStep.state === 'skipped') {
        const modelRevision = diarizeStep.detail && diarizeStep.detail.model_revision;
        return modelRevision != null
            ? 'Only one other voice on this call — nothing to name.'
            : "Couldn't separate the voices on this call.";
    }
    if ((!diarizeStep || diarizeStep.state === 'pending')
        && (transcribeState === 'failed' || ingestState === 'failed')) {
        // The pipeline died before ever reaching diarize.
        return "Couldn't separate the voices on this call.";
    }
    return null;
}

// The room's voices (SAA-405 P5 R2c, decided 12-08). mic-split-<stem>.json is
// written at the pipeline's exit, after diarize, the last step, has written the
// naming data (mic-only runs inside that step, before it), so it normally lands
// within a second of the call side being ready. Both waits (the flow's and the
// window's) hold for it, for at most MIC_SPLIT_WAIT_MS counted from when the
// call side was first ready; past that they carry on as before, with no room
// voices. A pipeline that hangs or dies after the naming data, or a sleep, is
// what the limit is for.
const MIC_SPLIT_WAIT_MS = 30 * 1000;

// Only the stop window (and the flow behind it) waits for the file: a window
// on a call processed earlier (the tray's "Name N voices…", a later, a
// correction) waits for nothing more, and has its voices once there is naming
// data, a stop message or room voices to name (decided 12-08).
// mode            the window's mode; the flow's is 'stop'
// callReady       naming data on disk, or stopMessageFor has an answer
// roomToName      room voices to name (identity-answer.js roomVoiceIndexes,
//                 through readRoomSplit)
// micSplitOnDisk  mic-split-<stem>.json exists
// callReadyAtMs   when callReady was first seen (null until then)
// -> { ready, capped }: ready to go on; capped when the limit, not the file, ended the wait
function namingReady({ mode = 'stop', callReady, roomToName = false, micSplitOnDisk, callReadyAtMs, nowMs, limitMs = MIC_SPLIT_WAIT_MS }) {
    if (mode !== 'stop') return { ready: !!(callReady || roomToName), capped: false };
    if (!callReady) return { ready: false, capped: false };
    if (micSplitOnDisk) return { ready: true, capped: false };
    if (Number.isFinite(callReadyAtMs) && nowMs - callReadyAtMs >= limitMs) return { ready: true, capped: true };
    return { ready: false, capped: false };
}

// Which room voices a window gets (decided 12-08). With a member picked they
// are named from the tray ("Name N voices…", mode 'voices') only; every other
// window (the stop window, a later or a correction) gets none. With no member
// the window gets them all, so "This is me" can be answered.
//   facts  identity-answer.js roomFacts: { voices, memberPicked }
function roomVoicesForWindow(mode, facts) {
    const list = facts && Array.isArray(facts.voices) ? facts.voices : [];
    if (mode === 'voices') return list;
    if (facts && facts.memberPicked) return [];
    return list;
}

// What the window's voices part is sent once the wait is over:
//   { kind: 'voices', namingData, micVoices }  identity:voices
//   { kind: 'stopped', message }               identity:voices-stopped
// Room voices to name are always sent, with an empty call list when the call
// side has no naming data, and then no message (decided 12-08: show the
// voices). With none, today's call-side message, unchanged. null: nothing yet.
function windowVoices({ namingData, stopMessage, micVoices }) {
    const room = Array.isArray(micVoices) ? micVoices : [];
    if (namingData) return { kind: 'voices', namingData, micVoices: room };
    if (room.length > 0) return { kind: 'voices', namingData: { voices: [] }, micVoices: room };
    if (stopMessage) return { kind: 'stopped', message: stopMessage };
    return null;
}

module.exports = { stopMessageFor, MIC_SPLIT_WAIT_MS, namingReady, roomVoicesForWindow, windowVoices };
