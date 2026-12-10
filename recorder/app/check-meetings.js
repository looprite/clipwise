'use strict';

// Regression check for the recent-meetings rows (SAA-217). Made-up captures
// in a temporary folder (Architecture Decision 11); nothing real is read.
//
// Usage:
//   node check-meetings.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const { listMeetings } = require('./meetings.js');
const { lastMeeting } = require('./last-meeting.js');

// filterRows lives in the page's own script (SAA-243 window hardening). It is
// taken from that file's text and run here, so the filter cases below exercise
// the copy the window runs. Not found is a throw, and the run exits non-zero.
function pageFunction(file, name) {
    const src = fs.readFileSync(path.join(__dirname, file), 'utf8');
    const m = new RegExp(`\\n( *)function ${name}\\([\\s\\S]*?\\n\\1\\}\\n`).exec(src);
    if (!m) throw new Error(`${name} not found in ${file}`);
    return new Function(`${m[0]}\nreturn ${name};`)();
}
const filterRows = pageFunction('meetings-page.js', 'filterRows');

let failed = 0;
function check(name, ok, detail = '') {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `\n      ${detail}`}`);
    if (!ok) failed++;
}

const NOW = Date.parse('2026-03-06T20:00:00Z'); // a Friday, made up
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipwise-meetings-check-'));
const w = (name, doc) => fs.writeFileSync(path.join(dir, name), JSON.stringify(doc));

function capture(stem, o = {}) {
    w(`manifest-${stem}.json`, {
        started_at: stem,
        trigger_app: o.app === undefined ? { key: 'k', name: 'Google Chrome' } : o.app,
        tracks: [{ duration_s: o.duration ?? 600 }, { duration_s: (o.duration ?? 600) - 0.02 }],
    });
    w(`pipeline-${stem}.json`, {
        db_recording_id: o.noDb ? null : `rid-${stem}`,
        updated_at: new Date(NOW - (o.updatedAgoMs ?? 3600e3)).toISOString(),
        steps: {
            transcribe: { state: o.transcribe || 'ok' },
            ingest: { state: o.ingest || 'ok' },
            ...(o.diarize ? { diarize: { state: o.diarize } } : {}),
        },
    });
    if (o.lines !== null) w(`transcript-${stem}.json`, { segments: Array.from({ length: o.lines ?? 5 }, () => ({})) });
    if (o.title) w(`calendar-match-${stem}.json`, { title: o.title, invitees: o.invitees || [] });
    if (o.identity) w(`identity-${stem}.json`, o.identity);
    if (o.voices) w(`voices-${stem}.json`, { voices: [] });
    if (o.voiceNames) w(`voice-names-${stem}.json`, { voices: [] });
}

// Mon 4 Mar .. Fri 6 Mar, made-up times (UTC)
capture('2026-02-26T15-00-00Z', { title: 'Too Old' });                                        // 8+ days back
capture('2026-03-02T15-00-00Z', {                                                            // group call, voices unnamed
    title: 'Made-Up Sync', duration: 840, voices: true,
    identity: { self: { name: 'Jon Example' }, guests: [{ name: 'Alice Example' }, { name: 'Bob Example' }, { name: 'Jon Example' }], scope: 'work' },
});
capture('2026-03-03T19-00-00Z', {                                                            // 1:1 on FaceTime, personal
    app: { key: 'com.apple.avconferenced', name: 'avconferenced' }, duration: 305,
    identity: { self: { name: 'Jon Example' }, guests: [{ name: 'Carol Example' }], scope: 'personal' },
});
capture('2026-03-04T14-00-00Z', { duration: 36, lines: 0, transcribe: 'skipped' });          // no speech
capture('2026-03-04T21-30-00Z', { ingest: 'failed', noDb: true, lines: null });              // failed
capture('2026-03-05T18-00-00Z', { title: 'Named Group', voices: true, voiceNames: true, duration: 4000,
    identity: { self: { name: 'Jon Example' }, guests: [{ name: 'Dan Example' }, { name: 'Eve Example' }] } });
capture('2026-03-06T19-58-00Z', { ingest: 'pending', noDb: true, lines: null, transcribe: 'ok', updatedAgoMs: 60e3 }); // processing now

const rows = listMeetings(dir, NOW);
const byStem = Object.fromEntries(rows.map((r) => [r.stem, r]));

check('newest first, only the past 7 days (6 rows, the old one left out)',
    rows.length === 6 && rows[0].stem === '2026-03-06T19-58-00Z' && !byStem['2026-02-26T15-00-00Z'],
    rows.map((r) => r.stem).join(' '));
check('states, newest first: pending, ready, failed, nospeech, ready, ready',
    rows.map((r) => r.state).join(',') === 'pending,ready,failed,nospeech,ready,ready',
    rows.map((r) => r.state).join(','));

const g = byStem['2026-03-02T15-00-00Z'];
check('group call: title, participants without the person themselves, people count',
    g.title === 'Made-Up Sync' && g.participants.join(',') === 'Alice Example,Bob Example' && g.people === 3, JSON.stringify(g));
check('group call: duration, work, voices not named yet; line is the state note only',
    g.durationSec > 839 && g.scope === 'work' && g.namingPending === true && g.canFix === true &&
    g.line === 'voices not named yet', g.line);
const named = byStem['2026-03-05T18-00-00Z'];
check('named group call: Fix names on, no "not named" note', named.canFix && !named.namingPending && !/not named/.test(named.line), named.line);
const one = byStem['2026-03-03T19-00-00Z'];
check('1:1: personal, Fix names off, untitled, empty third line',
    one.scope === 'personal' && one.canFix === false && one.title === null && one.line === '', one.line);
const none = byStem['2026-03-04T14-00-00Z'];
check('no speech: says so, cannot save', none.state === 'nospeech' && !none.canSave && none.line.startsWith('No speech captured'), none.line);
const bad = byStem['2026-03-04T21-30-00Z'];
check('failed capture: says so', bad.state === 'failed' && bad.line.startsWith("Couldn't be processed"), bad.line);
check('processing: says so, cannot save yet', rows[0].state === 'pending' && !rows[0].canSave && rows[0].line.startsWith('Still processing'), rows[0].line);

check('no ready row\'s line names an app, "Started manually", Personal/Work or a people count',
    rows.every((r) => !/Chrome|FaceTime|Started manually|Personal|Work|people/.test(r.line)), rows.map((r) => r.line).join(' | '));
const stemsOf = (f) => filterRows(rows, f).map((r) => r.stem).sort().join(',');
const scoped = (sc) => rows.filter((r) => r.scope === sc).map((r) => r.stem).sort().join(',');
check('filter All: every row', filterRows(rows, 'all').length === rows.length);
check('filter Work: only Work rows (the group call)', stemsOf('work') === scoped('work') && stemsOf('work') === '2026-03-02T15-00-00Z', stemsOf('work'));
check('filter Personal: only Personal rows (the 1:1)', stemsOf('personal') === scoped('personal') && stemsOf('personal') === '2026-03-03T19-00-00Z', stemsOf('personal'));
check('rows with no scope recorded show under All only',
    rows.filter((r) => r.scope === null).length === 4 &&
    rows.filter((r) => r.scope === null).every((r) => filterRows(rows, 'all').includes(r) && !filterRows(rows, 'work').includes(r) && !filterRows(rows, 'personal').includes(r)));

const sig = rows.filter((r) => r.state !== 'pending').map((r) => [r.title, r.participants.join('+'), r.startedAtMs, r.durationSec, r.line].join('|'));
check('every row is distinguishable from its own fields', new Set(sig).size === sig.length);

// The same classification as the tray item.
const lm = lastMeeting(dir, NOW);
check('the tray item and the window agree on the newest capture', lm.state === 'pending' && lm.stem === rows[0].stem, JSON.stringify(lm));
fs.rmSync(path.join(dir, 'pipeline-2026-03-06T19-58-00Z.json'));
fs.rmSync(path.join(dir, 'manifest-2026-03-06T19-58-00Z.json'));
check('without the processing capture, the tray item is the newest ready meeting',
    lastMeeting(dir, NOW).stem === '2026-03-05T18-00-00Z');

// Diarize readiness: a group call is not ready until diarize has finished.
{
    const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'clipwise-meetings-diarize-'));
    // capture() writes to `dir`; point it at d2 for these.
    const writeTo = (stem, o) => {
        const keep = fs.readdirSync(dir);
        capture(stem, o);
        for (const f of fs.readdirSync(dir)) if (!keep.includes(f)) fs.renameSync(path.join(dir, f), path.join(d2, f));
    };
    const stateOf = (stem, o, now = NOW) => { for (const f of fs.readdirSync(d2)) fs.rmSync(path.join(d2, f)); writeTo(stem, o); const r = listMeetings(d2, now)[0]; return { state: r.state, canSave: r.canSave, line: r.line, last: lastMeeting(d2, now) }; };
    const S = '2026-03-06T18-00-00Z';
    let r = stateOf(S, { diarize: 'pending', updatedAgoMs: 60e3 });
    check('diarize pending -> not ready (window row)', r.state === 'pending' && !r.canSave && r.line.startsWith('Still processing'), JSON.stringify(r));
    check('diarize pending -> not ready (tray item)', r.last && r.last.state === 'pending', JSON.stringify(r.last));
    r = stateOf(S, { diarize: 'running', updatedAgoMs: 60e3 });
    check('diarize running -> not ready', r.state === 'pending' && !r.canSave, JSON.stringify(r));
    for (const st of ['ok', 'skipped', 'failed']) {
        r = stateOf(S, { diarize: st, updatedAgoMs: 60e3 });
        check(`diarize ${st} -> ready`, r.state === 'ready' && r.canSave && r.last && r.last.state === 'ready', JSON.stringify(r));
    }
    r = stateOf(S, { updatedAgoMs: 60e3 });
    check('no diarize step on a finished record -> ready', r.state === 'ready' && r.canSave && r.last.state === 'ready', JSON.stringify(r));
    r = stateOf(S, { diarize: 'pending', updatedAgoMs: 3 * 3600e3 });
    check('diarize left pending by a crashed pipeline (3 h) is not waited for', r.state === 'failed' && r.last === null, JSON.stringify(r));
    r = stateOf(S, { diarize: 'pending', updatedAgoMs: 60e3, lines: 0 });
    check('no speech stays no speech whatever diarize says', r.state === 'nospeech', JSON.stringify(r));
    fs.rmSync(d2, { recursive: true, force: true });
}

// ---- the trash (SAA-154) -----------------------------------------------------
// A capture with a trashed-<stem>.json marker is absent from the window's rows
// and from every per-capture selection, and listed only by listTrashed.
// Restoring (the marker going) brings it all back.
{
    const { listTrashed } = require('./meetings.js');
    const ia = require('./identity-answer.js');
    const t3 = fs.mkdtempSync(path.join(os.tmpdir(), 'clipwise-trash-meetings-check-'));
    const tw = (name, doc) => fs.writeFileSync(path.join(t3, name), JSON.stringify(doc));
    const tcap = (stem, extra = {}) => {
        tw(`manifest-${stem}.json`, { started_at: stem, tracks: [{ duration_s: 600 }] });
        tw(`pipeline-${stem}.json`, {
            db_recording_id: `rid-${stem}`,
            updated_at: new Date(NOW - 3600e3).toISOString(),
            steps: { transcribe: { state: 'ok' }, ingest: { state: 'ok' } },
        });
        tw(`transcript-${stem}.json`, { segments: [{}, {}] });
        for (const [name, doc] of Object.entries(extra)) tw(name.replace('<s>', stem), doc);
    };
    const R1 = '2026-03-02T15-00-00Z', R2 = '2026-03-03T15-00-00Z', R3 = '2026-03-04T15-00-00Z';
    tcap(R1, { 'voice-names-<s>.json': {} });
    tcap(R2, { 'voices-<s>.json': {}, 'identity-later-<s>.json': {} });
    tcap(R3, { 'voice-names-<s>.json': {}, 'voices-<s>.json': {} });
    const mark = (stem) => tw(`trashed-${stem}.json`, { stem, source_id: `src-${stem}`, trashed_at: '2026-03-05T12:00:00.000Z' });
    const unmark = (stem) => fs.rmSync(path.join(t3, `trashed-${stem}.json`));
    const stemsOf = (rs) => rs.map((r) => r.stem).join(' ');

    // positive controls: nothing is trashed yet, everything is found
    check('trash: before any marker, the window lists all three, newest first', stemsOf(listMeetings(t3, NOW)) === `${R3} ${R2} ${R1}`, stemsOf(listMeetings(t3, NOW)));
    check('trash: before any marker, Save transcript names the newest', lastMeeting(t3, NOW).stem === R3);
    check('trash: before any marker, the selectors find the newest', ia.mostRecentNamedStem(t3) === R3 && ia.mostRecentCaptureStem(t3) === R3);
    check('trash: before any marker, the tray lists the pending identity and naming items',
        ia.pendingIdentityStems(t3).join() === R2 && ia.pendingVoiceNamingStems(t3).join() === R2, `${ia.pendingIdentityStems(t3)} / ${ia.pendingVoiceNamingStems(t3)}`);
    check('trash: the trash view is empty', listTrashed(t3).length === 0);

    mark(R3);
    check('trashed: gone from the window rows', stemsOf(listMeetings(t3, NOW)) === `${R2} ${R1}`, stemsOf(listMeetings(t3, NOW)));
    check('trashed: Save transcript names the previous meeting, not the trashed one', lastMeeting(t3, NOW).stem === R2, JSON.stringify(lastMeeting(t3, NOW)));
    check('trashed: Fix speaker names\' candidate and the newest-capture check skip it', ia.mostRecentNamedStem(t3) === R1 && ia.mostRecentCaptureStem(t3) === R2, `${ia.mostRecentNamedStem(t3)} ${ia.mostRecentCaptureStem(t3)}`);
    const tr = listTrashed(t3);
    check('trashed: the trash view lists it, with when it was trashed and not partial',
        tr.length === 1 && tr[0].stem === R3 && tr[0].trashedAtMs === Date.parse('2026-03-05T12:00:00.000Z') && tr[0].partial === false, JSON.stringify(tr));

    mark(R2);
    check('trashed: a trashed capture is dropped from the pending identity and naming items',
        ia.pendingIdentityStems(t3).length === 0 && ia.pendingVoiceNamingStems(t3).length === 0, `${ia.pendingIdentityStems(t3)} / ${ia.pendingVoiceNamingStems(t3)}`);
    mark(R1);
    check('trashed: with all three trashed there is nothing to save and the window is empty', lastMeeting(t3, NOW) === null && listMeetings(t3, NOW).length === 0);
    check('trashed: all three are in the trash view, newest first', stemsOf(listTrashed(t3)) === `${R3} ${R2} ${R1}`, stemsOf(listTrashed(t3)));

    for (const s of [R1, R2, R3]) unmark(s);
    check('restored: the window, Save transcript, selectors and tray items all find them again',
        stemsOf(listMeetings(t3, NOW)) === `${R3} ${R2} ${R1}` && lastMeeting(t3, NOW).stem === R3 &&
        ia.mostRecentNamedStem(t3) === R3 && ia.mostRecentCaptureStem(t3) === R3 &&
        ia.pendingIdentityStems(t3).join() === R2 && listTrashed(t3).length === 0);

    // A permanent delete interrupted after the files: only the marker is left.
    const GONE = '2026-03-01T09-00-00Z';
    mark(GONE);
    const g = listTrashed(t3);
    check('a marker alone (files already deleted) is listed as partial, and is not a meeting row',
        g.length === 1 && g[0].stem === GONE && g[0].partial === true && g[0].title === null && !listMeetings(t3, NOW).some((r) => r.stem === GONE), JSON.stringify(g));
    unmark(GONE);

    // Which rows can be sent to the trash: anything but a capture still in flight.
    const P = '2026-03-06T19-58-00Z'; // processing right now
    tw(`manifest-${P}.json`, { started_at: P, tracks: [{ duration_s: 60 }] });
    tw(`pipeline-${P}.json`, { db_recording_id: null, updated_at: new Date(NOW - 60e3).toISOString(), steps: { transcribe: { state: 'ok' }, ingest: { state: 'pending' } } });
    const N = '2026-03-04T14-00-00Z'; // no speech
    tw(`manifest-${N}.json`, { started_at: N, tracks: [{ duration_s: 36 }] });
    tw(`pipeline-${N}.json`, { db_recording_id: `rid-${N}`, updated_at: new Date(NOW - 3600e3).toISOString(), steps: { transcribe: { state: 'skipped' }, ingest: { state: 'ok' } } });
    tw(`transcript-${N}.json`, { segments: [] });
    const F = '2026-03-04T21-30-00Z'; // failed
    tw(`manifest-${F}.json`, { started_at: F, tracks: [{ duration_s: 60 }] });
    tw(`pipeline-${F}.json`, { db_recording_id: null, updated_at: new Date(NOW - 3600e3).toISOString(), steps: { transcribe: { state: 'ok' }, ingest: { state: 'failed' } } });
    const canTrash = Object.fromEntries(listMeetings(t3, NOW).map((r) => [r.state, r.canTrash]));
    check('canTrash: ready, no speech and failed can be trashed; a capture still processing cannot',
        canTrash.ready === true && canTrash.nospeech === true && canTrash.failed === true && canTrash.pending === false, JSON.stringify(canTrash));
    fs.rmSync(t3, { recursive: true, force: true });
}

// ---- the naming window's stop message (SAA-195, SAA-227) ---------------------
// stopMessageFor reads only the pipeline record. A capture-pipeline record
// (pipeline: "capture") has no ingest step and no model_revision; a direct
// record is read as it always was.
{
    const { stopMessageFor } = require('./voice-naming-wait.js');
    const ONE = 'Only one other voice on this call — nothing to name.';
    const CANT = "Couldn't separate the voices on this call.";
    const cap = (steps) => ({ pipeline: 'capture', steps });
    const ok = (detail) => ({ state: 'ok', detail });

    check('capture: the classifier refused it (diarize never ran) -> couldn\'t separate',
        stopMessageFor(cap({ transcribe: ok({}), classify: { state: 'failed' }, diarize: { state: 'pending' } })) === CANT);
    check('capture: diarize ran and found one voice, no naming data -> one other voice',
        stopMessageFor(cap({ transcribe: ok({}), classify: ok({}), diarize: ok({ voices_found: 1, naming_data: false }) })) === ONE);
    check('capture: diarize ran and found no voice -> one other voice',
        stopMessageFor(cap({ transcribe: ok({}), classify: ok({}), diarize: ok({ voices_found: 0, naming_data: false }) })) === ONE);
    check('capture: diarize found three voices but no naming data (them excluded, or naming_error) -> couldn\'t separate',
        stopMessageFor(cap({ transcribe: ok({}), classify: ok({}), diarize: ok({ voices_found: 3, naming_data: false, naming_error: 'ffmpeg missing' }) })) === CANT);
    check('capture: diarize skipped (the tool could not run) -> couldn\'t separate',
        stopMessageFor(cap({ transcribe: ok({}), classify: ok({}), diarize: { state: 'skipped', detail: { reason: 'diarize tool failed' } } })) === CANT);
    check('capture: still running (diarize pending, nothing failed) -> keep waiting',
        stopMessageFor(cap({ transcribe: { state: 'running' }, classify: { state: 'pending' }, diarize: { state: 'pending' } })) === null);
    check('capture: transcribe failed before diarize -> couldn\'t separate, as before',
        stopMessageFor(cap({ transcribe: { state: 'failed' }, classify: { state: 'pending' }, diarize: { state: 'pending' } })) === CANT);

    // A direct record (no `pipeline` key) is unchanged: diarize "ok" means it split
    // and naming data is still coming, so the window keeps waiting; a skip with a
    // model_revision is the one-voice case; ingest failing is couldn't-separate.
    const direct = (steps) => ({ db_recording_id: 'r', steps });
    check('direct: diarize ok (a split, naming data on its way) -> keep waiting, unchanged',
        stopMessageFor(direct({ transcribe: ok({}), ingest: ok({}), diarize: ok({ voices_found: 3 }) })) === null);
    check('direct: diarize skipped with a model_revision -> one other voice, unchanged',
        stopMessageFor(direct({ transcribe: ok({}), ingest: ok({}), diarize: { state: 'skipped', detail: { model_revision: 'm1' } } })) === ONE);
    check('direct: ingest failed before diarize -> couldn\'t separate, unchanged',
        stopMessageFor(direct({ transcribe: ok({}), ingest: { state: 'failed' }, diarize: { state: 'pending' } })) === CANT);
}

// ---- the server's calendar match (SAA-227 part F, decisions 15, 18 and 29) ----
// Two captures the capture pipeline handled and sent, neither with an identity
// answer. Each reply is one GET /captures/:captureId/jobs can return: the server
// sends `calendar` only once a match job is done. main.js pollJobStates writes
// the calendar with writeCalendarMatchFile and keeps jobStateOf's state on the
// queue entry; the window and the tray read both back.
//   M  extraction done, the match done, with its calendar. Bob has no name in
//      Google, so the server sent his address.
//   F  extraction done, the match failed (its retries used up), no calendar.
{
    const lm = require('./last-meeting.js');
    const c4 = fs.mkdtempSync(path.join(os.tmpdir(), 'clipwise-meetings-calendar-check-'));
    const Q = path.join(c4, 'upload-queue');
    fs.mkdirSync(Q);
    const cw = (name, doc) => fs.writeFileSync(path.join(c4, name), JSON.stringify(doc));
    const has = typeof lm.writeCalendarMatchFile === 'function' && typeof lm.jobStateOf === 'function';
    // As pollJobStates handles a reply: the calendar written, the folded state kept.
    const sent = (stem, n, reply) => {
        cw(`manifest-${stem}.json`, { started_at: stem, recording_id: `A1B2C3D4-0000-4000-8000-00000000000${n}`, tracks: [{ duration_s: 1800 }] });
        cw(`pipeline-${stem}.json`, { pipeline: 'capture', updated_at: new Date(NOW - 3600e3).toISOString(), steps: { transcribe: { state: 'ok' }, classify: { state: 'ok' } } });
        cw(`transcript-${stem}.json`, { segments: [{}, {}, {}] });
        const wrote = has ? lm.writeCalendarMatchFile(c4, stem, reply.calendar) : false;
        const jobState = has ? lm.jobStateOf(reply.jobs) : '(no jobStateOf in last-meeting.js)';
        fs.writeFileSync(path.join(Q, `${stem}.json`), JSON.stringify({ stem, state: 'sent', sentAt: new Date(NOW - 3000e3).toISOString(), recordingId: `rid-${n}`, jobState }));
        return { wrote, jobState };
    };
    const M = '2026-03-06T16-00-00Z';
    const F = '2026-03-06T17-00-00Z';
    const m = sent(M, 1, {
        jobs: [{ kind: 'extract', state: 'done', attempts: 1 }, { kind: 'match', state: 'done', attempts: 1 }],
        calendar: { title: 'Made-Up Planning', invitees: [{ name: 'Ann Example' }, { name: 'bob@example.test' }] },
    });
    const f = sent(F, 2, {
        jobs: [{ kind: 'extract', state: 'done', attempts: 1 }, { kind: 'match', state: 'failed', attempts: 3 }],
        calendar: null,
    });
    const rows = listMeetings(c4, NOW, undefined, { uploadQueueDir: Q });
    const rowM = rows.find((r) => r.stem === M);
    const rowF = rows.find((r) => r.stem === F);
    const tray = lastMeeting(c4, NOW, { uploadQueueDir: Q });

    check('server calendar match: a capture with no identity answer shows the event title and its invitees as participants, the one with no name by address',
        m.wrote === true && !!rowM && rowM.title === 'Made-Up Planning' && rowM.participants.join(',') === 'Ann Example,bob@example.test',
        JSON.stringify({ wrote: m.wrote, title: rowM && rowM.title, participants: rowM && rowM.participants }));
    check('a failed match job does not show the capture as failed: extraction done is ready, in the window and the tray',
        f.jobState === 'done' && f.wrote === false && !!rowF && rowF.state === 'ready' && rowF.canSave === true && rowF.title === null && !!tray && tray.state === 'ready' && tray.stem === F,
        JSON.stringify({ jobState: f.jobState, wrote: f.wrote, row: rowF && rowF.state, title: rowF && rowF.title, tray: tray && [tray.state, tray.stem === F ? 'F' : tray.stem] }));
    fs.rmSync(c4, { recursive: true, force: true });
}

// ---- a sent capture is ready once the server has stored it (SAA-370 step 1) ---
// What the server's extraction job is doing no longer decides it: a capture sent
// with the server's recording id is ready whether its jobs have not been asked
// about yet, are running, failed, are none, or went unconfirmed ("stale",
// SAA-183). Only a server that no longer has it ("gone") or an upload the server
// refused makes it "Couldn't be processed", and one still waiting to be sent is
// "Still processing". Every capture: every step ok, transcript lines.
//   NJ    sent, jobs not asked about yet
//   RUN   sent, jobs running (the newest capture, for lastMeeting)
//   JF    sent, jobs failed on the server
//   NONE  sent, no jobs on the server
//   S     sent, jobs stale
//   G     sent, the server no longer has it
//   R     refused by the server (409)
//   Q     queued, not sent yet
{
    const lm = require('./last-meeting.js');
    const c5 = fs.mkdtempSync(path.join(os.tmpdir(), 'clipwise-meetings-stale-check-'));
    const QDIR = path.join(c5, 'upload-queue');
    fs.mkdirSync(QDIR);
    const cw = (name, doc) => fs.writeFileSync(path.join(c5, name), JSON.stringify(doc));
    const sentCapture = (stem, entry) => {
        cw(`manifest-${stem}.json`, { started_at: stem, tracks: [{ duration_s: 1800 }] });
        cw(`pipeline-${stem}.json`, { pipeline: 'capture', updated_at: new Date(NOW - 3600e3).toISOString(), steps: { transcribe: { state: 'ok' }, classify: { state: 'ok' }, diarize: { state: 'ok' } } });
        cw(`transcript-${stem}.json`, { segments: [{}, {}, {}] });
        fs.writeFileSync(path.join(QDIR, `${stem}.json`), JSON.stringify({ stem, sentAt: new Date(NOW - 3000e3).toISOString(), ...entry }));
    };
    const Q = '2026-03-06T12-00-00Z', S = '2026-03-06T13-00-00Z', JF = '2026-03-06T14-00-00Z', R = '2026-03-06T15-00-00Z';
    const NJ = '2026-03-06T16-00-00Z', NONE = '2026-03-06T17-00-00Z', G = '2026-03-06T18-00-00Z', RUN = '2026-03-06T19-00-00Z';
    const sent = (id, jobState) => ({ state: 'sent', lastStatus: 201, recordingId: `rid-${id}`, jobState, matchPending: false });
    sentCapture(NJ, sent('nj', null));
    sentCapture(RUN, sent('run', 'running'));
    sentCapture(JF, sent('jf', 'failed'));
    sentCapture(NONE, sent('none', 'none'));
    sentCapture(S, sent('s', 'stale'));
    sentCapture(G, sent('g', 'gone'));
    sentCapture(R, { state: 'failed', lastStatus: 409, recordingId: null, jobState: null });
    sentCapture(Q, { state: 'queued', attempts: 0, recordingId: null, jobState: null });
    const rows = Object.fromEntries(listMeetings(c5, NOW, undefined, { uploadQueueDir: QDIR }).map((r) => [r.stem, r]));
    const shown = (r) => JSON.stringify(r && { state: r.state, line: r.line, canSave: r.canSave });
    const ready = (r) => !!r && r.state === 'ready' && r.canSave === true && r.line === '';
    for (const [name, stem] of [
        ['NJ sent, jobs not asked about yet', NJ],
        ['RUN sent, jobs running', RUN],
        ['JF sent, jobs failed on the server', JF],
        ['NONE sent, no jobs on the server', NONE],
        ['S sent, jobs stale (SAA-183)', S],
    ]) {
        check(`SAA-370: ${name} -> ready, Save transcript on, no state line`, ready(rows[stem]), shown(rows[stem]));
    }
    check('SAA-370 G: sent, the server no longer has it -> "Couldn\'t be processed"',
        !!rows[G] && rows[G].state === 'failed' && rows[G].line.startsWith("Couldn't be processed"), shown(rows[G]));
    check('control R: refused by the server (409) -> "Couldn\'t be processed"',
        !!rows[R] && rows[R].state === 'failed' && rows[R].line.startsWith("Couldn't be processed"), shown(rows[R]));
    check('control Q: queued, not sent yet -> "Still processing"',
        !!rows[Q] && rows[Q].state === 'pending' && rows[Q].line === 'Still processing', shown(rows[Q]));
    const last = lm.lastMeeting(c5, NOW, { uploadQueueDir: QDIR });
    check('SAA-370: lastMeeting gives the newest capture (RUN, jobs running) as ready, with its recording id',
        !!last && last.state === 'ready' && last.stem === RUN && last.recordingId === 'rid-run',
        JSON.stringify(last && { state: last.state, stem: last.stem === RUN ? 'RUN' : last.stem, recordingId: last.recordingId }));

    // The poll decision, driven as pollJobStates drives it: each ask at the time
    // the entry says it is next due (every 20 s when it says nothing), no reply
    // for 16 minutes, then a reply that the jobs are done.
    const has = typeof lm.jobPollStep === 'function';
    let e = { stem: S, state: 'sent', sentAt: new Date(NOW).toISOString(), recordingId: 'rid-s', jobState: null, matchPending: false };
    const end = NOW + 16 * 60e3;
    let t = NOW;
    let unanswered = 0;
    if (has) {
        for (;;) {
            const due = Date.parse(e.nextJobPollAt);
            t = Number.isFinite(due) ? due : t + 20e3;
            if (t >= end) break;
            e = lm.jobPollStep(e, { status: null, json: { error: 'ECONNREFUSED' } }, t);
            unanswered++;
        }
        e = lm.jobPollStep(e, { status: 200, json: { jobs: [{ kind: 'extract', state: 'done', attempts: 1 }] } }, end);
    }
    check('SAA-183: 16 minutes of no replies, then 200 done -> done',
        has && e.jobState === 'done', has ? `${unanswered} asks with no reply, then jobState=${e.jobState}` : '(no jobPollStep in last-meeting.js)');

    // The other half of the limit, unchanged: a server that answers on every ask
    // that the extraction is still running is given up on as stale.
    let a = { stem: S, state: 'sent', sentAt: new Date(NOW).toISOString(), recordingId: 'rid-s', jobState: null, matchPending: false };
    let gaveUp = null;
    let answered = 0;
    if (has) {
        const running = { status: 200, json: { jobs: [{ kind: 'extract', state: 'running', attempts: 1 }] } };
        for (let at = NOW + 20e3; at <= end; at += 20e3) {
            if (a.jobState === 'stale') break;
            ({ gaveUp, ...a } = lm.jobPollStep(a, running, at));
            answered++;
        }
    }
    check('SAA-183 control: 16 minutes of 200 with the extract job running on every ask -> stale, gave up on the jobs',
        has && a.jobState === 'stale' && gaveUp === 'jobs', has ? `${answered} answered asks, jobState=${a.jobState} gaveUp=${gaveUp}` : '(no jobPollStep in last-meeting.js)');
    fs.rmSync(c5, { recursive: true, force: true });
}

// ---- the tray's pipeline failure after a recovery pass (SAA-238) --------------
// main.js startRecovery, when the pass it started for a failed capture exits,
// withdraws the tray's failure if failureResolved says so. T is when the pass
// was triggered.
//   OK  the capture's record shows every step ok, and there is no recovery file
//       (the pass found nothing to re-run)
//   RR  recovery re-ran it: its recovery file says "recovered" after T, and its
//       record shows every step ok
//   BAD its record still shows a failed step, and there is no recovery file
//   NO  its record has no steps, and there is no recovery file
{
    const lm = require('./last-meeting.js');
    const c6 = fs.mkdtempSync(path.join(os.tmpdir(), 'clipwise-meetings-recovery-check-'));
    const cw = (name, doc) => fs.writeFileSync(path.join(c6, name), JSON.stringify(doc));
    const T = NOW - 60e3;
    const record = (stem, steps) => cw(`pipeline-${stem}.json`, { pipeline: 'capture', updated_at: new Date(T + 30e3).toISOString(), steps });
    const allOk = { transcribe: { state: 'ok' }, classify: { state: 'ok' }, diarize: { state: 'ok' } };
    const OK = '2026-03-06T10-00-00Z', RR = '2026-03-06T11-00-00Z', BAD = '2026-03-06T12-00-00Z', NO = '2026-03-06T09-00-00Z';
    record(NO, {});
    record(OK, allOk);
    record(RR, allOk);
    cw(`recovery-${RR}.json`, { last_action: 'recovered', last_action_at: new Date(T + 30e3).toISOString() });
    record(BAD, { transcribe: { state: 'ok' }, classify: { state: 'ok' }, diarize: { state: 'failed' } });
    const has = typeof lm.failureResolved === 'function';
    const resolved = (stem) => (has ? lm.failureResolved(c6, stem, T) : '(no failureResolved in last-meeting.js)');
    check('SAA-238: a failed stem whose record shows every step ok, with no recovery file, clears on the next pass',
        resolved(OK) === true, String(resolved(OK)));
    check('control: a stem recovery actually re-ran ("recovered" after the pass began) still clears',
        resolved(RR) === true, String(resolved(RR)));
    check('control: a stem whose record still shows a failed step, with no recovery file, does not clear',
        resolved(BAD) === false, String(resolved(BAD)));
    check('control: a stem whose record has no steps, with no recovery file, does not clear',
        resolved(NO) === false, String(resolved(NO)));
    fs.rmSync(c6, { recursive: true, force: true });
}

// ---- naming settled by a one-guest answer (SAA-255 part 1) --------------------
// A call whose identity answer names exactly one guest has nothing left to name:
// that guest is the other side. Diarize can still leave naming data for it.
//   ONE  voices, an identity answer naming one guest, no voice-names
//   TWO  voices, an identity answer naming two guests, no voice-names
//   NAM  voices, an identity answer naming two guests, and a voice-names answer
//   ON1  voices, an identity answer naming one guest, and a voice-names answer
{
    const ia = require('./identity-answer.js');
    const c7 = fs.mkdtempSync(path.join(os.tmpdir(), 'clipwise-meetings-naming-check-'));
    const cw = (name, doc) => fs.writeFileSync(path.join(c7, name), JSON.stringify(doc));
    const call = (stem, guests, named) => {
        cw(`manifest-${stem}.json`, { started_at: stem, tracks: [{ duration_s: 1800 }] });
        cw(`pipeline-${stem}.json`, { db_recording_id: `rid-${stem}`, updated_at: new Date(NOW - 3600e3).toISOString(), steps: { transcribe: { state: 'ok' }, ingest: { state: 'ok' }, diarize: { state: 'ok' } } });
        cw(`transcript-${stem}.json`, { segments: [{}, {}, {}] });
        cw(`voices-${stem}.json`, { voices: [{ voiceIndex: 1 }, { voiceIndex: 2 }] });
        cw(`identity-${stem}.json`, { self: { name: 'Jon Example' }, guests: guests.map((name) => ({ name })), scope: 'work' });
        if (named) cw(`voice-names-${stem}.json`, { voices: [] });
    };
    const ONE = '2026-03-05T10-00-00Z', TWO = '2026-03-05T11-00-00Z', NAM = '2026-03-05T12-00-00Z', ON1 = '2026-03-05T13-00-00Z';
    call(ONE, ['Ann Example'], false);
    call(ON1, ['Ann Example'], true);
    call(TWO, ['Ann Example', 'Bob Example'], false);
    call(NAM, ['Ann Example', 'Bob Example'], true);
    const rows = Object.fromEntries(listMeetings(c7, NOW).map((r) => [r.stem, r]));
    const tray = ia.pendingVoiceNamingStems(c7);
    const shown = (stem) => JSON.stringify({ state: rows[stem] && rows[stem].state, namingPending: rows[stem] && rows[stem].namingPending, canFix: rows[stem] && rows[stem].canFix, line: rows[stem] && rows[stem].line, inTray: tray.includes(stem) });
    check('SAA-255: voices, a one-guest identity and no voice-names -> not pending, not fixable, no tray item',
        !!rows[ONE] && rows[ONE].namingPending === false && rows[ONE].canFix === false && !/not named/.test(rows[ONE].line) && !tray.includes(ONE), shown(ONE));
    check('control: with two guests it stays pending (row and tray item)',
        !!rows[TWO] && rows[TWO].namingPending === true && rows[TWO].canFix === true && tray.includes(TWO), shown(TWO));
    check('control: with a voice-names answer it is not pending',
        !!rows[NAM] && rows[NAM].namingPending === false && !tray.includes(NAM), shown(NAM));
    check('control: a one-guest call with a voice-names answer keeps Fix names and is not pending',
        !!rows[ON1] && rows[ON1].canFix === true && rows[ON1].namingPending === false && !tray.includes(ON1), shown(ON1));
    fs.rmSync(c7, { recursive: true, force: true });
}

// SAA-255 part 2: the tray lists "Name voices" items the way it lists identity
// items, the 3 most recent calls from the last 7 days. Five two-guest calls
// pending naming, aged 1 hour, 1, 3, 6 and 8 days before NOW.
{
    const ia = require('./identity-answer.js');
    const c8 = fs.mkdtempSync(path.join(os.tmpdir(), 'clipwise-naming-cap-check-'));
    const cw = (name, doc) => fs.writeFileSync(path.join(c8, name), JSON.stringify(doc));
    const stemAgo = (ms) => new Date(NOW - ms).toISOString().slice(0, 19).replace(/:/g, '-') + 'Z';
    const DAY = 24 * 3600e3;
    const [H1, D1, D3, D6, D8] = [3600e3, DAY, 3 * DAY, 6 * DAY, 8 * DAY].map(stemAgo);
    for (const stem of [H1, D1, D3, D6, D8]) {
        cw(`manifest-${stem}.json`, { started_at: stem, tracks: [{ duration_s: 1800 }] });
        cw(`voices-${stem}.json`, { voices: [{ voiceIndex: 1 }, { voiceIndex: 2 }] });
        cw(`identity-${stem}.json`, { self: { name: 'Jon Example' }, guests: [{ name: 'Ann Example' }, { name: 'Bob Example' }], scope: 'work' });
    }
    const listed = ia.recentPendingVoiceNamingStems(c8, { now: NOW });
    check('SAA-255 part 2: of 5 pending calls, the tray lists the 3 newest within 7 days',
        listed.join() === [D3, D1, H1].join(), listed.join());
    const all = ia.pendingVoiceNamingStems(c8);
    check('control: all 5 calls are pending naming (the list before the cap)',
        all.join() === [D8, D6, D3, D1, H1].join(), all.join());
    const windowOnly = ia.recentPendingVoiceNamingStems(c8, { now: NOW, maxItems: 10 });
    check('control: with no 3-item cap, the 8-day call is still left out by the 7 days',
        windowOnly.join() === [D6, D3, D1, H1].join(), windowOnly.join());
    fs.rmSync(c8, { recursive: true, force: true });
}

// SAA-416: room voices in Recent meetings. Each a ready capture.
//   RO1  a 1:1 call (one guest), no naming data, room voices 3 and 4, no member
//   R12  a 12-09-like shape: call voices 1-4 named, voices 5 and 6 on the mic,
//        6 the member (picked by the print), 5 with no entry
//   RAN  the same with voice 5 answered (left unnamed)
//   RNL  a 1:1 call, a split without labels (0.1.202612062241), no naming data
//   RSO  a 1:1 call, a solo split (the member alone on the mic)
{
    const ia = require('./identity-answer.js');
    const c9 = fs.mkdtempSync(path.join(os.tmpdir(), 'clipwise-meetings-room-check-'));
    const cw = (name, doc) => fs.writeFileSync(path.join(c9, name), JSON.stringify(doc));
    const call = (stem, guests) => {
        cw(`manifest-${stem}.json`, { started_at: stem, tracks: [{ duration_s: 1800 }] });
        cw(`pipeline-${stem}.json`, { db_recording_id: `rid-${stem}`, updated_at: new Date(NOW - 3600e3).toISOString(), steps: { transcribe: { state: 'ok' }, ingest: { state: 'ok' }, diarize: { state: 'ok' } } });
        cw(`transcript-${stem}.json`, { segments: [{}, {}, {}] });
        cw(`identity-${stem}.json`, { self: { name: 'Jon Example' }, guests: guests.map((name) => ({ name })), scope: 'work' });
    };
    const split = (stem, { voices, member = null, solo = false, labels = true }) => cw(`mic-split-${stem}.json`, {
        version: 1, stem, own_print: member !== null, member_label: member === null ? null : 'S1', member_by: member === null ? null : (solo ? 'solo' : 'print'),
        split: { voices: voices.map((n) => ({ voiceIndex: n, totalSeconds: 30 })), memberVoiceIndex: member, solo }, lines: {},
        ...(labels ? { labels: Object.fromEntries(voices.map((n, k) => [String(n), `S${k + 1}`])) } : {}) });
    const names = (stem, list) => cw(`voice-names-${stem}.json`, { voice_names_version: 1, stem, voices: list.map(([voiceIndex, name]) => ({ voiceIndex, name })) });
    const RO1 = '2026-03-05T10-00-00Z', R12 = '2026-03-05T11-00-00Z', RAN = '2026-03-05T12-00-00Z', RNL = '2026-03-05T13-00-00Z', RSO = '2026-03-05T14-00-00Z';
    call(RO1, ['Ann Example']); split(RO1, { voices: [3, 4] });
    for (const s of [R12, RAN]) {
        call(s, ['Ann Example', 'Bob Example']);
        cw(`voices-${s}.json`, { voices: [1, 2, 3, 4].map((voiceIndex) => ({ voiceIndex })) });
        split(s, { voices: [5, 6], member: 6 });
    }
    names(R12, [[1, 'Ann Example'], [2, 'Bob Example'], [3, null], [4, null]]);
    names(RAN, [[1, 'Ann Example'], [2, 'Bob Example'], [3, null], [4, null], [5, null]]);
    call(RNL, ['Ann Example']); split(RNL, { voices: [3, 4], labels: false });
    call(RSO, ['Ann Example']); split(RSO, { voices: [3], member: 3, solo: true });
    const rows = Object.fromEntries(listMeetings(c9, NOW).map((r) => [r.stem, r]));
    const tray = ia.pendingVoiceNamingStems(c9);
    const shown = (stem) => JSON.stringify({ state: rows[stem] && rows[stem].state, namingPending: rows[stem] && rows[stem].namingPending, canFix: rows[stem] && rows[stem].canFix, line: rows[stem] && rows[stem].line, inTray: tray.includes(stem) });
    for (const s of [RO1, R12, RAN, RNL, RSO]) console.log(`      ${s}: ${shown(s)}`);
    check('SAA-416 m1: a room-only 1:1 call (one guest, room voices, no naming data) can be fixed, and says voices not named yet',
        !!rows[RO1] && rows[RO1].state === 'ready' && rows[RO1].canFix === true && rows[RO1].namingPending === true && rows[RO1].line === 'voices not named yet', shown(RO1));
    check('SAA-416 m2: a 12-09-like shape (call voices named, member picked by print, room voice 5 unanswered) is pending and can be fixed',
        !!rows[R12] && rows[R12].canFix === true && rows[R12].namingPending === true && rows[R12].line === 'voices not named yet', shown(R12));
    check('SAA-416 m3: control, room voice 5 answered too: not pending, Fix names kept',
        !!rows[RAN] && rows[RAN].canFix === true && rows[RAN].namingPending === false && rows[RAN].line === '', shown(RAN));
    check('SAA-416 m4: control, a split without labels and no naming data: nothing to fix, not pending',
        !!rows[RNL] && rows[RNL].canFix === false && rows[RNL].namingPending === false, shown(RNL));
    check('SAA-416 m5: control, a solo split on a 1:1 call: nothing to fix, not pending',
        !!rows[RSO] && rows[RSO].canFix === false && rows[RSO].namingPending === false, shown(RSO));
    check('SAA-416 m6: each row is pending exactly when the tray lists it',
        [RO1, R12, RAN, RNL, RSO].every((s) => !!rows[s] && rows[s].namingPending === tray.includes(s)), [RO1, R12, RAN, RNL, RSO].map(shown).join(' '));
    fs.rmSync(c9, { recursive: true, force: true });
}

// SAA-258: "Change attendees…" shows on a row with a saved answer,
// and not on one without or one whose upload has failed; and what a correction
// corrects (correctsFor). The server holds A. B1 is a correction made offline
// and never sent; B2 is made after it, and the queue sends only B2.
{
    const ia = require('./identity-rules.js');
    const c9 = fs.mkdtempSync(path.join(os.tmpdir(), 'clipwise-correct-identity-check-'));
    const q9 = path.join(c9, 'upload-queue');
    fs.mkdirSync(q9);
    const cw = (name, doc) => fs.writeFileSync(path.join(c9, name), JSON.stringify(doc));
    const call = (stem, identity, uploadState) => {
        cw(`manifest-${stem}.json`, { started_at: stem, tracks: [{ duration_s: 1800 }] });
        cw(`pipeline-${stem}.json`, { db_recording_id: `rid-${stem}`, updated_at: new Date(NOW - 3600e3).toISOString(), steps: { transcribe: { state: 'ok' }, ingest: { state: 'ok' } } });
        cw(`transcript-${stem}.json`, { segments: [{}, {}, {}] });
        if (identity) cw(`identity-${stem}.json`, identity);
        if (uploadState) fs.writeFileSync(path.join(q9, `${stem}.json`), JSON.stringify({ stem, state: uploadState, lastStatus: uploadState === 'failed' ? 422 : 201 }));
    };
    const answerFor = (stem) => ia.buildAnswerDoc({ stem, recordingId: 'r', names: ['Ann Example'], selfName: 'Jon Example', scope: 'work' });
    const ANS = '2026-03-05T10-00-00Z', NONE = '2026-03-05T11-00-00Z', FAILED = '2026-03-05T12-00-00Z';
    call(ANS, answerFor(ANS), 'sent');
    call(NONE, null, 'sent');
    call(FAILED, answerFor(FAILED), 'failed');
    const rows = Object.fromEntries(listMeetings(c9, NOW, undefined, { uploadQueueDir: q9 }).map((r) => [r.stem, r]));
    const can = (stem) => JSON.stringify(rows[stem] && rows[stem].canChangeIdentity);
    check('SAA-258: a call with a saved answer, sent, offers "Change attendees…"',
        !!rows[ANS] && rows[ANS].canChangeIdentity === true, can(ANS));
    check('control: a call with no saved answer does not', !!rows[NONE] && rows[NONE].canChangeIdentity === false, can(NONE));
    check('SAA-258: a call with a saved answer whose upload failed does not (the queue would never send the correction)',
        !!rows[FAILED] && rows[FAILED].canChangeIdentity === false, can(FAILED));
    check('SAA-258: a correction carries corrects in the answer file, a first answer does not',
        ia.buildAnswerDoc({ stem: ANS, names: [], corrects: 'A' }).corrects === 'A' && !('corrects' in ia.buildAnswerDoc({ stem: ANS, names: [] })));
    fs.rmSync(c9, { recursive: true, force: true });

    // The menu item's wording (SAA-221): the page as text, its markup and its
    // script (meetings-page.js since SAA-243's CSP moved it out) as one.
    const page = ['meetings.html', 'meetings-page.js'].map((f) => fs.readFileSync(path.join(__dirname, f), 'utf8')).join('\n');
    const OLD = 'Change who was on this call';
    check('SAA-221: the ⋯ menu item reads "Change attendees…"',
        page.includes("el('button', null, 'Change attendees…')"));
    check('SAA-221: the old wording is gone from meetings.html', !page.includes(OLD));
    {
        // The window's files in the bundle: its page, the module main.js
        // requires, and its script and preload (SAA-243 window hardening).
        const build = fs.readFileSync(path.join(__dirname, 'build-app.sh'), 'utf8');
        const files = ['meetings.html', 'meetings.js', 'meetings-page.js', 'meetings-preload.js'];
        const missing = files.filter((f) => !build.includes(`cp "$APP_SRC/${f}" "$C/Resources/app/${f}"`));
        check('build-app.sh copies meetings.html, meetings.js, meetings-page.js and meetings-preload.js into the bundle',
            missing.length === 0, missing.join(', '));
    }
    check('control: the same includes() finds the old wording planted in a copy of that text',
        `${page}\n          const c = el('button', null, 'Change who was on this call…');\n`.includes(OLD));

    const A = { answered_at: 'A' };
    const B1 = { answered_at: 'B1', corrects: 'A' };
    // Refused as stale: corrects an answer the server never held. The server
    // still holds A, the last one it accepted.
    const R = { answered_at: 'R', corrects: 'X' };
    check('SAA-258: correcting the accepted answer A corrects A', ia.correctsFor(A, 'A') === 'A', String(ia.correctsFor(A, 'A')));
    check('SAA-258: B2 after B1, which the server never accepted, corrects A', ia.correctsFor(B1, 'A') === 'A', String(ia.correctsFor(B1, 'A')));
    check('control: the answer on disk alone would give B1, which the server would refuse (check-identity-correction o)', B1.answered_at === 'B1' && ia.correctsFor(B1, 'A') !== B1.answered_at);
    check('SAA-258: B2 after B1 was accepted corrects B1', ia.correctsFor(B1, 'B1') === 'B1', String(ia.correctsFor(B1, 'B1')));
    check('SAA-258: after a stale 409, the next correction corrects the accepted answer', ia.correctsFor(R, 'A') === 'A', String(ia.correctsFor(R, 'A')));
    check('control: the refused correction\'s own corrects would be X, refused again', R.corrects === 'X' && ia.correctsFor(R, 'A') !== R.corrects);
    check('SAA-258: none accepted yet, a first answer on disk is corrected as itself', ia.correctsFor(A, null) === 'A', String(ia.correctsFor(A, null)));
    check('SAA-258: none accepted yet, an unsent correction on disk carries its corrects forward', ia.correctsFor(B1, null) === 'A', String(ia.correctsFor(B1, null)));
    check('SAA-258: no saved answer, nothing to correct', ia.correctsFor(null, null) === null);
}

// SAA-260 step 4: answers carry guests[].personId, and every way back into a
// call (Change attendees…, Name voices / Fix names, the tray's Later item)
// opens the one window. A saved answer reopens as chips: a person kept by id,
// one from before step 4 by name only, the host's own name never a chip.
{
    const ia = require('./identity-answer.js');
    const rules = require('./identity-rules.js');
    const P1 = '11111111-1111-4111-8111-111111111111';
    const P2 = '22222222-2222-4222-8222-222222222222';
    const c10 = fs.mkdtempSync(path.join(os.tmpdir(), 'clipwise-step4-meetings-check-'));
    const q10 = path.join(c10, 'upload-queue');
    fs.mkdirSync(q10);
    const cw = (name, doc) => fs.writeFileSync(path.join(c10, name), JSON.stringify(doc));
    const call = (stem, identity) => {
        cw(`manifest-${stem}.json`, { started_at: stem, tracks: [{ duration_s: 1800 }] });
        cw(`pipeline-${stem}.json`, { db_recording_id: `rid-${stem}`, updated_at: new Date(NOW - 3600e3).toISOString(), steps: { transcribe: { state: 'ok' }, ingest: { state: 'ok' } } });
        cw(`transcript-${stem}.json`, { segments: [{}, {}, {}] });
        cw(`identity-${stem}.json`, identity);
        fs.writeFileSync(path.join(q10, `${stem}.json`), JSON.stringify({ stem, state: 'sent', lastStatus: 201 }));
    };
    const ONE = '2026-03-05T13-00-00Z', TWO = '2026-03-05T14-00-00Z';
    const answer = (guests) => ({ identity_version: 2, recording_id: 'r', answered_at: 'A', self: { name: 'Jon Example', source: 'account_display_name' }, guests, scope: 'work' });
    call(ONE, answer([{ name: 'Ann Example', personId: P1 }]));
    call(TWO, answer([{ name: 'Ann Example', personId: P1 }, { name: 'Bob Sample', personId: P2 }]));
    cw(`voices-${ONE}.json`, { voices: [] });
    cw(`voices-${TWO}.json`, { voices: [] });
    const rows = Object.fromEntries(listMeetings(c10, NOW, undefined, { uploadQueueDir: q10 }).map((r) => [r.stem, r]));
    check('SAA-260 step 4: guests carrying a personId are listed by name, and the call offers "Change attendees…"',
        !!rows[TWO] && JSON.stringify(rows[TWO].participants) === JSON.stringify(['Ann Example', 'Bob Sample']) && rows[TWO].canChangeIdentity === true,
        JSON.stringify(rows[TWO] && { participants: rows[TWO].participants, canChangeIdentity: rows[TWO].canChangeIdentity }));
    check('SAA-260 step 4: one guest carrying a personId settles the naming (SAA-255), and is not pending',
        ia.namingSettled(c10, ONE) === true && !!rows[ONE] && rows[ONE].namingPending === false, String(ia.namingSettled(c10, ONE)));
    check('control: two guests carrying personIds do not settle it', ia.namingSettled(c10, TWO) === false && !!rows[TWO] && rows[TWO].namingPending === true);
    fs.rmSync(c10, { recursive: true, force: true });

    const chips = (f) => JSON.stringify(f.chips.map((c) => ({ name: c.name, personId: c.personId, tag: c.tag })));
    let f = null;
    try {
        f = rules.peopleFieldFromAnswer(answer([{ name: 'Ann Example', personId: P1 }, { name: 'Bob Sample', personId: 'not-a-uuid' }, { name: ' jon  example ' }]), { hostNames: ['Jon Example'] });
    } catch (err) {
        f = { error: err.message.split('\n')[0] };
    }
    check('SAA-260 step 4: Change attendees… opens the saved guests as chips, a valid personId kept and an invalid one dropped',
        !!f && Array.isArray(f.chips) && chips(f) === JSON.stringify([{ name: 'Ann Example', personId: P1, tag: null }, { name: 'Bob Sample', personId: null, tag: null }]),
        f && f.chips ? chips(f) : JSON.stringify(f));
    check('SAA-260 step 4: the host\'s own name in a saved answer never becomes a chip',
        !!f && Array.isArray(f.chips) && !f.chips.some((c) => /jon/i.test(c.name || '')), f && f.chips ? chips(f) : JSON.stringify(f));
    let old = null;
    try {
        old = rules.peopleFieldFromAnswer({ answered_at: 'A', self: { name: 'Jon Example', source: 'recorder_identity_prompt' }, guests: [{ name: 'Cy Person' }], scope: 'work' }, { hostNames: ['Jon Example'] });
    } catch (err) {
        old = { error: err.message.split('\n')[0] };
    }
    check('control: an answer from before step 4 (names only) opens as chips with no personId',
        !!old && Array.isArray(old.chips) && chips(old) === JSON.stringify([{ name: 'Cy Person', personId: null, tag: null }]), old && old.chips ? chips(old) : JSON.stringify(old));
    check('SAA-260 step 4: a correction is sent with the same answer shape, guests with their personIds',
        (() => {
            try {
                const doc = rules.buildAnswerDoc({ stem: 's', recordingId: 'r', guests: rules.answerGuests(f), selfName: 'Jon Example', scope: 'work', corrects: 'A' });
                return doc.corrects === 'A' && JSON.stringify(doc.guests) === JSON.stringify([{ name: 'Ann Example', personId: P1 }, { name: 'Bob Sample' }]);
            } catch { return false; }
        })());

    // A saved answer reaching the page (identity:init) never carries an address:
    // an answer from before SAA-221 could hold a guest typed as one.
    {
        const c11 = fs.mkdtempSync(path.join(os.tmpdir(), 'clipwise-step4-init-check-'));
        const S = '2026-03-06T10-00-00Z';
        fs.writeFileSync(path.join(c11, `identity-${S}.json`), JSON.stringify(answer([
            { name: 'Ann Example', personId: P1 }, { name: 'eve@example.test' }, { name: 'Bob Sample' },
        ])));
        const raw = ia.readAnswer(c11, S);
        let page = null;
        try { page = rules.answerForPage(raw); } catch (err) { page = { error: err.message.split('\n')[0] }; }
        check('control: the fixture answer as read from disk does hold a guest named by an address',
            !!raw && raw.guests.some((g) => g.name.includes('@')), JSON.stringify(raw && raw.guests));
        check('SAA-260 step 4: the saved answer sent to the page drops the guest named by an address and keeps the others as saved',
            !!page && Array.isArray(page.guests) && !JSON.stringify(page).includes('@')
                && JSON.stringify(page.guests) === JSON.stringify([{ name: 'Ann Example', personId: P1 }, { name: 'Bob Sample' }])
                && page.scope === 'work' && page.answered_at === 'A',
            JSON.stringify(page));
        fs.rmSync(c11, { recursive: true, force: true });
    }

    // One window everywhere (B.4): main.js and the identity page as text, its
    // markup and its script (identity-page.js since SAA-243's CSP) as one.
    const main = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
    const html = ['identity.html', 'identity-page.js'].map((f) => fs.readFileSync(path.join(__dirname, f), 'utf8')).join('\n');
    const body = (name) => {
        const start = main.indexOf(`function ${name}(`);
        if (start < 0) return '';
        const next = main.indexOf('\nfunction ', start + 1);
        const nextAsync = main.indexOf('\nasync function ', start + 1);
        const end = [next, nextAsync].filter((i) => i > 0).reduce((a, b) => Math.min(a, b), main.length);
        return main.slice(start, end);
    };
    check('SAA-260 step 4: the startStep=2 path is gone from main.js and identity.html', !/startStep/.test(main) && !/startStep/.test(html));
    check('control: the same scan finds startStep planted in a copy of identity.html', /startStep/.test(`${html}\nparams.get('startStep')`));
    for (const fn of ['reopenIdentityForCorrection', 'reopenIdentityPrompt', 'reopenVoiceNaming']) {
        const text = body(fn);
        check(`SAA-260 step 4: ${fn} opens the one window (identity.html) with no checklist or step-2-only query`,
            text.length > 0 && text.includes('IDENTITY_HTML') && !/checkedNames|knownNames|startNames|namingData:|currentNames:/.test(text), `${text.length} chars`);
    }
    check('SAA-260 step 4: "Who\'s speaking?" is no longer a window title of its own', !/title: "Who's speaking\?"/.test(main));
    const initAt = main.indexOf("ipcMain.handle('identity:init'");
    const initText = initAt >= 0 ? main.slice(initAt, main.indexOf('});', initAt)) : '';
    const sendsSaved = (text) => /saved:[^\n]*answerForPage\(readAnswer\(/.test(text);
    check('SAA-260 step 4: identity:init sends the saved answer through answerForPage', sendsSaved(initText), `${initText.length} chars`);
    check('control: the same scan fails on a copy of identity:init sending readAnswer directly',
        initText.length > 0 && !sendsSaved(initText.replace('answerForPage(readAnswer(', '(readAnswer(')));
}

// --- SAA-262: select-all in the trash, every selected one deleted in runs of
// 100, and a confirmation that stays readable at any count ------------------
{
    const mod = require('./meetings.js');
    const MAIN_SRC = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
    const PAGE_SRC = fs.readFileSync(path.join(__dirname, 'meetings-page.js'), 'utf8');
    const fnText = (src, name) => {
        const a = src.search(new RegExp(`\\n(async )?function ${name}\\(`));
        const b = src.indexOf('\n}\n', a + 1);
        return a >= 0 && b > a ? src.slice(a, b) : '';
    };
    const changeTrash = fnText(MAIN_SRC, 'changeTrash');

    // inBatches: every item in exactly one run, in order, at most 100 a run.
    const items = Array.from({ length: 250 }, (_, i) => `s${i}`);
    const runs = typeof mod.inBatches === 'function' ? mod.inBatches(items, 100) : null;
    check('SAA-262: inBatches cuts 250 into 100, 100, 50, every one once and in order',
        !!runs && JSON.stringify(runs.map((r) => r.length)) === '[100,100,50]' && JSON.stringify(runs.flat()) === JSON.stringify(items),
        runs ? JSON.stringify(runs.map((r) => r.length)) : 'no inBatches');
    check('SAA-262: inBatches gives one run for 100, and none for an empty list',
        !!runs && mod.inBatches(items.slice(0, 100), 100).length === 1 && mod.inBatches([], 100).length === 0);

    // changeTrash: no cap, and every stem goes to the server in runs of TRASH_BATCH.
    check('SAA-262: changeTrash no longer caps what it acts on at 100',
        changeTrash.length > 0 && !changeTrash.includes('.slice(0, 100)'), `${changeTrash.length} chars`);
    check('control: the same scan finds the cap in a copy of changeTrash with it put back',
        changeTrash.replace("STEM_PATTERN.test(s))));", "STEM_PATTERN.test(s)))).slice(0, 100);").includes('.slice(0, 100)'));
    check('SAA-262: changeTrash sends every stem to the server in runs of TRASH_BATCH = 100, redrawing after each',
        MAIN_SRC.includes('const TRASH_BATCH = 100;')
        && /for \(const batch of inBatches\(stems, TRASH_BATCH\)\) \{[\s\S]*?const done = await runTrashOnServer\(action, batch\);[\s\S]*?sendMeetingsData\(\);/.test(changeTrash)
        && !/await runTrashOnServer\(action, stems\)/.test(changeTrash));

    // The confirmation: required, Cancel the default, the count in the message,
    // at most 10 names then "and N more".
    const lines = Array.from({ length: 300 }, (_, i) => `• Meeting ${i + 1}`);
    const shown = typeof mod.confirmationList === 'function' ? mod.confirmationList(lines) : null;
    check('SAA-262: confirmationList shows 300 as the first 10 lines and "and 290 more"',
        !!shown && shown.length === 11 && JSON.stringify(shown.slice(0, 10)) === JSON.stringify(lines.slice(0, 10)) && shown[10] === 'and 290 more',
        shown ? JSON.stringify(shown.slice(-2)) : 'no confirmationList');
    check('SAA-262: confirmationList leaves 10 lines, 11 lines minus one, and 1 line as they are, as today',
        !!shown && JSON.stringify(mod.confirmationList(lines.slice(0, 10))) === JSON.stringify(lines.slice(0, 10))
        && JSON.stringify(mod.confirmationList(lines.slice(0, 11))) === JSON.stringify([...lines.slice(0, 10), 'and 1 more'])
        && JSON.stringify(mod.confirmationList(lines.slice(0, 1))) === JSON.stringify(lines.slice(0, 1)));
    const dialogAt = changeTrash.indexOf('dialog.showMessageBox(');
    const dialogText = dialogAt >= 0 ? changeTrash.slice(dialogAt, changeTrash.indexOf('});', dialogAt)) : '';
    const answered = changeTrash.indexOf('if (response !== 1) return;');
    const firstRun = changeTrash.indexOf('runTrashOnServer(');
    check('SAA-262: the delete confirmation is still asked first: warning, Cancel / Delete permanently, Cancel the default, the count in the message, the list through confirmationList',
        dialogText.includes("type: 'warning',")
        && dialogText.includes("buttons: ['Cancel', 'Delete permanently'],")
        && dialogText.includes('defaultId: 0,') && dialogText.includes('cancelId: 0,')
        && dialogText.includes("message: stems.length === 1 ? 'Permanently delete this meeting?' : `Permanently delete these ${stems.length} meetings?`,")
        && dialogText.includes("detail: `${confirmationList(lines).join('\\n')}\\n\\nThe audio, the transcript and everything taken from it are deleted. This can't be undone.`,")
        && answered > dialogAt && firstRun > answered,
        `${dialogText.length} chars`);

    // The notification after a run: "Nothing was deleted" only when nothing
    // was. The condition is taken from changeTrash's text and run on made-up
    // results: 2 deleted, then the server dropped for 1.
    const condMatch = /if \(([^\n]*)\) \{\s*notify\('trash-unreachable'/.exec(changeTrash);
    const pickNothing = (cond, results) => new Function('results', 'failed', `return (${cond});`)(results, results.filter((r) => !r.ok));
    const mixed = [{ ok: true }, { ok: true }, { ok: false, code: 'server_unreachable' }];
    const allDown = [{ ok: false, code: 'server_unreachable' }, { ok: false, code: 'server_unreachable' }];
    check('SAA-262: after some were deleted and the server dropped, the notification is not "Nothing was deleted"; with none done, it is',
        !!condMatch && pickNothing(condMatch[1], mixed) === false && pickNothing(condMatch[1], allDown) === true,
        condMatch ? condMatch[1] : 'no condition found');
    check('control: the old condition picks "Nothing was deleted" when some succeeded',
        pickNothing("failed.every((r) => r.code === 'server_unreachable')", mixed) === true);

    // The page: Select all in the Trash, from the page's own selbarItems.
    let selbarItems = null;
    try { selbarItems = pageFunction('meetings-page.js', 'selbarItems'); } catch (err) { console.log(`      ${err.message}`); }
    const sb = (...a) => (selbarItems ? JSON.stringify(selbarItems(...a)) : 'no selbarItems');
    check('SAA-262: the Trash offers Select all with none picked', sb('trash', 0, 3) === '["select-all"]', sb('trash', 0, 3));
    check('SAA-262: the Trash offers Select all beside Restore and Delete while some are picked', sb('trash', 2, 3) === '["count","select-all","restore","delete","clear"]', sb('trash', 2, 3));
    check('SAA-262: once all are picked, Select all goes and Restore, Delete and Clear stay', sb('trash', 3, 3) === '["count","restore","delete","clear"]', sb('trash', 3, 3));
    check('SAA-262: an empty Trash shows no bar', sb('trash', 0, 0) === '[]', sb('trash', 0, 0));
    check('SAA-262: Meetings is as before: no bar with none picked; count, Move to trash, Clear with some',
        sb('meetings', 0, 3) === '[]' && sb('meetings', 2, 3) === '["count","move","clear"]', `${sb('meetings', 0, 3)} ${sb('meetings', 2, 3)}`);
    const renderSelbar = fnText(PAGE_SRC, 'renderSelbar');
    check('SAA-262: Select all picks every row the Trash lists, and Delete still sends meetings:delete with the picked rows',
        /'Select all'\);[\s\S]{0,120}for \(const s of listed\) picked\.add\(s\); render\(\);/.test(renderSelbar)
        && renderSelbar.includes("send('meetings:delete', picked)"));
}

// --- SAA-135: the title file, Rename and the titles sync ---------------------
// Its own temporary folder, so the rows above keep their counts. Every title
// and name is invented.
{
    const lm = require('./last-meeting.js');
    const tdir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipwise-titles-check-'));
    const qdir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipwise-titles-queue-check-'));
    const tw = (name, doc) => fs.writeFileSync(path.join(tdir, name), JSON.stringify(doc));
    const made = (stem, o = {}) => {
        tw(`manifest-${stem}.json`, { started_at: stem, recording_id: o.captureId || null, trigger_app: null, tracks: [{ duration_s: 600 }] });
        tw(`pipeline-${stem}.json`, {
            pipeline: 'capture',
            updated_at: new Date(NOW - (o.updatedAgoMs ?? 3600e3)).toISOString(),
            steps: { transcribe: { state: 'ok' }, ingest: { state: o.ingest || 'ok' } },
        });
        tw(`transcript-${stem}.json`, { segments: [{}] });
        if (o.calendar !== undefined) tw(`calendar-match-${stem}.json`, { title: o.calendar, invitees: [] });
        if (o.titleFile !== undefined) tw(`title-${stem}.json`, { title: o.titleFile });
        if (o.upload) {
            const entry = o.upload === 'sent' ? { stem, state: 'sent', jobState: 'done', recordingId: `rid-${stem}` } : { stem, state: o.upload };
            fs.writeFileSync(path.join(qdir, `${stem}.json`), JSON.stringify(entry));
        }
    };
    made('2026-03-06T10-00-00Z', { captureId: 'AAAA0001-0000-4000-8000-000000000001', calendar: 'Calendar Event (invented)', titleFile: 'Renamed By Hand (invented)', upload: 'sent' });
    made('2026-03-06T11-00-00Z', { captureId: 'AAAA0002-0000-4000-8000-000000000002', calendar: 'Second Event (invented)', titleFile: null, upload: 'sent' });
    made('2026-03-06T12-00-00Z', { captureId: 'AAAA0003-0000-4000-8000-000000000003', calendar: 'Third Event (invented)', upload: 'sent' });
    made('2026-03-06T13-00-00Z', { captureId: 'AAAA0004-0000-4000-8000-000000000004', upload: 'failed' });
    made('2026-03-06T19-59-00Z', { captureId: 'AAAA0005-0000-4000-8000-000000000005', ingest: 'pending', updatedAgoMs: 30e3, upload: 'sent' });

    const NOTE = "Couldn't reach the Clipwise server. The title wasn't changed.";
    let trows = [];
    try {
        trows = listMeetings(tdir, NOW, undefined, { uploadQueueDir: qdir, notes: { '2026-03-06T12-00-00Z': NOTE } });
    } catch (err) {
        console.log(`      ${err.message}`);
    }
    const t = Object.fromEntries(trows.map((r) => [r.stem, r]));
    const tt = (s) => JSON.stringify(t[s] && t[s].title);
    check('SAA-135 m1: the title file is read before the calendar file', t['2026-03-06T10-00-00Z']?.title === 'Renamed By Hand (invented)', tt('2026-03-06T10-00-00Z'));
    check('SAA-135 m2: a title file holding null falls back to the calendar title', t['2026-03-06T11-00-00Z']?.title === 'Second Event (invented)', tt('2026-03-06T11-00-00Z'));
    check('SAA-135 m3: control: with no title file the calendar title is shown, as before', t['2026-03-06T12-00-00Z']?.title === 'Third Event (invented)', tt('2026-03-06T12-00-00Z'));
    check('SAA-135 m4: no title at all is still null (the page shows "Untitled")', t['2026-03-06T13-00-00Z']?.title === null, tt('2026-03-06T13-00-00Z'));
    check('SAA-135 m5: Rename only on a sent capture that is not still processing',
        t['2026-03-06T10-00-00Z']?.canRename === true && t['2026-03-06T13-00-00Z']?.canRename === false && t['2026-03-06T19-59-00Z']?.canRename === false,
        trows.map((r) => `${r.stem}:${r.canRename}`).join(' '));
    check('SAA-135 m6: a rename note shows on its own row only',
        t['2026-03-06T12-00-00Z']?.note === NOTE && trows.filter((r) => r.note).length === 1,
        trows.map((r) => `${r.stem}:${JSON.stringify(r.note)}`).join(' '));

    // The server's reply to a rename, as the row shows it.
    const ro = (reply, signedIn = true) => (lm.renameOutcome ? JSON.stringify(lm.renameOutcome(reply, signedIn)) : 'no renameOutcome');
    check('SAA-135 m7: a rename reply, as the row shows it',
        ro({ status: 200, json: { title: 'New Name (invented)' } }) === JSON.stringify({ ok: true, title: 'New Name (invented)' }) &&
        ro({ status: 404, json: { error: 'capture_not_found' } }) === JSON.stringify({ ok: false, message: "Couldn't rename: this call isn't on the server." }) &&
        ro({ status: 400, json: { error: 'title_invalid' } }) === JSON.stringify({ ok: false, message: 'A title must be 1 to 200 characters on one line.' }) &&
        ro({ status: null, json: { error: 'ECONNREFUSED' } }) === JSON.stringify({ ok: false, message: NOTE }) &&
        ro({ status: 200, json: {} }, false) === JSON.stringify({ ok: false, message: 'Sign in to Clipwise to rename calls.' }),
        [ro({ status: 200, json: { title: 'New Name (invented)' } }), ro({ status: 404, json: {} }), ro({ status: 400, json: {} }), ro({ status: null, json: {} }), ro({ status: 200, json: {} }, false)].join(' | '));

    // The titles sync: GET /captures/titles' reply, onto this Mac's captures.
    let written = 'no applyTitles';
    try {
        written = lm.applyTitles(tdir, {
            titles: [
                { captureId: 'aaaa0003-0000-4000-8000-000000000003', title: 'Synced Title (invented)' },
                { captureId: 'AAAA0004-0000-4000-8000-000000000004', title: null },
                { captureId: 'FFFF9999-0000-4000-8000-000000000009', title: 'Not On This Mac (invented)' },
            ],
        });
    } catch (err) {
        written = err.message;
    }
    const tf = (s) => { try { return JSON.parse(fs.readFileSync(path.join(tdir, `title-${s}.json`), 'utf8')).title; } catch { return 'absent'; } };
    check('SAA-135 m8: the titles sync writes a title file for each capture on this Mac, by its id in any case, and nothing for others',
        written === 2 && tf('2026-03-06T12-00-00Z') === 'Synced Title (invented)' && tf('2026-03-06T13-00-00Z') === null &&
        fs.readdirSync(tdir).filter((f) => f.startsWith('title-')).length === 4,
        `written=${JSON.stringify(written)} t3=${JSON.stringify(tf('2026-03-06T12-00-00Z'))} t4=${JSON.stringify(tf('2026-03-06T13-00-00Z'))}`);

    // The ⋯ menu, from the page's own menuItems.
    let menuItems = null;
    try { menuItems = pageFunction('meetings-page.js', 'menuItems'); } catch (err) { console.log(`      ${err.message}`); }
    const mi = (r) => (menuItems ? JSON.stringify(menuItems(r)) : 'no menuItems');
    check('SAA-135 m9: the ⋯ menu offers Rename… where it is allowed, between Change attendees and Move to trash',
        mi({ canChangeIdentity: true, canRename: true }) === '["change-identity","rename","trash"]' &&
        mi({ canChangeIdentity: false, canRename: true }) === '["rename","trash"]' &&
        mi({ canChangeIdentity: true, canRename: false }) === '["change-identity","trash"]',
        `${mi({ canChangeIdentity: true, canRename: true })} ${mi({ canChangeIdentity: false, canRename: true })} ${mi({ canChangeIdentity: true, canRename: false })}`);

    fs.rmSync(tdir, { recursive: true, force: true });
    fs.rmSync(qdir, { recursive: true, force: true });
}

fs.rmSync(dir, { recursive: true, force: true });
if (failed > 0) {
    console.log(`\n${failed} check(s) failed`);
    process.exit(1);
}
console.log('\nall checks passed');
