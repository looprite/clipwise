// What says a recording is ready, and the error a job's fenced write raises when
// its lease is gone. Moved here from extract/extract.ts when extraction was
// switched off (SAA-370 step 3).

import { sql } from "drizzle-orm";
import { schema } from "../db/index.js";

// A job that finds its lease taken away (the token is gone, or a fenced write
// finds the row no longer held) stands down and writes nothing more
// (jobs/worker.ts). Not a failure of the work.
export class LeaseLostError extends Error {
  constructor() {
    super("the job's lease was lost");
    this.name = "LeaseLostError";
  }
}

// The status a recording carries once its transcript is stored. On the capture
// path POST /captures writes it (SAA-370 step 1, READY_COLUMNS below). It does
// not say moments exist: current_extraction_run does, on recordings stored
// before extraction was switched off.
export const TERMINAL_STATUS = "ready";

// The capture's measured length, read out of the manifest block that ingest
// denormalises onto the recording row at metadata.capture.tracks[].duration_s.
// Evaluated against the row being updated, so it costs no extra round trip.
//
// Defined once because it is used twice, for duration_sec and for ended_at, and
// two copies of this expression would be two things to keep in step. Yields
// NULL when there is no capture block (Fathom imports) or no tracks, which both
// consumers coalesce away.
//
// POST /captures validates capture.tracks against the schema in captures.ts
// before storing it. This still reads it defensively, as a backstop for rows
// stored before that validation existed: anything that is not an array of
// objects with a numeric duration_s is ignored rather than raising.
export const CAPTURE_DURATION_SEC = sql`(
  SELECT max((t->>'duration_s')::double precision)
  FROM jsonb_array_elements(
    CASE WHEN jsonb_typeof(${schema.recordings.metadata}->'capture'->'tracks') = 'array'
         THEN ${schema.recordings.metadata}->'capture'->'tracks'
         ELSE '[]'::jsonb END
  ) AS t
  WHERE jsonb_typeof(t->'duration_s') = 'number'
)`;

// The columns that say a recording is ready (SAA-134; SAA-370 step 1): its status,
// and the capture's measured length and wall-clock end, read from the manifest the
// row carries (metadata.capture.tracks). POST /captures writes them in the
// transaction that stores the transcript (routes/captures.ts).
//
// duration_sec is the tracks' length, not re-derived from segments: segments stop
// at the last utterance, the tracks run to the end of the capture, and it is the
// capture this column describes. max() across tracks because the tap and mic stop
// a fraction of a second apart. ended_at is started_at (from the manifest) plus
// that, the same clock; it stays null when the length is unknown rather than
// borrowing "now", which would mean something else.
//
// Both coalesce: a value already on the row (a Fathom import's, or one a data
// cleanup measured, metadata.duration_source) is not replaced by a null when the
// manifest has no number.
export const READY_COLUMNS = {
  status: TERMINAL_STATUS,
  durationSec: sql`coalesce(${CAPTURE_DURATION_SEC}, ${schema.recordings.durationSec})`,
  endedAt: sql`coalesce(
    ${schema.recordings.startedAt} + make_interval(secs => ${CAPTURE_DURATION_SEC}),
    ${schema.recordings.endedAt}
  )`,
};
