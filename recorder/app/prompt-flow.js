// When a stopped capture's naming question is decided and when its window is
// on screen (SAA-260 step 5, decided 2026-11-30). Pure: no Electron, no files,
// no timers. main.js feeds it events and carries out the actions it returns;
// check-prompt-flow.js drives it directly.
//
//   step(state, event, nowMs) -> { state, actions }
//
// Events:
//   { type: 'stopped', token }        a capture stopped; its wait starts
//   { type: 'naming', token }         its naming data is on disk, or diarize
//                                     has said there will be none
//   { type: 'preview', token }        its calendar preview has settled: a
//                                     reply, a failure, or none asked
//   { type: 'tick' }                  time passed (main.js's timer)
//   { type: 'decided', token, prompt } naming-decision.js's answer
//   { type: 'touched', token }        the member did something in its window
//   { type: 'reopened', token }       the member opened a window for a call
//                                     (tray, correction, voices): open, touched
//   { type: 'closed', token }         its window closed (Save, Skip, Later)
//   { type: 'recording_started' } / { type: 'recording_stopped' }
// Actions, in the order to carry them out:
//   { do: 'decide', token, capped }   gather the inputs and decide; capped when
//                                     WAIT_CAP_MS ran out first, so decide on
//                                     what has arrived
//   { do: 'answer', token }           write the answer with no window
//   { do: 'show', token }             open its window
//   { do: 'hide', token }             hide its window (a recording started)
//   { do: 'reveal', token }           show its hidden window again
//   { do: 'to_tray', token }          close its window, or drop it from the
//                                     queue, as Later: the tray item stays
//
// The rules:
//   - A capture waits for both its naming data and its preview, for at most
//     WAIT_CAP_MS; then it is decided. Later naming data changes nothing.
//   - Decided with no prompt: answered, no window.
//   - Decision 3: a prompt that becomes due while another is open and
//     untouched sends the open one to the tray and shows itself. With the
//     open one touched, it waits in the queue, served oldest first once the
//     open one closes.
//   - Decision 4: a recording that starts hides the open window; while
//     recording, nothing is shown and prompts that become due are queued. At
//     the stop (Jon, 12-01):
//       - a hidden window that was touched shows again, and the queue waits
//         behind it;
//       - a hidden window that was not touched shows again only when nothing
//         is queued; otherwise it goes to the tray without being shown;
//       - with no window left, every queued prompt but the newest goes to the
//         tray without being shown, and the newest is shown.
//   - No step both shows (or reveals) a window and sends it to the tray.

'use strict';

const WAIT_CAP_MS = 300 * 1000;

// capMs: the wait's cap. WAIT_CAP_MS unless main.js passes the check-only
// override (CLIPWISE_CHECK_WAIT_CAP_MS, read in main.js in one place).
function initialState({ capMs = WAIT_CAP_MS } = {}) {
    return { waiting: [], queue: [], open: null, recording: false, capMs };
}

function clone(s) {
    return {
        waiting: s.waiting.map((w) => ({ ...w })),
        queue: [...s.queue],
        open: s.open ? { ...s.open } : null,
        recording: s.recording,
        capMs: Number.isFinite(s.capMs) ? s.capMs : WAIT_CAP_MS,
    };
}

// A prompt becomes due: shown, queued, or shown in place of an untouched one.
// A prompt already open or queued is not queued again.
function due(s, token, actions) {
    if ((s.open && s.open.token === token) || s.queue.includes(token)) return;
    if (s.recording) { s.queue.push(token); return; }
    if (!s.open) {
        s.open = { token, touched: false, hidden: false };
        actions.push({ do: 'show', token });
        return;
    }
    if (s.open.touched) { s.queue.push(token); return; }
    actions.push({ do: 'to_tray', token: s.open.token });
    s.open = { token, touched: false, hidden: false };
    actions.push({ do: 'show', token });
}

function step(state, event, nowMs) {
    const s = clone(state || initialState());
    const actions = [];
    const ev = event || {};
    const finishWait = (w, capped) => {
        s.waiting = s.waiting.filter((x) => x !== w);
        actions.push({ do: 'decide', token: w.token, capped });
    };
    const waitFor = (token) => s.waiting.find((w) => w.token === token);

    switch (ev.type) {
    case 'stopped':
        if (!waitFor(ev.token)) s.waiting.push({ token: ev.token, stoppedAtMs: nowMs, naming: false, preview: false });
        break;
    case 'naming':
    case 'preview': {
        const w = waitFor(ev.token);
        if (!w) break;
        w[ev.type] = true;
        if (w.naming && w.preview) finishWait(w, false);
        break;
    }
    case 'tick':
        for (const w of [...s.waiting]) if (nowMs - w.stoppedAtMs >= s.capMs) finishWait(w, true);
        break;
    case 'reopened':
        // A window the member opened (the tray's item for a call, Change
        // attendees…, Name voices…): open and touched, so a prompt that
        // becomes due waits behind it. main.js opens one only when no window
        // is open, so nothing is replaced; one that came anyway changes nothing.
        if (!s.open) s.open = { token: ev.token, touched: true, hidden: false };
        break;
    case 'decided':
        if (ev.prompt) due(s, ev.token, actions);
        else actions.push({ do: 'answer', token: ev.token });
        break;
    case 'touched':
        if (s.open && s.open.token === ev.token) s.open.touched = true;
        break;
    case 'closed':
        s.queue = s.queue.filter((t) => t !== ev.token);
        if (s.open && s.open.token === ev.token) {
            s.open = null;
            if (!s.recording && s.queue.length) {
                const next = s.queue.shift();
                s.open = { token: next, touched: false, hidden: false };
                actions.push({ do: 'show', token: next });
            }
        }
        break;
    case 'recording_started':
        s.recording = true;
        if (s.open && !s.open.hidden) {
            s.open.hidden = true;
            actions.push({ do: 'hide', token: s.open.token });
        }
        break;
    case 'recording_stopped': {
        // Nothing is shown and sent to the tray in the same step (Jon, 12-01).
        s.recording = false;
        const held = s.queue;
        s.queue = [];
        if (s.open && s.open.hidden) {
            if (!s.open.touched && held.length) {
                actions.push({ do: 'to_tray', token: s.open.token });
                s.open = null;
            } else {
                s.open.hidden = false;
                actions.push({ do: 'reveal', token: s.open.token });
            }
        }
        if (s.open) {
            s.queue = held;
        } else if (held.length) {
            for (const token of held.slice(0, -1)) actions.push({ do: 'to_tray', token });
            const newest = held[held.length - 1];
            s.open = { token: newest, touched: false, hidden: false };
            actions.push({ do: 'show', token: newest });
        }
        break;
    }
    default:
        break;
    }
    return { state: s, actions };
}

module.exports = { WAIT_CAP_MS, initialState, step };
