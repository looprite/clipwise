// Who each voice of a stopped capture is, before anyone is asked (SAA-260 step
// 5, decided 2026-11-30). Pure: no Electron, no files. main.js gathers the
// inputs (the voice prints' rankings, the calendar preview, the score log, the
// app's scope) and acts on the result: an answer written with no window, or the
// stop window with suggestion chips.
//
// For each voice, one outcome:
//   named      put on the voice with no question
//   suggested  offered as a chip, confirmed with one tap
//   unnamed    left for the member
// and a reason (why), from a fixed set, for the score log's decision lines.
//
// The rules:
//   1. On a calendar call (the preview matched an event), the voice is ranked
//      among the invitees only. The best invitee is named when it scores at
//      least CUTOFF and leads the next invitee by at least MARGIN (the margin
//      is what keeps two invited sound-alikes apart). An invitee that clears
//      the cut-off without the margin is suggested. When the best match
//      overall is someone not invited, clears the cut-off and scores above
//      every invitee, that person is suggested and the voice is not named,
//      whatever the invitees score (uninvited_higher when an invitee cleared
//      the cut-off, uninvited when none did; Jon, 12-01).
//   2. Off the calendar, the best match overall is named when it clears the
//      cut-off, leads the runner-up by MARGIN (no runner-up passes), and is not
//      in a sound-alike pair (soundAlikePeople); with either test failed it is
//      suggested.
//   3. Below the cut-off, the voice stays unnamed.
//   4. One person best on two voices of one call: each of those voices is
//      suggested, none named (a split voice is not fixed here).
//   5. The pre-fill: on a calendar call where exactly one voice is left
//      unnamed and exactly one invitee has no print, that invitee is suggested
//      on that voice, if a person row names them. An invitee known only by an
//      address counts as one with no print.
// A prompt is needed unless every voice is named and the scope is known.
// With voice prints off nothing is ranked, every voice is unnamed, and the
// prompt is the one the member had before this step.
//
// CUTOFF, MARGIN and SOUND_ALIKE are provisional (set from the 11-30 score
// log; re-checked on the first LeadIQ members' calls).
//
// Ids and numbers only, in and out: names stay with the preview's
// inviteePeople, which the window reads.

'use strict';

const CUTOFF = 0.70;
const MARGIN = 0.10;
const SOUND_ALIKE = 0.70;

// The people in any sound-alike pair the score log shows before `before` (an
// ISO time), as a Set of person ids. From each voice first confirmed as X
// (voice-prints.js `confirmed` lines, a numbered voice only) whose `match` line
// for the same stem and voice has:
//   - Y (not X) as best or runner-up at SOUND_ALIKE or more: X and Y sound
//     alike;
//   - Y (not X) as best at CUTOFF or more: a correction, X and Y sound alike.
// The latest match line for a stem and voice is the one read.
function soundAlikePeople(lines, before, { soundAlike = SOUND_ALIKE, cutoff = CUTOFF } = {}) {
    const matchFor = new Map();
    for (const l of Array.isArray(lines) ? lines : []) {
        if (l && l.kind === 'match' && Number.isInteger(l.voice)) matchFor.set(`${l.stem}|${l.voice}`, l);
    }
    const firstConfirmed = new Map();
    for (const l of Array.isArray(lines) ? lines : []) {
        if (!l || l.kind !== 'confirmed' || !l.personId || !Number.isInteger(l.voice) || typeof l.at !== 'string') continue;
        const key = `${l.stem}|${l.voice}|${l.personId}`;
        const seen = firstConfirmed.get(key);
        if (!seen || l.at < seen.at) firstConfirmed.set(key, l);
    }
    const people = new Set();
    for (const c of firstConfirmed.values()) {
        if (!(c.at < before)) continue;
        const m = matchFor.get(`${c.stem}|${c.voice}`);
        if (!m) continue;
        for (const y of [m.best, m.runnerUp]) {
            if (!y || y.id === c.personId || typeof y.score !== 'number') continue;
            if (y.score >= soundAlike || (y === m.best && y.score >= cutoff)) {
                people.add(c.personId);
                people.add(y.id);
            }
        }
    }
    return people;
}

// One voice by rules 1 to 3. ranking: rankAmong over every print, best first.
function decideVoice(ranking, calendar, soundAlike, { cutoff, margin }) {
    const best = ranking[0] || null;
    if (!best) return { outcome: 'unnamed', personId: null, score: null, why: 'no_prints' };
    // Scores come rounded to 4 places (voice-match.js); the lead is compared in
    // those units, so 0.75 over 0.65 is a lead of 0.10, not 0.0999…
    const leads = (a, b) => !b || Math.round((a.score - b.score) * 10000) >= Math.round(margin * 10000);
    if (calendar) {
        const invited = new Set(calendar.inviteePersonIds);
        const among = ranking.filter((s) => invited.has(s.id));
        const top = among[0] || null;
        // Someone not invited scores above every invitee (Jon, 12-01): the
        // uninvited person is suggested and the voice is never named, even
        // when an invitee clears the cut-off and the margin.
        if (!invited.has(best.id) && best.score >= cutoff && (!top || best.score > top.score)) {
            const why = top && top.score >= cutoff ? 'uninvited_higher' : 'uninvited';
            return { outcome: 'suggested', personId: best.id, score: best.score, why };
        }
        if (top && top.score >= cutoff) {
            return leads(top, among[1])
                ? { outcome: 'named', personId: top.id, score: top.score, why: 'calendar' }
                : { outcome: 'suggested', personId: top.id, score: top.score, why: 'calendar_margin' };
        }
        return { outcome: 'unnamed', personId: null, score: best.score, why: 'below_cutoff' };
    }
    if (best.score < cutoff) return { outcome: 'unnamed', personId: null, score: best.score, why: 'below_cutoff' };
    if (!leads(best, ranking[1])) return { outcome: 'suggested', personId: best.id, score: best.score, why: 'margin' };
    if (soundAlike.has(best.id)) return { outcome: 'suggested', personId: best.id, score: best.score, why: 'sound_alike' };
    return { outcome: 'named', personId: best.id, score: best.score, why: 'off_calendar' };
}

// The whole call.
//   voices      [{ voiceIndex, ranking }], ranking from rankAmong (every print)
//   printsOn    voice prints on
//   printIds    the person ids with a print on this Mac
//   calendar    null off the calendar, or the preview's
//               { inviteePersonIds, inviteePeople: [{ personId, name }],
//                 unnamedCount } (unnamedCount: invitees known by address only)
//   soundAlike  soundAlikePeople's Set
//   scope       the capture's scope, or null when unknown
// -> { voices: [{ voiceIndex, outcome, personId, score, why }],
//      prompt: boolean, why: 'no_voices' | 'prints_off' | 'scope_unknown'
//      | 'voices_left' | 'all_named' }
function decideNaming({ voices, printsOn, printIds, calendar = null, soundAlike = new Set(), scope = null }, opts = {}) {
    const limits = { cutoff: opts.cutoff ?? CUTOFF, margin: opts.margin ?? MARGIN };
    const list = Array.isArray(voices) ? voices.filter((v) => v && Number.isInteger(v.voiceIndex)) : [];
    const out = list.map((v) => ({
        voiceIndex: v.voiceIndex,
        ...(printsOn
            ? decideVoice(Array.isArray(v.ranking) ? v.ranking : [], calendar, soundAlike, limits)
            : { outcome: 'unnamed', personId: null, score: null, why: 'prints_off' }),
    }));

    // Rule 4: one person on two voices.
    const count = new Map();
    for (const d of out) if (d.personId && d.outcome !== 'unnamed') count.set(d.personId, (count.get(d.personId) || 0) + 1);
    for (const d of out) {
        if (d.personId && d.outcome !== 'unnamed' && count.get(d.personId) > 1) {
            d.outcome = 'suggested';
            d.why = 'same_person_twice';
        }
    }

    // Rule 5: the pre-fill.
    if (printsOn && calendar) {
        const printed = new Set(printIds || []);
        const unprintedIds = (calendar.inviteePersonIds || []).filter((id) => !printed.has(id));
        const unprinted = unprintedIds.length + (Number.isInteger(calendar.unnamedCount) ? calendar.unnamedCount : 0);
        const left = out.filter((d) => d.outcome === 'unnamed');
        const named = new Set((calendar.inviteePeople || []).map((p) => p && p.personId));
        if (left.length === 1 && unprinted === 1 && unprintedIds.length === 1 && named.has(unprintedIds[0])) {
            // No score: the invitee has no print, and the voice's own best
            // score was someone else's.
            Object.assign(left[0], { outcome: 'suggested', personId: unprintedIds[0], score: null, why: 'prefill' });
        }
    }

    let why;
    if (out.length === 0) why = 'no_voices';
    else if (!printsOn) why = 'prints_off';
    else if (!out.every((d) => d.outcome === 'named')) why = 'voices_left';
    else if (!scope) why = 'scope_unknown';
    else why = 'all_named';
    return { voices: out, prompt: why !== 'all_named', why };
}

// What an answer with no window would name (main.js answerAutomatically), or
// why there must be none. Refused unless the decision asks no question and
// every voice is named with a person id (not_all_named), and unless nameOf
// gives each of those people a name with no @ (no_name). nameOf: person id ->
// name or null (the preview's invitees, then the voice prints' own names).
// -> { named: [{ voiceIndex, personId, name }] } or { refused }. The one place
// this module hands back names: they are the caller's own, passed through.
function planAutoAnswer(decision, nameOf) {
    const voices = decision && Array.isArray(decision.voices) ? decision.voices : [];
    if (!decision || decision.prompt !== false || voices.length === 0
        || voices.some((v) => !v || v.outcome !== 'named' || !v.personId)) return { refused: 'not_all_named' };
    const named = voices.map((v) => ({ voiceIndex: v.voiceIndex, personId: v.personId, name: nameOf(v.personId) }));
    if (named.some((v) => typeof v.name !== 'string' || !v.name.trim() || v.name.includes('@'))) return { refused: 'no_name' };
    return { named: named.map((v) => ({ ...v, name: v.name.trim() })) };
}

// The decision in the score log (voice-prints/scores.jsonl): one line per
// voice, beside the matcher's `match` lines and the `confirmed` lines, so the
// cut-off can be re-checked against what was decided:
//   { kind: 'decision', at, stem, voice, outcome, why, personId, score }
// Ids, numbers and the fixed words above only. store is voice-prints.js
// createVoicePrints(...); while voice prints are off nothing is written.
// -> { lines } or { skipped: 'off' }
function logDecision(store, stem, decision, now = () => new Date()) {
    if (!store.isEnabled()) return { skipped: 'off' };
    const at = now().toISOString();
    const lines = (decision && Array.isArray(decision.voices) ? decision.voices : []).map((d) => ({
        kind: 'decision', at, stem, voice: d.voiceIndex, outcome: d.outcome, why: d.why,
        personId: d.personId || null, score: typeof d.score === 'number' ? d.score : null,
    }));
    store.appendScoreLines(lines);
    return { lines: lines.length };
}

// The room's voices (SAA-405 P5 R2c, decided 12-08): a call that would be
// answered with no window is asked anyway when it has room voices to name and
// no member was picked, so "This is me" can be answered (why room_voices).
// With a member picked its room voices go to the tray's list only, and the
// decision stands. A decision that already asks is left as it is.
//   roomCount     room voices to name (micVoicesForPage's list)
//   memberPicked  mic-split-<stem>.json names the member's mic voice
function withRoomVoices(decision, { roomCount, memberPicked }) {
    if (!decision || decision.prompt) return decision;
    if (!(roomCount > 0) || memberPicked) return decision;
    return { ...decision, prompt: true, why: 'room_voices' };
}

module.exports = { CUTOFF, MARGIN, SOUND_ALIKE, soundAlikePeople, decideNaming, planAutoAnswer, logDecision, withRoomVoices };
