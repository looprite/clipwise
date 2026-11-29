// Putting work in the jobs table. Always inside the transaction that makes the
// work necessary, so a capture and its job exist together or not at all.
//
// Only match and embed_lines are queued. extract and re_extract stay valid kinds
// in the table (jobs_kind_known) for the rows made before extraction was
// switched off (SAA-370 step 3), and nothing queues them.

import { db, schema } from "../db/index.js";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type JobKind = "match" | "embed_lines";

// The new job's id, or null when one of this kind is already queued or running
// for the recording (the partial unique index refuses it; nothing is written).
export async function enqueueJob(
  executor: typeof db | Tx,
  job: { accountId: string; recordingId: string; kind: JobKind },
): Promise<string | null> {
  const [row] = await executor.insert(schema.jobs).values(job).onConflictDoNothing().returning({ id: schema.jobs.id });
  return row?.id ?? null;
}
