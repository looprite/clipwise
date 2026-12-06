// Checks for capture-cli.ts runMicOnly (SAA-405 P1, P2): the member's mic split
// runs diarize --mic-only on the echo-cleaned mic when there is one, else the
// raw 16k mic; it is best-effort (no mic, no binary, a tool error or a failure
// never throws), and an earlier mic-diarize-<stem>.json is never left to be
// read as this run's. No database and no real binary: temp folders and a shell
// stub that records its arguments. Plain script, exit code 0 on pass.
//
// Usage:
//   tsx src/pipeline/check-mic-only.ts
//
// Every temporary folder is removed before the run exits, pass or fail, and
// printed as "temp: <path>".

import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMicOnly } from "./capture-cli.js";

const STEM = "2026-01-02T03-04-05Z";
const temps: string[] = [];
let total = 0;
let failures = 0;
function check(name: string, ok: boolean, detail = ""): void {
  total++;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${!ok && detail ? `\n      ${detail}` : ""}`);
}
function temp(): string {
  const d = mkdtempSync(join(tmpdir(), "check-mic-only-"));
  temps.push(d);
  return d;
}

// The stub: writes its arguments beside the output, then the output the
// STUB_MODE environment variable names (ok, error, or exit 1 for fail).
function stub(dir: string): string {
  const bin = join(dir, "diarize-stub");
  writeFileSync(bin, [
    "#!/bin/sh",
    'printf "%s\\n" "$@" > "$(dirname "$5")/stub-args"',
    'case "$STUB_MODE" in',
    "  ok) printf '%s' '{\"version\":1,\"clusters\":[{\"label\":\"S1\",\"status\":\"kept\"},{\"label\":\"S2\",\"status\":\"under_min\"}],\"segments\":[],\"error\":null}' > \"$5\" ;;",
    "  error) printf '%s' '{\"version\":1,\"clusters\":[],\"segments\":[],\"error\":\"no audio\"}' > \"$5\" ;;",
    "  *) exit 1 ;;",
    "esac",
    "",
  ].join("\n"));
  chmodSync(bin, 0o755);
  return bin;
}

function folder(files: { aec?: boolean; raw?: boolean; earlier?: boolean }) {
  const dir = temp();
  const bin = stub(dir);
  if (files.aec) writeFileSync(join(dir, `mic-${STEM}.16k.aec.wav`), "x");
  if (files.raw) writeFileSync(join(dir, `mic-${STEM}.16k.wav`), "x");
  if (files.earlier) writeFileSync(join(dir, `mic-diarize-${STEM}.json`), '{"earlier":true}');
  const tap = join(dir, `system-${STEM}.16k.wav`);
  writeFileSync(tap, "x");
  const args = (): string[] => (existsSync(join(dir, "stub-args")) ? readFileSync(join(dir, "stub-args"), "utf8").trim().split("\n") : []);
  const out = join(dir, `mic-diarize-${STEM}.json`);
  return { dir, bin, tap, args, out };
}

function run(): void {
  {
    const f = folder({ aec: true, raw: true });
    process.env.STUB_MODE = "ok";
    const r = runMicOnly(f.dir, STEM, f.tap, f.bin, "/models");
    const a = f.args();
    check("1 with an echo-cleaned mic: diarize --mic-only runs on it, with the tap, the models and the output path",
      r.ran && r.input === "aec" && r.reason === "ok"
        && JSON.stringify(a) === JSON.stringify(["--mic-only", join(f.dir, `mic-${STEM}.16k.aec.wav`), f.tap, "/models", f.out]),
      JSON.stringify({ r, a }));
  }
  {
    const f = folder({ raw: true });
    process.env.STUB_MODE = "ok";
    const r = runMicOnly(f.dir, STEM, f.tap, f.bin, "/models");
    check("2 without one: it runs on the raw 16k mic", r.ran && r.input === "raw" && f.args()[1] === join(f.dir, `mic-${STEM}.16k.wav`), JSON.stringify({ r, a: f.args() }));
  }
  {
    const f = folder({ earlier: true });
    const r = runMicOnly(f.dir, STEM, f.tap, f.bin, "/models");
    check("3 no 16k mic: not run, reason no_mic, and an earlier mic-diarize file is removed",
      !r.ran && r.reason === "no_mic" && f.args().length === 0 && !existsSync(f.out), JSON.stringify(r));
  }
  {
    const f = folder({ raw: true, earlier: true });
    const r = runMicOnly(f.dir, STEM, f.tap, join(f.dir, "no-such-binary"), "/models");
    check("4 no binary: not run, reason no_binary, nothing thrown, the earlier file removed", !r.ran && r.reason === "no_binary" && !existsSync(f.out), JSON.stringify(r));
  }
  {
    const f = folder({ raw: true });
    process.env.STUB_MODE = "error";
    const r = runMicOnly(f.dir, STEM, f.tap, f.bin, "/models");
    check("5 the tool reports an error: reason error, nothing thrown", r.ran && r.reason === "error", JSON.stringify(r));
  }
  {
    const f = folder({ raw: true, earlier: true });
    process.env.STUB_MODE = "fail";
    let threw = false;
    let r: ReturnType<typeof runMicOnly> | null = null;
    try { r = runMicOnly(f.dir, STEM, f.tap, f.bin, "/models"); } catch { threw = true; }
    check("6 the tool exits 1: reason failed, nothing thrown, and the earlier file is not left to be read as this run's",
      !threw && !!r && !r.ran && r.reason === "failed" && !existsSync(f.out), JSON.stringify(r));
  }
}

try {
  run();
} catch (err) {
  check("the run itself threw", false, err instanceof Error ? `${err.name}: ${err.message}` : String(err));
} finally {
  for (const d of temps) {
    rmSync(d, { recursive: true, force: true });
    console.log(`temp: ${d}`);
  }
}
console.log(`\n${total - failures}/${total} passed`);
process.exit(failures === 0 ? 0 : 1);
