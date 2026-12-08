// POST /captures: the recorder hands over one finished capture, and the server
// stores it as a recording owned by whoever the token says.
//
// This is what ingest/clipwise.ts does from the Mac's disk, as an endpoint: one
// transcript, its segments and speakers, the capture's provenance, and the
// identity answer if there is one, and the recording-notice acknowledgement the
// capture started under. Differences that are on purpose:
//   - the account and the owner come from the token (a capture token, SAA-244),
//     never from the body; the server sets source, title placeholder, slug,
//     status and visibility;
//   - the slug is clipwise-capture-<stem>-<first 8 hex of captureId>. The stem is
//     a start time to the second, so two members starting in the same second
//     used to collide on recordings_slug_idx, and every retry collided again;
//   - it is idempotent on (account, source, source_id), enforced by the unique
//     index recordings_account_source_idx and not by read-then-insert.
//
// A repeat of a capture already stored:
//   same content          200 {created:false}; nothing written, except that an
//                         identity answer or voice names the stored capture does
//                         not have yet are applied, once, and that a mic split
//                         naming the member where the stored one named none
//                         replaces it ("This is me", SAA-405 P5: lib/mic-naming.ts
//                         memberSetSplit). Its other voice data and notice stamp
//                         are not read: both were taken from the first request
//   different segments    409 capture_content_conflict; the row is unchanged
//   another member's id   409 capture_id_taken; the row is unchanged
//   a stale correction    409 identity_correction_stale: identity.corrects is not
//                         the answer stored (SAA-258); nothing written
// A correction that is not stale replaces the stored answer: attendees, me and
// them, scope (ingest/identity.ts applyIdentityCorrection).
// inviteeNames, the invitees the member named once in the prompt (SAA-221), are
// applied on the first request and on every repeat, after the identity answer
// (ingest/invitee-names.ts; idempotent). They are never stored in the
// recording's metadata, and only their counts are logged: they pair an address
// with a name.
// Guest attendee rows are linked to people (SAA-260 step 2,
// ingest/attendee-people.ts) in the same transaction, in this order: the
// answer's own personIds, then inviteeNames by address, then the same-name rule
// for the rest; then voice names, which copy the attendee's person. Only a
// request that applies an answer, a correction or inviteeNames links anything,
// so a plain retry creates no person. A correction then deletes each person it
// released that nothing points at any more, with an address or without
// (SAA-243 item 4). Every request, first send or repeat, also deletes a person
// inviteeNames created that no row points at once its linking is done.
// Both replies, 201 and 200, carry `people`: each Voice N's person and, with no
// Voice rows, the one guest's for `them` (ingest/attendee-people.ts
// voicePeopleFor). Ids only. The recorder's voice-print store on the Mac
// enrols from it (SAA-260 step 3); nothing about a voice comes back.
// calendarPreview is what POST /captures/calendar-preview answered at stop: the
// event id it found, or null for none (SAA-260 step 5). Stored on the first
// request only, as metadata.calendar_preview.event_id; a capture sent without it
// stores no calendar_preview. The match job compares it with the event it finds
// and logs the outcome (pipeline/match-calendar.ts).
// "Same content" is a SHA-256 of the segments as sent, without their voice indexes
// (metadata.capture.content_hash).
//
// A new capture is stored ready: status, duration_sec and ended_at (SAA-370 step
// 1, pipeline/ready.ts READY_COLUMNS). The embed_lines job for its transcript
// windows (SAA-370 step 2) is queued in the same transaction as the capture, and
// so is a calendar match job when the owner has a calendar connected (SAA-227
// part F). No extraction job is queued: extraction is off (SAA-370 step 3). The
// end of the request is afterStore(): answer 201, then wake the worker. A repeat
// creates no job.

import { createHash } from "node:crypto";
import type { RequestHandler, Response } from "express";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { accessOf } from "../access/authenticate.js";
import { db, schema } from "../db/index.js";
import { CLIPWISE_SOURCE, titlePlaceholderFor } from "../ingest/clipwise.js";
import { refreshFallbackTitle } from "../ingest/title.js";
import {
  applyIdentity,
  applyIdentityCorrection,
  applyScope,
  applySpeakerNames,
  identityAlreadyApplied,
  identityCorrectionStale,
  micSharedIn,
  storeIdentityMetadata,
  type IdentityAnswer,
} from "../ingest/identity.js";
import { READY_COLUMNS } from "../pipeline/ready.js";
import { applyInviteeNames, describeInviteeNames, ownerAddressesFor } from "../ingest/invitee-names.js";
import {
  chosenPeople,
  describeLinking,
  dropReleasedPeople,
  hostKeysForCapture,
  linkAttendeePeople,
  lockNames,
  voicePeopleFor,
  type VoicePeople,
} from "../ingest/attendee-people.js";
import { applyVoiceNames, storeMicVoiceNames, storeVoiceNamesMetadata, voiceNamesAlreadyApplied, type VoiceNamesAnswer } from "../ingest/voice-names.js";
import { countObservedFidelity, sourceFidelitySchema } from "../lib/fidelity.js";
import { asyncHandler, HttpError, parseBody } from "../lib/http.js";
import { buildMicSplit, describeMicSplit, memberSetSplit, micNamingMode, micSplitIn, micVoiceNamesIn, nextMicVoiceNames, type StoredMicSplit } from "../lib/mic-naming.js";
import { slugify } from "../lib/slug.js";
import { BANDS, TRACK_LABELS, TRACK_NAMES, TRACK_VERDICTS } from "../pipeline/classify-capture.js";
import { voiceLabel } from "../pipeline/diarize.js";
import { enqueueJob } from "../jobs/enqueue.js";
import { wakeWorker } from "../jobs/registry.js";

const trackSchema = z.enum(["me", "them"]);

// voiceIndex: the diarized voice the Mac assigned a `them` segment to (SAA-227
// decision 1); absent when no voice covers most of it. On a `me` segment, only
// with micSplit below (SAA-405 P4): the mic voice the Mac assigned it to.
// Strict, like the voice entries below: what diarize knows beyond the index and
// the totals (turn times, clip ranges, embeddings) never comes in, and a body
// carrying it is refused rather than quietly stripped.
const segmentSchema = z
  .object({
    track: trackSchema,
    startMs: z.number().nonnegative(),
    endMs: z.number().nonnegative(),
    text: z.string(),
    voiceIndex: z.number().int().positive().optional(),
  })
  .strict();

const voiceSchema = z.object({ voiceIndex: z.number().int().positive(), totalSeconds: z.number().nonnegative() }).strict();

// The member's mic, split by voice on the Mac (SAA-405 P4): its presence is the
// marker that the split ran. voices are the mic's voices, numbered apart from the
// call's (a voice-names entry then names exactly one voice); memberVoiceIndex is
// the one that matched the member's own print, null for none; solo is the Mac's
// solo rule (decisions 1 and 8), never inferred here. Stored as
// metadata.mic_split; whether it names anyone is the server's switch
// (lib/mic-naming.ts), read when the call is read.
const micSplitSchema = z
  .object({
    voices: z.array(voiceSchema).max(64),
    memberVoiceIndex: z.number().int().positive().nullable(),
    solo: z.boolean(),
  })
  .strict();

// The recorder's identity answer (ingest/identity.ts IdentityAnswer), as the
// prompt writes it.
const identitySchema = z.object({
  identity_version: z.number().int().optional(),
  recording_id: z.string().max(64).optional(),
  stem: z.string().max(200).optional(),
  answered_at: z.string().max(64).optional(),
  self: z
    .object({ name: z.string().max(256).nullable().optional(), source: z.string().max(64).optional() })
    .nullable()
    .optional(),
  // personId (SAA-260 step 2): used only when the caller may see that person
  // (ingest/attendee-people.ts chosenPeople); otherwise the name is resolved.
  guests: z
    .array(z.object({ name: z.string().max(256).nullable().optional(), personId: z.string().uuid().optional() }))
    .max(50)
    .nullable()
    .optional(),
  scope: z.enum(["work", "personal"]).nullable().optional(),
  corrects: z.string().max(64).optional(),
  // "Someone else spoke into my mic" (ingest/identity.ts IdentityAnswer).
  mic_shared: z.boolean().optional(),
});

// The recorder's voice-naming answer (ingest/voice-names.ts VoiceNamesAnswer), as
// identity-rules.js buildVoiceNamesDoc builds it. answered_at is required: it is
// what makes a repeat of the same answer a no-op (voiceNamesAlreadyApplied).
const voiceNamesSchema = z.object({
  voice_names_version: z.number().int().optional(),
  recording_id: z.string().max(64).optional(),
  stem: z.string().max(200).optional(),
  answered_at: z.string().max(64),
  voices: z.array(z.object({ voiceIndex: z.number().int().positive(), name: z.string().max(256).nullable().optional() })).max(64),
  rename: z.boolean().optional(),
});

// The invitees named once in the prompt (SAA-221), as identity-rules.js
// buildInviteeNamesDoc builds them. Strict: an address and a name, nothing else.
const inviteeNameSchema = z.object({ email: z.string().email().max(320), name: z.string().min(1).max(256) }).strict();
const inviteeNamesSchema = z.array(inviteeNameSchema).max(50);

// capture.tracks is the capture manifest's `tracks`, as the recorder writes it:
// recorder/app/main.js buildManifest (:466-502) makes the array of two, one per
// track, and the stop-time readbacks add to each: finalizeMicFormat (:566-583,
// frames, data_bytes and duration_s from the finished WAV) and the tap's
// (:640-654, duration_s is null when the length could not be worked out). The
// fields below are the ones always there at the start (the first six) and the ones
// the server reads or that are numbers by construction; everything else the
// recorder adds is kept as sent. READY_COLUMNS reads duration_s
// (pipeline/ready.ts CAPTURE_DURATION_SEC), so a value that is not a number is
// refused here and never stored.
const manifestTrackSchema = z
  .object({
    track: z.enum(["system", "mic"]),
    file: z.string().max(512),
    encoding: z.string().max(32),
    container: z.string().max(32),
    sample_rate: z.number(),
    sample_rate_source: z.string().max(64),
    channels: z.number().int().optional(),
    device_name: z.string().max(512).nullable().optional(),
    device_uid: z.string().max(512).nullable().optional(),
    frames: z.number().int().nonnegative().nullable().optional(),
    data_bytes: z.number().int().nonnegative().nullable().optional(),
    duration_s: z.number().nonnegative().nullable().optional(),
  })
  .passthrough();
const manifestTracksSchema = z.array(manifestTrackSchema).max(8);

// classification.tracks is pipeline/classify-capture.ts's CaptureClassification
// .tracks: one TrackReport per input track, keyed tap and mic. deniedTrack below
// reads tap.verdict and mic.verdict.
const trackReportSchema = z
  .object({
    track: z.enum(TRACK_NAMES),
    label: z.enum(TRACK_LABELS),
    band: z.enum(BANDS),
    verdict: z.enum(TRACK_VERDICTS),
    permission: z.string().max(64),
    rms: z.number(),
    peak: z.number(),
    nonzero_fraction: z.number(),
    duration_s: z.number(),
    gaps: z.array(z.object({ start_s: z.number(), end_s: z.number(), duration_s: z.number() })).max(10_000),
    note: z.string().max(4000),
  })
  .passthrough();
const classificationTracksSchema = z.object({ tap: trackReportSchema, mic: trackReportSchema }).passthrough();

const captureSchema = z.object({
  // Manifest ids are uppercase UUIDs (recorder/app/main.js); the check is
  // case-insensitive and the id is stored as sent, as ingest stores it.
  captureId: z.string().uuid(),
  startedAt: z.string().datetime({ offset: true }),
  stem: z.string().min(1).max(200),
  engine: z.string().min(1).max(64),
  model: z.string().max(256),
  language: z.string().max(16).optional(),
  segments: z.array(segmentSchema),
  sourceFidelity: sourceFidelitySchema,
  classification: z.object({
    verdict: z.string().max(64),
    concern: z.boolean(),
    reason: z.string().max(4000),
    excludedLabels: z.array(trackSchema),
    tracks: classificationTracksSchema.optional(),
    thresholds: z.unknown().optional(),
  }),
  capture: z.object({
    tracks: manifestTracksSchema.optional(),
    permissions: z.object({ tap: z.string().max(32).optional(), mic: z.string().max(32).optional() }),
    triggerApp: z.object({ key: z.string().max(128).optional(), name: z.string().max(256).optional() }).nullable(),
  }),
  content: z.unknown().optional(),
  aec: z.unknown().optional(),
  autostop: z.unknown().optional(),
  identity: identitySchema.optional(),
  // The recording-notice acknowledgement in force when the capture started
  // (SAA-227 part I): consent.json's version and acknowledged_at, copied into the
  // manifest at start. Strict, so nothing else rides along with it.
  notice: z
    .object({ version: z.number().int().min(1), acknowledgedAt: z.string().datetime({ offset: true }) })
    .strict()
    .optional(),
  // Each voice diarize kept, with its total seconds. A segment's voiceIndex must
  // name one of them, and only a `them` segment carries one.
  voices: z.array(voiceSchema).max(64).optional(),
  // Names for the voices, once the person has given them (SAA-227 decision 3).
  // Applied after the split on a first request, and on a repeat.
  voiceNames: voiceNamesSchema.optional(),
  inviteeNames: inviteeNamesSchema.optional(),
  // The preview's answer at stop (SAA-260 step 5): its eventId, null for none.
  calendarPreview: z.object({ eventId: z.string().min(1).max(1024).nullable() }).strict().optional(),
  micSplit: micSplitSchema.optional(),
}).superRefine((body, ctx) => {
  const listed = new Set((body.voices ?? []).map((v) => v.voiceIndex));
  if (listed.size !== (body.voices ?? []).length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["voices"], message: "a voiceIndex is listed twice" });
  }
  const mic = body.micSplit;
  const micListed = new Set((mic?.voices ?? []).map((v) => v.voiceIndex));
  if (mic) {
    if (micListed.size !== mic.voices.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["micSplit", "voices"], message: "a voiceIndex is listed twice" });
    }
    if ([...micListed].some((v) => listed.has(v))) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["micSplit", "voices"], message: "a mic voice shares its index with a call voice" });
    }
    if (mic.memberVoiceIndex !== null && !micListed.has(mic.memberVoiceIndex)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["micSplit", "memberVoiceIndex"], message: "not one of the listed mic voices" });
    }
    if (mic.solo && (mic.memberVoiceIndex === null || mic.voices.length !== 1)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["micSplit", "solo"], message: "a solo split has exactly one mic voice, the member's" });
    }
  }
  body.segments.forEach((s, i) => {
    if (s.voiceIndex === undefined) return;
    if (s.track !== "them") {
      if (!mic) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["segments", i, "voiceIndex"], message: "only a them segment has a voice" });
      } else if (!micListed.has(s.voiceIndex)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["segments", i, "voiceIndex"], message: "not one of the listed mic voices" });
      }
    } else if (!listed.has(s.voiceIndex)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["segments", i, "voiceIndex"], message: "not one of the listed voices" });
    }
  });
});

type Stored = {
  recordingId: string;
  transcriptId: string;
  slug: string;
  segmentCount: number;
  excluded: { turnCount: number; bodyChars: number };
  identityApplied: boolean;
};

// What happens once a capture is stored and its jobs committed: the recorder is
// told, then the worker is woken in this process. Ids only in the log.
function afterStore(res: Response, stored: Stored, people: VoicePeople, matchJobId: string | null, embedJobId: string | null): void {
  res.status(201).json({ created: true, ...stored, people });
  logQueued(matchJobId, stored.recordingId, "match");
  logQueued(embedJobId, stored.recordingId, "embed_lines");
  wakeWorker();
}

function logQueued(jobId: string | null, recordingId: string, kind: string): void {
  if (jobId) console.log(`jobs: ${jobId} recording=${recordingId} kind=${kind} queued`);
}

// The first 8 hex digits of the capture id, lowercase.
const idPrefix = (captureId: string): string => captureId.replace(/-/g, "").slice(0, 8).toLowerCase();
export const captureSlug = (stem: string, captureId: string): string =>
  `clipwise-capture-${slugify(stem)}-${idPrefix(captureId)}`;

// A permission the user denied is not the same as a quiet meeting
// (SAA-150/183): see ingest/clipwise.ts, which has the same refusal.
function deniedTrack(tracks: unknown): "tap" | "mic" | null {
  if (!tracks || typeof tracks !== "object") return null;
  for (const track of ["tap", "mic"] as const) {
    const t = (tracks as Record<string, unknown>)[track];
    const verdict = t && typeof t === "object" ? (t as Record<string, unknown>).verdict : undefined;
    if (verdict === "dead_denied") return track;
  }
  return null;
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

// The diarize split on the server (SAA-227 decision 4), with pipeline/diarize.ts's
// gates. The Mac did the assignment (assignVoice, majority rule) and sent each
// `them` segment's voice index; this writes it. No split for one voice or none,
// for a recording with no `them` row, or when `them` is already named (an answer
// naming exactly one guest outranks an unassisted voice count). A Voice N row for
// each voice listed; each segment with a voice index moves to its row; `them` is
// deleted only when no segment stayed on it, since deleting it would set the
// remaining segments' speaker to null.
async function splitThemByVoice(
  tx: Tx,
  recordingId: string,
  voices: z.infer<typeof voiceSchema>[],
  kept: z.infer<typeof segmentSchema>[],
): Promise<void> {
  if (voices.length <= 1) return;
  const [them] = await tx
    .select({ id: schema.speakers.id, displayName: schema.speakers.displayName })
    .from(schema.speakers)
    .where(and(eq(schema.speakers.recordingId, recordingId), eq(schema.speakers.label, "them")));
  if (!them || them.displayName) return;

  const speakerByVoice = new Map<number, string>();
  for (const v of voices) {
    const [row] = await tx
      .insert(schema.speakers)
      .values({ recordingId, label: voiceLabel(v.voiceIndex) })
      .returning({ id: schema.speakers.id });
    speakerByVoice.set(v.voiceIndex, row.id);
  }
  // orderIndex is the segment's place in `kept`, as inserted above.
  const orderByVoice = new Map<number, number[]>();
  let keptOnThem = false;
  kept.forEach((s, idx) => {
    if (s.track !== "them") return;
    if (s.voiceIndex === undefined) {
      keptOnThem = true;
      return;
    }
    orderByVoice.set(s.voiceIndex, [...(orderByVoice.get(s.voiceIndex) ?? []), idx]);
  });
  for (const [voiceIndex, orders] of orderByVoice) {
    await tx
      .update(schema.segments)
      .set({ speakerId: speakerByVoice.get(voiceIndex) })
      .where(and(eq(schema.segments.recordingId, recordingId), inArray(schema.segments.orderIndex, orders)));
  }
  if (!keptOnThem) await tx.delete(schema.speakers).where(eq(schema.speakers.id, them.id));
}

const contentHashOf = (segments: z.infer<typeof segmentSchema>[]): string =>
  createHash("sha256")
    .update(JSON.stringify(segments.map((s) => [s.track, s.startMs, s.endMs, s.text])))
    .digest("hex");

// The member set on a stored split ("This is me", SAA-405 P5): the new split, and,
// in the same update, the mic voice names without the new member's entry, when it
// had one (a name given to it while it was another voice). Without such an entry
// mic_voice_names is left as it is.
const storeMicSplit = async (tx: Tx, recordingId: string, split: StoredMicSplit, names: Record<string, string> | null): Promise<void> => {
  const added = names ? { mic_split: split, mic_voice_names: names } : { mic_split: split };
  await tx
    .update(schema.recordings)
    .set({ metadata: sql`coalesce(${schema.recordings.metadata}, '{}'::jsonb) || ${JSON.stringify(added)}::jsonb` })
    .where(eq(schema.recordings.id, recordingId));
};

export const capturesPost: RequestHandler = asyncHandler(async (req, res) => {
  const ctx = accessOf(req);
  const body = parseBody(captureSchema, req);

  // Fidelity runs before any database work: a mismatch never partially writes.
  const observed = countObservedFidelity(body.segments);
  const declared = body.sourceFidelity;
  if (observed.turnCount !== declared.declaredTurnCount || observed.bodyChars !== declared.declaredBodyChars) {
    throw new HttpError(422, "transcript_fidelity_mismatch", {
      declaredTurnCount: declared.declaredTurnCount,
      observedTurnCount: observed.turnCount,
      turnCountDelta: observed.turnCount - declared.declaredTurnCount,
      declaredBodyChars: declared.declaredBodyChars,
      observedBodyChars: observed.bodyChars,
      bodyCharsDelta: observed.bodyChars - declared.declaredBodyChars,
      countedFrom: declared.countedFrom,
    });
  }

  // A track the classifier found no audio on is left out of the segments and kept
  // whole in metadata.capture_quality (ingest/clipwise.ts has the reasoning).
  const excludedLabels = new Set(body.classification.excludedLabels);
  const kept = body.segments.filter((s) => !excludedLabels.has(s.track));
  const dropped = body.segments.filter((s) => excludedLabels.has(s.track));
  if (body.segments.length === 0) {
    const denied = deniedTrack(body.classification.tracks);
    if (denied) throw new HttpError(422, "capture_permission_denied", { track: denied });
  }
  if (body.segments.length > 0 && kept.length === 0) throw new HttpError(422, "capture_every_segment_excluded");
  const excluded = {
    turnCount: dropped.length,
    bodyChars: dropped.reduce((n, s) => n + s.text.length, 0),
  };
  // The mic split as stored, from the same kept lines the insert below numbers:
  // each marked mic line by its order_index, its place in `kept` (SAA-405 P4).
  const micSplit: StoredMicSplit | null = body.micSplit ? buildMicSplit(body.micSplit, kept) : null;

  const sourceId = body.captureId;
  const contentHash = contentHashOf(body.segments);
  const identity = (body.identity ?? null) as IdentityAnswer | null;
  const voiceNames = (body.voiceNames ?? null) as VoiceNamesAnswer | null;
  const notice = body.notice ?? null;
  const inviteeNames = body.inviteeNames ?? [];
  // After the identity answer, so the guest attendee row a name links to exists.
  // -> the counts for the log (null when none were sent), and the people it
  // created, for dropReleasedPeople once this request's linking is done: one
  // that neither row it may link took is deleted (SAA-243 item 4;
  // check-calendar-preview u).
  const nameInvitees = async (tx: Tx, recordingId: string): Promise<{ log: string | null; createdIds: string[] }> => {
    if (inviteeNames.length === 0) return { log: null, createdIds: [] };
    const owner = await ownerAddressesFor(tx, ctx.memberId, ctx.email);
    const applied = await applyInviteeNames(tx, ctx, recordingId, owner, inviteeNames);
    return { log: describeInviteeNames(applied), createdIds: applied.createdIds };
  };
  // The advisory locks for every name and address this request may create or
  // reuse a person for, before any of it is looked up (attendee-people.ts).
  const lockPeople = async (tx: Tx, extraNames: unknown[] = []): Promise<void> =>
    lockNames(
      tx,
      ctx.accountId,
      [...(identity?.guests ?? []).map((g) => g?.name), ...inviteeNames.map((p) => p.name), ...extraNames],
      inviteeNames.map((p) => p.email),
    );
  const slug = captureSlug(body.stem, body.captureId);
  const labelSet = new Set(kept.map((s) => s.track));
  const engine = body.engine;

  const outcome = await db.transaction(async (tx) => {
    const [recording] = await tx
      .insert(schema.recordings)
      .values({
        accountId: ctx.accountId,
        ownerMemberId: ctx.memberId,
        slug,
        title: titlePlaceholderFor(body.stem),
        titleSource: "placeholder",
        source: CLIPWISE_SOURCE,
        sourceId,
        startedAt: new Date(body.startedAt),
        status: "pending",
        visibility: "private",
        metadata: {
          transcript_source_path: null,
          inputs: null,
          downsampled: null,
          whisper_model: engine === "whisper.cpp" ? body.model : null,
          aec: body.aec ?? null,
          autostop: body.autostop ?? null,
          transcription_engine: engine,
          transcription_model: body.model,
          content: body.content ?? null,
          capture_quality: {
            verdict: body.classification.verdict,
            concern: body.classification.concern,
            reason: body.classification.reason,
            excluded_labels: body.classification.excludedLabels,
            excluded_counts: excluded,
            tracks: body.classification.tracks ?? null,
            thresholds: body.classification.thresholds ?? null,
            dropped_segments: dropped.map((s) => ({ track: s.track, start_ms: s.startMs, end_ms: s.endMs, text: s.text })),
          },
          capture: {
            manifest_file: null,
            stem: body.stem,
            started_at: body.startedAt,
            tracks: body.capture.tracks ?? null,
            permissions: body.capture.permissions,
            trigger_app: body.capture.triggerApp,
            content_hash: contentHash,
          },
          identity,
          // Stored as sent; a capture without one has none, never a guessed one.
          notice: notice ? { version: notice.version, acknowledged_at: notice.acknowledgedAt } : null,
          ...(body.calendarPreview ? { calendar_preview: { event_id: body.calendarPreview.eventId } } : {}),
          ...(micSplit ? { mic_split: micSplit } : {}),
        },
      })
      .onConflictDoNothing({
        target: [schema.recordings.accountId, schema.recordings.source, schema.recordings.sourceId],
      })
      .returning();

    if (!recording) {
      // The capture is already stored (the unique index refused the insert; this
      // transaction has written nothing). Lock the row, so two requests carrying
      // the same late identity answer apply it once between them.
      const [existing] = await tx
        .select()
        .from(schema.recordings)
        .where(
          and(
            eq(schema.recordings.accountId, ctx.accountId),
            eq(schema.recordings.source, CLIPWISE_SOURCE),
            eq(schema.recordings.sourceId, sourceId),
          ),
        )
        .for("update");
      if (!existing) throw new Error("capture insert conflicted but no row was found");
      if (existing.ownerMemberId !== ctx.memberId) throw new HttpError(409, "capture_id_taken");
      const storedHash = (existing.metadata as { capture?: { content_hash?: unknown } } | null)?.capture?.content_hash;
      if (storedHash !== contentHash) throw new HttpError(409, "capture_content_conflict");

      // The voice data on a repeat is not read: the split was made from the first
      // request, and a repeat with the same segments writes nothing for it. The
      // one exception is the mic member set by "This is me" (below).
      let identityApplied = false;
      const correcting = Boolean(identity && identity.corrects !== undefined && !identityAlreadyApplied(existing.metadata, identity));
      const answering = Boolean(identity && !correcting && !identityAlreadyApplied(existing.metadata, identity));
      // A correction (SAA-258). Stale when the recording holds a different
      // answer than the one it corrects: refused, and since this throws inside
      // the transaction, nothing in this request is written.
      if (correcting && identity && identityCorrectionStale(existing.metadata, identity)) throw new HttpError(409, "identity_correction_stale");
      const linking = correcting || answering || inviteeNames.length > 0;
      let hostKeys = new Set<string>();
      if (linking) {
        // A correction can release the people its previous rows named, so those
        // names are locked too.
        const previousNames = correcting
          ? (await tx.select({ name: schema.attendees.name }).from(schema.attendees).where(eq(schema.attendees.recordingId, existing.id))).map((r) => r.name)
          : [];
        await lockPeople(tx, previousNames);
        const stored = (existing.metadata as { identity?: IdentityAnswer } | null)?.identity ?? null;
        hostKeys = await hostKeysForCapture(tx, ctx.memberId, correcting || answering ? identity : stored);
      }
      let released: string[] = [];
      if (correcting && identity) {
        const correction = await applyIdentityCorrection(tx, existing.id, identity, await chosenPeople(tx, ctx, identity, hostKeys));
        released = correction.releasedPersonIds;
        identityApplied = true;
      } else if (answering && identity) {
        await applyIdentity(tx, existing.id, identity, await chosenPeople(tx, ctx, identity, hostKeys));
        await applySpeakerNames(tx, existing.id, identity);
        await applyScope(tx, existing.id, identity);
        await storeIdentityMetadata(tx, existing.id, identity);
        identityApplied = true;
      }
      // The title from the answer just applied, over a placeholder or an
      // earlier fallback only (ingest/title.ts).
      if (identityApplied) await refreshFallbackTitle(tx, existing.id);
      // Before voice names, so a voice named after a guest copies that guest's
      // person (voice-names.ts).
      const named = await nameInvitees(tx, existing.id);
      const inviteeNamesLog = named.log;
      const linked = linking ? await linkAttendeePeople(tx, ctx, existing.id, hostKeys) : null;
      // "This is me" (SAA-405 P5, S1): lib/mic-naming.ts memberSetSplit. Only when
      // this request drops the same tracks as the first, so its lines are numbered
      // as the stored rows are. The new member's entry in mic_voice_names goes in
      // the same update. Before voice names, which then read the split and the
      // names as they now stand.
      const storedSplit = micSplitIn(existing.metadata);
      const storedExcluded = (existing.metadata as { capture_quality?: { excluded_labels?: unknown } } | null)?.capture_quality?.excluded_labels;
      const sameExcluded = Array.isArray(storedExcluded) && JSON.stringify([...storedExcluded].sort()) === JSON.stringify([...excludedLabels].sort());
      const micSplitSet = sameExcluded ? memberSetSplit(storedSplit, micSplit) : null;
      let micNamesNow = micVoiceNamesIn(existing.metadata);
      if (micSplitSet) {
        const memberKey = String(micSplitSet.member);
        let namesAfter: Record<string, string> | null = null;
        if (memberKey in micNamesNow) {
          const { [memberKey]: _dropped, ...rest } = micNamesNow;
          namesAfter = rest;
          micNamesNow = rest;
        }
        await storeMicSplit(tx, existing.id, micSplitSet, namesAfter);
      }
      const splitNow = micSplitSet ?? storedSplit;
      // After identity, so a one-guest answer that merged the Voice rows back
      // leaves these names nothing to land on, as on the Mac. applyVoiceNames
      // keeps apply-voice-names' rules: an already-named voice is skipped unless
      // the answer is a rename, and a rename to "Not sure" clears the name.
      let voiceNamesApplied = false;
      if (voiceNames && !voiceNamesAlreadyApplied(existing.metadata, voiceNames)) {
        await applyVoiceNames(tx, existing.id, voiceNames);
        await storeVoiceNamesMetadata(tx, existing.id, voiceNames);
        // The other mic voices' names, from the split as it now stands.
        const micNames = splitNow ? nextMicVoiceNames(micNamesNow, voiceNames, splitNow) : null;
        if (micNames) await storeMicVoiceNames(tx, existing.id, micNames);
        voiceNamesApplied = true;
      }
      const dropped = await dropReleasedPeople(tx, ctx.accountId, [...released, ...named.createdIds]);
      const peopleLog = linked ? describeLinking(linked, dropped) : null;
      const people = await voicePeopleFor(tx, existing.id);
      // The box's answer for the member-set log line: the answer this request
      // applied, else the one stored.
      const micShared = identityApplied && identity ? identity.mic_shared === true : micSharedIn(existing.metadata);
      return { kind: "repeat" as const, recordingId: existing.id, identityApplied, voiceNamesApplied, inviteeNamesLog, peopleLog, people, micSplitSet, micShared };
    }

    const [transcript] = await tx
      .insert(schema.transcripts)
      .values({
        recordingId: recording.id,
        provider: engine,
        language: body.language ?? "en",
        text: null,
        status: "ready",
      })
      .returning();

    // Only for labels actually present: a `them` speaker with no segments would
    // assert a participant who contributed nothing.
    const speakerByLabel = new Map<string, string>();
    for (const label of ["me", "them"] as const) {
      if (!labelSet.has(label)) continue;
      const [speaker] = await tx.insert(schema.speakers).values({ recordingId: recording.id, label }).returning();
      speakerByLabel.set(label, speaker.id);
    }

    // drizzle's .values() throws on an empty array, and a capture with no speech
    // is a real recording (SAA-150).
    if (kept.length > 0) {
      await tx.insert(schema.segments).values(
        kept.map((s, idx) => ({
          accountId: ctx.accountId,
          recordingId: recording.id,
          transcriptId: transcript.id,
          speakerId: speakerByLabel.get(s.track),
          startSec: s.startMs / 1000,
          endSec: s.endMs / 1000,
          text: s.text,
          orderIndex: idx,
        })),
      );
    }

    const linking = identity !== null || inviteeNames.length > 0;
    let hostKeys = new Set<string>();
    if (linking) {
      await lockPeople(tx);
      hostKeys = await hostKeysForCapture(tx, ctx.memberId, identity);
    }
    if (identity) {
      await applyIdentity(tx, recording.id, identity, await chosenPeople(tx, ctx, identity, hostKeys));
      await applySpeakerNames(tx, recording.id, identity);
      await applyScope(tx, recording.id, identity);
      await refreshFallbackTitle(tx, recording.id);
    }
    const named = await nameInvitees(tx, recording.id);
    const inviteeNamesLog = named.log;
    // After inviteeNames, so a guest named by address is not also given a
    // name-only person; before voice names, which copy the attendee's person.
    const peopleLog = linking ? describeLinking(await linkAttendeePeople(tx, ctx, recording.id, hostKeys)) : null;
    await dropReleasedPeople(tx, ctx.accountId, named.createdIds);

    // The member's acknowledgement of that notice version, recorded the first time
    // a capture carries it. A later capture with the same version adds nothing,
    // so the first acknowledged_at stands.
    if (notice) {
      await tx
        .insert(schema.noticeAcknowledgements)
        .values({ memberId: ctx.memberId, noticeVersion: notice.version, acknowledgedAt: new Date(notice.acknowledgedAt) })
        .onConflictDoNothing({ target: [schema.noticeAcknowledgements.memberId, schema.noticeAcknowledgements.noticeVersion] });
    }

    // After identity, as on the Mac (ingest, then diarize): an answer that names
    // the one guest has named `them` by now, and that stops the split.
    await splitThemByVoice(tx, recording.id, body.voices ?? [], kept);
    // Names given while the capture waited to be sent land on the Voice rows just
    // made. Stored, so a repeat carrying the same answer is a no-op.
    if (voiceNames) {
      await applyVoiceNames(tx, recording.id, voiceNames);
      await storeVoiceNamesMetadata(tx, recording.id, voiceNames);
      // The other mic voices' names, kept whatever the switch says (SAA-405 P4).
      const micNames = micSplit ? nextMicVoiceNames({}, voiceNames, micSplit) : null;
      if (micNames) await storeMicVoiceNames(tx, recording.id, micNames);
    }

    // Read back from the database, not the ORM's report: what is stored is what
    // was declared (less the deliberate exclusions), or nothing is stored.
    // The text is encrypted at rest (SAA-277), so it is read back through its
    // column, which decrypts it, and counted by the same rule as the request; a
    // char_length in SQL would count the stored ciphertext.
    const stored = countObservedFidelity(
      await tx.select({ text: schema.segments.text }).from(schema.segments).where(eq(schema.segments.recordingId, recording.id)),
    );
    const expected = countObservedFidelity(kept);
    if (Number(stored.turnCount) !== expected.turnCount || Number(stored.bodyChars) !== expected.bodyChars) {
      throw new Error(
        `capture fidelity readback: expected ${expected.turnCount}/${expected.bodyChars}, stored ${stored.turnCount}/${stored.bodyChars}`,
      );
    }

    // Ready once the transcript is stored and read back (SAA-370 step 1): status,
    // duration_sec and ended_at from the manifest stored above
    // (pipeline/ready.ts READY_COLUMNS). A repeat writes nothing here.
    await tx.update(schema.recordings).set(READY_COLUMNS).where(eq(schema.recordings.id, recording.id));

    // No extraction job: extraction is off (SAA-370 step 3).
    // The calendar match (SAA-227 decisions 10 and 16), only when the owner has a
    // calendar connected now (decision 17). A capture stored before they connect
    // is the backlog run's.
    const [connected] = await tx
      .select({ id: schema.calendarConnections.id })
      .from(schema.calendarConnections)
      .where(eq(schema.calendarConnections.memberId, ctx.memberId))
      .limit(1);
    const matchJobId = connected
      ? await enqueueJob(tx, { accountId: ctx.accountId, recordingId: recording.id, kind: "match" })
      : null;
    // The transcript windows (SAA-370 step 2), in this transaction like the others.
    // The Mac never sees this job (capture-scope.ts), and the worker takes it only
    // when nothing else is runnable (worker.ts claim()).
    const embedJobId = await enqueueJob(tx, { accountId: ctx.accountId, recordingId: recording.id, kind: "embed_lines" });

    return {
      kind: "created" as const,
      matchJobId,
      embedJobId,
      inviteeNamesLog,
      peopleLog,
      people: await voicePeopleFor(tx, recording.id),
      stored: {
        recordingId: recording.id,
        transcriptId: transcript.id,
        slug,
        segmentCount: Number(stored.turnCount),
        excluded,
        identityApplied: identity !== null,
      } satisfies Stored,
    };
  });

  // After the commit, so a rolled-back request logs nothing. Counts only.
  if (outcome.inviteeNamesLog) console.log(`invitee-names: recording=${outcome.kind === "created" ? outcome.stored.recordingId : outcome.recordingId} ${outcome.inviteeNamesLog}`);
  if (outcome.peopleLog) console.log(`attendee-people: recording=${outcome.kind === "created" ? outcome.stored.recordingId : outcome.recordingId} ${outcome.peopleLog}`);
  // One line per capture with a mic split, in both modes: counts only, never a
  // line's text or a name. The box's answer is logged beside the split, so the
  // two can be compared before the box is removed (SAA-405, decision 6).
  if (outcome.kind === "created" && micSplit) {
    console.log(`mic-split: recording=${outcome.stored.recordingId} ${describeMicSplit(micSplit, kept, identity?.mic_shared === true, micNamingMode())}`);
  }
  // One line when "This is me" set the member on a stored split: counts only. Its
  // prefix is not "mic-split: recording=", so the line above stays one per capture.
  if (outcome.kind === "repeat" && outcome.micSplitSet) {
    console.log(`mic-split: member set: recording=${outcome.recordingId} ${describeMicSplit(outcome.micSplitSet, kept, outcome.micShared, micNamingMode())}`);
  }
  if (outcome.kind === "created") {
    afterStore(res, outcome.stored, outcome.people, outcome.matchJobId, outcome.embedJobId);
    return;
  }
  res.status(200).json({ created: false, recordingId: outcome.recordingId, identityApplied: outcome.identityApplied, voiceNamesApplied: outcome.voiceNamesApplied, people: outcome.people });
});
