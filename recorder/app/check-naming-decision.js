#!/usr/bin/env node
// Who each voice is before anyone is asked (SAA-260 step 5): naming-decision.js,
// run on made-up rankings. Every person here is invented. The shapes are the
// ones the 11-30 score log showed: two sisters who sound alike, one invited and
// one not; two sound-alikes both invited; someone speaking who was not invited;
// a call off the calendar where the top match is one of a sound-alike pair.
//
//   node check-naming-decision.js
//
// Cases 31-36 write the decision lines (logDecision) to a real voice-prints.js
// store in a temporary folder, with a stand-in for safeStorage.
//
// The module is required inside main(), so on code without it every case is
// reported as a FAIL.

const fs = require('fs');
const os = require('os');
const path = require('path');

let failures = 0;
function check(name, ok, detail = '') {
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok || !detail ? '' : `\n     ${detail}`}`);
    if (!ok) failures++;
}

// Invented people, by id.
const NELL = 'aaaaaaa1-0000-4000-8000-000000000001';   // invited sister
const MARA = 'aaaaaaa2-0000-4000-8000-000000000002';   // her sister, not invited
const OREN = 'aaaaaaa3-0000-4000-8000-000000000003';   // invited
const PIA = 'aaaaaaa4-0000-4000-8000-000000000004';    // invited
const QUIN = 'aaaaaaa5-0000-4000-8000-000000000005';   // invited, no print
const RUE = 'aaaaaaa6-0000-4000-8000-000000000006';    // invited, no print
const NAMES = { [QUIN]: 'Quin Lowell', [RUE]: 'Rue Halloran', [NELL]: 'Nell Ardent', [OREN]: 'Oren Vasque', [PIA]: 'Pia Marlow' };

const r = (...pairs) => pairs.map(([id, score]) => ({ id, score }));
const voice = (voiceIndex, ranking) => ({ voiceIndex, ranking });
const calendarOf = (ids, { unnamedCount = 0, named = ids } = {}) => ({
    inviteePersonIds: ids,
    inviteePeople: named.filter((id) => NAMES[id]).map((id) => ({ personId: id, name: NAMES[id] })),
    unnamedCount,
});
const PRINTS = [NELL, MARA, OREN, PIA];
const base = { printsOn: true, printIds: PRINTS, soundAlike: new Set(), scope: 'work' };
const one = (d, i = 0) => d.voices[i];
const show = (d) => JSON.stringify(d);

function main() {
    let nd = null;
    let why = '';
    try {
        nd = require('./naming-decision.js');
    } catch (err) {
        why = `module not present (${err.code || err.name})`;
    }
    const cases = [];
    const add = (name, fn) => cases.push([name, fn]);

    // --- rule 1: calendar calls ------------------------------------------------
    add('1. calendar: the best invitee clears 0.70 and leads the next invitee by 0.10: named, why calendar', () => {
        const d = nd.decideNaming({ ...base, calendar: calendarOf([NELL, OREN]), voices: [voice(1, r([NELL, 0.86], [OREN, 0.31]))] });
        return [one(d).outcome === 'named' && one(d).personId === NELL && one(d).why === 'calendar' && one(d).score === 0.86, show(d)];
    });
    add('2. calendar: two invited sound-alikes 0.80 and 0.75 (lead 0.05): suggested, why calendar_margin, never named', () => {
        const d = nd.decideNaming({ ...base, calendar: calendarOf([NELL, PIA]), voices: [voice(1, r([NELL, 0.80], [PIA, 0.75]))] });
        return [one(d).outcome === 'suggested' && one(d).personId === NELL && one(d).why === 'calendar_margin', show(d)];
    });
    add('3. control: a lead of exactly 0.10 (0.75 over 0.65) is enough: named', () => {
        const d = nd.decideNaming({ ...base, calendar: calendarOf([NELL, PIA]), voices: [voice(1, r([NELL, 0.75], [PIA, 0.65]))] });
        return [one(d).outcome === 'named' && one(d).personId === NELL, show(d)];
    });
    add('4. calendar: the sister not invited (0.80) scores above the invited sister (0.72): suggested (the uninvited sister), why uninvited_higher, never named', () => {
        const d = nd.decideNaming({ ...base, calendar: calendarOf([NELL]), voices: [voice(1, r([MARA, 0.80], [NELL, 0.72]))] });
        return [one(d).outcome === 'suggested' && one(d).personId === MARA && one(d).why === 'uninvited_higher', show(d)];
    });
    add('5. control: the invited sister (0.76) above the sister not invited (0.75), no second invitee: named the invited sister', () => {
        const d = nd.decideNaming({ ...base, calendar: calendarOf([NELL]), voices: [voice(1, r([NELL, 0.76], [MARA, 0.75]))] });
        return [one(d).outcome === 'named' && one(d).personId === NELL && one(d).why === 'calendar', show(d)];
    });
    add('6. calendar: someone not invited at 0.85, the best invitee at 0.30: suggested (the one not invited), why uninvited', () => {
        const d = nd.decideNaming({ ...base, calendar: calendarOf([OREN]), voices: [voice(1, r([MARA, 0.85], [OREN, 0.30]))] });
        return [one(d).outcome === 'suggested' && one(d).personId === MARA && one(d).why === 'uninvited', show(d)];
    });
    add('7. calendar: the best invitee at 0.6999, nobody higher: unnamed, why below_cutoff; control: at 0.70 exactly, named', () => {
        const below = nd.decideNaming({ ...base, calendar: calendarOf([NELL]), voices: [voice(1, r([NELL, 0.6999]))] });
        const at = nd.decideNaming({ ...base, calendar: calendarOf([NELL]), voices: [voice(1, r([NELL, 0.70]))] });
        return [one(below).outcome === 'unnamed' && one(below).why === 'below_cutoff' && one(at).outcome === 'named', show({ below, at })];
    });
    add('8. calendar: someone not invited above every invitee but below 0.70: unnamed, not suggested', () => {
        const d = nd.decideNaming({ ...base, calendar: calendarOf([OREN]), voices: [voice(1, r([MARA, 0.66], [OREN, 0.20]))] });
        return [one(d).outcome === 'unnamed' && one(d).why === 'below_cutoff', show(d)];
    });

    // --- rule 2: off the calendar ------------------------------------------------
    add('9. off the calendar: 0.86 with a lead of 0.50, not in a sound-alike pair: named, why off_calendar', () => {
        const d = nd.decideNaming({ ...base, voices: [voice(1, r([OREN, 0.86], [PIA, 0.36]))] });
        return [one(d).outcome === 'named' && one(d).personId === OREN && one(d).why === 'off_calendar', show(d)];
    });
    add('10. off the calendar: the same scores with the top match in a sound-alike pair: suggested, why sound_alike', () => {
        const d = nd.decideNaming({ ...base, soundAlike: new Set([OREN, PIA]), voices: [voice(1, r([OREN, 0.86], [PIA, 0.36]))] });
        return [one(d).outcome === 'suggested' && one(d).personId === OREN && one(d).why === 'sound_alike', show(d)];
    });
    add('11. off the calendar: a lead of 0.05: suggested, why margin; with no runner-up: named', () => {
        const near = nd.decideNaming({ ...base, voices: [voice(1, r([OREN, 0.80], [PIA, 0.75]))] });
        const alone = nd.decideNaming({ ...base, voices: [voice(1, r([OREN, 0.80]))] });
        return [one(near).why === 'margin' && one(near).outcome === 'suggested' && one(alone).outcome === 'named', show({ near, alone })];
    });
    add('12. off the calendar: 0.69: unnamed, why below_cutoff; no prints at all: unnamed, why no_prints', () => {
        const low = nd.decideNaming({ ...base, voices: [voice(1, r([OREN, 0.69]))] });
        const none = nd.decideNaming({ ...base, voices: [voice(1, [])] });
        return [one(low).why === 'below_cutoff' && one(none).why === 'no_prints' && one(none).outcome === 'unnamed', show({ low, none })];
    });

    // --- rule 4: one person on two voices ------------------------------------------
    add('13. one person best on two voices, both clearing everything: both suggested, why same_person_twice', () => {
        const d = nd.decideNaming({ ...base, calendar: calendarOf([NELL, OREN]), voices: [voice(1, r([NELL, 0.89], [OREN, 0.2])), voice(2, r([NELL, 0.84], [OREN, 0.3]))] });
        return [d.voices.every((v) => v.outcome === 'suggested' && v.personId === NELL && v.why === 'same_person_twice') && d.prompt, show(d)];
    });
    add('14. control: two different people on two voices: both named, and no prompt', () => {
        const d = nd.decideNaming({ ...base, calendar: calendarOf([NELL, OREN]), voices: [voice(1, r([NELL, 0.89], [OREN, 0.2])), voice(2, r([OREN, 0.84], [NELL, 0.3]))] });
        return [d.voices.every((v) => v.outcome === 'named') && !d.prompt && d.why === 'all_named', show(d)];
    });

    // --- rule 5: the pre-fill ---------------------------------------------------------
    const prefillCall = (ids, voices, opts) => nd.decideNaming({ ...base, calendar: calendarOf(ids, opts), voices });
    add('15. pre-fill: one voice left unnamed, one invitee with no print: that invitee is suggested on it, why prefill, no score', () => {
        const d = prefillCall([NELL, QUIN], [voice(1, r([NELL, 0.88])), voice(2, r([NELL, 0.22]))]);
        const v2 = d.voices.find((v) => v.voiceIndex === 2);
        return [v2.outcome === 'suggested' && v2.personId === QUIN && v2.why === 'prefill' && v2.score === null && d.voices[0].outcome === 'named', show(d)];
    });
    add('16. no pre-fill with two voices left unnamed', () => {
        const d = prefillCall([NELL, QUIN], [voice(1, r([NELL, 0.88])), voice(2, r([NELL, 0.22])), voice(3, r([NELL, 0.10]))]);
        return [d.voices.filter((v) => v.why === 'prefill').length === 0, show(d)];
    });
    add('17. no pre-fill with two invitees with no print (two people)', () => {
        const d = prefillCall([NELL, QUIN, RUE], [voice(1, r([NELL, 0.88])), voice(2, r([NELL, 0.22]))]);
        return [d.voices.filter((v) => v.why === 'prefill').length === 0, show(d)];
    });
    add('18. no pre-fill with one invitee with no print and one known only by address', () => {
        const d = prefillCall([NELL, QUIN], [voice(1, r([NELL, 0.88])), voice(2, r([NELL, 0.22]))], { unnamedCount: 1 });
        return [d.voices.filter((v) => v.why === 'prefill').length === 0, show(d)];
    });
    add('19. no pre-fill when the one invitee with no print has no name (an id, no person name)', () => {
        const d = prefillCall([NELL, QUIN], [voice(1, r([NELL, 0.88])), voice(2, r([NELL, 0.22]))], { named: [NELL] });
        return [d.voices.filter((v) => v.why === 'prefill').length === 0, show(d)];
    });
    add('20. no pre-fill off the calendar, and none with prints off', () => {
        const off = nd.decideNaming({ ...base, voices: [voice(1, r([NELL, 0.22]))] });
        const printsOff = nd.decideNaming({ ...base, printsOn: false, calendar: calendarOf([QUIN]), voices: [voice(1, [])] });
        return [off.voices[0].why !== 'prefill' && printsOff.voices[0].why === 'prints_off', show({ off, printsOff })];
    });
    add('21. control: invitees with prints are not counted: three invitees, two printed, one not, one voice left: pre-filled', () => {
        const d = prefillCall([NELL, OREN, QUIN], [voice(1, r([NELL, 0.88])), voice(2, r([OREN, 0.81])), voice(3, r([NELL, 0.20]))]);
        const v3 = d.voices.find((v) => v.voiceIndex === 3);
        return [v3.why === 'prefill' && v3.personId === QUIN, show(d)];
    });

    // --- when a prompt is needed --------------------------------------------------------
    add('22. every voice named but the scope unknown: a prompt, why scope_unknown', () => {
        const d = nd.decideNaming({ ...base, scope: null, calendar: calendarOf([NELL]), voices: [voice(1, r([NELL, 0.9]))] });
        return [d.prompt && d.why === 'scope_unknown' && d.voices[0].outcome === 'named', show(d)];
    });
    add('23. a suggestion left: a prompt, why voices_left; no voices: a prompt, why no_voices', () => {
        const left = nd.decideNaming({ ...base, voices: [voice(1, r([OREN, 0.80], [PIA, 0.75]))] });
        const none = nd.decideNaming({ ...base, voices: [] });
        return [left.prompt && left.why === 'voices_left' && none.prompt && none.why === 'no_voices', show({ left, none })];
    });
    add('24. prints off: every voice unnamed (why prints_off) whatever it was given, and a prompt as before this step', () => {
        const d = nd.decideNaming({ ...base, printsOn: false, calendar: calendarOf([NELL]), voices: [voice(1, r([NELL, 0.95])), voice(2, r([OREN, 0.9]))] });
        return [d.voices.every((v) => v.outcome === 'unnamed' && v.why === 'prints_off' && v.personId === null) && d.prompt && d.why === 'prints_off', show(d)];
    });

    // --- the sound-alike pairs from the score log ---------------------------------------
    const T0 = '2026-11-20T10:00:00.000Z';
    const T1 = '2026-11-25T10:00:00.000Z';
    const NOW = '2026-11-30T10:00:00.000Z';
    const m = (stem, v, best, runnerUp) => ({ kind: 'match', at: T0, stem, voice: v, best, runnerUp });
    const c = (stem, v, personId, at = T0) => ({ kind: 'confirmed', at, stem, voice: v, personId });
    add('25. a voice confirmed as one sister whose match had the other at 0.73: both are in a pair', () => {
        const s = nd.soundAlikePeople([m('s1', 1, { id: MARA, score: 0.73 }, { id: NELL, score: 0.71 }), c('s1', 1, NELL)], NOW);
        return [s.has(NELL) && s.has(MARA) && s.size === 2, JSON.stringify([...s])];
    });
    add('26. a correction: best another person at 0.70 or more, confirmed as someone else: a pair (as runner-up below 0.70 it would not be)', () => {
        const corr = nd.soundAlikePeople([m('s2', 1, { id: OREN, score: 0.70 }, null), c('s2', 1, PIA)], NOW);
        const low = nd.soundAlikePeople([m('s3', 1, { id: PIA, score: 0.9 }, { id: OREN, score: 0.69 }), c('s3', 1, PIA)], NOW);
        return [corr.has(OREN) && corr.has(PIA) && low.size === 0, JSON.stringify({ corr: [...corr], low: [...low] })];
    });
    add('27. control: a confirmation at or after the decision\'s time, a "them" track line, and a voice with no match line make no pair', () => {
        const lines = [
            m('s4', 1, { id: MARA, score: 0.8 }, null), c('s4', 1, NELL, NOW),
            m('s5', 1, { id: MARA, score: 0.8 }, null), { kind: 'confirmed', at: T0, stem: 's5', voice: 'them', personId: NELL },
            c('s6', 1, NELL),
        ];
        const s = nd.soundAlikePeople(lines, NOW);
        const earlier = nd.soundAlikePeople([m('s4', 1, { id: MARA, score: 0.8 }, null), c('s4', 1, NELL, T1)], NOW);
        return [s.size === 0 && earlier.size === 2, JSON.stringify({ s: [...s], earlier: [...earlier] })];
    });

    // --- ids and numbers only -------------------------------------------------------------
    add('28. the decision holds ids, numbers and fixed words only: no invitee name, though the input had them', () => {
        const d = nd.decideNaming({ ...base, calendar: calendarOf([NELL, QUIN]), voices: [voice(1, r([NELL, 0.88])), voice(2, r([NELL, 0.22]))] });
        const text = JSON.stringify(d);
        return [!Object.values(NAMES).some((n) => text.includes(n)), text];
    });
    add('29. control: the same scan finds a name planted in a copy', () => {
        const d = nd.decideNaming({ ...base, voices: [voice(1, r([OREN, 0.86]))] });
        const text = JSON.stringify({ ...d, planted: NAMES[OREN] });
        return [Object.values(NAMES).some((n) => text.includes(n)), ''];
    });
    add('30. the provisional limits are 0.70, 0.10 and 0.70', () =>
        [nd.CUTOFF === 0.70 && nd.MARGIN === 0.10 && nd.SOUND_ALIKE === 0.70, JSON.stringify([nd.CUTOFF, nd.MARGIN, nd.SOUND_ALIKE])]);

    // --- the decision lines in the score log (logDecision) ------------------------------
    // A real voice-prints.js store in a temporary folder, with a stand-in for
    // safeStorage.
    const prints = require('./voice-prints.js');
    const KEY = Buffer.from('stand-in key for the check only');
    const xor = (buf) => Buffer.from(buf.map((b, i) => b ^ KEY[i % KEY.length]));
    const encrypt = (s) => Buffer.from(xor(Buffer.from(s, 'utf8')).toString('base64'), 'ascii');
    const decrypt = (b) => xor(Buffer.from(b.toString('ascii'), 'base64')).toString('utf8');
    const STEM = '2026-11-30T15-00-40Z';
    const AT = new Date('2026-11-30T15:05:00.000Z');
    const newStore = (on) => {
        const support = fs.mkdtempSync(path.join(os.tmpdir(), 'check-naming-decision-'));
        const outdir = path.join(support, 'recordings');
        fs.mkdirSync(outdir);
        const vp = prints.createVoicePrints({ supportDir: support, outdir, encrypt, decrypt });
        if (on) vp.enable(prints.STATEMENT_VERSION);
        return vp;
    };
    const decided = () => nd.decideNaming({ ...base, calendar: calendarOf([NELL, QUIN]), voices: [voice(1, r([NELL, 0.88], [MARA, 0.4])), voice(2, r([NELL, 0.22]))] });
    add('31. prints on: one decision line per voice, holding the outcome, why, person id and score, and nothing else', () => {
        const vp = newStore(true);
        const res = nd.logDecision(vp, STEM, decided(), () => AT);
        const ls = vp.readScoreLines().filter((l) => l.kind === 'decision');
        const keys = ls.map((l) => Object.keys(l).sort().join(','));
        const want = [
            { kind: 'decision', at: AT.toISOString(), stem: STEM, voice: 1, outcome: 'named', why: 'calendar', personId: NELL, score: 0.88 },
            { kind: 'decision', at: AT.toISOString(), stem: STEM, voice: 2, outcome: 'suggested', why: 'prefill', personId: QUIN, score: null },
        ];
        return [res.lines === 2 && JSON.stringify(ls) === JSON.stringify(want)
            && keys.every((k) => k === 'at,kind,outcome,personId,score,stem,voice,why'), JSON.stringify({ res, ls })];
    });
    add('32. the score log holds no name, though the decision\'s input had the invitees\' names', () => {
        const vp = newStore(true);
        nd.logDecision(vp, STEM, decided(), () => AT);
        const text = fs.readFileSync(vp.scoresPath, 'utf8');
        return [!Object.values(NAMES).some((n) => text.includes(n)), text];
    });
    add('33. control: the same scan finds a name planted in a copy of that log', () => {
        const vp = newStore(true);
        nd.logDecision(vp, STEM, decided(), () => AT);
        const planted = `${fs.readFileSync(vp.scoresPath, 'utf8')}${JSON.stringify({ planted: NAMES[QUIN] })}\n`;
        return [Object.values(NAMES).some((n) => planted.includes(n)), ''];
    });
    add('34. prints off: nothing is written, and the voice-prints folder is not made', () => {
        const vp = newStore(false);
        const res = nd.logDecision(vp, STEM, decided(), () => AT);
        return [res.skipped === 'off' && !fs.existsSync(vp.dir), JSON.stringify(res)];
    });
    add('35. control: the same store turned on writes the lines', () => {
        const vp = newStore(false);
        vp.enable(prints.STATEMENT_VERSION);
        const res = nd.logDecision(vp, STEM, decided(), () => AT);
        return [res.lines === 2 && vp.readScoreLines().filter((l) => l.kind === 'decision').length === 2, JSON.stringify(res)];
    });
    add('36. decision lines change no sound-alike pair, and go with the recording when it is deleted from the trash', () => {
        const vp = newStore(true);
        const before = nd.soundAlikePeople(vp.readScoreLines(), '9999');
        nd.logDecision(vp, STEM, decided(), () => AT);
        const after = nd.soundAlikePeople(vp.readScoreLines(), '9999');
        vp.removeRecording(STEM);
        const left = vp.readScoreLines().filter((l) => l.kind === 'decision');
        return [before.size === 0 && after.size === 0 && left.length === 0, JSON.stringify({ after: [...after], left })];
    });

    // --- what an answer with no window may name (planAutoAnswer) ---------------------
    const nameOf = (id) => NAMES[id] || null;
    const allNamed = () => nd.decideNaming({ ...base, calendar: calendarOf([NELL, OREN]), voices: [voice(1, r([NELL, 0.89])), voice(2, r([OREN, 0.84]))] });
    add('37. a decision with one voice unnamed reaching the automatic answer is refused (not_all_named): the member is asked', () => {
        const d = { prompt: false, why: 'all_named', voices: [
            { voiceIndex: 1, outcome: 'named', personId: NELL, score: 0.89, why: 'calendar' },
            { voiceIndex: 2, outcome: 'unnamed', personId: null, score: 0.4, why: 'below_cutoff' },
        ] };
        const p = nd.planAutoAnswer(d, nameOf);
        return [p.refused === 'not_all_named' && !p.named, JSON.stringify(p)];
    });
    add('38. refused too: a suggestion left, a decision that asks, a named voice with no person id, and no voices at all', () => {
        const sug = allNamed(); sug.voices[1] = { ...sug.voices[1], outcome: 'suggested' };
        const asks = { ...allNamed(), prompt: true };
        const noId = allNamed(); noId.voices[0] = { ...noId.voices[0], personId: null };
        const none = { prompt: false, voices: [] };
        const ps = [sug, asks, noId, none].map((d) => nd.planAutoAnswer(d, nameOf).refused);
        return [ps.every((x) => x === 'not_all_named'), JSON.stringify(ps)];
    });
    add('39. refused when a named person has no name, or a name with an @ (no_name)', () => {
        const a = nd.planAutoAnswer(allNamed(), (id) => (id === OREN ? null : NAMES[id]));
        const b = nd.planAutoAnswer(allNamed(), (id) => (id === OREN ? 'oren@example.test' : NAMES[id]));
        return [a.refused === 'no_name' && b.refused === 'no_name', JSON.stringify({ a, b })];
    });
    add('40. control: every voice named, each person with a name: the plan names them, by voice', () => {
        const p = nd.planAutoAnswer(allNamed(), nameOf);
        return [JSON.stringify(p) === JSON.stringify({ named: [
            { voiceIndex: 1, personId: NELL, name: 'Nell Ardent' }, { voiceIndex: 2, personId: OREN, name: 'Oren Vasque' },
        ] }), JSON.stringify(p)];
    });

    for (const [name, fn] of cases) {
        if (!nd) { check(name, false, why); continue; }
        let result;
        try { result = fn(); } catch (err) { result = [false, `threw ${err.message}`]; }
        check(name, result[0], result[1]);
    }
    console.log(`\n${cases.length - failures}/${cases.length} passed`);
    process.exit(failures === 0 ? 0 : 1);
}

main();
