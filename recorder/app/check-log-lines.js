#!/usr/bin/env node
// The day log carries no call content: no names, no meeting titles, no
// notification text (SAA-243 item 7).
//
//   node check-log-lines.js
//   CLIPWISE_CHECK_SOURCE=c5b1408 node check-log-lines.js
//
// Cases 1-5 run code. The logging paths that handle content (identity, voice
// names, transcript saved, transcript save failed on a real fs error, notify and
// its delivered line) are given a fixture holding a known name and meeting title,
// written to a day log in main.js's format, and the log is grepped. The
// formatters are log-lines.js; with CLIPWISE_CHECK_SOURCE set, they are the
// c5b1408 line formats instead, copied into this file (not run from git), so
// case 4 fails there. Case 5 runs that copy every time as the control.
//
// Cases 6-8 read main.js and build-app.sh as text: they show which values the
// console lines interpolate, that every notify() names a fixed kind, and that
// the bundle gets the module, not that any of it runs.
//
// Cases 9-10 (SAA-221): the calendar preview and invitee-names lines are given
// a preview holding the title, the guest's name and an invitee's address, and
// the day log holds no @; the control plants an address line in a copy of it.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { buildAnswerDoc, buildVoiceNamesDoc, calendarPrefillFrom, buildInviteeNamesDoc } = require('./identity-rules.js');

const REV = process.env.CLIPWISE_CHECK_SOURCE || '';
const fromRev = (file) => execFileSync('git', ['show', `${REV}:recorder/app/${file}`], { cwd: __dirname, encoding: 'utf8' });
const SRC = REV ? fromRev('main.js') : fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const BUILD = REV ? fromRev('build-app.sh') : fs.readFileSync(path.join(__dirname, 'build-app.sh'), 'utf8');

const SELF = 'Odile Brackenridge';
const GUEST = 'Desmond Arkwright';
const TITLE = 'Made-Up Sync Orchard Review';
const NEEDLES = [SELF, GUEST, TITLE];
const ADDRESS = 'desmond.arkwright@example.test';
const STEM = '2026-03-02T15-00-00Z';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clipwise-check-log-lines-'));
const outdir = path.join(root, 'recordings');
fs.mkdirSync(outdir);

// The fixture: what the paths are handed, as main.js hands it to them.
const fixture = {
    answer: { names: [GUEST], selfName: SELF, scope: 'work' },
    voices: [{ voice: 'S1', name: SELF }, { voice: 'S2', name: GUEST }],
    suggestedFileName: `2026-03-02 ${TITLE} – transcript.txt`,
    meta: { turns: 12, unattributedTurns: 1 },
    // The server's calendar-preview reply and what the member typed (SAA-221).
    preview: { matched: true, title: TITLE, named: [SELF], unnamed: [ADDRESS] },
    inviteeNames: [{ email: ADDRESS, name: GUEST }],
};
const fixturePath = path.join(root, 'fixture.json');
fs.writeFileSync(fixturePath, JSON.stringify(fixture, null, 2) + '\n');
const identityDoc = buildAnswerDoc({ stem: STEM, recordingId: 'R', ...fixture.answer });
const voicesDoc = buildVoiceNamesDoc({ stem: STEM, recordingId: 'R', voices: fixture.voices });
const identityPath = path.join(outdir, `identity-${STEM}.json`);
const voicesPath = path.join(outdir, `voice-names-${STEM}.json`);
const prefill = calendarPrefillFrom(fixture.preview);
const inviteeDoc = buildInviteeNamesDoc({ stem: STEM, recordingId: 'R', pairs: fixture.inviteeNames, allowed: prefill.unnamed });
const inviteePath = path.join(outdir, `invitee-names-${STEM}.json`);
const savedPath = path.join(root, 'Downloads', fixture.suggestedFileName);

// A real failed write to a title-bearing path: a folder the copy cannot write into.
const readOnly = path.join(root, 'read-only');
fs.mkdirSync(readOnly);
fs.chmodSync(readOnly, 0o500);
const tmp = path.join(root, 'clipwise-transcript-tmp.txt');
fs.writeFileSync(tmp, 'transcript\n');
let writeErr = null;
try { fs.copyFileSync(tmp, path.join(readOnly, fixture.suggestedFileName)); } catch (err) { writeErr = err; }

// The new lines: log-lines.js, given what main.js gives it. The counts are taken
// from the built docs as main.js takes them (a copy of those two expressions).
function newLines() {
    const L = require('./log-lines.js');
    return [
        L.identityLine(STEM, !!identityDoc.self.name, identityDoc.guests.length, identityDoc.scope, identityPath),
        L.voiceNamesLine(STEM, voicesDoc.voices.length, voicesDoc.voices.filter((v) => v.name).length, voicesPath),
        L.saveTranscriptSavedLine(STEM, fixture.meta.turns, fixture.meta.unattributedTurns),
        L.notifyLine('transcript-saved'),
        L.notifyDeliveredLine('transcript-saved'),
        L.saveTranscriptFailedLine(STEM, writeErr),
        L.notifyLine('transcript-not-saved'),
        L.calendarPreviewLine(STEM, 'applied', 812, prefill),
        L.calendarPreviewLine(STEM, 'not_signed_in'),
        L.inviteeNamesLine(STEM, inviteeDoc.invitees.length, inviteePath),
        L.inviteeNamesFailedLine(STEM, writeErr),
    ];
}

// COPY of the c5b1408 line formats (main.js 1007, 1014, 1050-1052, 1696, 1721,
// 3545-3548, 3904-3906), not run from git.
function oldLinesCopy() {
    const notify = (title, body) => [`notify: ${title} — ${body}`, `notify: delivered — ${title}`];
    return [
        `[clipwise-recorder] identity ${STEM}: `
            + `self=${JSON.stringify(fixture.answer.selfName)} guests=${JSON.stringify(fixture.answer.names)} `
            + `scope=${JSON.stringify(identityDoc.scope)} -> ${identityPath}`,
        `[clipwise-recorder] voice-names ${STEM}: ${JSON.stringify(voicesDoc.voices)} -> ${voicesPath}`,
        `[clipwise-recorder] save-transcript ${STEM}: saved ${fixture.meta.turns} turns `
            + `(${fixture.meta.unattributedTurns} unattributed) -> ${savedPath}`,
        ...notify('Clipwise: transcript saved', path.basename(savedPath)),
        `[clipwise-recorder] save-transcript ${STEM}: ${String(writeErr)}`,
        ...notify('Clipwise: transcript not saved', String(writeErr && writeErr.message)),
    ];
}

// main.js's day log: recorder-YYYY-MM-DD.log, `${ISO time} ${line}\n` appended.
function writeDayLog(dir, lines) {
    fs.mkdirSync(dir, { recursive: true });
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const file = path.join(dir, `recorder-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.log`);
    for (const line of lines) fs.appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
    return file;
}

// grep -F -c: how many lines of the file hold the string.
function grepCount(needle, file) {
    try {
        return Number(execFileSync('grep', ['-F', '-c', needle, file], { encoding: 'utf8' }).trim());
    } catch (err) {
        if (err.status === 1) return 0;
        throw err;
    }
}

const checkedLines = REV ? oldLinesCopy() : newLines();
const checkedLog = writeDayLog(path.join(root, 'checked'), checkedLines);
const oldLog = writeDayLog(path.join(root, 'old-copy'), oldLinesCopy());
const counts = (file) => NEEDLES.map((n) => `${JSON.stringify(n)}=${grepCount(n, file)}`).join(' ');

// Every console.error/console.log call in main.js, from its start to where its
// parentheses balance, with the line it starts on.
function consoleCalls(src) {
    const lines = src.split('\n');
    const out = [];
    lines.forEach((l, i) => {
        const at = l.search(/console\.(error|log)\(/);
        if (at < 0 || /^\s*\/\//.test(l)) return;
        let text = l.slice(at);
        let j = i;
        const depth = (t) => (t.match(/\(/g) || []).length - (t.match(/\)/g) || []).length;
        while (depth(text) > 0 && j < i + 8 && j + 1 < lines.length) text += '\n' + lines[++j];
        out.push({ line: i + 1, text });
    });
    return out;
}
const CONTENT = /\$\{[^}]*\b(title|body|selfName|names|filePath)\b(?!\.error)[^}]*\}|\$\{[^}]*\bdoc\.voices\b[^}]*\}|console\.(error|log)\(\s*(title|body|selfName|names|filePath)\s*[,)]/;
const leaking = consoleCalls(SRC).filter((c) => CONTENT.test(c.text));

// Every notify( call site in main.js: its first argument. A function that hands
// its own first parameter on as the kind (notifyDenied(kind, denied), SAA-271
// edge 1) is a wrapper: that one site is not counted, and the wrapper's own
// call sites are, so the kind is still a fixed word where it is chosen.
function kindSites(src) {
    const lines = src.split('\n');
    const fnAt = [];
    let cur = null;
    lines.forEach((l, i) => {
        const f = /^(?:async )?function (\w+)\(\s*(\w+)?/.exec(l);
        if (f) cur = { name: f[1], first: f[2] || null };
        fnAt[i] = cur;
    });
    const sitesOf = (name) => {
        const call = new RegExp(`(^|[^\\w.])${name}\\(([^,)]*)`);
        const decl = new RegExp(`^(?:async )?function ${name}\\(`);
        const out = [];
        lines.forEach((l, i) => {
            if (/^\s*\/\//.test(l) || decl.test(l)) return;
            const m = call.exec(l);
            if (m) out.push({ line: i + 1, first: m[2].trim(), fn: fnAt[i] });
        });
        return out;
    };
    const wrappers = new Set();
    const sites = [];
    for (const s of sitesOf('notify')) {
        if (s.fn && s.fn.first && s.first === s.fn.first) wrappers.add(s.fn.name);
        else sites.push(s);
    }
    for (const w of wrappers) sites.push(...sitesOf(w));
    return { sites, wrappers: [...wrappers], unkinded: sites.filter((s) => !/^'[a-z][a-z-]*'$/.test(s.first)) };
}
const { sites: notifySites, wrappers: notifyWrappers, unkinded } = kindSites(SRC);
// Controls, on copies: a wrapper call with a variable kind, and a plain notify()
// with one, are each caught. The control plants its own wrapper, so it holds
// for a source without notifyDenied too (CLIPWISE_CHECK_SOURCE).
const plantedWrapper = kindSites(`${SRC}\nfunction plantedWrap(kind, x) {\n    notify(kind, 'a', x);\n}\nfunction plantedCaller() {\n    plantedWrap(someKind, 1);\n}\n`);
const plantedPlain = kindSites(`${SRC}\nfunction plantedCaller() {\n    notify(title, 'x', 'y');\n}\n`);

const CASES = [
    ['control: grep finds the name, the guest and the title in the fixture', () =>
        NEEDLES.every((n) => grepCount(n, fixturePath) > 0)],
    ['control: the failed write is a real fs error whose message names the title-bearing file', () =>
        writeErr && typeof writeErr.code === 'string' && String(writeErr.message).includes(TITLE)],
    ['every path wrote its line to the day log', () =>
        checkedLines.length >= 7 && fs.readFileSync(checkedLog, 'utf8').trim().split('\n').length === checkedLines.length],
    ['the day log holds none of the name, the guest and the title', () =>
        NEEDLES.every((n) => grepCount(n, checkedLog) === 0)],
    ['control (COPY of c5b1408 line formats): the same grep finds all three in that day log', () =>
        NEEDLES.every((n) => grepCount(n, oldLog) > 0)],
    ['main.js (text): no console line interpolates title, body, selfName, names, doc.voices or filePath', () =>
        leaking.length === 0],
    ['main.js (text): every notify() call site passes a fixed kind first (a wrapper\'s own call sites in its place)', () =>
        notifySites.length > 0 && unkinded.length === 0 && JSON.stringify(notifyWrappers) === JSON.stringify(['notifyDenied'])],
    ['build-app.sh (text): copies log-lines.js into the bundle (main.js requires it)', () =>
        BUILD.includes('cp "$APP_SRC/log-lines.js" "$C/Resources/app/log-lines.js"')],
    ['SAA-221: the day log, with the calendar-preview and invitee-names lines, holds no @ (fixture holds the address)', () =>
        grepCount(ADDRESS, fixturePath) > 0 && inviteeDoc.invitees.length === 1 && grepCount('@', checkedLog) === 0],
    ['control: the same grep finds an @ planted in a copy of that day log', () => {
        const planted = path.join(root, 'planted.log');
        fs.writeFileSync(planted, fs.readFileSync(checkedLog, 'utf8') + `x calendar-preview ${STEM}: ${ADDRESS}\n`);
        return grepCount('@', planted) > 0;
    }],
    // Cases 11-14 (SAA-291): the prompt panel's lines, from the checkout's
    // log-lines.js in every mode. The detect panel's title names an app, so a
    // fixture app name (the title needle) is passed where a kind or a reason
    // goes, and must not come out.
    ['SAA-291: a day log of every panel line (both kinds, shown and every close reason, plus the title passed as kind and as reason) holds none of the name, the guest and the title', () => {
        const L = require('./log-lines.js');
        const lines = [];
        for (const k of L.PANEL_KINDS) {
            lines.push(L.panelShownLine(k, true, false));
            for (const r of L.PANEL_CLOSE_REASONS) lines.push(L.panelClosedLine(k, r));
        }
        lines.push(L.panelShownLine(TITLE, true, false), L.panelClosedLine('detect-prompt', TITLE), L.panelClosedLine(GUEST, SELF));
        panelLog = writeDayLog(path.join(root, 'panel'), lines);
        return lines.length === L.PANEL_KINDS.length * (1 + L.PANEL_CLOSE_REASONS.length) + 3 && NEEDLES.every((n) => grepCount(n, panelLog) === 0);
    }],
    ['SAA-291: no panel line says "delivered", and a kind or reason outside the fixed set is logged as "other"', () => {
        const L = require('./log-lines.js');
        return grepCount('delivered', panelLog) === 0
            && L.panelShownLine(TITLE, true, false) === 'panel: other shown (visible=true, focused=false)'
            && L.panelClosedLine('detect-prompt', TITLE) === 'panel: detect-prompt closed — other'
            && L.panelShownLine('detect-prompt', true, false) === 'panel: detect-prompt shown (visible=true, focused=false)'
            && L.panelClosedLine('signed-out', 'answer later') === 'panel: signed-out closed — answer later'
            && L.panelClosedLine('detect-prompt', 'expiry') === 'panel: detect-prompt closed — expiry'
            // SAA-299: the recording notice.
            && L.panelShownLine('recording-notice', true, false) === 'panel: recording-notice shown (visible=true, focused=false)'
            && L.panelClosedLine('recording-notice', 'answer ok') === 'panel: recording-notice closed — answer ok'
            && L.panelClosedLine('recording-notice', 'stopped') === 'panel: recording-notice closed — stopped';
    }],
    ['control: the same greps find "delivered" and the title planted in a copy of the panel day log', () => {
        const planted = path.join(root, 'panel-planted.log');
        fs.writeFileSync(planted, fs.readFileSync(panelLog, 'utf8') + `x notify: delivered — ${TITLE}\n`);
        return grepCount('delivered', planted) === 1 && grepCount(TITLE, planted) === 1;
    }],
    ['SAA-291: log-lines.js\'s close reasons and kinds are prompt-panel.js\'s, the same sets', () => {
        const L = require('./log-lines.js');
        const P = require('./prompt-panel.js');
        const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
        return same(L.PANEL_CLOSE_REASONS, P.closeReasons()) && same(L.PANEL_KINDS, Object.keys(P.KINDS));
    }],
    // Case 7's control (SAA-271 edge 1 made notifyDenied a wrapper; case 7
    // follows it to its call sites).
    ['control: case 7\'s reading catches a variable kind planted at a wrapper call and at a notify() call, in copies of main.js', () =>
        plantedWrapper.unkinded.some((s) => s.first === 'someKind') && plantedPlain.unkinded.some((s) => s.first === 'title')],
    // Cases 16-17 (SAA-260 step 5): the naming decision's and the prompt flow's
    // lines, from the checkout's log-lines.js. A fixture name, title and address
    // are passed where a reason, an action or an error code goes, and must not
    // come out; the voices are counted, never named.
    ['SAA-260 step 5: the naming-decision and prompt-flow lines hold no name, title or address, and a word outside the fixed sets is "other"', () => {
        const L = require('./log-lines.js');
        const voices = [{ outcome: 'named', personId: 'id-1', name: GUEST }, { outcome: 'suggested', name: SELF }, { outcome: 'unnamed' }];
        const lines = [
            L.namingDecisionLine(STEM, true, 'all_named', voices),
            L.namingDecisionLine(STEM, false, TITLE, voices),
            L.namingAnswerFailedLine(STEM, { code: ADDRESS }),
            L.namingAnswerFailedLine(STEM, { code: 'EISDIR', message: `${TITLE} ${GUEST}` }),
            ...L.FLOW_ACTIONS.map((a) => L.promptFlowLine(STEM, a)),
            L.promptFlowLine(STEM, GUEST),
        ];
        const text = lines.join('\n');
        return [...NEEDLES, ADDRESS, '@'].every((n) => !text.includes(n))
            && lines[0] === `[clipwise-recorder] naming-decision ${STEM}: auto (all_named) named=1 suggested=1 unnamed=1`
            && lines[1].includes('prompt (other)') && lines[lines.length - 1].endsWith(': other')
            && lines[2].endsWith('answer not written (error), asking') && lines[3].endsWith('answer not written (EISDIR), asking');
    }],
    ['control: the same scan finds a name and an address planted in a copy of those lines', () => {
        const L = require('./log-lines.js');
        const text = `${L.namingDecisionLine(STEM, true, 'all_named', [])}\n${GUEST} ${ADDRESS}`;
        return text.includes(GUEST) && text.includes(ADDRESS) && text.includes('@');
    }],
    // SAA-405 P3: the mic split's line is counts, yes/no and fixed words only.
    // Its decision carries scores against the print (0.6191, 0.7859) and a
    // fixture name where a reason goes; neither may come out, and the line
    // holds no decimal number at all.
    ['SAA-405: the mic-split line holds counts, yes/no and fixed words only: no decimal number (no score), no name, a reason outside the fixed set is "other"', () => {
        const L = require('./log-lines.js');
        const decision = {
            split: { voices: [{ voiceIndex: 4, totalSeconds: 118.6 }, { voiceIndex: 5, totalSeconds: 218.6 }], memberVoiceIndex: 5, solo: false },
            scores: [{ voice: 4, seconds: 118.6, self: 0.0407 }, { voice: 5, seconds: 218.6, self: 0.7859 }],
            counts: { clusters: 2, kept: 2, under_min: 0, bleed: 0, own_print: true, member: true, member_by: 'print', solo: false,
                mic_lines: 123, member_lines: 51, other_lines: 15, unmarked: 57 },
        };
        const sent = L.micSplitLine(STEM, decision, true, null);
        const odd = L.micSplitLine(STEM, { ...decision, counts: { ...decision.counts, member_by: GUEST } }, false, GUEST);
        const lines = [sent, odd];
        return lines.every((l) => !/\d\.\d/.test(l)) && [...NEEDLES, ADDRESS, '@'].every((n) => !lines.join('\n').includes(n))
            && sent === `[clipwise-recorder] mic split ${STEM}: clusters=2 kept=2 under_min=0 bleed=0 own_print=yes member=yes member_by=print solo=false mic_lines=123 member_lines=51 other_lines=15 unmarked=57 sent=yes`
            && odd.includes('member_by=other') && odd.endsWith('sent=no (other)');
    }],
    ['control: the same decimal test finds a score planted in a copy of the mic-split line', () => {
        const L = require('./log-lines.js');
        const line = L.micSplitLine(STEM, { counts: {} }, true, null);
        return !/\d\.\d/.test(line) && /\d\.\d/.test(`${line} print_score=0.6191`);
    }],
];
let panelLog = null;

console.log(`source: ${REV ? `${REV} main.js and build-app.sh; line formats: COPY of c5b1408, not run from git` : 'log-lines.js, main.js and build-app.sh in the checkout'}`);
console.log('expected to fail on c5b1408: cases 4, 6, 7 and 8, and nothing else');
console.log(`grep counts, fixture:           ${counts(fixturePath)}`);
console.log(`grep counts, checked day log:   ${counts(checkedLog)}`);
console.log(`grep counts, c5b1408 copy log:  ${counts(oldLog)}`);
console.log(`checked day log:\n${fs.readFileSync(checkedLog, 'utf8').replace(/^\S+ /gm, '    ')}`);
for (const c of leaking) console.log(`console line interpolating content: main.js:${c.line}`);
for (const s of unkinded) console.log(`notify() without a fixed kind: main.js:${s.line}`);
let fails = 0;
CASES.forEach(([name, fn], i) => {
    let ok = false;
    try { ok = !!fn(); } catch { ok = false; }
    if (!ok) fails++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${i + 1}. ${name}`);
});
fs.chmodSync(readOnly, 0o700);
fs.rmSync(root, { recursive: true, force: true });
console.log(`\n${CASES.length - fails}/${CASES.length} as expected`);
process.exit(fails ? 1 : 0);
