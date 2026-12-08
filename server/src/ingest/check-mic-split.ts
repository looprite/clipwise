// Check for the member's mic split on the server (SAA-405 P4): POST /captures's
// micSplit, stored as metadata.mic_split, and the MIC_VOICE_NAMING switch that
// decides, when a call is read, whether it names anyone. Real routes and the real
// database; the request's sign-in is a middleware that sets the access context the
// capture-token guard would. Names are read back through the real MCP tools
// (get_transcript, search_transcripts, over an in-memory client) and the saved
// transcript file. The switch is flipped by setting process.env between reads.
// Every name is made up; the host is "Rowan Example".
//
// The call (CALL): mic voices 3 (the member) and 4, call voices numbered apart.
//   #0 me   mic 3      #1 them    #2 me  mic 4     #3 me  unmarked
//   #4 them            #5 me  mic 3                #6 me  mic 4
//
//   c0  control: an old payload (no split) reads the same, byte for byte, with the
//       switch unset, log_only and name, and names the host and the guest; prints
//       the page's SHA-256, to compare with main's (CLIPWISE_CHECK_CONTROL=
//       control-only runs c0 alone and loads nothing P4 added, so it also runs
//       on main)
//   c1  old validation: a voiceIndex on a mic line without micSplit is refused
//       with today's message
//   d   default: a split call read with the switch unset is the control
//   t   the switch's spelling: "Name", "NAME" and "true" read as the control, byte
//       for byte; " name " names (the value is trimmed); the startup line calls
//       "Name" unrecognised
//   n1  name: the member's lines are the host's, voice 4's are "Unnamed voice 4",
//       the unmarked mic line is Unattributed, the call lines keep the guest
//   n2  name, after a one-guest answer merged the call voices back into `them`:
//       the guest's name is on no mic line, the host's only on the member's
//   n3  name, no member matched: no mic line has the host's name
//   n4  the box ticked: every mic line Unattributed in both modes, split or not
//   n5  name, a solo split (one voice, the member, some lines unmarked): the
//       control, byte for byte
//   n6  the same call with solo=false under name: the unmarked lines Unattributed
//   l1  log_only: page, file and search identical to a twin without the split,
//       and exactly one mic-split line with the right counts and no line's text;
//       the box's answer is in it (mic_shared=false here, true on n4's call)
//   a   flip: log_only, name, log_only gives control, named, control
//   b   a mic voice's name posted under log_only is stored, not shown; shown after
//       the flip; hidden after flipping back; a later answer keeps it unless it is
//       a rename, and a rename to "Not sure" clears it; the member's index is
//       never named this way
//   v   refusals: a mic line's voice not listed, a member not listed, a mic voice
//       sharing a call voice's index, a mic voice listed twice, solo with two
//       voices, solo with no member
//   r   a repeat of the same capture leaves the stored split as it was
//   me1 "This is me" (SAA-405 P5, S1): a call stored with no member (voices 3 and
//       4, voice 3 named by the member while it was another voice), repeated with
//       member 3 and its lines re-assigned: voice 3's lines are the host's, the
//       re-assigned unmarked line too; the stored name for voice 3 is gone; one
//       "mic-split: member set:" line with the counts and no line's text or name,
//       and no "mic-split: recording=" line
//   me1b the same repeat again changes nothing and logs nothing
//   me2 refused: the voices differ (a voice's seconds; a voice added)
//   me3 refused: the member is already set (3 -> 4)
//   me4 refused: the stored split is solo (it has a member, so me3's rule refuses
//       it too)
//   me4b refused: a stored split that is solo with no member, a state the route
//       never stores (written into the row directly), so the solo rule is shown
//       on its own
//   me5 refused: the incoming member is not one of its voices (400, the existing
//       validation)
//   me6 refused: the repeat drops a track the first request kept, so its lines
//       would be numbered against other rows
//   me7 refused: the incoming split is solo (a member's answer never makes a call
//       solo)
//   me8 refused: the incoming split has no member either (different lines alone
//       never replace a split)
//   me9 refused: a capture stored with no split, repeated with one that names a
//       member: still no split stored
//   me10 refused: a capture stored with a no-member split, repeated without a
//       split: the stored split stays
//   Each refusal: the split, the names and get_transcript as before, and no
//   member-set line.
//   m1  ingest drops the call track ahead of the marked mic lines (excluded):
//       under name each kept line keeps its own voice, line by line
//   s   search_transcripts' speaker follows the switch
//
//   scripts/scratch-db.sh run check-mic-split
//   CLIPWISE_CHECK_CONTROL=control-only scripts/scratch-db.sh run check-mic-split

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import express from "express";
import { createHash, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { AccessContext } from "../access/context.js";
import { pool } from "../db/index.js";
import { dropAccount, endPool, makeAccount, refuseUnlessScratch } from "../extract/fixtures-for-checks.js";
import { errorHandler } from "../lib/http.js";
import { createMcpServer } from "../mcp/server.js";
import { captureScopeRouter } from "../routes/capture-scope.js";
import { capturesPost } from "../routes/captures.js";

// scratch-db.sh run passes no arguments, but passes CLIPWISE_CHECK_CONTROL.
const CONTROL_ONLY = process.env.CLIPWISE_CHECK_CONTROL === "control-only";
const SWITCH = "MIC_VOICE_NAMING";

let failures = 0;
function check(name: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok || !detail ? "" : `\n     ${detail.slice(0, 600)}`}`);
  if (!ok) failures++;
}

function setSwitch(value: string): void {
  if (value === "unset") delete process.env[SWITCH];
  else process.env[SWITCH] = value;
}

const HOST = "Rowan Example";
const GUEST = "Ines Guestly";
const ROOM = "Theo Roomer";
const ROOM2 = "Pia Otherfield";

type Seg = { track: "me" | "them"; startMs: number; endMs: number; text: string; voiceIndex?: number };
const seg = (track: "me" | "them", startSec: number, text: string, voiceIndex?: number): Seg => ({
  track,
  startMs: startSec * 1000,
  endMs: (startSec + 1.5) * 1000,
  text,
  ...(voiceIndex !== undefined ? { voiceIndex } : {}),
});

// The call, with each mic line's intended voice (3 member, 4 other, undefined unmarked).
const TEXTS = [
  "member opens the meeting",
  "guest answers first",
  "room voice adds pumpernickel",
  "an unclear mic line",
  "guest answers second",
  "member speaks again",
  "room voice once more",
];
const MIC_VOICE: Array<number | undefined> = [3, undefined, 4, undefined, undefined, 3, 4];
const TRACKS: Array<"me" | "them"> = ["me", "them", "me", "me", "them", "me", "me"];
const callSegs = (marks: Array<number | undefined> = MIC_VOICE, callVoices?: Array<number | undefined>): Seg[] =>
  TEXTS.map((t, i) => seg(TRACKS[i], i * 2, t, TRACKS[i] === "me" ? marks[i] : callVoices?.[i]));
const plain = (): Seg[] => callSegs([], undefined);

const twoVoiceSplit = { voices: [{ voiceIndex: 3, totalSeconds: 4.5 }, { voiceIndex: 4, totalSeconds: 3 }], memberVoiceIndex: 3, solo: false };

function payload(segments: Seg[], extra: Record<string, unknown> = {}, excluded: string[] = []): Record<string, unknown> & { captureId: string } {
  const id = randomUUID().toUpperCase();
  const report = (track: "tap" | "mic", label: "them" | "me") => ({ track, label, band: "live", verdict: "live", permission: "granted", rms: 0.02, peak: 0.4, nonzero_fraction: 0.9, duration_s: 14, gaps: [], note: "check" });
  return {
    captureId: id,
    startedAt: "2026-12-06T10:00:00.000Z",
    stem: `check-mic-split-${id.slice(0, 8).toLowerCase()}`,
    engine: "parakeet",
    model: "check-model",
    language: "en",
    segments,
    sourceFidelity: { declaredTurnCount: segments.length, declaredBodyChars: segments.reduce((n, x) => n + x.text.length, 0), countedFrom: "check-mic-split" },
    classification: { verdict: "both_present", concern: false, reason: "check", excludedLabels: excluded, tracks: { tap: report("tap", "them"), mic: report("mic", "me") } },
    capture: { permissions: { tap: "granted", mic: "granted" }, triggerApp: null },
    ...extra,
  };
}

const answer = (answeredAt: string, guests: string[], o: { micShared?: boolean } = {}) => ({
  identity_version: 2,
  answered_at: answeredAt,
  self: { name: HOST, source: "account_display_name" },
  guests: guests.map((name) => ({ name })),
  scope: "work",
  ...(o.micShared ? { mic_shared: true } : {}),
});
const ID1 = answer("2026-12-06T10:20:00.000Z", [GUEST]);

// Everything written to stdout and stderr while fn runs (the route logs in-process).
async function during<T>(fn: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  const mine: string[] = [];
  const grab = ((chunk: unknown) => {
    mine.push(...String(chunk).split("\n").filter(Boolean));
    return true;
  }) as typeof process.stdout.write;
  process.stdout.write = grab;
  process.stderr.write = grab;
  try {
    return { result: await fn(), lines: mine };
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
}

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

async function main(): Promise<void> {
  await refuseUnlessScratch("check-mic-split");
  const fx = await makeAccount("check-mic-split");
  const ctx = { accountId: fx.accountId, memberId: fx.memberId, role: "member", authUserId: "check", email: "check@clipwise.test", scope: ["clipwise:capture"] } as unknown as AccessContext;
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

  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createMcpServer(ctx).connect(serverSide);
  const client = new Client({ name: "check-mic-split", version: "1" });
  await client.connect(clientSide);
  const tool = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const { result } = await during(() => client.callTool({ name, arguments: args }));
    return String(((result as { content?: Array<{ text?: string }> }).content ?? [])[0]?.text ?? "");
  };

  const post = async (body: unknown): Promise<{ status: number; json: Record<string, unknown>; lines: string[] }> => {
    const { result, lines } = await during(async () => {
      const res = await fetch(`${base}/captures`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    });
    return { ...result, lines };
  };
  const created = async (body: unknown): Promise<string> => {
    const r = await post(body);
    if (r.status !== 201) throw new Error(`post: ${r.status} ${JSON.stringify(r.json).slice(0, 300)}`);
    return String(r.json.recordingId);
  };
  // get_transcript's lines, after its head ("---").
  const page = async (rec: string): Promise<string> => {
    const text = await tool("get_transcript", { recordingId: rec });
    const at = text.indexOf("\n---\n");
    return at < 0 ? `NO PAGE: ${text.slice(0, 200)}` : text.slice(at + 5);
  };
  // Each line's speaker, by segment number, from get_transcript.
  const speakers = async (rec: string): Promise<string[]> => {
    const out: string[] = [];
    for (const m of (await page(rec)).matchAll(/^\[#(\d+) [\d:]+\] ([^:]+): /gm)) out[Number(m[1])] = m[2];
    return out;
  };
  // The saved transcript file's turns, after its header.
  const fileBody = async (captureId: string): Promise<string> => {
    const res = await fetch(`${base}/captures/${captureId}/transcript`);
    const text = ((await res.json()) as { text?: string }).text ?? "";
    const at = text.indexOf("\n---\n\n");
    return at < 0 ? `NO FILE: ${res.status}` : text.slice(at + 6);
  };
  // search_transcripts' speaker on the line holding `word`, in one call.
  const searchSpeaker = async (rec: string, word: string): Promise<string> => {
    const text = await tool("search_transcripts", { query: word, recordingId: rec, scope: "all" });
    try {
      const json = JSON.parse(text) as { hits?: Array<{ speaker?: string }> };
      return json.hits && json.hits.length === 1 ? String(json.hits[0].speaker) : `hits=${json.hits?.length}`;
    } catch {
      return `unparsed: ${text.slice(0, 120)}`;
    }
  };
  const meta = async (rec: string, key: string): Promise<unknown> =>
    (await pool.query(`select metadata->$2 as v from recordings where id = $1`, [rec, key])).rows[0]?.v ?? null;

  try {
    // ---- c0: control, an old payload --------------------------------------
    const p0 = payload(plain(), { identity: ID1 });
    const rec0 = await created(p0);
    const control: Record<string, string> = {};
    for (const v of ["unset", "log_only", "name"] as const) {
      setSwitch(v);
      control[v] = await page(rec0);
    }
    setSwitch("unset");
    const sp0 = await speakers(rec0);
    const want0 = TRACKS.map((t) => (t === "me" ? HOST : GUEST));
    check(
      "c0: an old payload reads the same, byte for byte, with the switch unset, log_only and name, and names the host on mic lines and the guest on call lines",
      control.unset === control.log_only && control.unset === control.name && JSON.stringify(sp0) === JSON.stringify(want0),
      `${JSON.stringify(sp0)}; same across switch: ${control.unset === control.log_only && control.unset === control.name}`,
    );
    console.log(`control-sha256 ${sha(control.unset)}`);
    if (CONTROL_ONLY) return;

    const controlFile = await fileBody(p0.captureId);

    // ---- c1: old validation unchanged -------------------------------------
    const c1 = await post(payload(callSegs(), { identity: ID1 }));
    check(
      "c1: a voiceIndex on a mic line without micSplit is refused with today's message",
      c1.status === 400 && JSON.stringify(c1.json).includes("only a them segment has a voice"),
      `${c1.status} ${JSON.stringify(c1.json).slice(0, 300)}`,
    );

    // ---- the split call, posted under log_only ----------------------------
    setSwitch("log_only");
    const p1 = payload(callSegs(), { identity: ID1, micSplit: twoVoiceSplit });
    const r1 = await post(p1);
    const rec1 = String(r1.json.recordingId);
    const twin = payload(plain(), { identity: ID1 });
    const recTwin = await created(twin);

    // ---- l1 ----------------------------------------------------------------
    const logLines = r1.lines.filter((l) => l.startsWith("mic-split:"));
    const wantLog = `mic-split: recording=${rec1} mode=log_only mic_lines=5 member=2 other_voice=2 unmarked=1 voices=2 solo=false mic_shared=false`;
    const leaks = logLines.filter((l) => TEXTS.some((t) => l.includes(t)) || [HOST, GUEST].some((n) => l.includes(n)));
    const l1Page = await page(rec1);
    const l1File = await fileBody(p1.captureId);
    const l1Search = await searchSpeaker(rec1, "pumpernickel");
    check(
      "l1: log_only: page, file and search are identical to the twin without the split, and one mic-split line with the right counts (mic_shared=false) and no line's text or name",
      r1.status === 201 &&
        l1Page === (await page(recTwin)) &&
        l1Page === control.unset &&
        l1File === (await fileBody(twin.captureId)) &&
        l1File === controlFile &&
        l1Search === HOST &&
        logLines.length === 1 &&
        logLines[0] === wantLog &&
        leaks.length === 0,
      `${r1.status}; page same ${l1Page === control.unset}; file same ${l1File === controlFile}; search ${l1Search}; log ${JSON.stringify(logLines)}`,
    );

    // ---- d: the default ----------------------------------------------------
    setSwitch("unset");
    check("d: a split call read with the switch unset is the control", (await page(rec1)) === control.unset, JSON.stringify(await speakers(rec1)));

    // ---- t: the switch's spelling ------------------------------------------
    // Imported here, after control-only has returned, so that mode loads
    // nothing P4 added and runs on main too.
    const { describeMicNamingSetting } = await import("../lib/mic-naming.js");
    const spelled: Record<string, string> = {};
    for (const v of ["Name", "NAME", "true"]) {
      setSwitch(v);
      spelled[v] = await page(rec1);
    }
    setSwitch("Name");
    const nameLine = describeMicNamingSetting();
    setSwitch(" name ");
    const spaced = await speakers(rec1);
    const wantNamed = [HOST, GUEST, "Unnamed voice 4", "Unattributed", GUEST, HOST, "Unnamed voice 4"];
    check(
      't: "Name", "NAME" and "true" read as the control, byte for byte; " name " names; the startup line calls "Name" unrecognised',
      Object.values(spelled).every((p) => p === control.unset) &&
        JSON.stringify(spaced) === JSON.stringify(wantNamed) &&
        nameLine === `mic naming: log_only (${SWITCH} unrecognised)`,
      `control: ${JSON.stringify(Object.fromEntries(Object.entries(spelled).map(([k, p]) => [k, p === control.unset])))}; spaced ${JSON.stringify(spaced)}; line ${JSON.stringify(nameLine)}`,
    );
    setSwitch("unset");

    // ---- n1 ------------------------------------------------------------------
    setSwitch("name");
    const want1 = [HOST, GUEST, "Unnamed voice 4", "Unattributed", GUEST, HOST, "Unnamed voice 4"];
    const sp1 = await speakers(rec1);
    check(
      "n1: name: the member's lines are the host's, voice 4's are Unnamed voice 4, the unmarked mic line is Unattributed, the call lines keep the guest",
      JSON.stringify(sp1) === JSON.stringify(want1),
      JSON.stringify(sp1),
    );
    const named1File = await fileBody(p1.captureId);
    check(
      "n1: the saved file names them the same way",
      named1File.includes(`0:04 - Unnamed voice 4`) && named1File.includes(`0:06 - Unattributed`) && named1File.includes(`0:00 - ${HOST}`) && !named1File.includes(`0:12 - ${HOST}`),
      named1File.slice(0, 400),
    );

    // ---- s -------------------------------------------------------------------
    const sName = await searchSpeaker(rec1, "pumpernickel");
    setSwitch("log_only");
    const sLog = await searchSpeaker(rec1, "pumpernickel");
    check("s: search_transcripts' speaker follows the switch (name: Unnamed voice 4; log_only: the host)", sName === "Unnamed voice 4" && sLog === HOST, `name ${sName}; log_only ${sLog}`);

    // ---- a: flip sequence ------------------------------------------------------
    setSwitch("log_only");
    const a1 = await page(rec1);
    setSwitch("name");
    const a2 = await page(rec1);
    setSwitch("log_only");
    const a3 = await page(rec1);
    check(
      "a: log_only, name, log_only gives control, named, control",
      a1 === control.unset && a3 === a1 && a2 !== a1 && a2.includes("] Unnamed voice 4: room voice adds pumpernickel"),
      `a1=control ${a1 === control.unset}; a3=a1 ${a3 === a1}; a2 differs ${a2 !== a1}`,
    );

    // ---- n2: the merge path ----------------------------------------------------
    const callVoices: Array<number | undefined> = [undefined, 1, undefined, undefined, 2, undefined, undefined];
    const p2 = payload(callSegs(MIC_VOICE, callVoices), {
      voices: [{ voiceIndex: 1, totalSeconds: 1.5 }, { voiceIndex: 2, totalSeconds: 1.5 }],
      micSplit: twoVoiceSplit,
    });
    const rec2 = await created(p2);
    const r2 = await post({ ...p2, identity: answer("2026-12-06T10:30:00.000Z", [GUEST]) });
    const voiceRows2 = (await pool.query(`select count(*)::int as n from speakers where recording_id = $1 and label like 'Voice %'`, [rec2])).rows[0].n;
    setSwitch("name");
    const sp2 = await speakers(rec2);
    const micIdx = TRACKS.flatMap((t, i) => (t === "me" ? [i] : []));
    check(
      "n2: name, after a one-guest answer merged the call voices into them: the guest's name is on no mic line, the host's only on the member's",
      r2.status === 200 && voiceRows2 === 0 && micIdx.every((i) => sp2[i] !== GUEST) && micIdx.every((i) => (sp2[i] === HOST) === (MIC_VOICE[i] === 3)) && sp2[1] === GUEST && sp2[4] === GUEST,
      `${r2.status}; Voice rows left ${voiceRows2}; ${JSON.stringify(sp2)}`,
    );

    // ---- n3: no member ---------------------------------------------------------
    const p3 = payload(callSegs([undefined, undefined, 4, undefined, undefined, undefined, 4]), {
      identity: ID1,
      micSplit: { voices: [{ voiceIndex: 4, totalSeconds: 3 }], memberVoiceIndex: null, solo: false },
    });
    const rec3 = await created(p3);
    const sp3 = await speakers(rec3);
    check(
      "n3: name, no member matched: no mic line has the host's name",
      micIdx.every((i) => sp3[i] !== HOST) && sp3[2] === "Unnamed voice 4" && sp3[0] === "Unattributed" && sp3[3] === "Unattributed",
      JSON.stringify(sp3),
    );

    // ---- n4: the box ticked ----------------------------------------------------
    const tickedId = answer("2026-12-06T10:20:00.000Z", [GUEST], { micShared: true });
    const p4 = payload(callSegs(), { identity: tickedId, micSplit: twoVoiceSplit });
    setSwitch("log_only");
    const r4 = await post(p4);
    const rec4 = String(r4.json.recordingId);
    const twin4 = await created(payload(plain(), { identity: tickedId }));
    const n4: Record<string, string[]> = {};
    for (const v of ["log_only", "name"] as const) {
      setSwitch(v);
      n4[`split-${v}`] = await speakers(rec4);
      n4[`plain-${v}`] = await speakers(twin4);
    }
    const n4log = r4.lines.filter((l) => l.startsWith("mic-split:"));
    check(
      "n4: the box ticked: every mic line Unattributed in both modes, split or not; its mic-split line says mic_shared=true",
      Object.values(n4).every((sp) => micIdx.every((i) => sp[i] === "Unattributed") && sp[1] === GUEST) &&
        n4log.length === 1 &&
        n4log[0] === `mic-split: recording=${rec4} mode=log_only mic_lines=5 member=2 other_voice=2 unmarked=1 voices=2 solo=false mic_shared=true`,
      `${JSON.stringify(n4)}; log ${JSON.stringify(n4log)}`,
    );

    // ---- n5, n6: the solo rule ---------------------------------------------
    const soloMarks: Array<number | undefined> = [3, undefined, undefined, undefined, undefined, 3, undefined];
    const soloSplit = { voices: [{ voiceIndex: 3, totalSeconds: 3 }], memberVoiceIndex: 3, solo: true };
    const p5 = payload(callSegs(soloMarks), { identity: ID1, micSplit: soloSplit });
    const r5 = await post(p5);
    const rec5 = String(r5.json.recordingId);
    setSwitch("name");
    const n5Page = await page(rec5);
    const n5log = r5.lines.filter((l) => l.startsWith("mic-split:"));
    check(
      "n5: name, a solo split (one voice, the member, some lines unmarked) is the control, byte for byte; its log line says solo=true",
      n5Page === control.unset && n5log.length === 1 && n5log[0].includes(" solo=true ") && n5log[0].includes(" unmarked=3 "),
      `same ${n5Page === control.unset}; ${JSON.stringify(await speakers(rec5))}; log ${JSON.stringify(n5log)}`,
    );
    const rec6 = await created(payload(callSegs(soloMarks), { identity: ID1, micSplit: { ...soloSplit, solo: false } }));
    const sp6 = await speakers(rec6);
    check(
      "n6: the same call with solo=false under name: the unmarked mic lines are Unattributed, the member's the host's",
      sp6[0] === HOST && sp6[5] === HOST && [2, 3, 6].every((i) => sp6[i] === "Unattributed"),
      JSON.stringify(sp6),
    );

    // ---- b: mic voice names ------------------------------------------------
    setSwitch("log_only");
    const vn = (answeredAt: string, voices: Array<{ voiceIndex: number; name: string | null }>, rename = false) => ({
      voice_names_version: 1,
      answered_at: answeredAt,
      voices,
      ...(rename ? { rename: true } : {}),
    });
    const pb = payload(callSegs(), {
      identity: ID1,
      micSplit: twoVoiceSplit,
      voiceNames: vn("2026-12-06T10:21:00.000Z", [{ voiceIndex: 4, name: ROOM }, { voiceIndex: 3, name: "Not The Member" }]),
    });
    const recB = await created(pb);
    const storedB = await meta(recB, "mic_voice_names");
    const storedAnswer = (await meta(recB, "voice_names")) as { voices?: unknown[] } | null;
    const bLog = await page(recB);
    setSwitch("name");
    const bName = await speakers(recB);
    setSwitch("log_only");
    const bBack = await page(recB);
    check(
      "b: a mic voice's name posted under log_only is stored (mic_voice_names, and in voice_names), not shown; shown after the flip; hidden after flipping back; the member's index is not named",
      JSON.stringify(storedB) === JSON.stringify({ "4": ROOM }) &&
        (storedAnswer?.voices ?? []).length === 2 &&
        bLog === control.unset &&
        bName[2] === ROOM && bName[6] === ROOM && bName[0] === HOST && bName[5] === HOST &&
        bBack === control.unset,
      `stored ${JSON.stringify(storedB)}; log_only same ${bLog === control.unset}; name ${JSON.stringify(bName)}; back same ${bBack === control.unset}`,
    );
    await post({ ...pb, voiceNames: vn("2026-12-06T10:22:00.000Z", [{ voiceIndex: 4, name: ROOM2 }]) });
    const kept = await meta(recB, "mic_voice_names");
    await post({ ...pb, voiceNames: vn("2026-12-06T10:23:00.000Z", [{ voiceIndex: 4, name: ROOM2 }], true) });
    const renamed = await meta(recB, "mic_voice_names");
    await post({ ...pb, voiceNames: vn("2026-12-06T10:24:00.000Z", [{ voiceIndex: 4, name: null }], true) });
    const cleared = await meta(recB, "mic_voice_names");
    setSwitch("name");
    const bCleared = await speakers(recB);
    check(
      "b: a later answer keeps the name unless it is a rename; a rename replaces it; a rename to Not sure clears it (Unnamed voice 4 again)",
      JSON.stringify(kept) === JSON.stringify({ "4": ROOM }) &&
        JSON.stringify(renamed) === JSON.stringify({ "4": ROOM2 }) &&
        JSON.stringify(cleared) === JSON.stringify({}) &&
        bCleared[2] === "Unnamed voice 4",
      `kept ${JSON.stringify(kept)}; renamed ${JSON.stringify(renamed)}; cleared ${JSON.stringify(cleared)}; ${JSON.stringify(bCleared)}`,
    );

    // ---- v: refusals ---------------------------------------------------------
    const refusals: Array<[string, Record<string, unknown>, string]> = [
      ["a mic line's voice not listed", payload(callSegs([3, undefined, 5]), { micSplit: twoVoiceSplit }), "not one of the listed mic voices"],
      ["a member not listed", payload(callSegs(), { micSplit: { ...twoVoiceSplit, memberVoiceIndex: 7 } }), "not one of the listed mic voices"],
      [
        "a mic voice sharing a call voice's index",
        payload(callSegs(MIC_VOICE, [undefined, 3, undefined, undefined, 1]), { voices: [{ voiceIndex: 3, totalSeconds: 1.5 }, { voiceIndex: 1, totalSeconds: 1.5 }], micSplit: twoVoiceSplit }),
        "a mic voice shares its index with a call voice",
      ],
      ["a mic voice listed twice", payload(callSegs(), { micSplit: { ...twoVoiceSplit, voices: [...twoVoiceSplit.voices, { voiceIndex: 4, totalSeconds: 1 }] } }), "a voiceIndex is listed twice"],
      ["solo with two voices", payload(callSegs(), { micSplit: { ...twoVoiceSplit, solo: true } }), "a solo split has exactly one mic voice, the member's"],
      ["solo with no member", payload(callSegs([undefined, undefined, 4, undefined, undefined, undefined, 4]), { micSplit: { voices: [{ voiceIndex: 4, totalSeconds: 3 }], memberVoiceIndex: null, solo: true } }), "a solo split has exactly one mic voice, the member's"],
      ["solo missing", payload(callSegs(), { micSplit: { voices: twoVoiceSplit.voices, memberVoiceIndex: 3 } }), "solo"],
    ];
    for (const [what, body, message] of refusals) {
      const r = await post(body);
      check(`v: refused, ${what}`, r.status === 400 && JSON.stringify(r.json).includes(message), `${r.status} ${JSON.stringify(r.json).slice(0, 300)}`);
    }

    // ---- r: a repeat -------------------------------------------------------
    const before = JSON.stringify(await meta(rec1, "mic_split"));
    const rr = await post({ ...p1, micSplit: { ...twoVoiceSplit, memberVoiceIndex: 4 } });
    const after = JSON.stringify(await meta(rec1, "mic_split"));
    check("r: a repeat of the same capture leaves the stored split as it was", rr.status === 200 && before === after && before.includes('"member":3'), `${rr.status}; ${before} -> ${after}`);

    // ---- me1–me10: "This is me", a repeat sets the member (SAA-405 P5, S1) ---
    setSwitch("name");
    const noMember = { voices: [{ voiceIndex: 3, totalSeconds: 4.5 }, { voiceIndex: 4, totalSeconds: 3 }], memberVoiceIndex: null, solo: false };
    const memberThree = { ...noMember, memberVoiceIndex: 3 };
    // As the Mac marks them with no member: a line to a voice only at 80% or more;
    // #3 unmarked. After "This is me" for voice 3, re-assigned by the >50% rule:
    // #3 is the member's.
    const NM_MARKS: Array<number | undefined> = [3, undefined, 4, undefined, undefined, 3, 4];
    const SET_MARKS: Array<number | undefined> = [3, undefined, 4, 3, undefined, 3, 4];
    const ONE_MARKS: Array<number | undefined> = [3, undefined, undefined, undefined, undefined, 3, undefined];
    const oneVoice = { voices: [{ voiceIndex: 3, totalSeconds: 4.5 }], memberVoiceIndex: null, solo: false };
    const names3 = { voice_names_version: 1, answered_at: "2026-12-07T10:00:00.000Z", voices: [{ voiceIndex: 3, name: ROOM }] };
    const memberSetLines = (lines: string[]): string[] => lines.filter((l) => l.startsWith("mic-split: member set:"));
    const createLines = (lines: string[]): string[] => lines.filter((l) => l.startsWith("mic-split: recording="));
    // A refusal: the split, the names and the page as before, and no member-set line.
    const refused = async (name: string, rec: string, body: unknown, wantStatus = 200, wantText = ""): Promise<void> => {
      const splitBefore = JSON.stringify(await meta(rec, "mic_split"));
      const namesBefore = JSON.stringify(await meta(rec, "mic_voice_names"));
      const pageBefore = await page(rec);
      const r = await post(body);
      const splitAfter = JSON.stringify(await meta(rec, "mic_split"));
      const namesAfter = JSON.stringify(await meta(rec, "mic_voice_names"));
      const pageAfter = await page(rec);
      check(
        name,
        r.status === wantStatus &&
          (!wantText || JSON.stringify(r.json).includes(wantText)) &&
          splitBefore === splitAfter &&
          namesBefore === namesAfter &&
          pageBefore === pageAfter &&
          memberSetLines(r.lines).length === 0,
        `${r.status} ${JSON.stringify(r.json).slice(0, 200)}; split same ${splitBefore === splitAfter} (${splitAfter}); names same ${namesBefore === namesAfter}; page same ${pageBefore === pageAfter}; member-set lines ${JSON.stringify(memberSetLines(r.lines))}`,
      );
    };

    // me1
    const pE = payload(callSegs(NM_MARKS), { identity: ID1, micSplit: noMember, voiceNames: names3 });
    const recE = await created(pE);
    const spBeforeE = await speakers(recE);
    const namesBeforeE = (await meta(recE, "mic_voice_names")) as Record<string, string> | null;
    const rE = await post({ ...pE, segments: callSegs(SET_MARKS), micSplit: memberThree });
    const spAfterE = await speakers(recE);
    const splitE = (await meta(recE, "mic_split")) as { member?: unknown; solo?: unknown; lines?: Record<string, number> } | null;
    const namesAfterE = (await meta(recE, "mic_voice_names")) as Record<string, string> | null;
    const wantBeforeE = [ROOM, GUEST, "Unnamed voice 4", "Unattributed", GUEST, ROOM, "Unnamed voice 4"];
    const wantAfterE = [HOST, GUEST, "Unnamed voice 4", HOST, GUEST, HOST, "Unnamed voice 4"];
    const wantSetLine = `mic-split: member set: recording=${recE} mode=name mic_lines=5 member=3 other_voice=2 unmarked=0 voices=2 solo=false mic_shared=false`;
    const leaksE = memberSetLines(rE.lines).filter((l) => TEXTS.some((t) => l.includes(t)) || [HOST, GUEST, ROOM].some((n) => l.includes(n)));
    check(
      "me1: a no-member split repeated with member 3: voice 3's lines and the re-assigned line are the host's, voice 4 stays Unnamed voice 4, the stored name for voice 3 is gone, one member-set line with the counts and no text or name, no mic-split: recording= line",
      rE.status === 200 &&
        JSON.stringify(spBeforeE) === JSON.stringify(wantBeforeE) &&
        namesBeforeE?.["3"] === ROOM &&
        JSON.stringify(spAfterE) === JSON.stringify(wantAfterE) &&
        splitE?.member === 3 &&
        splitE?.solo === false &&
        JSON.stringify(splitE?.lines) === JSON.stringify({ "0": 3, "2": 4, "3": 3, "5": 3, "6": 4 }) &&
        !!namesAfterE && !("3" in namesAfterE) &&
        JSON.stringify(memberSetLines(rE.lines)) === JSON.stringify([wantSetLine]) &&
        createLines(rE.lines).length === 0 &&
        leaksE.length === 0,
      `${rE.status}; before ${JSON.stringify(spBeforeE)} names ${JSON.stringify(namesBeforeE)}; after ${JSON.stringify(spAfterE)}; split ${JSON.stringify(splitE)}; names ${JSON.stringify(namesAfterE)}; log ${JSON.stringify(rE.lines.filter((l) => l.startsWith("mic-split")))}`,
    );

    // me1b
    await refused("me1b: the same repeat again changes nothing and logs nothing", recE, { ...pE, segments: callSegs(SET_MARKS), micSplit: memberThree });

    // me2
    const pE2 = payload(callSegs(NM_MARKS), { identity: ID1, micSplit: noMember });
    const recE2 = await created(pE2);
    await refused(
      "me2: refused when a voice's seconds differ",
      recE2,
      { ...pE2, segments: callSegs(SET_MARKS), micSplit: { ...memberThree, voices: [{ voiceIndex: 3, totalSeconds: 5 }, { voiceIndex: 4, totalSeconds: 3 }] } },
    );
    await refused(
      "me2: refused when a voice is added",
      recE2,
      { ...pE2, segments: callSegs(SET_MARKS), micSplit: { ...memberThree, voices: [...noMember.voices, { voiceIndex: 5, totalSeconds: 2 }] } },
    );

    // me3
    await refused("me3: refused when the member is already set (3 -> 4)", rec1, { ...p1, segments: callSegs(SET_MARKS), micSplit: { ...twoVoiceSplit, memberVoiceIndex: 4 } });

    // me4
    const storedSolo = { voices: [{ voiceIndex: 3, totalSeconds: 4.5 }], memberVoiceIndex: 3, solo: true };
    const pE4 = payload(callSegs(ONE_MARKS), { identity: ID1, micSplit: storedSolo });
    const recE4 = await created(pE4);
    await refused("me4: refused when the stored split is solo", recE4, { ...pE4, micSplit: { ...storedSolo, solo: false } });

    // me4b: solo with no member, written into the row directly.
    const pE4b = payload(callSegs(ONE_MARKS), { identity: ID1, micSplit: oneVoice });
    const recE4b = await created(pE4b);
    await pool.query(`update recordings set metadata = jsonb_set(metadata, '{mic_split,solo}', 'true'::jsonb) where id = $1`, [recE4b]);
    const storedE4b = (await meta(recE4b, "mic_split")) as { solo?: unknown; member?: unknown } | null;
    check("me4b: the fixture holds a stored split that is solo with no member", storedE4b?.solo === true && storedE4b?.member === null, JSON.stringify(storedE4b));
    await refused("me4b: refused when the stored split is solo, with no member", recE4b, { ...pE4b, micSplit: { ...oneVoice, memberVoiceIndex: 3 } });

    // me5
    const pE5 = payload(callSegs(NM_MARKS), { identity: ID1, micSplit: noMember });
    const recE5 = await created(pE5);
    await refused("me5: refused (400) when the incoming member is not one of its voices", recE5, { ...pE5, segments: callSegs(SET_MARKS), micSplit: { ...noMember, memberVoiceIndex: 9 } }, 400, "not one of the listed mic voices");

    // me6
    const pE6 = payload(callSegs(NM_MARKS), { identity: ID1, micSplit: noMember });
    const recE6 = await created(pE6);
    const p6Excluded = payload(callSegs(SET_MARKS), {}, ["them"]);
    await refused(
      "me6: refused when the repeat drops a track the first request kept",
      recE6,
      { ...pE6, segments: callSegs(SET_MARKS), micSplit: memberThree, classification: p6Excluded.classification },
    );

    // me7
    const pE7 = payload(callSegs(ONE_MARKS), { identity: ID1, micSplit: oneVoice });
    const recE7 = await created(pE7);
    await refused("me7: refused when the incoming split is solo", recE7, { ...pE7, micSplit: { ...oneVoice, memberVoiceIndex: 3, solo: true } });

    // me8
    const pE8 = payload(callSegs(NM_MARKS), { identity: ID1, micSplit: noMember });
    const recE8 = await created(pE8);
    await refused("me8: refused when the incoming split has no member either (different lines alone)", recE8, { ...pE8, segments: callSegs(SET_MARKS), micSplit: noMember });

    // me9
    const pE9 = payload(plain(), { identity: ID1 });
    const recE9 = await created(pE9);
    await refused("me9: a capture stored with no split, repeated with one naming a member, still has no split", recE9, { ...pE9, segments: callSegs(SET_MARKS), micSplit: memberThree });
    const splitE9 = await meta(recE9, "mic_split");
    check("me9: no mic_split stored", splitE9 === null, JSON.stringify(splitE9));

    // me10
    const pE10 = payload(callSegs(NM_MARKS), { identity: ID1, micSplit: noMember });
    const recE10 = await created(pE10);
    const { micSplit: _noSplit, ...pE10WithoutSplit } = pE10;
    await refused("me10: a no-member split, repeated without a split, stays as stored", recE10, { ...pE10WithoutSplit, segments: plain() });
    setSwitch("unset");

    // ---- m1: a dropped track ahead of the marked lines ---------------------
    // Incoming: #0 them, #1 them, #2 me mic3, #3 them, #4 me mic4, #5 me unmarked, #6 me mic3.
    // Kept (them excluded): #0 member, #1 voice 4, #2 unmarked, #3 member.
    const m1Segs: Seg[] = [
      seg("them", 0, "dropped call line one"),
      seg("them", 2, "dropped call line two"),
      seg("me", 4, "kept member line", 3),
      seg("them", 6, "dropped call line three"),
      seg("me", 8, "kept room line", 4),
      seg("me", 10, "kept unclear line"),
      seg("me", 12, "kept member closing", 3),
    ];
    const recM = await created(payload(m1Segs, { identity: answer("2026-12-06T10:20:00.000Z", []), micSplit: twoVoiceSplit }, ["them"]));
    setSwitch("name");
    const spM = await speakers(recM);
    const intended = [HOST, "Unnamed voice 4", "Unattributed", HOST];
    const mPage = await page(recM);
    const textsM = [...mPage.matchAll(/^\[#(\d+) [\d:]+\] [^:]+: (.*)$/gm)].map((m) => m[2]);
    check(
      "m1: ingest drops the call track ahead of the marked mic lines: under name each kept line keeps its own voice, line by line",
      JSON.stringify(spM) === JSON.stringify(intended) && JSON.stringify(textsM) === JSON.stringify(["kept member line", "kept room line", "kept unclear line", "kept member closing"]),
      `${JSON.stringify(spM)} ${JSON.stringify(textsM)}`,
    );
  } finally {
    setSwitch("unset");
    await client.close();
    server.close();
    await dropAccount(fx);
    await endPool();
    // control-only returns from inside the try, which skips the lines below:
    // its exit code is set here, from c0 alone.
    if (CONTROL_ONLY) {
      console.log(failures === 0 ? "check-mic-split: control-only passed" : `check-mic-split: control-only ${failures} failed`);
      process.exit(failures === 0 ? 0 : 1);
    }
  }
  console.log(failures === 0 ? "check-mic-split: all passed" : `check-mic-split: ${failures} failed`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch(async (err) => {
  console.error(`check-mic-split: error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
