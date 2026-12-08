// The day log's lines for the paths that handle call content (SAA-243 item 7).
// The day log keeps counts and kinds only: no names, no meeting titles, no
// notification text, no saved transcript's filename. Each function takes only
// what its line may say, so content cannot reach it by accident.

// A notification, by the identifier of the place that raised it. Its title and
// body can carry a meeting title or an app's name, so neither is logged.
function notifyLine(kind) {
    return `notify: ${kind}`;
}

function notifyDeliveredLine(kind) {
    return `notify: delivered — ${kind}`;
}

// The prompt panel (SAA-291, SAA-299), by its kind and nothing else: the detect panel's
// title names an app, so neither the title nor the body is logged. "Shown" is
// what the window itself reports after showInactive (isVisible, isFocused),
// the one thing the app can see; it is not evidence the panel is on the
// space the person is looking at. A kind or reason outside the fixed set is
// logged as "other", so content can't reach the line by that route either.
const PANEL_KINDS = ['detect-prompt', 'signed-out', 'recording-notice'];
const PANEL_CLOSE_REASONS = ['answer never', 'answer not_now', 'answer record', 'answer later', 'answer sign_in',
    'answer ok', 'expiry', 'replaced', 'signed-in', 'stopped', 'closed'];

function panelShownLine(kind, visible, focused) {
    const k = PANEL_KINDS.includes(kind) ? kind : 'other';
    return `panel: ${k} shown (visible=${visible === true}, focused=${focused === true})`;
}

function panelClosedLine(kind, reason) {
    const k = PANEL_KINDS.includes(kind) ? kind : 'other';
    const r = PANEL_CLOSE_REASONS.includes(reason) ? reason : 'other';
    return `panel: ${k} closed — ${r}`;
}

// A saved transcript: how many turns, never where it went (the suggested
// filename is the meeting's title).
function saveTranscriptSavedLine(stem, turns, unattributedTurns) {
    return `[clipwise-recorder] save-transcript ${stem}: saved ${turns} turns (${unattributedTurns} unattributed)`;
}

// A failure on the save-transcript path. Only the error's code: an fs error's
// message names the file, and the file is named after the meeting.
function saveTranscriptFailedLine(stem, err) {
    return `[clipwise-recorder] save-transcript ${stem}: failed — ${errCode(err)}`;
}

// Who was on the call, as counts: whether the member gave their own name, how
// many guests were named, and the scope ('work', 'personal' or null).
function identityLine(stem, selfGiven, guestCount, scope, finalPath) {
    return `[clipwise-recorder] identity ${stem}: self=${selfGiven ? 'given' : 'none'} `
        + `guests=${guestCount} scope=${scope || 'none'} -> ${finalPath}`;
}

// The voices on the call, as counts: how many, and how many were given a name.
function voiceNamesLine(stem, voiceCount, namedCount, finalPath) {
    return `[clipwise-recorder] voice-names ${stem}: voices=${voiceCount} named=${namedCount} -> ${finalPath}`;
}

// The calendar preview at stop (SAA-221): what came of it, how long it took and
// how many invitees it named and left unnamed. Never a title, name or address.
function calendarPreviewLine(stem, outcome, ms, prefill) {
    const timing = Number.isFinite(ms) ? ` after ${ms}ms` : '';
    const counts = prefill ? ` named=${prefill.named.length} unnamed=${prefill.unnamed.length}` : '';
    return `[clipwise-recorder] calendar-preview ${stem}: ${outcome}${timing}${counts}`;
}

// Names typed for invitees at the prompt, as a count.
function inviteeNamesLine(stem, count, finalPath) {
    return `[clipwise-recorder] invitee-names ${stem}: invitees=${count} -> ${finalPath}`;
}

function inviteeNamesFailedLine(stem, err) {
    return `[clipwise-recorder] invitee-names ${stem}: could not write — ${errCode(err)}`;
}

// The naming decision at stop (SAA-260 step 5): answered with no window, or
// asked, why (naming-decision.js's fixed words), and the voices as counts. A
// reason outside the fixed set is logged as "other".
const DECISION_WHYS = ['all_named', 'no_voices', 'prints_off', 'scope_unknown', 'voices_left', 'self_unknown', 'no_name', 'answer_failed', 'room_voices'];
function namingDecisionLine(stem, auto, why, voices) {
    const list = Array.isArray(voices) ? voices : [];
    const count = (o) => list.filter((v) => v && v.outcome === o).length;
    const w = DECISION_WHYS.includes(why) ? why : 'other';
    return `[clipwise-recorder] naming-decision ${stem}: ${auto ? 'auto' : 'prompt'} (${w}) named=${count('named')} suggested=${count('suggested')} unnamed=${count('unnamed')}`;
}

function namingAnswerFailedLine(stem, err) {
    return `[clipwise-recorder] naming-decision ${stem}: answer not written (${errCode(err)}), asking`;
}

// What the prompt flow did with a capture's window (prompt-flow.js actions).
const FLOW_ACTIONS = ['show', 'hide', 'reveal', 'to_tray'];
function promptFlowLine(stem, action) {
    return `[clipwise-recorder] prompt-flow ${stem}: ${FLOW_ACTIONS.includes(action) ? action : 'other'}`;
}

// The member's mic split (SAA-405 P3), one line per capture at pipeline exit:
// counts, yes/no and fixed words only (Step 0, 12-06), never a score, a line's
// text or a name. Scores against the member's own print go to the score log
// instead (mic-split.js micMatchScoreLine). Built from mic-split.js's counts
// only. A reason or member_by outside the fixed set is logged as "other".
const MIC_SPLIT_REASONS = ['no_voice', 'diarize_failed', 'no_mic', 'unreadable', 'write_failed'];
const MIC_MEMBER_BY = ['solo', 'print', 'this_is_me', 'none'];
function micSplitLine(stem, decision, sent, reason) {
    const c = (decision && decision.counts) || {};
    const n = (x) => (Number.isInteger(x) && x >= 0 ? x : 0);
    const yn = (x) => (x ? 'yes' : 'no');
    const by = MIC_MEMBER_BY.includes(c.member_by) ? c.member_by : 'other';
    const outcome = sent ? 'sent=yes' : `sent=no (${MIC_SPLIT_REASONS.includes(reason) ? reason : 'other'})`;
    return `[clipwise-recorder] mic split ${stem}: clusters=${n(c.clusters)} kept=${n(c.kept)} under_min=${n(c.under_min)} bleed=${n(c.bleed)} `
        + `own_print=${yn(c.own_print)} member=${yn(c.member)} member_by=${by} solo=${c.solo === true} `
        + `mic_lines=${n(c.mic_lines)} member_lines=${n(c.member_lines)} other_lines=${n(c.other_lines)} unmarked=${n(c.unmarked)} ${outcome}`;
}

// "This is me" (SAA-405 P5 R4), one line per Save that chose it: the member's
// voice number and the lines' counts, or why the split was left as it was
// (mic-split.js setMemberFor). Numbers and fixed words only.
const MEMBER_SET_REASONS = ['not_offered', 'unreadable', 'changed', 'write_failed'];
function memberSetLine(stem, r) {
    const n = (x) => (Number.isInteger(x) && x >= 0 ? x : 0);
    if (!r || !r.set) {
        const why = r && MEMBER_SET_REASONS.includes(r.reason) ? r.reason : 'other';
        return `[clipwise-recorder] mic split ${stem}: this is me: not set (${why})`;
    }
    const c = (r.decision && r.decision.counts) || {};
    return `[clipwise-recorder] mic split ${stem}: this is me: member=${n(r.decision.split.memberVoiceIndex)} `
        + `member_lines=${n(c.member_lines)} other_lines=${n(c.other_lines)} unmarked=${n(c.unmarked)}`;
}

// An error as a code word only (SAA-260 step 5): err.code when it looks like
// one (EISDIR, ENOENT, NO_NAME), else err.name when that does, else "error".
// Anything else passed as a code (an address, a title) never reaches the log.
const ERR_CODE = /^[A-Z][A-Z0-9_]{0,31}$/;
function errCode(err) {
    if (err && typeof err.code === 'string' && ERR_CODE.test(err.code)) return err.code;
    if (err && typeof err.name === 'string' && ERR_CODE.test(err.name)) return err.name;
    return 'error';
}

module.exports = {
    notifyLine, notifyDeliveredLine,
    PANEL_KINDS, PANEL_CLOSE_REASONS, panelShownLine, panelClosedLine,
    saveTranscriptSavedLine, saveTranscriptFailedLine,
    identityLine, voiceNamesLine,
    calendarPreviewLine, inviteeNamesLine, inviteeNamesFailedLine,
    DECISION_WHYS, namingDecisionLine, namingAnswerFailedLine, FLOW_ACTIONS, promptFlowLine,
    MIC_SPLIT_REASONS, micSplitLine, memberSetLine,
};
