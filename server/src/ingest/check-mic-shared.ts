// Check for "Someone else spoke into my mic" (SAA-224 11-06, SAA-260 11-07):
// the identity answer's mic_shared, from POST /captures through the speaker
// names and the transcript (the saved file and MCP get_transcript's page). Real
// routes and the real database; the request's sign-in is a middleware that sets
// the access context the capture-token guard would. Names are made up. The host
// is "Jon Example". Extraction, and its shared-mic guards, were removed in
// SAA-370 step 3; their cases (b4 to b6) went with them.
//
//   b1  a first answer marking the mic shared (one guest): me has no name,
//       them is the guest, the host's attendee row stays, and the stored
//       answer carries mic_shared
//   b2  its saved transcript file puts the me lines under "Unattributed",
//       never the host's name; the guest's lines keep the guest's name
//   b3  the same in MCP get_transcript's page
//   c0  control (unchanged): the same call unmarked names me the host, and its
//       transcript puts the me lines under the host
//   c1  a correction that ticks the box: me loses its name, the host's
//       attendee row stays, no re_extract is queued, and the stored answer
//       carries mic_shared
//   c2  a correction that unticks it, sent without the field (the recorder
//       sends mic_shared only when ticked): me, unnamed before it, is the host
//       again, no re_extract is queued, and the stored answer no longer
//       carries mic_shared
//   c3  control (unchanged): an unanswered call's transcript keeps today's
//       fallback for me ("Unnamed voice N", not "Unattributed")
//
//   scripts/scratch-db.sh run check-mic-shared

import express from "express";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { pool } from "../db/index.js";
import { dropAccount, endPool, makeAccount, refuseUnlessScratch } from "../extract/fixtures-for-checks.js";
import { errorHandler } from "../lib/http.js";
import { captureScopeRouter } from "../routes/capture-scope.js";
import { capturesPost } from "../routes/captures.js";
import { getTranscriptPage } from "../services/transcript.js";

let failures = 0;
function check(name: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok || !detail ? "" : `\n     ${detail}`}`);
  if (!ok) failures++;
}

type Seg = { track: "me" | "them"; startMs: number; endMs: number; text: string };
const seg = (track: "me" | "them", startSec: number, endSec: number, text: string): Seg =>
  ({ track, startMs: startSec * 1000, endMs: endSec * 1000, text });
const CALL: Seg[] = [seg("me", 0, 1.5, "opening line"), seg("them", 2, 4, "first reply"), seg("me", 5, 7, "second line"), seg("them", 8, 10, "second reply")];

const HOST = "Jon Example";
const GUEST = "Gina Guest";

function payload(segments: Seg[], extra: Record<string, unknown> = {}): Record<string, unknown> & { captureId: string } {
  const id = randomUUID().toUpperCase();
  const report = (track: "tap" | "mic", label: "them" | "me") => ({ track, label, band: "live", verdict: "live", permission: "granted", rms: 0.02, peak: 0.4, nonzero_fraction: 0.9, duration_s: 10, gaps: [], note: "check" });
  return {
    captureId: id,
    startedAt: "2026-11-07T10:00:00.000Z",
    stem: `check-mic-shared-${id.slice(0, 8).toLowerCase()}`,
    engine: "parakeet",
    model: "check-model",
    language: "en",
    segments,
    sourceFidelity: { declaredTurnCount: segments.length, declaredBodyChars: segments.reduce((n, x) => n + x.text.length, 0), countedFrom: "check-mic-shared" },
    classification: { verdict: "both_present", concern: false, reason: "check", excludedLabels: [] as string[], tracks: { tap: report("tap", "them"), mic: report("mic", "me") } },
    capture: { permissions: { tap: "granted", mic: "granted" }, triggerApp: null },
    ...extra,
  };
}

const answer = (answeredAt: string, guests: string[], o: { micShared?: boolean; corrects?: string } = {}) => ({
  identity_version: 2,
  answered_at: answeredAt,
  self: { name: HOST, source: "account_display_name" },
  guests: guests.map((name) => ({ name })),
  scope: "work",
  ...(o.micShared ? { mic_shared: true } : {}),
  ...(o.corrects !== undefined ? { corrects: o.corrects } : {}),
});

async function main(): Promise<void> {
  await refuseUnlessScratch("check-mic-shared");
  const fx = await makeAccount("check-mic-shared");
  const ctx = { accountId: fx.accountId, memberId: fx.memberId, role: "member", authUserId: "check", email: "check@clipwise.test", scope: ["clipwise:capture"] };
  const app = express();
  app.use(express.json({ limit: "16mb" }));
  app.use((req, _res, next) => {
    req.access = ctx as typeof req.access;
    next();
  });
  app.post("/captures", capturesPost);
  app.use(captureScopeRouter);
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (body: unknown): Promise<{ status: number; json: Record<string, unknown> }> => {
    const res = await fetch(`${base}/captures`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };
  const speaker = async (rec: string, label: string): Promise<string | null> =>
    (await pool.query(`select display_name from speakers where recording_id = $1 and label = $2`, [rec, label])).rows[0]?.display_name ?? null;
  const hostRow = async (rec: string): Promise<string | null> =>
    (await pool.query(`select name from attendees where recording_id = $1 and is_host`, [rec])).rows[0]?.name ?? null;
  const storedIdentity = async (rec: string): Promise<Record<string, unknown> | null> =>
    (await pool.query(`select metadata->'identity' as identity from recordings where id = $1`, [rec])).rows[0]?.identity ?? null;
  const reextracts = async (rec: string): Promise<number> =>
    (await pool.query(`select count(*)::int as n from jobs where recording_id = $1 and kind = 're_extract'`, [rec])).rows[0].n;
  // Names in the saved transcript file ("M:SS - Name") and in the page ("[#i M:SS] Name: text").
  const fileNames = async (captureId: string): Promise<string[]> => {
    const res = await fetch(`${base}/captures/${captureId}/transcript`);
    const json = (await res.json()) as { text?: string };
    return [...new Set([...(json.text ?? "").matchAll(/^\d+:\d\d - (.+)$/gm)].map((m) => m[1]))].sort();
  };
  const pageNames = async (rec: string): Promise<string[]> => {
    const { page } = await getTranscriptPage(ctx as Parameters<typeof getTranscriptPage>[0], rec, {});
    return [...new Set([...JSON.stringify(page).matchAll(/\] ([^:\\]+): /g)].map((m) => m[1]))].sort();
  };

  try {
    // b1-b3: a first answer marking the mic shared.
    const p1 = payload(CALL, { identity: answer("2026-11-07T10:20:00.000Z", [GUEST], { micShared: true }) });
    const r1 = await post(p1);
    const rec1 = String(r1.json.recordingId);
    const id1 = await storedIdentity(rec1);
    check(
      "b1: a first answer marking the mic shared: me has no name, them is the guest, the host's attendee row stays, and the stored answer carries mic_shared",
      r1.status === 201 && (await speaker(rec1, "me")) === null && (await speaker(rec1, "them")) === GUEST && (await hostRow(rec1)) === HOST && id1?.mic_shared === true,
      `${r1.status}; me ${JSON.stringify(await speaker(rec1, "me"))}, them ${JSON.stringify(await speaker(rec1, "them"))}, host row ${JSON.stringify(await hostRow(rec1))}, stored mic_shared ${JSON.stringify(id1?.mic_shared)}`,
    );
    const f1 = await fileNames(p1.captureId);
    check(
      "b2: its saved transcript file puts the me lines under Unattributed, never the host's name; the guest's lines keep the guest's name",
      JSON.stringify(f1) === JSON.stringify([GUEST, "Unattributed"].sort()),
      JSON.stringify(f1),
    );
    const g1 = await pageNames(rec1);
    check("b3: the same in MCP get_transcript's page", JSON.stringify(g1) === JSON.stringify([GUEST, "Unattributed"].sort()), JSON.stringify(g1));

    // c0: the same call unmarked; then c1, c2 correct it.
    const A = "2026-11-07T10:30:00.000Z";
    const B = "2026-11-07T10:40:00.000Z";
    const C = "2026-11-07T10:50:00.000Z";
    const p3 = payload(CALL, { identity: answer(A, [GUEST]) });
    const r3 = await post(p3);
    const rec3 = String(r3.json.recordingId);
    const f3 = await fileNames(p3.captureId);
    check(
      "c0: control (unchanged): the same call unmarked names me the host, and its transcript puts the me lines under the host",
      r3.status === 201 && (await speaker(rec3, "me")) === HOST && JSON.stringify(f3) === JSON.stringify([GUEST, HOST].sort()),
      `${r3.status}; me ${JSON.stringify(await speaker(rec3, "me"))}; file ${JSON.stringify(f3)}`,
    );

    const r4 = await post({ ...p3, identity: answer(B, [GUEST], { micShared: true, corrects: A }) });
    const id4 = await storedIdentity(rec3);
    const n4 = await reextracts(rec3);
    const me4 = await speaker(rec3, "me");
    check(
      "c1: a correction that ticks the box: me loses its name, the host's attendee row stays, no re_extract is queued, and the stored answer carries mic_shared",
      r4.status === 200 && r4.json.identityApplied === true && me4 === null && (await hostRow(rec3)) === HOST && n4 === 0 && id4?.mic_shared === true,
      `${r4.status} applied ${JSON.stringify(r4.json.identityApplied)}; me ${JSON.stringify(me4)}; host row ${JSON.stringify(await hostRow(rec3))}; re_extract ${n4}; stored mic_shared ${JSON.stringify(id4?.mic_shared)}`,
    );

    const r5 = await post({ ...p3, identity: answer(C, [GUEST], { corrects: B }) });
    const id5 = await storedIdentity(rec3);
    const n5 = await reextracts(rec3);
    const me5 = await speaker(rec3, "me");
    check(
      "c2: a correction that unticks it, sent without the field: me, unnamed before it, is the host again, no re_extract is queued, and the stored answer no longer carries mic_shared",
      r5.status === 200 && me4 === null && me5 === HOST && n5 === 0 && id5 !== null && !("mic_shared" in id5) && id5.answered_at === C,
      `${r5.status}; me before ${JSON.stringify(me4)}, after ${JSON.stringify(me5)}; re_extract ${n5}; stored keys ${JSON.stringify(id5 ? Object.keys(id5) : null)}`,
    );

    // c3: no answer at all.
    const p7 = payload(CALL);
    await post(p7);
    const f7 = await fileNames(p7.captureId);
    check(
      "c3: control (unchanged): an unanswered call's transcript keeps today's fallback for me (Unnamed voice N, not Unattributed)",
      !f7.includes("Unattributed") && f7.length === 2 && f7.every((n) => /^Unnamed voice \d+$/.test(n)),
      JSON.stringify(f7),
    );
  } finally {
    server.close();
    await dropAccount(fx);
    await endPool();
  }
  console.log(`\n${failures === 0 ? "all passed" : `${failures} failed`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
