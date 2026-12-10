#!/usr/bin/env node
// The identity window's rules on the Mac, without a window (SAA-221, SAA-260
// step 4). What the page keeps from the server's calendar preview
// (calendarPrefillFrom); the people field the page runs (peopleField and
// friends in identity-rules.js, which identity.html loads): invitee chips,
// the large-call chip, search and typed names, the host's own name, and what
// each chip sends on Save; the answer file (buildAnswerDoc) and the name-once
// file (buildInviteeNamesDoc, writeInviteeNames); the footer and the host-name
// cache; and the voices part's rows and choices. Every rule has its control. The
// last cases read main.js, identity.html and build-app.sh as text.
//
// The step-1 checklist this file used to cover (guestList, nameInvitee and the
// known-names roster) is gone with SAA-260 step 4's window.
//
//   node check-calendar-prefill.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const ia = require('./identity-rules.js');
const store = require('./identity-answer.js');

let failures = 0;
function check(name, ok, detail = '') {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `\n      ${detail}`}`);
    if (!ok) failures++;
}
// For rules whose functions may not exist yet: a throw is that case's FAIL, and
// the rest still run.
function checkFn(name, fn) {
    let result;
    try {
        result = fn();
    } catch (err) {
        result = [false, `threw ${err && err.message ? err.message.split('\n')[0] : String(err)}`];
    }
    check(name, !!result[0], result[1] || '');
}
const A = 'anne@example.test';
const B = 'bob@example.test';
const HOST = 'Jon Example';
const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';
const P3 = '33333333-3333-4333-8333-333333333333';
const PH = '99999999-9999-4999-8999-999999999999'; // a person carrying the host's name (the backfill case)
const field = () => ia.peopleField({ hostNames: [HOST] });
const chipsOf = (f) => JSON.stringify(f.chips.map((c) => ({ name: c.name, email: c.email, personId: c.personId, tag: c.tag })));
const prefill = (named, unnamed = []) => ({ title: 'Weekly sync', named, unnamed });
const searched = (results) => ({ searched: true, results });
const OFFLINE = { searched: false, results: [] };

// --- p: what the page keeps from the reply ---------------------------------
{
    check('p: no match is no prefill', ia.calendarPrefillFrom({ matched: false, title: 'x', named: ['Ann'], unnamed: [A] }) === null);
    check('p: control: a match is a prefill', ia.calendarPrefillFrom({ matched: true, title: 'x', named: [], unnamed: [] }) !== null);
    const p = ia.calendarPrefillFrom({
        matched: true,
        title: '  Weekly sync  ',
        named: ['Ann Example', 'typed@address.test', '', 7],
        unnamed: ['Anne@Example.test', 'anne@example.test', 'no-at-sign', B],
    });
    check('p: a named entry with an @ is dropped', !p.named.includes('typed@address.test'), JSON.stringify(p));
    check('p: control: a plain name is kept', JSON.stringify(p.named) === JSON.stringify(['Ann Example']), JSON.stringify(p));
    check('p: unnamed addresses are lowercased, once each, and one with no @ is dropped',
        JSON.stringify(p.unnamed) === JSON.stringify([A, B]), JSON.stringify(p));
    check('p: the title is trimmed', p.title === 'Weekly sync', JSON.stringify(p));
}

// --- s: the preview's request and what is kept of its reply (SAA-260 step 5) --
{
    const START = '2026-11-30T15:00:40.000Z';
    const track = (duration_s) => ({ track: 'mic', duration_s });
    checkFn('s: the request carries the start and the longest track\'s duration_s as durationSec', () => {
        const b = ia.calendarPreviewBody({ started_at: START, tracks: [track(1799.5), track(1800)] });
        return [JSON.stringify(b) === JSON.stringify({ startedAt: START, durationSec: 1800 }), JSON.stringify(b)];
    });
    checkFn('s: control: with no usable duration (no tracks, 0, null) there is no durationSec key, and the start still goes', () => {
        const bs = [
            ia.calendarPreviewBody({ started_at: START }),
            ia.calendarPreviewBody({ started_at: START, tracks: [track(0), track(null), { track: 'system' }] }),
        ];
        return [bs.every((b) => JSON.stringify(b) === JSON.stringify({ startedAt: START })), JSON.stringify(bs)];
    });
    checkFn('s: no start is no request', () => {
        const bs = [ia.calendarPreviewBody({ tracks: [track(60)] }), ia.calendarPreviewBody(null), ia.calendarPreviewBody({ started_at: '' })];
        return [bs.every((b) => b === null), JSON.stringify(bs)];
    });
    checkFn('s: a reply with no match is kept as event_id null; a match with an eventId as that id', () => {
        const none = ia.calendarPreviewRecordFrom({ matched: false, title: null, named: [], unnamed: [], eventId: null });
        const hit = ia.calendarPreviewRecordFrom({ matched: true, title: 'x', named: [], unnamed: [], eventId: 'evt-1' });
        return [JSON.stringify(none) === '{"event_id":null}' && JSON.stringify(hit) === '{"event_id":"evt-1"}', JSON.stringify({ none, hit })];
    });
    checkFn('s: a match with no eventId (a server from before step 5), an empty one, one over 1024 characters, or no reply body keeps nothing', () => {
        const rs = [
            ia.calendarPreviewRecordFrom({ matched: true, title: 'x', named: [], unnamed: [] }),
            ia.calendarPreviewRecordFrom({ matched: true, eventId: '' }),
            ia.calendarPreviewRecordFrom({ matched: true, eventId: 'e'.repeat(1025) }),
            ia.calendarPreviewRecordFrom({ matched: true, eventId: 7 }),
            ia.calendarPreviewRecordFrom(null),
            ia.calendarPreviewRecordFrom({ error: 'invalid_request' }),
        ];
        return [rs.every((r) => r === null), JSON.stringify(rs.map((r) => r && Object.keys(r)))];
    });
    checkFn('s: control: an id of exactly 1024 characters is kept', () => {
        const r = ia.calendarPreviewRecordFrom({ matched: true, eventId: 'e'.repeat(1024) });
        return [!!r && r.event_id.length === 1024, JSON.stringify(r && r.event_id.length)];
    });
    checkFn('s: written to calendar-preview-<stem>.json as { event_id } and nothing else, no temporary file left', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-calendar-prefill-s-'));
        const stem = '2026-11-30T15-00-40Z';
        const written = store.writeCalendarPreview(dir, stem, { event_id: 'evt-1' });
        const names = fs.readdirSync(dir);
        const doc = JSON.parse(fs.readFileSync(written, 'utf8'));
        return [path.basename(written) === `calendar-preview-${stem}.json` && JSON.stringify(names) === JSON.stringify([`calendar-preview-${stem}.json`])
            && JSON.stringify(doc) === '{"event_id":"evt-1"}', JSON.stringify({ names, doc })];
    });
    // SAA-260 step 5, commit 6: the invitees the naming decision reads, and the
    // file of voices named automatically.
    const PA = '11111111-1111-4111-8111-111111111111';
    const PB = '22222222-2222-4222-8222-222222222222';
    checkFn('s: a matched reply with an event gives the invitees by id: ids as UUIDs once each, people only for kept ids with a name and no @, addresses counted once', () => {
        const inv = ia.calendarInviteesFrom({
            matched: true, eventId: 'evt-1', unnamed: [A, A.toUpperCase(), B, 'no-at'],
            inviteePersonIds: [PA, PA, PB, 'not-a-uuid', 7],
            inviteePeople: [{ personId: PA, name: ' Ann Example ' }, { personId: PB, name: 'b@example.test' }, { personId: 'not-a-uuid', name: 'Zed' }, { personId: PA, name: 'Ann Again' }],
        });
        return [JSON.stringify(inv) === JSON.stringify({ inviteePersonIds: [PA, PB], inviteePeople: [{ personId: PA, name: 'Ann Example' }], unnamedCount: 2 }), JSON.stringify(inv)];
    });
    checkFn('s: no match, a match with no event id (a server before step 5), or no reply body: no invitees (off the calendar)', () => {
        const rs = [
            ia.calendarInviteesFrom({ matched: false, eventId: null, inviteePersonIds: [PA] }),
            ia.calendarInviteesFrom({ matched: true, inviteePersonIds: [PA] }),
            ia.calendarInviteesFrom(null),
        ];
        return [rs.every((x) => x === null), JSON.stringify(rs)];
    });
    checkFn('s: voice-decision-<stem>.json holds the voices named automatically, once each, sorted; read back; none is [], unreadable is null', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-calendar-prefill-vd-'));
        const stem = '2026-11-30T15-00-40Z';
        const none = store.readVoiceDecision(dir, stem);
        const written = store.writeVoiceDecision(dir, stem, [2, 1, 2, 'x']);
        const back = store.readVoiceDecision(dir, stem);
        fs.writeFileSync(written, '{not json');
        const bad = store.readVoiceDecision(dir, stem);
        return [path.basename(written) === `voice-decision-${stem}.json` && JSON.stringify(none) === '[]' && JSON.stringify(back) === '[1,2]' && bad === null,
            JSON.stringify({ none, back, bad })];
    });
    // SAA-260 step 5, commit 7: the stop window's suggestions and pre-fill.
    checkFn('s: suggestions kept for the page: an integer voice, a UUID person, a name with no @ (normalised), one per voice', () => {
        const got = ia.suggestionsForPage([
            { voiceIndex: 1, personId: PA, name: '  Ann   Example ' },
            { voiceIndex: 1, personId: PB, name: 'Second For Voice 1' },
            { voiceIndex: 2, personId: 'not-a-uuid', name: 'Zed' },
            { voiceIndex: 3, personId: PB, name: 'b@example.test' },
            { voiceIndex: 'x', personId: PB, name: 'Bob' },
            { voiceIndex: 4, personId: PB, name: 'Bob Sample' },
        ]);
        return [JSON.stringify(got) === JSON.stringify([{ voiceIndex: 1, personId: PA, name: 'Ann Example' }, { voiceIndex: 4, personId: PB, name: 'Bob Sample' }]), JSON.stringify(got)];
    });
    checkFn('s: applying one puts the person on the field with their person id and chooses them for the voice; without the voices part, the chip only', () => {
        const f1 = field();
        const c1 = new Map([[2, null]]);
        const r1 = ia.applySuggestion(f1, c1, { voiceIndex: 2, personId: PA, name: 'Ann Example' }, { voicesShown: true, roomIndexes: [] });
        const f2 = field();
        const c2 = new Map([[2, null]]);
        ia.applySuggestion(f2, c2, { voiceIndex: 2, personId: PA, name: 'Ann Example' });
        return [!!r1.chip && r1.chip.personId === PA && f1.chips.length === 1 && c1.get(2) === 'Ann Example'
            && c2.get(2) === null && f2.chips.length === 1 && f2.chips[0].personId === PA, JSON.stringify({ f1: chipsOf(f1), c1: [...c1], c2: [...c2] })];
    });
    checkFn('s: a suggestion carrying the host\'s own name is refused and nothing is chosen', () => {
        const f = field();
        const c = new Map([[1, null]]);
        const r = ia.applySuggestion(f, c, { voiceIndex: 1, personId: PA, name: HOST }, { voicesShown: true, roomIndexes: [] });
        return [r.refused === 'host' && f.chips.length === 0 && c.get(1) === null, JSON.stringify({ r, chips: f.chips.length })];
    });
    // main.js as text: the request is calendarPreviewBody's body, and a 200 reply
    // is kept before the late and window checks can return.
    const mainText = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
    const fnText = (src) => {
        const i = src.indexOf('function requestCalendarPreview(');
        const j = src.indexOf('\nfunction ', i + 1);
        return i < 0 ? '' : src.slice(i, j < 0 ? undefined : j);
    };
    const shape = (fn) => ({
        bodyFromHelper: /calendarPreviewBody\(/.test(fn) && /'\/captures\/calendar-preview', body\)/.test(fn),
        noBareStart: !/'\/captures\/calendar-preview', \{ startedAt \}\)/.test(fn),
        keptBeforeLate: fn.indexOf('writeCalendarPreview(') > 0 && fn.indexOf('writeCalendarPreview(') < fn.indexOf("line('late')"),
    });
    const s = shape(fnText(mainText));
    check('s: main.js asks with calendarPreviewBody\'s body (not { startedAt } alone), and keeps a 200 reply before the late check returns',
        s.bodyFromHelper && s.noBareStart && s.keptBeforeLate, JSON.stringify(s));
    const planted = shape(fnText(mainText
        .replace("'/captures/calendar-preview', body)", "'/captures/calendar-preview', { startedAt })")));
    check('s: control: the same reading finds the old request planted in a copy', !planted.bodyFromHelper && !planted.noBareStart, JSON.stringify(planted));
}

// --- c: invitees as chips (SAA-260 step 4) -----------------------------------
checkFn('c: invitees arrive as chips tagged "invited": a named one by name, one with only an address by its address', () => {
    const f = field();
    ia.applyInvitees(f, prefill(['Ann Example'], [B]));
    const ok = f.chips.length === 2
        && f.chips[0].name === 'Ann Example' && f.chips[0].tag === 'invited' && f.chips[0].email === null
        && f.chips[1].name === null && f.chips[1].email === B && f.chips[1].tag === 'invited';
    return [ok, chipsOf(f)];
});
checkFn('c: an invitee chip with a name is sent as {name}, with no personId (the preview gives none)', () => {
    const f = field();
    ia.applyInvitees(f, prefill(['Ann Example']));
    return [JSON.stringify(ia.answerGuests(f)) === JSON.stringify([{ name: 'Ann Example' }]), JSON.stringify(ia.answerGuests(f))];
});
checkFn('c: a removed invitee chip sends nothing', () => {
    const f = field();
    ia.applyInvitees(f, prefill(['Ann Example', 'Bob Sample']));
    ia.removeChip(f, f.chips[0].id);
    return [JSON.stringify(ia.answerGuests(f)) === JSON.stringify([{ name: 'Bob Sample' }]), JSON.stringify(ia.answerGuests(f))];
});
checkFn('c: an address chip left unnamed sends nothing, in guests or inviteeNames (invited is not attended)', () => {
    const f = field();
    ia.applyInvitees(f, prefill([], [A]));
    return [ia.answerGuests(f).length === 0 && ia.inviteePairs(f).length === 0, `${JSON.stringify(ia.answerGuests(f))} ${JSON.stringify(ia.inviteePairs(f))}`];
});
checkFn('c: an address chip named with new text sends the name, and the address with it as a name-once pair', () => {
    const f = field();
    ia.applyInvitees(f, prefill([], [A]));
    ia.nameAddress(f, f.chips[0].id, ' Anne  Example ', searched([]));
    const ok = JSON.stringify(ia.answerGuests(f)) === JSON.stringify([{ name: 'Anne Example' }])
        && JSON.stringify(ia.inviteePairs(f)) === JSON.stringify([{ email: A, name: 'Anne Example' }]);
    return [ok, `${JSON.stringify(ia.answerGuests(f))} ${JSON.stringify(ia.inviteePairs(f))}`];
});
checkFn('c: an address chip given a known person sends that personId, and no name-once pair', () => {
    const f = field();
    ia.applyInvitees(f, prefill([], [A]));
    ia.nameAddress(f, f.chips[0].id, { id: P1, name: 'Anne Example' });
    const ok = JSON.stringify(ia.answerGuests(f)) === JSON.stringify([{ name: 'Anne Example', personId: P1 }]) && ia.inviteePairs(f).length === 0;
    return [ok, `${JSON.stringify(ia.answerGuests(f))} ${JSON.stringify(ia.inviteePairs(f))}`];
});
checkFn('c: a named invitee under the host\'s own name gets no chip', () => {
    const f = field();
    ia.applyInvitees(f, prefill(['jon  EXAMPLE', 'Ann Example']));
    return [f.chips.length === 1 && f.chips[0].name === 'Ann Example', chipsOf(f)];
});
checkFn('c: six invitees are six chips (control for the large call)', () => {
    const f = field();
    ia.applyInvitees(f, prefill(['N1 A', 'N2 A', 'N3 A', 'N4 A'], ['x1@example.test', 'x2@example.test']));
    return [f.chips.length === 6 && f.large === null && ia.largeCallLabel(f) === null, `${chipsOf(f)} large=${JSON.stringify(f.large)}`];
});
checkFn('c: seven invitees are one chip, "7 invited · not confirmed", and no invitee chips', () => {
    const f = field();
    ia.applyInvitees(f, prefill(['N1 A', 'N2 A', 'N3 A', 'N4 A', 'N5 A'], ['x1@example.test', 'x2@example.test']));
    return [f.chips.length === 0 && ia.largeCallLabel(f) === '7 invited · not confirmed' && ia.LARGE_CALL_INVITEES === 6,
        `${chipsOf(f)} label=${JSON.stringify(ia.largeCallLabel(f))}`];
});
checkFn('c: nothing from the large-call chip goes to guests or inviteeNames', () => {
    const f = field();
    ia.applyInvitees(f, prefill(['N1 A', 'N2 A', 'N3 A', 'N4 A', 'N5 A'], ['x1@example.test', 'x2@example.test']));
    return [ia.answerGuests(f).length === 0 && ia.inviteePairs(f).length === 0, `${JSON.stringify(ia.answerGuests(f))} ${JSON.stringify(ia.inviteePairs(f))}`];
});
checkFn('c: "Show the 7" offers each invitee as a suggestion; one added becomes an "invited" chip that is sent', () => {
    const f = field();
    ia.applyInvitees(f, prefill(['N1 A', 'N2 A', 'N3 A', 'N4 A', 'N5 A'], ['x1@example.test', 'x2@example.test']));
    const offered = ia.largeCallSuggestions(f);
    ia.addSuggestion(f, offered.find((s) => s.name === 'N2 A'));
    const ok = offered.length === 7 && f.chips.length === 1 && f.chips[0].tag === 'invited'
        && JSON.stringify(ia.answerGuests(f)) === JSON.stringify([{ name: 'N2 A' }])
        && ia.largeCallSuggestions(f).length === 6;
    return [ok, `${JSON.stringify(offered)} ${chipsOf(f)}`];
});

// --- s: search, typing, the host's own name -----------------------------------
checkFn('s: a person picked from search or Recent is sent with their personId', () => {
    const f = field();
    ia.addPerson(f, { id: P1, name: 'Ann Example' });
    return [JSON.stringify(ia.answerGuests(f)) === JSON.stringify([{ name: 'Ann Example', personId: P1 }]), JSON.stringify(ia.answerGuests(f))];
});
checkFn('s: a typed name the search did not find is tagged "new", with the spelling line under the field', () => {
    const f = field();
    ia.addTyped(f, 'Fin  Taylor', searched([{ id: P1, name: 'Fina Taylor' }]));
    const ok = f.chips.length === 1 && f.chips[0].tag === 'new' && f.chips[0].personId === null
        && ia.newNameLine(f) === 'Fin Taylor is someone new. Check the spelling before saving.';
    return [ok, `${chipsOf(f)} line=${JSON.stringify(ia.newNameLine(f))}`];
});
checkFn('s: a "new" chip is sent as {name} only', () => {
    const f = field();
    ia.addTyped(f, 'Fin Taylor', searched([]));
    return [JSON.stringify(ia.answerGuests(f)) === JSON.stringify([{ name: 'Fin Taylor' }]), JSON.stringify(ia.answerGuests(f))];
});
checkFn('s: typed while the search could not answer, a name is tagged "not checked", with no "new" line', () => {
    const f = field();
    ia.addTyped(f, 'Fin Taylor', OFFLINE);
    return [f.chips.length === 1 && f.chips[0].tag === 'not checked' && ia.newNameLine(f) === null, `${chipsOf(f)} line=${JSON.stringify(ia.newNameLine(f))}`];
});
checkFn('s: control: the same name with the search answered is "new"', () => {
    const f = field();
    ia.addTyped(f, 'Fin Taylor', searched([]));
    return [f.chips[0] && f.chips[0].tag === 'new', chipsOf(f)];
});
checkFn('s: a typed name that is exactly one search result (case, spacing, NFC aside) is that person, not "new"', () => {
    const f = field();
    ia.addTyped(f, 'jose\u0301   EXAMPLE', searched([{ id: P2, name: 'Jos\u00e9 Example' }, { id: P3, name: 'Josefa Example' }]));
    return [f.chips.length === 1 && f.chips[0].personId === P2 && f.chips[0].tag === null, chipsOf(f)];
});
checkFn('s: a typed name matching two search results is sent by name only, and is not "new"', () => {
    const f = field();
    ia.addTyped(f, 'Sam Lee', searched([{ id: P2, name: 'Sam Lee' }, { id: P3, name: 'sam lee' }]));
    const ok = f.chips.length === 1 && f.chips[0].personId === null && f.chips[0].tag === null
        && JSON.stringify(ia.answerGuests(f)) === JSON.stringify([{ name: 'Sam Lee' }]);
    return [ok, chipsOf(f)];
});
checkFn('s: one chip per person: the same name again in another case or spacing adds nothing', () => {
    const f = field();
    ia.addTyped(f, 'Fin Taylor', searched([]));
    ia.addTyped(f, '  fin   taylor ', searched([]));
    return [f.chips.length === 1, chipsOf(f)];
});
checkFn('s: picking the person a "new" chip turned out to be gives that chip the personId, still one chip', () => {
    const f = field();
    ia.addTyped(f, 'Fin Taylor', OFFLINE);
    ia.addPerson(f, { id: P1, name: 'Fin Taylor' });
    return [f.chips.length === 1 && f.chips[0].personId === P1 && f.chips[0].tag === null, chipsOf(f)];
});
checkFn('s: the host\'s own name, typed in any case, spacing or Unicode form, is refused', () => {
    const f = ia.peopleField({ hostNames: ['Jos\u00e9 Host'] });
    const r = ia.addTyped(f, 'jose\u0301 HOST', searched([]));
    return [f.chips.length === 0 && r && r.refused === 'host', `${chipsOf(f)} ${JSON.stringify(r)}`];
});
checkFn('s: a person carrying the host\'s name, picked, is refused too', () => {
    const f = field();
    const r = ia.addPerson(f, { id: PH, name: 'Jon Example' });
    return [f.chips.length === 0 && r && r.refused === 'host', `${chipsOf(f)} ${JSON.stringify(r)}`];
});
checkFn('s: control: another name is accepted', () => {
    const f = field();
    const r = ia.addTyped(f, 'Jon Exampel', searched([]));
    return [f.chips.length === 1 && r && !r.refused, `${chipsOf(f)} ${JSON.stringify(r)}`];
});
checkFn('s: suggestions leave out the host\'s name and anyone already on a chip, and keep the server\'s order', () => {
    const f = field();
    ia.addPerson(f, { id: P2, name: 'Bob Sample' });
    const got = ia.filterSuggestions(f, [{ id: PH, name: 'Jon Example' }, { id: P1, name: 'Ann Example' }, { id: P2, name: 'Bob Sample' }, { id: P3, name: 'Cy Person' }], 4);
    return [JSON.stringify(got.map((p) => p.id)) === JSON.stringify([P1, P3]), JSON.stringify(got)];
});
checkFn('s: the Recent row shows at most the limit asked for', () => {
    const f = field();
    const people = ['A', 'B', 'C', 'D', 'E', 'F'].map((n, i) => ({ id: `${i}${P1.slice(1)}`, name: `${n} Person` }));
    return [ia.filterSuggestions(f, people, 4).length === 4, String(ia.filterSuggestions(f, people, 4).length)];
});
checkFn('s: a name with an @ is refused, and blocks Save while it is typed', () => {
    const f = field();
    const r = ia.addTyped(f, 'fin@example.test', searched([]));
    return [f.chips.length === 0 && r && r.refused === 'at' && ia.saveBlocked(['fin@example.test']) === true, `${chipsOf(f)} ${JSON.stringify(r)}`];
});
checkFn('s: control: plain text does not block Save', () => [ia.saveBlocked(['Fin Taylor', '']) === false, String(ia.saveBlocked(['Fin Taylor', '']))]);
checkFn('s: a removed picked chip sends nothing', () => {
    const f = field();
    ia.addPerson(f, { id: P1, name: 'Ann Example' });
    ia.removeChip(f, f.chips[0].id);
    return [ia.answerGuests(f).length === 0, JSON.stringify(ia.answerGuests(f))];
});
checkFn('s: a chip\'s name is the normalised name (NFC, one space)', () => {
    const f = field();
    ia.addTyped(f, '  Jose\u0301    Example ', searched([]));
    return [f.chips[0] && f.chips[0].name === 'Jos\u00e9 Example', chipsOf(f)];
});

// --- a: the answer file --------------------------------------------------------
checkFn('a: guests carry personId where the chip has one', () => {
    const doc = ia.buildAnswerDoc({ stem: 's', recordingId: 'r', guests: [{ name: 'Ann Example', personId: P1 }, { name: 'Fin Taylor' }], selfName: HOST, scope: 'work' });
    return [JSON.stringify(doc.guests) === JSON.stringify([{ name: 'Ann Example', personId: P1 }, { name: 'Fin Taylor' }]), JSON.stringify(doc.guests)];
});
checkFn('a: a personId that is not a uuid is not sent (the server refuses a capture carrying one); the name is', () => {
    const doc = ia.buildAnswerDoc({ stem: 's', recordingId: 'r', guests: [{ name: 'Ann Example', personId: 'p1' }], selfName: HOST, scope: 'work' });
    return [JSON.stringify(doc.guests) === JSON.stringify([{ name: 'Ann Example' }]), JSON.stringify(doc.guests)];
});
checkFn('a: the host name comes from the account: self.source is account_display_name', () => {
    const doc = ia.buildAnswerDoc({ stem: 's', recordingId: 'r', guests: [], selfName: HOST, scope: 'work' });
    return [doc.self.name === HOST && doc.self.source === 'account_display_name', JSON.stringify(doc.self)];
});
checkFn('a: with no name known, self.name and self.source are null', () => {
    const doc = ia.buildAnswerDoc({ stem: 's', recordingId: 'r', guests: [], selfName: null, scope: 'work' });
    return [doc.self.name === null && doc.self.source === null, JSON.stringify(doc.self)];
});
checkFn('a: a guest or self name with an @ is dropped, and the whole doc holds no @', () => {
    const doc = ia.buildAnswerDoc({ stem: 's', recordingId: 'r', guests: [{ name: 'Ann Example' }, { name: 'typed@address.test', personId: P1 }], selfName: 'me@example.test', scope: 'work' });
    const ok = JSON.stringify(doc.guests) === JSON.stringify([{ name: 'Ann Example' }]) && doc.self.name === null && !JSON.stringify(doc).includes('@');
    return [ok, JSON.stringify(doc)];
});
checkFn('a: control: the same scan finds an @ planted in a copy', () => {
    const doc = ia.buildAnswerDoc({ stem: 's', recordingId: 'r', guests: [{ name: 'Ann Example' }], selfName: HOST, scope: 'work' });
    return [JSON.stringify({ ...doc, planted: 'x@y' }).includes('@'), ''];
});
{
    const saved = { guests: [{ name: 'Ann Example', personId: P1 }, { name: 'Bob Sample' }, { name: 'Cy Person', personId: P3 }], scope: 'work' };
    checkFn('a: the same people in another order, spelled with other case or spacing, are no change (guests compared as a set)', () => {
        const got = ia.answerChanged(saved, [{ name: 'Cy Person', personId: P3 }, { name: ' bob  sample ' }, { name: 'Ann Example', personId: P1 }], 'work');
        return [got === false, String(got)];
    });
    checkFn('a: control: one person differing is a change: a name, a personId, one added, one removed, or the scope', () => {
        const got = [
            ia.answerChanged(saved, [{ name: 'Ann Example', personId: P1 }, { name: 'Bob Sampler' }, { name: 'Cy Person', personId: P3 }], 'work'),
            ia.answerChanged(saved, [{ name: 'Ann Example', personId: P2 }, { name: 'Bob Sample' }, { name: 'Cy Person', personId: P3 }], 'work'),
            ia.answerChanged(saved, [...saved.guests, { name: 'Dana Lee' }], 'work'),
            ia.answerChanged(saved, saved.guests.slice(0, 2), 'work'),
            ia.answerChanged(saved, saved.guests, 'personal'),
        ];
        return [JSON.stringify(got) === JSON.stringify([true, true, true, true, true]), JSON.stringify(got)];
    });
}
// mic_shared (SAA-260 11-07): written as true when given true, never as false.
// The box is gone (SAA-405 P5 R6): main.js gives it only carriedMicShared(saved).
checkFn('a: mic_shared given true writes mic_shared: true', () => {
    const doc = ia.buildAnswerDoc({ stem: 's', recordingId: 'r', guests: [{ name: 'Ann Example' }], selfName: HOST, scope: 'work', micShared: true });
    return [doc.mic_shared === true, JSON.stringify(doc)];
});
checkFn('a: control: false, or none given, writes no mic_shared key at all', () => {
    const docs = [false, undefined, 'yes'].map((micShared) => ia.buildAnswerDoc({ stem: 's', recordingId: 'r', guests: [], selfName: HOST, scope: 'work', micShared }));
    return [docs.every((d) => !Object.prototype.hasOwnProperty.call(d, 'mic_shared')), JSON.stringify(docs)];
});
{
    const saved = { guests: [{ name: 'Ann Example', personId: P1 }], scope: 'work' };
    const savedShared = { ...saved, mic_shared: true };
    // R6 guard 4: the mic only from the saved answer, true only when it says true.
    checkFn('a: carriedMicShared: null, {} and mic_shared "yes" or false carry false; mic_shared: true carries true', () => {
        const got = [null, undefined, {}, { mic_shared: 'yes' }, { mic_shared: false }, savedShared].map((s) => ia.carriedMicShared(s));
        return [JSON.stringify(got) === JSON.stringify([false, false, false, false, false, true]), JSON.stringify(got)];
    });
    checkFn('a: main.js (text): identity:submit takes the mic from carriedMicShared(saved) and never reads payload.micShared', () => {
        const main = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
        const at = main.indexOf("ipcMain.on('identity:submit'");
        const handler = at >= 0 ? main.slice(at, main.indexOf('ipcMain.on(', at + 10)) : '';
        const ok = /const micShared = carriedMicShared\(saved\);/.test(handler) && !/payload\.micShared/.test(main)
            && /writeIdentityAnswer\(capture, \{ guests, selfName, scope, corrects, micShared \}\)/.test(handler);
        return [ok, (handler.match(/.*micShared.*/g) || []).map((l) => l.trim()).join(' | ')];
    });
    // R6 guard 3 (pure half): nothing on the page changes the mic, so it is no change.
    checkFn('a: answerChanged ignores the mic: a saved mic_shared: true with the same people and scope is no change', () => {
        const got = [ia.answerChanged(savedShared, saved.guests, 'work'), ia.answerChanged(saved, saved.guests, 'work')];
        return [JSON.stringify(got) === JSON.stringify([false, false]), JSON.stringify(got)];
    });
    checkFn('a: control: a saved mic_shared: true with another scope is a change', () => {
        const got = ia.answerChanged(savedShared, saved.guests, 'personal');
        return [got === true, JSON.stringify(got)];
    });
    checkFn('a: control: the page is given mic_shared as saved (answerForPage)', () => {
        return [ia.answerForPage(savedShared).mic_shared === true, JSON.stringify(ia.answerForPage(savedShared))];
    });
}
checkFn('a: the footer reads "Recorded by <name> (you)", and "Recorded by you" with no name or an address', () => {
    const got = [ia.recordedByLine(HOST), ia.recordedByLine(null), ia.recordedByLine('jd@example.test')];
    return [JSON.stringify(got) === JSON.stringify(['Recorded by Jon Example (you)', 'Recorded by you', 'Recorded by you']), JSON.stringify(got)];
});
checkFn('a: the host name is the account\'s when GET /captures/me answers, else the cached one, else none', () => {
    const got = [
        ia.selfNameFrom({ displayName: 'Jon Account' }, 'Jon Cached'),
        ia.selfNameFrom(null, 'Jon Cached'),
        ia.selfNameFrom(null, null),
        ia.selfNameFrom({ displayName: null }, 'Jon Cached'),
    ];
    return [JSON.stringify(got) === JSON.stringify(['Jon Account', 'Jon Cached', null, 'Jon Cached']), JSON.stringify(got)];
});

// --- i: the name-once file ----------------------------------------------------
{
    const doc = ia.buildInviteeNamesDoc({
        stem: 'S',
        recordingId: 'R',
        allowed: [A, B],
        pairs: [
            { email: 'Anne@Example.test', name: ' Anne Example ' },
            { email: A, name: 'Second Spelling' },
            { email: B, name: 'bob@typed.test' },
            { email: 'stranger@example.test', name: 'Not Offered' },
            { email: B, name: '' },
            { email: B, name: 'x'.repeat(257) },
        ],
    });
    check('i: kept: an offered address, lowercased, with its trimmed name, once',
        JSON.stringify(doc.invitees) === JSON.stringify([{ email: A, name: 'Anne Example' }]), JSON.stringify(doc.invitees));
    const ok = ia.buildInviteeNamesDoc({ stem: 'S', recordingId: 'R', allowed: [B], pairs: [{ email: B, name: 'Bob Example' }] });
    check('i: control: the same address shape with a plain name is kept (the @ name, empty name and 257-char name above were not)',
        ok.invitees.length === 1, JSON.stringify(ok.invitees));
    check('i: a pair for an address the preview did not offer is dropped',
        !doc.invitees.some((p) => p.email === 'stranger@example.test'), JSON.stringify(doc.invitees));

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipwise-check-calendar-prefill-'));
    const STEM = '2026-10-26T18-00-00Z';
    const written = store.writeInviteeNames(dir, { ...doc, stem: STEM });
    check('i: written to invitee-names-<stem>.json', path.basename(written) === `invitee-names-${STEM}.json`, written);
    check('i: read back as written', JSON.stringify(store.readInviteeNames(dir, STEM).invitees) === JSON.stringify(doc.invitees));
    store.writeAnswer(dir, ia.buildAnswerDoc({ stem: STEM, recordingId: 'R', guests: [{ name: 'Carl Guest' }], selfName: 'Jon Example', scope: 'work' }));
    const identityText = fs.readFileSync(path.join(dir, `identity-${STEM}.json`), 'utf8');
    check('i: the identity file beside it holds no @ and no typed invitee name',
        !identityText.includes('@') && !identityText.includes('Anne Example'), identityText);
    check('i: control: the invitee file does hold the address', fs.readFileSync(written, 'utf8').includes(A));
    check('i: control: the identity file holds the guest it was given (SAA-260 step 4: guests as objects)', identityText.includes('Carl Guest'), identityText);
    fs.rmSync(dir, { recursive: true, force: true });
}

// --- v: the voices part --------------------------------------------------------
const naming = (n) => ({ voices: Array.from({ length: n }, (_, i) => ({ voiceIndex: i + 1, clipPaths: [`/c/${i + 1}.wav`], lines: [] })) });
const diarize = (secs) => ({ voices: secs.map((s, i) => ({ voiceIndex: i + 1, totalSeconds: s })) });
checkFn('v: the voices part shows for two or more voices, and not for one or none', () => {
    const got = [ia.showVoicesPart(naming(2)), ia.showVoicesPart(naming(1)), ia.showVoicesPart(null)];
    return [JSON.stringify(got) === JSON.stringify([true, false, false]), JSON.stringify(got)];
});
checkFn('v: rows are longest first with their talk time; past two, the rest are behind "Show them"', () => {
    const r = ia.voiceRows(naming(4), diarize([45, 1080, 30, 660]), 2);
    const ok = JSON.stringify(r.rows.map((x) => [x.voiceIndex, x.talk])) === JSON.stringify([[2, '18 min'], [4, '11 min']]) && r.hidden === 2;
    return [ok, JSON.stringify(r)];
});
checkFn('v: control: with every row shown, nothing is hidden and short talk reads in seconds', () => {
    const r = ia.voiceRows(naming(4), diarize([45, 1080, 30, 660]), 4);
    return [r.rows.length === 4 && r.hidden === 0 && r.rows[3].talk === '30 sec', JSON.stringify(r)];
});
checkFn('v: a voice\'s choices are the named chips, then "Leave unnamed" and "Add someone…"', () => {
    const f = field();
    ia.applyInvitees(f, prefill(['Ann Example'], [B]));
    ia.addPerson(f, { id: P1, name: 'Cy Person' });
    const got = ia.voiceOptions(f);
    return [JSON.stringify(got) === JSON.stringify(['Ann Example', 'Cy Person', 'Leave unnamed', 'Add someone…']), JSON.stringify(got)];
});
// SAA-417: one person split into two voices keeps their lines under one name.
// Within a group a name is shared; across the call's and the room's it moves.
checkFn('v: SAA-417, a name chosen for a second call voice is shared: both call voices keep it', () => {
    const choices = new Map([[1, 'Ann Example'], [2, null]]);
    ia.chooseVoice(choices, 2, 'ann example', []);
    return [choices.get(1) === 'Ann Example' && choices.get(2) === 'ann example', JSON.stringify([...choices])];
});
checkFn('v: SAA-417 control, a different name on the second call voice leaves the first as it was', () => {
    const choices = new Map([[1, 'Ann Example'], [2, null]]);
    ia.chooseVoice(choices, 2, 'Bob Sample', []);
    return [choices.get(1) === 'Ann Example' && choices.get(2) === 'Bob Sample', JSON.stringify([...choices])];
});
checkFn('v: SAA-417, two room voices may share a name too', () => {
    const choices = new Map([[1, null], [5, 'Gale Roomer'], [6, null]]);
    ia.chooseVoice(choices, 6, 'Gale Roomer', [5, 6]);
    return [choices.get(5) === 'Gale Roomer' && choices.get(6) === 'Gale Roomer', JSON.stringify([...choices])];
});
checkFn('v: SAA-417, across the groups a name still moves: a room voice taking a call voice\'s name clears the call voice, and the other way round', () => {
    const a = new Map([[1, 'Ann Example'], [2, 'Ann Example'], [5, null]]);
    ia.chooseVoice(a, 5, 'Ann Example', [5]);
    const b = new Map([[1, null], [5, 'Ann Example'], [6, 'Ann Example']]);
    ia.chooseVoice(b, 1, 'Ann Example', [5, 6]);
    return [a.get(1) === null && a.get(2) === null && a.get(5) === 'Ann Example'
        && b.get(1) === 'Ann Example' && b.get(5) === null && b.get(6) === null, JSON.stringify({ a: [...a], b: [...b] })];
});
checkFn('v: SAA-417, chooseVoice without roomIndexes throws (no quiet default), and applySuggestion with the voices shown and none throws too', () => {
    const outcome = (fn) => { try { fn(); return 'no throw'; } catch (err) { return `${err.name}: ${err.message}`; } };
    const pid = '11111111-1111-4111-8111-111111111111';
    const a = outcome(() => ia.chooseVoice(new Map([[1, null]]), 1, 'Ann Example'));
    const b = outcome(() => ia.applySuggestion(field(), new Map([[1, null]]), { voiceIndex: 1, personId: pid, name: 'Ann Example' }, { voicesShown: true }));
    const ok = (o) => o.startsWith('TypeError: chooseVoice: roomIndexes must be an array');
    return [ok(a) && ok(b), JSON.stringify({ chooseVoice: a, applySuggestion: b })];
});
{
    // Shaped like voice-clips.ts NamingData: { recording_id, stem, generated_at,
    // voices: [{ voiceIndex, clipPaths, lines: [{ text, start, end }] }] }.
    const typed = () => ({
        recording_id: 'r', stem: 's', generated_at: '2026-11-01T15:40:00.000Z',
        voices: [
            { voiceIndex: 1, clipPaths: ['/c/1a.wav', '/c/1b.wav'], lines: [{ text: 'the first long line', start: 12.48, end: 19.5 }, { text: 'the second', start: 301, end: 306.125 }] },
            { voiceIndex: 2, clipPaths: ['/c/2a.wav'], lines: [{ text: 'voice two speaking', start: 0, end: 4.25 }] },
        ],
    });
    checkFn('v: namingDataForPage keeps each voice\'s voiceIndex, clipPaths and lines, and each line\'s text, start and end unchanged, and marks each voice heard on the call', () => {
        const src = typed();
        const out = ia.namingDataForPage(src);
        const want = { voices: src.voices.map((v) => ({ voiceIndex: v.voiceIndex, heard: 'call', clipPaths: v.clipPaths, lines: v.lines })) };
        return [JSON.stringify(out) === JSON.stringify(want), JSON.stringify(out)];
    });
    checkFn('v: control: an embedding planted on a voice, on a line and at the top is dropped, and the rest still comes through', () => {
        const src = typed();
        src.embedding = [0.5, 0.25];
        src.voices[0].embedding = [0.1, 0.2, 0.3];
        src.voices[1].lines[0].embedding = [0.9];
        const planted = JSON.stringify(src).includes('embedding');
        const out = ia.namingDataForPage(src);
        const text = JSON.stringify(out);
        const ok = planted && !text.includes('embedding')
            && out.voices[0].lines[1].start === 301 && out.voices[0].lines[1].end === 306.125
            && out.voices[1].lines[0].start === 0 && out.voices[1].lines[0].end === 4.25;
        return [ok, `planted=${planted} ${text}`];
    });
}
checkFn('v: the voice-names answer names each voice or leaves it null, nothing guessed', () => {
    const doc = ia.buildVoiceNamesDoc({ stem: 's', recordingId: 'r', voices: [{ voiceIndex: 1, name: 'Ann Example' }, { voiceIndex: 2, name: null }] });
    return [JSON.stringify(doc.voices) === JSON.stringify([{ voiceIndex: 1, name: 'Ann Example' }, { voiceIndex: 2, name: null }]), JSON.stringify(doc.voices)];
});

// --- t: text checks ---------------------------------------------------------
{
    const main = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
    // The page: its markup and its script (identity-page.js since SAA-243's CSP
    // moved it out), read as one text as it was before.
    const html = ['identity.html', 'identity-page.js'].map((f) => fs.readFileSync(path.join(__dirname, f), 'utf8')).join('\n');
    const build = fs.readFileSync(path.join(__dirname, 'build-app.sh'), 'utf8');
    const calls = main.split('\n').filter((l) => /requestCalendarPreview\(/.test(l) && !/^\s*(function|\/\/)/.test(l));
    check('t: main.js asks for a preview from one place only (promptForIdentity, at stop)',
        calls.length === 1 && /requestCalendarPreview\(queued\)/.test(calls[0]), calls.join(' | '));
    const fnStart = html.indexOf('function applyCalendar(');
    const fnEnd = html.indexOf("ipcRenderer.on('identity:calendar'", fnStart);
    const applyText = fnStart >= 0 && fnEnd > fnStart ? html.slice(fnStart, fnEnd) : '';
    check('t: identity.html applyCalendar never touches scope', applyText.length > 0 && !/scope/i.test(applyText), `${applyText.length} chars`);
    check('t: control: identity.html does handle scope elsewhere', /selectedScope\(\)/.test(html));
    {
        // identity.html, its script and preload, the rules the page loads and
        // main.js requires, and the answer's files main.js requires (SAA-243).
        const files = ['identity.html', 'identity-page.js', 'identity-preload.js', 'identity-rules.js', 'identity-answer.js'];
        const missing = files.filter((f) => !build.includes(`cp "$APP_SRC/${f}" "$C/Resources/app/${f}"`));
        check('t: build-app.sh copies identity.html, identity-page.js, identity-preload.js, identity-rules.js and identity-answer.js into the bundle',
            missing.length === 0, missing.join(', '));
    }
    check('t: build-app.sh copies people-name.js beside them (identity-rules.js requires it, the page loads it)',
        build.includes('cp "$APP_SRC/people-name.js" "$C/Resources/app/people-name.js"'));
    {
        // SAA-260 step 5: every module main.js requires by relative path, and
        // every one those require, is copied into the bundle (a bundle missing
        // one fails to launch). naming-decision.js and prompt-flow.js are new.
        const requiresOf = (src) => [...src.matchAll(/require\('\.\/([a-z0-9-]+\.js)'\)/g)].map((m) => m[1]);
        const unbundled = (buildText) => {
            const seen = new Set();
            const todo = requiresOf(main);
            while (todo.length) {
                const f = todo.shift();
                if (seen.has(f)) continue;
                seen.add(f);
                try { todo.push(...requiresOf(fs.readFileSync(path.join(__dirname, f), 'utf8'))); } catch {}
            }
            return { seen: [...seen], missing: [...seen].filter((f) => !buildText.includes(`cp "$APP_SRC/${f}" "$C/Resources/app/${f}"`)) };
        };
        const u = unbundled(build);
        check(`t: build-app.sh copies every module main.js requires, and theirs (${u.seen.length}, naming-decision.js and prompt-flow.js among them)`,
            u.missing.length === 0 && u.seen.includes('naming-decision.js') && u.seen.includes('prompt-flow.js'), u.missing.join(', '));
        const planted = unbundled(build.replace('cp "$APP_SRC/prompt-flow.js" "$C/Resources/app/prompt-flow.js"\n', ''));
        check('t: control: the same reading finds prompt-flow.js missing from a copy of build-app.sh without its line', JSON.stringify(planted.missing) === '["prompt-flow.js"]', planted.missing.join(', '));
    }
    check('t: identity.html sends inviteeNames from the people field, outside the identity answer fields',
        /inviteeNames: ia\.inviteePairs\(field\)/.test(html));
    check('t: identity.html sends guests from the people field', /guests: ia\.answerGuests\(field\)/.test(html));
    // The step-1 checklist's functions, exported and internal, removed in SAA-260
    // step 4: none is exported by either identity module, defined in
    // identity-rules.js or identity-answer.js, or named in main.js or
    // identity.html.
    const OLD_EXPORTS = ['parseNames', 'knownGuestNames', 'mergeGuestNames', 'guestList', 'applyCalendarNames', 'setGuestChecked',
        'touchGuests', 'nameInvitee', 'checkedGuestNames', 'inviteeEntries'];
    const OLD_INTERNAL = ['boxFor', 'borrowerOf', 'letGoOfBox'];
    const rulesSrc = fs.readFileSync(path.join(__dirname, 'identity-rules.js'), 'utf8');
    const answerSrc = fs.readFileSync(path.join(__dirname, 'identity-answer.js'), 'utf8');
    const oldLeft = (mod, texts) => [
        ...OLD_EXPORTS.filter((n) => typeof mod[n] !== 'undefined').map((n) => `export ${n}`),
        ...[...OLD_EXPORTS, ...OLD_INTERNAL].flatMap((n) => texts
            .filter(([, text]) => new RegExp(`\\b${n}\\b`).test(text)).map(([file]) => `${n} in ${file}`)),
        ...(texts.some(([, text]) => /knownNames/.test(text)) ? ['knownNames'] : []),
    ];
    const texts = [['identity-rules.js', rulesSrc], ['identity-answer.js', answerSrc], ['main.js', main], ['identity.html', html]];
    const left = oldLeft({ ...ia, ...store }, texts);
    check('t: the old checklist is gone: none of its functions is exported, defined in identity-rules.js or identity-answer.js, or named in main.js or identity.html; no knownNames',
        left.length === 0, left.join(', '));
    check('t: control: the same scan finds knownNames planted in a copy of main.js', /knownNames/.test(`${main}\nknownNames: []`));
    {
        const planted = oldLeft({ ...ia, ...store, checkedGuestNames: () => [] }, [
            ['identity-rules.js', `${rulesSrc}\nfunction boxFor(name) {}`],
            ['identity-answer.js', `${answerSrc}\nfunction letGoOfBox(list) {}`],
            ['main.js', main],
            ['identity.html', `${html}\nia.guestList([])`],
        ]);
        check('t: control: the same scan finds an export, internal functions in either module and a page call planted in copies',
            JSON.stringify(planted) === JSON.stringify(['export checkedGuestNames', 'guestList in identity.html', 'boxFor in identity-rules.js', 'letGoOfBox in identity-answer.js']),
            JSON.stringify(planted));
    }
    check('t: the host field is gone from identity.html', !/id="self"/.test(html));
    check('t: identity.html has no "Voice 1 is you"', !/Voice 1 is you/.test(html));
    check('t: IDENTITY_WINDOW is 460 wide, 220 to 600 high',
        JSON.stringify(ia.IDENTITY_WINDOW) === JSON.stringify({ width: 460, minHeight: 220, maxHeight: 600 }), JSON.stringify(ia.IDENTITY_WINDOW));
}

console.log(failures === 0 ? '\ncheck-calendar-prefill: all passed' : `\ncheck-calendar-prefill: ${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
