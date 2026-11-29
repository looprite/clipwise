// SAA-370 step 3: nothing in the server talks to Anthropic, and nothing needs
// its key. Reads files only: no database, no network.
//
//   n0  control: the walk finds src/jobs/worker.ts among 50+ .ts files, and the
//       source pattern matches a sample line that imports the SDK
//   n1  no file under src/ other than a check imports @anthropic-ai/sdk, names
//       api.anthropic.com, or names an ANTHROPIC_ variable
//   n2  no check imports @anthropic-ai/sdk
//   n3  package.json has no @anthropic-ai/sdk dependency
//   n4  package-lock.json has no @anthropic-ai/sdk: not among the root
//       package's dependencies, and no node_modules/@anthropic-ai/sdk entry
//   n5  .env.example has no ANTHROPIC_API_KEY
//   n6  scripts/scratch-db.sh has no ANTHROPIC_API_KEY
//
// Proof by breaking, once the build exists: put an import of the SDK back in
// one file under src/ (n1 fails).
//
//   npx tsx src/lib/check-no-anthropic.ts

import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const WHO = "check-no-anthropic";
const SERVER_DIR = resolve(import.meta.dirname, "..", "..");
const SRC = join(SERVER_DIR, "src");

let failures = 0;
function check(name: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok || !detail ? "" : `\n     ${detail.slice(0, 1200)}`}`);
  if (!ok) failures++;
}

// Source text: an SDK import (static or dynamic), the API host, or any
// ANTHROPIC_ variable (the key, ANTHROPIC_BASE_URL).
const SOURCE_PATTERN = /@anthropic-ai\/sdk|api\.anthropic\.com|ANTHROPIC_[A-Z_]+/;
const IMPORT_PATTERN = /from\s+["']@anthropic-ai\/sdk["']|import\(\s*["']@anthropic-ai\/sdk["']\s*\)|require\(\s*["']@anthropic-ai\/sdk["']\s*\)/;
const SDK = "@anthropic-ai/sdk";

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return walk(p);
    return e.isFile() && e.name.endsWith(".ts") ? [p] : [];
  });
}
const isCheck = (p: string): boolean => /^check-.*\.ts$/.test(p.split("/").pop() ?? "");
const hits = (files: string[], pattern: RegExp): string[] =>
  files.flatMap((f) =>
    readFileSync(f, "utf8")
      .split("\n")
      .flatMap((line, i) => (pattern.test(line) ? [`${relative(SERVER_DIR, f)}:${i + 1}: ${line.trim().slice(0, 140)}`] : [])),
  );

const files = walk(SRC);
const sources = files.filter((f) => !isCheck(f));
const checks = files.filter(isCheck);

check(
  "n0 control: the walk finds src/jobs/worker.ts among 50+ .ts files, and the pattern matches a sample SDK import",
  files.length > 50 && files.some((f) => relative(SERVER_DIR, f) === "src/jobs/worker.ts") && SOURCE_PATTERN.test(`import Anthropic from "${SDK}";`) && IMPORT_PATTERN.test(`import Anthropic from "${SDK}";`),
  `files: ${files.length}`,
);

const n1 = hits(sources, SOURCE_PATTERN);
check(`n1 no source file (${sources.length} outside the checks) imports the SDK, names api.anthropic.com, or names an ANTHROPIC_ variable`, n1.length === 0, `${n1.length} line(s):\n     ${n1.join("\n     ")}`);

const n2 = hits(checks, IMPORT_PATTERN);
check(`n2 no check (${checks.length}) imports the SDK`, n2.length === 0, `${n2.length} line(s):\n     ${n2.join("\n     ")}`);

const pkg = JSON.parse(readFileSync(join(SERVER_DIR, "package.json"), "utf8")) as Record<string, Record<string, string> | undefined>;
const inPkg = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].filter((k) => pkg[k] && SDK in (pkg[k] as Record<string, string>));
check("n3 package.json has no @anthropic-ai/sdk dependency", inPkg.length === 0, `found in: ${inPkg.join(", ")}`);

const lock = JSON.parse(readFileSync(join(SERVER_DIR, "package-lock.json"), "utf8")) as { packages?: Record<string, Record<string, unknown>> };
const root = lock.packages?.[""] ?? {};
const inRoot = ["dependencies", "devDependencies", "optionalDependencies"].filter((k) => root[k] && SDK in (root[k] as Record<string, string>));
const entry = lock.packages ? `node_modules/${SDK}` in lock.packages : false;
check("n4 package-lock.json has no @anthropic-ai/sdk (root dependencies or a node_modules entry)", inRoot.length === 0 && !entry, JSON.stringify({ inRoot, entry }));

const envExample = readFileSync(join(SERVER_DIR, ".env.example"), "utf8");
check("n5 .env.example has no ANTHROPIC_API_KEY", !envExample.includes("ANTHROPIC_API_KEY"), hits([join(SERVER_DIR, ".env.example")], /ANTHROPIC_API_KEY/).join("\n     "));

const scratch = join(SERVER_DIR, "scripts", "scratch-db.sh");
check("n6 scripts/scratch-db.sh has no ANTHROPIC_API_KEY", !readFileSync(scratch, "utf8").includes("ANTHROPIC_API_KEY"), hits([scratch], /ANTHROPIC_API_KEY/).join("\n     "));

console.log(failures === 0 ? `\n${WHO}: all passed` : `\n${WHO}: ${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
