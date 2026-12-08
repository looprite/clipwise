// Checks for mic-clips.ts writeMicClips (SAA-405 P5 R2a): the mic voices' clips
// are cut from the file the mic-only run split (aec or raw, by its `input`),
// for kept clusters only, each as long as its range; earlier lists and clips
// are removed; nothing is thrown; and capture-cli.ts cuts them whatever the
// call's own split found. No database and no recording: test tones made with
// ffmpeg in temporary folders, 440 Hz for the echo-cleaned mic and 880 Hz for
// the raw one, so a clip's frequency says which file it came from.
//
// Usage:
//   tsx src/pipeline/check-mic-clips.ts
//
// Every temporary folder is removed before the run exits, pass or fail, and
// printed as "temp: <path>".

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { micClipsPathFor, writeMicClips, type MicClipsDoc } from "./mic-clips.js";

const STEM = "2026-01-02T03-04-05Z";
const RATE = 16000;
const temps: string[] = [];
let total = 0;
let failures = 0;
function check(name: string, ok: boolean, detail = ""): void {
  total++;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${!ok && detail ? `\n      ${detail}` : ""}`);
}
function temp(): string {
  const d = mkdtempSync(join(tmpdir(), "check-mic-clips-"));
  temps.push(d);
  return d;
}

function tone(path: string, hz: number): void {
  execFileSync(process.env.FFMPEG_BIN ?? "ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", `sine=frequency=${hz}:sample_rate=${RATE}:duration=20`,
    "-ac", "1", "-c:a", "pcm_s16le", path,
  ]);
}

// A tone that changes with time: 440 Hz for 0-10 s, then 660 Hz for 10-20 s.
function twoTone(path: string): void {
  execFileSync(process.env.FFMPEG_BIN ?? "ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=${RATE}:duration=10`,
    "-f", "lavfi", "-i", `sine=frequency=660:sample_rate=${RATE}:duration=10`,
    "-filter_complex", "[0:a][1:a]concat=n=2:v=0:a=1",
    "-ac", "1", "-c:a", "pcm_s16le", path,
  ]);
}

// A clip's length in seconds and its frequency, from its samples (zero
// crossings), reading the wav's own data chunk.
function measure(path: string): { seconds: number; hz: number } {
  const b = readFileSync(path);
  let at = 12;
  while (at + 8 <= b.length && b.toString("ascii", at, at + 4) !== "data") at += 8 + b.readUInt32LE(at + 4);
  const start = at + 8;
  const n = Math.floor(Math.min(b.readUInt32LE(at + 4), b.length - start) / 2);
  let crossings = 0;
  for (let i = 1; i < n; i++) {
    const a = b.readInt16LE(start + (i - 1) * 2);
    const c = b.readInt16LE(start + i * 2);
    if ((a < 0 && c >= 0) || (a >= 0 && c < 0)) crossings++;
  }
  const seconds = n / RATE;
  return { seconds, hz: seconds > 0 ? crossings / (2 * seconds) : 0 };
}

function folder(diarize: unknown | null, files: { aec?: boolean; raw?: boolean } = { aec: true, raw: true }) {
  const dir = temp();
  if (files.aec) tone(join(dir, `mic-${STEM}.16k.aec.wav`), 440);
  if (files.raw) tone(join(dir, `mic-${STEM}.16k.wav`), 880);
  if (diarize !== null) writeFileSync(join(dir, `mic-diarize-${STEM}.json`), JSON.stringify(diarize));
  const micClipFiles = () => readdirSync(dir).filter((f) => f.startsWith(`voice-clip-${STEM}-mic-`)).sort();
  const list = (): MicClipsDoc | null => (existsSync(micClipsPathFor(dir, STEM)) ? JSON.parse(readFileSync(micClipsPathFor(dir, STEM), "utf8")) : null);
  return { dir, micClipFiles, list };
}

const near = (a: number, b: number, tol: number) => Math.abs(a - b) <= tol;

function run(): void {
  // 1. Echo-cleaned input: S1 kept with two ranges and an empty one, S2 kept
  // with none, S3 under_min and S4 bleed each carrying a range anyway, and a
  // kept cluster whose label isn't a plain name.
  {
    const f = folder({
      version: 1, input: "aec", error: null,
      clusters: [
        { label: "S1", status: "kept", clipRanges: [{ start: 2, end: 6 }, { start: 8, end: 13 }, { start: 9, end: 9 }] },
        { label: "S2", status: "kept", clipRanges: [] },
        { label: "S3", status: "under_min", clipRanges: [{ start: 14, end: 18 }] },
        { label: "S4", status: "bleed", clipRanges: [{ start: 14, end: 18 }] },
        { label: "../S5", status: "kept", clipRanges: [{ start: 1, end: 5 }] },
      ],
      segments: [],
    });
    const r = writeMicClips(f.dir, STEM);
    const list = f.list();
    check("1a aec input: ok, 2 clips", r.reason === "ok" && r.written && r.clips === 2, JSON.stringify(r));
    const keys = list ? Object.keys(list.clusters).sort().join(",") : "no list";
    check("1b the list names kept clusters only (S1 two clips, S2 none); under_min, bleed and a label that isn't a plain name get no entry",
      keys === "S1,S2" && list!.clusters.S1.length === 2 && list!.clusters.S2.length === 0 && list!.input === "aec" && list!.version === 1,
      JSON.stringify(list));
    const m = (list?.clusters.S1 ?? []).map((p) => (existsSync(p) ? measure(p) : { seconds: -1, hz: -1 }));
    check("1c clips cut from the echo-cleaned mic (440 Hz)", m.length === 2 && m.every((x) => near(x.hz, 440, 5)), JSON.stringify(m));
    check("1d each clip as long as its range (4.0 s, 5.0 s); the empty range skipped",
      m.length === 2 && near(m[0].seconds, 4, 0.02) && near(m[1].seconds, 5, 0.02), JSON.stringify(m));
    check("1e no other mic clip files in the folder",
      JSON.stringify(f.micClipFiles()) === JSON.stringify([`voice-clip-${STEM}-mic-S1-1.wav`, `voice-clip-${STEM}-mic-S1-2.wav`]),
      JSON.stringify(f.micClipFiles()));
  }

  // 2. Raw input, with an echo-cleaned file also present: the raw one is used.
  {
    const f = folder({ version: 1, input: "raw", error: null, clusters: [{ label: "S1", status: "kept", clipRanges: [{ start: 2, end: 6 }] }], segments: [] });
    const r = writeMicClips(f.dir, STEM);
    const p = f.list()?.clusters.S1?.[0];
    const m = p && existsSync(p) ? measure(p) : null;
    check("2 raw input: cut from the raw mic (880 Hz), though an echo-cleaned file exists",
      r.reason === "ok" && !!m && near(m.hz, 880, 5) && near(m.seconds, 4, 0.02), JSON.stringify({ r, m }));
  }

  // 3. An input that is neither: nothing cut, no list.
  {
    const f = folder({ version: 1, input: "other", error: null, clusters: [{ label: "S1", status: "kept", clipRanges: [{ start: 2, end: 6 }] }], segments: [] });
    const r = writeMicClips(f.dir, STEM);
    check("3 input neither aec nor raw: no_input, no list, no clips",
      r.reason === "no_input" && !r.written && f.list() === null && f.micClipFiles().length === 0, JSON.stringify(r));
  }

  // 4. An earlier run's list and mic clip, and no mic-only file now.
  {
    const f = folder(null);
    writeFileSync(micClipsPathFor(f.dir, STEM), '{"earlier":true}');
    writeFileSync(join(f.dir, `voice-clip-${STEM}-mic-S9-1.wav`), "earlier");
    const r = writeMicClips(f.dir, STEM);
    check("4 no mic-only file: no_split, and the earlier list and mic clip are removed",
      r.reason === "no_split" && f.list() === null && f.micClipFiles().length === 0, JSON.stringify({ r, files: f.micClipFiles() }));
  }

  // 5. ffmpeg missing: nothing thrown, nothing left.
  {
    const f = folder({ version: 1, input: "aec", error: null, clusters: [{ label: "S1", status: "kept", clipRanges: [{ start: 2, end: 6 }] }], segments: [] });
    const saved = process.env.FFMPEG_BIN;
    process.env.FFMPEG_BIN = join(f.dir, "no-such-ffmpeg");
    let r: unknown;
    let threw = false;
    try { r = writeMicClips(f.dir, STEM); } catch { threw = true; } finally {
      if (saved === undefined) delete process.env.FFMPEG_BIN; else process.env.FFMPEG_BIN = saved;
    }
    const res = r as { reason?: string; written?: boolean } | undefined;
    check("5 ffmpeg fails: nothing thrown, reason failed, no list, no clips",
      !threw && res?.reason === "failed" && res?.written === false && f.list() === null && f.micClipFiles().length === 0,
      JSON.stringify({ threw, r, files: f.micClipFiles() }));
  }

  // 7. Position: on a tone that changes at 10 s, each clip is cut from its own
  // range's time, not only at its length. Both ranges sit 0.5 s from the
  // change, so a clip moved by a second takes in the other tone.
  {
    const f = folder({
      version: 1, input: "aec", error: null,
      clusters: [{ label: "S1", status: "kept", clipRanges: [{ start: 6, end: 9.5 }, { start: 10.5, end: 14 }] }],
      segments: [],
    }, {});
    twoTone(join(f.dir, `mic-${STEM}.16k.aec.wav`));
    const r = writeMicClips(f.dir, STEM);
    const m = (f.list()?.clusters.S1 ?? []).map((p) => (existsSync(p) ? measure(p) : { seconds: -1, hz: -1 }));
    check("7 position: 6.0-9.5 s is the 440 Hz half, 10.5-14.0 s the 660 Hz half, each 3.5 s",
      r.reason === "ok" && m.length === 2 && near(m[0].hz, 440, 5) && near(m[1].hz, 660, 5)
        && near(m[0].seconds, 3.5, 0.02) && near(m[1].seconds, 3.5, 0.02),
      JSON.stringify({ r, m }));
  }

  // 6. capture-cli.ts (text): the clips are cut right after the mic split and
  // before the call side's outcome is looked at, so a 1:1 call (no naming data
  // for the call) still gets its room voices' clips.
  {
    const src = readFileSync(resolve(import.meta.dirname, "capture-cli.ts"), "utf8");
    const split = src.indexOf("const micSplit = runMicOnly(dir, stem, tapWav);");
    const clips = src.indexOf("const micClips = writeMicClips(dir, stem);");
    const branch = src.indexOf("if (failure) {", split);
    const twoVoices = src.indexOf("voices >= 2");
    check("6 capture-cli.ts (text): writeMicClips runs right after runMicOnly, before the call-side branches and outside the two-voice gate",
      split >= 0 && clips > split && clips < branch && clips < twoVoices && src.split("writeMicClips(").length === 2,
      JSON.stringify({ split, clips, branch, twoVoices }));
  }
}

try {
  run();
} catch (err) {
  check("the check itself ran to the end", false, err instanceof Error ? err.message : String(err));
} finally {
  for (const d of temps) {
    console.log(`temp: ${d}`);
    rmSync(d, { recursive: true, force: true });
  }
}
console.log(`\n${total - failures}/${total} passed`);
process.exit(failures === 0 ? 0 : 1);
