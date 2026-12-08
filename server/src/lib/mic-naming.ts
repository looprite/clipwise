// The member's mic, split by voice on the Mac (SAA-405 P4), and the server-side
// switch that decides whether that split names anyone. Database-free.
//
// The switch: MIC_VOICE_NAMING, read from the environment each time a call is
// named, so a flip (fly secrets set, which restarts the machine) applies to every
// read after it, past calls included (Jon, 12-06: read time, no column). Only the
// exact value "name" names; unset, empty, "log_only" or anything else is log_only.
//
// What a capture with a split stores (routes/captures.ts): every mic line stays on
// the call's one `me` speaker row, exactly as without a split, and the split goes
// in recordings.metadata.mic_split as numbers only:
//   { version: 1, solo, member, voices: [{ voiceIndex, totalSeconds }],
//     lines: { "<order_index>": voiceIndex } }
// lines lists the marked mic lines by their stored order_index (their place among
// the kept lines); an unmarked mic line is not listed. Names given to the other
// mic voices go in recordings.metadata.mic_voice_names, { "<voiceIndex>": name },
// whatever the switch says; they are read only under name.
//
// So under log_only, and on any call without a split, naming reads exactly the
// rows it read before P4. Under name, applyMicSplit relabels mic lines before
// resolveSpeakerNames (lib/transcript-file.ts):
//   - the box "Someone else spoke into my mic" ticked: nothing changes, and every
//     mic line stays Unattributed, split or not (decision 6, 12-05; Jon, 12-06 A);
//   - solo (set by the Mac, never inferred here; decisions 1 and 8): nothing
//     changes, so every mic line gets the host's name as today;
//   - otherwise the member's lines stay on `me` (the host's name, as today),
//     another mic voice k's lines take the label "mic:k" (its stored name, else
//     "Unnamed voice k"), and an unmarked mic line takes no label (Unattributed).
// "mic:k" exists only in memory, between here and resolveSpeakerNames: it is never
// stored and never shown.

import type { FileSegment } from "./transcript-file.js";

export type MicNamingMode = "log_only" | "name";

export const MIC_NAMING_ENV = "MIC_VOICE_NAMING";

export function micNamingMode(): MicNamingMode {
  return (process.env[MIC_NAMING_ENV] ?? "").trim() === "name" ? "name" : "log_only";
}

// The value as it was set, for the startup line only: whether it was recognised.
export function describeMicNamingSetting(): string {
  const raw = process.env[MIC_NAMING_ENV];
  const mode = micNamingMode();
  if (raw === undefined || raw.trim() === "" || raw.trim() === mode) return `mic naming: ${mode}`;
  return `mic naming: ${mode} (${MIC_NAMING_ENV} unrecognised)`;
}

export const MIC_LABEL_PATTERN = /^mic:(\d+)$/;
export const micLabel = (voiceIndex: number): string => `mic:${voiceIndex}`;

export type StoredMicSplit = {
  version: 1;
  solo: boolean;
  member: number | null;
  voices: Array<{ voiceIndex: number; totalSeconds: number }>;
  lines: Record<string, number>;
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// The stored split, or null for a call without one (or one this code can't read).
export function micSplitIn(metadata: unknown): StoredMicSplit | null {
  const split = isObj(metadata) ? metadata.mic_split : undefined;
  if (!isObj(split) || split.version !== 1 || !isObj(split.lines) || !Array.isArray(split.voices)) return null;
  return split as unknown as StoredMicSplit;
}

export function micVoiceNamesIn(metadata: unknown): Record<string, string> {
  const names = isObj(metadata) ? metadata.mic_voice_names : undefined;
  if (!isObj(names)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(names)) if (typeof v === "string") out[k] = v;
  return out;
}

// The split as stored, from the request's micSplit and the kept lines (the lines
// ingest stores, in order; each one's order_index is its place in this array).
export function buildMicSplit(
  micSplit: { solo: boolean; memberVoiceIndex: number | null; voices: Array<{ voiceIndex: number; totalSeconds: number }> },
  kept: Array<{ track: "me" | "them"; voiceIndex?: number }>,
): StoredMicSplit {
  const lines: Record<string, number> = {};
  kept.forEach((s, idx) => {
    if (s.track === "me" && s.voiceIndex !== undefined) lines[String(idx)] = s.voiceIndex;
  });
  return {
    version: 1,
    solo: micSplit.solo,
    member: micSplit.memberVoiceIndex,
    voices: micSplit.voices.map((v) => ({ voiceIndex: v.voiceIndex, totalSeconds: v.totalSeconds })),
    lines,
  };
}

// Counts for the one log line per capture: never a line's text, never a name.
export function describeMicSplit(split: StoredMicSplit, kept: Array<{ track: "me" | "them" }>, micShared: boolean, mode: MicNamingMode): string {
  let micLines = 0;
  let member = 0;
  let other = 0;
  kept.forEach((s, idx) => {
    if (s.track !== "me") return;
    micLines++;
    const v = split.lines[String(idx)];
    if (v === undefined) return;
    if (v === split.member) member++;
    else other++;
  });
  return `mode=${mode} mic_lines=${micLines} member=${member} other_voice=${other} unmarked=${micLines - member - other} voices=${split.voices.length} solo=${split.solo} mic_shared=${micShared}`;
}

// The segments as naming should see them under the switch read now. Unchanged
// (the same array) unless the switch says name, the call has a split, the box is
// not ticked (micShared: ingest/identity.ts micSharedIn, which the caller already
// reads) and the split is not solo.
export function applyMicSplit<S extends FileSegment & { orderIndex: number }>(segments: S[], metadata: unknown, micShared: boolean, mode: MicNamingMode = micNamingMode()): S[] {
  if (mode !== "name") return segments;
  const split = micSplitIn(metadata);
  if (!split || split.solo || micShared) return segments;
  const names = micVoiceNamesIn(metadata);
  return segments.map((s) => {
    if (s.speakerLabel !== "me") return s;
    const v = split.lines[String(s.orderIndex)];
    if (v !== undefined && v === split.member) return s;
    if (v !== undefined) return { ...s, speakerLabel: micLabel(v), speakerDisplayName: names[String(v)] ?? null };
    return { ...s, speakerLabel: null, speakerDisplayName: null };
  });
}

// The other mic voices' names after one voice-names answer, by applyVoiceNames'
// rules (ingest/voice-names.ts): a name already there is kept unless the answer is
// a rename; a rename to "Not sure" clears it; "Not sure" otherwise leaves the voice
// unnamed. Only the split's other voices: the member's index, and an index that is
// not a mic voice (a call voice's, which applyVoiceNames names), are left alone.
// Kept whatever the switch says (Jon, 12-06: stored under log_only, shown after the
// flip). -> the names as they now stand, or null when nothing changed.
export function nextMicVoiceNames(
  current: Record<string, string>,
  answer: { voices?: Array<{ voiceIndex: number; name?: string | null }> | null; rename?: boolean },
  split: StoredMicSplit,
): Record<string, string> | null {
  const others = new Set(split.voices.map((v) => v.voiceIndex).filter((i) => i !== split.member));
  const next: Record<string, string> = { ...current };
  let changed = false;
  for (const entry of answer.voices ?? []) {
    if (!others.has(entry.voiceIndex)) continue;
    const key = String(entry.voiceIndex);
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    if (!name) {
      if (answer.rename === true && key in next) {
        delete next[key];
        changed = true;
      }
      continue;
    }
    if (key in next && answer.rename !== true) continue;
    if (next[key] !== name) {
      next[key] = name;
      changed = true;
    }
  }
  return changed ? next : null;
}

// "This is me" (SAA-405 P5, S1): the split a repeat stores in place of the stored
// one, or null to keep the stored one. Only when the stored split has no member and
// is not solo, and the incoming one lists the same voices with the same
// totalSeconds, names one of them as the member (checked here, not left to the
// route's validation; a null member is none of them, so it is refused by the same
// test), and is not solo either: solo is the Mac's rule at capture time, never set
// by a later answer. The incoming lines are the request's own, validated against
// its voices (captures.ts superRefine) and numbered from the same kept lines (the
// caller checks the excluded tracks).
export function memberSetSplit(stored: StoredMicSplit | null, incoming: StoredMicSplit | null): StoredMicSplit | null {
  if (!stored || !incoming) return null;
  if (stored.member !== null) return null;
  if (stored.solo !== false) return null;
  if (incoming.solo !== false) return null;
  const key = (s: StoredMicSplit): string =>
    JSON.stringify(s.voices.map((v) => [v.voiceIndex, v.totalSeconds]).sort((a, b) => a[0] - b[0]));
  if (key(stored) !== key(incoming)) return null;
  if (!incoming.voices.some((v) => v.voiceIndex === incoming.member)) return null;
  return incoming;
}
