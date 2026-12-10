#!/usr/bin/env node
// The member's mic split on the Mac (SAA-405 P3, P6): who the member's mic
// voice is, which voice each mic line goes to, what the payload sends, and
// where the member's own print comes from.
//
//   node check-mic-split.js
//
// A: mic-split.js decideMicSplit against made-up clusters and lines. Scores are
//    exact: the print is [1, 0] and a cluster [s, sqrt(1 - s^2)], so its
//    score is s. Each threshold has a case 0.0001 on either side.
// B: capture-payload.js against a fixture folder (no voice prints): the body
//    with a good mic-split file carries micSplit and the mic lines' voices; a
//    file breaking any one of the server's rules gives a body byte-identical to
//    the one with no file.
// C: voice-prints.js ingestHostPrint (P6 and the bootstrap) against temporary
//    folders, with a stand-in for safeStorage, and the turn-off removal of the
//    mic-only file's embeddings.
// D: the pipeline exit: writeMicSplitFor against a fixture folder, the score
//    log's mic_match line, and the order (the mic split written before the own
//    print is taken), run and read from main.js. Since R2b the file is written
//    on every run: split null when there is none, plus a reason on a failure.
// E: the naming window's room voices (SAA-405 P5 R2b): identity-rules.js
//    micVoicesForPage and identity-answer.js readMicVoices, and `heard`.
// F: the room's voices in the waits, the decision and the tray (R2c):
//    voice-naming-wait.js, naming-decision.js withRoomVoices, identity-answer.js's
//    pending list against a fixture folder, and main.js's wiring as written (W).
//    F24-F30 and W6 (SAA-416): what is left to name (identity-answer.js
//    voicesToName) and the tray item's label (tray-menu.js voiceNamingLabel).
// Every name here is invented. Every temporary folder is removed before the
// run exits, pass or fail, and printed as "temp: <path>". The modules are
// required inside run(), so on code without them the run fails.

const fs = require('fs');
const os = require('os');
const path = require('path');

let failures = 0;
let total = 0;
function check(name, ok, detail = '') {
    total++;
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok || !detail ? '' : `\n     ${detail}`}`);
    if (!ok) failures++;
}

const SELF = [1, 0];
const at = (s) => [s, Math.sqrt(Math.max(0, 1 - s * s))];
const kept = (label, totalSeconds, embedding) => ({ label, totalSeconds, status: 'kept', bleedSimilarity: 0.1, embedding });
const short = (label, totalSeconds = 6) => ({ label, totalSeconds, status: 'under_min', bleedSimilarity: 0.1 });
const bleed = (label, totalSeconds = 30) => ({ label, totalSeconds, status: 'bleed', bleedSimilarity: 0.8 });
const seg = (label, start, end) => ({ start, end, label });
const me = (startS, endS) => ({ track: 'me', start_ms: Math.round(startS * 1000), end_ms: Math.round(endS * 1000), text: 'x' });
const them = (startS, endS) => ({ track: 'them', start_ms: Math.round(startS * 1000), end_ms: Math.round(endS * 1000), text: 'y' });
const mic = (clusters, segments) => ({ version: 1, clusters, segments, error: null });

// Stand-in for safeStorage, as check-voice-prints.js has it.
const KEY = Buffer.from('stand-in key for the check only');
const xor = (buf) => Buffer.from(buf.map((b, i) => b ^ KEY[i % KEY.length]));
const encrypt = (s) => Buffer.from(xor(Buffer.from(s, 'utf8')).toString('base64'), 'ascii');
const decrypt = (b) => xor(Buffer.from(b.toString('ascii'), 'base64')).toString('utf8');

// Every temporary folder this run makes, removed before it exits, pass or
// fail (main's finally). Each is printed on its own line, "temp: <path>", so a
// check outside node can confirm it is gone.
const temps = [];
function tempDir(prefix) {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    temps.push(d);
    return d;
}
function removeTemps() {
    for (const d of temps) {
        try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
        console.log(`temp: ${d}`);
    }
}

function main() {
    try {
        run();
    } catch (err) {
        check('the run itself threw', false, `${err.name}: ${err.message}`);
    } finally {
        removeTemps();
    }
    console.log(`\n${total - failures}/${total} passed`);
    process.exit(failures === 0 ? 0 : 1);
}

function run() {
    let ms, payloadMod, vpMod;
    try {
        ms = require('./mic-split.js');
        payloadMod = require('./capture-payload.js');
        vpMod = require('./voice-prints.js');
    } catch (err) {
        check('the modules load', false, `${err.code || err.name}`);
        return;
    }
    const { decideMicSplit, micVoiceBase, micSplitFileDoc } = ms;

    // ---- A. decideMicSplit -------------------------------------------------
    const line = [me(0, 10)];
    const one = (score, extra = {}) => decideMicSplit({ micDiarize: mic([kept('S1', 60, at(score)), kept('S2', 40, at(0))], [seg('S1', 0, 10)]), callVoices: [], segments: line, self: SELF, ...extra });
    check('A1 member match 0.6999 → no member', one(0.6999).split.memberVoiceIndex === null);
    check('A2 member match 0.70 → member', one(0.70).split.memberVoiceIndex === 1);
    const lead = (second) => decideMicSplit({ micDiarize: mic([kept('S1', 60, at(0.80)), kept('S2', 40, at(second))], []), callVoices: [], segments: [], self: SELF });
    check('A3 lead 0.0999 → no member', lead(0.7001).split.memberVoiceIndex === null);
    check('A4 lead 0.10 → member', lead(0.70).split.memberVoiceIndex === 1);
    const share = (memberEnd, otherStart) => decideMicSplit({
        micDiarize: mic([kept('S1', 60, at(0.9)), kept('S2', 40, at(0))], [seg('S1', 0, memberEnd), seg('S2', otherStart, 10)]),
        callVoices: [], segments: line, self: SELF });
    check('A5 member share exactly 50% → unmarked', share(5.0, 10).lines[0] === undefined);
    check('A6 member share 50.01% → member', share(5.001, 10).lines[0] === 1);
    check('A7 other voice 79.99% → unmarked', share(0, 2.001).lines[0] === undefined);
    check('A8 other voice 80% (member 0%) → that voice', share(0, 2.0).lines[0] === 2);
    // "Yeah, you get fresh fish." shape: 63% inside the other voice, the rest the member's.
    const fish = decideMicSplit({ micDiarize: mic([kept('S1', 200, at(0.9)), kept('S2', 100, at(0))], [seg('S1', 380.72, 381.34), seg('S2', 381.34, 382.40)]),
        callVoices: [], segments: [me(380.72, 382.40)], self: SELF });
    check('A9 a line 63% inside another voice, 37% the member\'s → unmarked', fish.lines[0] === undefined && fish.counts.unmarked === 1);
    // 12-06 change 1: overlapping labels. Call voices 1 and 2, so the member is 3 and the other voice 4.
    const overlapped = decideMicSplit({ micDiarize: mic([kept('S1', 200, at(0.9)), kept('S2', 100, at(0))], [seg('S2', 0, 8.5), seg('S1', 5.5, 10)]),
        callVoices: [{ voiceIndex: 1 }, { voiceIndex: 2 }], segments: line, self: SELF });
    check('A10 overlapping segments: 85% voice 4 and 45% the member → unmarked', overlapped.split.memberVoiceIndex === 3 && overlapped.lines[0] === undefined,
        JSON.stringify(overlapped.lines));
    const twoOthers = decideMicSplit({ micDiarize: mic([kept('S1', 200, at(0.9)), kept('S2', 100, at(0)), kept('S3', 100, at(0.1))], [seg('S2', 0, 9), seg('S3', 1, 10)]),
        callVoices: [], segments: line, self: SELF });
    check('A11 overlapping: two other voices at ≥ 80% → unmarked', twoOthers.lines[0] === undefined, JSON.stringify(twoOthers.lines));
    check('A12 control: member share 20% exactly, other 80% → that voice', decideMicSplit({
        micDiarize: mic([kept('S1', 200, at(0.9)), kept('S2', 100, at(0))], [seg('S1', 0, 2), seg('S2', 2, 10)]),
        callVoices: [], segments: line, self: SELF }).lines[0] === 2);
    // Under-15 s time is nobody's.
    const withShort = decideMicSplit({ micDiarize: mic([kept('S1', 60, at(0.9)), kept('S2', 40, at(0)), short('S3')], [seg('S1', 0, 5), seg('S3', 5, 10)]),
        callVoices: [], segments: line, self: SELF });
    check('A13 under-15 s time lowers the member\'s share: 50% member + 50% short → unmarked', withShort.lines[0] === undefined);

    // Solo and rule 1 (no print), decided 12-06.
    const lines3 = [me(0, 4), them(4, 6), me(6, 9)];
    const noPrint = (clusters) => decideMicSplit({ micDiarize: mic(clusters, [seg('S1', 0, 1)]), callVoices: [{ voiceIndex: 1 }], segments: lines3, self: null });
    const np1 = noPrint([kept('S1', 50)]);
    check('A14 no print, one cluster → solo=true, member = that cluster (voice 2, after call voice 1), every mic line its',
        np1.split.solo === true && np1.split.memberVoiceIndex === 2 && JSON.stringify(np1.lines) === '{"0":2,"2":2}' && np1.counts.own_print === false,
        JSON.stringify(np1));
    const np2 = noPrint([kept('S1', 50), kept('S2', 30)]);
    check('A15 no print, two clusters → member null, solo=false', np2.split.memberVoiceIndex === null && np2.split.solo === false, JSON.stringify(np2.split));
    const np3 = noPrint([kept('S1', 50), short('S2')]);
    check('A16 no print, one cluster and one under 15 s → member null, solo=false', np3.split.memberVoiceIndex === null && np3.split.solo === false, JSON.stringify(np3.split));
    const np4 = noPrint([kept('S1', 50), bleed('S2')]);
    check('A17 no print, one cluster and one bleed → solo (bleed is not counted)', np4.split.solo === true && np4.split.memberVoiceIndex === 2, JSON.stringify(np4.split));
    const p1 = decideMicSplit({ micDiarize: mic([kept('S1', 50, at(0.9)), short('S2')], [seg('S1', 0, 4)]), callVoices: [], segments: lines3, self: SELF });
    check('A18 with a print, one matching cluster and one under 15 s → member picked by the print, not solo, the short cluster\'s line unmarked', p1.split.memberVoiceIndex === 1 && p1.memberBy === 'print' && p1.split.solo === false && p1.lines[0] === 1 && p1.lines[2] === undefined,
        JSON.stringify({ split: p1.split, lines: p1.lines }));
    const p2 = decideMicSplit({ micDiarize: mic([kept('S1', 50, at(0.9))], []), callVoices: [], segments: lines3, self: SELF });
    check('A19 with a print, one matching cluster → solo, every mic line the member\'s', p2.split.solo === true && JSON.stringify(p2.lines) === '{"0":1,"2":1}');
    const p3 = decideMicSplit({ micDiarize: mic([kept('S1', 50, at(0.5))], []), callVoices: [], segments: lines3, self: SELF });
    check('A20 with a print, one cluster scoring 0.5 → solo, member = that cluster (12-06: the print is not used on a solo call)', p3.split.solo === true && p3.split.memberVoiceIndex === 1 && p3.memberBy === 'solo',
        JSON.stringify({ split: p3.split, memberBy: p3.memberBy }));
    check('A25 with a print, one cluster scoring 0.5 → every mic line the member\'s', JSON.stringify(p3.lines) === '{"0":1,"2":1}' && p3.counts.own_print === true, JSON.stringify(p3.lines));
    const p4 = decideMicSplit({ micDiarize: mic([kept('S1', 50, at(0.5)), kept('S2', 40, at(0.4))], [seg('S1', 0, 4), seg('S2', 6, 9)]), callVoices: [], segments: lines3, self: SELF });
    check('A26 control: with a print, two clusters, neither matching → member null, not solo', p4.split.memberVoiceIndex === null && p4.split.solo === false && p4.memberBy === null,
        JSON.stringify({ split: p4.split, memberBy: p4.memberBy }));

    // Numbers after the call's voices (Step 0 c).
    check('A21 numbering: call voices 1-3 → 4; [1] → 2; [] → 1; none sent → 1',
        micVoiceBase([{ voiceIndex: 1 }, { voiceIndex: 2 }, { voiceIndex: 3 }]) === 4 && micVoiceBase([{ voiceIndex: 1 }]) === 2 && micVoiceBase([]) === 1 && micVoiceBase(undefined) === 1);
    // No voice, no split.
    const none = decideMicSplit({ micDiarize: mic([short('S1'), bleed('S2')], []), callVoices: [], segments: lines3, self: SELF });
    const noneDoc = micSplitFileDoc('s', none);
    check('A22 no kept cluster → no split, reason no_voice; the file still written, split null, no reason field (R2b)',
        none.split === null && none.reason === 'no_voice' && !!noneDoc && noneDoc.split === null && !('reason' in noneDoc), JSON.stringify(noneDoc));
    const failed = decideMicSplit({ micDiarize: { version: 1, clusters: [], segments: [], error: 'boom' }, callVoices: [], segments: lines3, self: null });
    check('A23 a mic-only file with an error, or none → no split, reason unreadable', failed.split === null && failed.reason === 'unreadable'
        && decideMicSplit({ micDiarize: null, callVoices: [], segments: [], self: null }).reason === 'unreadable');
    const doc = micSplitFileDoc('2026-10-31T10-00-00Z', p1);
    check('A24 the file holds numbers, yes/no and cluster labels (the member\'s, and each voice\'s since R2b): no embedding, score or text',
        JSON.stringify(Object.keys(doc).sort()) === '["labels","lines","member_by","member_label","own_print","split","stem","version"]'
        && !JSON.stringify(doc).includes('embedding') && !JSON.stringify(doc).includes('"x"') && doc.member_label === 'S1'
        && JSON.stringify(doc.labels) === JSON.stringify(Object.fromEntries(p1.split.voices.map((v, k) => [String(v.voiceIndex), ['S1', 'S2'][k]]))),
        JSON.stringify(doc));

    // ---- B. the payload ----------------------------------------------------
    const STEM = '2026-10-31T10-00-00Z';
    const folder = () => {
        const support = tempDir('check-mic-split-');
        const outdir = path.join(support, 'recordings');
        fs.mkdirSync(outdir);
        const write = (name, d) => fs.writeFileSync(path.join(outdir, name), JSON.stringify(d));
        write(`transcript-${STEM}.json`, { engine: 'parakeet', model: 'check-model', content: { words: 4 },
            segments: [{ track: 'me', start_ms: 0, end_ms: 1500, text: 'opening' }, { track: 'them', start_ms: 2000, end_ms: 4000, text: 'first' },
                { track: 'me', start_ms: 4500, end_ms: 6000, text: 'reply' }, { track: 'them', start_ms: 6500, end_ms: 8000, text: 'second' }] });
        write(`manifest-${STEM}.json`, { recording_id: 'ABCDEF01-2345-4678-89AB-CDEF01234567', started_at: '2026-10-31T10:00:00.000Z', tracks: [], permissions: {}, trigger_app: null });
        write(`pipeline-${STEM}.json`, { steps: { classify: { detail: { classification: { verdict: 'both_present', concern: false, reason: 'check', excludedLabels: [], tracks: {}, thresholds: {} } } } } });
        write(`identity-${STEM}.json`, { identity_version: 2, self: { name: 'Rowan Example' }, guests: [{ name: 'Ines Guestly' }], scope: 'work' });
        write(`diarize-${STEM}.json`, { model: 'fluidaudio-community-1', modelRevision: 'r', segments: [{ start: 2, end: 4, voiceIndex: 1 }, { start: 6.5, end: 8, voiceIndex: 2 }],
            voices: [{ voiceIndex: 1, sourceLabel: 'S1', totalSeconds: 20, clipRanges: [] }, { voiceIndex: 2, sourceLabel: 'S2', totalSeconds: 20, clipRanges: [] }] });
        return { outdir, write };
    };
    const body = (f) => JSON.stringify(payloadMod.buildCapturePayload(f.outdir, STEM));
    const baseFolder = folder();
    const baseline = body(baseFolder);
    const good = { version: 1, stem: STEM, own_print: true, member_label: 'S1',
        split: { voices: [{ voiceIndex: 3, totalSeconds: 40 }, { voiceIndex: 4, totalSeconds: 20 }], memberVoiceIndex: 3, solo: false }, lines: { 0: 3, 2: 4 } };
    const goodFolder = folder();
    goodFolder.write(`mic-split-${STEM}.json`, good);
    const withSplit = JSON.parse(body(goodFolder));
    check('B1 a good file: micSplit sent, mic lines carry their voices, them lines keep the call\'s',
        JSON.stringify(withSplit.micSplit) === JSON.stringify(good.split) && withSplit.segments[0].voiceIndex === 3 && withSplit.segments[2].voiceIndex === 4
        && withSplit.segments[1].voiceIndex === 1 && withSplit.segments[3].voiceIndex === 2, JSON.stringify(withSplit.micSplit));
    const plain = JSON.parse(baseline);
    delete withSplit.micSplit;
    for (const s of withSplit.segments) if (s.track === 'me') delete s.voiceIndex;
    check('B2 control: less micSplit and the mic voices, that body equals the one with no file', JSON.stringify(withSplit) === JSON.stringify(plain));
    check('B3 control: no file → no micSplit key and no mic line with a voice', !('micSplit' in plain) && plain.segments.filter((s) => s.track === 'me').every((s) => !('voiceIndex' in s)));
    const bad = (name, mutate) => {
        const d = JSON.parse(JSON.stringify(good));
        mutate(d);
        const f = folder();
        f.write(`mic-split-${STEM}.json`, d);
        const got = body(f);
        check(`${name} → no micSplit, body byte-identical to the no-file body`, got === baseline, got === baseline ? '' : got.slice(0, 200));
    };
    bad('B4 voices empty', (d) => { d.split.voices = []; d.split.memberVoiceIndex = null; d.lines = {}; });
    bad('B5 a voiceIndex not a positive integer (0)', (d) => { d.split.voices[1].voiceIndex = 0; d.lines = { 0: 3 }; });
    bad('B6 a voiceIndex not an integer (3.5)', (d) => { d.split.voices[1].voiceIndex = 3.5; d.lines = { 0: 3 }; });
    bad('B7 a voiceIndex listed twice', (d) => { d.split.voices[1].voiceIndex = 3; d.lines = { 0: 3 }; });
    bad('B8 a mic voice equal to a call voice in this payload (2)', (d) => { d.split.voices[1].voiceIndex = 2; d.lines = { 0: 3, 2: 2 }; });
    bad('B9 memberVoiceIndex not one of the voices', (d) => { d.split.memberVoiceIndex = 7; });
    bad('B10 solo=true with no member', (d) => { d.split.voices = [d.split.voices[0]]; d.split.memberVoiceIndex = null; d.split.solo = true; d.lines = { 0: 3 }; });
    bad('B11 solo=true with two voices', (d) => { d.split.solo = true; });
    bad('B12 a lines value not one of the voices', (d) => { d.lines = { 0: 3, 2: 9 }; });
    bad('B13 a lines key that is a them segment', (d) => { d.lines = { 0: 3, 1: 4 }; });
    bad('B14 a lines key past the last segment', (d) => { d.lines = { 0: 3, 9: 4 }; });
    bad('B15 a negative totalSeconds', (d) => { d.split.voices[0].totalSeconds = -1; });
    const unreadable = folder();
    fs.writeFileSync(path.join(unreadable.outdir, `mic-split-${STEM}.json`), '{ not json');
    check('B16 an unreadable file → no micSplit, body byte-identical to the no-file body', body(unreadable) === baseline);
    // R2b: the file is written on every run, and a split's gains `labels`.
    // None of that may change what is sent.
    const noSplitDoc = micSplitFileDoc(STEM, decideMicSplit({ micDiarize: mic([], []), callVoices: [], segments: [], self: null }));
    const nullFolder = folder();
    nullFolder.write(`mic-split-${STEM}.json`, noSplitDoc);
    const gotNull = body(nullFolder);
    check('B17 a no-split run: split null → body byte-identical to the no-file body', noSplitDoc.split === null && gotNull === baseline, gotNull.slice(0, 200));
    const failedDoc = micSplitFileDoc(STEM, decideMicSplit({ micDiarize: null, callVoices: [], segments: [], self: null }), { failure: 'diarize_failed' });
    const failedFolder = folder();
    failedFolder.write(`mic-split-${STEM}.json`, failedDoc);
    const gotFailed = body(failedFolder);
    check('B18 split null plus reason → body byte-identical to the no-file body, and "diarize_failed" nowhere in it',
        failedDoc.reason === 'diarize_failed' && gotFailed === baseline && !gotFailed.includes('diarize_failed'), gotFailed.slice(0, 200));
    const labelled = folder();
    labelled.write(`mic-split-${STEM}.json`, { ...good, labels: { 3: 'S1', 4: 'S2' } });
    const gotLabelled = body(labelled);
    check('B19 a split with the voice→label map → body byte-identical to the same split without it, and no label in it',
        gotLabelled === body(goodFolder) && !/"S[12]"/.test(gotLabelled) && !gotLabelled.includes('labels'), gotLabelled.slice(0, 300));

    // ---- C. the member's own print (P6, the bootstrap) ---------------------
    const S1 = '2026-10-31T10-00-00Z';
    const S2 = '2026-10-31T11-00-00Z';
    const HOST = [0.6, 0.8];
    const CLUSTER = [0.8, 0.6];
    const vpFolder = () => {
        const support = tempDir('check-mic-split-vp-');
        const outdir = path.join(support, 'recordings');
        fs.mkdirSync(outdir);
        const write = (name, d) => fs.writeFileSync(path.join(outdir, name), JSON.stringify(d));
        const vp = vpMod.createVoicePrints({ supportDir: support, outdir, encrypt, decrypt });
        vp.enable(vpMod.STATEMENT_VERSION);
        return { outdir, write, vp };
    };
    const callFiles = (f, stem, { solo, ownPrint, memberLabel, memberBy = null, ticked = false, splitFile = true }) => {
        f.write(`host-print-${stem}.json`, { model: 'm', modelRevision: 'r', seconds: 20, embedding: HOST });
        f.write(`identity-${stem}.json`, { self: { name: 'Rowan Example' }, guests: [], ...(ticked ? { mic_shared: true } : {}) });
        f.write(`mic-diarize-${stem}.json`, { version: 1, clusters: [{ label: 'S1', totalSeconds: 40, status: 'kept', embedding: CLUSTER }], segments: [], error: null });
        if (splitFile) f.write(`mic-split-${stem}.json`, { version: 1, stem, own_print: ownPrint, member_label: memberLabel, member_by: memberBy,
            split: { voices: [{ voiceIndex: 3, totalSeconds: 40 }], memberVoiceIndex: memberLabel ? 3 : null, solo }, lines: {} });
    };
    const cos = (a, b) => (a[0] * b[0] + a[1] * b[1]) / (Math.hypot(...a) * Math.hypot(...b));
    {
        const f = vpFolder();
        callFiles(f, S1, { solo: true, ownPrint: false, memberLabel: 'S1', memberBy: 'solo' });
        const r = f.vp.ingestHostPrint(S1);
        const self = f.vp.load().self;
        check('C1 bootstrap: no print, a solo call, box unticked → the host print is taken (not the cluster), the file deleted',
            r === 'ingested' && self && self.count === 1 && cos(self.embedding, HOST) > 0.9999 && !fs.existsSync(path.join(f.outdir, `host-print-${S1}.json`)), r);
    }
    {
        const f = vpFolder();
        callFiles(f, S1, { solo: false, ownPrint: false, memberLabel: null });
        const r = f.vp.ingestHostPrint(S1);
        check('C2 bootstrap: no print, not solo (two clusters, or one under 15 s) → nothing taken, host print deleted',
            r === 'skipped_not_solo' && f.vp.load().self === null && !fs.existsSync(path.join(f.outdir, `host-print-${S1}.json`)), r);
    }
    {
        const f = vpFolder();
        callFiles(f, S1, { solo: true, ownPrint: false, memberLabel: 'S1', memberBy: 'solo', ticked: true });
        const r = f.vp.ingestHostPrint(S1);
        // R6 (SAA-405 P5, decision 7): the skip retired with the box. An old
        // answer saying the mic was shared no longer stops the solo rule.
        check('C3 bootstrap: no print, solo, an old answer with mic_shared: true → the host print is taken (the skip is gone)', r === 'ingested' && !!f.vp.load().self && f.vp.load().self.count === 1, r);
    }
    {
        const f = vpFolder();
        callFiles(f, S1, { solo: true, ownPrint: false, memberLabel: 'S1', splitFile: false });
        const r = f.vp.ingestHostPrint(S1);
        check('C4 bootstrap: no print and no mic-split file (the split failed) → nothing taken', r === 'skipped_not_solo' && f.vp.load().self === null, r);
    }
    const withPrint = () => {
        const f = vpFolder();
        callFiles(f, S1, { solo: true, ownPrint: false, memberLabel: 'S1', memberBy: 'solo' });
        f.vp.ingestHostPrint(S1);
        return f;
    };
    {
        const f = withPrint();
        callFiles(f, S2, { solo: false, ownPrint: true, memberLabel: 'S1', memberBy: 'print' });
        const r = f.vp.ingestHostPrint(S2);
        const src = f.vp.load().self.sources.find((s) => s.stem === S2);
        check('C5 P6: with a print, the matched cluster is taken, not the host print', r === 'ingested_mic_cluster' && src && cos(src.vec, CLUSTER) > 0.9999
            && !fs.existsSync(path.join(f.outdir, `host-print-${S2}.json`)), r);
    }
    {
        const f = withPrint();
        callFiles(f, S2, { solo: false, ownPrint: true, memberLabel: null });
        const r = f.vp.ingestHostPrint(S2);
        check('C6 P6: with a print, no member matched → nothing taken', r === 'skipped_no_member' && f.vp.load().self.count === 1, r);
    }
    {
        const f = withPrint();
        callFiles(f, S2, { solo: true, ownPrint: true, memberLabel: 'S1', memberBy: 'solo' });
        const r = f.vp.ingestHostPrint(S2);
        check('C7 P6: with a print, a solo call (one cluster, member by the solo rule) → the cluster is taken', r === 'ingested_mic_cluster' && f.vp.load().self.count === 2, r);
    }
    {
        const f = withPrint();
        callFiles(f, S2, { solo: true, ownPrint: true, memberLabel: 'S1', memberBy: 'solo' });
        f.vp.ingestHostPrint(S2);
        const src = f.vp.load().self.sources.find((s) => s.stem === S2);
        check('C10 P6: a solo call with a print adds the cluster\'s embedding, not the host print\'s', !!src && cos(src.vec, CLUSTER) > 0.9999 && cos(src.vec, HOST) < 0.99,
            src ? `cluster ${cos(src.vec, CLUSTER).toFixed(4)} host ${cos(src.vec, HOST).toFixed(4)}` : 'no source');
    }
    {
        const f = withPrint();
        callFiles(f, S2, { solo: false, ownPrint: true, memberLabel: 'S1', memberBy: 'print' });
        f.write(`mic-diarize-${S2}.json`, { version: 1, clusters: [{ label: 'S1', totalSeconds: 40, status: 'kept', embedding: CLUSTER }, { label: 'S2', totalSeconds: 6, status: 'under_min' }], segments: [], error: null });
        const r = f.vp.ingestHostPrint(S2);
        check('C11 P6: one cluster and one under 15 s, member matched by the print (not solo) → the matched cluster is taken', r === 'ingested_mic_cluster' && f.vp.load().self.count === 2, r);
    }
    {
        const f = withPrint();
        callFiles(f, S2, { solo: false, ownPrint: true, memberLabel: 'S1', memberBy: 'print', ticked: true });
        const r = f.vp.ingestHostPrint(S2);
        check('C8 P6: with a print, an old answer with mic_shared: true → the matched cluster is taken (the skip is gone)', r === 'ingested_mic_cluster' && f.vp.load().self.count === 2, r);
    }
    {
        const f = vpFolder();
        f.write(`mic-diarize-${S1}.json`, { version: 1, clusters: [{ label: 'S1', totalSeconds: 40, status: 'kept', embedding: CLUSTER }, { label: 'S2', totalSeconds: 6, status: 'under_min' }], segments: [{ start: 0, end: 1, label: 'S1' }], error: null });
        f.vp.disable();
        const d = JSON.parse(fs.readFileSync(path.join(f.outdir, `mic-diarize-${S1}.json`), 'utf8'));
        check('C9 turning prints off strips the mic-only file\'s embeddings and keeps the rest',
            d.clusters.length === 2 && d.clusters.every((c) => !('embedding' in c)) && d.clusters[0].totalSeconds === 40 && d.segments.length === 1, JSON.stringify(d));
    }

    {
        // R2b: a no-split run now leaves mic-split-<stem>.json with split null
        // where it used to leave no file. What the own print gains must be the
        // same either way: the same store (count, every source's stem, vector
        // and seconds), with no print yet (the bootstrap) and with one, with
        // and without diarize's host print. The result name is printed too.
        const nullDoc = micSplitFileDoc(S2, decideMicSplit({ micDiarize: mic([], []), callVoices: [], segments: [], self: null }));
        const countOf = (f) => { const s = f.vp.load().self; return s ? s.count : 0; };
        const runOnce = ({ printFirst, host, doc }) => {
            const f = printFirst ? withPrint() : vpFolder();
            callFiles(f, S2, { solo: false, ownPrint: printFirst, memberLabel: null, splitFile: false });
            if (!host) fs.rmSync(path.join(f.outdir, `host-print-${S2}.json`));
            if (doc) f.write(`mic-split-${S2}.json`, doc);
            const before = countOf(f);
            const r = f.vp.ingestHostPrint(S2);
            return { r, before, after: countOf(f), self: JSON.stringify(f.vp.load().self) };
        };
        for (const [name, printFirst, host] of [['C12 bootstrap (no print yet), host print present', false, true], ['C13 bootstrap (no print yet), no host print', false, false],
            ['C14 with a print, host print present', true, true], ['C15 with a print, no host print', true, false]]) {
            const absent = runOnce({ printFirst, host, doc: null });
            const asNull = runOnce({ printFirst, host, doc: nullDoc });
            check(`${name}: split null adds exactly what no file adds (same store)`, nullDoc.split === null && absent.self === asNull.self,
                `absent ${absent.r} ${absent.self} | null ${asNull.r} ${asNull.self}`);
            console.log(`     absent: ${absent.r}, count ${absent.before} -> ${absent.after}; split null: ${asNull.r}, count ${asNull.before} -> ${asNull.after}`);
        }
        // Control: the same fixture with a split the own print does take (solo,
        // the bootstrap) changes the store, so the comparison above can see a
        // change; with no split nothing is taken either way (as C2 and C4 have it).
        const soloDoc = { version: 1, stem: S2, own_print: false, member_label: 'S1', member_by: 'solo',
            split: { voices: [{ voiceIndex: 3, totalSeconds: 40 }], memberVoiceIndex: 3, solo: true }, lines: {} };
        const ctl = runOnce({ printFirst: false, host: true, doc: soloDoc });
        const ctlAbsent = runOnce({ printFirst: false, host: true, doc: null });
        check('C16 control: the bootstrap fixture with a solo split adds the first contribution (count 0 -> 1), and differs from the no-file store',
            ctl.before === 0 && ctl.after === 1 && ctl.self !== ctlAbsent.self, `${ctl.r} ${ctl.before} -> ${ctl.after}`);
        console.log(`     solo split: ${ctl.r}, count ${ctl.before} -> ${ctl.after}`);
    }

    // ---- D. Pipeline exit: writeMicSplitFor, the score line, the order -------
    const pipelineFiles = (f, stem, { micDiarize = true, micError = null } = {}) => {
        f.write(`transcript-${stem}.json`, { segments: [them(0, 2), me(3, 6), me(7, 9)] });
        f.write(`diarize-${stem}.json`, { voices: [{ voiceIndex: 1, label: 'S1', totalSeconds: 30 }, { voiceIndex: 2, label: 'S2', totalSeconds: 20 }], segments: [{ start: 0, end: 2, voiceIndex: 1 }], error: null });
        f.write(`host-print-${stem}.json`, { model: 'm', modelRevision: 'r', seconds: 20, embedding: HOST });
        f.write(`identity-${stem}.json`, { self: { name: 'Rowan Example' }, guests: [] });
        if (micDiarize) f.write(`mic-diarize-${stem}.json`, { version: 1, modelRevision: 'rev-x', clusters: [{ label: 'S1', totalSeconds: 40, status: 'kept', embedding: CLUSTER }],
            segments: [{ start: 3, end: 9, label: 'S1' }], error: micError });
    };
    {
        const f = vpFolder();
        pipelineFiles(f, S1);
        const r = ms.writeMicSplitFor({ outdir: f.outdir, stem: S1, self: null });
        const file = path.join(f.outdir, `mic-split-${S1}.json`);
        const doc = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
        check('D1 writeMicSplitFor: a solo call writes mic-split-<stem>.json (mode 600), voices after the call\'s (3), both mic lines the member\'s',
            r.sent && !!doc && doc.split.memberVoiceIndex === 3 && doc.split.solo === true && doc.member_by === 'solo'
            && JSON.stringify(doc.lines) === '{"1":3,"2":3}' && (fs.statSync(file).mode & 0o777) === 0o600, JSON.stringify({ r: { sent: r.sent, reason: r.reason }, doc }));
        const readFile = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null);
        f.write(`mic-diarize-${S1}.json`, { version: 1, clusters: [], segments: [], error: 'boom' });
        const r2 = ms.writeMicSplitFor({ outdir: f.outdir, stem: S1, self: null });
        const d2 = readFile();
        check('D2 writeMicSplitFor: a later run whose tool reported an error replaces the earlier file with split null and reason diarize_failed (mode 600)',
            !r2.sent && r2.reason === 'diarize_failed' && !!d2 && d2.split === null && d2.reason === 'diarize_failed' && JSON.stringify(d2.lines) === '{}'
            && (fs.statSync(file).mode & 0o777) === 0o600, JSON.stringify({ sent: r2.sent, reason: r2.reason, d2 }));
        fs.rmSync(path.join(f.outdir, `mic-diarize-${S1}.json`));
        f.write(`pipeline-${S1}.json`, { steps: { diarize: { detail: { mic_split: { ran: false, input: null, reason: 'no_mic' } } } } });
        const r3 = ms.writeMicSplitFor({ outdir: f.outdir, stem: S1, self: null });
        const d3 = readFile();
        check('D3 writeMicSplitFor: no mic-only file, no mic (pipeline record) → split null, no reason field (not a failure)',
            !r3.sent && r3.reason === 'no_mic' && !!d3 && d3.split === null && !('reason' in d3), JSON.stringify({ reason: r3.reason, d3 }));
        f.write(`pipeline-${S1}.json`, { steps: { diarize: { detail: { mic_split: { ran: true, input: 'aec', reason: 'failed' } } } } });
        const r3b = ms.writeMicSplitFor({ outdir: f.outdir, stem: S1, self: null });
        const d3b = readFile();
        check('D3b writeMicSplitFor: no mic-only file, the tool failed (pipeline record) → split null, reason diarize_failed',
            !r3b.sent && r3b.reason === 'diarize_failed' && !!d3b && d3b.split === null && d3b.reason === 'diarize_failed', JSON.stringify({ reason: r3b.reason, d3b }));
        f.write(`mic-diarize-${S1}.json`, { version: 1, clusters: [{ label: 'S1', totalSeconds: 6, status: 'under_min' }], segments: [], error: null });
        const r8 = ms.writeMicSplitFor({ outdir: f.outdir, stem: S1, self: null });
        const d8 = readFile();
        check('D8 writeMicSplitFor: the split ran and found no kept voice → split null written, no reason field',
            !r8.sent && r8.reason === 'no_voice' && !!d8 && d8.split === null && !('reason' in d8) && d8.version === 1 && d8.stem === S1, JSON.stringify({ reason: r8.reason, d8 }));
    }
    {
        // A write that fails (the folder read-only, in this check's own temp
        // folder): reason write_failed, not unreadable, and no file left. Both
        // write paths: no split (the tool's error) and a split (a solo call).
        const f = vpFolder();
        pipelineFiles(f, S1, { micError: 'boom' });
        fs.chmodSync(f.outdir, 0o500);
        let rFail, rSplit;
        try { rFail = ms.writeMicSplitFor({ outdir: f.outdir, stem: S1, self: null }); } finally { fs.chmodSync(f.outdir, 0o700); }
        const leftFail = fs.existsSync(path.join(f.outdir, `mic-split-${S1}.json`));
        pipelineFiles(f, S1);
        fs.chmodSync(f.outdir, 0o500);
        try { rSplit = ms.writeMicSplitFor({ outdir: f.outdir, stem: S1, self: null }); } finally { fs.chmodSync(f.outdir, 0o700); }
        const leftSplit = fs.existsSync(path.join(f.outdir, `mic-split-${S1}.json`));
        check('D9 a write that fails → reason write_failed and no file left, on the no-split path and the split path',
            rFail.reason === 'write_failed' && !rFail.sent && !leftFail && rSplit.reason === 'write_failed' && !rSplit.sent && !leftSplit,
            JSON.stringify({ fail: rFail.reason, leftFail, split: rSplit.reason, leftSplit }));
    }
    {
        const two = decideMicSplit({ micDiarize: mic([kept('S1', 60, at(0.85)), kept('S2', 40, at(0.2))], [seg('S1', 0, 10)]), callVoices: [], segments: line, self: SELF });
        const l = ms.micMatchScoreLine({ stem: S1, decision: two, modelRevision: 'rev-x', at: '2026-12-06T00:00:00.000Z' });
        check('D4 the score log\'s mic_match line: voices, seconds, scores, member, how, solo and the lead; no person id, name or embedding',
            !!l && l.kind === 'mic_match' && l.member === 1 && l.member_by === 'print' && l.solo === false && l.lead === 0.65
            && JSON.stringify(l.clusters) === '[{"voice":1,"seconds":60,"self":0.85},{"voice":2,"seconds":40,"self":0.2}]'
            && JSON.stringify(Object.keys(l).sort()) === '["at","clusters","kind","lead","member","member_by","modelRevision","solo","stem"]', JSON.stringify(l));
        const noPrint = decideMicSplit({ micDiarize: mic([kept('S1', 60, at(0.85))], []), callVoices: [], segments: [], self: null });
        check('D5 no mic_match line without a print', ms.micMatchScoreLine({ stem: S1, decision: noPrint, modelRevision: null, at: 'x' }) === null);
    }
    {
        // The order at a pipeline exit (decided 12-06): mic-split-<stem>.json is
        // written before the own print is taken. Run through afterPipelineInOrder
        // with the real writer and the real ingest: in that order the solo call
        // bootstraps the print; reversed, the ingest finds no split and takes
        // nothing.
        const f = vpFolder();
        pipelineFiles(f, S1);
        const calls = [];
        ms.afterPipelineInOrder(S1, {
            writeMicSplit: (stem) => { calls.push('mic_split'); ms.writeMicSplitFor({ outdir: f.outdir, stem, self: null }); },
            voicePrintsAfter: (stem) => { calls.push('voice_prints'); calls.push(f.vp.ingestHostPrint(stem)); },
        });
        check('D6 at a pipeline exit the mic split is written before the own print is taken (the solo call bootstraps the print)',
            JSON.stringify(calls) === '["mic_split","voice_prints","ingested"]' && f.vp.load().self.count === 1, JSON.stringify(calls));
        // main.js runs that order at both exits: one function, afterPipeline,
        // which calls afterPipelineInOrder with the two in their places, and
        // nothing else in main.js calls voicePrintsAfterPipeline or
        // micSplitAfterPipeline.
        const main = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
        const callsOf = (name) => [...main.matchAll(new RegExp(`(?<!function )\\b${name}\\(`, 'g'))].length;
        const wired = /function afterPipeline\(stem\) \{\s*micSplitModule\.afterPipelineInOrder\(stem, \{ writeMicSplit: micSplitAfterPipeline, voicePrintsAfter: voicePrintsAfterPipeline \}\);\s*\}/.test(main);
        check('D7 main.js: both pipeline exits (normal and recovery) call afterPipeline, which runs afterPipelineInOrder; neither half is called on its own',
            wired && /\n\s*afterPipeline\(stem\);/.test(main) && /queueRecoveredCaptures\(triggeredAtMs\)\) afterPipeline\(recovered\);/.test(main)
            && callsOf('voicePrintsAfterPipeline') === 0 && callsOf('micSplitAfterPipeline') === 0,
            JSON.stringify({ wired, vpa: callsOf('voicePrintsAfterPipeline'), msa: callsOf('micSplitAfterPipeline') }));
    }

    // ---- E. The naming window's room voices (R2b) ----------------------------
    const rules = require('./identity-rules.js');
    const answers = require('./identity-answer.js');
    {
        const call = rules.namingDataForPage({ voices: [{ voiceIndex: 1, clipPaths: [], lines: [] }, { voiceIndex: 2, clipPaths: [], lines: [] }] });
        const room = rules.micVoicesForPage({ split: { voices: [{ voiceIndex: 3, totalSeconds: 30 }, { voiceIndex: 4, totalSeconds: 20 }], memberVoiceIndex: null, solo: false },
            lines: {}, labels: { 3: 'S1', 4: 'S2' } }, null, []);
        check('E1 heard: every call voice says call, every mic voice says mic',
            call.voices.length === 2 && call.voices.every((v) => v.heard === 'call') && room.length === 2 && room.every((v) => v.heard === 'mic'),
            JSON.stringify({ call: call.voices.map((v) => v.heard), room: room.map((v) => v.heard) }));
    }
    const doc2 = (memberVoiceIndex, solo = false, voices = [{ voiceIndex: 3, totalSeconds: 30 }, { voiceIndex: 4, totalSeconds: 20 }]) =>
        ({ split: { voices, memberVoiceIndex, solo }, lines: {}, labels: { 3: 'S1', 4: 'S2' } });
    const idsOf = (list) => JSON.stringify(list.map((v) => v.voiceIndex));
    let e5 = null;
    {
        const got = rules.micVoicesForPage(doc2(3), null, []);
        check('E2 a member is known → every other mic voice, not the member', idsOf(got) === '[4]', idsOf(got));
    }
    {
        const got = rules.micVoicesForPage(doc2(null), null, []);
        check('E3 no member → every kept mic voice', idsOf(got) === '[3,4]', idsOf(got));
    }
    {
        const one = [{ voiceIndex: 3, totalSeconds: 40 }];
        const got = rules.micVoicesForPage(doc2(3, true, one), null, []);
        const noMember = rules.micVoicesForPage(doc2(null, true, one), null, []);
        check('E4 a solo call → none', idsOf(got) === '[]', idsOf(got));
        check('E4b a solo call whose member field is missing (null) → still none', idsOf(noMember) === '[]', idsOf(noMember));
    }
    {
        // Call and mic lines interleaved, through the real writer and reader:
        // writeMicSplitFor numbers the lines by their index in the transcript's
        // whole segments list, and readMicVoices hands micVoicesForPage that
        // same list. Two mic voices, no print, so no member and both listed;
        // each mic line lies inside one voice's segments, so its voice is known.
        const f = vpFolder();
        const say = (track, s, e, text) => ({ track, start_ms: s * 1000, end_ms: e * 1000, text });
        const segs = [say('them', 0, 2, 'call one'), say('me', 3, 6, 'room A three'), say('them', 6.5, 8, 'call two'), say('me', 9, 13, 'room B four'),
            say('me', 14, 15, 'room A one'), say('them', 16, 17, 'call three'), say('me', 18, 22, 'room A four'), say('me', 23, 24, 'room B one'),
            say('me', 25, 30, 'room B five')];
        f.write(`transcript-${S1}.json`, { segments: segs });
        f.write(`diarize-${S1}.json`, { voices: [{ voiceIndex: 1, totalSeconds: 30 }, { voiceIndex: 2, totalSeconds: 20 }], segments: [{ start: 0, end: 2, voiceIndex: 1 }], error: null });
        f.write(`mic-diarize-${S1}.json`, { version: 1, clusters: [kept('S1', 40, at(0.5)), kept('S2', 25, at(0.4))],
            segments: [seg('S1', 3, 6), seg('S2', 9, 13), seg('S1', 14, 15), seg('S1', 18, 22), seg('S2', 23, 24), seg('S2', 25, 30)], error: null });
        f.write(`mic-clips-${S1}.json`, { version: 1, stem: S1, input: 'aec', clusters: { S1: ['/c/a1.wav', '/c/a2.wav'], S2: ['/c/b1.wav'] } });
        const w = ms.writeMicSplitFor({ outdir: f.outdir, stem: S1, self: null });
        const got = answers.readMicVoices(f.outdir, S1);
        e5 = { dir: f.outdir, ids: idsOf(got) };
        const byId = Object.fromEntries(got.map((v) => [v.voiceIndex, v]));
        const texts = (v) => JSON.stringify(v ? v.lines.map((l) => l.text) : null);
        console.log(`     file lines: ${JSON.stringify(JSON.parse(fs.readFileSync(path.join(f.outdir, `mic-split-${S1}.json`), 'utf8')).lines)}; split.voices: ${JSON.stringify(w.decision.split.voices)}`);
        check('E5 interleaved call and mic lines: each mic voice gets exactly its own two longest lines\' text, longest first',
            idsOf(got) === '[3,4]' && texts(byId[3]) === '["room A four","room A three"]' && texts(byId[4]) === '["room B five","room B four"]',
            `3: ${texts(byId[3])} 4: ${texts(byId[4])}`);
        check('E6 each mic voice\'s clips are its own label\'s, and its seconds its real talk time (split.voices totalSeconds: 40, 25)',
            byId[3] && JSON.stringify(byId[3].clipPaths) === '["/c/a1.wav","/c/a2.wav"]' && byId[4] && JSON.stringify(byId[4].clipPaths) === '["/c/b1.wav"]'
            && byId[3].seconds === 40 && byId[4].seconds === 25, JSON.stringify(got.map((v) => ({ v: v.voiceIndex, clips: v.clipPaths, seconds: v.seconds }))));
        check('E7 the lines carry seconds from the transcript (start, end)', byId[3] && byId[3].lines[0].start === 18 && byId[3].lines[0].end === 22,
            JSON.stringify(byId[3] && byId[3].lines[0]));
    }

    {
        // R3: the room's rows, ordered as the call's (longest talk first) and
        // numbered within the group in that order; at most two lines each.
        const r = rules.roomRows([
            { voiceIndex: 3, heard: 'mic', clipPaths: ['/c/a.wav'], seconds: 20, lines: [{ text: 'one' }, { text: 'two' }, { text: 'three' }] },
            { voiceIndex: 4, heard: 'mic', clipPaths: [], seconds: 40, lines: [{ text: 'only' }] },
            { voiceIndex: 9, heard: 'call', clipPaths: [], seconds: 99, lines: [] },
        ], 2);
        const got = r.rows.map((x) => [x.voiceIndex, x.label, x.lines.length]);
        check('E8 room rows: longest talk first, "Room voice k" numbered within the group, never the voiceIndex; two lines at most; only voices heard on the mic',
            JSON.stringify(got) === '[[4,"Room voice 1",1],[3,"Room voice 2",2]]' && r.hidden === 0 && r.all.length === 2, JSON.stringify(got));
    }

    // ---- F. The room's voices in the waits, the decision and the tray (R2c) ----
    const wait = require('./voice-naming-wait.js');
    const nd = require('./naming-decision.js');
    {
        const r = (o) => JSON.stringify(wait.namingReady({ callReadyAtMs: 1000, ...o }));
        const L = wait.MIC_SPLIT_WAIT_MS;
        check('F1 the waits: the call side not ready → not ready, mic split or not', r({ callReady: false, micSplitOnDisk: true, nowMs: 1000 }) === '{"ready":false,"capped":false}');
        check('F2 the call side ready and mic-split-<stem>.json on disk → ready, not capped', r({ callReady: true, micSplitOnDisk: true, nowMs: 1000 }) === '{"ready":true,"capped":false}');
        check(`F3 the call side ready, no mic split, ${L - 1} ms later → still waiting (the waits hold for the file)`,
            r({ callReady: true, micSplitOnDisk: false, nowMs: 1000 + L - 1 }) === '{"ready":false,"capped":false}', r({ callReady: true, micSplitOnDisk: false, nowMs: 1000 + L - 1 }));
        check(`F4 the call side ready, no mic split, ${L} ms (the limit) later → go on, capped`,
            L === 30000 && r({ callReady: true, micSplitOnDisk: false, nowMs: 1000 + L }) === '{"ready":true,"capped":true}', r({ callReady: true, micSplitOnDisk: false, nowMs: 1000 + L }));
    }
    {
        const allNamed = { voices: [{ voiceIndex: 1, outcome: 'named' }, { voiceIndex: 2, outcome: 'named' }], prompt: false, why: 'all_named' };
        const picked = nd.withRoomVoices(allNamed, { roomCount: 1, memberPicked: true });
        check('F5 member picked, every call voice named → no window for the room voices (the decision stands)', picked.prompt === false && picked.why === 'all_named', JSON.stringify(picked));
        const none = nd.withRoomVoices(allNamed, { roomCount: 2, memberPicked: false });
        check('F6 no member, room voices to name, the call otherwise answered with no window → asked, why room_voices', none.prompt === true && none.why === 'room_voices', JSON.stringify(none));
        const asking = { ...allNamed, prompt: true, why: 'voices_left' };
        check('F7 a decision that already asks, or no room voices → left as it is',
            nd.withRoomVoices(asking, { roomCount: 2, memberPicked: false }).why === 'voices_left' && nd.withRoomVoices(allNamed, { roomCount: 0, memberPicked: false }).prompt === false);
    }
    {
        const oneVoice = stopMessageForOneVoice();
        const room = [{ voiceIndex: 3, heard: 'mic', clipPaths: [], seconds: 30, lines: [] }];
        const out = wait.windowVoices({ namingData: null, stopMessage: oneVoice, micVoices: room });
        check('F8 the window opened for room voices with no call naming data → no stop message, the voices part is sent',
            !!out && out.kind === 'voices' && !('message' in out), JSON.stringify(out));
        check('F9 …and micVoices are sent with an empty call list',
            !!out && JSON.stringify(out.micVoices) === JSON.stringify(room) && !!out.namingData && Array.isArray(out.namingData.voices) && out.namingData.voices.length === 0, JSON.stringify(out));
        const plain = wait.windowVoices({ namingData: null, stopMessage: oneVoice, micVoices: [] });
        const data = { voices: [{ voiceIndex: 1, heard: 'call', clipPaths: [], lines: [] }] };
        const withData = wait.windowVoices({ namingData: data, stopMessage: null, micVoices: [] });
        check('F10 no room voices → today\'s call-side message, unchanged (stopMessageFor\'s own string); with naming data, the voices as today',
            JSON.stringify(plain) === JSON.stringify({ kind: 'stopped', message: 'Only one other voice on this call — nothing to name.' })
            && withData.kind === 'voices' && withData.namingData === data && withData.micVoices.length === 0, JSON.stringify(plain));
    }
    {
        const v3 = { voiceIndex: 3 }, v4 = { voiceIndex: 4 };
        const ids = (l) => JSON.stringify(l.map((v) => v.voiceIndex));
        check('F11 the stop window with a member picked → no room voices (the tray only)', ids(wait.roomVoicesForWindow('stop', { memberPicked: true, voices: [v4] })) === '[]'
            && ids(wait.roomVoicesForWindow('later', { memberPicked: true, voices: [v4] })) === '[]',
            ids(wait.roomVoicesForWindow('stop', { memberPicked: true, voices: [v4] })));
        check('F12 control: the stop window with no member → all; the tray\'s window (voices) with a member → the others',
            ids(wait.roomVoicesForWindow('stop', { memberPicked: false, voices: [v3, v4] })) === '[3,4]' && ids(wait.roomVoicesForWindow('voices', { memberPicked: true, voices: [v4] })) === '[4]');
    }
    {
        // The tray's list, against one folder of calls (every name invented).
        const support = tempDir('check-mic-split-room-');
        const dir = path.join(support, 'recordings');
        fs.mkdirSync(dir);
        const put = (name, d) => fs.writeFileSync(path.join(dir, name), JSON.stringify(d));
        const room = (stem, { member = null, solo = false, voices = [3, 4], labels = true } = {}) => ({
            version: 1, stem, own_print: false, member_label: member === null ? null : 'S1', member_by: member === null ? null : (solo ? 'solo' : 'print'),
            split: { voices: voices.map((n) => ({ voiceIndex: n, totalSeconds: 30 })), memberVoiceIndex: member, solo }, lines: {},
            ...(labels ? { labels: Object.fromEntries(voices.map((n, k) => [String(n), `S${k + 1}`])) } : {}) });
        const names = (stem, voices) => put(`voice-names-${stem}.json`, { voice_names_version: 1, stem, voices: voices.map(([n, name]) => ({ voiceIndex: n, name })) });
        const oneGuest = (stem) => put(`identity-${stem}.json`, { self: { name: 'Rowan Example' }, guests: [{ name: 'Ines Guestly' }] });
        const callVoices = (stem) => put(`voices-${stem}.json`, { stem, voices: [{ voiceIndex: 1, clipPaths: [], lines: [] }, { voiceIndex: 2, clipPaths: [], lines: [] }] });
        const A = '2026-12-01T10-00-00Z', B = '2026-12-01T11-00-00Z', B2 = '2026-12-01T12-00-00Z', C = '2026-12-01T13-00-00Z',
            C2 = '2026-12-01T14-00-00Z', D = '2026-12-01T15-00-00Z', E = '2026-12-01T16-00-00Z';
        put(`mic-split-${A}.json`, room(A));                                          // a 1:1 call, room voices, no member
        callVoices(B); oneGuest(B); put(`mic-split-${B}.json`, room(B, { member: 3 })); // one guest; room voice 4 unnamed
        callVoices(B2); oneGuest(B2); put(`mic-split-${B2}.json`, room(B2, { member: 3, solo: true, voices: [3] }));
        put(`mic-split-${C}.json`, room(C)); names(C, [[3, null], [4, null]]);        // both left unnamed
        put(`mic-split-${C2}.json`, room(C2)); names(C2, [[3, null]]);                // one still without an entry
        put(`mic-split-${D}.json`, room(D, { labels: false }));                       // the released app's shape
        callVoices(E); names(E, [[1, 'Ines Guestly'], [2, null]]); put(`mic-split-${E}.json`, room(E, { member: 3 })); // the stop window's save: call voices only
        const pending = answers.pendingVoiceNamingStems(dir);
        const has = (s) => pending.includes(s);
        console.log(`     pending: ${JSON.stringify(pending)}`);
        check('F13 room voices to name and no voices-<stem>.json (a 1:1 call) → pending', has(A), JSON.stringify(pending));
        check('F14 the one-guest rule settles the call side only: one guest, a room voice unnamed → pending; control: one guest, a solo split → not',
            has(B) && !has(B2), JSON.stringify(pending));
        check('F15 a room voice settles with an entry in voice-names, a name or null: both left unnamed → not pending; one without an entry → pending',
            !has(C) && has(C2), JSON.stringify(pending));
        check('F16 a member-picked call whose save named the call voices only → still pending (its room voice has no entry)', has(E), JSON.stringify(pending));
        const allNamed = { voices: [], prompt: false, why: 'all_named' };
        const factsD = answers.roomFacts(dir, D);
        const factsA = answers.roomFacts(dir, A);
        check('F17 the released app\'s shape (a split, no labels) → not pending, no window from the tray, no room_voices prompt; control: the same with labels → all three',
            !has(D) && !answers.hasVoicesToName(dir, D) && nd.withRoomVoices(allNamed, { roomCount: factsD.voices.length, memberPicked: factsD.memberPicked }).prompt === false
            && has(A) && answers.hasVoicesToName(dir, A) && nd.withRoomVoices(allNamed, { roomCount: factsA.voices.length, memberPicked: factsA.memberPicked }).why === 'room_voices',
            JSON.stringify({ pending, hasD: answers.hasVoicesToName(dir, D), factsD }));
        check('F18 the tray may open a room-only call (no naming data, room voices) and not a call with neither',
            answers.hasVoicesToName(dir, A) && !answers.hasVoicesToName(dir, '2026-12-01T17-00-00Z') && !answers.readNamingData(dir, A));
        // roomVoiceIndexes (the split file alone) against micVoicesForPage, on
        // E2-E5's fixtures: the same voices, in the same order.
        const pairs = [['E2', doc2(3)], ['E3', doc2(null)], ['E4', doc2(3, true, [{ voiceIndex: 3, totalSeconds: 40 }])], ['E4b', doc2(null, true, [{ voiceIndex: 3, totalSeconds: 40 }])]]
            .map(([name, d], k) => {
                const stem = `2026-12-02T1${k}-00-00Z`;
                put(`mic-split-${stem}.json`, { version: 1, stem, ...d });
                return [name, JSON.stringify(answers.roomVoiceIndexes(dir, stem)), idsOf(rules.micVoicesForPage(d, null, []))];
            });
        pairs.push(['E5', e5 ? JSON.stringify(answers.roomVoiceIndexes(e5.dir, S1)) : null, e5 ? e5.ids : 'no E5']);
        check('F19 roomVoiceIndexes gives exactly micVoicesForPage\'s voices, in the same order, on E2, E3, E4, E4b and E5\'s fixtures',
            pairs.every(([, a, b]) => a === b), JSON.stringify(pairs));
        console.log(`     ${pairs.map(([n, a, b]) => `${n} ${a}/${b}`).join('  ')}`);
        // roomSettled on E5's call, against what readMicVoices (the window's
        // list, transcript and clips read) would give: no answer, one voice
        // answered, both answered.
        if (e5) {
            const viaWindow = () => {
                const a = answers.readVoiceNamesAnswer(e5.dir, S1);
                const got = new Set((a ? a.voices : []).map((v) => v.voiceIndex));
                return answers.readMicVoices(e5.dir, S1).every((v) => got.has(v.voiceIndex));
            };
            const seen = [];
            for (const voices of [null, [[3, null]], [[3, null], [4, 'Ines Guestly']]]) {
                if (voices) fs.writeFileSync(path.join(e5.dir, `voice-names-${S1}.json`), JSON.stringify({ voice_names_version: 1, stem: S1, voices: voices.map(([n, name]) => ({ voiceIndex: n, name })) }));
                seen.push([answers.roomSettled(e5.dir, S1), viaWindow()]);
            }
            check('F20 roomSettled (the split file alone) answers as the window\'s list would on E5\'s call: none, one, both answered',
                JSON.stringify(seen) === '[[false,false],[false,false],[true,true]]', JSON.stringify(seen));
        } else check('F20 roomSettled on E5\'s call', false, 'E5 did not run');

        // The tray's window (mode 'voices') on a room-only call with no member:
        // beginNamingDataWait's tick, its calls in its order (W2 holds main.js
        // to them), on a clock that steps by its poll, until it sends or stops
        // at its cap. The poll and the cap are read from main.js as written.
        const mainText = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
        const msOf = (name) => { const m = new RegExp(`const ${name} = ([0-9 *]+);`).exec(mainText); return m ? m[1].split('*').reduce((a, b) => a * Number(b.trim()), 1) : null; };
        const POLL = msOf('VOICE_NAMING_POLL_MS');
        const CAP = msOf('VOICE_NAMING_WAIT_CAP_MS');
        const sidecar = (stem) => { try { return JSON.parse(fs.readFileSync(path.join(dir, `pipeline-${stem}.json`), 'utf8')); } catch { return null; } };
        const runWait = (stem, mode) => {
            const startedAt = 0;
            let callReadyAtMs = null;
            for (let now = 0; ; now += POLL) {
                const data = rules.namingDataForPage(answers.readNamingData(dir, stem));
                const stopMessage = data ? null : wait.stopMessageFor(sidecar(stem));
                const callReady = !!data || !!stopMessage;
                if (callReady && callReadyAtMs === null) callReadyAtMs = now;
                const ready = wait.namingReady({ mode, callReady, roomToName: answers.roomVoiceIndexes(dir, stem).length > 0,
                    micSplitOnDisk: fs.existsSync(path.join(dir, `mic-split-${stem}.json`)), callReadyAtMs, nowMs: now });
                if (ready.ready) {
                    const room = ready.capped ? [] : wait.roomVoicesForWindow(mode, answers.roomFacts(dir, stem));
                    const out = wait.windowVoices({ namingData: data, stopMessage, micVoices: room });
                    if (out && out.kind === 'voices') return { atMs: now, sent: 'identity:voices', namingData: out.namingData, micVoices: out.micVoices.map((v) => ({ voiceIndex: v.voiceIndex, heard: v.heard })) };
                    if (out) return { atMs: now, sent: 'identity:voices-stopped', message: out.message };
                    return { atMs: now, sent: null };
                }
                if (now - startedAt > CAP) return { atMs: now, sent: null, stopped: 'cap' };
            }
        };
        put(`pipeline-${A}.json`, { pipeline: 'capture', steps: { classify: { state: 'ok' }, diarize: { state: 'ok', detail: { voices_found: 1, naming_data: false } } } });
        const viaTray = runWait(A, 'voices');
        console.log(`     tray, room-only, pipeline record says one voice: ${JSON.stringify(viaTray)}`);
        check('F21 the tray\'s window on a room-only call, no member: identity:voices with an empty call list and both room voices, at the first tick',
            POLL === 3000 && viaTray.sent === 'identity:voices' && viaTray.atMs === 0 && JSON.stringify(viaTray.namingData) === '{"voices":[]}'
            && JSON.stringify(viaTray.micVoices) === '[{"voiceIndex":3,"heard":"mic"},{"voiceIndex":4,"heard":"mic"}]', JSON.stringify(viaTray));
        const F = '2026-12-01T18-00-00Z';
        put(`mic-split-${F}.json`, room(F));
        const noRecord = runWait(F, 'voices');
        console.log(`     tray, room-only, no pipeline record (no stop message): ${JSON.stringify(noRecord)}`);
        check('F22 the same call with no pipeline record (no stop message): the tray\'s window still sends identity:voices with the room voices at the first tick',
            CAP === 15 * 60 * 1000 && noRecord.sent === 'identity:voices' && noRecord.atMs === 0 && JSON.stringify(noRecord.namingData) === '{"voices":[]}'
            && JSON.stringify(noRecord.micVoices) === '[{"voiceIndex":3,"heard":"mic"},{"voiceIndex":4,"heard":"mic"}]', JSON.stringify(noRecord));
        // An older call: naming data, no mic-split file at all (processed before R2b).
        const G = '2026-12-01T19-00-00Z';
        callVoices(G);
        const older = runWait(G, 'voices');
        const olderStop = runWait(G, 'stop');
        console.log(`     tray, older call (naming data, no mic-split file): ${JSON.stringify({ atMs: older.atMs, sent: older.sent, call: older.namingData && older.namingData.voices.length, micVoices: older.micVoices })}`);
        console.log(`     control, the stop window on that call: ${JSON.stringify({ atMs: olderStop.atMs, sent: olderStop.sent, micVoices: olderStop.micVoices })}`);
        check('F23 an older call with naming data and no mic-split file, from the tray → identity:voices at the first tick, not after 30 s; control: the stop window waits its 30 s',
            older.sent === 'identity:voices' && older.atMs === 0 && older.namingData.voices.length === 2 && older.micVoices.length === 0
            && olderStop.sent === 'identity:voices' && olderStop.atMs === 30000, JSON.stringify({ older, olderStop }));

        // SAA-416: what the tray's item says, from voicesToName through
        // tray-menu.js voiceNamingLabel, as main.js renderTray makes it (W6).
        const trayMenu = require('./tray-menu.js');
        const fourCallVoices = (stem) => put(`voices-${stem}.json`, { stem, voices: [1, 2, 3, 4].map((n) => ({ voiceIndex: n, clipPaths: [], lines: [] })) });
        const S1209 = '2026-12-03T13-37-48Z', RO = '2026-12-03T10-00-00Z', BOTH = '2026-12-03T11-00-00Z', CO = '2026-12-03T12-00-00Z',
            ALL = '2026-12-03T14-00-00Z', NL = '2026-12-03T15-00-00Z';
        // A 12-09-like shape: four call voices, named; the mic's voices 5 and 6,
        // 6 the member picked by the print; room voice 5 has no entry.
        fourCallVoices(S1209); names(S1209, [[1, 'Ines Guestly'], [2, 'Tomas Sample'], [3, null], [4, null]]);
        put(`mic-split-${S1209}.json`, room(S1209, { member: 6, voices: [5, 6] }));
        put(`mic-split-${RO}.json`, room(RO));                                          // room only: no naming data, no member
        callVoices(BOTH); put(`mic-split-${BOTH}.json`, room(BOTH, { member: 3 }));      // call voices and room voice 4 to name
        callVoices(CO);                                                                 // call only: no mic-split file
        callVoices(ALL); put(`mic-split-${ALL}.json`, room(ALL, { member: 3 })); names(ALL, [[1, 'Ines Guestly'], [2, null], [4, null]]);
        callVoices(NL); put(`mic-split-${NL}.json`, room(NL, { labels: false }));      // the released app's split, no labels
        const pending2 = answers.pendingVoiceNamingStems(dir);
        const left = (stem) => answers.voicesToName(dir, stem);
        const label = (stem, when = '9:00 AM') => trayMenu.voiceNamingLabel(left(stem), when);
        // The label before SAA-416 (main.js at fd07023), for the controls.
        const before416 = (stem, when = '9:00 AM') => { const d = answers.readNamingData(dir, stem); const count = d && Array.isArray(d.voices) ? d.voices.length : 0; return `Name ${count} voice${count === 1 ? '' : 's'}… — ${when}`; };
        for (const [n, s] of [['12-09-like', S1209], ['room only', RO], ['both', BOTH], ['call only', CO], ['all answered', ALL], ['no labels', NL], ['no labels, room only (D)', D]]) {
            console.log(`     ${n}: ${JSON.stringify(left(s))} pending=${pending2.includes(s)} label=${JSON.stringify(label(s))} before=${JSON.stringify(before416(s))}`);
        }
        check('F24 a 12-09-like shape (call voices named, member picked by print, room voice 5 unanswered) → pending, "Name 1 room voice… — 8:37 AM" (before: "Name 4 voices…")',
            pending2.includes(S1209) && JSON.stringify(left(S1209)) === '{"callPending":false,"call":0,"room":1}'
            && label(S1209, '8:37 AM') === 'Name 1 room voice… — 8:37 AM' && before416(S1209, '8:37 AM') === 'Name 4 voices… — 8:37 AM',
            JSON.stringify({ left: left(S1209), label: label(S1209, '8:37 AM') }));
        check('F25 room only (a 1:1 call, no naming data, no member) → "Name 2 room voices… — 9:00 AM" (before: "Name 0 voices…")',
            pending2.includes(RO) && JSON.stringify(left(RO)) === '{"callPending":false,"call":0,"room":2}' && label(RO) === 'Name 2 room voices… — 9:00 AM',
            JSON.stringify({ left: left(RO), label: label(RO) }));
        check('F26 both: two call voices unanswered and room voice 4 → "Name 2 voices + 1 room voice… — 9:00 AM"',
            pending2.includes(BOTH) && JSON.stringify(left(BOTH)) === '{"callPending":true,"call":2,"room":1}' && label(BOTH) === 'Name 2 voices + 1 room voice… — 9:00 AM',
            JSON.stringify({ left: left(BOTH), label: label(BOTH) }));
        check('F27 control, call only (no mic-split file): "Name 2 voices… — 9:00 AM", the same string as before SAA-416',
            pending2.includes(CO) && JSON.stringify(left(CO)) === '{"callPending":true,"call":2,"room":0}' && label(CO) === 'Name 2 voices… — 9:00 AM' && label(CO) === before416(CO),
            JSON.stringify({ left: left(CO), label: label(CO), before: before416(CO) }));
        check('F28 control, all answered (call voices and room voice 4 have entries) → nothing left, not pending',
            !pending2.includes(ALL) && JSON.stringify(left(ALL)) === '{"callPending":false,"call":0,"room":0}', JSON.stringify({ left: left(ALL), pending: pending2 }));
        check('F29 control, a split without labels (0.1.202612062241): its room voices are not counted; with call voices "Name 2 voices… — 9:00 AM" as before, room only (D) nothing and not pending',
            pending2.includes(NL) && JSON.stringify(left(NL)) === '{"callPending":true,"call":2,"room":0}' && label(NL) === before416(NL)
            && !pending2.includes(D) && JSON.stringify(left(D)) === '{"callPending":false,"call":0,"room":0}',
            JSON.stringify({ NL: left(NL), D: left(D) }));
        const grid = [[{ call: 1, room: 1 }, 'Name 1 voice + 1 room voice… — T'], [{ call: 3, room: 2 }, 'Name 3 voices + 2 room voices… — T'],
            [{ call: 1, room: 0 }, 'Name 1 voice… — T'], [{ call: 0, room: 1 }, 'Name 1 room voice… — T'], [{ call: 0, room: 0 }, 'Name 0 voices… — T']];
        const wrongWords = grid.map(([l, want]) => [want, trayMenu.voiceNamingLabel(l, 'T')]).filter(([want, got]) => want !== got);
        check('F30 the wording, one and more of each: "1 voice", "3 voices", "1 room voice", "2 room voices"; nothing counted reads "Name 0 voices…" as before',
            wrongWords.length === 0, JSON.stringify(wrongWords));
    }
    {
        // main.js's wiring: each function, as written there.
        const main = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
        const bodyOf = (name) => { const m = new RegExp(`\\nfunction ${name}\\([^)]*\\) \\{\\n[\\s\\S]*?\\n\\}\\n`).exec(main); return m ? m[0] : ''; };
        const flow = bodyOf('flowPoll');
        check('W1 flowPoll: naming is in only through namingReady, with mic-split-<stem>.json and the time the call side was first ready',
            /const ready = namingReady\(\{ mode: 'stop', callReady, micSplitOnDisk: fs\.existsSync\(path\.join\(OUTDIR, `mic-split-\$\{stem\}\.json`\)\),\s*callReadyAtMs: entry\.callReadyAtMs, nowMs: Date\.now\(\) \}\);\s*if \(!ready\.ready\) continue;/.test(flow)
            && /flowStep\(\{ type: 'naming', token: w\.token \}\);/.test(flow) && (flow.match(/type: 'naming'/g) || []).length === 1, flow.slice(0, 200));
        const wait2 = bodyOf('beginNamingDataWait');
        check('W2 beginNamingDataWait: namingReady with the window\'s mode and its room voices to name, the room voices by its mode, windowVoices decides what is sent; never only `if (data)`',
            /namingReady\(\{ mode: identityWindow\.mode, callReady, roomToName: roomVoiceIndexes\(OUTDIR, capture\.stem\)\.length > 0,\s*micSplitOnDisk: fs\.existsSync\(path\.join\(OUTDIR, `mic-split-\$\{capture\.stem\}\.json`\)\), callReadyAtMs, nowMs: Date\.now\(\) \}\);/.test(wait2)
            && wait2.includes('const facts = ready.capped ? null : roomFacts(OUTDIR, capture.stem);')
            && wait2.includes('const room = facts ? roomVoicesForWindow(identityWindow.mode, facts) : [];')
            && wait2.includes('windowVoices({ namingData: data, stopMessage, micVoices: room })') && !wait2.includes('if (data) {')
            // R4: "This is me" is offered with the room's voices only when roomFacts says so.
            && /send\('identity:voices', \{ namingData: out\.namingData, diarize: readDiarizeVoices\(capture\.stem\), micVoices: out\.micVoices,\s*meOffered: !!facts && facts\.meOffered === true && out\.micVoices\.length > 0 \}\)/.test(wait2), wait2.slice(0, 200));
        const decide = bodyOf('decideForCapture');
        check('W3 decideForCapture: withRoomVoices from roomFacts (none when the wait ran out), before the decision is kept and logged',
            decide.includes('namingDecision.withRoomVoices(decision, { roomCount: room.voices.length, memberPicked: room.memberPicked })')
            && decide.indexOf('withRoomVoices') < decide.indexOf('entry.decision = decision') && decide.includes('entry.micSplitCapped ?'), decide.slice(0, 200));
        // Only the stop window waits for the mic split (namingReady's mode), so
        // the stop flow's window must be the one with mode 'stop', and no other.
        const showStop = bodyOf('showStopWindow');
        const reopenModes = [...main.matchAll(/showReopenedIdentityWindow\(win, capture, '([a-z]+)'/g)].map((m) => m[1]);
        check('W5 the stop flow\'s window is opened with mode \'stop\' (showStopWindow), the reopened ones with correct, later and voices, and nothing sets identityWindow.mode after',
            /identityWindow = \{ win, capture, mode: 'stop', /.test(showStop) && (main.match(/identityWindow = \{[^}]*mode: 'stop'/g) || []).length === 1
            && JSON.stringify(reopenModes) === '["correct","later","voices"]' && !/identityWindow\.mode = /.test(main),
            JSON.stringify({ stop: /mode: 'stop'/.test(showStop), reopenModes }));
        const reopen = bodyOf('reopenVoiceNaming');
        check('W4 reopenVoiceNaming: refused only with neither naming data nor room voices (hasVoicesToName)',
            reopen.includes('if (!hasVoicesToName(OUTDIR, stem)) {') && !reopen.includes('if (!readNamingData(OUTDIR, stem))'), reopen.slice(0, 200));
        // SAA-416: the tray's item is labelled from voicesToName, and opens the
        // window as before.
        const tray = bodyOf('renderTray');
        const naming = (/\} else if \(item === 'voice-naming'\) \{[\s\S]*?\n        \} else if/.exec(tray) || [''])[0];
        check('W6 renderTray: each pending item is labelled trayMenu.voiceNamingLabel(voicesToName(OUTDIR, stem), stemRelativeTime(stem)) and opens reopenVoiceNaming(stem); the old call-only count is gone',
            naming.includes('label: trayMenu.voiceNamingLabel(voicesToName(OUTDIR, stem), stemRelativeTime(stem)),')
            && naming.includes('click: () => reopenVoiceNaming(stem),') && !/Name \$\{count\} voice/.test(main)
            && /\bvoicesToName,[\s\S]{0,200}\} = require\('\.\/identity-answer\.js'\);/.test(main), naming.slice(0, 300));
    }

    // ---- G. "This is me" (R4) ---------------------------------------------
    {
        // Call voices 1 and 2; mic voices S1 → 3, S2 → 4, S3 → 5, no print, so
        // no member. Mic lines (transcript index: shares):
        //   1 [10,20]  S1 60%, S2 40%   no member: unmarked; S1 the member: >50% → 3
        //   2 [30,40]  S2 100%          4 either way
        //   3 [50,60]  S1 100%          3 either way (another voice, then the member)
        //   4 [70,80]  S1 15%, S3 85%   5 either way (the member at 20% or less)
        //   5 [90,100] S1 30%, S3 70%   unmarked either way
        const f = vpFolder();
        const T = S2;
        f.write(`transcript-${T}.json`, { engine: 'parakeet', model: 'check-model', content: { words: 6 },
            segments: [them(0, 5), me(10, 20), me(30, 40), me(50, 60), me(70, 80), me(90, 100)] });
        f.write(`diarize-${T}.json`, { model: 'm', modelRevision: 'r', error: null, segments: [{ start: 0, end: 5, voiceIndex: 1 }],
            voices: [{ voiceIndex: 1, sourceLabel: 'S1', totalSeconds: 30, clipRanges: [] }, { voiceIndex: 2, sourceLabel: 'S2', totalSeconds: 20, clipRanges: [] }] });
        f.write(`mic-diarize-${T}.json`, mic([kept('S1', 40, CLUSTER), kept('S2', 30, HOST), kept('S3', 25, [1, 0])],
            [seg('S1', 10, 16), seg('S2', 16, 20), seg('S2', 30, 40), seg('S1', 50, 60), seg('S1', 70, 71.5), seg('S3', 71.5, 80), seg('S1', 90, 93), seg('S3', 93, 100)]));
        f.write(`manifest-${T}.json`, { recording_id: 'ABCDEF01-2345-4678-89AB-CDEF01234568', started_at: '2026-10-31T11:00:00.000Z', tracks: [], permissions: {}, trigger_app: null });
        f.write(`pipeline-${T}.json`, { steps: { classify: { detail: { classification: { verdict: 'both_present', concern: false, reason: 'check', excludedLabels: [], tracks: {}, thresholds: {} } } } } });
        f.write(`identity-${T}.json`, { identity_version: 2, self: { name: 'Rowan Example' }, guests: [{ name: 'Ines Guestly' }], scope: 'work' });
        const file = path.join(f.outdir, `mic-split-${T}.json`);
        const readFile = () => JSON.parse(fs.readFileSync(file, 'utf8'));
        const first = ms.writeMicSplitFor({ outdir: f.outdir, stem: T, self: null });
        const before = readFile();
        const p1 = payloadMod.buildCapturePayload(f.outdir, T);
        const r = ms.setMemberFor({ outdir: f.outdir, stem: T, voiceIndex: 3 });
        const after = readFile();
        const p2 = payloadMod.buildCapturePayload(f.outdir, T);
        console.log(`     G before ${JSON.stringify({ member: before.split.memberVoiceIndex, member_by: before.member_by, lines: before.lines })}`);
        console.log(`     G after  ${JSON.stringify({ set: r.set, reason: r.reason, member: after.split.memberVoiceIndex, member_by: after.member_by, member_label: after.member_label, solo: after.split.solo, lines: after.lines })}`);
        check('G1 "This is me" on voice 3 makes the split again: the same voices and seconds, voice 3 the member (this_is_me, not solo), and the lines by the >50% rule (line 1 unmarked → 3; 2, 3 and 4 kept; 5 unmarked)',
            first.sent && before.split.memberVoiceIndex === null && JSON.stringify(before.lines) === '{"2":4,"3":3,"4":5}'
            && r.set && after.split.memberVoiceIndex === 3 && after.member_by === 'this_is_me' && after.member_label === 'S1' && after.split.solo === false
            && JSON.stringify(after.split.voices) === JSON.stringify(before.split.voices) && JSON.stringify(after.labels) === JSON.stringify(before.labels)
            && JSON.stringify(after.lines) === '{"1":3,"2":4,"3":3,"4":5}' && after.own_print === before.own_print && (fs.statSync(file).mode & 0o777) === 0o600,
            JSON.stringify({ r: { set: r.set, reason: r.reason }, before, after }));
        const strip = (p) => p.segments.map((s) => [s.track, s.startMs, s.endMs, s.text]);
        const meVoices = (p) => p.segments.filter((s) => s.track === 'me').map((s) => s.voiceIndex ?? null);
        console.log(`     G payloads ${JSON.stringify({ first: { micSplit: p1.micSplit, me: meVoices(p1) }, repeat: { micSplit: p2.micSplit, me: meVoices(p2) } })}`);
        check('G2 the repeat\'s payload matches the first but for the member: the same mic voices and seconds, not solo, the same segments (track, times, text) and excluded tracks, the same call voices; its mic lines are the file\'s',
            !!p1.micSplit && !!p2.micSplit && p1.micSplit.memberVoiceIndex === null && p2.micSplit.memberVoiceIndex === 3
            && JSON.stringify(p1.micSplit.voices) === JSON.stringify(p2.micSplit.voices) && p1.micSplit.solo === false && p2.micSplit.solo === false
            && JSON.stringify(strip(p1)) === JSON.stringify(strip(p2)) && JSON.stringify(p1.classification.excludedLabels) === JSON.stringify(p2.classification.excludedLabels)
            && JSON.stringify(p1.voices) === JSON.stringify(p2.voices) && JSON.stringify(meVoices(p2)) === '[3,4,3,5,null]',
            JSON.stringify({ p1: p1.micSplit, p2: p2.micSplit, me: meVoices(p2) }));
    }
    {
        const counted = (f) => { const s = f.vp.load().self; return s ? s.count : 0; };
        const f = withPrint();
        callFiles(f, S2, { solo: false, ownPrint: true, memberLabel: 'S1', memberBy: 'this_is_me' });
        const n0 = counted(f);
        const r = f.vp.ingestHostPrint(S2);
        const n1 = counted(f);
        const c = withPrint();
        callFiles(c, S2, { solo: false, ownPrint: true, memberLabel: 'S1', memberBy: 'print' });
        const c0 = counted(c);
        const rc = c.vp.ingestHostPrint(S2);
        const c1 = counted(c);
        console.log(`     G3 this_is_me: ${r} ${n0}→${n1}; control print: ${rc} ${c0}→${c1}`);
        check('G3 a member set by "This is me" adds nothing to the own print (control: the same file picked by the print adds one)',
            r === 'skipped_no_member' && n1 === n0 && rc === 'ingested_mic_cluster' && c1 === c0 + 1, JSON.stringify({ r, n0, n1, rc, c0, c1 }));
    }
}

// The capture pipeline's one-voice message, as stopMessageFor gives it.
function stopMessageForOneVoice() {
    return require('./voice-naming-wait.js').stopMessageFor({ pipeline: 'capture', steps: { classify: { state: 'ok' }, diarize: { state: 'ok', detail: { voices_found: 1 } } } });
}

main();
