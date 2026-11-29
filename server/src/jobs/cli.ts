// Seeing and retrying the jobs worker's jobs (SAA-227 decision 6). The recorder's
// tray shows them later (H); until then, this.
//
//   tsx src/jobs/cli.ts list [--limit N]
//   tsx src/jobs/cli.ts retry <job id>
//   tsx src/jobs/cli.ts match-backlog [--queue]
//   tsx src/jobs/cli.ts embed-backlog [--queue]
//
// list prints one line per job, newest first (50 unless --limit): its id, the
// recording's id, kind, state, attempts, the error's class, and its times. Ids,
// states, counts and times only: no title, name, transcript text or error text,
// which can quote a call.
//
// retry puts a failed job back in the queue with its attempts at 0. It refuses a
// job that is not failed, an id with no job, a recording that already has an
// active job of that kind, and an extract or re_extract job: extraction is off
// (SAA-370 step 3). The running server is not told: the job runs when its
// worker next looks at the table (its next start, or the next capture stored).
//
// match-backlog (SAA-227 decisions 12 and 23) lists the recordings captured
// before their owner's calendar was connected, which no match job has looked at:
//   - stored by POST /captures: metadata.transcript_source_path is present and
//     null (the cut-over's captures; the ones ingested from the Mac before it
//     carry a path)
//   - the owner has a calendar connected now
//   - no match job of any state for the recording, and no invitees on it
// One line each: the recording's id, its owner's member id and its start time.
// Without --queue it only lists. With --queue it lists and queues one match job
// for each, in one transaction, and says how many it queued; a second run finds
// none, since each now has a match job. The running server is not told, as for
// retry: the jobs run when its worker next looks at the table.
//
// embed-backlog (SAA-370 step 2) lists the recordings that have transcript lines
// and no transcript windows, and no embed_lines job of any state (a failed one
// is for retry). One line each: the recording's id, its segment count and its
// start time; ids, counts and times only. Without --queue it only lists. With
// --queue it lists and queues one embed_lines job for each, in one transaction,
// and says how many; a second run finds none. The server's worker does the
// reading and the embedding, behind any other kind of job; this reads no call
// text. The running server is not told, as for retry.
//
// Exit code 0 on success, 1 on a refusal or failure; messages say which.

import { parseArgs } from "node:util";
import { pool } from "../db/index.js";

class Refusal extends Error {}

const say = (s: string) => process.stdout.write(`jobs: ${s}\n`);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const at = (t: Date | null): string => (t ? t.toISOString() : "-");

type Row = {
  id: string;
  recording_id: string;
  kind: string;
  state: string;
  attempts: number;
  error_class: string | null;
  created_at: Date;
  run_after: Date;
  started_at: Date | null;
  finished_at: Date | null;
};

async function list(limitArg: string | undefined): Promise<void> {
  const limit = limitArg === undefined ? 50 : Number(limitArg);
  if (!Number.isInteger(limit) || limit < 1) throw new Refusal("--limit must be a whole number above 0");
  const r = await pool.query<Row>(
    `select id, recording_id, kind, state, attempts, error_class, created_at, run_after, started_at, finished_at
     from jobs order by created_at desc, id limit $1`,
    [limit],
  );
  const total = (await pool.query<{ n: number }>("select count(*)::int as n from jobs")).rows[0].n;
  say(`${r.rows.length} of ${total} job(s), newest first`);
  for (const j of r.rows) {
    const when = j.state === "queued" ? `run_after=${at(j.run_after)}` : `started=${at(j.started_at)} finished=${at(j.finished_at)}`;
    process.stdout.write(
      `  ${j.id} recording=${j.recording_id} ${j.kind.padEnd(10)} ${j.state.padEnd(7)} attempts=${j.attempts} error=${j.error_class ?? "-"} created=${at(j.created_at)} ${when}\n`,
    );
  }
}

async function retry(id: string | undefined): Promise<void> {
  if (!id) throw new Refusal("usage: retry <job id>");
  if (!UUID.test(id)) throw new Refusal(`no job with id ${id}`);
  let r;
  try {
    r = await pool.query<{ recording_id: string; kind: string }>(
      `update jobs set state = 'queued', attempts = 0, run_after = now(), lease_token = null, lease_expires_at = null,
              error_class = null, last_error = null, started_at = null, finished_at = null, updated_at = now()
       where id = $1 and state = 'failed' and kind not in ('extract', 're_extract')
       returning recording_id, kind`,
      [id],
    );
  } catch (err) {
    // jobs_active_recording_kind_idx: one queued or running job per recording and kind.
    if ((err as { code?: string }).code === "23505") throw new Refusal(`job ${id} not retried: its recording already has a queued or running job of that kind`);
    throw err;
  }
  if (r.rowCount === 0) {
    const cur = await pool.query<{ state: string; kind: string }>("select state, kind from jobs where id = $1", [id]);
    if (cur.rows.length === 0) throw new Refusal(`no job with id ${id}`);
    if (cur.rows[0].kind === "extract" || cur.rows[0].kind === "re_extract") throw new Refusal(`job ${id} not retried: extraction is off (SAA-370)`);
    throw new Refusal(`job ${id} is ${cur.rows[0].state}, not failed; only a failed job can be retried`);
  }
  say(`job ${id} recording=${r.rows[0].recording_id} kind=${r.rows[0].kind} failed→queued, attempts 0 (it runs when the server's worker next looks: its next start, or the next capture stored)`);
}

const BACKLOG_SQL = `
  select r.id, r.account_id, r.owner_member_id, r.started_at
  from recordings r
  where r.metadata ? 'transcript_source_path' and r.metadata->>'transcript_source_path' is null
    and exists (select 1 from calendar_connections c where c.member_id = r.owner_member_id)
    and not exists (select 1 from jobs j where j.recording_id = r.id and j.kind = 'match')
    and not exists (select 1 from invitees i where i.recording_id = r.id)
  order by r.started_at, r.id`;

type BacklogRow = { id: string; account_id: string; owner_member_id: string; started_at: Date | null };

async function matchBacklog(queue: boolean): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const rows = (await client.query<BacklogRow>(queue ? `${BACKLOG_SQL} for update of r` : BACKLOG_SQL)).rows;
    say(`${rows.length} recording(s) with no match whose owner has a calendar connected`);
    for (const r of rows) process.stdout.write(`  ${r.id} owner=${r.owner_member_id} started=${at(r.started_at)}\n`);
    if (!queue) {
      await client.query("rollback");
      say("listed only; run again with --queue to queue a match job for each");
      return;
    }
    let queued = 0;
    for (const r of rows) {
      const ins = await client.query(
        `insert into jobs (account_id, recording_id, kind) values ($1, $2, 'match') on conflict do nothing`,
        [r.account_id, r.id],
      );
      queued += ins.rowCount ?? 0;
    }
    await client.query("commit");
    say(`queued ${queued} match job(s) (they run when the server's worker next looks: its next start, or the next capture stored)`);
  } catch (err) {
    await client.query("rollback").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

const EMBED_BACKLOG_SQL = `
  select r.id, r.account_id, r.started_at,
         (select count(*)::int from segments s where s.recording_id = r.id) as segments
  from recordings r
  where exists (select 1 from segments s where s.recording_id = r.id)
    and not exists (select 1 from transcript_windows w where w.recording_id = r.id)
    and not exists (select 1 from jobs j where j.recording_id = r.id and j.kind = 'embed_lines')
  order by r.started_at nulls last, r.id`;

type EmbedBacklogRow = { id: string; account_id: string; started_at: Date | null; segments: number };

async function embedBacklog(queue: boolean): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const rows = (await client.query<EmbedBacklogRow>(queue ? `${EMBED_BACKLOG_SQL} for update of r` : EMBED_BACKLOG_SQL)).rows;
    say(`${rows.length} recording(s) with transcript lines and no windows or embed_lines job`);
    for (const r of rows) process.stdout.write(`  ${r.id} segments=${r.segments} started=${at(r.started_at)}\n`);
    if (!queue) {
      await client.query("rollback");
      say("listed only; run again with --queue to queue an embed_lines job for each");
      return;
    }
    let queued = 0;
    for (const r of rows) {
      const ins = await client.query(
        `insert into jobs (account_id, recording_id, kind) values ($1, $2, 'embed_lines') on conflict do nothing`,
        [r.account_id, r.id],
      );
      queued += ins.rowCount ?? 0;
    }
    await client.query("commit");
    say(`queued ${queued} embed_lines job(s) (they run when the server's worker next looks, behind any other kind)`);
  } catch (err) {
    await client.query("rollback").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: { limit: { type: "string" }, queue: { type: "boolean" } },
  });
  switch (command) {
    case "list":
      return list(values.limit);
    case "retry":
      return retry(positionals[0]);
    case "match-backlog":
      return matchBacklog(values.queue === true);
    case "embed-backlog":
      return embedBacklog(values.queue === true);
    default:
      throw new Refusal("usage: list [--limit N] | retry <job id> | match-backlog [--queue] | embed-backlog [--queue] (see the header of src/jobs/cli.ts)");
  }
}

main()
  .catch((err) => {
    process.stderr.write(`jobs: ${err instanceof Refusal ? err.message : err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
