// SAA-370 step 3: extraction is off. The server queues no extract or re_extract
// job, the worker finishes any left from before without running anything, the
// jobs CLI won't retry one, and POST /moments (hand-curated moments) is gone.
// What was stored stays readable, and a new call is read through
// search_transcripts and get_transcript.
//
//   x1  POST /captures queues no extract job; embed_lines is queued
//   x2  a late identity answer that names the guest queues no re_extract; the
//       answer is still applied (the guest's attendee row)
//   x3  late voice names that name a voice queue no re_extract; the name is
//       still applied (the Voice row's display name)
//   x4  the worker drains the new call's jobs: every one done, the call ready,
//       its transcript windows written, no request to api.anthropic.com
//   x5  an extract job and a re_extract job left from before (inserted as v39
//       queued them) end done, write no moment, each log "extraction is off,
//       SAA-370; nothing run", and nothing goes to api.anthropic.com
//   x6  jobs retry refuses a failed extract job and a failed re_extract job
//       (exit 1, "extraction is off (SAA-370)"); both stay failed
//   x7  control: an older call's stored moments, one extracted and one
//       hand-curated (metadata.source = 'hand_curated'), come back from
//       search_moments query and semanticQuery; the index lists the new call
//       with totalMoments 0; search_transcripts (query and semanticQuery) and
//       get_transcript find the new call's line
//   x8  POST /accounts/:accountId/moments answers 404 and writes no row
//
// Runs with ANTHROPIC_API_KEY unset. globalThis.fetch is wrapped: a request to
// api.anthropic.com is counted and answered 400 here, never sent. Voyage is a
// stub that gives each text a bag-of-words vector, so ranking is predictable.
// With the key unset, the code before this step fails an extraction job on the
// missing key without sending anything, so on that code x4 and x5 fail on the
// jobs' state, not on the count; the count guards the code after.
//
// Proof by breaking, once the build exists (each should turn its case FAIL):
//   x1      put back the extract enqueue in routes/captures.ts
//   x2, x3  put back the re_extract enqueue after late names
//   x4, x5  make the worker's extract branch send a request to
//           api.anthropic.com and fail
//   x6      take out the refusal in jobs/cli.ts retry
//   x8      put back the POST / route in routes/moments.ts
//
// Invented names and content only (Pell Ardent, Quill Marrow). Writes to the
// database: run it through scratch-db.sh, which refuses anything but the
// scratch branch.
//
//   scripts/scratch-db.sh run check-extraction-off

import express from "express";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { eq } from "drizzle-orm";
import type { AccessContext } from "../access/context.js";
import { db, pool, schema } from "../db/index.js";
import { dropAccount, endPool, makeAccount, makeRecording, refuseUnlessScratch, type Fixture } from "../extract/fixtures-for-checks.js";
import { errorHandler } from "../lib/http.js";
import { currentEmbeddingModel } from "../lib/voyage.js";
import { createMcpServer } from "../mcp/server.js";
import { capturesPost } from "../routes/captures.js";
import { momentsRouter } from "../routes/moments.js";
import { JobWorker } from "./worker.js";

const WHO = "check-extraction-off";
const OFF_LINE = "extraction is off, SAA-370; nothing run";
const RETRY_REFUSAL = "extraction is off (SAA-370)";
const PELL = "Pell Ardent";
const QUILL = "Quill Marrow";
const SERVER_DIR = resolve(import.meta.dirname, "..", "..");
const CASES = ["x1", "x2", "x3", "x4", "x5", "x6", "x7", "x8"];

const say = (s: string): void => {
  process.stdout.write(`${s}\n`);
};
let failures = 0;
const caseOk = new Map<string, boolean>();
function check(id: string, name: string, ok: boolean, detail = ""): void {
  say(`${ok ? "PASS" : "FAIL"} ${id} ${name}${ok || !detail ? "" : `\n     ${detail.slice(0, 600)}`}`);
  if (!ok) failures++;
  caseOk.set(id, (caseOk.get(id) ?? true) && ok);
}
const firstLine = (e: unknown): string => (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 300);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// Everything written to stdout or stderr while fn runs (the worker's and the MCP
// server's log lines). check() is never called inside it.
async function during<T>(fn: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  const lines: string[] = [];
  const grab = ((chunk: unknown) => {
    lines.push(...String(chunk).split("\n").filter(Boolean));
    return true;
  }) as typeof process.stdout.write;
  process.stdout.write = grab;
  process.stderr.write = grab;
  try {
    return { result: await fn(), lines };
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
}

// ---- the fetch boundary: Anthropic counted, Voyage stubbed ---------------------
let anthropicRequests = 0;
function vectorOf(text: string): number[] {
  const v = new Array<number>(1024).fill(0);
  v[0] = 0.01;
  for (const w of text.toLowerCase().match(/[a-z]+/g) ?? []) {
    let h = 2166136261;
    for (const c of w) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
    v[1 + (h % 1023)] += 1;
  }
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return v.map((x) => x / n);
}
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.startsWith("https://api.anthropic.com/")) {
    anthropicRequests++;
    return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: `${WHO}: no request to Anthropic is expected` } }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }
  if (url.startsWith("https://api.voyageai.com/")) {
    const body = JSON.parse(String(init?.body ?? "{}")) as { input: string[]; model: string };
    return new Response(
      JSON.stringify({ object: "list", data: body.input.map((t, i) => ({ object: "embedding", embedding: vectorOf(t), index: i })), model: body.model, usage: { total_tokens: 1 } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  return realFetch(input, init);
}) as typeof fetch;

// ---- captures ------------------------------------------------------------------
type Seg = { track: "me" | "them"; startMs: number; endMs: number; text: string; voiceIndex?: number };
const TRACKS = [
  { track: "system", file: "system-x.f32le.pcm", encoding: "f32le", container: "raw", channels: 1, sample_rate: 48000, sample_rate_source: "systemtap_reported_tap_format", device_name: "Out", device_uid: "out-uid", duration_s: 60 },
  { track: "mic", file: "mic-x.wav", encoding: "f32le", container: "wav", sample_rate: 48000, sample_rate_source: "wav_fmt_chunk_readback", device_name: "In", device_uid: "in-uid", duration_s: 59.75 },
];
const report = (track: "tap" | "mic", label: "them" | "me") => ({ track, label, band: "live", verdict: "live", permission: "granted", rms: 0.02, peak: 0.4, nonzero_fraction: 0.9, duration_s: 60, gaps: [], note: "check" });
function payload(segments: Seg[], startedAt: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const id = randomUUID().toUpperCase();
  return {
    captureId: id,
    startedAt,
    stem: `check-xoff-${id.slice(0, 8).toLowerCase()}`,
    engine: "parakeet",
    model: "check-model",
    language: "en",
    segments,
    sourceFidelity: { declaredTurnCount: segments.length, declaredBodyChars: segments.reduce((n, x) => n + x.text.length, 0), countedFrom: WHO },
    classification: { verdict: "both_present", concern: false, reason: "check", excludedLabels: [] as string[], tracks: { tap: report("tap", "them"), mic: report("mic", "me") } },
    capture: { tracks: TRACKS, permissions: { tap: "granted", mic: "granted" }, triggerApp: null },
    ...extra,
  };
}
const identity = (answeredAt: string) => ({ answered_at: answeredAt, self: { name: PELL, source: "check" }, guests: [{ name: QUILL }], scope: "work" });

const P1_LINE = "yes, the marzipan arrives on Tuesday from the bakery";
const P1_SEGS: Seg[] = [
  { track: "me", startMs: 0, endMs: 3000, text: "morning, shall we go over the marzipan delivery schedule" },
  { track: "them", startMs: 3100, endMs: 6000, text: P1_LINE },
  { track: "me", startMs: 6100, endMs: 8000, text: "good, I will confirm with the shop" },
  { track: "them", startMs: 8100, endMs: 9000, text: "sounds right" },
];
const P2_SEGS: Seg[] = [
  { track: "me", startMs: 0, endMs: 2000, text: "let's settle the lantern festival budget" },
  { track: "them", startMs: 2100, endMs: 4000, text: "the lantern festival needs two more volunteers" },
];
const P3_SEGS: Seg[] = [
  { track: "me", startMs: 0, endMs: 1500, text: "opening the ferry timetable review" },
  { track: "them", startMs: 2000, endMs: 4000, text: "the ferry timetable changes in the spring", voiceIndex: 1 },
  { track: "them", startMs: 5000, endMs: 7000, text: "the harbour office agreed to the change", voiceIndex: 2 },
  { track: "them", startMs: 8000, endMs: 10000, text: "we will need new signs at the pier", voiceIndex: 1 },
];
const P3_VOICES = [
  { voiceIndex: 1, totalSeconds: 4 },
  { voiceIndex: 2, totalSeconds: 2 },
];

// ---- MCP -------------------------------------------------------------------------
async function connect(ctx: AccessContext): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createMcpServer(ctx).connect(serverSide);
  const client = new Client({ name: WHO, version: "1" });
  await client.connect(clientSide);
  return client;
}
type Called = { isError: boolean; text: string; json: any };
async function call(client: Client, name: string, args: Record<string, unknown>): Promise<Called> {
  const { result } = await during(() => client.callTool({ name, arguments: args }));
  const content = (result as { content?: Array<{ text?: string }> }).content ?? [];
  const text = String(content[0]?.text ?? "");
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { isError: (result as { isError?: boolean }).isError === true, text, json };
}

async function main(): Promise<void> {
  await refuseUnlessScratch(WHO);
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_BASE_URL;
  process.env.VOYAGE_API_KEY = "stub-voyage-key";
  // The worker claims any job in the table, so the run starts from an empty one
  // (refuseUnlessScratch has already refused anything but the scratch database).
  const leftovers = await pool.query("delete from jobs");
  say(`${WHO}: emptied the jobs table before starting (${leftovers.rowCount} leftover row(s)); ANTHROPIC_API_KEY ${process.env.ANTHROPIC_API_KEY === undefined ? "unset" : "SET"}`);
  const fx: Fixture = await makeAccount("check-xoff");
  const access: AccessContext = { accountId: fx.accountId, memberId: fx.memberId, role: "member", authUserId: "check", email: `check-xoff-${fx.tag}@clipwise.test`, scope: ["clipwise:capture"] };

  const app = express();
  app.use(express.json({ limit: "16mb" }));
  app.use((req, _res, next) => {
    req.access = access;
    next();
  });
  app.post("/captures", capturesPost);
  app.use("/accounts/:accountId/moments", momentsRouter);
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (path: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> => {
    const res = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = { body: text.slice(0, 120) };
    }
    return { status: res.status, json };
  };

  type JobRow = { id: string; recording_id: string; kind: string; state: string; attempts: number; error_class: string | null };
  const jobsOf = async (recordingId: string): Promise<JobRow[]> =>
    (await pool.query<JobRow>(`select id, recording_id, kind, state, attempts, error_class from jobs where recording_id = $1 order by created_at, id`, [recordingId])).rows;
  const describe = (js: JobRow[]): string => JSON.stringify(js.map((j) => [j.kind, j.state, j.attempts, j.error_class]));
  const reextracts = async (recordingId: string): Promise<number> =>
    (await pool.query<{ n: number }>(`select count(*)::int as n from jobs where recording_id = $1 and kind = 're_extract'`, [recordingId])).rows[0].n;
  const momentCount = async (where: string, params: unknown[]): Promise<number> =>
    (await pool.query<{ n: number }>(`select count(*)::int as n from moments where ${where}`, params)).rows[0].n;
  // As the promotion would have left it: ready, with a current run.
  const markComplete = (recordingId: string) =>
    pool.query(
      `update recordings set status = 'ready', metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('current_extraction_run', gen_random_uuid()::text) where id = $1`,
      [recordingId],
    );
  const settleAll = async (ms = 60_000): Promise<void> => {
    const t0 = Date.now();
    for (;;) {
      const r = await pool.query<{ total: number; open: number }>(
        `select count(*)::int as total, count(*) filter (where state not in ('done', 'failed'))::int as open from jobs where account_id = $1`,
        [fx.accountId],
      );
      if (r.rows[0].total > 0 && r.rows[0].open === 0) return;
      if (Date.now() - t0 > ms) throw new Error(`timed out waiting for the account's jobs: ${JSON.stringify(r.rows[0])}`);
      await sleep(25);
    }
  };
  const workers: JobWorker[] = [];
  const runWorker = async (): Promise<string[]> => {
    const w = new JobWorker({ renewMs: 200, leaseMs: 10_000, backoffMs: [40, 40], passingBackoffMs: [40, 40, 40, 40, 40, 40] });
    workers.push(w);
    const { lines } = await during(async () => {
      w.wake();
      await settleAll();
      await w.stop();
    });
    return lines;
  };
  const runCase = async (id: string, fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
    } catch (e) {
      check(id, "crashed", false, firstLine(e));
    }
  };

  let rec1 = "";
  let rec7 = "";
  let extractedId = "";
  let handId = "";
  try {
    // ---- x1 --------------------------------------------------------------------
    await runCase("x1", async () => {
      const r = await post("/captures", payload(P1_SEGS, "2026-11-20T10:00:00.000Z", { identity: identity("2026-11-20T10:11:00.000Z") }));
      rec1 = String(r.json.recordingId);
      const js = await jobsOf(rec1);
      check("x1", "POST /captures answers 201", r.status === 201, JSON.stringify({ status: r.status, error: r.json.error }));
      check("x1", "the upload queues no extract job", !js.some((j) => j.kind === "extract"), describe(js));
      check("x1", "the upload queues one embed_lines job", js.filter((j) => j.kind === "embed_lines").length === 1, describe(js));
    });

    // ---- x2 --------------------------------------------------------------------
    await runCase("x2", async () => {
      const p = payload(P2_SEGS, "2026-11-20T11:00:00.000Z");
      const first = await post("/captures", p);
      const rec2 = String(first.json.recordingId);
      await markComplete(rec2);
      const late = await post("/captures", { ...p, identity: identity("2026-11-20T11:20:00.000Z") });
      const att = await db.select({ name: schema.attendees.name, isHost: schema.attendees.isHost }).from(schema.attendees).where(eq(schema.attendees.recordingId, rec2));
      const n = await reextracts(rec2);
      check("x2", "the repeat carrying the late answer answers 200 with identityApplied", first.status === 201 && late.status === 200 && late.json.identityApplied === true, JSON.stringify({ first: first.status, late: late.status, json: late.json }));
      check("x2", `the answer is applied: ${QUILL} is a guest on the call`, att.some((a) => a.name === QUILL && !a.isHost), JSON.stringify(att));
      check("x2", "no re_extract job is queued", n === 0, `re_extract jobs: ${n}`);
    });

    // ---- x3 --------------------------------------------------------------------
    await runCase("x3", async () => {
      const p = payload(P3_SEGS, "2026-11-20T12:00:00.000Z", { voices: P3_VOICES });
      const first = await post("/captures", p);
      const rec3 = String(first.json.recordingId);
      await markComplete(rec3);
      const late = await post("/captures", { ...p, voiceNames: { answered_at: "2026-11-20T12:20:00.000Z", voices: [{ voiceIndex: 1, name: QUILL }] } });
      const sp = await db.select({ label: schema.speakers.label, displayName: schema.speakers.displayName }).from(schema.speakers).where(eq(schema.speakers.recordingId, rec3));
      const n = await reextracts(rec3);
      check("x3", "the repeat carrying the late voice names answers 200 with voiceNamesApplied", first.status === 201 && late.status === 200 && late.json.voiceNamesApplied === true, JSON.stringify({ first: first.status, late: late.status, json: late.json }));
      check("x3", `the name is applied: a speaker on the call is shown as ${QUILL}`, sp.some((s) => s.displayName === QUILL), JSON.stringify(sp));
      check("x3", "no re_extract job is queued", n === 0, `re_extract jobs: ${n}`);
    });

    // ---- x4 --------------------------------------------------------------------
    await runCase("x4", async () => {
      const before = anthropicRequests;
      await runWorker();
      const js = await jobsOf(rec1);
      const row = (await pool.query<{ status: string }>(`select status from recordings where id = $1`, [rec1])).rows[0];
      const windows = (await pool.query<{ n: number }>(`select count(*)::int as n from transcript_windows where recording_id = $1`, [rec1])).rows[0].n;
      check("x4", "every job of the new call is done", js.length > 0 && js.every((j) => j.state === "done"), describe(js));
      check("x4", "the new call is ready and its transcript windows are written", row?.status === "ready" && windows > 0, JSON.stringify({ status: row?.status, windows }));
      check("x4", "no request went to api.anthropic.com", anthropicRequests === before, `requests: ${anthropicRequests - before}`);
    });

    // ---- x5 --------------------------------------------------------------------
    await runCase("x5", async () => {
      const recA = await makeRecording(fx, { segments: 4 });
      const recB = await makeRecording(fx, { segments: 4 });
      // recB as a promoted run built on names that have since changed: what made
      // a re_extract run.
      await pool.query(
        `update recordings set status = 'ready', metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('current_extraction_run', gen_random_uuid()::text, 'extraction_speaker_fingerprint', 'check-stale-fingerprint') where id = $1`,
        [recB],
      );
      const insert = async (recordingId: string, kind: string): Promise<string> =>
        (await pool.query<{ id: string }>(`insert into jobs (account_id, recording_id, kind) values ($1, $2, $3) returning id`, [fx.accountId, recordingId, kind])).rows[0].id;
      const jobA = await insert(recA, "extract");
      const jobB = await insert(recB, "re_extract");
      const before = anthropicRequests;
      const lines = await runWorker();
      const js = (await pool.query<JobRow>(`select id, recording_id, kind, state, attempts, error_class from jobs where id = any($1::uuid[]) order by kind`, [[jobA, jobB]])).rows;
      const written = await momentCount(`recording_id = any($1::uuid[])`, [[recA, recB]]);
      check("x5", "the old extract and re_extract jobs both end done, with no error", js.length === 2 && js.every((j) => j.state === "done" && j.error_class === null), describe(js));
      check("x5", "neither writes a moment", written === 0, `moments: ${written}`);
      check("x5", `each logs "${OFF_LINE}"`, [jobA, jobB].every((id) => lines.some((l) => l.includes(id) && l.includes(OFF_LINE))), lines.filter((l) => l.includes(jobA) || l.includes(jobB)).join(" | "));
      check("x5", "no request went to api.anthropic.com", anthropicRequests === before, `requests: ${anthropicRequests - before}`);
    });

    // ---- x6 --------------------------------------------------------------------
    await runCase("x6", async () => {
      const rec = await makeRecording(fx, { segments: 2 });
      const cli = (args: string[]): Promise<{ code: number | null; out: string; err: string }> =>
        new Promise((done) => {
          const child = spawn(process.execPath, ["--import", "tsx", "src/jobs/cli.ts", ...args], { cwd: SERVER_DIR, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
          let out = "";
          let err = "";
          child.stdout.on("data", (d) => (out += String(d)));
          child.stderr.on("data", (d) => (err += String(d)));
          child.on("close", (code) => done({ code, out, err }));
        });
      for (const kind of ["extract", "re_extract"]) {
        const id = (
          await pool.query<{ id: string }>(
            `insert into jobs (account_id, recording_id, kind, state, attempts, finished_at, error_class, last_error)
             values ($1, $2, $3, 'failed', 3, now(), 'BadRequestError', 'check: failed before step 3') returning id`,
            [fx.accountId, rec, kind],
          )
        ).rows[0].id;
        const r = await cli(["retry", id]);
        const row = (await pool.query<{ state: string; attempts: number }>(`select state, attempts from jobs where id = $1`, [id])).rows[0];
        check("x6", `jobs retry refuses the failed ${kind} job: exit 1, "${RETRY_REFUSAL}"`, r.code === 1 && r.err.includes(RETRY_REFUSAL), JSON.stringify({ code: r.code, out: r.out.trim(), err: r.err.trim().slice(0, 300) }));
        check("x6", `the ${kind} job is still failed, attempts 3`, row?.state === "failed" && row?.attempts === 3, JSON.stringify(row));
      }
    });

    // ---- x7 (control) ----------------------------------------------------------
    await runCase("x7", async () => {
      const run = randomUUID();
      rec7 = randomUUID();
      await db.insert(schema.recordings).values({
        id: rec7, accountId: fx.accountId, ownerMemberId: fx.memberId, slug: `check-${fx.tag}-${rec7.slice(0, 8)}`, title: "Older planning call", source: "check", sourceId: rec7,
        status: "ready", visibility: "private", startedAt: new Date("2026-09-01T09:00:00.000Z"), durationSec: 120, metadata: { current_extraction_run: run },
      });
      const [transcript] = await db.insert(schema.transcripts).values({ recordingId: rec7, provider: "check", language: "en", status: "ready" }).returning();
      const [me] = await db.insert(schema.speakers).values({ recordingId: rec7, label: "me" }).returning();
      await db.insert(schema.segments).values([
        { accountId: fx.accountId, recordingId: rec7, transcriptId: transcript.id, speakerId: me.id, startSec: 0, endSec: 9, text: "we went through the autumn plans", orderIndex: 0 },
        { accountId: fx.accountId, recordingId: rec7, transcriptId: transcript.id, speakerId: me.id, startSec: 10, endSec: 19, text: "and that was everything", orderIndex: 1 },
      ]);
      const moment = async (kind: string, title: string, summary: string, metadata: Record<string, unknown>): Promise<string> => {
        const [m] = await db
          .insert(schema.moments)
          .values({ accountId: fx.accountId, recordingId: rec7, kind, title, summary, startSec: 0, endSec: 9, embedding: vectorOf(`${title}\n${summary}`), embeddingModel: currentEmbeddingModel(), metadata })
          .returning({ id: schema.moments.id });
        return m.id;
      };
      extractedId = await moment("decision", "Move the walnut tasting to Thursday", `${PELL} and ${QUILL} agreed the walnut tasting moves to Thursday.`, { source: "extracted", extraction_run: run });
      handId = await moment("commitment", `${QUILL} files the gazebo permit`, `${QUILL} will file the gazebo permit with the council.`, { source: "hand_curated" });

      const client = await connect({ ...access, scope: [] });
      const momentIds = (c: Called): string[] => (Array.isArray(c.json?.moments) ? c.json.moments.map((m: { id: string }) => m.id) : []);
      const hitCalls = (c: Called): string[] => (Array.isArray(c.json?.hits) ? c.json.hits.map((h: { recordingId: string }) => h.recordingId) : []);

      const q1 = await call(client, "search_moments", { query: "walnut tasting" });
      check("x7", "search_moments query finds the stored extracted moment", momentIds(q1).includes(extractedId), q1.text.slice(0, 300));
      const q2 = await call(client, "search_moments", { query: "gazebo permit" });
      check("x7", "search_moments query finds the stored hand-curated moment", momentIds(q2).includes(handId), q2.text.slice(0, 300));
      const s1 = await call(client, "search_moments", { semanticQuery: "walnut tasting Thursday" });
      check("x7", "search_moments semanticQuery ranks the extracted moment first", momentIds(s1)[0] === extractedId, s1.text.slice(0, 300));
      const s2 = await call(client, "search_moments", { semanticQuery: "gazebo permit council" });
      check("x7", "search_moments semanticQuery ranks the hand-curated moment first", momentIds(s2)[0] === handId, s2.text.slice(0, 300));
      const ix = await call(client, "search_moments", { index: true });
      const listed = Array.isArray(ix.json?.recordings) ? (ix.json.recordings as Array<{ id: string; totalMoments: number }>) : [];
      check(
        "x7",
        "the index lists the new call with totalMoments 0 and the older call with 2",
        listed.find((r) => r.id === rec1)?.totalMoments === 0 && listed.find((r) => r.id === rec7)?.totalMoments === 2,
        JSON.stringify(listed.map((r) => [r.id === rec1 ? "new" : r.id === rec7 ? "older" : "other", r.totalMoments])),
      );
      const t1 = await call(client, "search_transcripts", { query: "marzipan arrives" });
      check("x7", "search_transcripts query finds the new call's line", hitCalls(t1).includes(rec1), t1.text.slice(0, 300));
      const t2 = await call(client, "search_transcripts", { semanticQuery: "marzipan delivery schedule" });
      check("x7", "search_transcripts semanticQuery ranks the new call first", hitCalls(t2)[0] === rec1, t2.text.slice(0, 300));
      const g = await call(client, "get_transcript", { recordingId: rec1 });
      check("x7", "get_transcript reads the new call's line", !g.isError && g.text.includes(P1_LINE), g.text.slice(0, 300));
      await client.close();
    });

    // ---- x8 --------------------------------------------------------------------
    await runCase("x8", async () => {
      const before = await momentCount(`account_id = $1`, [fx.accountId]);
      const r = await post(`/accounts/${fx.accountId}/moments`, { recordingId: rec7 || randomUUID(), kind: "decision", title: `${PELL} adds a note by hand`, startSec: 0, endSec: 5 });
      const after = await momentCount(`account_id = $1`, [fx.accountId]);
      check("x8", "POST /accounts/:accountId/moments answers 404", r.status === 404, JSON.stringify({ status: r.status, json: r.json }));
      check("x8", "and writes no moment", after === before, JSON.stringify({ before, after }));
    });
  } finally {
    const attempt = async (what: string, fn: () => Promise<unknown>): Promise<void> => {
      try {
        await fn();
      } catch (e) {
        failures++;
        say(`${WHO}: cleanup step "${what}" failed: ${firstLine(e)}`);
      }
    };
    await attempt("stop the workers", () => Promise.all(workers.map((w) => w.stop())));
    await attempt("close the server", async () => {
      server.close();
    });
    await attempt("drop the run's account", () => dropAccount(fx));
    await attempt("end the pool", () => endPool());
  }
  say("");
  for (const id of CASES) say(`${id} ${caseOk.has(id) ? (caseOk.get(id) ? "PASS" : "FAIL") : "NOT RUN"}`);
  say(failures === 0 ? `\n${WHO}: all passed` : `\n${WHO}: ${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  say(`${WHO}: crashed: ${err instanceof Error ? (err.stack ?? err.message).split("\n").slice(0, 4).join(" | ") : String(err)}`);
  process.exit(1);
});
