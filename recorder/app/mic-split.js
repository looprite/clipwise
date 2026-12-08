// The member's mic, split into voices (SAA-405 P3): which mic voice is the
// member's, whether the call was solo, and which voice each mic line goes to.
// decideMicSplit is pure: it reads no files and touches no store. It takes
// diarize's mic-only file (mic-diarize-<stem>.json, recorder/diarize
// --mic-only), the call's voices as the payload will send them, the
// transcript's segments and the member's own print (or null).
// writeMicSplitFor reads those files from the recordings folder and writes the
// result to mic-split-<stem>.json, which capture-payload.js sends as micSplit
// and voice-prints.js reads for the own print. afterPipelineInOrder is the
// order main.js runs at a pipeline exit: that file first, the own print after.
//
// Decided 12-05 and 12-06 (SAA-405):
//   Clusters   diarize reports every mic cluster: kept, under_min (under 15 s)
//              or bleed (a far-end voice heard through the room, 0.55 or more).
//              Only kept clusters become mic voices. No kept cluster means no
//              split at all: nothing is sent, as today.
//   Numbers    mic voices are numbered after the call's voices: the highest
//              voiceIndex the payload sends, or 0, plus 1, in label order.
//   Solo       exactly one kept cluster and none under 15 s: it is the member
//              and the call is solo, whether or not a print exists or matches
//              (decided 12-06, after the 11-30 replay: a single-call print
//              scored 0.62 against the member's own solo cluster).
//   Not solo   (two or more kept clusters, or one with any under 15 s) the
//              print picks the member: the kept cluster scoring 0.70 or more,
//              ahead of every other kept cluster by 0.10 or more (with one kept
//              cluster there is no lead to check).
//   Otherwise  no print, or no cluster that clears it: no member. The print is
//              never used on a solo call.
//   Scores     against the print are still computed for every kept cluster, for
//              the score log (never the day log), whichever rule picked the member.
//   Solo count kept clusters and under-15 s clusters. Bleed clusters don't
//              count: they are the far end, not a second person in the room.
//   Lines      not solo: a mic line goes to the member at more than 50% of its
//              length; to another voice only when it is the one other voice at
//              80% or more and the member has 20% or less (12-06); otherwise
//              to no voice (unmarked). Time in under-15 s and bleed segments is
//              nobody's, so it lowers every voice's share. Solo: every mic line
//              is the member's.
// The server decides what to do with it (MIC_VOICE_NAMING, and a stored
// mic_shared on an answer from before R6).
//
// Known limits, accepted as today's:
//   - Under solo, mic lines made of far-end echo still get the member's name.
//   - A voice FluidAudio merged into the member's cluster, or a turn under its
//     1 s minimum, goes with that cluster.
//
// Thresholds are compared with a 1e-9 allowance, so 0.80 - 0.70 counts as a
// 0.10 lead despite floating-point error. It moves no edge a measurement can
// reach: the checks put cases 0.0001 either side of each.

const fs = require('fs');
const path = require('path');

const MEMBER_MATCH = 0.70;
const MEMBER_LEAD = 0.10;
const MEMBER_LINE_SHARE = 0.5;   // more than
const OTHER_LINE_SHARE = 0.8;    // at least
const OTHER_LINE_MEMBER_MAX = 0.2; // at most, the member's share of a line given to another voice
const EPS = 1e-9;
const FILE_VERSION = 1;

function cosine(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) return null;
    let dot = 0, na = 0, nb = 0;
    for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
    const d = Math.sqrt(na) * Math.sqrt(nb);
    return d > 0 ? dot / d : null;
}

const round = (x) => (typeof x === 'number' ? Math.round(x * 10000) / 10000 : null);

// The first mic voice's number: after every call voice the payload sends.
function micVoiceBase(callVoices) {
    const ids = (Array.isArray(callVoices) ? callVoices : []).map((v) => v && v.voiceIndex).filter((n) => Number.isInteger(n));
    return (ids.length ? Math.max(...ids) : 0) + 1;
}

// Sorted, overlap-merged [start, end) in seconds.
function merged(ranges) {
    const s = ranges.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
    const out = [];
    for (const [a, b] of s) {
        if (out.length && a <= out[out.length - 1][1]) out[out.length - 1][1] = Math.max(out[out.length - 1][1], b);
        else out.push([a, b]);
    }
    return out;
}

function overlap(start, end, ranges) {
    let t = 0;
    for (const [a, b] of ranges) t += Math.max(0, Math.min(end, b) - Math.max(start, a));
    return t;
}

// Which member, if any, from the kept clusters' scores against the print.
function pickMember(scored) {
    const ranked = scored.filter((c) => c.score !== null).sort((a, b) => b.score - a.score);
    if (ranked.length === 0) return null;
    const best = ranked[0];
    if (best.score < MEMBER_MATCH - EPS) return null;
    // Every other kept cluster: one with no score can't be ranked, so it can't
    // be shown to trail, and no member is picked.
    if (scored.some((c) => c !== best && c.score === null)) return null;
    const second = ranked[1];
    if (second && best.score - second.score < MEMBER_LEAD - EPS) return null;
    return best;
}

// -> { split, lines, memberLabel, memberBy, counts, scores, reason }
//   split    null, or { voices: [{ voiceIndex, totalSeconds }], memberVoiceIndex, solo }
//   lines    { <transcript segment index>: voiceIndex } for the mic lines given a voice
//   memberBy 'solo', 'print', 'this_is_me' or null: how the member was picked
//   counts   for the day log, numbers and yes/no only
//   scores   kept clusters against the print: [{ voice, seconds, self }], self null without one
//   reason   why there is no split: 'no_voice' or 'unreadable'
//   memberLabel  the cluster the member said is theirs ("This is me", SAA-405
//            P5 R4), on a call that isn't solo: it is the member, memberBy
//            'this_is_me', and the lines follow from it by the rules above.
function decideMicSplit({ micDiarize, callVoices, segments, self, memberLabel = null }) {
    const empty = (reason, extra = {}) => ({
        split: null, lines: {}, memberLabel: null, voiceLabels: {}, memberBy: null, scores: [], reason,
        counts: { clusters: 0, kept: 0, under_min: 0, bleed: 0, own_print: !!self, member: false, member_by: 'none', solo: false,
            mic_lines: 0, member_lines: 0, other_lines: 0, unmarked: 0, ...extra },
    });
    if (!micDiarize || typeof micDiarize !== 'object' || micDiarize.error || !Array.isArray(micDiarize.clusters) || !Array.isArray(micDiarize.segments)) {
        return empty('unreadable');
    }
    const clusters = micDiarize.clusters.filter((c) => c && typeof c.label === 'string' && typeof c.totalSeconds === 'number');
    const kept = clusters.filter((c) => c.status === 'kept').sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
    const underMin = clusters.filter((c) => c.status === 'under_min').length;
    const bleed = clusters.filter((c) => c.status === 'bleed').length;
    const micLines = (Array.isArray(segments) ? segments : [])
        .map((s, i) => ({ s, i }))
        .filter(({ s }) => s && s.track === 'me');
    const base = { clusters: clusters.length, kept: kept.length, under_min: underMin, bleed, mic_lines: micLines.length };
    if (kept.length === 0) return empty('no_voice', { ...base, unmarked: micLines.length });

    const first = micVoiceBase(callVoices);
    const numbered = kept.map((c, k) => ({ ...c, voiceIndex: first + k }));
    const scored = numbered.map((c) => ({ ...c, score: self ? cosine(self, c.embedding) : null }));

    // memberBy: 'solo' (the one cluster), 'print' (picked by the print on a
    // call that isn't solo), 'this_is_me' (the member's own choice, R4) or
    // null. voice-prints.js reads it for the own print (P6), which takes only
    // solo and print: "This is me" adds nothing to it.
    const solo = kept.length === 1 && underMin === 0;
    let member = null;
    let memberBy = null;
    if (solo) { member = scored[0]; memberBy = 'solo'; }
    else if (memberLabel !== null) { member = scored.find((c) => c.label === memberLabel) || null; memberBy = member ? 'this_is_me' : null; }
    else if (self) { member = pickMember(scored); memberBy = member ? 'print' : null; }

    const rangesByLabel = new Map();
    for (const seg of micDiarize.segments) {
        if (!seg || typeof seg.start !== 'number' || typeof seg.end !== 'number') continue;
        rangesByLabel.set(seg.label, [...(rangesByLabel.get(seg.label) || []), [seg.start, seg.end]]);
    }
    for (const [label, r] of rangesByLabel) rangesByLabel.set(label, merged(r));

    const lines = {};
    let memberLines = 0, otherLines = 0;
    for (const { s, i } of micLines) {
        if (solo) { lines[i] = member.voiceIndex; memberLines++; continue; }
        const start = s.start_ms / 1000;
        const end = s.end_ms / 1000;
        const length = end - start;
        if (!(length > 0)) continue;
        const share = (c) => overlap(start, end, rangesByLabel.get(c.label) || []) / length;
        const memberShare = member ? share(member) : 0;
        if (member && memberShare > MEMBER_LINE_SHARE + EPS) { lines[i] = member.voiceIndex; memberLines++; continue; }
        // Another voice only when it is the one other voice at 80% or more and
        // the member has 20% or less (decided 12-06). FluidAudio runs with
        // exclusiveSegments, so labels shouldn't overlap and this changes
        // nothing; if they ever do, an overlapped line stays unmarked.
        const others = numbered.filter((c) => (!member || c.label !== member.label) && share(c) >= OTHER_LINE_SHARE - EPS);
        if (others.length === 1 && memberShare <= OTHER_LINE_MEMBER_MAX + EPS) { lines[i] = others[0].voiceIndex; otherLines++; }
    }

    return {
        split: {
            voices: numbered.map((c) => ({ voiceIndex: c.voiceIndex, totalSeconds: c.totalSeconds })),
            memberVoiceIndex: member ? member.voiceIndex : null,
            solo,
        },
        lines,
        memberLabel: member ? member.label : null,
        // Each mic voice's diarize cluster label (SAA-405 P5 R2b), so the
        // naming window can find its clips (mic-clips-<stem>.json is keyed by label).
        voiceLabels: Object.fromEntries(numbered.map((c) => [String(c.voiceIndex), c.label])),
        memberBy,
        scores: scored.map((c) => ({ voice: c.voiceIndex, seconds: round(c.totalSeconds), self: round(c.score) })),
        reason: null,
        counts: { ...base, own_print: !!self, member: member !== null, member_by: memberBy || 'none', solo,
            member_lines: memberLines, other_lines: otherLines, unmarked: micLines.length - memberLines - otherLines },
    };
}

// What main.js writes to mic-split-<stem>.json: numbers, yes/no, cluster
// labels and how the member was picked, never an embedding or a line's text.
// Written on every run (SAA-405 P5 R2b, decided 12-08), so the naming window
// can tell "no split" from "not yet": split null when there is none, and then
// `reason` too when the split could not be made (`failure`: diarize_failed or
// unreadable), none when it ran and found no voice or there was no mic.
// `labels` (voiceIndex -> cluster label) is for the naming window's clips; it
// and `reason` stay here: readMicSplitDoc sends neither.
function micSplitFileDoc(stem, decision, { failure = null } = {}) {
    if (!decision || !decision.split) {
        return {
            version: FILE_VERSION,
            stem,
            own_print: !!(decision && decision.counts && decision.counts.own_print),
            member_label: null,
            member_by: null,
            split: null,
            lines: {},
            ...(failure ? { reason: failure } : {}),
        };
    }
    return {
        version: FILE_VERSION,
        stem,
        own_print: decision.counts.own_print,
        member_label: decision.memberLabel,
        member_by: decision.memberBy,
        split: decision.split,
        lines: decision.lines,
        labels: decision.voiceLabels,
    };
}

// What capture-payload.js sends, from mic-split-<stem>.json, checked at send
// time against the call voices and segments that payload actually carries:
// -> { micSplit, lines } or null. Every rule the server's validation applies
// (server/src/routes/captures.ts, SAA-405 P4) is checked here, so a split the
// server would refuse is dropped and the capture still goes, as with no file.
//   voices      non-empty; each voiceIndex a positive integer, none twice;
//               totalSeconds a number, not negative
//   call voices no mic voice shares an index with one
//   member      null or one of the voices
//   solo        a boolean; true only with a member and exactly one voice
//   lines       every key the index of a mic (me) segment, every value one of
//               the voices
function readMicSplitDoc(doc, { callVoices = [], segments = [] } = {}) {
    if (!doc || typeof doc !== 'object' || doc.version !== FILE_VERSION || !doc.split || typeof doc.split !== 'object') return null;
    const s = doc.split;
    if (!Array.isArray(s.voices) || s.voices.length === 0 || s.voices.length > 64) return null;
    const ids = new Set();
    for (const v of s.voices) {
        if (!v || !Number.isInteger(v.voiceIndex) || v.voiceIndex < 1 || ids.has(v.voiceIndex)) return null;
        if (typeof v.totalSeconds !== 'number' || !Number.isFinite(v.totalSeconds) || v.totalSeconds < 0) return null;
        ids.add(v.voiceIndex);
    }
    const callIds = new Set((Array.isArray(callVoices) ? callVoices : []).map((v) => v && v.voiceIndex));
    if ([...ids].some((n) => callIds.has(n))) return null;
    if (!(s.memberVoiceIndex === null || ids.has(s.memberVoiceIndex))) return null;
    if (typeof s.solo !== 'boolean') return null;
    if (s.solo && !(s.memberVoiceIndex !== null && ids.size === 1)) return null;
    const lines = doc.lines === undefined ? {} : doc.lines;
    if (!lines || typeof lines !== 'object' || Array.isArray(lines)) return null;
    for (const [key, value] of Object.entries(lines)) {
        if (!/^(0|[1-9]\d*)$/.test(key)) return null;
        const seg = segments[Number(key)];
        if (!seg || seg.track !== 'me') return null;
        if (!ids.has(value)) return null;
    }
    return {
        micSplit: { voices: s.voices.map((v) => ({ voiceIndex: v.voiceIndex, totalSeconds: v.totalSeconds })), memberVoiceIndex: s.memberVoiceIndex, solo: s.solo },
        lines,
    };
}

// The call's voices as capture-payload.js sends them: diarize-<stem>.json's,
// when it is there with no error (capture-payload.js applies the same test);
// otherwise none, and the mic voices are numbered from 1. The one read for
// the pipeline exit's split and for "This is me" (R4), so the split made again
// numbers its voices as the first did.
function callVoicesFor(outdir, stem) {
    try {
        const d = JSON.parse(fs.readFileSync(path.join(outdir, `diarize-${stem}.json`), 'utf8'));
        if (!d.error && Array.isArray(d.voices) && Array.isArray(d.segments)) return d.voices.map((v) => ({ voiceIndex: v.voiceIndex, totalSeconds: v.totalSeconds }));
    } catch {}
    return [];
}

// One capture's mic split, from its files in `outdir`, written to
// mic-split-<stem>.json (mode 600) on every run: split null when there is none
// (micSplitFileDoc). Any earlier file is removed first, so a file is always
// this run's; only a write that fails leaves none. Never throws.
// -> { decision, sent, reason, modelRevision }
//   sent    true when the file holds a split
//   reason  why it holds none: no_voice, no_mic, diarize_failed or unreadable
//           (the last two also written into the file as its `reason`), or
//           write_failed when the file could not be written (none is left)
const SPLIT_FAILURES = new Set(['diarize_failed', 'unreadable']);
function writeMicSplitFor({ outdir, stem, self = null }) {
    const file = path.join(outdir, `mic-split-${stem}.json`);
    const write = (doc) => {
        try {
            fs.writeFileSync(file, JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 });
            fs.chmodSync(file, 0o600);
            return true;
        } catch {
            try { fs.rmSync(file, { force: true }); } catch {}
            return false;
        }
    };
    const none = (reason, modelRevision = null, decision = decideMicSplit({ micDiarize: null, callVoices: [], segments: [], self })) => {
        const wrote = write(micSplitFileDoc(stem, decision, { failure: SPLIT_FAILURES.has(reason) ? reason : null }));
        return { decision, sent: false, reason: wrote ? reason : 'write_failed', modelRevision };
    };
    try { fs.rmSync(file, { force: true }); } catch {}
    const readIn = (name) => JSON.parse(fs.readFileSync(path.join(outdir, name), 'utf8'));
    let micDiarize;
    try {
        micDiarize = readIn(`mic-diarize-${stem}.json`);
    } catch (err) {
        if (err.code !== 'ENOENT') return none('unreadable');
        // No file: capture-cli.ts recorded why (no 16k mic, or the tool failed).
        let why = null;
        try {
            const d = readIn(`pipeline-${stem}.json`).steps.diarize.detail;
            why = d && d.mic_split ? d.mic_split.reason : null;
        } catch {}
        return none(why === 'no_mic' ? 'no_mic' : 'diarize_failed');
    }
    if (!micDiarize || micDiarize.error) return none('diarize_failed');
    let segments;
    try { segments = readIn(`transcript-${stem}.json`).segments; } catch { return none('unreadable'); }
    // The call's voices as capture-payload.js sends them.
    const callVoices = callVoicesFor(outdir, stem);
    const decision = decideMicSplit({ micDiarize, callVoices, segments, self });
    const modelRevision = typeof micDiarize.modelRevision === 'string' ? micDiarize.modelRevision : null;
    if (!decision.split) return none(decision.reason || 'no_voice', modelRevision, decision);
    if (!write(micSplitFileDoc(stem, decision))) return { decision, sent: false, reason: 'write_failed', modelRevision };
    return { decision, sent: true, reason: null, modelRevision };
}

// "This is me" (SAA-405 P5 R4, decided 12-07 and 12-08): the member says which
// room voice is theirs, on a call whose split has no member and isn't solo.
// The split is made again from the same files with that voice's cluster as the
// member (decideMicSplit memberLabel), so its lines follow the >50% rule, not
// only the member's number; the voices and their seconds must come out as the
// file has them (the server's test for a repeat, memberSetSplit). The file is
// replaced whole (temp file, then rename; mode 600), keeping its own_print, or
// left as it was. Never throws.
// -> { set, reason, decision }
//   reason  null when set; not_offered (no split with labels, a member already,
//           solo, or not one of its voices), unreadable (a file it needs),
//           changed (the split made again differs), write_failed
function setMemberFor({ outdir, stem, voiceIndex }) {
    const file = path.join(outdir, `mic-split-${stem}.json`);
    const no = (reason, decision = null) => ({ set: false, reason, decision });
    const readIn = (name) => JSON.parse(fs.readFileSync(path.join(outdir, name), 'utf8'));
    let doc;
    try { doc = readIn(`mic-split-${stem}.json`); } catch { return no('not_offered'); }
    const s = doc && doc.split;
    if (!s || !Array.isArray(s.voices) || !doc.labels || typeof doc.labels !== 'object') return no('not_offered');
    if (s.memberVoiceIndex !== null || s.solo !== false) return no('not_offered');
    if (!Number.isInteger(voiceIndex) || !s.voices.some((v) => v && v.voiceIndex === voiceIndex)) return no('not_offered');
    const label = doc.labels[String(voiceIndex)];
    if (typeof label !== 'string') return no('not_offered');
    let micDiarize, segments;
    try {
        micDiarize = readIn(`mic-diarize-${stem}.json`);
        segments = readIn(`transcript-${stem}.json`).segments;
    } catch { return no('unreadable'); }
    if (!micDiarize || micDiarize.error || !Array.isArray(micDiarize.clusters) || !Array.isArray(micDiarize.segments) || !Array.isArray(segments)) return no('unreadable');
    const callVoices = callVoicesFor(outdir, stem);
    const decision = decideMicSplit({ micDiarize, callVoices, segments, self: null, memberLabel: label });
    const key = (voices) => JSON.stringify(voices.map((v) => [v.voiceIndex, v.totalSeconds]));
    if (!decision.split || decision.split.solo !== false || decision.split.memberVoiceIndex !== voiceIndex || key(decision.split.voices) !== key(s.voices)) return no('changed', decision);
    const next = { ...micSplitFileDoc(stem, decision), own_print: doc.own_print === true };
    const tmp = `${file}.tmp`;
    try {
        fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
        fs.chmodSync(tmp, 0o600);
        fs.renameSync(tmp, file);
    } catch {
        try { fs.rmSync(tmp, { force: true }); } catch {}
        return no('write_failed', decision);
    }
    return { set: true, reason: null, decision };
}

// The score log's line for one capture's split (voice-prints.js scores.jsonl):
// voice numbers, seconds and scores against the print, how the member was
// picked, and the lead over the runner-up. No person id, name or embedding.
// null without a print or without a split.
function micMatchScoreLine({ stem, decision, modelRevision, at }) {
    if (!decision || !decision.split || !decision.counts.own_print) return null;
    const ranked = decision.scores.map((s) => s.self).filter((x) => typeof x === 'number').sort((a, b) => b - a);
    return {
        kind: 'mic_match', at, stem, modelRevision,
        clusters: decision.scores.map((s) => ({ voice: s.voice, seconds: s.seconds, self: s.self })),
        member: decision.split.memberVoiceIndex,
        member_by: decision.memberBy,
        solo: decision.split.solo,
        lead: ranked.length >= 2 ? round(ranked[0] - ranked[1]) : null,
    };
}

// At a capture's pipeline exit, normal or recovery (main.js): the mic split is
// written before the own print is taken, because the own print reads it
// (decided 12-06). Each is main.js's own function, which does not throw.
function afterPipelineInOrder(stem, { writeMicSplit, voicePrintsAfter }) {
    writeMicSplit(stem);
    voicePrintsAfter(stem);
}

module.exports = {
    MEMBER_MATCH, MEMBER_LEAD, MEMBER_LINE_SHARE, OTHER_LINE_SHARE,
    micVoiceBase, decideMicSplit, micSplitFileDoc, readMicSplitDoc,
    writeMicSplitFor, setMemberFor, micMatchScoreLine, afterPipelineInOrder,
};
