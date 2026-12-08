// The member's mic clips (SAA-405 P5 R2a): a few seconds of each kept mic
// voice, for the member to hear in the naming window, as the call's voices
// have (voice-clips.ts). Cut from diarize --mic-only's clipRanges (R1), from
// the file that run split: the echo-cleaned mic when its `input` says "aec",
// else the raw 16k mic (SAA-405 premise 1, 12-07). Those files are 16 kHz, so
// these clips are too; the call's are cut at 48 kHz from the tap.
//
// Written to mic-clips-<stem>.json beside the clips:
//   { version, stem, input, clusters: { <label>: [clip path, ...] } }
// Kept clusters only, one entry each ([] when R1 found no clean stretch).
// Under_min and bleed clusters get none, whatever their entry holds. A label
// that isn't a plain name is skipped, since it goes into a file name.
//
// Its own file, imported only by capture-cli.ts, which runs on the Mac (from
// the app bundle); the server's entry point reaches voice-clips.ts, not this.
// Best-effort, as the call's clips: whatever goes wrong, nothing is thrown,
// and the clips this run cut and its list are removed. An earlier run's list
// and mic clips are removed first, so they are never read as this run's.
// The list holds paths and labels only, never audio or text; it is not sent.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const MIC_CLIPS_VERSION = 1;

export type MicClipsResult = {
  written: boolean;
  clips: number;
  reason: "ok" | "no_split" | "no_input" | "failed";
};

export type MicClipsDoc = {
  version: number;
  stem: string;
  input: "aec" | "raw";
  clusters: Record<string, string[]>;
};

type MicCluster = { label?: unknown; status?: unknown; clipRanges?: unknown };

const LABEL = /^[A-Za-z0-9_-]{1,32}$/;

export function micClipsPathFor(dir: string, stem: string): string {
  return join(dir, `mic-clips-${stem}.json`);
}

function micClipPathFor(dir: string, stem: string, label: string, n: number): string {
  return join(dir, `voice-clip-${stem}-mic-${label}-${n}.wav`);
}

// The file the mic-only run split, by its `input`; null for anything else.
function micInputFor(dir: string, stem: string, input: unknown): string | null {
  if (input === "aec") return join(dir, `mic-${stem}.16k.aec.wav`);
  if (input === "raw") return join(dir, `mic-${stem}.16k.wav`);
  return null;
}

// A range ffmpeg can cut: finite, not negative, start before end.
function usableRange(r: unknown): r is { start: number; end: number } {
  const x = r as { start?: unknown; end?: unknown } | null;
  return !!x && typeof x.start === "number" && typeof x.end === "number"
    && Number.isFinite(x.start) && Number.isFinite(x.end) && x.start >= 0 && x.start < x.end;
}

// Seeks after -i, as voice-clips.ts's cutClip does, so the cut is
// sample-accurate. FFMPEG_BIN is the bundle's own ffmpeg in the app.
function cutWavClip(inputWav: string, range: { start: number; end: number }, outPath: string): void {
  execFileSync(process.env.FFMPEG_BIN ?? "ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y",
    "-i", inputWav,
    "-ss", String(range.start), "-to", String(range.end),
    "-ac", "1", "-sample_fmt", "s16", "-c:a", "pcm_s16le", "-f", "wav",
    outPath,
  ]);
}

function removeEarlier(dir: string, stem: string): void {
  rmSync(micClipsPathFor(dir, stem), { force: true });
  let files: string[] = [];
  try { files = readdirSync(dir); } catch { return; }
  const prefix = `voice-clip-${stem}-mic-`;
  for (const f of files) if (f.startsWith(prefix) && f.endsWith(".wav")) rmSync(join(dir, f), { force: true });
}

export function writeMicClips(dir: string, stem: string): MicClipsResult {
  const cut: string[] = [];
  try {
    removeEarlier(dir, stem);
    let doc: { error?: unknown; input?: unknown; clusters?: unknown };
    try {
      doc = JSON.parse(readFileSync(join(dir, `mic-diarize-${stem}.json`), "utf8"));
    } catch {
      return { written: false, clips: 0, reason: "no_split" };
    }
    if (!doc || doc.error || !Array.isArray(doc.clusters)) return { written: false, clips: 0, reason: "no_split" };
    const inputWav = micInputFor(dir, stem, doc.input);
    if (!inputWav || !existsSync(inputWav)) return { written: false, clips: 0, reason: "no_input" };

    const clusters: Record<string, string[]> = {};
    for (const c of doc.clusters as MicCluster[]) {
      if (!c || c.status !== "kept" || typeof c.label !== "string" || !LABEL.test(c.label)) continue;
      const paths: string[] = [];
      const ranges = Array.isArray(c.clipRanges) ? c.clipRanges.filter(usableRange) : [];
      for (const range of ranges) {
        const out = micClipPathFor(dir, stem, c.label, paths.length + 1);
        cut.push(out);
        cutWavClip(inputWav, range, out);
        paths.push(out);
      }
      clusters[c.label] = paths;
    }
    const list: MicClipsDoc = { version: MIC_CLIPS_VERSION, stem, input: doc.input as "aec" | "raw", clusters };
    writeFileSync(micClipsPathFor(dir, stem), JSON.stringify(list, null, 2) + "\n");
    return { written: true, clips: cut.length, reason: "ok" };
  } catch {
    try {
      for (const p of cut) rmSync(p, { force: true });
      rmSync(micClipsPathFor(dir, stem), { force: true });
    } catch {}
    return { written: false, clips: 0, reason: "failed" };
  }
}
