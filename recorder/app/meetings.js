'use strict';

// The rows of the recent-meetings window (SAA-217, Architecture Decision 18):
// every capture of the past week, newest first, each with what identifies it
// — title, who was on it, when, how long, and one line saying what kind of
// meeting it was. Nothing here reads a transcript: no moments, no search, no
// summary (Decision 18). Everything is read from the files the recorder and
// pipeline leave beside the recordings.
//
// The state of each row (ready / nospeech / failed / pending / unknown) is
// classifyCapture's, the same classification the tray's "Save transcript"
// item uses.

const fs = require('fs');
const path = require('path');
const { classifyCapture, captureStems, trashedStems, meetingTitle, stemTimeMs, readJson } = require('./last-meeting.js');
const { voicesToName, roomVoiceIndexes } = require('./identity-answer.js');

const DAYS = 7;

// What the detected app is called to a person. Anything not listed shows as
// the app's own name.
const APP_NAMES = { avconferenced: 'FaceTime' };

function cleanName(v) {
    return typeof v === 'string' && v.trim() ? v.trim() : null;
}

// Who else was on the call: the guests the person named when asked, else the
// calendar event's invitees. Never the person themselves.
function participantsFor(dir, stem) {
    const identity = readJson(path.join(dir, `identity-${stem}.json`));
    const self = identity && identity.self ? cleanName(identity.self.name) : null;
    let names = [];
    if (identity && Array.isArray(identity.guests)) {
        names = identity.guests.map((g) => cleanName(g && g.name)).filter(Boolean);
    } else {
        const cal = readJson(path.join(dir, `calendar-match-${stem}.json`));
        if (cal && Array.isArray(cal.invitees)) {
            names = cal.invitees.map((i) => cleanName(i && i.name)).filter(Boolean);
        }
    }
    const seen = new Set();
    return names.filter((n) => {
        const k = n.toLowerCase();
        if ((self && k === self.toLowerCase()) || seen.has(k)) return false;
        seen.add(k);
        return true;
    });
}

function durationSecFor(manifest) {
    const tracks = manifest && manifest.tracks;
    const list = Array.isArray(tracks) ? tracks : tracks && typeof tracks === 'object' ? Object.values(tracks) : [];
    let best = 0;
    for (const t of list) if (t && Number.isFinite(t.duration_s)) best = Math.max(best, t.duration_s);
    return best > 0 ? best : null;
}

// The one identifying line. For now it carries only the state notes; topics
// will fill it later (Decision 18, amended 2026-10-01). It does not carry the
// app, how capture started, Personal/Work or the people count.
function identifyingLine(row) {
    const parts = [];
    if (row.state === 'nospeech') parts.push('No speech captured');
    else if (row.state === 'failed') parts.push("Couldn't be processed");
    else if (row.state === 'pending') parts.push('Still processing');
    else if (row.state === 'unknown') parts.push('Status unknown');
    if (row.state === 'ready' && row.namingPending) parts.push('voices not named yet');
    return parts.join(' · ');
}

// -> rows, newest first. `now` is injectable for checks; `opts` goes to
// classifyCapture.
function listMeetings(dir, now = Date.now(), days = DAYS, opts = {}) {
    const cutoff = now - days * 24 * 60 * 60 * 1000;
    const rows = [];
    for (const stem of captureStems(dir)) {
        const startedAtMs = stemTimeMs(stem);
        if (!Number.isFinite(startedAtMs) || startedAtMs < cutoff || startedAtMs > now + 60 * 1000) continue;
        const c = classifyCapture(dir, stem, now, opts);
        const manifest = readJson(path.join(dir, `manifest-${stem}.json`));
        const appRaw = manifest && manifest.trigger_app ? cleanName(manifest.trigger_app.name) : null;
        const identity = readJson(path.join(dir, `identity-${stem}.json`));
        const uploadEntry = opts.uploadQueueDir ? readJson(path.join(opts.uploadQueueDir, `${stem}.json`)) : null;
        const participants = participantsFor(dir, stem);
        const hasVoices = fs.existsSync(path.join(dir, `voices-${stem}.json`));
        const named = fs.existsSync(path.join(dir, `voice-names-${stem}.json`));
        // The tray's answer (SAA-416): call voices and room voices still to name.
        const left = voicesToName(dir, stem);
        const pending = left.callPending || left.room > 0;
        const canName = hasVoices || roomVoiceIndexes(dir, stem).length > 0;
        const row = {
            stem,
            startedAtMs,
            state: c.state,
            title: c.title,
            participants,
            people: participants.length + 1,
            durationSec: durationSecFor(manifest),
            app: appRaw ? APP_NAMES[appRaw] || appRaw : null,
            scope: identity && (identity.scope === 'work' || identity.scope === 'personal') ? identity.scope : null,
            canSave: c.state === 'ready',
            // Anything finished or given up on can go to the trash; a capture
            // still recording or processing cannot (SAA-154).
            canTrash: c.state !== 'pending',
            // Naming data exists only for a call diarize split into voices; room
            // voices only for a split with labels (readRoomSplit). A one-guest
            // call has nothing to name on the call side unless its voices were
            // named anyway (namingSettled, SAA-255); its room voices still are
            // (SAA-416), so a 1:1 call with room voices can be fixed.
            canFix: canName && (named || pending),
            hasNames: named,
            namingPending: pending,
            // A saved answer can be corrected (SAA-258); an unanswered call is
            // answered through its tray item instead. Not while its upload has
            // failed: the queue doesn't send that capture again, so a correction
            // would be written here and never reach the server.
            canChangeIdentity: !!identity && !(uploadEntry && uploadEntry.state === 'failed'),
            // Rename (SAA-135) asks the server, so only a capture it has: sent,
            // and not still processing.
            canRename: c.state !== 'pending' && !!(uploadEntry && uploadEntry.state === 'sent'),
            // The line a refused rename left under this row (main.js), if any.
            note: (opts.notes && typeof opts.notes[stem] === 'string') ? opts.notes[stem] : null,
        };
        row.line = identifyingLine(row);
        rows.push(row);
    }
    return rows;
}

// The trash view's rows (SAA-154): every capture with a trashed marker, newest
// first, with no age limit — a trashed meeting stays until it is restored or
// deleted. `partial` marks one whose files are already gone (a permanent
// delete interrupted part way): it can only be deleted again.
function listTrashed(dir) {
    const rows = [];
    for (const stem of trashedStems(dir)) {
        const startedAtMs = stemTimeMs(stem);
        if (!Number.isFinite(startedAtMs)) continue;
        const manifest = readJson(path.join(dir, `manifest-${stem}.json`));
        const marker = readJson(path.join(dir, `trashed-${stem}.json`));
        const trashedAtMs = marker && Date.parse(marker.trashed_at);
        rows.push({
            stem,
            startedAtMs,
            title: meetingTitle(dir, stem),
            participants: participantsFor(dir, stem),
            durationSec: durationSecFor(manifest),
            trashedAtMs: Number.isFinite(trashedAtMs) ? trashedAtMs : null,
            partial: !manifest,
        });
    }
    return rows;
}

// A list in order, cut into runs of at most `size`: main.js's changeTrash asks
// the server about the trash in these (SAA-262). Every item lands in exactly
// one run; an empty list gives none.
function inBatches(list, size) {
    const n = Number.isInteger(size) && size > 0 ? size : 1;
    const out = [];
    for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n));
    return out;
}

// The delete confirmation's list (SAA-262): the first `shown` lines, then
// "and N more" for the rest, so select-all over a full trash still fits on
// screen. The count is in the dialog's message.
function confirmationList(lines, shown = 10) {
    if (lines.length <= shown) return lines.slice();
    return [...lines.slice(0, shown), `and ${lines.length - shown} more`];
}

module.exports = { listMeetings, listTrashed, identifyingLine, inBatches, confirmationList, DAYS };
