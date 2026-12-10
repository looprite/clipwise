#!/usr/bin/env node
// The "Who was on this call?" window as the app shows it (SAA-260 step 4): the
// real main.js opens the real identity.html, and this drives the page over the
// DevTools protocol (clicks and typing in its DOM), then reads the files main.js
// wrote and the POST /captures body the server received. Nothing here calls the
// window's functions directly.
//
// Dev mode only, through a wrapper app named clipwise-window-check, so the run
// never uses the installed app's identity: not its app name
// (clipwise-recorder), not its keychain item, not its support folder (project
// CLAUDE.md). The built app is not run by this check: the release step's
// file-by-file comparison of the bundled files with the source stands in for
// that, and the first real call after release is the live test. The files the
// windows this check drives are made of: main.js; identity.html,
// identity-page.js, identity-preload.js, identity-rules.js, identity-answer.js
// and people-name.js; meetings.html, meetings-page.js and meetings-preload.js;
// setup.html, setup-page.js and setup-preload.js; voice-prints.html,
// voice-prints-page.js and voice-prints-preload.js (SAA-243 window hardening).
//
// What it sets up, all under one temporary folder:
//   - the wrapper (package.json "name": "clipwise-window-check", and an entry
//     that requires this folder's main.js by absolute path), with Electron's
//     userData in the temporary folder
//   - a fake capture token, encrypted by the wrapper's own safeStorage (the
//     keychain item "clipwise-window-check Safe Storage", deleted at the end)
//   - a stub server on 127.0.0.1 for GET /captures/me, GET /captures/people,
//     POST /captures/calendar-preview, POST /captures and the token endpoint
//   - per fixture, a CLIPWISE_SUPPORT_DIR holding one capture, and no
//     setup.json or consent.json, so the start gate turns any recording away
//
// Each launch also starts the app's recovery pass (main.js startRecovery('app
// launch'), which runs server/src/pipeline/capture-recover.ts from this checkout
// through tsx) on the fixture's support folder. It finishes a capture whose
// pipeline record has a step left unfinished by a process that is gone. The
// fixture's record carries `pid`, the pid of this check's own process, alive for
// the whole run, as a real running record carries its pipeline's: that is what
// keeps the pass idle. A line before the fixtures shows it (unfinishedCaptures
// skips the record with that pid, and lists the same record without one). The
// pass loads no database code and no API key (capture-cli.ts:7-8).
//
// One launch per fixture. CLIPWISE_CHECK_PROMPT_STEM is main.js's check-only
// switch, read in one place. It takes "<stem>", "<stem>:correct" or
// "<stem>:voices" and opens, for that capture, the stop window
// (promptForIdentity), Change attendees… or Name voices / Fix names: the same
// window each time. It opens only; it does nothing else. The correct and voices
// fixtures drive those two ways in; check-meetings' text checks on the reopen
// functions stay as a second line of evidence. The switch* fixtures show that
// unset it opens nothing and logs nothing, and that a value it can't use opens
// nothing and logs one line.
// The hardening fixture (SAA-243) opens all five windows' pages in one launch:
// identity by that switch, setup by itself, and Recent meetings, Recognize
// voices and the admin's team list (Gate 1) by main.js's other check-only
// switch, CLIPWISE_CHECK_OPEN_WINDOWS. In
// each page it shows the page's own script ran, that require, process and
// module are undefined, that an inserted inline script does not run, that its
// own preload is in force, and what Electron applied (hardeningChecks).
// The team fixture (SAA-348) opens only the admin's team window and drives Add
// and Remove against the stub (teamChecks). The wrapper answers main.js's native
// confirmation (CHECK_DIALOG_FILE, CHECK_DIALOG_ANSWERS) and writes down each
// dialog it was shown; main.js is unchanged.
// The groupCall fixture (SAA-283): 11 invitees and 12 voices, longer than the
// window. Save and Skip must be in view without scrolling, and the people and
// voices part (#middle) must scroll to its last voice. The window being within
// the screen is a guard: with the 600 ceiling it passes at base on a 982- or
// 878-point screen. With CHECK_SCREENSHOT_DIR set, the fixture takes the window
// with screencapture before and after the scroll (Terminal needs Screen
// Recording for that).
// The check refuses to start when the recorder's capture binaries are built in
// this checkout (call detection could start a capture), or when the installed
// app's name is the one it would run under.
//
// The page's DOM contract, which this drives:
//   #call-line                 the call line
//   #scope button[data-value]  Work / Personal, .active on the chosen one
//   #people-input              the field's text box (input events search;
//                              Enter adds the typed name)
//   #results button[data-person-id]   search results
//   #chips .chip               one per person: data-tag ("invited", "new",
//                              "not checked" or ""), data-person-id,
//                              data-email (an address-only invitee);
//                              .remove; an address chip's input names it,
//                              and its .add-name reads "· add name"
//   #new-line                  "<Name> is someone new. …"
//   #recent button[data-person-id]    the Recent row
//   #large-chip, #show-large, #large-suggestions button
//   #voices-part, .voice-row[data-voice] (select, .talk, .play, .no-clip),
//   #voices-more ("+N more voices — show"), #leave-all
//   #voices-label              "Voices on the call", or "Voices" beside the room's
//   #room-group (.group-head "In the room"), #room-rows .voice-row[data-room-voice]
//                              (.label "Room voice k", .quote ×2, select with
//                              "Someone else…" and its .add input), #room-more;
//                              #call-group, #call-head "On the call" (SAA-405 P5 R3)
//   #prints-nudge, #prints-nudge-open   "Recognize voices…", while prints
//                              are off
//   #voices-finding            FINDING until the voices are ready, or the
//                              reason there will be none (main.js
//                              identity:voices-stopped, stopMessageFor)
//   #recorded-by, #skip, #save
//
//   node check-identity-window.js
//   CHECK_FIXTURE=group6 node check-identity-window.js      one fixture only
//   CHECK_FIXTURE_NO_PID=1 ...                             its record without pid
//                                                          (shows what recovery does)
//
// A fixture with a FAIL prints, before the temporary folder goes: its pipeline
// record, recovery.log, recovery-<stem>.json, its upload-queue entry, the day
// log's upload lines (or that there is no day log) and the app's stderr upload
// lines. A fixture that throws is a FAIL with the error, and the run goes on to
// the next.
//
// Needs the installed Clipwise quit only if its single-instance lock turns the
// wrapper away; the premise run (2026-11-01) showed the wrapper takes its own.

const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { IDENTITY_WINDOW } = require('./identity-rules.js');
const { pendingVoiceNamingStems, pendingIdentityStems, voicesToName } = require('./identity-answer.js');
const { voiceNamingLabel } = require('./tray-menu.js');
const { STATEMENT_VERSION } = require('./voice-prints.js');

const HERE = __dirname;
const RECORDER_DIR = path.resolve(HERE, '..');
const ELECTRON = path.join(HERE, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron');
const MAIN_JS = path.join(HERE, 'main.js');
const APP_NAME = 'clipwise-window-check';
const KEYCHAIN_ITEM = `${APP_NAME} Safe Storage`;
const INSTALLED_NAME = 'clipwise-recorder';
const SWITCH = 'CLIPWISE_CHECK_PROMPT_STEM';
// main.js's other check-only switch (openWindowsForCheck): Recent meetings and
// Recognize voices, for the hardening fixture only.
const OPEN_SWITCH = 'CLIPWISE_CHECK_OPEN_WINDOWS';
const MODE = 'dev';
const ONLY = process.env.CHECK_FIXTURE || null;
const NO_PID = process.env.CHECK_FIXTURE_NO_PID === '1';
const SERVER_DIR = path.resolve(RECORDER_DIR, '..', 'server');
const TSX = path.join(SERVER_DIR, 'node_modules', '.bin', 'tsx');

let failures = 0;
function check(name, ok, detail = '') {
    console.log(`${ok ? 'PASS' : 'FAIL'}  [${MODE}] ${name}${ok || !detail ? '' : `\n      ${detail}`}`);
    if (!ok) failures++;
}
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, ms, step = 200) {
    const t0 = Date.now();
    for (;;) {
        let v;
        try { v = await pred(); } catch { v = false; }
        if (v) return v;
        if (Date.now() - t0 > ms) return false;
        await pause(step);
    }
}

// --- people the stub knows, most recently seen first ------------------------
const P = {
    ann: '11111111-1111-4111-8111-111111111111',
    bob: '22222222-2222-4222-8222-222222222222',
    cy: '33333333-3333-4333-8333-333333333333',
    dana: '44444444-4444-4444-8444-444444444444',
    gus: '55555555-5555-4555-8555-555555555555',
    hana: '66666666-6666-4666-8666-666666666666',
    host: '99999999-9999-4999-8999-999999999999', // the backfill person carrying the host's name
};
const HOST = 'Jon Example';
const STEM = '2026-11-01T15-09-12Z';
// The voices part while diarize runs (SAA-260 11-07 item 2).
const FINDING = 'Finding voices… You can save now; Clipwise will ask you to name them from the menu bar.';
// "This is me" (SAA-405 P5 R4): the row's line, and the hint while Save waits for it.
const ME_CONFIRM = "Lines in this voice will show your name. This can't be changed later.";
const ME_HINT = "Confirm \"This is me\" with \"Yes, that's me\", or choose another option for that voice.";
// scopes: the scopes of the calls each was seen on, for the stub's answer to
// Recent's ?scope= (server capture-people.ts: with an empty q and a scope, only
// people seen on a call of that scope). The page never sees this field.
const PEOPLE = [
    { id: P.host, name: HOST, scopes: ['work'] },
    { id: P.gus, name: 'Gus Holt', scopes: ['work'] },
    { id: P.hana, name: 'Hana Ito', scopes: ['personal'] },
    { id: P.cy, name: 'Cy Person', scopes: ['work'] },
    { id: P.ann, name: 'Ann Example', scopes: ['work', 'personal'] },
    { id: P.bob, name: 'Bob Sample', scopes: ['work'] },
    { id: P.dana, name: 'Dana Lee', scopes: ['personal'] },
];

// --- fixtures: the six measured in A.2, plus offline, correct, voices, the two
// ways diarize ends with nothing to name, and the switch's own cases -----------
// voices: 'none' (no voices file), 'ready' (there at open), 'late' (dropped
// after the window is up), 'never' (still finding at Save).
// A calendar call for the naming decision (SAA-260 step 5): two voices, each the
// vector of one invitee's print, plus Dana invited with no voice and no print.
function namingFixture({ talk = [600, 500], voiceVecs = [[1, 0, 0], [0, 1, 0]], plantPeople, invitees } = {}) {
    const people = plantPeople || [{ id: P.ann, name: 'Ann Example', vec: [1, 0, 0] }, { id: P.bob, name: 'Bob Sample', vec: [0, 1, 0] }];
    const ids = invitees || [P.ann, P.bob, P.dana];
    const names = { [P.ann]: 'Ann Example', [P.bob]: 'Bob Sample', [P.dana]: 'Dana Lee' };
    return {
        voices: 'ready', talk, voiceVecs, printsOn: true, plantPeople: people, cachedSelf: HOST, pipelineDone: true,
        triggerApp: { key: 'com.google.Chrome.helper', name: 'Google Chrome' },
        preview: {
            matched: true, title: 'Sync', named: ids.map((id) => names[id]), unnamed: [], eventId: 'evt-check-naming',
            inviteePersonIds: ids, inviteePeople: ids.map((id) => ({ personId: id, name: names[id] })),
        },
    };
}

const FIXTURES = [
    {
        name: 'group6',
        // eventId (SAA-260 step 5): the one stop fixture whose reply names its
        // event; the other matched replies have none, as a server before step 5.
        preview: { matched: true, title: 'Weekly sync', named: ['Ann Example', 'Bob Sample', 'Dana Lee'], unnamed: ['eve@example.test'], eventId: 'evt-check-group6' },
        voices: 'late', talk: [1080, 660], plantEmbedding: true,
        expectNudge: 'shown',
        expectNoMicBox: true,
        expectMicShared: false,
        drive: [
            { pick: 'Cy', id: P.cy },
            { nameAddress: 'eve@example.test', text: 'Eve Moreno' },
            { type: 'Fin Taylor' },
            { voice: 1, choose: 'Ann Example' },
        ],
        expectGuests: [{ name: 'Ann Example' }, { name: 'Bob Sample' }, { name: 'Dana Lee' }, { name: 'Eve Moreno' }, { name: 'Cy Person', personId: P.cy }, { name: 'Fin Taylor' }],
        expectPairs: [{ email: 'eve@example.test', name: 'Eve Moreno' }],
        expectNewLine: 'Eve Moreno is someone new. Check the spelling before saving.',
        expectVoiceNames: [{ voiceIndex: 1, name: 'Ann Example' }, { voiceIndex: 2, name: null }],
    },
    {
        name: 'group6long',
        preview: { matched: true, title: 'Quarterly planning', named: ['Alexandra Montgomery', 'Bartholomew Ashworth', 'Dominique Fairweather'], unnamed: [] },
        voices: 'ready', talk: [1080, 660],
        drive: [{ type: 'Christopher Vanderberg' }, { type: 'Evangeline Castellano' }, { type: 'Fitzgerald Okonkwo-Hale' }],
        expectGuests: [{ name: 'Alexandra Montgomery' }, { name: 'Bartholomew Ashworth' }, { name: 'Dominique Fairweather' }, { name: 'Christopher Vanderberg' }, { name: 'Evangeline Castellano' }, { name: 'Fitzgerald Okonkwo-Hale' }],
        expectVoiceNames: [{ voiceIndex: 1, name: null }, { voiceIndex: 2, name: null }],
    },
    // SAA-405 P5 R3: the room's voices beside the call's. Three room voices, no
    // member: two rows and "+1 more room voice — show"; Room voice 2 named by
    // "Someone else…", which stays a name only.
    {
        name: 'roomGroup',
        preview: { matched: true, title: 'Studio review', named: ['Ann Example', 'Bob Sample'], unnamed: [] },
        voices: 'ready', talk: [1080, 660],
        room: {
            voices: [
                { voiceIndex: 3, label: 'S1', seconds: 300, lines: [['a short one', 2], ['the longest line from the first room voice', 9], ['a middle line from the first', 5]] },
                { voiceIndex: 4, label: 'S2', seconds: 120, lines: [['second voice speaking at length here', 7], ['second voice again', 4], ['brief', 1]] },
                { voiceIndex: 5, label: 'S3', seconds: 60, lines: [['third voice', 3]] },
            ],
            expectCall: true,
            expectLabels: ['Room voice 1', 'Room voice 2'],
            expectQuotes: [['“the longest line from the first room voice”', '“a middle line from the first”'], ['“second voice speaking at length here”', '“second voice again”']],
            expectMore: '+1 more room voice — show',
            drive: [{ room: 4, type: 'Gale Roomer' }],
        },
        drive: [{ voice: 1, choose: 'Ann Example' }],
        // Both groups are longer than the 600 ceiling: #middle scrolls (SAA-283),
        // and the last call row, below the room's, scrolls into view.
        tall: true, expandVoices: 2,
        expectGuests: [{ name: 'Ann Example' }, { name: 'Bob Sample' }],
        expectVoiceNames: [{ voiceIndex: 1, name: 'Ann Example' }, { voiceIndex: 2, name: null }, { voiceIndex: 3, name: null }, { voiceIndex: 4, name: 'Gale Roomer' }, { voiceIndex: 5, name: null }],
    },
    // SAA-417: one name on two voices. Ann on both call voices: both keep her
    // (the control). Then Ann on room voice 3: the call voices are cleared, a
    // name never crosses the call's and the room's groups. Then Ann on both
    // call voices again, which clears room voice 3, and Save: voice-names and
    // the POST carry Ann on voices 1 and 2.
    {
        name: 'sharedName',
        preview: { matched: true, title: 'Split voice review', named: ['Ann Example', 'Bob Sample'], unnamed: [] },
        voices: 'ready', talk: [1080, 660],
        room: {
            voices: [
                { voiceIndex: 3, label: 'S1', seconds: 300, lines: [['the first room voice speaking', 6]] },
                { voiceIndex: 4, label: 'S2', seconds: 120, lines: [['second room voice here', 5]] },
            ],
            expectCall: true,
            expectLabels: ['Room voice 1', 'Room voice 2'],
            expectQuotes: [['“the first room voice speaking”'], ['“second room voice here”']],
            sharedName: 'Ann Example',
            drive: [],
        },
        drive: [],
        expectGuests: [{ name: 'Ann Example' }, { name: 'Bob Sample' }],
        expectVoiceNames: [{ voiceIndex: 1, name: 'Ann Example' }, { voiceIndex: 2, name: 'Ann Example' }, { voiceIndex: 3, name: null }, { voiceIndex: 4, name: null }],
    },
    // SAA-405 P5 R3: a 1:1 call with room voices and no member: the room's group
    // only, no stop message; a room voice named, then "Leave all unnamed".
    {
        name: 'roomOnly',
        preview: { matched: true, title: 'Ann / Jon', named: ['Ann Example'], unnamed: [] },
        voices: 'none', pipelineDone: true,
        room: {
            voices: [
                { voiceIndex: 2, label: 'S1', seconds: 200, lines: [['room one says this', 4], ['and then a longer thought from room one', 8]] },
                { voiceIndex: 3, label: 'S2', seconds: 90, lines: [['room two', 2], ['room two again, a bit longer', 5]] },
            ],
            expectCall: false,
            expectLabels: ['Room voice 1', 'Room voice 2'],
            expectQuotes: [['“and then a longer thought from room one”', '“room one says this”'], ['“room two again, a bit longer”', '“room two”']],
            leaveAll: { room: 2, choose: 'Ann Example' },
            drive: [],
        },
        drive: [],
        expectGuests: [{ name: 'Ann Example' }],
        expectVoiceNames: [{ voiceIndex: 2, name: null }, { voiceIndex: 3, name: null }],
    },
    // SAA-405 P5 R4: "This is me" on a 1:1 call's room voices, no member picked.
    // Chosen on Room voice 1, then on Room voice 2 (it moves); confirmed with
    // "Yes, that's me"; Room voice 1 then named by "Someone else…".
    {
        name: 'roomMe',
        preview: { matched: true, title: 'Ann / Jon', named: ['Ann Example'], unnamed: [] },
        voices: 'none', pipelineDone: true,
        room: {
            voices: [
                { voiceIndex: 2, label: 'S1', seconds: 200, lines: [['room one says this', 4], ['and then a longer thought from room one', 8]] },
                { voiceIndex: 3, label: 'S2', seconds: 90, lines: [['room two', 2], ['room two again, a bit longer', 5]] },
            ],
            expectCall: false,
            expectLabels: ['Room voice 1', 'Room voice 2'],
            expectQuotes: [['“and then a longer thought from room one”', '“room one says this”'], ['“room two again, a bit longer”', '“room two”']],
            callVoice: true,
            me: { first: 2, then: 3 },
            expectMe: 3,
            drive: [{ room: 2, type: 'Gale Roomer' }],
        },
        drive: [],
        expectGuests: [{ name: 'Ann Example' }],
        expectVoiceNames: [{ voiceIndex: 2, name: 'Gale Roomer' }],
    },
    // SAA-405 P5 R4: Name voices on a call whose split has a member (picked by
    // the print): the member's voice is not a row, and no row offers "This is me".
    {
        name: 'roomMemberSet',
        open: 'voices',
        preview: null,
        saved: {
            identity_version: 2, recording_id: 'CHECK-WINDOW-RM', stem: STEM, answered_at: '2026-11-01T15:44:00.000Z',
            self: { name: HOST, source: 'account_display_name' },
            guests: [{ name: 'Ann Example', personId: P.ann }],
            scope: 'work',
        },
        voices: 'none', pipelineDone: true,
        room: {
            voices: [
                { voiceIndex: 2, label: 'S1', seconds: 200, lines: [['member says this', 4]] },
                { voiceIndex: 3, label: 'S2', seconds: 90, lines: [['room two', 2], ['room two again, a bit longer', 5]] },
                { voiceIndex: 4, label: 'S3', seconds: 60, lines: [['third voice', 3]] },
            ],
            member: 2,
            callVoice: true,
            expectCall: false,
            expectLabels: ['Room voice 1', 'Room voice 2'],
            expectQuotes: [['“room two again, a bit longer”', '“room two”'], ['“third voice”']],
            expectNoMe: true,
            drive: [],
        },
        drive: [],
        expectIdentityUnchanged: true,
        expectGuests: [{ name: 'Ann Example', personId: P.ann }],
        expectVoiceNames: [{ voiceIndex: 3, name: null }, { voiceIndex: 4, name: null }],
    },
    // SAA-416: a 12-09-like shape, opened as the tray's pending item opens it
    // (reopenVoiceNaming(stem); with a voice-names answer on disk, the switch's
    // :voices saves the same way, main.js identity:submit's rename). Four call
    // voices, named; the mic's voices 5 and 6, 6 the member picked by the print;
    // room voice 5 has no entry. Before launch: pending, labelled "Name 1 room
    // voice…". Open: "In the room" holds voice 5 alone, the member's 6 no row.
    {
        name: 'roomPending',
        open: 'voices',
        preview: null,
        saved: {
            identity_version: 2, recording_id: 'CHECK-WINDOW-RP', stem: STEM, answered_at: '2026-11-01T15:44:00.000Z',
            self: { name: HOST, source: 'account_display_name' },
            guests: [{ name: 'Ann Example', personId: P.ann }, { name: 'Bob Sample', personId: P.bob }],
            scope: 'work',
        },
        voices: 'ready', talk: [900, 600, 300, 200],
        plantVoiceNames: [{ voiceIndex: 1, name: 'Ann Example' }, { voiceIndex: 2, name: 'Bob Sample' }, { voiceIndex: 3, name: null }, { voiceIndex: 4, name: null }],
        expectPendingLabel: 'Name 1 room voice… — T',
        room: {
            voices: [
                { voiceIndex: 5, label: 'S1', seconds: 60, lines: [['the room voice says this at some length', 7], ['and a shorter one', 3]] },
                { voiceIndex: 6, label: 'S2', seconds: 300, lines: [['the member speaking', 5]] },
            ],
            member: 6,
            expectCall: true,
            expectRoomVoices: [5],
            expectLabels: ['Room voice 1'],
            expectQuotes: [['“the room voice says this at some length”', '“and a shorter one”']],
            expectNoMe: true,
            drive: [],
        },
        drive: [],
        expectIdentityUnchanged: true,
        expectGuests: [{ name: 'Ann Example', personId: P.ann }, { name: 'Bob Sample', personId: P.bob }],
        expectVoiceNames: [{ voiceIndex: 1, name: 'Ann Example' }, { voiceIndex: 2, name: 'Bob Sample' }, { voiceIndex: 3, name: null }, { voiceIndex: 4, name: null }, { voiceIndex: 5, name: null }],
    },
    {
        name: 'twoPerson',
        preview: { matched: true, title: 'Ann / Jon', named: ['Ann Example'], unnamed: [] },
        voices: 'none',
        drive: [],
        expectGuests: [{ name: 'Ann Example' }],
        expectNoVoicesPart: true,
    },
    {
        name: 'largeCall',
        preview: { matched: true, title: 'All hands', named: ['N1 Person', 'N2 Person', 'N3 Person', 'N4 Person', 'N5 Person'], unnamed: ['x1@example.test', 'x2@example.test', 'x3@example.test', 'x4@example.test'] },
        voices: 'ready', talk: [1200, 300, 200, 100],
        drive: [{ showLarge: 9 }],
        expectLargeLabel: '9 invited · not confirmed',
        expectGuests: [],
        expectNoPairsFile: true,
        expectVoicesMore: '+2 more voices — show',
        // Rows the member didn't touch are saved unnamed (decided 2026-11-01),
        // the two behind "+2 more voices — show" included.
        expectVoiceNames: [{ voiceIndex: 1, name: null }, { voiceIndex: 2, name: null }, { voiceIndex: 3, name: null }, { voiceIndex: 4, name: null }],
    },
    // SAA-283: a group call longer than the window (11 invitees, 12 voices).
    {
        name: 'groupCall',
        preview: { matched: true, title: 'Quarterly Planning Sync',
            named: ['N1 Person', 'N2 Person', 'N3 Person', 'N4 Person', 'N5 Person', 'N6 Person', 'N7 Person'],
            unnamed: ['x1@example.test', 'x2@example.test', 'x3@example.test', 'x4@example.test'] },
        voices: 'ready', talk: [1500, 1200, 900, 800, 700, 600, 500, 400, 300, 200, 150, 100],
        drive: [{ showLarge: 11 }],
        expectLargeLabel: '11 invited · not confirmed',
        expectGuests: [],
        expectNoPairsFile: true,
        expectVoicesMore: '+10 more voices — show',
        expandVoices: 12,
        tall: true,
        expectVoiceNames: Array.from({ length: 12 }, (_, i) => ({ voiceIndex: i + 1, name: null })),
    },
    // Three voices, the second with no clip (SAA-260 11-07 items 3, 4 and 8):
    // one row behind "+1 more voice — show", which expands the list; the
    // clipless row says so; prints are off, so the voices part offers
    // Recognize voices…, which opens the opt-in window.
    {
        name: 'threeVoices',
        preview: { matched: true, title: 'Sync', named: ['Ann Example', 'Bob Sample'], unnamed: [] },
        voices: 'ready', talk: [600, 500, 400], noClip: [2],
        drive: [],
        expectGuests: [{ name: 'Ann Example' }, { name: 'Bob Sample' }],
        expectVoicesMore: '+1 more voice — show',
        expandVoices: 3,
        expectNoClip: { without: 2, with: 1 },
        expectNudge: 'click',
        expectVoiceNames: [{ voiceIndex: 1, name: null }, { voiceIndex: 2, name: null }, { voiceIndex: 3, name: null }],
    },
    {
        name: 'group2noRecent',
        preview: { matched: true, title: 'Sync', named: ['Ann Example', 'Bob Sample'], unnamed: [] },
        people: [],
        voices: 'ready', talk: [600, 500],
        drive: [],
        expectGuests: [{ name: 'Ann Example' }, { name: 'Bob Sample' }],
        expectNoRecent: true,
        expectVoiceNames: [{ voiceIndex: 1, name: null }, { voiceIndex: 2, name: null }],
    },
    {
        name: 'groupFinding',
        preview: { matched: true, title: 'Sync', named: ['Ann Example', 'Bob Sample'], unnamed: [] },
        voices: 'never',
        drive: [],
        expectGuests: [{ name: 'Ann Example' }, { name: 'Bob Sample' }],
        expectFinding: true,
    },
    {
        name: 'offline',
        preview: null,
        offline: true,
        cachedSelf: 'Jon Cached',
        voices: 'none',
        drive: [{ type: 'Fin Taylor' }],
        expectGuests: [{ name: 'Fin Taylor' }],
        expectTag: { 'Fin Taylor': 'not checked' },
        expectFooter: 'Recorded by Jon Cached (you)',
    },
    // Change attendees… on a saved answer: one guest with a personId, one
    // without, and the host's own name. One chip removed, one person added.
    {
        name: 'correct',
        open: 'correct',
        preview: null,
        saved: {
            identity_version: 2, recording_id: 'CHECK-WINDOW-8', stem: STEM, answered_at: '2026-11-01T15:40:00.000Z',
            self: { name: HOST, source: 'account_display_name' },
            guests: [{ name: 'Ann Example', personId: P.ann }, { name: 'Bob Sample' }, { name: HOST }],
            scope: 'work',
        },
        voices: 'none',
        expectOpenChips: [{ text: 'Ann Example', personId: P.ann }, { text: 'Bob Sample', personId: '' }],
        // Recent follows the scope (SAA-260 11-07 item 1): opened on the saved
        // "work", then Personal, then Work again. Ann and Bob are chips and the
        // host is never offered, so work is Gus and Cy, personal Hana and Dana.
        expectRecentScope: { work: [P.gus, P.cy], personal: [P.hana, P.dana] },
        drive: [{ remove: 'Bob Sample' }, { pick: 'Cy', id: P.cy }],
        expectGuests: [{ name: 'Ann Example', personId: P.ann }, { name: 'Cy Person', personId: P.cy }],
        expectCorrects: '2026-11-01T15:40:00.000Z',
    },
    // Name voices / Fix names on a saved answer whose voices are ready. No chip
    // changes, so the saved answer stays as it was; one voice is named.
    {
        name: 'voices',
        open: 'voices',
        preview: null,
        saved: {
            identity_version: 2, recording_id: 'CHECK-WINDOW-9', stem: STEM, answered_at: '2026-11-01T15:41:00.000Z',
            self: { name: HOST, source: 'account_display_name' },
            guests: [{ name: 'Ann Example', personId: P.ann }, { name: 'Bob Sample', personId: P.bob }],
            scope: 'work',
        },
        voices: 'ready', talk: [900, 400],
        // SAA-416, the control for roomPending: a call-only call, pending and
        // opened the same way, has no "In the room".
        expectPendingLabel: 'Name 2 voices… — T',
        expectNoRoom: true,
        drive: [{ voice: 1, choose: 'Ann Example' }],
        expectIdentityUnchanged: true,
        expectGuests: [{ name: 'Ann Example', personId: P.ann }, { name: 'Bob Sample', personId: P.bob }],
        expectVoiceNames: [{ voiceIndex: 1, name: 'Ann Example' }, { voiceIndex: 2, name: null }],
    },
    // The same with voice prints on: the voices part has no Recognize voices…
    // (control: the line shows only while prints are off).
    {
        name: 'printsOn',
        open: 'voices',
        printsOn: true,
        preview: null,
        saved: {
            identity_version: 2, recording_id: 'CHECK-WINDOW-PO', stem: STEM, answered_at: '2026-11-01T15:43:00.000Z',
            self: { name: HOST, source: 'account_display_name' },
            guests: [{ name: 'Ann Example', personId: P.ann }, { name: 'Bob Sample', personId: P.bob }],
            scope: 'work',
        },
        voices: 'ready', talk: [900, 400],
        drive: [],
        expectNudge: 'absent',
        expectIdentityUnchanged: true,
        expectGuests: [{ name: 'Ann Example', personId: P.ann }, { name: 'Bob Sample', personId: P.bob }],
        expectVoiceNames: [{ voiceIndex: 1, name: null }, { voiceIndex: 2, name: null }],
    },
    // A stop with no calendar match and no scope the app implies: nothing is
    // picked, so Recent is asked with no scope and offers everyone, as before
    // (SAA-260 11-07: "Recent with no scope picked shows as today").
    {
        name: 'noScope',
        preview: null,
        triggerApp: null,
        voices: 'none',
        drive: [],
        expectNoScopePicked: true,
        expectGuests: [],
    },
    // The mic box is gone (SAA-405 P5 R6). Change attendees… on an answer saved
    // with mic_shared: true (from before R6), one guest added: the window has no
    // box, and the correction carries mic_shared: true forward, so the server
    // keeps the call's mic lines unnamed (guards 1 and 2).
    {
        name: 'micCorrectKeep',
        open: 'correct',
        preview: null,
        saved: {
            identity_version: 2, recording_id: 'CHECK-WINDOW-MK', stem: STEM, answered_at: '2026-11-01T15:44:00.000Z',
            self: { name: HOST, source: 'account_display_name' },
            guests: [{ name: 'Ann Example', personId: P.ann }],
            scope: 'work',
            mic_shared: true,
        },
        voices: 'none',
        expectNoMicBox: true,
        drive: [{ type: 'Fin Taylor' }],
        expectGuests: [{ name: 'Ann Example', personId: P.ann }, { name: 'Fin Taylor' }],
        expectCorrects: '2026-11-01T15:44:00.000Z',
        expectMicShared: true,
    },
    // Name voices on an answer saved with mic_shared: true, people and scope
    // untouched: no box, and the mic is no change, so no correction is written
    // (guards 1 and 3).
    {
        name: 'micVoicesKeep',
        open: 'voices',
        preview: null,
        saved: {
            identity_version: 2, recording_id: 'CHECK-WINDOW-MV', stem: STEM, answered_at: '2026-11-01T15:45:00.000Z',
            self: { name: HOST, source: 'account_display_name' },
            guests: [{ name: 'Ann Example', personId: P.ann }, { name: 'Bob Sample', personId: P.bob }],
            scope: 'work',
            mic_shared: true,
        },
        voices: 'ready', talk: [900, 400],
        expectNoMicBox: true,
        drive: [],
        expectIdentityUnchanged: true,
        expectNoCorrectionLog: true,
        expectGuests: [{ name: 'Ann Example', personId: P.ann }, { name: 'Bob Sample', personId: P.bob }],
        expectVoiceNames: [{ voiceIndex: 1, name: null }, { voiceIndex: 2, name: null }],
    },
    // Diarize finishes after the window is up and finds fewer than two voices,
    // or cannot run: the voices part says so instead of waiting to the cap.
    {
        name: 'oneVoice',
        preview: { matched: true, title: 'Sync', named: ['Ann Example', 'Bob Sample'], unnamed: [] },
        voices: 'outcome',
        diarizeOutcome: { state: 'ok', detail: { voices_found: 1 } },
        expectVoicesMessage: 'Only one other voice on this call — nothing to name.',
        drive: [],
        expectGuests: [{ name: 'Ann Example' }, { name: 'Bob Sample' }],
    },
    {
        name: 'diarizeFailed',
        preview: { matched: true, title: 'Sync', named: ['Ann Example', 'Bob Sample'], unnamed: [] },
        voices: 'outcome',
        diarizeOutcome: { state: 'skipped', detail: { reason: 'tool_error' } },
        expectVoicesMessage: "Couldn't separate the voices on this call.",
        drive: [],
        expectGuests: [{ name: 'Ann Example' }, { name: 'Bob Sample' }],
    },
    // Escape in the text box clears it and never skips; with focus on nothing
    // editable, Escape is Skip (the control). Skip writes nothing.
    {
        name: 'escape',
        preview: { matched: true, title: 'Sync', named: ['Ann Example', 'Bob Sample'], unnamed: [] },
        voices: 'none',
        escapeCheck: true,
    },
    // Change attendees… whose saved answer is gone by the time the page asks for
    // it (identity:init). The answer is there when the switch opens the window
    // (the switch checks it, and reopenIdentityForCorrection reads it); the check
    // deletes it the moment main.js logs that it is opening, before the page has
    // loaded. If that race were lost, the page would show the saved chips and the
    // "couldn't load" line below would FAIL, not pass.
    {
        name: 'correctLoadFailed',
        open: 'correct',
        preview: null,
        saved: {
            identity_version: 2, recording_id: 'CHECK-WINDOW-LF', stem: STEM, answered_at: '2026-11-01T15:42:00.000Z',
            self: { name: HOST, source: 'account_display_name' },
            guests: [{ name: 'Ann Example', personId: P.ann }],
            scope: 'work',
        },
        voices: 'none',
        deleteSavedOnOpen: true,
        expectLoadFailed: "Couldn't load this call's attendees. Close and try again.",
    },
    // The switch itself: unset, it opens nothing and logs nothing; a value it
    // can't use opens nothing and logs one line.
    // --- SAA-260 step 5: the naming decision at stop -------------------------------
    // Every voice is an invitee with a print, the scope is known (Chrome: work)
    // and the host's name is cached: answered with no window. Dana is invited
    // and has no voice: not a guest.
    {
        name: 'autoAnswer',
        // Commit 8: the server puts Ann and Bob on the voices; named
        // automatically, neither is enrolled.
        stubPeople: { voices: [{ voiceIndex: 1, personId: P.ann }, { voiceIndex: 2, personId: P.bob }], them: null },
        expectAuto: {
            guests: [{ name: 'Ann Example', personId: P.ann }, { name: 'Bob Sample', personId: P.bob }],
            voiceNames: [{ voiceIndex: 1, name: 'Ann Example' }, { voiceIndex: 2, name: 'Bob Sample' }],
        },
        ...namingFixture(),
    },
    // The same call, with the answer unable to be written: asked instead, with
    // nothing left half-written.
    {
        name: 'autoWriteFails', blockAnswerWrite: true,
        expectAsked: { line: `naming-decision ${STEM}: answer not written (EISDIR), asking`, noFiles: true, prefilled: { 1: 'Ann Example', 2: 'Bob Sample' } },
        ...namingFixture(),
    },
    // The same call, whose earlier upload failed for good (a 422, not retried):
    // the upload queue won't take the answer, so it is not kept and the member
    // is asked; the call stays in the tray.
    {
        name: 'autoNotQueued', plantFailedUpload: true,
        expectAsked: { line: `naming-decision ${STEM}: answer not written (NOT_QUEUED), asking`, noFiles: true, noPost: true },
        ...namingFixture(),
    },
    // Someone not invited scores above the invitee (0.80 over 0.72): a
    // suggestion, so the window opens.
    {
        name: 'uninvitedHigher',
        expectAsked: { line: `naming-decision ${STEM}: prompt (voices_left) named=0 suggested=1 unnamed=0`, suggestedPerson: 'Gus Hollis' },
        ...namingFixture({
            talk: [600], voiceVecs: [[1, 0, 0]],
            plantPeople: [{ id: P.ann, name: 'Ann Example', vec: [0.72, 0, 0.693974] }, { id: P.gus, name: 'Gus Hollis', vec: [0.8, 0.6, 0] }],
            invitees: [P.ann],
        }),
    },
    // Commit 7 (Jon, 12-01): on a prompt, a voice the decision named is chosen
    // on its row as if the member had chosen it, and Save sends it with no tap;
    // a voice it suggested has a dashed chip and is sent only if tapped. Ann is
    // invited and named on voice 1; Gus, not invited, is suggested on voice 2.
    {
        name: 'prefillUntapped',
        expectStart: { prefilled: { 1: 'Ann Example' }, suggested: { 2: 'Gus Hollis' }, tap: null,
            voiceNames: [{ voiceIndex: 1, name: 'Ann Example' }, { voiceIndex: 2, name: null }],
            guests: [{ name: 'Ann Example', personId: P.ann }] },
        ...namingFixture({ plantPeople: [{ id: P.ann, name: 'Ann Example', vec: [1, 0, 0] }, { id: P.gus, name: 'Gus Hollis', vec: [0, 1, 0] }], invitees: [P.ann] }),
    },
    {
        name: 'suggestionTapped',
        expectStart: { prefilled: { 1: 'Ann Example' }, suggested: { 2: 'Gus Hollis' }, tap: 2,
            voiceNames: [{ voiceIndex: 1, name: 'Ann Example' }, { voiceIndex: 2, name: 'Gus Hollis' }],
            guests: [{ name: 'Ann Example', personId: P.ann }, { name: 'Gus Hollis', personId: P.gus }] },
        ...namingFixture({ plantPeople: [{ id: P.ann, name: 'Ann Example', vec: [1, 0, 0] }, { id: P.gus, name: 'Gus Hollis', vec: [0, 1, 0] }], invitees: [P.ann] }),
    },
    // Commit 8: a call answered automatically (its answer, voice names and
    // voice-decision file on disk), then corrected by the member: the Save
    // confirms every name, the file goes, and the next enrolment enrols both.
    {
        name: 'correctAfterAuto', open: 'correct', expectConfirmedSave: true,
        plantVoiceDecision: [1, 2],
        plantVoiceNames: [{ voiceIndex: 1, name: 'Ann Example' }, { voiceIndex: 2, name: 'Bob Sample' }],
        saved: {
            identity_version: 2, recording_id: 'CHECK-WINDOW-auto', stem: STEM, answered_at: '2026-11-01T15:45:00.000Z',
            self: { name: HOST, source: 'account_display_name' },
            guests: [{ name: 'Ann Example', personId: P.ann }, { name: 'Bob Sample', personId: P.bob }],
            scope: 'work',
        },
        stubPeople: { voices: [{ voiceIndex: 1, personId: P.ann }, { voiceIndex: 2, personId: P.bob }], them: null },
        ...namingFixture(),
        preview: null,
    },
    // An auto-stop's window floats on top too, and opens without focus.
    { name: 'autoStopOnTop', switchValue: `${STEM}:auto`, voices: 'none', preview: null, expectAutoStopWindow: true },
    // The app quits during the wait (voices still being found, the real 300 s
    // cap): no window, nothing answered, and the call is left for the tray.
    { name: 'quitDuringWait', voices: 'none', printsOn: true, waitCapMs: null, quitDuringWait: true, preview: null },

    { name: 'switchUnset', switchValue: null, expectNoWindow: true, expectSwitchLines: [] },
    { name: 'switchBadSuffix', switchValue: `${STEM}:bogus`, expectNoWindow: true,
        expectSwitchLines: ['[clipwise-recorder] check switch: nothing opened — not "<stem>", "<stem>:auto", "<stem>:correct" or "<stem>:voices"'] },
    { name: 'switchNoCapture', switchValue: '2026-01-01T00-00-00Z', expectNoWindow: true,
        expectSwitchLines: ['[clipwise-recorder] check switch: nothing opened — no capture 2026-01-01T00-00-00Z in this support folder'] },
    { name: 'switchCorrectNoAnswer', switchValue: `${STEM}:correct`, expectNoWindow: true,
        expectSwitchLines: [`[clipwise-recorder] check switch: nothing opened — no saved answer for ${STEM} to correct`] },
    { name: 'switchVoicesNoData', switchValue: `${STEM}:voices`, expectNoWindow: true,
        expectSwitchLines: [`[clipwise-recorder] check switch: nothing opened — no voices for ${STEM} to name`] },
    // SAA-243 window hardening: all four windows' pages, opened in one launch as
    // the app opens them. The identity window by the switch, setup by itself
    // (this support folder has no setup.json), Recent meetings and Recognize
    // voices by OPEN_SWITCH. See hardeningChecks.
    { name: 'hardening', hardening: true },
    // SAA-348: Add and Remove in the team window, against the stub. Only the
    // team window opens (no identity switch). See teamChecks.
    { name: 'team', team: true, switchValue: null },
    // SAA-419: the tray's Sign out asks first. Sign out (answer 0) revokes and
    // signs out; Cancel (answer 1) and Escape (no answer: the dialog's cancelId)
    // change nothing. The token is present in all three, so none logs the
    // launch's no-token line. See signOutChecks.
    { name: 'signOutYes', signOut: { answers: '0', expect: 'signed out' }, switchValue: null },
    { name: 'signOutCancel', signOut: { answers: '1', expect: 'kept' }, switchValue: null },
    { name: 'signOutEscape', signOut: { answers: '', expect: 'kept' }, switchValue: null },
    // SAA-419: no token file at launch: the launch logs it once.
    { name: 'noToken', noToken: true, switchValue: null },
];

// SAA-348: what the stub answers the team window. Two members, both with no name
// on record, so each line starts with the address; last@x.test is the one the
// stub refuses with 409 last_admin. The report is a removal in which Google
// refused, so the server's Third-party apps note is in it, as written.
const TEAM_MEMBERS = [
    { name: null, email: 'b@x.test', role: 'member', latestVersion: null, acceptedAt: null },
    { name: null, email: 'last@x.test', role: 'admin', latestVersion: null, acceptedAt: null },
];
const TEAM_REPORT = {
    memberId: 'm-b',
    deleted: { recordings: 3, personal: 1, trashed: 0, demo: 2, peopleReleased: 0 },
    kept: { work: 4, unlabelled: 1 },
    revoked: { sessions: 1, accessTokens: 1, refreshTokens: 1, consents: 0, recoveries: 0 },
    calendar: { connectionsDeleted: 1, google: [{ connectionId: 'c1', outcome: 'refused', status: 400, error: 'invalid_request' }] },
    adminNote: "Google did not confirm that Clipwise's calendar access ended for every connection: ask the member to remove Clipwise at myaccount.google.com → Third-party apps.",
};

// --- the stub server ------------------------------------------------------------
function startStub() {
    const state = { offline: false, people: PEOPLE, preview: null, me: { displayName: HOST }, posts: [], requests: [], peopleAsks: [], teamMembers: TEAM_MEMBERS, teamPosts: [], previewBodies: [] };
    const send = (res, status, json) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); };
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            const url = new URL(req.url, 'http://stub');
            state.requests.push(`${req.method} ${url.pathname}`);
            // The preview's request body (SAA-260 step 5), kept before the
            // offline answer so an offline stop's request is seen too.
            if (req.method === 'POST' && url.pathname === '/captures/calendar-preview') {
                try { state.previewBodies.push(JSON.parse(body)); } catch { state.previewBodies.push({ unparsed: true }); }
            }
            if (url.pathname === '/api/auth/oauth2/token') return send(res, 503, { error: 'stub' });
            if (state.offline && url.pathname !== '/captures') return send(res, 503, { error: 'offline' });
            if (req.method === 'GET' && url.pathname === '/captures/me') return send(res, 200, state.me);
            if (req.method === 'GET' && url.pathname === '/captures/people') {
                const q = (url.searchParams.get('q') || '').normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
                const scope = url.searchParams.get('scope');
                state.peopleAsks.push({ q: url.searchParams.get('q'), scope });
                const hits = state.people.filter((p) => p.name.normalize('NFC').toLowerCase().includes(q))
                    .filter((p) => q || !scope || (p.scopes || []).includes(scope)).slice(0, 10);
                return send(res, 200, { people: hits.map((p) => ({ id: p.id, name: p.name })) });
            }
            if (req.method === 'POST' && url.pathname === '/captures/calendar-preview') {
                return send(res, 200, state.preview || { matched: false, title: null, named: [], unnamed: [] });
            }
            if (req.method === 'POST' && url.pathname === '/captures') {
                try { state.posts.push(JSON.parse(body)); } catch { state.posts.push({ unparsed: true }); }
                return send(res, 201, { recordingId: 'rec-check', people: state.peopleReply || { voices: {}, them: null } });
            }
            // SAA-348: the team window's list, Add and Remove (the team fixture).
            if (req.method === 'GET' && url.pathname === '/captures/members/notice') return send(res, 200, { members: state.teamMembers });
            if (req.method === 'POST' && (url.pathname === '/captures/members' || url.pathname === '/captures/members/remove')) {
                let parsed = null;
                try { parsed = JSON.parse(body); } catch {}
                state.teamPosts.push({ at: Date.now(), path: url.pathname, body: parsed });
                if (url.pathname === '/captures/members') {
                    return send(res, 201, { added: { email: parsed && parsed.email, role: parsed && parsed.role === 'admin' ? 'admin' : 'member', name: null } });
                }
                if (parsed && parsed.email === 'last@x.test') return send(res, 409, { error: 'last_admin' });
                return send(res, 200, { removed: TEAM_REPORT });
            }
            return send(res, 404, { error: 'not_found' });
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, state, url: `http://127.0.0.1:${server.address().port}` })));
}

function freePort() {
    return new Promise((resolve) => {
        const s = net.createServer();
        s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
    });
}

// --- the DevTools protocol, minimal -----------------------------------------------
async function connectPage(port, ms, pagePattern = /identity\.html/) {
    const target = await waitFor(async () => {
        const res = await fetch(`http://127.0.0.1:${port}/json/list`);
        const list = await res.json();
        return list.find((t) => t.type === 'page' && pagePattern.test(t.url)) || false;
    }, ms, 300);
    if (!target) return null;
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    let id = 0;
    const pending = new Map();
    ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    };
    const call = (method, params = {}) => new Promise((resolve) => {
        const n = ++id;
        pending.set(n, resolve);
        ws.send(JSON.stringify({ id: n, method, params }));
    });
    const evaluate = async (expression) => {
        const r = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
        if (r.result && r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.text || 'page threw');
        return r.result && r.result.result ? r.result.result.value : undefined;
    };
    return { evaluate, close: () => { try { ws.close(); } catch {} } };
}

// Page-side helpers, defined once per page.
const PAGE_HELPERS = `(() => {
  window.__check = {
    q: (s) => document.querySelector(s),
    qa: (s) => [...document.querySelectorAll(s)],
    type(text) {
      const input = document.querySelector('#people-input');
      input.focus();
      input.value = text;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    },
    enter(el) {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    },
    chips() {
      return [...document.querySelectorAll('#chips .chip')].map((c) => ({
        text: c.textContent.trim(), tag: c.dataset.tag || '', personId: c.dataset.personId || '', email: c.dataset.email || '',
      }));
    },
    fit() {
      const d = document.documentElement;
      return { scrollHeight: d.scrollHeight, clientHeight: d.clientHeight, measured: typeof window.measuredHeight === 'function' ? window.measuredHeight() : null, innerHeight: window.innerHeight };
    },
  };
  return true;
})()`;

// --- SAA-243 window hardening, in each of the four pages ---------------------------
// For each page as the app opens it:
//   - a known-good action: something only the page's own script makes true, so
//     a page that failed to load, or whose script was blocked, passes nothing
//     below by accident
//   - require, process and module are undefined in the page
//   - an inline script the check inserts does not run (the page's CSP,
//     script-src 'self'), and the known-good action still runs after it
//   - its own preload is in force: window.clipwise exists, and sending on a
//     channel of another window throws the preload's refusal (Electron does
//     not report the preload in getLastWebPreferences, so this is shown from
//     the page)
//   - main.js's log line says what Electron applied: contextIsolation and
//     sandbox on, nodeIntegration off, none of its worker, subframe or webview
//     variants on
// The expressions run in the page's main world over the DevTools protocol, as
// the rest of this check does. voice-prints' action draws the "off" state the
// page already shows, with no data from anywhere. Each foreign channel would
// do nothing if the preload let it through: setup:ready and identity:skip
// without their window's token are ignored, and the two ready messages only
// redraw a window that is open.
const HARDENED_PAGES = [
    { page: 'identity.html', foreign: 'setup:ready',
        good: `typeof measuredHeight === 'function' && measuredHeight() > 0 && document.querySelector('#call-line').textContent.trim().length > 0` },
    { page: 'setup.html', foreign: 'meetings:ready',
        good: `typeof draw === 'function' && !!document.querySelector('.screen.shown')` },
    { page: 'meetings.html', foreign: 'voice-prints:ready',
        good: `typeof filterRows === 'function' && filterRows([{ scope: 'work' }, { scope: null }], 'work').length === 1 && document.querySelectorAll('#view button').length === 2` },
    { page: 'voice-prints.html', foreign: 'identity:skip',
        good: `typeof render === 'function' && (render({ enabled: false }), document.querySelector('#on').hidden === false)`,
        // SAA-405 R5: the own print's row drawn in the real window, with a saved
        // name and with none, so the page is shown to load identity-rules.js
        // under its policy. Invented name.
        labels: [
            { selfName: 'Rowan Testwell', want: 'Rowan Testwell (you)' },
            { selfName: null, want: 'You' },
        ].map(({ selfName, want }) => ({ want,
            expr: `(render({ enabled: true, profiles: { self: { count: 27 }, people: [] }, selfName: ${JSON.stringify(selfName)} }), document.querySelector('#list .who').firstChild.textContent)` })) },
    // Gate 1, item 2: the admin's list. Drawn from lines given here, no server.
    { page: 'team-notice.html', foreign: 'voice-prints:ready',
        good: `typeof render === 'function' && (render({ heading: 'Current notice: version 1', lines: ['a@x.test, member: not yet'] }), document.querySelectorAll('#list li').length === 1 && document.querySelector('#list li').textContent === 'a@x.test, member: not yet')` },
];
const foreignSend = (channel) => `(() => {
  const c = window.clipwise;
  if (!c || typeof c.send !== 'function' || typeof c.on !== 'function') return { exists: false };
  try { c.send(${JSON.stringify(channel)}, { token: null }); return { exists: true, threw: false }; }
  catch (err) { return { exists: true, threw: true, message: String(err && err.message) }; }
})()`;
const INSERT_INLINE = `(() => { window.__inlineRan = false; const s = document.createElement('script'); s.textContent = 'window.__inlineRan = true;'; document.head.appendChild(s); return window.__inlineRan; })()`;

async function hardeningChecks(port, getLog, t) {
    for (const p of HARDENED_PAGES) {
        const file = p.page.replace('.', '\\.');
        const page = await connectPage(port, 20000, new RegExp(`/${file}(\\?|$)`));
        check(t(`${p.page}: the window opens`), !!page);
        if (!page) continue;
        try {
            const good = !!(await waitFor(() => page.evaluate(p.good), 8000));
            check(t(`${p.page}: its own script ran (known-good action)`), good);
            for (const l of p.labels || []) {
                const got = await page.evaluate(l.expr).catch((err) => `threw ${err && err.message}`);
                check(t(`${p.page}: the own print's row reads ${JSON.stringify(l.want)} (${JSON.stringify(got)})`), good && got === l.want);
            }
            const kinds = await page.evaluate('[typeof require, typeof process, typeof module]');
            check(t(`${p.page}: require, process and module are undefined (${JSON.stringify(kinds)})`),
                good && JSON.stringify(kinds) === '["undefined","undefined","undefined"]');
            const ran = await page.evaluate(INSERT_INLINE);
            const goodAfter = !!(await page.evaluate(p.good).catch(() => false));
            check(t(`${p.page}: an inserted inline script does not run (ran: ${ran}), and the known-good action still runs after it`),
                good && goodAfter && ran === false);
            const bridge = await page.evaluate(foreignSend(p.foreign));
            check(t(`${p.page}: its preload is in force: window.clipwise exists, and sending on ${p.foreign} throws (${JSON.stringify(bridge)})`),
                good && bridge.exists === true && bridge.threw === true && /not a channel of this window/.test(bridge.message || ''));
        } finally {
            page.close();
        }
        const re = new RegExp(`\\[clipwise-recorder\\] window ${file}: applied ([^\\n]*)`);
        const m = await waitFor(() => re.exec(getLog()), 5000);
        const kv = m ? Object.fromEntries(m[1].trim().split(' ').map((s) => s.split('='))) : {};
        const applied = kv.contextIsolation === 'true' && kv.sandbox === 'true' && kv.nodeIntegration === 'false'
            && ['nodeIntegrationInWorker', 'nodeIntegrationInSubFrames', 'webviewTag'].every((k) => k in kv && kv[k] !== 'true');
        check(t(`${p.page}: Electron applied: ${m ? m[1].trim() : '(no line)'}`), applied);
    }
}

// SAA-419: the tray's Sign out, clicked by the wrapper and its dialog answered
// by it; and the launch's line when there is no token file.
const NO_TOKEN_LINE = '[clipwise-recorder] capture token: none at launch (signed out)';
async function signOutChecks(fx, getLog, t, stub, dialogFile, tokenPath, sealedToken) {
    const launched = await waitFor(() => /launched|capture server:/.test(getLog()), 30000);
    check(t('the app launched'), !!launched, getLog().split('\n').slice(-5).join(' | '));
    if (!launched) return;
    const revokesBefore = stub.requests.filter((r) => r === 'POST /api/auth/oauth2/revoke').length;
    await waitFor(() => /update: /.test(getLog()), 20000);
    const noTokenLines = () => getLog().split('\n').filter((l) => l.includes(NO_TOKEN_LINE)).length;
    if (fx.noToken) {
        await pause(1500);
        check(t(`no token file: "${NO_TOKEN_LINE}" is logged exactly once`), noTokenLines() === 1, `${noTokenLines()} lines`);
        return;
    }
    const sha = (f) => (fs.existsSync(f) ? crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex') : null);
    const tokenBefore = sha(sealedToken);
    const clicked = await waitFor(() => getLog().includes('wrapper: clicked "Sign out"'), 20000);
    check(t('positive control: the tray offered "Sign out" and the wrapper clicked it'), !!clicked,
        getLog().split('\n').filter((l) => /wrapper: tray menu/.test(l)).slice(-2).join(' | '));
    if (!clicked) return;
    const dialogs = () => { try { return fs.readFileSync(dialogFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
    await waitFor(() => dialogs().length > 0, 10000);
    await pause(3000);
    const shown = dialogs();
    const want = { message: 'Sign out of Clipwise?', detail: "Recordings stay on this Mac and won't upload until you sign in again.", buttons: ['Sign out', 'Cancel'], defaultId: 1, cancelId: 1 };
    const d = shown[0] || {};
    check(t('the confirmation is shown exactly once: "Sign out of Clipwise?", its detail, Sign out / Cancel, Cancel the default and Escape\'s answer'),
        shown.length === 1 && JSON.stringify({ message: d.message, detail: d.detail, buttons: d.buttons, defaultId: d.defaultId, cancelId: d.cancelId }) === JSON.stringify(want),
        JSON.stringify(shown));
    const log = getLog();
    const revokes = stub.requests.filter((r) => r === 'POST /api/auth/oauth2/revoke').length - revokesBefore;
    const lines = log.split('\n').filter((l) => /capture token: (revoke on the server|signed out)/.test(l)).map((l) => l.replace(/^.*?\[clipwise-recorder\] /, ''));
    const refreshes = log.split('\n').filter((l) => /capture token: refresh/.test(l));
    console.log(`      ${fx.name}: token lines ${JSON.stringify(lines)}; revoke requests ${revokes}; refresh lines ${JSON.stringify(refreshes)}`);
    const menus = log.split('\n').filter((l) => /wrapper: tray menu/.test(l));
    const lastMenu = menus.length ? menus[menus.length - 1] : '';
    if (fx.signOut.expect === 'signed out') {
        check(t('Sign out: the server is asked to revoke once, then "revoke on the server: refused (404)" and "signed out (tray)" are logged, in that order'),
            revokes === 1 && JSON.stringify(lines) === JSON.stringify(['capture token: revoke on the server: refused (404)', 'capture token: signed out (tray)']), JSON.stringify({ revokes, lines }));
        check(t('Sign out: the token file is gone'), !fs.existsSync(tokenPath));
        check(t('Sign out: the tray is built again without "Sign out"'), !!lastMenu && !lastMenu.includes('"Sign out"'), lastMenu);
    } else {
        check(t('kept: no revoke request, and no "revoke on the server" or "signed out" line'), revokes === 0 && lines.length === 0, JSON.stringify({ revokes, lines }));
        check(t('kept: the token file is still there, byte for byte'), sha(tokenPath) === tokenBefore && tokenBefore !== null, `${sha(tokenPath)} vs ${tokenBefore}`);
        check(t('kept: the tray still offers "Sign out"'), lastMenu.includes('"Sign out"'), lastMenu);
    }
    check(t(`control: with a token present, "${NO_TOKEN_LINE}" is not logged`), noTokenLines() === 0, `${noTokenLines()} lines`);
}

// --- SAA-348: Add and Remove in the team window ------------------------------------
// The team fixture opens only the team window (CLIPWISE_CHECK_OPEN_WINDOWS=
// team-notice) against the stub, and drives the page over the DevTools protocol.
// The confirmation before Remove is main.js's native dialog: the wrapper answers
// it (Cancel, Remove, Remove) and writes down each one with when, so a case can
// say the dialog came before the request. last_admin can't be reached from a real
// window (the caller is an active admin too, and removing oneself is refused
// first), so the stub gives it for last@x.test.
async function teamChecks(port, getLog, t, stub, dialogFile) {
    stub.teamPosts.length = 0;
    const page = await connectPage(port, 20000, /\/team-notice\.html(\?|$)/);
    check(t('the switch opens the team window'), !!page, `log tail: ${getLog().split('\n').slice(-5).join(' | ')}`);
    if (!page) return;
    const NOT_SENT = ['That couldn’t be sent. Check the address and try again.'];
    const dialogs = () => {
        try { return fs.readFileSync(dialogFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
    };
    const result = () => page.evaluate(`[...document.querySelectorAll('#result p')].map((p) => p.textContent)`);
    const nextResult = () => waitFor(async () => { const r = await result(); return r.length ? r : null; }, 8000);
    const ready = () => waitFor(() => page.evaluate(`!document.querySelector('#add-button').disabled`), 8000);
    const listAsks = () => stub.requests.filter((r) => r === 'GET /captures/members/notice').length;
    const clickRemove = (email) => page.evaluate(`(() => {
      const li = [...document.querySelectorAll('#list li')].find((x) => x.querySelector('span') && x.querySelector('span').textContent.startsWith(${JSON.stringify(email)}));
      const b = li && li.querySelector('button');
      if (!b) return false;
      b.click();
      return true;
    })()`);
    try {
        const rows = await waitFor(() => page.evaluate(`document.querySelectorAll('#list li button').length`), 8000);
        check(t(`it lists the stub's members, each with a Remove button (${rows})`), rows === TEAM_MEMBERS.length);

        // Add, as an admin, with spaces around the address.
        let asks = listAsks();
        await page.evaluate(`(() => { document.querySelector('#email').value = ' new@x.test '; document.querySelector('#role').value = 'admin'; document.querySelector('#add-button').click(); })()`);
        const added = await nextResult();
        check(t(`Add sends POST /captures/members with exactly {"email":"new@x.test","role":"admin"} (${JSON.stringify(stub.teamPosts.map((p) => [p.path, p.body]))})`),
            stub.teamPosts.length === 1 && stub.teamPosts[0].path === '/captures/members' && JSON.stringify(stub.teamPosts[0].body) === '{"email":"new@x.test","role":"admin"}');
        check(t(`Add shows ${JSON.stringify(added)}`), JSON.stringify(added) === '["Added new@x.test as an admin."]');
        check(t('after Add the list is asked for again'), !!(await waitFor(() => listAsks() > asks, 5000)));

        // Remove, then Cancel at the confirmation.
        await ready();
        const before = stub.teamPosts.length;
        check(t('b@x.test has a Remove button to click'), await clickRemove('b@x.test'));
        const cancelled = await nextResult();
        const d1 = dialogs();
        check(t(`Remove shows the confirmation: ${JSON.stringify(d1[0] && d1[0].message)}, buttons ${JSON.stringify(d1[0] && d1[0].buttons)}`),
            d1.length === 1 && d1[0].message === 'Remove b@x.test from your team?' && /live team/.test(d1[0].detail || '')
            && JSON.stringify(d1[0].buttons) === '["Cancel","Remove"]' && d1[0].defaultId === 0 && d1[0].cancelId === 0);
        check(t(`Cancel sends nothing and shows ${JSON.stringify(cancelled)}`), stub.teamPosts.length === before && JSON.stringify(cancelled) === '["Nothing was changed."]');

        // Remove, then Remove.
        await ready();
        asks = listAsks();
        await clickRemove('b@x.test');
        const removedLines = await nextResult();
        const d2 = dialogs();
        const post = stub.teamPosts[stub.teamPosts.length - 1];
        check(t(`Remove then Remove: one POST /captures/members/remove with exactly {"email":"b@x.test"}, after the dialog (dialog at ${d2[1] && d2[1].at}, request at ${post && post.at})`),
            d2.length === 2 && stub.teamPosts.length === before + 1 && post.path === '/captures/members/remove'
            && JSON.stringify(post.body) === '{"email":"b@x.test"}' && d2[1].at <= post.at);
        const wantReport = ['Removed b@x.test.', 'Deleted 3 calls: 1 personal, 0 in the trash, 2 demo.', 'Kept 5 calls for the team: 4 work, 1 not labelled.',
            'Signed out of Clipwise everywhere.', "Google refused to end Clipwise's calendar access.", TEAM_REPORT.adminNote];
        check(t(`the report is shown in plain words, with the Third-party apps line (${JSON.stringify(removedLines)})`), JSON.stringify(removedLines) === JSON.stringify(wantReport));
        const redrawn = await waitFor(() => listAsks() > asks, 5000);
        await pause(500);
        const still = await result();
        check(t('the list is asked for again, and the report is still shown after it is redrawn'), !!redrawn && JSON.stringify(still) === JSON.stringify(wantReport));

        // A refusal: last_admin, from the stub.
        await ready();
        await clickRemove('last@x.test');
        const last = await nextResult();
        check(t(`a 409 last_admin is shown in plain words (${JSON.stringify(last)})`),
            JSON.stringify(last) === JSON.stringify(["last@x.test is your team's only admin. Add another admin first."]));

        // What main.js refuses from the page: nothing sent, no dialog.
        await ready();
        const posts = stub.teamPosts.length;
        const shown = dialogs().length;
        const got = [];
        for (const [channel, payload] of [['team-notice:add', { email: 'x@x.test', role: 'owner' }], ['team-notice:add', { email: 'x@x.test', role: 'member', name: 'X' }], ['team-notice:remove', { email: 5 }]]) {
            await page.evaluate(`document.querySelector('#result').replaceChildren()`);
            await page.evaluate(`window.clipwise.send(${JSON.stringify(channel)}, ${JSON.stringify(payload)})`);
            got.push(await nextResult());
        }
        check(t(`a payload main.js refuses sends nothing and shows no dialog (${JSON.stringify(got)})`),
            stub.teamPosts.length === posts && dialogs().length === shown && got.every((r) => JSON.stringify(r) === JSON.stringify(NOT_SENT)));
        check(t(`three dialogs in all (${dialogs().length})`), dialogs().length === 3);
        const teamLines = getLog().split('\n').filter((l) => /\[clipwise-recorder\] team: /.test(l));
        check(t(`the app's team lines name no address (${teamLines.length} lines)`), teamLines.length > 0 && teamLines.every((l) => !l.includes('@')), teamLines.join(' | '));
    } finally {
        page.close();
    }
}

// --- fixture folders ----------------------------------------------------------------
function silentWav(file) {
    const samples = 1600;
    const b = Buffer.alloc(44 + samples * 2);
    b.write('RIFF', 0); b.writeUInt32LE(36 + samples * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12);
    b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(16000, 24);
    b.writeUInt32LE(32000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(samples * 2, 40);
    fs.writeFileSync(file, b);
}
function writeCapture(outdir, n, { triggerApp = { key: 'zoom', name: 'zoom.us' } } = {}) {
    const w = (name, doc) => fs.writeFileSync(path.join(outdir, name), JSON.stringify(doc, null, 2) + '\n');
    w(`manifest-${STEM}.json`, {
        recording_id: `CHECK-WINDOW-${n}`,
        started_at: '2026-11-01T15:09:12.000Z',
        trigger_app: triggerApp,
        tracks: [
            { track: 'mic', file: `mic-${STEM}.wav`, encoding: 'pcm_s16le', container: 'wav', sample_rate: 16000, sample_rate_source: 'check', duration_s: 1800 },
            { track: 'system', file: `system-${STEM}.wav`, encoding: 'pcm_s16le', container: 'wav', sample_rate: 16000, sample_rate_source: 'check', duration_s: 1800 },
        ],
    });
    w(`transcript-${STEM}.json`, {
        engine: 'whisper.cpp', model: 'check',
        segments: [{ track: 'me', start_ms: 0, end_ms: 1000, text: 'hello' }, { track: 'them', start_ms: 1000, end_ms: 2000, text: 'hi' }],
        content: null, aec: null, autostop: null,
    });
    w(`pipeline-${STEM}.json`, {
        pipeline: 'capture', updated_at: new Date().toISOString(),
        // A live process, as a running record carries its pipeline's: the app's
        // recovery pass leaves the capture alone (see the header).
        ...(NO_PID ? {} : { pid: process.pid }),
        steps: {
            transcribe: { state: 'ok' },
            classify: { state: 'ok', detail: { classification: { verdict: 'ok', concern: null, reason: null, excludedLabels: [], tracks: null, thresholds: null } } },
            diarize: { state: 'running' },
        },
    });
}
// plant: an embedding field on every voice in both files, and at the top of the
// naming data, as a real diarize file holds embeddings (the window check's
// control that none reaches the page). noClip: voice indexes with no clip, as
// diarize leaves a voice it found no clean stretch for.
// vecs (SAA-260 step 5): each voice's own vector in the diarize file, for the
// naming decision to rank against a planted store.
function writeVoices(outdir, talk, { plant = false, noClip = [], vecs = null } = {}) {
    const emb = plant ? { embedding: [0.125, -0.5, 0.75] } : {};
    const voices = talk.map((secs, i) => {
        if (noClip.includes(i + 1)) return { voiceIndex: i + 1, clipPaths: [], lines: [{ text: `line from voice ${i + 1}`, start: 10 * i + 1.5, end: 10 * i + 4.25 }], ...emb };
        const clip = path.join(outdir, `clip-${STEM}-v${i + 1}.wav`);
        silentWav(clip);
        return { voiceIndex: i + 1, clipPaths: [clip], lines: [{ text: `line from voice ${i + 1}`, start: 10 * i + 1.5, end: 10 * i + 4.25 }], ...emb };
    });
    fs.writeFileSync(path.join(outdir, `diarize-${STEM}.json`), JSON.stringify({ voices: talk.map((s, i) => ({ voiceIndex: i + 1, totalSeconds: s, ...emb, ...(vecs ? { embedding: vecs[i] } : {}) })), segments: [] }));
    fs.writeFileSync(path.join(outdir, `voices-${STEM}.json`), JSON.stringify({ voices, ...emb }));
    writeNoMicSplit(outdir);
}
// The room's voices (SAA-405 P5 R3), as a pipeline exit since R2b leaves them:
// the transcript's mic lines, each 16 kHz clip (silentWav) listed in
// mic-clips-<stem>.json by its cluster label, and mic-split-<stem>.json with
// labels, no member (or room.member, picked by the print) and each mic line's
// voice; and mic-diarize-<stem>.json, each line inside its voice's cluster,
// which "This is me" (R4) makes the split again from. room.voices:
// [{ voiceIndex, label, seconds, lines: [[text, seconds], …] }].
function writeRoom(outdir, room) {
    const segments = [{ track: 'them', start_ms: 0, end_ms: 1000, text: 'hi' }];
    const lines = {};
    const ranges = [];
    let at = 2000;
    for (const v of room.voices) {
        for (const [text, secs] of v.lines) {
            lines[String(segments.length)] = v.voiceIndex;
            segments.push({ track: 'me', start_ms: at, end_ms: at + secs * 1000, text });
            ranges.push({ start: at / 1000, end: at / 1000 + secs, label: v.label });
            at += secs * 1000 + 500;
        }
    }
    // A 1:1 call's far end, as diarize writes it whenever the tap's audio is
    // there: one call voice, so the mic voices are numbered from 2
    // (mic-split.js micVoiceBase), as room.voices are.
    if (room.callVoice) {
        fs.writeFileSync(path.join(outdir, `diarize-${STEM}.json`), JSON.stringify({ model: 'check', modelRevision: 'check', error: null,
            segments: [{ start: 0, end: 1, voiceIndex: 1 }], voices: [{ voiceIndex: 1, sourceLabel: 'S1', totalSeconds: 600, clipRanges: [] }] }));
    }
    fs.writeFileSync(path.join(outdir, `mic-diarize-${STEM}.json`), JSON.stringify({
        version: 1, modelRevision: 'check', error: null, segments: ranges,
        clusters: room.voices.map((v) => ({ label: v.label, totalSeconds: v.seconds, status: 'kept' })),
    }));
    const member = room.member || null;
    fs.writeFileSync(path.join(outdir, `transcript-${STEM}.json`), JSON.stringify({ engine: 'whisper.cpp', model: 'check', segments, content: null, aec: null, autostop: null }));
    const clusters = {};
    for (const v of room.voices) {
        const clip = path.join(outdir, `voice-clip-${STEM}-mic-${v.label}-1.wav`);
        silentWav(clip);
        clusters[v.label] = [clip];
    }
    fs.writeFileSync(path.join(outdir, `mic-clips-${STEM}.json`), JSON.stringify({ version: 1, stem: STEM, input: 'aec', clusters }));
    fs.writeFileSync(path.join(outdir, `mic-split-${STEM}.json`), JSON.stringify({
        version: 1, stem: STEM, own_print: !!member, member_label: member ? room.voices.find((v) => v.voiceIndex === member).label : null, member_by: member ? 'print' : null,
        split: { voices: room.voices.map((v) => ({ voiceIndex: v.voiceIndex, totalSeconds: v.seconds })), memberVoiceIndex: member, solo: false },
        lines, labels: Object.fromEntries(room.voices.map((v) => [String(v.voiceIndex), v.label])),
    }));
    return lines;
}
// What a pipeline exit writes since SAA-405 P5 R2b when the mic split found no
// split (mic-split.js micSplitFileDoc): the waits hold for this file (R2c), so
// a fixture that stands for a finished pipeline writes it with the naming data.
function writeNoMicSplit(outdir) {
    fs.writeFileSync(path.join(outdir, `mic-split-${STEM}.json`), JSON.stringify({ version: 1, stem: STEM, own_print: false, member_label: null, member_by: null, split: null, lines: {} }));
}
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };

function writeWrapper(root) {
    const dir = path.join(root, 'wrapper');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: APP_NAME, version: '0.0.0', private: true, main: 'entry.js' }) + '\n');
    fs.writeFileSync(path.join(dir, 'entry.js'), `
const { app, safeStorage } = require('electron');
const fs = require('fs');
const path = require('path');
if (app.getName() !== ${JSON.stringify(APP_NAME)}) { console.error('wrapper: app name is ' + app.getName() + ': refusing'); process.exit(2); }
app.setPath('userData', process.env.CHECK_USERDATA);
if (process.env.CHECK_MODE === 'encrypt') {
  app.whenReady().then(() => {
    fs.writeFileSync(process.env.CHECK_TOKEN_FILE, safeStorage.encryptString(process.env.CHECK_TOKEN_JSON), { mode: 0o600 });
    app.quit();
  });
} else if (process.env.CHECK_MODE === 'decrypt') {
  app.whenReady().then(() => {
    fs.writeFileSync(process.env.CHECK_OUT_FILE, safeStorage.decryptString(fs.readFileSync(process.env.CHECK_TOKEN_FILE)), { mode: 0o600 });
    app.quit();
  });
} else {
  // The team fixture (SAA-348): main.js's native confirmation can't be clicked
  // over the DevTools protocol, so the wrapper answers it. Each dialog it is
  // shown is written to CHECK_DIALOG_FILE with when; CHECK_DIALOG_ANSWERS gives
  // one answer per dialog, in order. main.js itself is unchanged.
  if (process.env.CHECK_DIALOG_FILE) {
    const { dialog } = require('electron');
    const answers = String(process.env.CHECK_DIALOG_ANSWERS || '').split(',').filter(Boolean).map(Number);
    dialog.showMessageBox = async (...args) => {
      const o = args.find((a) => a && typeof a === 'object' && typeof a.message === 'string') || {};
      fs.appendFileSync(process.env.CHECK_DIALOG_FILE, JSON.stringify({ at: Date.now(), message: o.message, detail: o.detail, buttons: o.buttons, defaultId: o.defaultId, cancelId: o.cancelId }) + '\\n');
      return { response: answers.length ? answers.shift() : (o.cancelId ?? 0), checkboxChecked: false };
    };
  }
  // SAA-419: the tray's menu can't be clicked over the DevTools protocol either.
  // With CHECK_TRAY_CLICK set, each tray menu the app builds (the one with
  // "Quit…" at its top level) is logged by its labels, and the first holding
  // that label has it clicked once, CHECK_TRAY_CLICK_DELAY_MS after it is
  // built. main.js itself is unchanged.
  if (process.env.CHECK_TRAY_CLICK) {
    const { Menu } = require('electron');
    const build = Menu.buildFromTemplate.bind(Menu);
    const want = process.env.CHECK_TRAY_CLICK;
    let clicked = false;
    Menu.buildFromTemplate = (items) => {
      const top = Array.isArray(items) ? items.filter((i) => i && typeof i.label === 'string') : [];
      if (top.some((i) => i.label === 'Quit…')) {
        console.error('wrapper: tray menu ' + JSON.stringify(top.map((i) => i.label)));
        const item = top.find((i) => i.label === want && typeof i.click === 'function');
        if (item && !clicked) {
          clicked = true;
          setTimeout(() => { console.error('wrapper: clicked ' + JSON.stringify(want)); item.click(); }, Number(process.env.CHECK_TRAY_CLICK_DELAY_MS || 3000));
        }
      }
      return build(items);
    };
  }
  require(${JSON.stringify(MAIN_JS)});
}
`);
    return dir;
}

// What the app's recovery pass would pick up: capture-recover.ts's own
// unfinishedCaptures, imported by a probe run through the server's tsx. The probe
// only imports it; capture-recover.ts and capture-cli.ts run nothing on import
// (each runs only when it is process.argv[1]). It reads the two folders and
// returns, and the folders are this run's own.
function recoveryWouldFinish(root) {
    const mk = (name, withPid) => {
        const dir = path.join(root, name);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, `manifest-${STEM}.json`), JSON.stringify({ recording_id: 'CHECK-RECOVERY' }));
        fs.writeFileSync(path.join(dir, `pipeline-${STEM}.json`), JSON.stringify({
            pipeline: 'capture', updated_at: new Date().toISOString(), ...(withPid ? { pid: process.pid } : {}),
            steps: { transcribe: { state: 'ok' }, classify: { state: 'ok' }, diarize: { state: 'running' } },
        }));
        return dir;
    };
    const dirs = [mk('recovery-with-pid', true), mk('recovery-without-pid', false)];
    const probe = path.join(root, 'recovery-probe.mts');
    fs.writeFileSync(probe, `import { unfinishedCaptures } from ${JSON.stringify(path.join(SERVER_DIR, 'src', 'pipeline', 'capture-recover.ts'))};\n`
        + `process.stdout.write(JSON.stringify(JSON.parse(process.env.CHECK_DIRS).map((d) => unfinishedCaptures(d))));\n`);
    const r = spawnSync(TSX, [probe], { cwd: SERVER_DIR, encoding: 'utf8', timeout: 60000, env: { ...process.env, CHECK_DIRS: JSON.stringify(dirs) } });
    try { return { ok: true, lists: JSON.parse(r.stdout) }; } catch { return { ok: false, detail: `${r.status} ${(r.stderr || '').split('\n').slice(0, 3).join(' | ')}` }; }
}

// A voice-prints store, encrypted and read back by the wrapper's own
// safeStorage (the keychain item this run creates and deletes), as main.js
// encrypts and reads it. Made-up three-number vectors.
function wrapperCrypt(ctx, mode, file, { json = null, out = null } = {}) {
    const r = spawnSync(ELECTRON, [ctx.wrapper], {
        encoding: 'utf8', timeout: 60000,
        env: { ...process.env, CHECK_MODE: mode, CHECK_USERDATA: path.join(ctx.root, `userdata-${mode}`), CHECK_TOKEN_FILE: file,
            ...(json !== null ? { CHECK_TOKEN_JSON: json } : {}), ...(out ? { CHECK_OUT_FILE: out } : {}) },
    });
    return r.status;
}
function keychainHas(item) {
    return spawnSync('security', ['find-generic-password', '-s', item], { encoding: 'utf8' }).status === 0;
}

// --- one fixture ----------------------------------------------------------------------
async function runFixture(fx, n, ctx) {
    const root = path.join(ctx.root, fx.name);
    const support = path.join(root, 'support');
    const outdir = path.join(support, 'recordings');
    fs.mkdirSync(outdir, { recursive: true });
    fs.writeFileSync(path.join(support, 'capture-server.json'), JSON.stringify({ url: ctx.stub.url }) + '\n');
    if (!fx.noToken) fs.copyFileSync(ctx.tokenFile, path.join(support, 'capture-token.bin'));
    if (fx.cachedSelf) fs.writeFileSync(path.join(support, 'identity-self.json'), JSON.stringify({ name: fx.cachedSelf, set_at: new Date().toISOString() }) + '\n');
    writeCapture(outdir, n, fx.triggerApp !== undefined ? { triggerApp: fx.triggerApp } : {});
    const pipelinePath = path.join(outdir, `pipeline-${STEM}.json`);
    // SAA-260 step 5: a capture decided at its stop has its voices, so its
    // pipeline has finished, as a real one has once diarize is done; the upload
    // queue then sends it (pipelineSettled). transcribe, classify and the pid
    // are kept.
    if (fx.pipelineDone) {
        const doc = JSON.parse(fs.readFileSync(pipelinePath, 'utf8'));
        doc.steps.diarize = { state: 'ok' };
        fs.writeFileSync(pipelinePath, JSON.stringify(doc, null, 2) + '\n');
    }
    let pipelineWritten = fs.readFileSync(pipelinePath, 'utf8');
    const failuresBefore = failures;
    if (fx.voices === 'ready') writeVoices(outdir, fx.talk, { noClip: fx.noClip || [], vecs: fx.voiceVecs || null });
    if (fx.room) writeRoom(outdir, fx.room);
    let postsBeforeSave = null;
    // Voice prints on: the setting the opt-in screen writes (voice-prints.js
    // enable), and nothing else; no store.
    if (fx.printsOn) {
        const vpDir = path.join(support, 'voice-prints');
        fs.mkdirSync(vpDir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(vpDir, 'setting.json'), JSON.stringify({ enabled: true, statementVersion: STATEMENT_VERSION, consentedAt: new Date().toISOString() }) + '\n', { mode: 0o600 });
    }
    const storeFile = path.join(support, 'voice-prints', 'profiles.json');
    // SAA-260 step 5: people's prints, each from one earlier call, so the
    // naming decision has someone to rank this capture's voices against.
    if (fx.plantPeople) {
        const unit = (v) => { const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0)); return v.map((x) => x / n); };
        const people = {};
        for (const p of fx.plantPeople) {
            const vec = unit(p.vec);
            people[p.id] = { name: p.name, sources: [{ stem: '2026-10-30T10-00-00Z', voice: 1, vec }], embedding: vec, count: 1 };
        }
        wrapperCrypt(ctx, 'encrypt', storeFile, { json: JSON.stringify({ version: 1, self: null, people }) });
    }
    // Commit 8: what an automatic answer leaves on disk besides the answer.
    if (fx.plantVoiceDecision) fs.writeFileSync(path.join(outdir, `voice-decision-${STEM}.json`), JSON.stringify({ stem: STEM, named_automatically: fx.plantVoiceDecision }) + '\n');
    if (fx.plantVoiceNames) fs.writeFileSync(path.join(outdir, `voice-names-${STEM}.json`), JSON.stringify({ voice_names_version: 1, stem: STEM, answered_at: '2026-11-01T15:45:00.000Z', voices: fx.plantVoiceNames }) + '\n');
    // An identity answer that can't be written (SAA-260 step 5): a folder where
    // writeAnswer's temporary file goes.
    if (fx.blockAnswerWrite) fs.mkdirSync(path.join(outdir, `identity-${STEM}.json.tmp`));
    // An earlier upload of this capture that failed for good (SAA-260 step 5):
    // main.js enqueueUpload won't queue it again.
    if (fx.plantFailedUpload) {
        const qdir = path.join(support, 'upload-queue');
        fs.mkdirSync(qdir, { recursive: true });
        fs.writeFileSync(path.join(qdir, `${STEM}.json`), JSON.stringify({
            stem: STEM, state: 'failed', queuedAt: '2026-11-01T15:40:00.000Z', attempts: 1, nextAttemptAt: '2026-11-01T15:40:00.000Z',
            lastStatus: 422, lastError: 'check', recordingId: null, sentAt: null, identityAcceptedAt: null,
        }, null, 2) + '\n');
    }
    const identityFile = path.join(outdir, `identity-${STEM}.json`);
    if (fx.saved) fs.writeFileSync(identityFile, JSON.stringify(fx.saved, null, 2) + '\n');
    // SAA-416: before the window opens, the capture is on the tray's pending
    // list and its item reads as main.js renderTray labels it (the time stands
    // in as "T"; check-mic-split W6 holds renderTray to this call).
    if (fx.expectPendingLabel) {
        const pending = pendingVoiceNamingStems(outdir).includes(STEM);
        const label = voiceNamingLabel(voicesToName(outdir, STEM), 'T');
        check(`${fx.name}: on the tray's pending list, its item labelled "${fx.expectPendingLabel}"`, pending && label === fx.expectPendingLabel,
            JSON.stringify({ pending, label, left: voicesToName(outdir, STEM) }));
    }

    const stub = ctx.stub.state;
    stub.offline = !!fx.offline;
    stub.people = fx.people || PEOPLE;
    stub.preview = fx.preview;
    stub.posts = [];
    stub.peopleAsks = [];
    stub.previewBodies = [];
    // SAA-260 step 5, commit 8: the person ids the server puts on the voices.
    stub.peopleReply = fx.stubPeople || null;

    const port = await freePort();
    let log = '';
    const child = spawn(ELECTRON, [ctx.wrapper, `--remote-debugging-port=${port}`], {
        env: (() => {
            const env = { ...process.env, CLIPWISE_SUPPORT_DIR: support, CHECK_USERDATA: path.join(root, 'userdata') };
            delete env[SWITCH];
            delete env[OPEN_SWITCH];
            if (fx.hardening) env[OPEN_SWITCH] = 'meetings,voice-prints,team-notice';
            if (fx.team) {
                env[OPEN_SWITCH] = 'team-notice';
                env.CHECK_DIALOG_FILE = path.join(root, 'dialogs.jsonl');
                env.CHECK_DIALOG_ANSWERS = '0,1,1';
            }
            delete env.CHECK_TRAY_CLICK;
            if (fx.signOut) {
                env.CHECK_DIALOG_FILE = path.join(root, 'dialogs.jsonl');
                env.CHECK_DIALOG_ANSWERS = fx.signOut.answers;
                env.CHECK_TRAY_CLICK = 'Sign out';
            }
            const value = fx.switchValue !== undefined ? fx.switchValue : fx.open ? `${STEM}:${fx.open}` : STEM;
            if (value !== null) env[SWITCH] = value;
            // The stop prompt's wait (SAA-260 step 5): main.js's check-only cap,
            // read only with the switch set, so a fixture whose voices are
            // still being found opens after 2 s rather than 300. A fixture can
            // give its own (waitCapMs), or none (null) to keep the real cap.
            delete env.CLIPWISE_CHECK_WAIT_CAP_MS;
            const cap = fx.waitCapMs !== undefined ? fx.waitCapMs : 2000;
            if (cap !== null) env.CLIPWISE_CHECK_WAIT_CAP_MS = String(cap);
            return env;
        })(),
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let deletedOnOpen = false;
    const onLog = (d) => {
        log += d;
        if (fx.deleteSavedOnOpen && !deletedOnOpen && /check switch: opening the identity window \(correct\)/.test(log)) {
            deletedOnOpen = true;
            fs.rmSync(identityFile, { force: true });
        }
    };
    child.stdout.on('data', onLog);
    child.stderr.on('data', onLog);
    let exited = null;
    child.on('exit', (c, s) => { exited = `${c} ${s}`; });
    const t = (s) => `${fx.name}: ${s}`;

    try {
        if (fx.team) {
            await teamChecks(port, () => log, t, ctx.stub.state, path.join(root, 'dialogs.jsonl'));
            return;
        }
        if (fx.signOut || fx.noToken) {
            await signOutChecks(fx, () => log, t, ctx.stub.state, path.join(root, 'dialogs.jsonl'), path.join(support, 'capture-token.bin'), ctx.tokenFile);
            return;
        }
        // SAA-260 step 5: the naming decision at stop.
        const markerFile = path.join(outdir, `identity-later-${STEM}.json`);
        const voiceNamesFile = path.join(outdir, `voice-names-${STEM}.json`);
        const voiceDecisionFile = path.join(outdir, `voice-decision-${STEM}.json`);
        const flowLines = () => log.split('\n').filter((l) => /naming-decision|prompt-flow|calendar-preview|check override/.test(l)).join(' | ');
        const readScores = () => { try { return fs.readFileSync(path.join(support, 'voice-prints', 'scores.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
        if (fx.expectAuto) {
            const line = `naming-decision ${STEM}: auto (all_named) named=2 suggested=0 unnamed=0`;
            check(t(`main.js logs "${line}"`), !!(await waitFor(() => log.includes(line), 20000)), flowLines());
            const post = await waitFor(() => stub.posts.find((p) => p.identity && p.voiceNames) || false, 15000);
            const page = await connectPage(port, 3000);
            check(t('no window opens'), !page, 'an identity window opened');
            if (page) page.close();
            const saved = readJson(identityFile);
            check(t('the answer file holds the people named by voice, with their person ids, the scope (work) and the host\'s name'),
                !!saved && JSON.stringify(saved.guests) === JSON.stringify(fx.expectAuto.guests) && saved.scope === 'work' && saved.self && saved.self.name === HOST,
                JSON.stringify(saved));
            const names = readJson(voiceNamesFile);
            check(t('voice-names names each voice'), !!names && JSON.stringify(names.voices) === JSON.stringify(fx.expectAuto.voiceNames), JSON.stringify(names));
            const vd = readJson(voiceDecisionFile);
            check(t('voice-decision lists both voices as named automatically'), !!vd && JSON.stringify(vd.named_automatically) === '[1,2]', JSON.stringify(vd));
            check(t('the later-marker is gone: the call is answered'), !fs.existsSync(markerFile));
            check(t('POST /captures carries the same guests and voice names'),
                !!post && JSON.stringify(post.identity.guests) === JSON.stringify(fx.expectAuto.guests) && JSON.stringify(post.voiceNames.voices) === JSON.stringify(fx.expectAuto.voiceNames),
                JSON.stringify(post && { guests: post.identity.guests, voices: post.voiceNames.voices }));
            check(t('an invitee with no voice (Dana) is not a guest in the upload'),
                !!post && !JSON.stringify(post.identity.guests).includes(P.dana) && !JSON.stringify(post.identity.guests).includes('Dana Lee'),
                JSON.stringify(post && post.identity.guests));
            check(t('control: Dana was an invitee in the preview the decision read'), fx.preview.inviteePersonIds.includes(P.dana));
            // Commit 8: the server's reply put Ann and Bob on the voices; named
            // automatically, neither is enrolled or counted.
            const enrolLine = await waitFor(() => log.split('\n').find((l) => l.includes(`voice prints ${STEM}: enrolled`)) || false, 15000);
            check(t('enrolment from the reply enrols neither automatic name: "enrolled 0, counted 0, refused 2"'),
                !!enrolLine && enrolLine.includes('enrolled 0, counted 0, refused 2'), String(enrolLine));
            const scores = readScores();
            const decisions = scores.filter((l) => l.kind === 'decision' && l.stem === STEM);
            check(t('the score log has one decision line per voice: named, why calendar'),
                decisions.length === 2 && decisions.every((d) => d.outcome === 'named' && d.why === 'calendar'), JSON.stringify(decisions));
            const confirmed = scores.filter((l) => l.kind === 'confirmed' && l.stem === STEM);
            check(t('and a confirmed line per voice refusing it: named_automatically, no person'),
                confirmed.length === 2 && confirmed.every((l) => l.personId === null && l.reason === 'named_automatically'), JSON.stringify(confirmed));
            return;
        }
        if (fx.expectConfirmedSave) {
            const page = await connectPage(port, 20000);
            check(t('the correction window opens'), !!page, flowLines());
            if (!page) return;
            await waitFor(() => page.evaluate(`document.querySelectorAll('#chips .chip').length > 0`), 8000);
            await page.evaluate(`document.querySelector('#save').click()`);
            const enrolLine = await waitFor(() => log.split('\n').find((l) => l.includes(`voice prints ${STEM}: enrolled`)) || false, 15000);
            check(t('the member\'s Save removes the voice-decision file, and says so'),
                !fs.existsSync(voiceDecisionFile) && log.includes(`voice prints ${STEM}: automatic names confirmed by the member's save`),
                log.split('\n').filter((l) => /voice prints/.test(l)).join(' | '));
            check(t('the next enrolment for the call enrols both voices: "enrolled 2, counted 0, refused 0"'),
                !!enrolLine && enrolLine.includes('enrolled 2, counted 0, refused 0'), String(enrolLine));
            const confirmed = readScores().filter((l) => l.kind === 'confirmed' && l.stem === STEM);
            check(t('its confirmed lines name Ann and Bob, and none refuses named_automatically'),
                confirmed.length === 2 && confirmed.some((l) => l.voice === 1 && l.personId === P.ann) && confirmed.some((l) => l.voice === 2 && l.personId === P.bob)
                    && !confirmed.some((l) => l.reason === 'named_automatically'), JSON.stringify(confirmed));
            page.close();
            return;
        }
        if (fx.quitDuringWait) {
            const asked = await waitFor(() => /calendar-preview \S+: \w+/.test(log), 20000);
            await pause(4000);
            const page = await connectPage(port, 1000);
            check(t('during the wait (preview settled, voices still being found) no window is open'), !!asked && !page, flowLines());
            if (page) page.close();
            child.kill('SIGTERM');
            await waitFor(() => exited !== null, 8000);
            check(t('the app ended during the wait'), exited !== null);
            check(t('nothing was decided or answered: no naming-decision line, no answer file'),
                !/naming-decision/.test(log) && !fs.existsSync(identityFile), flowLines());
            check(t('the later-marker stays, and the tray\'s list of unanswered calls holds this one'),
                fs.existsSync(markerFile) && pendingIdentityStems(outdir).includes(STEM), JSON.stringify(pendingIdentityStems(outdir)));
            return;
        }
        if (fx.expectNoWindow) {
            // The app is up once its launch log reaches the update line; then a
            // window the switch opened would be on its way. Give it the same
            // time a real one takes, and look.
            await waitFor(() => /update: not checked/.test(log), 20000);
            const page = await connectPage(port, 8000);
            check(t('nothing is opened'), !page, 'an identity window opened');
            if (page) page.close();
            const lines = log.split('\n').filter((l) => /\[clipwise-recorder\] check switch:/.test(l));
            check(t(`the switch logs ${fx.expectSwitchLines.length === 0 ? 'nothing' : 'exactly one line, saying why'}`),
                JSON.stringify(lines) === JSON.stringify(fx.expectSwitchLines), JSON.stringify(lines));
            return;
        }
        const page = await connectPage(port, 20000);
        check(t('the switch opens the identity window'), !!page, `exited=${exited}; log tail: ${log.split('\n').slice(-5).join(' | ')}`);
        if (!page) return;
        // Commit 7: what a voice row holds, read from the page's DOM.
        const rowState = (idx) => page.evaluate(`(() => {
            const row = document.querySelector('.voice-row[data-voice="${idx}"]');
            if (!row) return null;
            const chip = row.querySelector('button.suggestion');
            return { chosen: row.querySelector('select').value, suggestion: chip ? chip.textContent : null };
        })()`);
        const fieldChips = () => page.evaluate(`[...document.querySelectorAll('#chips .chip')].map((c) => ({ name: c.querySelector('.name') ? c.querySelector('.name').textContent : null, personId: c.dataset.personId || null }))`);
        if (fx.expectAutoStopWindow) {
            check(t('the window is a floating panel even after an auto-stop: "panel, on top yes, focusable yes"'),
                log.includes('[clipwise-recorder] identity window: panel, on top yes, focusable yes'), flowLines());
            check(t('and it was shown without taking focus'),
                !!(await waitFor(() => log.includes(`[clipwise-recorder] identity ${STEM}: stop window shown without focus`), 8000)),
                log.split('\n').filter((l) => /stop window shown|identity window:/.test(l)).join(' | '));
            page.close();
            return;
        }
        if (fx.expectStart) {
            const want = fx.expectStart;
            const rows = await waitFor(async () => { const a = await rowState(1); const b = await rowState(2); return a && b ? [a, b] : false; }, 10000);
            const pre = Object.keys(want.prefilled).length;
            const sug = Object.keys(want.suggested).length;
            // Waited for, not read once: the lines come through the app's stderr
            // pipe, which can arrive after the page has drawn the rows.
            const startLines = await waitFor(() => log.includes(`identity ${STEM}: voices pre-filled ${pre}, suggested ${sug}`)
                && log.includes(`identity ${STEM}: stop window shown with focus`), 8000);
            check(t(`main.js logs "voices pre-filled ${pre}, suggested ${sug}", and the manual stop's window was shown with focus`),
                !!startLines, log.split('\n').filter((l) => /voices pre-filled|stop window shown|naming-decision/.test(l)).join(' | '));
            check(t(`the named voice arrives chosen on its row (${JSON.stringify(want.prefilled)}), with no chip; its person is on the field with their person id`),
                !!rows && rows[0].chosen === want.prefilled[1] && rows[0].suggestion === null
                    && (await fieldChips()).some((c) => c.name === want.prefilled[1] && c.personId === P.ann),
                JSON.stringify({ rows, chips: await fieldChips() }));
            check(t(`the suggested voice has the dashed chip "Suggested: ${want.suggested[2]}", nothing chosen, and its person is not on the field`),
                !!rows && rows[1].chosen === '' && rows[1].suggestion === `Suggested: ${want.suggested[2]}`
                    && !(await fieldChips()).some((c) => c.name === want.suggested[2]),
                JSON.stringify({ rows, chips: await fieldChips() }));
            if (want.tap) {
                await page.evaluate(`document.querySelector('.voice-row[data-voice="${want.tap}"] button.suggestion').click()`);
                const after = await waitFor(async () => { const r = await rowState(want.tap); return r && r.chosen ? r : false; }, 5000);
                check(t('one tap chooses the suggested person for that voice, and the chip goes'), !!after && after.chosen === want.suggested[want.tap] && after.suggestion === null, JSON.stringify(after));
            }
            await page.evaluate(`document.querySelector('#save').click()`);
            const names = await waitFor(() => readJson(voiceNamesFile) || false, 8000);
            const saved = readJson(identityFile);
            check(t(`Save sends ${want.tap ? 'the tapped suggestion and the named voice' : 'the named voice with no tap, and the untapped suggestion as unnamed'}`),
                !!names && JSON.stringify(names.voices) === JSON.stringify(want.voiceNames), JSON.stringify(names && names.voices));
            check(t(`the answer's guests are ${want.tap ? 'both people' : 'the named person only'}, with person ids`),
                !!saved && JSON.stringify(saved.guests) === JSON.stringify(want.guests), JSON.stringify(saved && saved.guests));
            page.close();
            return;
        }
        if (fx.expectAsked) {
            check(t(`main.js logs "${fx.expectAsked.line}", and the window opens`), log.includes(fx.expectAsked.line), flowLines());
            if (fx.expectAsked.prefilled) {
                const rows = await waitFor(async () => { const a = await rowState(1); const b = await rowState(2); return a && b && a.chosen && b.chosen ? [a, b] : false; }, 10000);
                check(t('after the automatic answer failed, the named voices arrive chosen on their rows, not as chips'),
                    !!rows && rows[0].chosen === fx.expectAsked.prefilled[1] && rows[1].chosen === fx.expectAsked.prefilled[2] && rows.every((r) => r.suggestion === null),
                    JSON.stringify(rows));
            }
            if (fx.expectAsked.suggestedPerson) {
                const chip = await waitFor(() => page.evaluate(`(() => { const b = document.querySelector('#suggested button.suggestion'); return b ? b.textContent : false; })()`), 10000);
                check(t(`one voice, suggested: a dashed chip under the field ("Suggested: ${fx.expectAsked.suggestedPerson}"), and the person is not on the field`),
                    chip === `Suggested: ${fx.expectAsked.suggestedPerson}` && !(await fieldChips()).some((c) => c.name === fx.expectAsked.suggestedPerson),
                    JSON.stringify({ chip, chips: await fieldChips() }));
            }
            if (fx.expectAsked.noFiles) {
                check(t('nothing is left half-written: no answer, no voice-names, no voice-decision; the later-marker stays'),
                    !fs.existsSync(identityFile) && !fs.existsSync(voiceNamesFile) && !fs.existsSync(voiceDecisionFile) && fs.existsSync(markerFile),
                    JSON.stringify(fs.readdirSync(outdir).filter((f) => !f.endsWith('.wav'))));
            }
            if (fx.expectAsked.noPost) {
                const entry = readJson(path.join(support, 'upload-queue', `${STEM}.json`));
                check(t('nothing was sent, and the failed queue entry is as it was'),
                    !stub.posts.some((p) => p.identity || p.voiceNames) && !!entry && entry.state === 'failed', JSON.stringify({ posts: stub.posts.length, entry }));
            }
            page.close();
            return;
        }
        check(t('the wrapper was not turned away by a single-instance lock'), !/another Clipwise is already running/.test(log));
        if (fx.hardening) {
            page.close();
            await hardeningChecks(port, () => log, t);
            return;
        }
        await page.evaluate(PAGE_HELPERS);
        const ev = (js) => page.evaluate(js);
        const windowOpen = async () => {
            const res = await fetch(`http://127.0.0.1:${port}/json/list`);
            return (await res.json()).some((x) => /identity\.html/.test(x.url));
        };

        if (fx.expectLoadFailed) {
            check(t('the saved answer was there when the window opened, and was deleted before the page asked for it'), deletedOnOpen);
            const shown = await waitFor(() => ev(`__check.q('#load-failed') ? __check.q('#load-failed').textContent.trim() : false`), 8000);
            check(t(`the field is replaced by "${fx.expectLoadFailed}"`), shown === fx.expectLoadFailed && !(await ev(`!!__check.q('#people-input')`)), JSON.stringify(shown));
            check(t('Save is disabled'), await ev(`__check.q('#save').disabled`));
            await ev(`__check.q('#save').click(); document.activeElement && document.activeElement.blur(); document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
            await pause(1500);
            check(t('clicking Save or pressing Enter writes nothing and sends nothing; the window stays open'),
                !fs.existsSync(identityFile) && !stub.posts.some((p) => p.identity) && (await windowOpen()),
                `identity file: ${fs.existsSync(identityFile)}; posts: ${JSON.stringify(stub.posts)}`);
            page.close();
            return;
        }

        if (fx.escapeCheck) {
            await waitFor(() => ev(`!!__check.q('#recorded-by') && __check.q('#recorded-by').textContent.trim().length > 0`), 5000);
            await ev(`__check.type('Gus')`);
            await waitFor(() => ev(`__check.qa('#results button').length > 0`), 5000);
            await ev(`__check.q('#people-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
            await pause(1000);
            const after = await ev(`({ text: __check.q('#people-input').value, results: __check.qa('#results button').length })`);
            check(t('Escape in the text box clears it and its results'), after.text === '' && after.results === 0, JSON.stringify(after));
            check(t('Escape in the text box does not skip: the window is still open and nothing is written'),
                (await windowOpen()) && !fs.existsSync(identityFile), `identity file: ${fs.existsSync(identityFile)}`);
            // The control: focus on nothing editable, Escape is Skip.
            await ev(`document.activeElement && document.activeElement.blur(); document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
            const closed = await waitFor(async () => !(await windowOpen()), 8000);
            check(t('control: with focus on the window body, Escape skips: the window closes'), !!closed);
            check(t('and Skip writes no answer'), !fs.existsSync(identityFile));
            page.close();
            return;
        }

        // The calendar preview lands within its wait; the page settles.
        if (fx.preview) await waitFor(() => ev(`__check.qa('#chips .chip').length > 0 || !!__check.q('#large-chip')`), 8000);
        await waitFor(() => ev(`!!__check.q('#recorded-by') && __check.q('#recorded-by').textContent.trim().length > 0`), 5000);

        const footer = await ev(`__check.q('#recorded-by') ? __check.q('#recorded-by').textContent.trim() : null`);
        const wantFooter = fx.expectFooter || `Recorded by ${HOST} (you)`;
        check(t(`the footer reads "${wantFooter}"`), footer === wantFooter, JSON.stringify(footer));
        check(t('the footer never says "Voice 1 is you"'), !/Voice 1 is you/.test(footer || ''), JSON.stringify(footer));

        // SAA-405 P5 R6 guard 1: the mic box is gone from every window.
        if (fx.expectNoMicBox) {
            const box = await ev(`(() => ({ input: !!__check.q('#mic-shared'), section: !!__check.q('#mic-section'), checkbox: __check.qa('input[type=checkbox]').length, text: /spoke into my mic/i.test(document.body.innerText) }))()`);
            check(t('the window has no "Someone else spoke into my mic" box'),
                !!box && !box.input && !box.section && box.checkbox === 0 && !box.text, JSON.stringify(box));
        }

        if (fx.preview) {
            const callLine = await ev(`__check.q('#call-line') ? __check.q('#call-line').textContent : ''`);
            check(t('the call line carries the calendar title'), callLine.includes(fx.preview.title), JSON.stringify(callLine));
        }
        if (fx.expectOpenChips) {
            const open = await ev(`__check.chips().map((c) => ({ text: c.text, personId: c.personId }))`);
            const got = open.map((c) => ({ text: fx.expectOpenChips.find((e) => c.text.includes(e.text))?.text || c.text, personId: c.personId }));
            check(t('Change attendees… opens the saved guests as chips, a personId kept, the host never a chip'),
                JSON.stringify(got) === JSON.stringify(fx.expectOpenChips) && !open.some((c) => c.text.includes(HOST)), JSON.stringify(open));
        }
        if (fx.open === 'voices') {
            const title = await ev(`document.title`);
            check(t('Name voices / Fix names opens the same window ("Who was on this call?")'), title === 'Who was on this call?', JSON.stringify(title));
        }
        if (fx.expectLargeLabel) {
            const label = await ev(`__check.q('#large-chip') ? __check.q('#large-chip').textContent : null`);
            check(t(`the large-call chip reads "${fx.expectLargeLabel}"`), !!label && label.includes(fx.expectLargeLabel), JSON.stringify(label));
            const chips = await ev(`__check.chips()`);
            check(t('no invitee chips on a large call'), chips.length === 0, JSON.stringify(chips));
        }
        if (!fx.offline) {
            // Recent's ask has been answered before the row is read, so an
            // empty row is the page's doing, not a reply still on its way.
            const recentAsks = () => stub.peopleAsks.filter((a) => !(a.q || '').trim());
            const asked = await waitFor(() => recentAsks().length > 0, 8000);
            await pause(400);
            const recentIds = () => ev(`__check.qa('#recent button[data-person-id]').map((b) => b.dataset.personId)`);
            const recent = await ev(`__check.qa('#recent button[data-person-id]').map((b) => ({ id: b.dataset.personId, text: b.textContent.trim() }))`);
            if (fx.expectNoRecent) {
                check(t('no Recent row when nobody is known'), recent.length === 0, JSON.stringify(recent));
            } else if (fx.preview) {
                // SAA-260 11-07 item 1: the calendar filled the field.
                check(t(`with the calendar's invitees in the field, the Recent row is empty (Recent was asked: ${!!asked}; the stub knows ${stub.people.length} people)`),
                    !!asked && stub.people.length > 0 && recent.length === 0, JSON.stringify(recent));
            } else {
                check(t('the Recent row offers known people, at most four, never the host'),
                    recent.length > 0 && recent.length <= 4 && !recent.some((r) => r.id === P.host || /Jon Example/.test(r.text)), JSON.stringify(recent));
            }
            if (fx.expectNoScopePicked) {
                const active = await ev(`__check.qa('#scope button.active').map((b) => b.dataset.value)`);
                check(t('control: no scope is picked'), active.length === 0, JSON.stringify(active));
                check(t('with no scope picked, Recent is asked with no scope, as before'),
                    recentAsks().length > 0 && recentAsks().every((a) => a.scope === null), JSON.stringify(stub.peopleAsks));
            }
            if (fx.expectRecentScope) {
                const want = fx.expectRecentScope;
                const lastScope = () => { const a = recentAsks(); return a.length ? a[a.length - 1].scope : undefined; };
                check(t(`opened on the saved scope, Recent is asked for "work" and offers ${JSON.stringify(want.work)}`),
                    lastScope() === 'work' && JSON.stringify(await recentIds()) === JSON.stringify(want.work),
                    `${JSON.stringify(stub.peopleAsks)} ${JSON.stringify(await recentIds())}`);
                for (const scope of ['personal', 'work']) {
                    const before = recentAsks().length;
                    await ev(`__check.q('#scope button[data-value="${scope}"]').click()`);
                    const got = await waitFor(async () => recentAsks().length > before && lastScope() === scope
                        && JSON.stringify(await recentIds()) === JSON.stringify(want[scope]), 5000);
                    check(t(`switching to ${scope} asks Recent again for "${scope}" and the row offers ${JSON.stringify(want[scope])}`), !!got,
                        `${JSON.stringify(stub.peopleAsks)} ${JSON.stringify(await recentIds())}`);
                }
            }
            // Typing the host's name: no result for the backfill person, and Enter adds nothing.
            await ev(`__check.type('Jon Ex')`);
            await pause(800);
            const hostResults = await ev(`__check.qa('#results button[data-person-id]').map((b) => b.dataset.personId)`);
            check(t('search never offers the person carrying the host\'s name'), !hostResults.includes(P.host), JSON.stringify(hostResults));
            await ev(`__check.type('Jon Example'); __check.enter(__check.q('#people-input'))`);
            await pause(500);
            const afterHost = await ev(`__check.chips()`);
            check(t('typing the host\'s own name adds no chip'), !afterHost.some((c) => /Jon Example/.test(c.text)), JSON.stringify(afterHost));
            await ev(`__check.type('')`);
        }

        // The member's steps.
        for (const step of fx.drive) {
            if (step.remove) {
                const removed = await ev(`(() => { const c = __check.qa('#chips .chip').find((x) => x.textContent.includes(${JSON.stringify(step.remove)})); if (!c) return false; c.querySelector('.remove').click(); return true; })()`);
                await pause(200);
                const left = await ev(`__check.chips()`);
                check(t(`removing the "${step.remove}" chip takes it off the field`), removed && !left.some((c) => c.text.includes(step.remove)), JSON.stringify(left));
            } else if (step.pick) {
                await ev(`__check.type(${JSON.stringify(step.pick)})`);
                const ok = await waitFor(() => ev(`!!__check.q('#results button[data-person-id="${step.id}"]')`), 5000);
                check(t(`search for "${step.pick}" offers that person`), !!ok);
                if (ok) await ev(`__check.q('#results button[data-person-id="${step.id}"]').click()`);
            } else if (step.type) {
                await ev(`__check.type(${JSON.stringify(step.type)})`);
                await pause(900); // the search answers, or fails, before Enter
                await ev(`__check.enter(__check.q('#people-input'))`);
                await pause(300);
            } else if (step.nameAddress) {
                const sel = `#chips .chip[data-email="${step.nameAddress}"]`;
                // SAA-260 11-07 item 5: an address-only chip says it can be named;
                // a chip with a name never does.
                const marks = await ev(`__check.qa('#chips .chip').map((c) => ({ email: c.dataset.email || '', named: !!c.dataset.named, add: !!c.querySelector('.add-name') && c.querySelector('.add-name').textContent }))`);
                const addr = marks.find((m) => m.email === step.nameAddress);
                check(t(`the address chip ${step.nameAddress} shows "· add name"`), !!addr && addr.add === '· add name', JSON.stringify(marks));
                check(t('control: no chip with a name shows "· add name"'), marks.some((m) => m.named) && marks.filter((m) => m.named).every((m) => !m.add), JSON.stringify(marks));
                await ev(`__check.q('${sel}').click()`);
                const ok = await waitFor(() => ev(`!!__check.q('${sel} input')`), 3000);
                check(t(`the address chip ${step.nameAddress} opens a name box`), !!ok);
                if (ok) {
                    await ev(`(() => { const i = __check.q('${sel} input'); i.value = ${JSON.stringify(step.text)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
                    await pause(900);
                    await ev(`__check.enter(__check.q('${sel} input'))`);
                    await pause(300);
                    const after = await ev(`(() => { const c = __check.q('${sel}'); return c ? { named: !!c.dataset.named, add: !!c.querySelector('.add-name') } : null; })()`);
                    check(t(`control: once named, ${step.nameAddress}'s chip does not show "· add name"`), !!after && after.named && !after.add, JSON.stringify(after));
                }
            } else if (step.showLarge) {
                await ev(`__check.q('#show-large').click()`);
                await pause(300);
                const offered = await ev(`__check.qa('#large-suggestions button').length`);
                check(t(`"Show the ${step.showLarge}" offers all ${step.showLarge} invitees`), offered === step.showLarge, String(offered));
            } else if (step.voice) {
                // handled once voices are on screen, below
            }
        }

        // Voices.
        if (fx.voices === 'late') {
            const before = await ev(`__check.q('#voices-finding') ? __check.q('#voices-finding').textContent.trim() : null`);
            check(t(`before the voices are ready, the voices part reads "${FINDING}"`), before === FINDING, JSON.stringify(before));
            if (fx.plantEmbedding) {
                // A second listener on the page, beside the page's own, keeps
                // what main.js sent exactly as it arrived.
                await ev(`(() => { window.__voicesSent = null; window.clipwise.on('identity:voices', (_e, d) => { window.__voicesSent = JSON.stringify(d); }); return true; })()`);
            }
            writeVoices(outdir, fx.talk, { plant: !!fx.plantEmbedding });
            if (fx.plantEmbedding) {
                const sent = await waitFor(() => ev(`window.__voicesSent || false`), 12000);
                const onDisk = fs.readFileSync(path.join(outdir, `voices-${STEM}.json`), 'utf8') + fs.readFileSync(path.join(outdir, `diarize-${STEM}.json`), 'utf8');
                check(t('control: the voices and diarize files on disk do hold the planted embedding'), /embedding/.test(onDisk));
                check(t('what main.js sends the page holds no embedding, and each line\'s text, start and end as on disk'),
                    !!sent && !/embedding/.test(sent)
                        && JSON.stringify(JSON.parse(sent).namingData.voices.map((v) => v.lines)) === JSON.stringify(readJson(path.join(outdir, `voices-${STEM}.json`)).voices.map((v) => v.lines)),
                    String(sent));
            }
        }
        if (fx.voices === 'late' || fx.voices === 'ready') {
            const rows = await waitFor(() => ev(`__check.qa('.voice-row[data-voice]').length || false`), 12000);
            check(t('the voice rows fill in once the voices are ready'), rows >= 2, String(rows));
            if (!fx.room) {
                // SAA-405 P5 R3, control for the room fixtures' "Voices": with no
                // room voices the section reads as it did.
                const label = await ev(`__check.q('#voices-label').textContent.trim()`);
                check(t('with no room voices the section\'s label is "Voices on the call"'), label === 'Voices on the call', JSON.stringify(label));
            }
            const talk = await ev(`__check.qa('.voice-row[data-voice] .talk').map((e) => e.textContent.trim())`);
            check(t('each voice row shows its talk time, longest first'), talk.length >= 2 && talk[0] === `${Math.round(Math.max(...fx.talk) / 60)} min`, JSON.stringify(talk));
            if (fx.expectVoicesMore) {
                const more = await ev(`__check.q('#voices-more') ? __check.q('#voices-more').textContent : null`);
                check(t(`past two voices, the rest are behind "${fx.expectVoicesMore}"`), more === fx.expectVoicesMore && rows === 2, `${JSON.stringify(more)} rows=${rows}`);
            }
            if (fx.expandVoices) {
                await ev(`__check.q('#voices-more') && __check.q('#voices-more').click()`);
                const all = await waitFor(() => ev(`__check.qa('.voice-row[data-voice]').length === ${fx.expandVoices} && !__check.q('#voices-more')`), 3000);
                check(t(`control: clicking it shows all ${fx.expandVoices} voices`), !!all, String(await ev(`__check.qa('.voice-row[data-voice]').length`)));
            }
            if (fx.expectNoClip) {
                const row = (i) => ev(`(() => { const r = __check.q('.voice-row[data-voice="${i}"]'); if (!r) return null; const p = r.querySelector('.play'); return { play: !!p, disabled: !!p && p.disabled, note: r.querySelector('.no-clip') ? r.querySelector('.no-clip').textContent.trim() : null }; })()`);
                const without = await row(fx.expectNoClip.without);
                const withClip = await row(fx.expectNoClip.with);
                check(t(`Voice ${fx.expectNoClip.without}, with no clip, says "No clear clip for this voice" and has no Play button`),
                    !!without && without.note === 'No clear clip for this voice' && !without.play, JSON.stringify(without));
                check(t(`control: Voice ${fx.expectNoClip.with}, with a clip, has an enabled Play button and no such line`),
                    !!withClip && withClip.play && !withClip.disabled && withClip.note === null, JSON.stringify(withClip));
            }
            const options = await ev(`[...(__check.q('.voice-row[data-voice] select') || { options: [] }).options].map((o) => o.textContent.trim())`);
            check(t('a voice\'s choices are the people on chips, then "Leave unnamed" and "Add someone…"'),
                options.length >= 2 && options.includes('Leave unnamed') && options[options.length - 1] === 'Add someone…', JSON.stringify(options));
            for (const step of fx.drive.filter((s) => s.voice)) {
                await ev(`(() => { const s = __check.q('.voice-row[data-voice="${step.voice}"] select'); s.value = ${JSON.stringify(step.choose)}; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
            }
        }
        // SAA-405 P5 R3: the room's voices, rendered.
        if (fx.room) {
            const R = fx.room;
            const got = await waitFor(() => ev(`__check.qa('#room-rows .voice-row[data-room-voice]').length || false`), 15000);
            const view = await ev(`(() => {
              const shown = (s) => { const e = __check.q(s); return !!e && e.offsetParent !== null; };
              return {
                roomShown: shown('#room-group'), roomHead: shown('#room-group') ? __check.q('#room-group .group-head').textContent.trim() : null,
                callShown: shown('#call-group'), callHead: shown('#call-head') ? __check.q('#call-head').textContent.trim() : null,
                callRows: __check.qa('#voice-rows .voice-row[data-voice]').length,
                roomInCall: __check.qa('#voice-rows [data-room-voice]').length, callInRoom: __check.qa('#room-rows [data-voice]').length,
                labels: __check.qa('#room-rows .voice-row .label').map((e) => e.textContent.trim()),
                quotes: __check.qa('#room-rows .voice-row').map((r) => [...r.querySelectorAll('.quote')].map((q) => q.textContent.trim())),
                section: __check.q('#voices-label').textContent.trim(),
                finding: shown('#voices-finding') ? __check.q('#voices-finding').textContent.trim() : null,
                more: __check.q('#room-more') ? __check.q('#room-more').textContent.trim() : null,
                options: __check.q('#room-rows select') ? [...__check.q('#room-rows select').options].map((o) => o.textContent.trim()) : [],
              };
            })()`);
            console.log(`      ${fx.name}: room view ${JSON.stringify(view)}`);
            check(t(`room voices are under "In the room"${R.expectCall ? ', the call\'s under "On the call"' : ', and there is no call group'}, none in the other's group`),
                !!got && view.roomShown && view.roomHead === 'In the room' && view.roomInCall === 0 && view.callInRoom === 0
                && (R.expectCall ? view.callShown && view.callHead === 'On the call' && view.callRows === 2 : !view.callShown && view.callRows === 0), JSON.stringify(view));
            check(t('the section\'s label is "Voices", not "… on the call", with the room\'s group in it'), view.section === 'Voices' && !/on the call/i.test(view.section), JSON.stringify(view.section));
            check(t(`room rows are labelled ${JSON.stringify(R.expectLabels)}, numbered within the group, never "Voice N"`),
                JSON.stringify(view.labels) === JSON.stringify(R.expectLabels) && view.labels.every((l) => !/^Voice \d/.test(l)), JSON.stringify(view.labels));
            check(t('each room row shows its two longest lines, longest first'), JSON.stringify(view.quotes) === JSON.stringify(R.expectQuotes), JSON.stringify(view.quotes));
            check(t('a room row\'s choices are the chips, "Leave unnamed" and "Someone else…"'),
                view.options.includes('Leave unnamed') && view.options[view.options.length - 1] === 'Someone else…' && !view.options.includes('Add someone…'), JSON.stringify(view.options));
            if (R.expectMore) check(t(`the room group shows two rows and "${R.expectMore}"`), view.more === R.expectMore && view.labels.length === 2, JSON.stringify(view.more));
            if (R.expectRoomVoices) {
                // SAA-416: which voices "In the room" holds, by index.
                const held = await ev(`__check.qa('#room-rows .voice-row[data-room-voice]').map((r) => Number(r.dataset.roomVoice))`);
                check(t(`"In the room" holds voice ${R.expectRoomVoices.join(', ')} alone${R.member ? `, the member's voice ${R.member} no row` : ''}, and no "+N more"`),
                    view.roomShown && view.roomHead === 'In the room' && JSON.stringify(held) === JSON.stringify(R.expectRoomVoices) && !held.includes(R.member) && view.more === null,
                    JSON.stringify({ held, roomShown: view.roomShown, more: view.more }));
            }
            if (!R.expectCall) check(t('no stop message in the window opened for the room\'s voices'), view.finding === null, JSON.stringify(view.finding));
            // The first room row's clip, played as the page plays it: its own
            // Audio, loaded under the window's content policy (media-src file:).
            const firstRow = await ev(`Number(__check.q('#room-rows .voice-row[data-room-voice]').dataset.roomVoice)`);
            const clipFile = path.join(outdir, `voice-clip-${STEM}-mic-${R.voices.find((v) => v.voiceIndex === firstRow).label}-1.wav`);
            const rate = fs.readFileSync(clipFile).readUInt32LE(24);
            await ev(`__check.q('#room-rows .voice-row .play').click()`);
            const clip = await ev(`new Promise((res) => {
              const a = typeof currentAudio !== 'undefined' ? currentAudio : null;
              if (!a) return res({ ok: false, why: 'no audio' });
              const done = (ok, why) => res({ ok, why: why || null, src: decodeURI(a.src), duration: Number.isFinite(a.duration) ? Math.round(a.duration * 1000) / 1000 : null });
              if (a.readyState >= 1) return done(true);
              a.addEventListener('loadedmetadata', () => done(true));
              a.addEventListener('error', () => done(false, 'error ' + (a.error && a.error.code)));
              setTimeout(() => done(false, 'timeout'), 5000);
            })`);
            console.log(`      ${fx.name}: room clip ${JSON.stringify({ ...clip, sampleRate: rate })}`);
            check(t(`the first room row's clip loads in the window (${rate} Hz, ${clip.duration} s)`),
                clip.ok && rate === 16000 && clip.src === 'file://' + clipFile && clip.duration === 0.1, JSON.stringify(clip));
            // SAA-405 P5 R4: "This is me".
            if (R.expectNoMe) {
                const all = await ev(`__check.qa('#room-rows select').map((s) => [...s.options].map((o) => o.textContent.trim()))`);
                check(t('with a member picked, no room row offers "This is me"'), all.length > 0 && all.every((o) => !o.includes('This is me')), JSON.stringify(all));
            }
            if (R.me) {
                const sel = (i) => `#room-rows .voice-row[data-room-voice="${i}"]`;
                const choose = (i, v) => ev(`(() => { const s = __check.q('${sel(i)} select'); s.value = ${JSON.stringify(v)}; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
                const state = () => ev(`({
                  values: __check.qa('#room-rows .voice-row[data-room-voice]').map((r) => [Number(r.dataset.roomVoice), r.querySelector('select').value]),
                  confirm: __check.qa('#room-rows .me-confirm').map((c) => ({ voice: Number(c.dataset.voice), text: c.querySelector('span').textContent.trim(), yes: c.querySelector('.me-yes') ? c.querySelector('.me-yes').textContent.trim() : null })),
                  saveDisabled: __check.q('#save').disabled, hint: __check.q('#at-hint').textContent.trim() })`);
                check(t('control: with no member picked, a room row offers "This is me" first'), view.options[0] === 'This is me', JSON.stringify(view.options));
                await choose(R.me.first, '__me__');
                await pause(200);
                const s1 = await state();
                console.log(`      ${fx.name}: this is me chosen ${JSON.stringify(s1)}`);
                check(t(`"This is me" on voice ${R.me.first}: its row says "${ME_CONFIRM}" with "Yes, that's me", and Save is blocked with "${ME_HINT}"`),
                    s1.confirm.length === 1 && s1.confirm[0].voice === R.me.first && s1.confirm[0].text === ME_CONFIRM && s1.confirm[0].yes === "Yes, that's me"
                    && s1.saveDisabled === true && s1.hint === ME_HINT, JSON.stringify(s1));
                await choose(R.me.then, '__me__');
                await pause(200);
                const s2 = await state();
                console.log(`      ${fx.name}: this is me moved ${JSON.stringify(s2)}`);
                check(t(`"This is me" chosen on voice ${R.me.then} leaves voice ${R.me.first}, which reads "Leave unnamed"; one line, on voice ${R.me.then}`),
                    JSON.stringify(s2.values) === JSON.stringify([[R.me.first, ''], [R.me.then, '__me__']]) && s2.confirm.length === 1 && s2.confirm[0].voice === R.me.then, JSON.stringify(s2));
                await ev(`__check.q('#room-rows .me-yes').click()`);
                await pause(200);
                const s3 = await state();
                console.log(`      ${fx.name}: this is me confirmed ${JSON.stringify(s3)}`);
                check(t('after "Yes, that\'s me", Save is allowed and the hint is gone; the line stays'),
                    s3.saveDisabled === false && s3.hint === '' && s3.confirm.length === 1 && s3.confirm[0].text === ME_CONFIRM && s3.confirm[0].yes === null, JSON.stringify(s3));
                postsBeforeSave = stub.posts.length;
            }
            for (const step of R.drive) {
                const sel = `#room-rows .voice-row[data-room-voice="${step.room}"]`;
                await ev(`(() => { const s = __check.q('${sel} select'); s.value = '__someone__'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
                const box = await waitFor(() => ev(`!!__check.q('${sel} .add input')`), 3000);
                await ev(`(() => { const i = __check.q('${sel} .add input'); i.value = ${JSON.stringify(step.type)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
                await ev(`__check.enter(__check.q('${sel} .add input'))`);
                await pause(300);
                const after = await ev(`({ value: __check.q('${sel} select').value, chips: __check.chips().map((c) => c.text) })`);
                check(t(`"Someone else…" names the room voice ${JSON.stringify(step.type)}, and no chip is added`),
                    !!box && after.value === step.type && !after.chips.some((c) => c.includes(step.type)), JSON.stringify(after));
            }
            if (R.leaveAll) {
                const sel = `#room-rows .voice-row[data-room-voice="${R.leaveAll.room}"] select`;
                await ev(`(() => { const s = __check.q('${sel}'); s.value = ${JSON.stringify(R.leaveAll.choose)}; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
                const chosen = await ev(`__check.q('${sel}').value`);
                await ev(`__check.q('#leave-all').click()`);
                await pause(200);
                const values = await ev(`__check.qa('#room-rows select').map((s) => s.value)`);
                check(t(`"Leave all unnamed" clears the room's choices too (${JSON.stringify(chosen)} before)`), chosen === R.leaveAll.choose && values.every((v) => v === ''), JSON.stringify(values));
            }
            if (R.sharedName) {
                // SAA-417, driven in the window: each choice through its row's
                // own select, as the member makes it.
                const name = R.sharedName;
                const pick = (sel) => ev(`(() => { const s = __check.q(${JSON.stringify(sel)}); s.value = ${JSON.stringify(name)}; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
                const call = (i) => `.voice-row[data-voice="${i}"] select`;
                const roomSel = (i) => `#room-rows .voice-row[data-room-voice="${i}"] select`;
                const values = () => ev(`({ call: __check.qa('#voice-rows .voice-row[data-voice]').map((r) => [Number(r.dataset.voice), r.querySelector('select').value]),
                    room: __check.qa('#room-rows .voice-row[data-room-voice]').map((r) => [Number(r.dataset.roomVoice), r.querySelector('select').value]) })`);
                await pick(call(1)); await pause(150);
                await pick(call(2)); await pause(150);
                const both = await values();
                console.log(`      ${fx.name}: ${name} on call voices 1 and 2 ${JSON.stringify(both)}`);
                check(t(`control: "${name}" chosen for call voice 2 after call voice 1 leaves it on both (one person split into two voices)`),
                    JSON.stringify(both.call) === JSON.stringify([[1, name], [2, name]]) && both.room.every(([, v]) => v === ''), JSON.stringify(both));
                await pick(roomSel(3)); await pause(150);
                const crossed = await values();
                console.log(`      ${fx.name}: then ${name} on room voice 3 ${JSON.stringify(crossed)}`);
                check(t(`"${name}" chosen for room voice 3 clears both call voices: a name never crosses the call's and the room's groups`),
                    JSON.stringify(crossed.call) === JSON.stringify([[1, ''], [2, '']]) && JSON.stringify(crossed.room) === JSON.stringify([[3, name], [4, '']]), JSON.stringify(crossed));
                await pick(call(1)); await pause(150);
                await pick(call(2)); await pause(150);
                const back = await values();
                check(t(`and "${name}" chosen for the call voices again clears room voice 3, ready to save on voices 1 and 2`),
                    JSON.stringify(back.call) === JSON.stringify([[1, name], [2, name]]) && back.room.every(([, v]) => v === ''), JSON.stringify(back));
            }
        }
        if (fx.expectNoRoom) {
            // SAA-416, roomPending's control: no room group, no room rows.
            const noRoom = await ev(`(() => { const g = __check.q('#room-group'); return { shown: !!g && g.offsetParent !== null, rows: __check.qa('[data-room-voice]').length, callRows: __check.qa('.voice-row[data-voice]').length }; })()`);
            check(t('control: a call-only call opened the same way shows no "In the room" and no room rows, its call rows there'),
                !noRoom.shown && noRoom.rows === 0 && noRoom.callRows >= 2, JSON.stringify(noRoom));
        }
        if (fx.voices === 'outcome') {
            const before = await ev(`__check.q('#voices-finding') ? __check.q('#voices-finding').textContent.trim() : null`);
            check(t(`before diarize finishes, the voices part reads "${FINDING}"`), before === FINDING, JSON.stringify(before));
            const sidecarPath = path.join(outdir, `pipeline-${STEM}.json`);
            const sidecar = readJson(sidecarPath);
            sidecar.steps.diarize = fx.diarizeOutcome;
            pipelineWritten = JSON.stringify(sidecar, null, 2) + '\n';
            fs.writeFileSync(sidecarPath, pipelineWritten);
            writeNoMicSplit(outdir);
            const shown = await waitFor(async () => {
                const text = await ev(`__check.q('#voices-finding') ? __check.q('#voices-finding').textContent.trim() : null`);
                return text === fx.expectVoicesMessage ? text : false;
            }, 10000);
            check(t(`then it reads "${fx.expectVoicesMessage}", not "${FINDING}" until the cap`), !!shown,
                JSON.stringify(await ev(`__check.q('#voices-finding') ? __check.q('#voices-finding').textContent.trim() : null`)));
            const rows = await ev(`__check.qa('.voice-row[data-voice]').length`);
            check(t('and shows no voice rows'), rows === 0, String(rows));
        }
        if (fx.expectFinding) {
            const finding = await ev(`__check.q('#voices-finding') ? __check.q('#voices-finding').textContent.trim() : null`);
            check(t(`the voices part reads "${FINDING}" and Save is not held back`), finding === FINDING && (await ev(`!__check.q('#save').disabled`)), JSON.stringify(finding));
        }
        // SAA-260 11-07 item 3: while prints are off, the voices part offers
        // Recognize voices…, which opens the opt-in window through the
        // window's own channel; with prints on there is no such line.
        if (fx.expectNudge) {
            const nudge = await ev(`(() => { const n = __check.q('#prints-nudge'); const b = __check.q('#prints-nudge-open'); return { exists: !!n, shown: !!n && !n.hidden && n.offsetParent !== null, link: b ? b.textContent.trim() : null }; })()`);
            if (fx.expectNudge === 'absent') {
                const part = await ev(`!!__check.q('#voices-part') && __check.q('#voices-part').offsetParent !== null`);
                check(t('with prints on, the voices part shows no Recognize voices… line'), part && !nudge.shown, JSON.stringify({ part, nudge }));
            } else {
                check(t('with prints off, the voices part shows "Recognize voices…"'), nudge.shown && nudge.link === 'Recognize voices…', JSON.stringify(nudge));
            }
            if (fx.expectNudge === 'click') {
                const listed = async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).some((x) => x.type === 'page' && /voice-prints\.html/.test(x.url));
                const before = await listed();
                await ev(`__check.q('#prints-nudge-open') && __check.q('#prints-nudge-open').click()`);
                const opened = await waitFor(listed, 8000);
                check(t(`clicking it opens the opt-in window, voice-prints.html (open before the click: ${before})`), !before && !!opened);
                check(t('and main.js logs that it opened it from the voices part'), /identity [^:]+: opening Recognize voices from the voices part/.test(log));
                const sent = await ev(`(() => { try { window.clipwise.send('identity:open-voice-prints', { token: 'not-this-window' }); return 'sent'; } catch (err) { return String(err && err.message); } })()`);
                await pause(800);
                check(t(`a send on that channel with another window's token opens nothing more and logs nothing (${sent})`),
                    sent === 'sent' && (log.match(/opening Recognize voices from the voices part/g) || []).length === 1);
            }
        }
        if (fx.expectNoVoicesPart) {
            const shown = await ev(`!!__check.q('#voices-part') && __check.q('#voices-part').offsetParent !== null`);
            check(t('a two-person call shows no voices part'), !shown);
        }

        // SAA-283: a call longer than the window.
        if (fx.tall) {
            const shoot = async (label) => {
                const dir = process.env.CHECK_SCREENSHOT_DIR;
                if (!dir) return;
                const b = await ev(`({ x: window.screenX, y: window.screenY, w: window.outerWidth, h: window.outerHeight })`);
                const file = path.join(dir, `${fx.name}-${label}.png`);
                const r = spawnSync('screencapture', ['-x', '-R', `${b.x},${b.y},${b.w},${b.h}`, file]);
                console.log(`      screenshot ${file}: exit ${r.status}`);
            };
            const geo = await ev(`(() => { const r = (s) => { const e = __check.q(s); if (!e) return null; const b = e.getBoundingClientRect(); return { top: b.top, bottom: b.bottom }; };
                return { screenTop: screen.availTop, screenHeight: screen.availHeight, winTop: window.screenY, winHeight: window.outerHeight, inner: window.innerHeight,
                    pageScroll: document.documentElement.scrollTop, save: r('#save'), skip: r('#skip') }; })()`);
            console.log(`      ${fx.name}: screen ${geo.screenHeight} pt usable from ${geo.screenTop}; window ${geo.winHeight} pt at ${geo.winTop}; content ${geo.inner}`);
            check(t('guard (passes at base under the 600 ceiling): the window is within the screen\'s usable height'),
                geo.winTop >= geo.screenTop && geo.winTop + geo.winHeight <= geo.screenTop + geo.screenHeight, JSON.stringify(geo));
            const inView = (b) => !!b && b.top >= 0 && b.bottom <= geo.inner;
            check(t('Save and Skip are inside the window without scrolling'), geo.pageScroll === 0 && inView(geo.save) && inView(geo.skip), JSON.stringify(geo));
            const mid = await ev(`(() => { const m = __check.q('#middle'); return m ? { scrollHeight: m.scrollHeight, clientHeight: m.clientHeight } : null; })()`);
            check(t('control: the people and voices part holds more than it shows, so there is something to scroll'), !!mid && mid.scrollHeight > mid.clientHeight, JSON.stringify(mid));
            await shoot('before-scroll');
            const last = await ev(`(() => { const m = __check.q('#middle'); const rows = __check.qa('.voice-row[data-voice]'); if (!m || !rows.length) return null;
                m.scrollTop = m.scrollHeight; const mb = m.getBoundingClientRect(); const lb = rows[rows.length - 1].getBoundingClientRect();
                return { rows: rows.length, rowTop: lb.top, rowBottom: lb.bottom, midTop: mb.top, midBottom: mb.bottom, inner: window.innerHeight }; })()`);
            check(t(`scrolling the people and voices part brings the last of the ${fx.expandVoices} voice rows fully into view`),
                !!last && last.rows === fx.expandVoices && last.rowTop >= last.midTop && last.rowBottom <= last.midBottom && last.rowBottom <= last.inner, JSON.stringify(last));
            const save = await ev(`(() => { const b = __check.q('#save').getBoundingClientRect(); return { top: b.top, bottom: b.bottom }; })()`);
            check(t('and Save is still in view after that scroll'), inView(save), JSON.stringify(save));
            await pause(300);
            await shoot('after-scroll');
        }

        // What the field shows before Save.
        const chips = await ev(`__check.chips()`);
        if (fx.expectNewLine) {
            const line = await ev(`__check.q('#new-line') ? __check.q('#new-line').textContent.trim() : ''`);
            check(t('the "new" line names the first new person'), line === fx.expectNewLine, JSON.stringify(line));
            check(t('a "new" chip is tagged new'), chips.some((c) => c.tag === 'new'), JSON.stringify(chips));
        }
        for (const [name, tag] of Object.entries(fx.expectTag || {})) {
            check(t(`"${name}" is tagged "${tag}"`), chips.some((c) => c.text.includes(name) && c.tag === tag), JSON.stringify(chips));
        }

        // The page never scrolls (B.13), the window is never above the ceiling,
        // and A.2's fixtures still ask for no more than it (a tall one may).
        const fit = await ev(`__check.fit()`);
        check(t(`the page never scrolls (scrollHeight ${fit.scrollHeight} <= clientHeight ${fit.clientHeight}; page asks for ${fit.measured}, window ${fit.innerHeight})`),
            fit.scrollHeight <= fit.clientHeight && fit.measured !== null && fit.innerHeight <= IDENTITY_WINDOW.maxHeight
                && (fx.tall || fit.measured <= IDENTITY_WINDOW.maxHeight), JSON.stringify(fit));

        // Nothing but this check wrote the pipeline record: the recovery pass
        // left it alone.
        const pipelineNow = fs.readFileSync(pipelinePath, 'utf8');
        check(t('the app\'s recovery pass left the pipeline record as the check wrote it'), pipelineNow === pipelineWritten, pipelineNow.slice(0, 400));

        // The pipeline finishes before Save, as a real one does once diarize is
        // done: the upload queue sends a capture only when its pipeline has
        // settled (main.js drainUploadQueue, pipelineSettled). transcribe,
        // classify and the pid are kept. groupFinding is the control: its diarize
        // stays running, and its answer is held back.
        if (!fx.expectFinding) {
            const doc = JSON.parse(pipelineNow);
            doc.steps.diarize = { state: 'ok' };
            pipelineWritten = JSON.stringify(doc, null, 2) + '\n';
            fs.writeFileSync(pipelinePath, pipelineWritten);
        }

        // Save.
        await ev(`__check.q('#save').click()`);
        // A fixture with a saved answer: a correction writes a new one (a new
        // answered_at); with no chip changed, the saved one stays as it was.
        let saved;
        if (fx.expectIdentityUnchanged) {
            // A planted voice-names answer is there before Save: wait for the new one.
            await waitFor(() => { const d = readJson(path.join(outdir, `voice-names-${STEM}.json`)); return d && (!fx.plantVoiceNames || d.answered_at !== '2026-11-01T15:45:00.000Z') ? d : false; }, 8000);
            saved = readJson(identityFile);
            check(t('with no chip changed, Save leaves the saved answer as it was (no correction sent)'),
                JSON.stringify(saved) === JSON.stringify(fx.saved), JSON.stringify(saved));
            if (fx.expectNoCorrectionLog) {
                const line = `[clipwise-recorder] identity ${STEM}: people and scope unchanged — no correction sent`;
                check(t('main.js logs "people and scope unchanged — no correction sent": the saved mic_shared is no change'), log.includes(line),
                    log.split('\n').filter((l) => l.includes(`identity ${STEM}`)).join(' | '));
            }
        } else {
            saved = await waitFor(() => {
                const d = readJson(identityFile);
                return d && (!fx.saved || d.answered_at !== fx.saved.answered_at) ? d : false;
            }, 8000);
            check(t(fx.saved ? 'Save writes a new answer to identity-<stem>.json' : 'Save writes identity-<stem>.json'), !!saved);
        }
        if (fx.expectCorrects) {
            check(t('the new answer is a correction of the saved one (corrects)'), !!saved && saved.corrects === fx.expectCorrects, JSON.stringify(saved && saved.corrects));
        }
        const closed = await waitFor(async () => {
            const res = await fetch(`http://127.0.0.1:${port}/json/list`);
            return !(await res.json()).some((x) => /identity\.html/.test(x.url));
        }, 8000);
        check(t('Save closes the window at once, voices ready or not'), !!closed);
        if (saved) {
            check(t('the answer\'s guests are the chips, a picked person with their personId'), JSON.stringify(saved.guests) === JSON.stringify(fx.expectGuests),
                JSON.stringify(saved.guests));
            const selfName = fx.offline ? fx.cachedSelf : HOST;
            check(t(`self is "${selfName}", from ${fx.offline ? 'the cache' : 'the account'}, source account_display_name`),
                saved.self && saved.self.name === selfName && saved.self.source === 'account_display_name', JSON.stringify(saved.self));
            check(t('the answer holds no @'), !JSON.stringify(saved).includes('@'));
        }
        const pairs = readJson(path.join(outdir, `invitee-names-${STEM}.json`));
        if (fx.expectPairs) check(t('the name-once pairs are the address chips named with new text'), !!pairs && JSON.stringify(pairs.invitees) === JSON.stringify(fx.expectPairs), JSON.stringify(pairs));
        if (fx.expectNoPairsFile) check(t('no name-once file'), pairs === null, JSON.stringify(pairs));
        const voiceNames = readJson(path.join(outdir, `voice-names-${STEM}.json`));
        if (fx.expectVoiceNames) {
            check(t('voice-names holds each voice\'s choice, the rest unnamed'), !!voiceNames && JSON.stringify(voiceNames.voices) === JSON.stringify(fx.expectVoiceNames), JSON.stringify(voiceNames));
        } else {
            check(t('no voice-names file (no voices were ready to name)'), voiceNames === null, JSON.stringify(voiceNames));
        }
        if (fx.expectFinding) {
            writeVoices(outdir, [600, 500]);
            check(t('voices that arrive after Save are pending for the tray\'s reopen'), pendingVoiceNamingStems(outdir).includes(STEM), JSON.stringify(pendingVoiceNamingStems(outdir)));
        }
        if (!fx.offline) {
            const cache = readJson(path.join(support, 'identity-self.json'));
            check(t('identity-self.json caches the account\'s display name'), !!cache && cache.name === HOST, JSON.stringify(cache));
        }
        if (fx.expectFinding) {
            // The control: diarize still running under a live pid, so the answer
            // is queued and held, not sent.
            const post = await waitFor(() => stub.posts.find((p) => p.identity) || false, 10000);
            check(t('control: with diarize still running, no POST /captures comes within 10 s'), !post, JSON.stringify(post && post.identity));
            const entry = readJson(path.join(support, 'upload-queue', `${STEM}.json`));
            const waitMs = entry ? Date.parse(entry.nextAttemptAt) - Date.parse(entry.queuedAt) : NaN;
            check(t('control: its queue entry is queued, attempts 0, next attempt about 60 s after it was queued'),
                !!entry && entry.state === 'queued' && entry.attempts === 0 && waitMs >= 55000 && waitMs <= 65000, JSON.stringify(entry));
            check(t('control: the app logs that the upload is waiting for its pipeline'),
                log.includes(`[clipwise-recorder] upload ${STEM}: waiting for its pipeline`),
                log.split('\n').filter((l) => /upload/.test(l)).join(' | '));
            page.close();
            return;
        }
        const post = await waitFor(() => stub.posts.find((p) => p.identity) || false, 10000);
        check(t('POST /captures carries the same identity guests'), !!post && JSON.stringify(post.identity.guests) === JSON.stringify(fx.expectGuests), JSON.stringify(post && post.identity));
        // SAA-260 step 5, on a stop (a reopen asks no preview): main.js's real
        // request and upload. The fixture manifest's tracks are 1800 s each.
        if (!fx.open) {
            const asked = stub.previewBodies;
            check(t('the stop\'s preview request carries the manifest\'s start and durationSec 1800, and nothing else'),
                asked.length === 1 && JSON.stringify(asked[0]) === JSON.stringify({ startedAt: '2026-11-01T15:09:12.000Z', durationSec: 1800 }), JSON.stringify(asked));
            // Offline: the preview got a 503 and nothing was kept. No match:
            // event_id null. A match naming its event: that id. A match with no
            // eventId (a server before step 5): nothing kept, nothing sent.
            const want = fx.offline ? undefined : !fx.preview ? { eventId: null } : fx.preview.eventId ? { eventId: fx.preview.eventId } : undefined;
            const has = !!post && Object.prototype.hasOwnProperty.call(post, 'calendarPreview');
            check(t(`POST /captures carries ${want ? `calendarPreview ${JSON.stringify(want)}` : 'no calendarPreview'}`),
                !!post && (want ? JSON.stringify(post.calendarPreview) === JSON.stringify(want) : !has), JSON.stringify(post && post.calendarPreview));
        }
        if (fx.expectCorrects) {
            check(t('POST /captures carries the correction (corrects)'), !!post && post.identity.corrects === fx.expectCorrects, JSON.stringify(post && post.identity));
        }
        // SAA-405 P5 R6 guard 2: a saved mic_shared: true is carried forward by
        // a correction; a new answer never carries it (absent, never false).
        if (fx.expectMicShared !== undefined) {
            const has = (d) => !!d && Object.prototype.hasOwnProperty.call(d, 'mic_shared');
            if (fx.expectMicShared) {
                check(t('the correction\'s answer file carries the saved mic_shared: true forward'), !!saved && saved.mic_shared === true, JSON.stringify(saved));
                check(t('POST /captures carries the saved mic_shared: true forward'), !!post && post.identity.mic_shared === true, JSON.stringify(post && post.identity));
            } else {
                check(t('control: a new answer: neither the answer file nor POST /captures carries mic_shared'),
                    !!saved && !has(saved) && !!post && !has(post.identity), JSON.stringify({ saved, identity: post && post.identity }));
            }
        }
        if (fx.expectVoiceNames) {
            const vpost = await waitFor(() => stub.posts.find((p) => p.voiceNames) || false, 10000);
            check(t('POST /captures carries the same voice names'), !!vpost && JSON.stringify(vpost.voiceNames.voices) === JSON.stringify(fx.expectVoiceNames), JSON.stringify(vpost && vpost.voiceNames));
        }
        // SAA-405 P5 R4: what "This is me" saved, and what went to the server.
        if (fx.room && fx.room.expectMe) {
            const me = fx.room.expectMe;
            const vn = readJson(path.join(outdir, `voice-names-${STEM}.json`));
            const entries = vn && Array.isArray(vn.voices) ? vn.voices : [];
            check(t(`voice-names has no entry for voice ${me} ("This is me"), and no name "__me__" or "This is me"`),
                entries.length > 0 && !entries.some((v) => v.voiceIndex === me) && !entries.some((v) => v.name === '__me__' || v.name === 'This is me'), JSON.stringify(entries));
            const split = readJson(path.join(outdir, `mic-split-${STEM}.json`));
            const transcript = readJson(path.join(outdir, `transcript-${STEM}.json`));
            const want = transcript.segments.map((s, i) => (s.track === 'me' ? (split && split.lines[String(i)]) ?? null : undefined)).filter((x) => x !== undefined);
            const post = await waitFor(() => [...stub.posts].reverse().find((p) => p.micSplit && p.micSplit.memberVoiceIndex === me) || false, 15000);
            const got = post ? post.segments.filter((s) => s.track === 'me').map((s) => s.voiceIndex ?? null) : null;
            console.log(`      ${fx.name}: this is me saved ${JSON.stringify({ split: split && { member_by: split.member_by, member: split.split.memberVoiceIndex, solo: split.split.solo, lines: split.lines }, postsBeforeSave, postsAfter: stub.posts.length, sentMember: post && post.micSplit.memberVoiceIndex, sentMeVoices: got })}`);
            // main.js's own lines for this Save (the kept stderr on failure holds upload lines only).
            for (const l of log.split('\n').filter((x) => /this is me:|: saved \(/.test(x))) console.log(`      ${fx.name}: app log: ${l}`);
            check(t(`mic-split holds voice ${me} as the member (this_is_me, not solo), and the POST after Save carries that member and the same mic lines`),
                !!split && split.member_by === 'this_is_me' && split.split.memberVoiceIndex === me && split.split.solo === false
                && !!post && JSON.stringify(got) === JSON.stringify(want), JSON.stringify({ split, got, want }));
        }
        page.close();
    } catch (err) {
        check(t('the fixture runs to its end'), false, `threw: ${err && err.message ? err.message.split('\n')[0] : String(err)}`);
    } finally {
        if (exited === null) child.kill('SIGTERM');
        await waitFor(() => exited !== null, 8000);
        if (exited === null) child.kill('SIGKILL');
        // A fixture with a FAIL keeps what explains it: the pipeline record and
        // the recovery pass's log, printed before the temporary folder goes.
        if (failures > failuresBefore) {
            const kept = (label, text) => console.log(`      --- ${fx.name}: kept ${label}\n${text.replace(/^/gm, '      | ')}`);
            const read = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return '(none)'; } };
            for (const name of [`pipeline-${STEM}.json`, 'recovery.log', `recovery-${STEM}.json`]) kept(name, read(path.join(outdir, name)));
            kept(`upload-queue/${STEM}.json`, read(path.join(support, 'upload-queue', `${STEM}.json`)));
            let dayLogs = [];
            try { dayLogs = fs.readdirSync(outdir).filter((f) => /^recorder-\d{4}-\d{2}-\d{2}\.log$/.test(f)); } catch {}
            for (const f of dayLogs) kept(`${f} (upload lines)`, read(path.join(outdir, f)).split('\n').filter((l) => /upload/.test(l)).join('\n') || '(no upload lines)');
            if (dayLogs.length === 0) kept('day log', '(no recorder-*.log in the recordings folder)');
            kept('app stderr (upload lines)', log.split('\n').filter((l) => /upload/.test(l)).join('\n') || '(no upload lines)');
        }
    }
}

// --- main ------------------------------------------------------------------------------
(async () => {
    // Refusals first: nothing is launched past any of these.
    const built = ['micwatch', 'audiodevs', path.join('systemtap', '.build', 'release', 'systemtap'), path.join('miccap', '.build', 'release', 'miccap')]
        .map((p) => path.join(RECORDER_DIR, p)).filter((p) => fs.existsSync(p));
    if (built.length) {
        console.log(`check-identity-window: refusing: capture binaries are built in this checkout (${built.join(', ')}); call detection could start a capture`);
        process.exit(2);
    }
    if (APP_NAME === INSTALLED_NAME) { console.log('check-identity-window: refusing: the wrapper would run under the installed app\'s name'); process.exit(2); }
    if (!fs.existsSync(ELECTRON)) { console.log(`check-identity-window: refusing: no Electron at ${ELECTRON} (npm ci in recorder/app)`); process.exit(2); }

    const mainText = fs.readFileSync(MAIN_JS, 'utf8');
    const switchUses = mainText.split('\n').filter((l) => l.includes(SWITCH) && !/^\s*\/\//.test(l));
    check(`main.js reads ${SWITCH} in one place`, switchUses.length === 1, switchUses.join(' | '));
    check(`control: the same count finds a second use planted in a copy`, `${mainText}\nprocess.env.${SWITCH};`.split('\n').filter((l) => l.includes(SWITCH) && !/^\s*\/\//.test(l)).length === switchUses.length + 1);

    // SAA-260 step 5, decision 4 (a real recording can't start here: the start
    // gate turns it away, so prompt-flow.js's own check drives the flow): main.js
    // tells the flow when a capture starts recording and when it stops, in
    // setState, which every start and stop goes through.
    const setStateText = (src) => {
        const i = src.indexOf('\nfunction setState(');
        const j = src.indexOf('\n}\n', i);
        return i < 0 ? '' : src.slice(i, j);
    };
    const hooks = (fn) => ({
        started: /if \(next === 'recording' && prev !== 'recording' && prev !== 'stalled'\) flowStep\(\{ type: 'recording_started' \}\);/.test(fn),
        stopped: /if \(next === 'stopped' && prev !== 'stopped'\) flowStep\(\{ type: 'recording_stopped' \}\);/.test(fn),
    });
    const h = hooks(setStateText(mainText));
    check('main.js setState tells the prompt flow a recording started (entering recording, not from a stall) and stopped', h.started && h.stopped, JSON.stringify(h));
    // SAA-260 step 5, commit 7: the identity window is a floating panel that
    // takes keys, in every case (Electron has no getter for the type; the
    // autoStopOnTop fixture reads isAlwaysOnTop and isFocusable from the log).
    const panelText = (src) => {
        const i = src.indexOf('\nfunction newIdentityWindow(');
        const j = src.indexOf('\n}\n', i);
        return i < 0 ? '' : src.slice(i, j);
    };
    const panel = (fn) => ({
        type: /type: 'panel',/.test(fn), focusable: /focusable: true,/.test(fn),
        onTop: /alwaysOnTop: true,/.test(fn) && /win\.setAlwaysOnTop\(true, 'floating'\);/.test(fn),
    });
    const pn = panel(panelText(mainText));
    check('main.js newIdentityWindow makes a panel, focusable, always on top at the floating level', pn.type && pn.focusable && pn.onTop, JSON.stringify(pn));
    const pc = panel(panelText(mainText.replace("        type: 'panel',\n", '')));
    check('control: the same reading misses the panel type removed in a copy', !pc.type && pc.focusable && pc.onTop, JSON.stringify(pc));
    const hp = hooks(setStateText(mainText.replace("flowStep({ type: 'recording_started' });", '')));
    check('control: the same reading misses the start event removed in a copy', !hp.started && hp.stopped, JSON.stringify(hp));

    // The item this run creates must not exist yet: one left by an earlier run is
    // not reused, and the teardown's "gone" then means this run removed it.
    const keychainBefore = keychainHas(KEYCHAIN_ITEM);
    check(`the keychain item "${KEYCHAIN_ITEM}" does not exist before the run`, !keychainBefore,
        'left by an earlier run: delete it (security delete-generic-password -s "clipwise-window-check Safe Storage") and run again');
    if (keychainBefore) {
        console.log(`\ncheck-identity-window: ${failures} FAILED`);
        process.exit(1);
    }
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clipwise-check-identity-window-'));
    const wrapper = writeWrapper(root);
    const stub = await startStub();
    try {
        const tokenFile = path.join(root, 'capture-token.bin');
        const enc = spawnSync(ELECTRON, [wrapper], {
            encoding: 'utf8', timeout: 60000,
            env: {
                ...process.env, CHECK_MODE: 'encrypt', CHECK_USERDATA: path.join(root, 'userdata-encrypt'), CHECK_TOKEN_FILE: tokenFile,
                CHECK_TOKEN_JSON: JSON.stringify({ server: stub.url, access: 'fake-access-window-check', refresh: 'fake-refresh-window-check', expiresAt: Date.now() + 3600e3 }),
            },
        });
        check('the fake token is encrypted by the wrapper\'s own safeStorage', enc.status === 0 && fs.existsSync(tokenFile), `${enc.status} ${(enc.stderr || '').split('\n').slice(-3).join(' | ')}`);
        // Known present, so the teardown's "gone" below is checked against both states.
        check(`the keychain item "${KEYCHAIN_ITEM}" exists once the token is encrypted`, keychainHas(KEYCHAIN_ITEM));
        if (!fs.existsSync(tokenFile)) return;
        const rec = recoveryWouldFinish(root);
        check('the app\'s recovery pass leaves a running record carrying a live pid alone (capture-recover.ts unfinishedCaptures)',
            rec.ok && JSON.stringify(rec.lists[0]) === '[]', rec.ok ? JSON.stringify(rec.lists) : rec.detail);
        check('control: it would finish the same record without a pid',
            rec.ok && JSON.stringify(rec.lists[1]) === JSON.stringify([{ stem: STEM, why: 'diarize running' }]), rec.ok ? JSON.stringify(rec.lists) : rec.detail);
        let n = 0;
        const fixtures = ONLY ? FIXTURES.filter((fx) => fx.name === ONLY) : FIXTURES;
        check(`${ONLY ? `CHECK_FIXTURE=${ONLY} names a fixture` : 'every fixture runs'}${NO_PID ? ' (records written without pid)' : ''}`, fixtures.length > 0, ONLY || '');
        for (const fx of fixtures) {
            try {
                await runFixture(fx, ++n, { root, wrapper, tokenFile, stub });
            } catch (err) {
                check(`${fx.name}: the fixture is set up and launched`, false, `threw: ${err && err.message ? err.message.split('\n')[0] : String(err)}`);
            }
        }
    } finally {
        stub.server.close();
        if (keychainHas(KEYCHAIN_ITEM)) spawnSync('security', ['delete-generic-password', '-s', KEYCHAIN_ITEM]);
        check(`teardown: the keychain item "${KEYCHAIN_ITEM}" is gone`, !keychainHas(KEYCHAIN_ITEM));
        fs.rmSync(root, { recursive: true, force: true });
        console.log(failures === 0 ? '\ncheck-identity-window: all passed' : `\ncheck-identity-window: ${failures} FAILED`);
        process.exit(failures === 0 ? 0 : 1);
    }
})();
