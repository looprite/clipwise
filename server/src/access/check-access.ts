// Access check: who can see and do what, against the real app and a real
// database, with real tokens from the real OAuth flow.
//
//  1. Classification. Builds the app, lists every route on it, and fails on any
//     route that access/classification.ts does not classify (and on any entry
//     there that no longer exists).
//  2. Without a token every route that needs one answers 401, and a server with
//     no sign-in configured answers 503 instead of serving anyone.
//  3. Two members and an admin, with recordings that are private, shared,
//     shared-but-personal, trashed and carrying personnel-assessment moments.
//     Each reads, searches, lists and writes through every route; nobody sees
//     what they should not, by any route, count or error message.
//  4. Two kinds of token (SAA-244): every route takes the kind the table says
//     (`requires`) and refuses the other; only the recorder's client can obtain a
//     capture token; discovery still advertises the four MCP scopes.
//  5. Revocation: a member's still-valid token stops working on the next call
//     once they are removed.
//  6. POST /captures: the recorder's endpoint (routes/captures.ts): who it takes,
//     whose it stores, what a repeat does, and what it refuses.
//
// WRITES to the database it is pointed at (tagged rows, removed at the end), so
// it refuses to run unless told the database is a scratch one. The database
// must be provisioned and have its account.
//
// Usage:
//   CLIPWISE_CHECK_SCRATCH_DB=1 tsx src/access/check-access.ts
// with DATABASE_URL, BETTER_AUTH_SECRET, BETTER_AUTH_URL, AUTH_PASSWORD_ENABLED=true.
//
// Controls (SAA-244), each of which must make the check fail, and on exactly one
// line, to show the check can see what it claims to:
//   CLIPWISE_CHECK_CONTROL=requires-dropped
//       the table's `requires` for POST /accounts/:accountId/recordings is changed
//       to "mcp" in this process's copy of the table, as if the scope check had
//       been removed from that route: the line for that route fails.
//   CLIPWISE_CHECK_CONTROL=no-registration-defaults
//       the dynamic-registration assertion about the capture scope is run
//       against a provider built without clientRegistrationDefaultScopes
//       (createAuth's second argument): it fails.
//   CLIPWISE_CHECK_CONTROL=jobs-edge-dropped
//       18f's column check is given the foreign keys found less jobs.recording_id,
//       as if that foreign key had not been found: the column check fails naming
//       jobs.recording_id.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { Pool } from "pg";
import { eq } from "drizzle-orm";
import { buildApp } from "../app.js";
import { authConfigFromEnv, createAuth } from "../auth/auth.js";
import { addMember, createPasswordLogin, removeMember, requireAccount } from "../auth/members.js";
import { ensureRecorderClient, RECORDER_CLIENT_ID, RECORDER_REDIRECT_URI } from "../auth/recorder-client.js";
import { CAPTURE_SCOPE, MCP_SCOPES } from "../auth/scopes.js";
import { verifyAccessToken } from "../auth/tokens.js";
import { db, pool, schema } from "../db/index.js";
import { applyCalendarMatch } from "../ingest/calendar-match.js";
import { encrypt } from "../lib/crypto.js";
import { resolveCalendarConnection } from "../pipeline/match-calendar.js";
import { searchMomentsQuerySchema } from "../services/search-moments.js";
import { MCP_TOOLS, ROUTES } from "./classification.js";
import { listRoutes } from "./route-list.js";

// A value a raw query returned, through the column's own mapping, as drizzle reads
// it: call text is stored encrypted (SAA-277), so a raw read sees the stored shape.
// Null stays null, as drizzle leaves it.
const viaColumn = (col: { mapFromDriverValue(v: unknown): unknown }, v: unknown): unknown => (v === null || v === undefined ? null : col.mapFromDriverValue(v));

const CONTROL = process.env.CLIPWISE_CHECK_CONTROL ?? "";
if (CONTROL !== "" && CONTROL !== "requires-dropped" && CONTROL !== "no-registration-defaults" && CONTROL !== "jobs-edge-dropped") {
  process.stderr.write(`check-access: unknown CLIPWISE_CHECK_CONTROL ${JSON.stringify(CONTROL)}\n`);
  process.exit(2);
}
// The route whose `requires` the first control changes.
const CONTROL_ROUTE = "POST /accounts/:accountId/recordings";

if (process.env.CLIPWISE_CHECK_SCRATCH_DB !== "1") {
  process.stderr.write(
    "check-access: refusing to run — it writes to the database. Point DATABASE_URL at a scratch database and set CLIPWISE_CHECK_SCRATCH_DB=1.\n",
  );
  process.exit(2);
}

const tag = randomBytes(4).toString("hex");
const cfg = authConfigFromEnv();
const PASSWORD = `pw-${randomBytes(9).toString("base64url")}`;
const WORD = `zebra${tag}`;
const KIND = `secretkind${tag}`;
// Whether this run made the recorder's client (and so removes it at the end).
let recorderCreated = false;

let failed = 0;
let total = 0;
function record(ok: boolean, name: string, detail = ""): void {
  total++;
  if (!ok) failed++;
  process.stdout.write(`${ok ? "ok  " : "FAIL"} ${name}${!ok && detail ? ` — ${detail}` : ""}\n`);
}
function sameSet(actual: Iterable<string>, expected: string[]): boolean {
  const a = [...new Set(actual)].sort();
  const e = [...expected].sort();
  return a.length === e.length && a.every((x, i) => x === e[i]);
}

let base = "";
type Reply = { status: number; json: any; headers: Headers; cookie: string };
async function http(
  method: string,
  path: string,
  o: { token?: string; json?: unknown; raw?: string; form?: Record<string, string>; cookie?: string; headers?: Record<string, string> } = {},
): Promise<Reply> {
  const headers: Record<string, string> = { origin: cfg.baseURL, ...o.headers };
  let body: string | undefined;
  if (o.json !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(o.json);
  }
  if (o.raw !== undefined) {
    headers["content-type"] = "application/json";
    body = o.raw;
  }
  if (o.form) {
    headers["content-type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(o.form).toString();
  }
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  if (o.cookie) headers.cookie = o.cookie;
  const res = await fetch(base + path, { method, headers, body, redirect: "manual" });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  const cookie = res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  return { status: res.status, json, headers: res.headers, cookie };
}

// The real flow claude.ai and Claude Code run: register, sign in, authorize,
// consent, exchange the code. Returns an access token for the MCP resource.
let clientId = "";
type Tokens = { access: string; refresh: string | null; clientId: string };
async function tokensFor(email: string, scope = "openid offline_access"): Promise<Tokens> {
  if (!clientId) {
    const reg = await http("POST", "/api/auth/oauth2/register", {
      json: {
        client_name: `check-access-${tag}`,
        redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        scope: "openid offline_access",
      },
    });
    clientId = reg.json.client_id;
  }
  const signIn = { cookie: await sessionFor(email) };
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: "https://claude.ai/api/mcp/auth_callback",
    ...(scope ? { scope } : {}),
    state: "s",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: cfg.mcpResource,
  });
  const authorize = await http("GET", `/api/auth/oauth2/authorize?${query}`, { cookie: signIn.cookie });
  let codeUrl = String(authorize.json?.url ?? "");
  // First time for this person and client: the consent page. After that Better
  // Auth remembers the consent and goes straight back with a code.
  if (codeUrl.startsWith("/consent")) {
    const consent = await http("POST", "/api/auth/oauth2/consent", {
      json: { accept: true, oauth_query: codeUrl.split("?")[1] },
      cookie: signIn.cookie,
    });
    codeUrl = String(consent.json?.url ?? "");
  }
  const code = new URL(codeUrl).searchParams.get("code")!;
  const token = await http("POST", "/api/auth/oauth2/token", {
    form: {
      grant_type: "authorization_code",
      code,
      redirect_uri: "https://claude.ai/api/mcp/auth_callback",
      client_id: clientId,
      code_verifier: verifier,
      resource: cfg.mcpResource,
    },
  });
  return { access: token.json?.access_token as string, refresh: (token.json?.refresh_token as string) ?? null, clientId };
}
const tokenFor = async (email: string, scope?: string): Promise<string> => (await tokensFor(email, scope)).access;

// One sign-in per person for the whole run: sign-in is rate-limited (10 per
// 5 minutes, auth/auth.ts), and every flow below needs a session.
const sessions = new Map<string, string>();
async function sessionFor(email: string): Promise<string> {
  const known = sessions.get(email);
  if (known) return known;
  const signIn = await http("POST", "/api/auth/sign-in/email", { json: { email, password: PASSWORD } });
  sessions.set(email, signIn.cookie);
  return signIn.cookie;
}

// SAA-244. One authorization-code + PKCE flow for any client, scope and
// resource, reporting how far it got: the access token, or the error and the
// step that gave it. (tokensFor above is the claude.ai-shaped flow the older
// checks use; this one takes the client and resource as arguments.)
type FlowResult = { access: string | null; refresh: string | null; error: string | null; step: "authorize" | "token" | "done" };
async function oauthFlow(o: { email: string; clientId: string; redirectUri: string; scope: string; resource: string }): Promise<FlowResult> {
  const signIn = { cookie: await sessionFor(o.email) };
  const verifier = randomBytes(32).toString("base64url");
  const query = new URLSearchParams({
    response_type: "code",
    client_id: o.clientId,
    redirect_uri: o.redirectUri,
    scope: o.scope,
    state: "s",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    resource: o.resource,
  });
  const authorize = await http("GET", `/api/auth/oauth2/authorize?${query}`, { cookie: signIn.cookie });
  let next = String(authorize.json?.url ?? authorize.headers.get("location") ?? "");
  if (next.startsWith("/consent")) {
    const consent = await http("POST", "/api/auth/oauth2/consent", {
      json: { accept: true, oauth_query: next.split("?")[1] },
      cookie: signIn.cookie,
    });
    next = String(consent.json?.url ?? consent.headers.get("location") ?? "");
  }
  const back = next ? new URL(next, cfg.baseURL) : null;
  const code = back?.searchParams.get("code") ?? null;
  const authError = back?.searchParams.get("error") ?? (authorize.json?.error as string | undefined) ?? null;
  if (!code) return { access: null, refresh: null, error: authError ?? "no_code", step: "authorize" };
  const token = await http("POST", "/api/auth/oauth2/token", {
    form: {
      grant_type: "authorization_code",
      code,
      redirect_uri: o.redirectUri,
      client_id: o.clientId,
      code_verifier: verifier,
      resource: o.resource,
    },
  });
  if (!token.json?.access_token) return { access: null, refresh: null, error: (token.json?.error as string) ?? "no_token", step: "token" };
  return { access: token.json.access_token as string, refresh: (token.json.refresh_token as string) ?? null, error: null, step: "done" };
}

type Who = { email: string; memberId: string; token: string; refresh: string | null };
async function makeUser(label: string, role: "admin" | "member"): Promise<Who> {
  const email = `${label}-${tag}@clipwise.test`;
  const member = await addMember({ email, role, name: `Check ${label}` });
  await createPasswordLogin(email, `Check ${label}`, PASSWORD);
  const t = await tokensFor(email);
  return { email, memberId: member.id, token: t.access, refresh: t.refresh };
}

async function cleanup(accountId: string | null): Promise<void> {
  const like = `%-${tag}@clipwise.test`;
  const run = async (q: string, p: unknown[]) => {
    try {
      await pool.query(q, p);
    } catch (err) {
      process.stderr.write(`check-access: cleanup: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  };
  if (accountId) {
    await run(`delete from recordings where account_id = $1 and slug like $2`, [accountId, `check-access-${tag}-%`]);
    // Captures made through POST /captures: slug is clipwise-capture-<stem>-<id>, and the stems start with the tag.
    await run(`delete from recordings where account_id = $1 and slug like $2`, [accountId, `clipwise-capture-check-access-${tag}-%`]);
    await run(`delete from people where account_id = $1 and email like $2`, [accountId, like]);
    // People with no email (the capture people fixtures), by the tag in their name.
    await run(`delete from people where account_id = $1 and email is null and name like $2`, [accountId, `%${tag}%`]);
  }
  for (const t of ["oauthRefreshToken", "oauthAccessToken", "oauthConsent"]) {
    await run(`delete from "${t}" where "userId" in (select id from auth_user where email like $1)`, [like]);
  }
  await run(`delete from refresh_token_recoveries where user_id in (select id from auth_user where email like $1)`, [like]);
  await run(`delete from auth_session where "userId" in (select id from auth_user where email like $1)`, [like]);
  await run(`delete from auth_account where "userId" in (select id from auth_user where email like $1)`, [like]);
  await run(`delete from auth_user where email like $1`, [like]);
  await run(`delete from calendar_connections where member_id in (select id from account_members where email like $1)`, [like]);
  // Every member added here gets the two demo calls (demo/seed.ts); they go
  // first, since recordings.owner_member_id holds the member row (RESTRICT).
  await run(`delete from recordings where owner_member_id in (select id from account_members where email like $1)`, [like]);
  await run(`delete from account_members where email like $1`, [like]);
  await run(`delete from "oauthClient" where name like $1`, [`check-access-${tag}%`]);
  // The recorder's client is the instance's own; remove it only if this run made it.
  if (recorderCreated) {
    await run(`delete from "oauthClientResource" where "clientId" = $1`, [RECORDER_CLIENT_ID]);
    await run(`delete from "oauthClient" where "clientId" = $1`, [RECORDER_CLIENT_ID]);
  }
}

async function main(): Promise<void> {
  const account = await requireAccount();
  const acc = account.id;
  process.stdout.write(`account: ${account.name}; tag ${tag}\n`);

  const { app, mounts } = await buildApp();
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    if (CONTROL === "requires-dropped") {
      ROUTES[CONTROL_ROUTE] = { ...ROUTES[CONTROL_ROUTE], requires: "mcp" };
      process.stdout.write(`control: requires-dropped — ${CONTROL_ROUTE} says "mcp" in this process's copy of the table\n`);
    }
    if (CONTROL === "no-registration-defaults") {
      process.stdout.write("control: no-registration-defaults — the dynamic-registration scope assertion runs against a provider without clientRegistrationDefaultScopes\n");
    }

    // ---- 1. classification -------------------------------------------------
    const listed = listRoutes(app, mounts).map((r) => `${r.method} ${r.path}`);
    const unclassified = listed.filter((k) => !ROUTES[k]);
    const stale = Object.keys(ROUTES).filter((k) => !listed.includes(k));
    record(unclassified.length === 0, `every route on the app is classified (${listed.length} routes)`, `unclassified: ${unclassified.join("; ")}`);
    record(stale.length === 0, "every classified route exists on the app", `missing: ${stale.join("; ")}`);
    record(
      Object.values(MCP_TOOLS).every((t) => t.access === "member"),
      `every MCP tool in the table is classified (${Object.keys(MCP_TOOLS).join(", ")}); the server's actual tool list is compared with it further down`,
    );

    // ---- 2. no token -------------------------------------------------------
    const fill = (p: string) => p.replace(":accountId", acc).replace(":captureId", randomUUID().toUpperCase()).replace(":id", randomUUID()).replace("/*", "/ok");
    for (const key of listed) {
      const [method, path] = key.split(" ");
      const cls = ROUTES[key]?.access;
      if (!cls || cls === "public") continue;
      const real = method === "ALL" ? "GET" : method;
      const none = await http(real, fill(path), { json: real === "POST" ? {} : undefined });
      const junk = await http(real, fill(path), { token: "junk.junk.junk", json: real === "POST" ? {} : undefined });
      record(none.status === 401 && junk.status === 401, `${key}: no token and a junk token both get 401`, `got ${none.status} / ${junk.status}`);
    }
    const health = await http("GET", "/health");
    const authOk = await http("GET", "/api/auth/ok");
    const callback = await http("GET", "/oauth/google/callback");
    record(health.status === 200 && authOk.status === 200 && callback.status === 400, "the public routes answer without a token (health 200, auth 200, callback 400 without a state)", `${health.status}/${authOk.status}/${callback.status}`);

    // The tab icon: public, static, and it must not set a cookie or carry any data.
    for (const path of ["/favicon.svg", "/favicon.ico"]) {
      const res = await fetch(base + path, { redirect: "manual" });
      const text = await res.text();
      record(
        res.status === 200 &&
          (res.headers.get("content-type") ?? "").startsWith("image/svg+xml") &&
          text.startsWith("<svg") &&
          res.headers.get("set-cookie") === null &&
          res.headers.get("x-content-type-options") === "nosniff" &&
          (res.headers.get("content-security-policy") ?? "") === "default-src 'none'",
        `${path} is public, answers an SVG with no cookie and a locked-down CSP`,
        `${res.status} ${res.headers.get("content-type")} set-cookie=${res.headers.get("set-cookie")} csp=${res.headers.get("content-security-policy")}`,
      );
    }
    const iconLoginHtml = await (await fetch(base + "/login")).text();
    record(iconLoginHtml.includes('<link rel="icon" type="image/svg+xml" href="/favicon.svg">'), "/login names the tab icon");

    // ---- 3. users, fixtures ------------------------------------------------
    const A = await makeUser("alice", "member");
    const B = await makeUser("bob", "member");
    const C = await makeUser("carol", "admin");

    const people = {
      hidden: (await db.insert(schema.people).values({ accountId: acc, email: `hidden-${tag}@clipwise.test`, name: `Hidden ${tag}` }).returning())[0],
      shared: (await db.insert(schema.people).values({ accountId: acc, email: `shared-${tag}@clipwise.test`, name: `Shared ${tag}` }).returning())[0],
      free: (await db.insert(schema.people).values({ accountId: acc, email: `free-${tag}@clipwise.test`, name: `Free ${tag}` }).returning())[0],
    };

    const rec: Record<string, { id: string; momentId: string; personnelId?: string }> = {};
    async function mk(
      key: string,
      o: { owner: Who; visibility: "private" | "shared"; scope?: "work" | "personal" | null; trashed?: boolean; personnel?: boolean; kind?: string; person?: { id: string } },
    ): Promise<void> {
      const [r] = await db
        .insert(schema.recordings)
        .values({
          accountId: acc,
          ownerMemberId: o.owner.memberId,
          visibility: o.visibility,
          scope: o.scope === undefined ? "work" : o.scope,
          trashedAt: o.trashed ? new Date() : null,
          slug: `check-access-${tag}-${key}`,
          title: `${WORD} ${key}`,
          source: "check-access",
          sourceId: `${tag}-${key}`,
          startedAt: new Date(),
        })
        .returning({ id: schema.recordings.id });
      const [t] = await db.insert(schema.transcripts).values({ recordingId: r.id, provider: "check", status: "ready" }).returning({ id: schema.transcripts.id });
      await db.insert(schema.segments).values({ accountId: acc, recordingId: r.id, transcriptId: t.id, startSec: 0, endSec: 2, text: `words ${key}`, orderIndex: 0 });
      const base_ = { accountId: acc, recordingId: r.id, startSec: 0, endSec: 1, metadata: { source: "hand_curated" } };
      const [m] = await db.insert(schema.moments).values({ ...base_, kind: o.kind ?? "observation", title: `${WORD} ${key}`, summary: `about ${WORD}` }).returning({ id: schema.moments.id });
      let personnelId: string | undefined;
      if (o.personnel) {
        const [p] = await db
          .insert(schema.moments)
          .values({ ...base_, kind: "observation", title: `${WORD} ${key} personnel`, summary: `about ${WORD}`, isPersonnelAssessment: true })
          .returning({ id: schema.moments.id });
        personnelId = p.id;
      }
      if (o.person) await db.insert(schema.attendees).values({ recordingId: r.id, personId: o.person.id, name: "Guest" });
      rec[key] = { id: r.id, momentId: m.id, personnelId };
    }
    await mk("a1", { owner: A, visibility: "private", kind: KIND, person: people.hidden });
    await mk("a2", { owner: A, visibility: "shared", personnel: true, person: people.shared });
    await mk("a3", { owner: A, visibility: "shared", scope: "personal" });
    await mk("a4", { owner: A, visibility: "shared", trashed: true });
    await mk("b1", { owner: B, visibility: "private" });
    await mk("b2", { owner: B, visibility: "shared", personnel: true });

    const titles = async (who: Who, extra = "") => {
      const r = await http("GET", `/accounts/${acc}/moments?q=${WORD}&scope=all&limit=200${extra}`, { token: who.token });
      return { status: r.status, set: new Set<string>((r.json?.moments ?? []).map((m: any) => m.title.replace(`${WORD} `, ""))), body: r.json };
    };
    const indexed = async (who: Who) => {
      const r = await http("GET", `/accounts/${acc}/moments?index=true&scope=all&limit=200`, { token: who.token });
      const mine = (r.json?.recordings ?? []).filter((x: any) => String(x.title).startsWith(WORD));
      return { set: new Set<string>(mine.map((x: any) => x.title.replace(`${WORD} `, ""))), byTitle: Object.fromEntries(mine.map((x: any) => [x.title.replace(`${WORD} `, ""), x])) };
    };

    // ---- search ------------------------------------------------------------
    const sa = await titles(A);
    const sb = await titles(B);
    const sc = await titles(C);
    record(sameSet(sa.set, ["a1", "a2", "a2 personnel", "a3", "b2"]), "search: the owner sees own private, shared and personal calls and their own personnel moments, and others' shared work calls", [...sa.set].join(","));
    record(sameSet(sb.set, ["a2", "b1", "b2", "b2 personnel"]), "search: another member sees shared work calls and their own — not the owner's private call, personal call, trashed call or personnel moments", [...sb.set].join(","));
    record(sameSet(sc.set, ["a2", "b2"]), "search: an admin sees what any member would — no one's private calls, no personnel moments", [...sc.set].join(","));
    record(sb.body?.totalMatches === 4 && sc.body?.totalMatches === 2, "search: totalMatches counts only what the caller can see", `${sb.body?.totalMatches}/${sc.body?.totalMatches}`);

    // ---- index -------------------------------------------------------------
    const ia = await indexed(A);
    const ib = await indexed(B);
    const ic = await indexed(C);
    record(sameSet(ia.set, ["a1", "a2", "a3", "b2"]), "index: the owner's list", [...ia.set].join(","));
    record(sameSet(ib.set, ["a2", "b1", "b2"]), "index: another member's list leaves out private, personal and trashed calls", [...ib.set].join(","));
    record(sameSet(ic.set, ["a2", "b2"]), "index: an admin's list is the shared work calls", [...ic.set].join(","));
    record(ia.byTitle.a2?.totalMoments === 2 && ib.byTitle.a2?.totalMoments === 1, "index: moment counts leave out personnel moments the caller cannot see (2 for the owner, 1 for others)", `${ia.byTitle.a2?.totalMoments}/${ib.byTitle.a2?.totalMoments}`);

    // ---- kinds: no leak through the error list -----------------------------
    const kA = await http("GET", `/accounts/${acc}/moments?kind=${KIND}&scope=all`, { token: A.token });
    const kB = await http("GET", `/accounts/${acc}/moments?kind=${KIND}&scope=all`, { token: B.token });
    // The error echoes the kind the caller asked for (their own input); what
    // must not appear is that kind in the list of valid ones.
    const validForB: string[] = kB.json?.detail?.validKinds ?? [];
    record(kA.status === 200 && kB.status === 400 && validForB.length > 0 && !validForB.includes(KIND), "kind: a kind that exists only in someone's private call is unknown to everyone else, and is not in the list of valid kinds", `${kA.status}/${kB.status}; valid for B: ${validForB.join(",")}`);

    // ---- moment by id ------------------------------------------------------
    const mid = async (who: Who, id: string) => (await http("GET", `/accounts/${acc}/moments/${id}`, { token: who.token })).status;
    record((await mid(A, rec.a1.momentId)) === 200 && (await mid(B, rec.a1.momentId)) === 404 && (await mid(C, rec.a1.momentId)) === 404, "moment by id: a private call's moment is 404 to everyone but its owner, admin included");
    record((await mid(A, rec.a2.personnelId!)) === 200 && (await mid(B, rec.a2.personnelId!)) === 404, "moment by id: a personnel moment inside a shared call is 404 to everyone but the call's owner");
    record((await mid(B, rec.a2.momentId)) === 200, "moment by id: the shared call's ordinary moment is readable by another member");
    record((await mid(B, rec.a3.momentId)) === 404, "moment by id: a personal call is never readable by another member, shared or not");

    // ---- recordings --------------------------------------------------------
    const listB = await http("GET", `/accounts/${acc}/recordings`, { token: B.token });
    const mineB = (listB.json?.recordings ?? []).filter((r: any) => String(r.title).startsWith(WORD)).map((r: any) => r.title.replace(`${WORD} `, ""));
    record(sameSet(mineB, ["a2", "b1", "b2"]), "recordings list: another member's list", mineB.join(","));
    record((await http("GET", `/accounts/${acc}/recordings/${rec.a1.id}`, { token: B.token })).status === 404 && (await http("GET", `/accounts/${acc}/recordings/${rec.a2.id}`, { token: B.token })).status === 200, "recordings by id: private is 404, shared is 200");
    record((await http("GET", `/accounts/${acc}/recordings/${rec.a1.id}/attendees`, { token: B.token })).status === 404, "attendees: a private call's attendee list is 404 to others");
    {
      // The other side of the line above (SAA-243 item 1): the owner reads it.
      const own = await http("GET", `/accounts/${acc}/recordings/${rec.a1.id}/attendees`, { token: A.token });
      const rows = (own.json?.attendees ?? []) as any[];
      record(
        own.status === 200 && rows.some((a) => a.personId === people.hidden.id),
        "attendees: the owner gets their own private call's attendee list",
        `${own.status}; ${rows.length} row(s)`,
      );
    }

    // ---- the recorder's tokens (SAA-244) -------------------------------------
    // The write routes take a capture token, so the "only the owner" checks below
    // use one for each person. The recorder's client is made by the same function
    // the CLI runs; its tokens are for audience …/capture with the capture scope,
    // claude.ai's and Claude Code's for …/mcp with the four scopes they have
    // always had.
    const recorder = await ensureRecorderClient();
    recorderCreated = recorder.created;
    const loopback = RECORDER_REDIRECT_URI.replace("127.0.0.1", "127.0.0.1:53127"); // any port: the library ignores it
    const recFlow = (who: Who) =>
      oauthFlow({ email: who.email, clientId: recorder.clientId, redirectUri: loopback, scope: `openid offline_access ${CAPTURE_SCOPE}`, resource: cfg.captureResource });
    const capA = await recFlow(A);
    const capB = await recFlow(B);
    const capC = await recFlow(C);
    const capToken = (who: Who): string => (who === A ? capA : who === B ? capB : capC).access ?? "";

    // ---- no one adds a moment: the hand-curated POST is retired (SAA-370 step 3) ----
    // With POST / gone from momentsRouter, the request falls through to the
    // /accounts mount, whose guard (requireMember, app.ts) refuses a capture token:
    // 401, before any handler. The route's own 404 is x8 in check-extraction-off,
    // which mounts momentsRouter alone.
    const addMoment = (who: Who, key: string) => http("POST", `/accounts/${acc}/moments`, { token: capToken(who), json: { recordingId: rec[key].id, kind: "observation", title: `${WORD} added`, startSec: 0, endSec: 1 } });
    const momentCount = async () => Number((await pool.query<{ n: string }>(`select count(*)::text n from moments where account_id = $1`, [acc])).rows[0].n);
    const momentsBefore = await momentCount();
    const byOther = await addMoment(B, "a2");
    const byOwner = await addMoment(A, "a2");
    const momentsAfter = await momentCount();
    record(
      byOther.status === 401 && byOwner.status === 401 && momentsAfter === momentsBefore,
      "moments: no one can add one any more, the owner included (401 from the /accounts guard), and no row is written",
      `other ${byOther.status}, owner ${byOwner.status}, moments ${momentsBefore}→${momentsAfter}`,
    );

    // ---- a malformed id is "not found", not a server error ------------------
    // Postgres rejects a non-UUID compared with a uuid column (22P02), which used
    // to reach the error handler as a 500. The answer is the same 404 as for a
    // recording that is not there.
    {
      const bad = "not-a-uuid";
      // Each route answers with its own not-found code for an id that names nothing.
      const probes: Array<[string, Reply, string]> = [
        ["GET /accounts/:accountId/recordings/:id", await http("GET", `/accounts/${acc}/recordings/${bad}`, { token: A.token }), "recording_not_found"],
        ["GET /accounts/:accountId/recordings/:id/attendees", await http("GET", `/accounts/${acc}/recordings/${bad}/attendees`, { token: A.token }), "recording_not_found"],
        ["GET /accounts/:accountId/moments/:id", await http("GET", `/accounts/${acc}/moments/${bad}`, { token: A.token }), "moment_not_found"],
        ["GET /accounts/:accountId/people/:id", await http("GET", `/accounts/${acc}/people/${bad}`, { token: A.token }), "person_not_found"],
      ];
      for (const [label, r, code] of probes) {
        record(r.status === 404 && r.json?.error === code, `malformed id: ${label} is 404 ${code}`, `got ${r.status} ${r.json?.error ?? ""}`);
      }
    }

    // ---- a body that is not JSON, or too big, is the caller's error -----------
    // The parser's own errors used to fall through errorHandler as a 500. The
    // phrase stands for the words of a call: the answer must not repeat it.
    {
      const phrase = `PURPLE-ELEPHANT-${tag}`;
      const badJson = await http("POST", `/accounts/${acc}/recordings`, { token: capToken(A), raw: `{"title": "${phrase}", oops}` });
      record(
        badJson.status === 400 && badJson.json?.error === "invalid_json" && !JSON.stringify(badJson.json).includes(phrase),
        "bad JSON: a capture route answers 400 invalid_json and does not repeat the body",
        `got ${badJson.status} ${JSON.stringify(badJson.json)}`,
      );
      const tooBig = await http("POST", `/accounts/${acc}/recordings`, { token: capToken(A), raw: `{"title": "${"a".repeat(17 * 1024 * 1024)}"}` });
      record(tooBig.status === 413 && tooBig.json?.error === "payload_too_large", "an oversized body answers 413 payload_too_large", `got ${tooBig.status} ${JSON.stringify(tooBig.json)}`);
    }

    // ---- recording metadata is an object of any values (SAA-266) -------------
    // z.record(z.string(), z.unknown()): zod 4 wants the key schema spelled out.
    // An object is stored as sent; an array is refused.
    {
      const obj = await http("POST", `/accounts/${acc}/recordings`, { token: capToken(A), json: { slug: `check-access-${tag}-meta-obj`, metadata: { k: 1, nested: { a: [1, 2] } } } });
      const arr = await http("POST", `/accounts/${acc}/recordings`, { token: capToken(A), json: { slug: `check-access-${tag}-meta-arr`, metadata: ["x"] } });
      record(
        obj.status === 201 && JSON.stringify(obj.json?.recording?.metadata) === JSON.stringify({ k: 1, nested: { a: [1, 2] } }) && arr.status === 400 && arr.json?.error === "invalid_request",
        "recordings: metadata takes an object of any values, stored as sent, and refuses an array with 400 invalid_request",
        `object ${obj.status} ${JSON.stringify(obj.json?.recording?.metadata)}; array ${arr.status} ${arr.json?.error ?? ""}`,
      );
    }

    // ---- POST /captures (the recorder's endpoint) ---------------------------
    // The ids are uppercase UUIDs, as the recorder's manifest writes them. Stems
    // start with the tag so cleanup finds what this run made.
    type CapSeg = { track: "me" | "them"; startMs: number; endMs: number; text: string };
    const capSeg = (text: string, track: "me" | "them" = "me", startMs = 0, endMs = 1500): CapSeg => ({ track, startMs, endMs, text });
    const CAP_SEGS: CapSeg[] = [capSeg(`hello ${WORD}`), capSeg("hi there", "them", 1600, 3000)];
    // The shapes the recorder sends: the manifest's tracks (recorder/app/main.js
    // buildManifest and the stop-time readbacks) and the classifier's tracks
    // (pipeline/classify-capture.ts).
    const MANIFEST_TRACKS = [
      { track: "system", file: "system-x.f32le.pcm", encoding: "f32le", container: "raw", channels: 1, sample_rate: 48000, sample_rate_source: "systemtap_reported_tap_format", device_name: "Out", device_uid: "out-uid", frames: 144000, data_bytes: 576000, duration_s: 3.0 },
      { track: "mic", file: "mic-x.wav", encoding: "f32le", container: "wav", channels: 1, sample_rate: 48000, sample_rate_source: "wav_fmt_chunk_readback", device_name: "In", device_uid: "in-uid", frames: 144000, data_bytes: 576000, duration_s: 3.0 },
    ];
    const trackReport = (track: "tap" | "mic", label: "them" | "me") => ({ track, label, band: "live", verdict: "live", permission: "granted", rms: 0.02, peak: 0.4, nonzero_fraction: 0.9, duration_s: 3.0, gaps: [] as unknown[], note: "check" });
    const CLASS_TRACKS = { tap: trackReport("tap", "them"), mic: trackReport("mic", "me") };
    const capPayload = (o: { id?: string; stem?: string; segments?: CapSeg[]; identity?: unknown; extra?: Record<string, unknown> } = {}) => {
      const segments = o.segments ?? CAP_SEGS;
      const id = o.id ?? randomUUID().toUpperCase();
      return {
        captureId: id,
        startedAt: "2026-10-10T10:00:00.000Z",
        stem: o.stem ?? `check-access-${tag}-${id.slice(0, 8).toLowerCase()}`,
        engine: "parakeet",
        model: "check-model",
        language: "en",
        segments,
        sourceFidelity: { declaredTurnCount: segments.length, declaredBodyChars: segments.reduce((n, x) => n + x.text.length, 0), countedFrom: "check-access segments" },
        classification: { verdict: "both_present", concern: false, reason: "check", excludedLabels: [] as string[], tracks: CLASS_TRACKS },
        capture: { tracks: MANIFEST_TRACKS, permissions: { tap: "granted", mic: "granted" }, triggerApp: null },
        ...(o.identity ? { identity: o.identity } : {}),
        ...o.extra,
      };
    };
    const capPost = (who: Who, payload: unknown) => http("POST", "/captures", { token: capToken(who), json: payload });
    // title and metadata through their columns' own mapping: stored encrypted (SAA-277).
    const capRows = async (id: string) =>
      (await pool.query(`select id, account_id, owner_member_id, source, source_id, title, slug, status, visibility, scope, metadata, updated_at from recordings where account_id = $1 and source_id = $2`, [acc, id])).rows.map(
        (r) => ({ ...r, title: viaColumn(schema.recordings.title, r.title), metadata: viaColumn(schema.recordings.metadata, r.metadata) }),
      );
    const capCount = async (rid: string, table: "segments" | "transcripts" | "attendees") =>
      (await pool.query(`select count(*)::int as n from ${table} where recording_id = $1`, [rid])).rows[0].n as number;
    const allRecordings = async () => (await pool.query(`select count(*)::int as n from recordings where account_id = $1`, [acc])).rows[0].n as number;
    const expectSlug = (stem: string, id: string) => `clipwise-capture-${stem}-${id.replace(/-/g, "").slice(0, 8).toLowerCase()}`;

    // 1. An MCP token is refused with 403, and nothing is written.
    {
      const p = capPayload();
      const r = await http("POST", "/captures", { token: A.token, json: p });
      record(r.status === 403 && r.json?.error === "insufficient_scope" && (await capRows(p.captureId)).length === 0, "captures 1: an MCP token gets 403 insufficient_scope and no row is written", `got ${r.status} ${r.json?.error ?? ""}`);
    }

    // 2. Another member's captureId is 409 capture_id_taken, and the row is unchanged.
    const capX = capPayload();
    const capXFirst = await capPost(A, capX);
    const rowsBefore = JSON.stringify(await capRows(capX.captureId));
    const taken = await capPost(B, capX);
    const rowsAfter = JSON.stringify(await capRows(capX.captureId));
    record(
      capXFirst.status === 201 && taken.status === 409 && taken.json?.error === "capture_id_taken" && rowsBefore === rowsAfter && (await capRows(capX.captureId)).length === 1,
      "captures 2: another member's captureId is 409 capture_id_taken, and the row is unchanged",
      `first ${capXFirst.status}; B ${taken.status} ${taken.json?.error ?? ""}; unchanged ${rowsBefore === rowsAfter}`,
    );
    const xRow = (await capRows(capX.captureId))[0];
    const xId = capXFirst.json?.recordingId as string;

    // 3. The owner and the account come from the token, not the body; the server sets the rest.
    {
      const p = capPayload({ extra: { ownerMemberId: B.memberId, owner_member_id: B.memberId, accountId: randomUUID(), account_id: randomUUID(), visibility: "shared", source: "elsewhere", sourceId: "mine", slug: "hijack", status: "pending", title: "hijack", scope: "personal" } });
      const r = await capPost(A, p);
      const row = (await capRows(p.captureId))[0];
      record(
        r.status === 201 && row?.owner_member_id === A.memberId && row.account_id === acc && row.source === "clipwise-recorder" && row.source_id === p.captureId && row.visibility === "private" && row.status === "ready" && String(row.title).startsWith("Clipwise capture") && row.slug === expectSlug(p.stem, p.captureId) && row.scope === null,
        "captures 3: the owner and account come from the token; source, title, slug, status and visibility are the server's, whatever the body says; an uppercase captureId is stored as sent",
        `${r.status}; owner ${row?.owner_member_id === A.memberId ? "A" : row?.owner_member_id}; ${row?.source}/${row?.source_id}; ${row?.visibility}/${row?.status}; ${row?.slug}`,
      );
    }

    // 4. The same content again is 200 created:false, with nothing new written.
    {
      const r = await capPost(A, capX);
      record(
        r.status === 200 && r.json?.created === false && r.json?.recordingId === xId && (await capRows(capX.captureId)).length === 1 && (await capCount(xId, "segments")) === 2 && (await capCount(xId, "transcripts")) === 1,
        "captures 4: the same content again is 200 created:false, with the same recording and nothing new written",
        `${r.status} ${JSON.stringify(r.json)}`,
      );
    }

    // 5. A concurrent double POST makes one row.
    {
      const p = capPayload();
      const [r1, r2] = await Promise.all([capPost(A, p), capPost(A, p)]);
      const statuses = [r1.status, r2.status].sort();
      const rows = await capRows(p.captureId);
      record(
        statuses.join() === "200,201" && rows.length === 1 && (await capCount(rows[0].id, "transcripts")) === 1 && (await capCount(rows[0].id, "segments")) === 2,
        "captures 5: a concurrent double POST makes one recording (one 201, one 200), one transcript, two segments",
        `statuses ${statuses.join()}; rows ${rows.length}`,
      );
    }

    // 6. Different segments under the same captureId are 409 capture_content_conflict, and nothing changes.
    {
      const before = JSON.stringify(await capRows(capX.captureId));
      const r = await capPost(A, capPayload({ id: capX.captureId, stem: capX.stem, segments: [capSeg("something else entirely")] }));
      record(
        r.status === 409 && r.json?.error === "capture_content_conflict" && JSON.stringify(await capRows(capX.captureId)) === before && (await capCount(xId, "segments")) === 2,
        "captures 6: different segments under the same captureId are 409 capture_content_conflict, and the row and its segments are unchanged",
        `${r.status} ${r.json?.error ?? ""}`,
      );
    }

    // 7. A later identity answer is applied once.
    {
      const answer = { identity_version: 2, answered_at: "2026-10-10T10:05:00.000Z", self: { name: `Alice ${tag}` }, guests: [{ name: `Guest ${tag}` }], scope: "personal" };
      const p = capPayload();
      const first = await capPost(A, p);
      const rid = first.json?.recordingId as string;
      const late = await capPost(A, { ...p, identity: answer });
      const atts = (await pool.query(`select name, is_host from attendees where recording_id = $1 order by is_host desc, name`, [rid])).rows;
      const stored = (await capRows(p.captureId))[0];
      const again = await capPost(A, { ...p, identity: answer });
      record(
        first.status === 201 && late.status === 200 && late.json?.created === false && late.json?.identityApplied === true && atts.length === 2 && atts[0].is_host === true && stored.scope === "personal" && stored.metadata?.identity?.answered_at === answer.answered_at,
        "captures 7a: an identity answer that arrives on a repeat is applied (host and guest attendee rows, scope, stored answer)",
        `${late.status} ${JSON.stringify(late.json)}; attendees ${atts.length}; scope ${stored.scope}`,
      );
      record(
        again.status === 200 && again.json?.identityApplied === false && (await capCount(rid, "attendees")) === 2,
        "captures 7b: the same answer again is not applied again (still two attendee rows)",
        `${again.status} ${JSON.stringify(again.json)}; attendees ${await capCount(rid, "attendees")}`,
      );
      // Two requests carrying the answer at the same moment: applied by one of them.
      const p2 = capPayload();
      const first2 = await capPost(A, p2);
      const answer2 = { ...answer, answered_at: "2026-10-10T10:06:00.000Z" };
      const [c1, c2] = await Promise.all([capPost(A, { ...p2, identity: answer2 }), capPost(A, { ...p2, identity: answer2 })]);
      const appliedCount = [c1, c2].filter((c) => c.json?.identityApplied === true).length;
      record(
        first2.status === 201 && c1.status === 200 && c2.status === 200 && appliedCount === 1 && (await capCount(first2.json?.recordingId, "attendees")) === 2,
        "captures 7c: two requests carrying the same late answer at once apply it once (one says applied, two attendee rows)",
        `${c1.status}/${c2.status}; applied by ${appliedCount}; attendees ${await capCount(first2.json?.recordingId, "attendees")}`,
      );
    }

    // 8. Two members starting in the same second: two recordings, two 201s.
    {
      const stem = `check-access-${tag}-same-second`;
      const pA = capPayload({ stem });
      const pB = capPayload({ stem });
      const [rA, rB] = await Promise.all([capPost(A, pA), capPost(B, pB)]);
      record(
        rA.status === 201 && rB.status === 201 && rA.json?.slug !== rB.json?.slug && rA.json?.slug === expectSlug(stem, pA.captureId) && rB.json?.slug === expectSlug(stem, pB.captureId),
        "captures 8: two members with the same stem and start time get two 201s and two different slugs",
        `${rA.status}/${rB.status}; ${rA.json?.slug ?? rA.json?.error} / ${rB.json?.slug ?? rB.json?.error}`,
      );
    }

    // 9. A fidelity mismatch is 422 and nothing is written.
    {
      const p = capPayload();
      const r = await capPost(A, { ...p, sourceFidelity: { ...p.sourceFidelity, declaredBodyChars: p.sourceFidelity.declaredBodyChars + 1 } });
      record(r.status === 422 && r.json?.error === "transcript_fidelity_mismatch" && (await capRows(p.captureId)).length === 0, "captures 9: a fidelity mismatch is 422 transcript_fidelity_mismatch and nothing is written", `${r.status} ${r.json?.error ?? ""}`);
    }

    // 10. A body that is not JSON is 400.
    {
      const phrase = `PURPLE-CAPTURE-${tag}`;
      const r = await http("POST", "/captures", { token: capToken(A), raw: `{"stem": "${phrase}", oops}` });
      record(r.status === 400 && r.json?.error === "invalid_json" && !JSON.stringify(r.json).includes(phrase), "captures 10: bad JSON is 400 invalid_json and does not repeat the body", `${r.status} ${JSON.stringify(r.json)}`);
    }

    // 11. A GET with an id that is not a recording's is 404, not an error.
    {
      const probes: Array<[string, Reply]> = [
        ["GET /accounts/:accountId/recordings/not-a-uuid", await http("GET", `/accounts/${acc}/recordings/not-a-uuid`, { token: A.token })],
      ];
      // A captureId as a recording id: in the MCP section (get_transcript).
      record(probes.every(([, r]) => r.status === 404 && r.json?.error === "recording_not_found"), "captures 11: a non-UUID recording id is 404 recording_not_found on GET", probes.map(([l, r]) => `${l}: ${r.status}`).join("; "));
    }

    // 12. The owner reads the capture back; another member gets 404. Its
    // transcript is read in the MCP section (get_transcript).
    {
      const own = await http("GET", `/accounts/${acc}/recordings/${xId}`, { token: A.token });
      const otherRec = await http("GET", `/accounts/${acc}/recordings/${xId}`, { token: B.token });
      record(
        own.status === 200 && own.json?.recording?.slug === xRow.slug && otherRec.status === 404,
        "captures 12: the owner reads the capture back; another member gets 404",
        `owner ${own.status}; other ${otherRec.status}`,
      );
    }

    // 14. The table loop's empty body is a 400, and nothing is written.
    {
      const nBefore = await allRecordings();
      const r = await capPost(A, {});
      record(r.status === 400 && r.json?.error === "invalid_request" && (await allRecordings()) === nBefore, "captures 14: an empty body {} is 400 invalid_request and no recording is written", `${r.status} ${r.json?.error ?? ""}`);
    }

    // 15. capture.tracks and classification.tracks of any other shape are 400, and nothing is stored.
    {
      const nBefore = await allRecordings();
      const wrong: Array<[string, (p: ReturnType<typeof capPayload>) => unknown]> = [
        ["capture.tracks as an object keyed tap and mic (not an array)", (p) => ({ ...p, capture: { ...p.capture, tracks: { tap: { verdict: "ok" }, mic: { verdict: "ok" } } } })],
        ["capture.tracks with a duration_s that is a string", (p) => ({ ...p, capture: { ...p.capture, tracks: [{ ...MANIFEST_TRACKS[0], duration_s: "3.0" }, MANIFEST_TRACKS[1]] } })],
        ["capture.tracks with a track name that is neither system nor mic", (p) => ({ ...p, capture: { ...p.capture, tracks: [{ ...MANIFEST_TRACKS[0], track: "tap" }] } })],
        ["capture.tracks as a string", (p) => ({ ...p, capture: { ...p.capture, tracks: "tracks" } })],
        ["capture.tracks as null", (p) => ({ ...p, capture: { ...p.capture, tracks: null } })],
        ["capture.tracks with a scalar in the array", (p) => ({ ...p, capture: { ...p.capture, tracks: [MANIFEST_TRACKS[0], 7] } })],
        ["classification.tracks without the mic report", (p) => ({ ...p, classification: { ...p.classification, tracks: { tap: CLASS_TRACKS.tap } } })],
        ["classification.tracks with a verdict the classifier never gives", (p) => ({ ...p, classification: { ...p.classification, tracks: { tap: { ...CLASS_TRACKS.tap, verdict: "fine" }, mic: CLASS_TRACKS.mic } } })],
        ["classification.tracks as an array", (p) => ({ ...p, classification: { ...p.classification, tracks: [CLASS_TRACKS.tap, CLASS_TRACKS.mic] } })],
      ];
      const results: string[] = [];
      let allRefused = true;
      for (const [name, build] of wrong) {
        const p = capPayload();
        const r = await capPost(A, build(p));
        const written = (await capRows(p.captureId)).length;
        const ok = r.status === 400 && r.json?.error === "invalid_request" && written === 0;
        if (!ok) allRefused = false;
        results.push(`${ok ? "ok" : "BAD"} ${name}: ${r.status} ${r.json?.error ?? ""} rows=${written}`);
      }
      record(allRefused && (await allRecordings()) === nBefore, "captures 15: capture.tracks and classification.tracks of any other shape are 400 invalid_request and nothing is written", results.filter((l) => l.startsWith("BAD")).join("; "));
      // The right shapes still go in, with fields the server does not know kept as sent.
      const p = capPayload();
      const extraTrack = { ...MANIFEST_TRACKS[1], requested_sample_rate: 44100, device_source: "miccap_resolved_default_input" };
      const ok = await capPost(A, { ...p, capture: { ...p.capture, tracks: [MANIFEST_TRACKS[0], extraTrack] } });
      const stored = (await capRows(p.captureId))[0];
      record(
        ok.status === 201 && stored?.metadata?.capture?.tracks?.[1]?.requested_sample_rate === 44100 && stored?.metadata?.capture?.tracks?.[1]?.duration_s === 3.0 && stored?.metadata?.capture_quality?.tracks?.tap?.verdict === "live",
        "captures 15: the recorder's shapes are accepted, a track's extra fields are kept as sent, and both are stored on the row",
        `${ok.status} ${ok.json?.error ?? ""}`,
      );
    }

    // 16. Voice data (SAA-227 decision 1): each them segment's voice index and each
    // voice's total seconds are taken; an embedding, on a voice or on a segment, is
    // refused and nothing is written, as is a voice index that is not one of the
    // listed voices or sits on a me segment.
    const VOICE_SEGS: CapSeg[] = [capSeg(`hello ${WORD}`), capSeg("first voice", "them", 1600, 3000), capSeg("second voice", "them", 3100, 4500)];
    const withVoices = (segs: Array<CapSeg & { voiceIndex?: number; embedding?: number[] }>, voices: unknown[]) => {
      const p = capPayload({ segments: segs.map(({ track, startMs, endMs, text }) => ({ track, startMs, endMs, text })), extra: { voices } });
      return { ...p, segments: segs };
    };
    {
      const p = withVoices(
        [VOICE_SEGS[0], { ...VOICE_SEGS[1], voiceIndex: 1 }, { ...VOICE_SEGS[2], voiceIndex: 2 }],
        [{ voiceIndex: 1, totalSeconds: 41.5 }, { voiceIndex: 2, totalSeconds: 18 }],
      );
      const r = await capPost(A, p);
      const rows = await capRows(p.captureId);
      record(
        r.status === 201 && rows.length === 1 && (await capCount(rows[0].id, "segments")) === 3,
        "captures 16a: voice indexes on them segments and each voice's total seconds are taken; the capture is stored with its segments",
        `${r.status} ${r.json?.error ?? ""} rows=${rows.length}`,
      );
    }
    {
      const nBefore = await allRecordings();
      const voicesOk = [{ voiceIndex: 1, totalSeconds: 41.5 }];
      const cases: Array<[string, ReturnType<typeof withVoices>]> = [
        ["an embedding on a voice", withVoices([VOICE_SEGS[0], { ...VOICE_SEGS[1], voiceIndex: 1 }], [{ voiceIndex: 1, totalSeconds: 41.5, embedding: [0.12, -0.5, 0.33] }])],
        ["an embedding on a segment", withVoices([VOICE_SEGS[0], { ...VOICE_SEGS[1], voiceIndex: 1, embedding: [0.12, -0.5, 0.33] }], voicesOk)],
        ["a voice index on a me segment", withVoices([{ ...VOICE_SEGS[0], voiceIndex: 1 }, VOICE_SEGS[1]], voicesOk)],
        ["a voice index that is not a listed voice", withVoices([VOICE_SEGS[0], { ...VOICE_SEGS[1], voiceIndex: 2 }], voicesOk)],
      ];
      const results: string[] = [];
      for (const [label, p] of cases) {
        const r = await capPost(A, p);
        const written = (await capRows(p.captureId)).length;
        results.push(`${r.status === 400 && r.json?.error === "invalid_request" && written === 0 ? "ok" : "BAD"} ${label}: ${r.status} ${r.json?.error ?? ""} rows=${written}`);
      }
      record(
        results.every((l) => l.startsWith("ok")) && (await allRecordings()) === nBefore,
        "captures 16b: an embedding on a voice or a segment, a voice index on a me segment, and an unlisted voice index are each 400 invalid_request, and nothing is written",
        results.filter((l) => l.startsWith("BAD")).join("; "),
      );
    }

    // 17. Voice names and repeats (SAA-227 decisions 3 and 5).
    const splitPayload = () =>
      withVoices([VOICE_SEGS[0], { ...VOICE_SEGS[1], voiceIndex: 1 }, { ...VOICE_SEGS[2], voiceIndex: 2 }], [{ voiceIndex: 1, totalSeconds: 41.5 }, { voiceIndex: 2, totalSeconds: 18 }]);
    const voiceNamesDoc = (at: string, voices: Array<{ voiceIndex: number; name: string | null }>, rename = false) => ({ voice_names_version: 1, answered_at: at, voices, ...(rename ? { rename: true } : {}) });
    const speakerNames = async (rid: string) =>
      Object.fromEntries((await pool.query(`select label, display_name from speakers where recording_id = $1`, [rid])).rows.map((r) => [r.label, r.display_name]));
    const reextracts = async (rid: string) => (await pool.query(`select count(*)::int as n from jobs where recording_id = $1 and kind = 're_extract'`, [rid])).rows[0].n as number;
    // As if a first extraction had finished before SAA-370 step 3: the case where
    // a late name used to queue a re-extract. Since step 3 nothing is queued.
    const markExtracted = async (rid: string) => {
      await pool.query(`update jobs set state = 'done' where recording_id = $1`, [rid]);
      await pool.query(`update recordings set status = 'ready', metadata = metadata || jsonb_build_object('current_extraction_run', gen_random_uuid()::text) where id = $1`, [rid]);
    };

    // 17a. A first POST carrying voices and voice names stores the names on the Voice rows.
    {
      const p = { ...splitPayload(), voiceNames: voiceNamesDoc("2026-10-11T11:00:00.000Z", [{ voiceIndex: 1, name: `Vee ${tag}` }, { voiceIndex: 2, name: `Wes ${tag}` }]) };
      const r = await capPost(A, p);
      const names = r.status === 201 ? await speakerNames(r.json.recordingId) : {};
      record(
        r.status === 201 && names["Voice 1"] === `Vee ${tag}` && names["Voice 2"] === `Wes ${tag}` && !("them" in names),
        "captures 17a: a first POST carrying voices and voice names stores the names on the Voice rows",
        `${r.status} ${r.json?.error ?? ""} ${JSON.stringify(Object.keys(names))}`,
      );
    }

    // 17b. Names on a repeat are applied once and queue no re-extract (SAA-370 step 3).
    // 17c. Changed names follow apply-voice-names' rules: an already-named voice is
    //      skipped without rename (nothing written); a rename overwrites, and a
    //      rename to "Not sure" clears. Neither queues a re-extract.
    {
      const p = splitPayload();
      const first = await capPost(A, p);
      const rid = first.json?.recordingId as string;
      await markExtracted(rid);
      const answer = voiceNamesDoc("2026-10-11T11:10:00.000Z", [{ voiceIndex: 1, name: `Vee ${tag}` }, { voiceIndex: 2, name: null }]);
      const late = await capPost(A, { ...p, voiceNames: answer });
      const afterLate = await speakerNames(rid);
      const jobsAfterLate = await reextracts(rid);
      const again = await capPost(A, { ...p, voiceNames: answer });
      record(
        first.status === 201 && late.status === 200 && late.json?.voiceNamesApplied === true && afterLate["Voice 1"] === `Vee ${tag}` && afterLate["Voice 2"] === null && jobsAfterLate === 0 &&
          again.status === 200 && again.json?.voiceNamesApplied === false && (await reextracts(rid)) === 0 && JSON.stringify(await speakerNames(rid)) === JSON.stringify(afterLate),
        "captures 17b: voice names on a repeat are applied and queue no re-extract; the same answer again is not applied again and queues nothing",
        `${first.status}/${late.status}/${again.status} applied=${late.json?.voiceNamesApplied}/${again.json?.voiceNamesApplied} jobs=${jobsAfterLate} names=${JSON.stringify(afterLate)}`,
      );

      await pool.query(`update jobs set state = 'done' where recording_id = $1`, [rid]);
      const noRename = await capPost(A, { ...p, voiceNames: voiceNamesDoc("2026-10-11T11:20:00.000Z", [{ voiceIndex: 1, name: `Other ${tag}` }]) });
      const afterNoRename = await speakerNames(rid);
      const jobsAfterNoRename = await reextracts(rid);
      const rename = await capPost(A, { ...p, voiceNames: voiceNamesDoc("2026-10-11T11:30:00.000Z", [{ voiceIndex: 1, name: null }, { voiceIndex: 2, name: `Wes ${tag}` }], true) });
      const afterRename = await speakerNames(rid);
      record(
        noRename.status === 200 && afterNoRename["Voice 1"] === `Vee ${tag}` && jobsAfterNoRename === 0 &&
          rename.status === 200 && rename.json?.voiceNamesApplied === true && afterRename["Voice 1"] === null && afterRename["Voice 2"] === `Wes ${tag}` && (await reextracts(rid)) === 0,
        "captures 17c: a different name for a named voice is skipped without rename; a rename clears one voice and names another; neither queues a re-extract",
        `noRename=${noRename.status} ${JSON.stringify(afterNoRename)} jobs=${jobsAfterNoRename}; rename=${rename.status} ${JSON.stringify(afterRename)} jobs=${await reextracts(rid)}`,
      );
    }

    // 17d. The same segments with different voice data: 200 and nothing written.
    {
      const p = splitPayload();
      const first = await capPost(A, p);
      const rid = first.json?.recordingId as string;
      const snapshot = async () =>
        JSON.stringify([
          (await pool.query(`select id, label, display_name from speakers where recording_id = $1 order by id`, [rid])).rows,
          (await pool.query(`select id, speaker_id from segments where recording_id = $1 order by id`, [rid])).rows,
          await capRows(p.captureId),
          (await pool.query(`select id, kind, state from jobs where recording_id = $1 order by id`, [rid])).rows,
        ]);
      const before = await snapshot();
      const other = withVoices(
        [VOICE_SEGS[0], { ...VOICE_SEGS[1], voiceIndex: 3 }, { ...VOICE_SEGS[2], voiceIndex: 3 }],
        [{ voiceIndex: 1, totalSeconds: 4 }, { voiceIndex: 2, totalSeconds: 5 }, { voiceIndex: 3, totalSeconds: 60 }],
      );
      const r = await capPost(A, { ...other, captureId: p.captureId, stem: p.stem });
      record(
        first.status === 201 && r.status === 200 && r.json?.created === false && (await snapshot()) === before,
        "captures 17d: the same segments with different voice data are 200 created:false, and no speaker, segment, recording or job row changes",
        `${first.status}/${r.status} ${r.json?.error ?? ""} unchanged=${(await snapshot()) === before}`,
      );
    }

    // 17e. A late identity answer naming one guest merges the Voice rows back into `them`.
    {
      const p = splitPayload();
      const first = await capPost(A, p);
      const rid = first.json?.recordingId as string;
      const before = await speakerNames(rid);
      const late = await capPost(A, { ...p, identity: { answered_at: "2026-10-11T11:40:00.000Z", self: { name: `Host ${tag}` }, guests: [{ name: `Guest ${tag}` }], scope: "work" } });
      const after = await speakerNames(rid);
      const segLabels = (await pool.query(`select sp.label from segments s left join speakers sp on sp.id = s.speaker_id where s.recording_id = $1 order by s.order_index`, [rid])).rows.map((x) => x.label);
      record(
        "Voice 1" in before && late.status === 200 && late.json?.identityApplied === true && JSON.stringify(Object.keys(after).sort()) === JSON.stringify(["me", "them"]) && after.them === `Guest ${tag}` && JSON.stringify(segLabels) === JSON.stringify(["me", "them", "them"]),
        "captures 17e: a late identity answer naming one guest merges the Voice rows back into a named `them`, with every them segment on it",
        `${late.status} before=${JSON.stringify(Object.keys(before))} after=${JSON.stringify(after)} segs=${segLabels.join(",")}`,
      );
    }

    // ---- the recorder's own captures (SAA-227, 10-11) ------------------------
    // 18. The owner's capture token reads the transcript and the jobs, trashes,
    // restores and deletes permanently (only from the trash). Another member's
    // capture token gets 404 capture_not_found on every one, and nothing changes.
    const trashedAtOf = async (id: string) => (await pool.query(`select trashed_at from recordings where account_id = $1 and source_id = $2`, [acc, id])).rows[0]?.trashed_at ?? null;
    {
      const p = capPayload();
      const first = await capPost(A, p);
      const rid = first.json?.recordingId as string;
      const own = (method: string, suffix: string, json?: unknown) => http(method, `/captures/${p.captureId}${suffix}`, { token: capToken(A), json });
      const other = (method: string, suffix: string, json?: unknown) => http(method, `/captures/${p.captureId}${suffix}`, { token: capToken(B), json });

      const notFound = (r: Reply) => r.status === 404 && r.json?.error === "capture_not_found";
      const before = JSON.stringify(await capRows(p.captureId));
      const theirs: Array<[string, Reply]> = [
        ["GET transcript", await other("GET", "/transcript")],
        ["GET jobs", await other("GET", "/jobs")],
        ["POST trash", await other("POST", "/trash", {})],
        ["POST restore", await other("POST", "/restore", {})],
        ["DELETE", await other("DELETE", "")],
      ];
      record(
        first.status === 201 && theirs.every(([, r]) => notFound(r)) && JSON.stringify(await capRows(p.captureId)) === before,
        "captures 18a: another member's capture token gets 404 capture_not_found on the transcript, jobs, trash, restore and delete of someone else's capture, and the row is unchanged",
        theirs.map(([l, r]) => `${l}: ${r.status} ${r.json?.error ?? ""}`).join("; "),
      );
      const malformed = await http("GET", "/captures/not-a-uuid/transcript", { token: capToken(A) });
      const absent = await http("GET", `/captures/${randomUUID().toUpperCase()}/jobs`, { token: capToken(A) });
      const badZone = await http("GET", `/captures/${p.captureId}/transcript?tz=Not/AZone`, { token: capToken(A) });
      record(
        notFound(malformed) && notFound(absent) && badZone.status === 400 && badZone.json?.error === "invalid_time_zone",
        "captures 18b: a malformed captureId and one that is not there are the same 404 capture_not_found; a time zone Intl does not know is 400 invalid_time_zone",
        `${malformed.status}/${absent.status}/${badZone.status} ${badZone.json?.error ?? ""}`,
      );

      const transcript = await own("GET", "/transcript");
      const jobs = await own("GET", "/jobs");
      record(
        transcript.status === 200 && transcript.json?.lines === 2 && String(transcript.json?.text).includes(WORD) && String(transcript.json?.suggestedFileName).endsWith("transcript.txt") &&
          jobs.status === 200 && JSON.stringify(jobs.json?.jobs) === JSON.stringify([]),
        "captures 18c: the owner reads the transcript file (two lines, the suggested name) and the capture's jobs (none listed: no extract job since SAA-370 step 3, and embed_lines is never listed)",
        `${transcript.status} lines=${transcript.json?.lines}; jobs ${jobs.status} ${JSON.stringify(jobs.json)}`,
      );

      // The capture started 2026-10-10T10:00Z: in Kiritimati (UTC+14) that is
      // October 11, in Pago Pago (UTC-11) October 9. Written out by hand.
      const east = await own("GET", `/transcript?tz=${encodeURIComponent("Pacific/Kiritimati")}`);
      const west = await own("GET", `/transcript?tz=${encodeURIComponent("Pacific/Pago_Pago")}`);
      const headerOf = (r: Reply) => String(r.json?.text ?? "").split("\n")[1] ?? "";
      record(
        east.status === 200 && west.status === 200 &&
          headerOf(east).startsWith("October 11, 2026 · ") && String(east.json?.suggestedFileName).startsWith("2026-10-11 ") &&
          headerOf(west).startsWith("October 9, 2026 · ") && String(west.json?.suggestedFileName).startsWith("2026-10-09 ") &&
          headerOf(east) !== headerOf(west) && east.json?.suggestedFileName !== west.json?.suggestedFileName,
        "captures 18c2: ?tz= dates the file in that zone: Pacific/Kiritimati gives October 11 (2026-10-11 …), Pacific/Pago_Pago October 9 (2026-10-09 …), for the same capture",
        `east ${east.status} "${headerOf(east)}" ${east.json?.suggestedFileName}; west ${west.status} "${headerOf(west)}" ${west.json?.suggestedFileName}`,
      );

      const notTrashed = await own("DELETE", "");
      const stillThere = (await capRows(p.captureId)).length;
      const trash = await own("POST", "/trash", { trashedAt: "2026-10-11T12:00:00.000Z" });
      const whileTrashed = await own("GET", "/transcript");
      const trashedAt = await trashedAtOf(p.captureId);
      const restore = await own("POST", "/restore", {});
      const restoredAt = await trashedAtOf(p.captureId);
      record(
        notTrashed.status === 409 && notTrashed.json?.error === "capture_not_trashed" && stillThere === 1 &&
          trash.status === 200 && trashedAt instanceof Date && trashedAt.toISOString() === "2026-10-11T12:00:00.000Z" && notFound(whileTrashed) &&
          restore.status === 200 && restoredAt === null,
        "captures 18d: delete outside the trash is 409 capture_not_trashed; trash sets trashed_at to the time sent and hides the transcript; restore clears it",
        `delete ${notTrashed.status}, trash ${trash.status} at ${trashedAt instanceof Date ? trashedAt.toISOString() : trashedAt}, transcript while trashed ${whileTrashed.status}, restore ${restore.status} -> ${restoredAt}`,
      );

      await own("POST", "/trash", {});
      const del = await own("DELETE", "");
      const left = (await capRows(p.captureId)).length;
      const jobsLeft = (await pool.query(`select count(*)::int as n from jobs where recording_id = $1`, [rid])).rows[0].n;
      const again = await own("DELETE", "");
      record(
        del.status === 200 && left === 0 && jobsLeft === 0 && notFound(again),
        "captures 18e: from the trash, delete removes the recording and its jobs; a second delete is 404",
        `${del.status} rows=${left} jobs=${jobsLeft} again=${again.status}`,
      );
    }

    // ---- deletion reaches every table (SAA-243 item 4) ----------------------
    // 18f. "A deletes a recording, and a query across every table finds nothing
    // for it. Before the delete, the same query finds it." The tables are found,
    // not listed: every foreign key in pg_constraint that points at recordings, or
    // at a table found that way, so a table added later is covered without editing
    // this. Two captures of A's get rows in each through the code that writes them:
    // POST /captures with an identity answer (transcript, speakers, segments,
    // attendees, the embed_lines job), the calendar match's apply step (invitees).
    // Nothing writes moments any more (SAA-370 step 3), nor clips, shares or
    // windows here, so they are inserted here. One capture is
    // deleted as the recorder deletes it; the other is the control.
    {
      type Edge = { table: string; column: string; parent: string; parentColumn: string; onDelete: string; width: number };
      const ON_DELETE: Record<string, string> = { a: "no action", r: "restrict", c: "cascade", n: "set null", d: "set default" };
      const fks = (
        await pool.query(
          `select c.conrelid::regclass::text as table, a.attname as column, c.confrelid::regclass::text as parent,
                  pa.attname as parent_column, c.confdeltype as on_delete, array_length(c.conkey, 1) as width
           from pg_constraint c
           join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
           join pg_attribute pa on pa.attrelid = c.confrelid and pa.attnum = c.confkey[1]
           where c.contype = 'f' and c.connamespace = 'public'::regnamespace`,
        )
      ).rows.map((r): Edge => ({ table: r.table, column: r.column, parent: r.parent, parentColumn: r.parent_column, onDelete: ON_DELETE[r.on_delete] ?? r.on_delete, width: r.width }));
      const tables = ["recordings"];
      const edges: Edge[] = [];
      for (let grew = true; grew; ) {
        grew = false;
        for (const e of fks) {
          if (!tables.includes(e.parent) || edges.some((x) => x.table === e.table && x.column === e.column)) continue;
          edges.push(e);
          if (!tables.includes(e.table)) tables.push(e.table);
          grew = true;
        }
      }
      const edgeName = (e: Edge) => `${e.table}.${e.column} → ${e.parent} (${e.onDelete})`;
      process.stdout.write(`captures 18f: tables found: ${tables.join(", ")}\n`);
      for (const e of edges) process.stdout.write(`captures 18f:   ${edgeName(e)}\n`);
      const pkOf: Record<string, string> = {};
      for (const t of tables) {
        const pk = (await pool.query(`select a.attname from pg_constraint c join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any(c.conkey) where c.contype = 'p' and c.conrelid = $1::regclass`, [t])).rows;
        pkOf[t] = pk.length === 1 ? pk[0].attname : "";
      }
      record(
        edges.length > 0 && edges.every((e) => e.width === 1) && tables.every((t) => pkOf[t] !== ""),
        `captures 18f: ${edges.length} foreign keys into recordings (directly or through a table that has one) are found in pg_constraint, across ${tables.length - 1} tables, each a single column, each table with a one-column primary key`,
        `${edges.filter((e) => e.width !== 1).map(edgeName).join("; ")} ${tables.filter((t) => pkOf[t] === "").join(", ")}`,
      );
      // A column named for a recording or a capture that no foreign key found
      // here covers: rows a delete would leave behind without anything noticing.
      const named = (
        await pool.query(
          `select table_name as table, column_name as column from information_schema.columns
           where table_schema = 'public' and (column_name ilike '%recording_id%' or column_name ilike '%capture_id%')
           order by 1, 2`,
        )
      ).rows as Array<{ table: string; column: string }>;
      let covering = edges;
      if (CONTROL === "jobs-edge-dropped") {
        covering = edges.filter((e) => !(e.table === "jobs" && e.column === "recording_id"));
        process.stdout.write(`control: jobs-edge-dropped — the column check is given ${covering.length} of the ${edges.length} foreign keys found, without jobs.recording_id\n`);
      }
      const uncovered = named.filter((c) => !covering.some((e) => e.table.replace(/"/g, "") === c.table && e.column === c.column));
      process.stdout.write(`captures 18f: columns named recording_id or capture_id: ${named.map((c) => `${c.table}.${c.column}`).join(", ")}\n`);
      record(
        named.length > 0 && uncovered.length === 0,
        `captures 18f: every column in the public schema whose name contains recording_id or capture_id (${named.length}) is the source of a foreign key found above`,
        `not covered: ${uncovered.map((c) => `${c.table}.${c.column}`).join(", ")}`,
      );

      // The rows of `table` that belong to the recording $1: through any of its
      // foreign keys into a table that belongs to it, back to recordings.
      const where = (table: string, seen: string[]): string =>
        table === "recordings"
          ? `"id" = $1`
          : edges
              .filter((e) => e.table === table && e.parent !== table && !seen.includes(e.parent))
              .map((e) => `"${e.column}" in (select "${e.parentColumn}" from ${e.parent} where ${where(e.parent, [...seen, table])})`)
              .join(" or ");
      type Found = { byEdge: Record<string, number>; ids: Record<string, string[]>; embedded: number };
      const find = async (rid: string): Promise<Found> => {
        const byEdge: Record<string, number> = {};
        for (const e of edges) {
          const q = `select count(*)::int as n from ${e.table} where "${e.column}" in (select "${e.parentColumn}" from ${e.parent} where ${where(e.parent, [e.table])})`;
          byEdge[edgeName(e)] = (await pool.query(q, [rid])).rows[0].n;
        }
        const ids: Record<string, string[]> = {};
        for (const t of tables) {
          ids[t] = (await pool.query(`select "${pkOf[t]}"::text as id from ${t} where ${where(t, [])} order by 1`, [rid])).rows.map((r) => r.id);
        }
        const embedded = (await pool.query(`select count(*)::int as n from moments where recording_id = $1 and embedding is not null`, [rid])).rows[0].n;
        return { byEdge, ids, embedded };
      };
      const stillThere = async (ids: Record<string, string[]>): Promise<Record<string, number>> => {
        const left: Record<string, number> = {};
        for (const t of tables) left[t] = (await pool.query(`select count(*)::int as n from ${t} where "${pkOf[t]}"::text = any($1)`, [ids[t]])).rows[0].n;
        return left;
      };

      const fillCapture = async (label: string) => {
        const p = capPayload({ identity: { identity_version: 2, answered_at: "2026-10-10T10:05:00.000Z", self: { name: `Alice ${tag}` }, guests: [{ name: `Guest ${label} ${tag}` }], scope: "work" } });
        const posted = await capPost(A, p);
        const rid = posted.json?.recordingId as string;
        // Two stored moments, both embedded, as an extraction before SAA-370 step 3
        // left them, so the delete is shown to take moments (and their clips' links) with it.
        const run = randomUUID();
        await pool.query(`update recordings set metadata = metadata || jsonb_build_object('current_extraction_run', $2::text) where id = $1`, [rid, run]);
        const vec = new Array(1024).fill(1 / 32);
        await db.insert(schema.moments).values(
          [0, 1].map((i) => ({ accountId: acc, recordingId: rid, kind: "decision", title: `deletion${tag} ${label} point ${i}`, summary: `deletion${tag} ${label}`, startSec: i, endSec: i + 1, embedding: vec, embeddingModel: "voyage-4", metadata: { source: "extracted", extraction_run: run } })),
        );
        await applyCalendarMatch(db, acc, rid, p.stem, {
          event_id: `check-access-${tag}-${label}`,
          title: null,
          recurring_event_id: null,
          ical_uid: null,
          original_start_time: null,
          occurrence_key: null,
          occurrence_key_rule: null,
          invitees: [{ email: `invitee-${label}-${tag}@clipwise.test`, name: `Invitee ${label}`, response_status: "accepted" }],
          offset_ms: 0,
        });
        const [moment] = (await pool.query(`select id from moments where recording_id = $1 order by created_at limit 1`, [rid])).rows;
        const [clip] = await db.insert(schema.clips).values({ accountId: acc, recordingId: rid, momentId: moment?.id ?? null, title: `deletion${tag} clip ${label}`, startSec: 0, endSec: 1 }).returning({ id: schema.clips.id });
        await db.insert(schema.shares).values([
          { accountId: acc, recordingId: rid, token: `check-access-${tag}-${label}-recording` },
          { accountId: acc, clipId: clip.id, token: `check-access-${tag}-${label}-clip` },
        ]);
        // One transcript window (SAA-370 step 2), written directly as the embed_lines
        // job would, so the delete is shown to take windows with it.
        await pool.query(
          `insert into transcript_windows (account_id, recording_id, transcript_id, first_segment, last_segment, embedding, embedding_model, window_rule)
           select $1, $2, t.id, 0, 0, $3::vector, 'voyage-4', 'lines8-step4' from transcripts t where t.recording_id = $2 order by t.created_at limit 1`,
          [acc, rid, `[${new Array(1024).fill(1 / 32).join(",")}]`],
        );
        return { p, rid, status: posted.status };
      };
      const target = await fillCapture("target");
      const control = await fillCapture("control");
      const empty = (f: Found) => Object.entries(f.byEdge).filter(([, n]) => n === 0).map(([k]) => k);
      const counts = (f: Found) => Object.entries(f.byEdge).map(([k, n]) => `${k.split(" ")[0]}=${n}`).join(" ");

      const peopleCount = async () => (await pool.query(`select count(*)::int as n from people where account_id = $1`, [acc])).rows[0].n as number;
      const before = await find(target.rid);
      const controlBefore = await find(control.rid);
      const peopleBefore = await peopleCount();
      // The people each capture's rows point at: here, the one guest's.
      const peopleOf = async (rid: string): Promise<string[]> =>
        (await pool.query(
          `select person_id::text as id from attendees where recording_id = $1 and person_id is not null
           union select person_id::text from speakers where recording_id = $1 and person_id is not null
           union select person_id::text from invitees where recording_id = $1 and person_id is not null`,
          [rid],
        )).rows.map((r) => r.id as string);
      const targetPeople = await peopleOf(target.rid);
      const controlPeople = await peopleOf(control.rid);
      process.stdout.write(`captures 18f: before, the capture: ${counts(before)}; moments with an embedding ${before.embedded}\n`);
      process.stdout.write(`captures 18f: before, the control: ${counts(controlBefore)}; moments with an embedding ${controlBefore.embedded}\n`);
      record(
        target.status === 201 && empty(before).length === 0 && before.embedded > 0 && before.ids.recordings.length === 1,
        "captures 18f: before the delete, every foreign key found has at least one row for the capture, and its moments carry an embedding",
        `${target.status}; none through: ${empty(before).join("; ")}; embedded ${before.embedded}`,
      );
      record(
        control.status === 201 && empty(controlBefore).length === 0 && controlBefore.embedded > 0,
        "captures 18f: the control capture has the same: at least one row through every foreign key found, and moments with an embedding",
        `${control.status}; none through: ${empty(controlBefore).join("; ")}; embedded ${controlBefore.embedded}`,
      );

      const own = (method: string, suffix: string, json?: unknown) => http(method, `/captures/${target.p.captureId}${suffix}`, { token: capToken(A), json });
      const trash = await own("POST", "/trash", {});
      const del = await own("DELETE", "");
      record(trash.status === 200 && del.status === 200 && del.json?.deleted === true, "captures 18f: the owner trashes the capture and deletes it from the trash through the routes, as the recorder does", `trash ${trash.status}, delete ${del.status}`);

      const after = await find(target.rid);
      const left = await stillThere(before.ids);
      const leftover = Object.entries(left).filter(([, n]) => n > 0).map(([t, n]) => `${t}=${n}`);
      process.stdout.write(`captures 18f: after, rows found before that are still there: ${Object.entries(left).map(([t, n]) => `${t}=${n}`).join(" ")}\n`);
      record(
        leftover.length === 0 && Object.values(after.byEdge).every((n) => n === 0) && after.ids.recordings.length === 0,
        "captures 18f: after the delete, none of the rows found before is left in any table, every foreign key finds nothing for the capture, and the recordings row is gone",
        `left: ${leftover.join(" ")}; through: ${counts(after)}`,
      );
      const controlAfter = await find(control.rid);
      record(
        JSON.stringify(controlAfter) === JSON.stringify(controlBefore),
        "captures 18f: the control capture's rows are unchanged, table by table and row by row",
        `before ${counts(controlBefore)}; after ${counts(controlAfter)}`,
      );
      const peopleAfter = await peopleCount();
      const personLeft = async (ids: string[]) => (await pool.query(`select count(*)::int as n from people where id = any($1::uuid[])`, [ids])).rows[0].n as number;
      const targetLeft = await personLeft(targetPeople);
      const controlLeft = await personLeft(controlPeople);
      record(
        targetPeople.length === 1 && controlPeople.length === 1 && targetLeft === 0 && controlLeft === 1 && peopleAfter === peopleBefore - 1,
        "captures 18f: the person only the deleted capture pointed at is gone, the people count is down by that one, and the control capture's person is still there",
        `target people ${targetPeople.length}, left ${targetLeft}; control people ${controlPeople.length}, left ${controlLeft}; people ${peopleBefore} → ${peopleAfter}`,
      );

      // The control goes the same way, so nothing it holds reaches the checks below.
      const ctl = (method: string, suffix: string) => http(method, `/captures/${control.p.captureId}${suffix}`, { token: capToken(A), json: method === "POST" ? {} : undefined });
      await ctl("POST", "/trash");
      await ctl("DELETE", "");
    }

    // 18g. People after a delete (SAA-243 item 4): a person no row points at does
    // not exist, and nobody is shown a person they could not see before. Member A
    // stores private captures naming guests and deletes them as the recorder does;
    // member B asks through the three people routes (by id and the list with an
    // MCP token, /captures/people with a capture token).
    {
      const guestCapture = async (name: string, inviteeNames?: Array<{ email: string; name: string }>) => {
        const p = capPayload({
          identity: { identity_version: 2, answered_at: "2026-10-10T10:05:00.000Z", self: { name: `Alice ${tag}` }, guests: [{ name }], scope: "work" },
          extra: inviteeNames ? { inviteeNames } : {},
        });
        const posted = await capPost(A, p);
        const rid = posted.json?.recordingId as string;
        const pid = ((await pool.query(`select person_id from attendees where recording_id = $1 and not is_host and name = $2`, [rid, name])).rows[0]?.person_id ?? null) as string | null;
        return { captureId: p.captureId, status: posted.status, pid };
      };
      const remove = async (captureId: string): Promise<string> => {
        const t = await http("POST", `/captures/${captureId}/trash`, { token: capToken(A), json: {} });
        const d = await http("DELETE", `/captures/${captureId}`, { token: capToken(A) });
        return `trash ${t.status}, delete ${d.status}`;
      };
      const exists = async (id: string | null): Promise<boolean> => !!id && (await pool.query(`select 1 from people where id = $1`, [id])).rows.length === 1;
      const byId = async (who: Who, id: string): Promise<number> => (await http("GET", `/accounts/${acc}/people/${id}`, { token: who.token })).status;
      const listed = async (who: Who, id: string): Promise<boolean> =>
        ((await http("GET", `/accounts/${acc}/people`, { token: who.token })).json?.people ?? []).some((p: any) => p.id === id);
      const found = async (who: Who, q: string, id: string): Promise<boolean> =>
        ((await http("GET", `/captures/people?q=${encodeURIComponent(q)}`, { token: capToken(who) })).json?.people ?? []).some((p: any) => p.id === id);

      // A person on a shared call of A's, for the line after the deletes below.
      const keptName = `Keptshared ${tag}`;
      const [kept] = await db.insert(schema.people).values({ accountId: acc, email: null, name: keptName }).returning({ id: schema.people.id });
      const [sharedCall] = await db
        .insert(schema.recordings)
        .values({ accountId: acc, ownerMemberId: A.memberId, visibility: "shared", scope: "work", slug: `check-access-${tag}-18g-shared`, title: `18g ${tag} shared`, source: "check-access", sourceId: `${tag}-18g-shared`, startedAt: new Date("2026-10-10T09:00:00Z") })
        .returning({ id: schema.recordings.id });
      await db.insert(schema.attendees).values({ recordingId: sharedCall.id, personId: kept.id, name: keptName });
      const keptBefore = await byId(B, kept.id);

      // A guest with no address, only on the deleted capture.
      const goneName = `Goneguest ${tag}`;
      const gone = await guestCapture(goneName);
      const goneBefore = { byId: gone.pid ? await byId(B, gone.pid) : 0, listed: gone.pid ? await listed(B, gone.pid) : true, found: gone.pid ? await found(B, goneName, gone.pid) : true };
      record(
        gone.status === 201 && !!gone.pid && goneBefore.byId === 404 && !goneBefore.listed && !goneBefore.found,
        "captures 18g: control: A's private capture names a guest, whose person B gets 404 for and finds in neither the list nor /captures/people",
        `capture ${gone.status}; person ${!!gone.pid}; B ${JSON.stringify(goneBefore)}`,
      );
      const goneDel = await remove(gone.captureId);
      record(!(await exists(gone.pid)), "captures 18g: once A deletes that capture, the guest's person (no address, on nothing else) is gone", goneDel);
      const goneAfter = gone.pid ? { byId: await byId(B, gone.pid), listed: await listed(B, gone.pid), found: await found(B, goneName, gone.pid) } : null;
      record(
        !!goneAfter && goneAfter.byId === 404 && !goneAfter.listed && !goneAfter.found,
        "captures 18g: and B still gets 404 for that person, and finds them in neither the list nor /captures/people",
        JSON.stringify(goneAfter),
      );

      // A guest given an address through inviteeNames, only on the deleted capture.
      const addrName = `Addrguest ${tag}`;
      const addr = await guestCapture(addrName, [{ email: `addrguest-${tag}@clipwise.test`, name: addrName }]);
      const addrEmail = addr.pid ? ((await pool.query(`select email from people where id = $1`, [addr.pid])).rows[0]?.email ?? null) : null;
      record(addr.status === 201 && addrEmail === `addrguest-${tag}@clipwise.test`, "captures 18g: control: a guest named with an invitee's address gets a person with that address", `capture ${addr.status}; email ${addrEmail}`);
      const addrDel = await remove(addr.captureId);
      record(!(await exists(addr.pid)), "captures 18g: once A deletes that capture, the person with the address (on nothing else) is gone", addrDel);

      // A guest also named on A's second capture.
      const bothName = `Bothguest ${tag}`;
      const both1 = await guestCapture(bothName);
      const both2 = await guestCapture(bothName);
      record(both1.status === 201 && both2.status === 201 && !!both1.pid && both1.pid === both2.pid, "captures 18g: control: the same guest on two of A's captures is one person", `${both1.pid} / ${both2.pid}`);
      const bothDel = await remove(both1.captureId);
      const bothAfter = both1.pid ? { exists: await exists(both1.pid), a: await byId(A, both1.pid), b: await byId(B, both1.pid) } : null;
      record(
        !!bothAfter && bothAfter.exists && bothAfter.a === 200 && bothAfter.b === 404,
        "captures 18g: deleting one of the two keeps the person, still on the other: A gets 200, B 404",
        `${bothDel}; ${JSON.stringify(bothAfter)}`,
      );
      await remove(both2.captureId);

      // A person on a shared recording, after the unrelated deletes above.
      const keptAfter = await byId(B, kept.id);
      record(keptBefore === 200 && keptAfter === 200, "captures 18g: a person on a shared recording is 200 to B before and after the unrelated deletes", `${keptBefore} → ${keptAfter}`);

      // A bare person row, on no recording.
      const [bare] = await db.insert(schema.people).values({ accountId: acc, email: null, name: `Barerow ${tag}` }).returning({ id: schema.people.id });
      const bareA = await byId(A, bare.id);
      const bareB = await byId(B, bare.id);
      record(bareA === 404 && bareB === 404, "captures 18g: a person row no recording points at is 404 to A and to B", `A ${bareA}, B ${bareB}`);

      // Control for the 404s above: an id that names no person.
      const none = await byId(B, randomUUID());
      record(none === 404, "captures 18g: control: an id that names no person is 404 to B", `got ${none}`);
    }

    // ---- the recording-notice acknowledgement (SAA-227 part I) ---------------
    // 19. A capture's notice stamp is stored on the recording, and the member's
    // acknowledgement of that version is recorded once.
    {
      const acks = async (memberId: string) =>
        (await pool.query(`select notice_version, acknowledged_at from notice_acknowledgements where member_id = $1 order by notice_version`, [memberId])).rows as Array<{ notice_version: number; acknowledged_at: Date }>;
      const stampOf = async (captureId: string) => (await capRows(captureId))[0]?.metadata?.notice;
      const v1 = { version: 1, acknowledgedAt: "2026-10-07T21:18:52.000Z" };

      const pa = capPayload({ extra: { notice: v1 } });
      const ra = await capPost(A, pa);
      const afterA = await acks(A.memberId);
      record(
        ra.status === 201 && JSON.stringify(await stampOf(pa.captureId)) === JSON.stringify({ version: 1, acknowledged_at: v1.acknowledgedAt }) &&
          afterA.length === 1 && afterA[0].notice_version === 1 && afterA[0].acknowledged_at.toISOString() === v1.acknowledgedAt &&
          (await acks(B.memberId)).length === 0,
        "captures 19a: a stamped capture stores the stamp on the recording and one acknowledgement row for its member (none for anyone else)",
        `${ra.status} ${ra.json?.error ?? ""} stamp=${JSON.stringify(await stampOf(pa.captureId))} rows=${JSON.stringify(afterA)}`,
      );

      const pb = capPayload({ extra: { notice: { version: 1, acknowledgedAt: "2026-10-11T09:00:00.000Z" } } });
      const rb = await capPost(A, pb);
      const afterB = await acks(A.memberId);
      record(
        rb.status === 201 && afterB.length === 1 && afterB[0].acknowledged_at.toISOString() === v1.acknowledgedAt,
        "captures 19b: a second capture with the same version adds no row, and the first acknowledged_at stands",
        `${rb.status} rows=${JSON.stringify(afterB)}`,
      );

      const pc = capPayload({ extra: { notice: { version: 2, acknowledgedAt: "2026-10-11T10:00:00.000Z" } } });
      const rc = await capPost(A, pc);
      const afterC = await acks(A.memberId);
      record(
        rc.status === 201 && JSON.stringify(afterC.map((r) => r.notice_version)) === JSON.stringify([1, 2]),
        "captures 19c: a new notice version adds a second row; the first is kept",
        `${rc.status} versions=${afterC.map((r) => r.notice_version).join(",")}`,
      );

      const pd = capPayload();
      const rd = await capPost(A, pd);
      record(
        rd.status === 201 && (await stampOf(pd.captureId)) === null && (await acks(A.memberId)).length === 2,
        "captures 19d: a capture with no stamp is stored with none, and adds no acknowledgement",
        `${rd.status} stamp=${JSON.stringify(await stampOf(pd.captureId))} rows=${(await acks(A.memberId)).length}`,
      );

      // A repeat of 19d's capture now carrying a stamp of a version not yet recorded.
      const before = JSON.stringify([await capRows(pd.captureId), await acks(A.memberId)]);
      const re = await capPost(A, { ...pd, notice: { version: 3, acknowledgedAt: "2026-10-11T11:00:00.000Z" } });
      record(
        re.status === 200 && re.json?.created === false && JSON.stringify([await capRows(pd.captureId), await acks(A.memberId)]) === before,
        "captures 19e: a same-content repeat carrying a stamp writes nothing: the recording keeps no stamp and no acknowledgement row is added",
        `${re.status} unchanged=${JSON.stringify([await capRows(pd.captureId), await acks(A.memberId)]) === before}`,
      );

      const nBefore = await allRecordings();
      const malformed: Array<[string, unknown]> = [
        ["version 0", { version: 0, acknowledgedAt: v1.acknowledgedAt }],
        ["version as a string", { version: "1", acknowledgedAt: v1.acknowledgedAt }],
        ["acknowledgedAt not a time", { version: 1, acknowledgedAt: "yesterday" }],
        // zod 4 (SAA-266): RFC 3339 wants seconds wherever a time carries Z or an
        // offset, and an offset as +HH:MM. zod 3 took both of these.
        ["acknowledgedAt without seconds", { version: 1, acknowledgedAt: "2026-10-07T21:18Z" }],
        ["acknowledgedAt with a +HHMM offset", { version: 1, acknowledgedAt: "2026-10-07T21:18:52+0100" }],
        ["no acknowledgedAt", { version: 1 }],
        ["an extra key", { version: 1, acknowledgedAt: v1.acknowledgedAt, text: "the notice" }],
      ];
      const results: string[] = [];
      for (const [label, notice] of malformed) {
        const p = capPayload({ extra: { notice } });
        const r = await capPost(A, p);
        results.push(`${r.status === 400 && r.json?.error === "invalid_request" && (await capRows(p.captureId)).length === 0 ? "ok" : "BAD"} ${label}: ${r.status}`);
      }
      record(
        results.every((l) => l.startsWith("ok")) && (await allRecordings()) === nBefore && (await acks(A.memberId)).length === 2,
        "captures 19f: a malformed stamp (version 0, a string version, a bad time, a time without seconds, a +HHMM offset, no time, an extra key) is 400 invalid_request, and nothing is written",
        results.filter((l) => l.startsWith("BAD")).join("; "),
      );
    }

    // ---- search dates (SAA-266) ---------------------------------------------
    // dateFrom and dateTo are UTC times to the second: zod 4 refuses one without
    // seconds, which zod 3 took. A +HHMM offset is refused too.
    {
      const forms: Array<[string, boolean]> = [
        ["2026-11-01T00:00:00Z", true],
        ["2026-11-01T00:00:00.000Z", true],
        ["2026-11-01T00:00Z", false],
        ["2026-11-01T00:00:00+0100", false],
      ];
      const got = forms.flatMap(([v, want]) =>
        (["dateFrom", "dateTo"] as const).map((k) => {
          const ok = searchMomentsQuerySchema.safeParse({ [k]: v }).success;
          return `${ok === want ? "ok" : "BAD"} ${k}=${v}: ${ok ? "taken" : "refused"}`;
        }),
      );
      record(
        got.every((l) => l.startsWith("ok")),
        "search dates: dateFrom and dateTo take a Z time with seconds (with or without a fraction) and refuse one without seconds or with a +HHMM offset",
        got.filter((l) => l.startsWith("BAD")).join("; "),
      );
    }

    // ---- people ------------------------------------------------------------
    const peopleB = await http("GET", `/accounts/${acc}/people`, { token: B.token });
    const emailsB = (peopleB.json?.people ?? []).map((p: any) => p.email);
    const peopleA = await http("GET", `/accounts/${acc}/people`, { token: A.token });
    const emailsA = (peopleA.json?.people ?? []).map((p: any) => p.email);
    record(!emailsB.includes(people.hidden.email) && emailsB.includes(people.shared.email) && !emailsB.includes(people.free.email), "people: someone seen only on another member's private call is not listed, nor is a person on no call; people on shared calls are", `${emailsB.filter((e: string | null) => (e ?? "").endsWith(`-${tag}@clipwise.test`)).length} listed`); // e ?? "": people made at ingest have no address (SAA-260 step 2)
    record(emailsA.includes(people.hidden.email), "people: the owner of that call does see them");
    record((await http("GET", `/accounts/${acc}/people/${people.hidden.id}`, { token: B.token })).status === 404, "people by id: the hidden person is 404");

    // SAA-243 item 1. The other side of the line above, the fields the people
    // routes answer with, and a hidden person's id sent to the attendee POST.
    {
      const sharedB = await http("GET", `/accounts/${acc}/people/${people.shared.id}`, { token: B.token });
      record(
        sharedB.status === 200 && sharedB.json?.person?.id === people.shared.id && sharedB.json?.person?.email === people.shared.email,
        "people by id: a person on a shared call is readable by another member",
        `${sharedB.status}`,
      );

      // Exactly id, name and email: no created_at (when someone first had them on a
      // call), updated_at or avatar_url, in either spelling.
      const notAllowed = ["created_at", "createdAt", "updated_at", "updatedAt", "avatar_url", "avatarUrl"];
      const onlyThree = (p: any) => !!p && sameSet(Object.keys(p), ["id", "name", "email"]) && notAllowed.every((k) => !(k in p));
      const listed = (peopleB.json?.people ?? []) as any[];
      const listedA = (peopleA.json?.people ?? []) as any[];
      const extra = [...listed, ...listedA, sharedB.json?.person].filter((p) => !onlyThree(p)).map((p) => Object.keys(p ?? {}).join(","));
      record(
        listed.length > 0 && listedA.length > 0 && extra.length === 0,
        "people: the list and by-id routes return id, name and email only, never created_at, updated_at or avatar_url",
        extra.length ? `other keys: ${[...new Set(extra)].join(" | ")}` : `${listed.length + listedA.length + 1} checked`,
      );

      // The route is gone (SAA-243 item 1): nothing called it, and it stored any
      // personId unchecked, which made that person visible to the caller.
      const hiddenOnB1 = async () =>
        (await pool.query(`select count(*)::int as n from attendees where recording_id = $1 and person_id = $2`, [rec.b1.id, people.hidden.id])).rows[0].n as number;
      const post = await http("POST", `/accounts/${acc}/recordings/${rec.b1.id}/attendees`, { token: capToken(B), json: { name: "Probe", personId: people.hidden.id } });
      const written = await hiddenOnB1();
      const after = await http("GET", `/accounts/${acc}/people/${people.hidden.id}`, { token: B.token });
      record(
        post.status === 401 && written === 0 && after.status === 404,
        "attendees: member B's capture token cannot store a hidden person's id on B's own call, and B still gets 404 for that person",
        `POST ${post.status} (expected 401: the route no longer exists); rows written ${written}; GET people/:hidden ${after.status}`,
      );
      // So that, on code that still has the route, the lines further down see the
      // fixtures they expect.
      await pool.query(`delete from attendees where recording_id = $1 and person_id = $2`, [rec.b1.id, people.hidden.id]);
    }

    // ---- the recording notice, reported at once (Gate 1, the member notice) ----
    // POST /captures/notice: the Mac reports "I understand" as soon as it is
    // signed in, so the acknowledgement is on record before any capture carries
    // it (captures stay the fallback). The generic loops cover it once it is
    // classified; the lines here are stated again so code without it fails them.
    {
      const ackRows = async (who: Who) =>
        (await pool.query(`select notice_version, acknowledged_at from notice_acknowledgements where member_id = $1 order by notice_version`, [who.memberId])).rows as Array<{ notice_version: number; acknowledged_at: Date }>;
      const none = await http("POST", "/captures/notice", { json: { version: 1, acknowledgedAt: "2026-11-09T10:00:00.000Z" } });
      const junk = await http("POST", "/captures/notice", { token: "junk.junk.junk", json: { version: 1, acknowledgedAt: "2026-11-09T10:00:00.000Z" } });
      const mcp = await http("POST", "/captures/notice", { token: A.token, json: { version: 1, acknowledgedAt: "2026-11-09T10:00:00.000Z" } });
      record(
        none.status === 401 && junk.status === 401 && mcp.status === 403 && mcp.json?.error === "insufficient_scope",
        "notice: POST /captures/notice gives no token and a junk token 401, and an MCP token 403 insufficient_scope",
        `got ${none.status} / ${junk.status} / ${mcp.status} ${mcp.json?.error ?? ""}`,
      );
      // Version 900: a fixture version no capture of this run carries, so the
      // rows below are this block's alone.
      const beforeA = (await ackRows(A)).filter((r) => r.notice_version === 900).length;
      const first = await http("POST", "/captures/notice", { token: capToken(A), json: { version: 900, acknowledgedAt: "2026-11-09T10:00:00.000Z" } });
      const afterFirst = (await ackRows(A)).filter((r) => r.notice_version === 900);
      record(
        beforeA === 0 && first.status === 200 && first.json?.recorded === true && first.json?.version === 900 && afterFirst.length === 1
          && afterFirst[0].acknowledged_at.toISOString() === "2026-11-09T10:00:00.000Z",
        "notice: a capture token records the caller's acknowledgement at once (200, recorded true), with the time the Mac sent",
        `status ${first.status} ${JSON.stringify(first.json)}; rows ${JSON.stringify(afterFirst)}`,
      );
      const again = await http("POST", "/captures/notice", { token: capToken(A), json: { version: 900, acknowledgedAt: "2026-11-09T12:00:00.000Z" } });
      const afterAgain = (await ackRows(A)).filter((r) => r.notice_version === 900);
      record(
        again.status === 200 && again.json?.recorded === false && afterAgain.length === 1 && afterAgain[0].acknowledged_at.toISOString() === "2026-11-09T10:00:00.000Z",
        "notice: the same version again is 200 recorded false, and the first acknowledged_at stands",
        `status ${again.status} ${JSON.stringify(again.json)}; rows ${JSON.stringify(afterAgain)}`,
      );
      const bRows = (await ackRows(B)).filter((r) => r.notice_version === 900).length;
      record(bRows === 0, "notice: it is recorded for the token's member only, never another member", `B has ${bRows} row(s) at version 900`);
      const bad = [
        await http("POST", "/captures/notice", { token: capToken(A), json: {} }),
        await http("POST", "/captures/notice", { token: capToken(A), json: { version: 0, acknowledgedAt: "2026-11-09T10:00:00.000Z" } }),
        await http("POST", "/captures/notice", { token: capToken(A), json: { version: 901, acknowledgedAt: "yesterday" } }),
        await http("POST", "/captures/notice", { token: capToken(A), json: { version: 901, acknowledgedAt: "2026-11-09T10:00:00.000Z", memberId: B.memberId } }),
      ];
      const v901 = (await ackRows(A)).filter((r) => r.notice_version === 901).length + (await ackRows(B)).filter((r) => r.notice_version === 901).length;
      record(
        bad.every((r) => r.status === 400) && v901 === 0,
        "notice: an empty body, version 0, a time that is not a timestamp, and any extra field are 400, and nothing is written",
        `${bad.map((r) => r.status).join(" / ")}; rows at 901: ${v901}`,
      );
      await pool.query(`delete from notice_acknowledgements where member_id = $1 and notice_version = 900`, [A.memberId]);
    }

    // ---- who accepted the notice, for an admin (Gate 1, item 2) --------------
    // GET /captures/members/notice: an admin's capture token, their own account
    // only. Each member's latest version on record and when; nothing else.
    {
      const LIST = "/captures/members/notice";
      const none = await http("GET", LIST);
      const junk = await http("GET", LIST, { token: "junk.junk.junk" });
      const mcp = await http("GET", LIST, { token: C.token });
      record(
        none.status === 401 && junk.status === 401 && mcp.status === 403 && mcp.json?.error === "insufficient_scope",
        "team notice: GET /captures/members/notice gives no token and a junk token 401, and an admin's MCP token 403 insufficient_scope",
        `got ${none.status} / ${junk.status} / ${mcp.status} ${mcp.json?.error ?? ""}`,
      );
      const asMember = await http("GET", LIST, { token: capToken(A) });
      record(
        asMember.status === 403 && asMember.json?.error === "admin_only" && !JSON.stringify(asMember.json ?? {}).includes("@"),
        "team notice: a member's capture token is 403 admin_only, with no member in the reply",
        `got ${asMember.status} ${JSON.stringify(asMember.json)}`,
      );
      // A's two versions on record (the later one counts), B none at these versions,
      // and a second account with its own member and acknowledgement.
      await db.insert(schema.noticeAcknowledgements).values([
        { memberId: A.memberId, noticeVersion: 950, acknowledgedAt: new Date("2026-11-09T09:00:00.000Z") },
        { memberId: A.memberId, noticeVersion: 951, acknowledgedAt: new Date("2026-11-09T10:30:00.000Z") },
      ]);
      const [otherAccount] = await db.insert(schema.accounts).values({ name: `Other ${tag}`, slug: `check-access-other-${tag}` }).returning();
      const otherEmail = `outsider-${tag}@clipwise.test`;
      const [outsider] = await db.insert(schema.accountMembers).values({ accountId: otherAccount.id, email: otherEmail, role: "member", displayName: `Outsider ${tag}`, joinedAt: new Date() }).returning();
      await db.insert(schema.noticeAcknowledgements).values({ memberId: outsider.id, noticeVersion: 951, acknowledgedAt: new Date("2026-11-09T11:00:00.000Z") });
      try {
        const asAdmin = await http("GET", LIST, { token: capToken(C) });
        const list = (asAdmin.json?.members ?? []) as Array<Record<string, unknown>>;
        const byEmail = (e: string) => list.find((m) => m.email === e);
        const a = byEmail(A.email);
        const b = byEmail(B.email);
        const c = byEmail(C.email);
        record(
          asAdmin.status === 200 && !!a && !!b && !!c && a.name === "Check alice" && a.role === "member" && c.role === "admin"
            && list.every((m) => sameSet(Object.keys(m), ["name", "email", "role", "latestVersion", "acceptedAt"])),
          "team notice: an admin sees each member's name, email and role, and nothing else per member",
          `got ${asAdmin.status} ${JSON.stringify(list.slice(0, 3))}`,
        );
        record(
          a?.latestVersion === 951 && a?.acceptedAt === "2026-11-09T10:30:00.000Z",
          "team notice: a member's latest version on record and when they accepted it",
          JSON.stringify(a),
        );
        // Every listed member's latest version is the database's own answer.
        const truth = (await pool.query(
          `select m.email, max(n.notice_version) v from account_members m left join notice_acknowledgements n on n.member_id = m.id
            where m.account_id = $1 and m.removed_at is null group by m.email`,
          [acc],
        )).rows as Array<{ email: string; v: number | null }>;
        const agrees = truth.length === list.length && truth.every((t) => byEmail(t.email)?.latestVersion === (t.v ?? null));
        record(agrees, "team notice: every active member of the account is listed once, with the latest version on record (null for none)", `db ${truth.length} members, listed ${list.length}`);
        record(
          !list.some((m) => m.email === otherEmail) && !JSON.stringify(asAdmin.json ?? {}).includes(`Outsider ${tag}`),
          "team notice: another account's members never appear",
          `listed: ${list.map((m) => m.email).join(", ")}`,
        );
      } finally {
        await pool.query(`delete from notice_acknowledgements where member_id = $1 and notice_version in (950, 951)`, [A.memberId]);
        await db.delete(schema.accounts).where(eq(schema.accounts.id, otherAccount.id));
      }
    }

    // ---- the recorder's people questions (SAA-260 step 1) ------------------
    // GET /captures/me and GET /captures/people, with capture tokens. The
    // generic loops above and below cover them once they are classified; the
    // token lines here are stated again so code without the routes fails them.
    // Fixture recordings carry no moments and are not titled with WORD, so the
    // search and list assertions elsewhere do not see them.
    {
      const capOf = (who: Who): string => capToken(who);
      const seenOn = async (
        key: string,
        o: { owner: Who; visibility: "private" | "shared"; at: string; trashed?: boolean; attendee?: { id: string }; invitee?: { id: string } },
      ): Promise<void> => {
        const [r] = await db
          .insert(schema.recordings)
          .values({
            accountId: acc,
            ownerMemberId: o.owner.memberId,
            visibility: o.visibility,
            scope: "work",
            trashedAt: o.trashed ? new Date() : null,
            slug: `check-access-${tag}-seen-${key}`,
            title: `seen ${tag} ${key}`,
            source: "check-access",
            sourceId: `${tag}-seen-${key}`,
            startedAt: new Date(o.at),
          })
          .returning({ id: schema.recordings.id });
        if (o.attendee) await db.insert(schema.attendees).values({ recordingId: r.id, personId: o.attendee.id, name: "Guest" });
        if (o.invitee) await db.insert(schema.invitees).values({ recordingId: r.id, personId: o.invitee.id, email: `inv-${key}-${tag}@clipwise.test`, name: "Guest" });
      };
      // Fixture people have no email, as people made from a typed name will
      // (cleanup removes them by the tag in their name).
      const person = async (name: string) =>
        (await db.insert(schema.people).values({ accountId: acc, email: null, name }).returning({ id: schema.people.id, name: schema.people.name }))[0];
      const search = async (who: Who, q?: string) =>
        http("GET", `/captures/people${q === undefined ? "" : `?q=${encodeURIComponent(q)}`}`, { token: capOf(who) });
      const names = (r: Reply): string[] => (r.json?.people ?? []).map((p: any) => p.name);
      const ids = (r: Reply): string[] => (r.json?.people ?? []).map((p: any) => p.id);

      // -- who may call them --
      for (const path of ["/captures/me", "/captures/people"]) {
        const none = await http("GET", path);
        const junk = await http("GET", path, { token: "junk.junk.junk" });
        const mcp = await http("GET", path, { token: A.token });
        record(
          none.status === 401 && junk.status === 401 && mcp.status === 403 && mcp.json?.error === "insufficient_scope",
          `capture people: GET ${path} gives no token and a junk token 401, and an MCP token 403 insufficient_scope`,
          `got ${none.status} / ${junk.status} / ${mcp.status} ${mcp.json?.error ?? ""}`,
        );
      }

      // -- GET /captures/me --
      const meA = await http("GET", "/captures/me", { token: capOf(A) });
      const meC = await http("GET", "/captures/me", { token: capOf(C) });
      // The role is the caller's own (Gate 1): how the Mac knows to offer an
      // admin the team's notice list.
      record(
        meA.status === 200 && meA.json?.displayName === "Check alice" && meA.json?.role === "member" && sameSet(Object.keys(meA.json ?? {}), ["displayName", "role"])
          && meC.status === 200 && meC.json?.role === "admin",
        "capture me: the caller's own display name and role, and nothing else",
        `got ${meA.status} ${JSON.stringify(meA.json)}; admin ${meC.status} ${JSON.stringify(meC.json)}`,
      );
      const setBName = (v: string | null) =>
        db.update(schema.accountMembers).set({ displayName: v }).where(eq(schema.accountMembers.id, B.memberId));
      await setBName(null);
      const meNull = await http("GET", "/captures/me", { token: capOf(B) });
      await setBName("   ");
      const meBlank = await http("GET", "/captures/me", { token: capOf(B) });
      await setBName(`bob-${tag}@clipwise.test`);
      const meAt = await http("GET", "/captures/me", { token: capOf(B) });
      await setBName("Check bob");
      record(
        meNull.status === 200 && meNull.json?.displayName === null && meBlank.json?.displayName === null && meAt.json?.displayName === null,
        "capture me: a null, blank or address-shaped display name is null",
        `null → ${JSON.stringify(meNull.json)}, blank → ${JSON.stringify(meBlank.json)}, address → ${JSON.stringify(meAt.json)}`,
      );
      // SAA-243 item 1: B's answer never holds A's name. Distinct names, set for
      // this line only, then put back.
      {
        const nameA = `Alicename ${tag}`;
        const nameB = `Bobname ${tag}`;
        const setName = (who: Who, v: string) => db.update(schema.accountMembers).set({ displayName: v }).where(eq(schema.accountMembers.id, who.memberId));
        await setName(A, nameA);
        await setName(B, nameB);
        const meB = await http("GET", "/captures/me", { token: capOf(B) });
        const meA2 = await http("GET", "/captures/me", { token: capOf(A) });
        await setName(A, "Check alice");
        await setName(B, "Check bob");
        const textB = JSON.stringify(meB.json ?? null);
        record(
          meB.status === 200 && meB.json?.displayName === nameB && !textB.includes(nameA) && !textB.includes("Alicename") && meA2.json?.displayName === nameA,
          "capture me: member B's answer is B's own name and never holds member A's (A, the control, gets A's)",
          `B ${meB.status} ${textB}; A ${JSON.stringify(meA2.json ?? null)}`,
        );
      }

      // -- visibility --
      const hiddenNew = await person(`Hidnew ${tag}`);
      const newest = await person(`Newest ${tag}`);
      await seenOn("hidnew", { owner: A, visibility: "private", at: "2099-06-01T00:00:00Z", attendee: hiddenNew });
      await seenOn("newest", { owner: A, visibility: "shared", at: "2099-01-01T00:00:00Z", attendee: newest });
      const hidB = await search(B, `Hidden ${tag}`);
      const hidA = await search(A, `Hidden ${tag}`);
      record(
        hidB.status === 200 && names(hidB).length === 0 && names(hidA).includes(`Hidden ${tag}`),
        "capture people: someone seen only on another member's private call is not found by name; the call's owner finds them",
        `B ${hidB.status} ${JSON.stringify(names(hidB))}; A ${JSON.stringify(names(hidA))}`,
      );
      const emptyB = await search(B);
      const emptyA = await search(A);
      record(
        emptyB.status === 200 && ids(emptyB)[0] === newest.id && !ids(emptyB).includes(hiddenNew.id) && ids(emptyA)[0] === hiddenNew.id,
        "capture people: no q is the most recently seen first; another member's private call, newer still, neither shows its person nor moves anyone up",
        `B first ${JSON.stringify(names(emptyB).slice(0, 2))}, hidden listed ${ids(emptyB).includes(hiddenNew.id)}; A first ${JSON.stringify(names(emptyA).slice(0, 2))}`,
      );

      // -- order: most recently seen first, through attendees or invitees --
      const oA = await person(`Order${tag} A`);
      const oB = await person(`Order${tag} B`);
      const oC = await person(`Order${tag} C`);
      await person(`Order${tag} D`); // on no call
      // Seen in the reverse of name order, so a list sorted by name fails this.
      await seenOn("o-a", { owner: A, visibility: "shared", at: "2026-01-01T00:00:00Z", attendee: oA });
      await seenOn("o-b", { owner: A, visibility: "shared", at: "2026-01-02T00:00:00Z", invitee: oB });
      await seenOn("o-c", { owner: A, visibility: "shared", at: "2026-01-03T00:00:00Z", attendee: oC });
      const order = await search(B, `Order${tag}`);
      record(
        JSON.stringify(names(order)) === JSON.stringify([`Order${tag} C`, `Order${tag} B`, `Order${tag} A`]),
        "capture people: most recently seen first (an invitee row counts); a person on no call is not listed",
        JSON.stringify(names(order)),
      );

      // -- order counts only the caller's visible recordings --
      // A: on a shared call 02-01 and on A's private call 02-03. B: a shared call 02-02.
      const vA = await person(`Vis${tag} A`);
      const vB = await person(`Vis${tag} B`);
      await seenOn("v-a-shared", { owner: A, visibility: "shared", at: "2026-02-01T00:00:00Z", attendee: vA });
      await seenOn("v-a-private", { owner: A, visibility: "private", at: "2026-02-03T00:00:00Z", attendee: vA });
      await seenOn("v-b", { owner: A, visibility: "shared", at: "2026-02-02T00:00:00Z", attendee: vB });
      const visB = await search(B, `Vis${tag}`);
      const visA = await search(A, `Vis${tag}`);
      record(
        JSON.stringify(names(visB)) === JSON.stringify([`Vis${tag} B`, `Vis${tag} A`]) &&
          JSON.stringify(names(visA)) === JSON.stringify([`Vis${tag} A`, `Vis${tag} B`]),
        "capture people: a private call counts as seen only for its owner (member B gets B, A; the owner gets A, B)",
        `B ${JSON.stringify(names(visB))}; A ${JSON.stringify(names(visA))}`,
      );

      // -- a trashed call does not count as seen --
      const tA = await person(`Trash${tag} A`);
      const tB = await person(`Trash${tag} B`);
      await seenOn("t-a", { owner: A, visibility: "shared", at: "2099-12-01T00:00:00Z", trashed: true, attendee: tA });
      await seenOn("t-b", { owner: A, visibility: "shared", at: "2026-03-01T00:00:00Z", attendee: tB });
      const trash = await search(B, `Trash${tag}`);
      record(
        JSON.stringify(names(trash)) === JSON.stringify([`Trash${tag} B`, `Trash${tag} A`]),
        "capture people: a call in the trash does not count as seen",
        JSON.stringify(names(trash)),
      );

      // -- at most 10 --
      for (let i = 0; i < 12; i++) {
        await seenOn(`cap-${i}`, { owner: A, visibility: "shared", at: "2026-04-01T00:00:00Z", attendee: await person(`Cap${tag} ${String(i).padStart(2, "0")}`) });
      }
      const cap = await search(B, `Cap${tag}`);
      record(names(cap).length === 10, "capture people: at most 10", `${names(cap).length} returned`);

      // -- matching: case and spacing ignored; %, _ match only themselves --
      const spaced = await search(B, `order${tag}    c`);
      record(
        JSON.stringify(names(spaced)) === JSON.stringify([`Order${tag} C`]),
        "capture people: q ignores case and runs of spaces",
        JSON.stringify(names(spaced)),
      );
      // On a shared call each, so B may see all four and only the matching rule decides.
      for (const [key, name] of [["pct-1", `Pct${tag} 100% real`], ["pct-2", `Pct${tag} 100x real`], ["und-1", `Und${tag} a_b`], ["und-2", `Und${tag} axb`]]) {
        await seenOn(key, { owner: A, visibility: "shared", at: "2026-04-02T00:00:00Z", attendee: await person(name) });
      }
      const pct = await search(B, `Pct${tag} 100%`);
      const und = await search(B, `Und${tag} a_b`);
      record(
        JSON.stringify(names(pct)) === JSON.stringify([`Pct${tag} 100% real`]) && JSON.stringify(names(und)) === JSON.stringify([`Und${tag} a_b`]),
        "capture people: % and _ in q match only themselves",
        `% → ${JSON.stringify(names(pct))}; _ → ${JSON.stringify(names(und))}`,
      );

      // -- what comes back --
      // On a shared call, so only the @ rule keeps it out.
      await seenOn("at", { owner: A, visibility: "shared", at: "2026-04-03T00:00:00Z", attendee: await person(`At${tag} someone@clipwise.test`) });
      const at = await search(B, `At${tag}`);
      const all = [order, visB, emptyB, cap, at];
      record(
        names(at).length === 0 && all.every((r) => sameSet(Object.keys(r.json ?? {}), ["people"]) && (r.json?.people ?? []).every((p: any) => sameSet(Object.keys(p), ["id", "name"]))) && all.every((r) => !JSON.stringify(r.json).includes("@")),
        "capture people: id and name only, never an @ (a person whose name holds one is not listed)",
        `@-named listed ${names(at).length}; keys ${JSON.stringify((order.json?.people ?? [])[0] ? Object.keys(order.json.people[0]) : [])}`,
      );
      const extra = await http("GET", `/captures/people?q=x&email=y`, { token: capOf(B) });
      record(extra.status === 400, "capture people: a query parameter other than q is 400", `got ${extra.status}`);

      // -- SAA-260 step 2: the stored name compared NFC --
      const nfcDecomposed: string = `Nfc${tag} Jose\u0301`, nfcComposed: string = `Nfc${tag} Jos\u00e9`;
      record(nfcDecomposed !== nfcComposed, "capture people: guard: the decomposed and composed raw strings differ", `${nfcDecomposed.length} / ${nfcComposed.length}`);
      const nfcPerson = await person(nfcDecomposed);
      await seenOn("nfc", { owner: A, visibility: "shared", at: "2026-04-04T00:00:00Z", attendee: nfcPerson });
      const nfc = await search(B, nfcComposed);
      record(
        ids(nfc).includes(nfcPerson.id),
        "capture people: a name stored decomposed is found by the same name typed composed (NFC)",
        JSON.stringify(ids(nfc)),
      );

      // -- SAA-260 step 2: a person made at ingest on a private call --
      const ingestName = `Ingest${tag} Private`;
      const made = await capPost(A, capPayload({ identity: { identity_version: 2, answered_at: "2026-10-31T10:05:00.000Z", self: { name: `Alice ${tag}` }, guests: [{ name: ingestName }], scope: "work" } }));
      const ingB = await search(B, ingestName);
      const ingA = await search(A, ingestName);
      record(
        made.status === 201 && names(ingB).length === 0 && names(ingA).includes(ingestName),
        "capture people: a person made at ingest on member A's private call is not found by member B; A finds them (control)",
        `capture ${made.status}; B ${JSON.stringify(names(ingB))}; A ${JSON.stringify(names(ingA))}`,
      );
    }

    // ---- account in the URL is not trusted ---------------------------------
    record((await http("GET", `/accounts/${randomUUID()}/moments?q=${WORD}`, { token: A.token })).status === 404, "a URL naming a different account is 404");
    const me = await http("GET", "/accounts/me", { token: C.token });
    record(me.json?.member?.role === "admin" && me.json?.account?.id === acc, "/accounts/me: the caller's own account and role");

    // ---- calendar connect: a session, not a token ---------------------------
    // Any member connects their own calendar from a signed-in browser (SAA-227
    // decision 9); check-auth signs in and connects. A bearer token, a member's
    // or an admin's, gets no further than the session guard.
    const connectB = await http("GET", `/oauth/google/connect?account_id=${acc}`, { token: B.token });
    const connectC = await http("GET", `/oauth/google/connect?account_id=${acc}`, { token: C.token });
    record(connectB.status === 401 && connectC.status === 401, "calendar connect: a bearer token is refused (401), a member's and an admin's alike; it takes a signed-in session", `${connectB.status}/${connectC.status}`);

    // ---- calendar lookup: the owner's own connection only ---------------------
    // A connects, C connects, B does not. Each lookup returns that member's own
    // row; B's returns none, never A's or C's (SAA-227 decision 8). The tokens
    // are placeholders, encrypted with a key made for this run, and unexpired, so
    // nothing reaches Google.
    process.env.CALENDAR_TOKEN_ENCRYPTION_KEY ??= randomBytes(32).toString("base64");
    const connectionFor = async (who: Who): Promise<string> => {
      const [row] = await db
        .insert(schema.calendarConnections)
        .values({
          accountId: acc,
          memberId: who.memberId,
          calendarEmail: who.email,
          accessToken: encrypt(`check-access-${tag}-access`),
          refreshToken: encrypt(`check-access-${tag}-refresh`),
          tokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
          scope: "https://www.googleapis.com/auth/calendar.events.readonly https://www.googleapis.com/auth/calendar.calendarlist.readonly",
          searchedCalendarIds: [who.email],
        })
        .returning({ id: schema.calendarConnections.id });
      return row.id;
    };
    const connA = await connectionFor(A);
    const connC = await connectionFor(C);
    const lookup = async (who: Who) => {
      const r = await resolveCalendarConnection(who.memberId);
      return "reason" in r ? r.reason : r.connection.id;
    };
    const [gotA, gotB, gotC] = [await lookup(A), await lookup(B), await lookup(C)];
    record(gotA === connA && gotC === connC, "calendar lookup: each owner gets their own connection (the control)", `A ${gotA === connA ? "own" : gotA}, C ${gotC === connC ? "own" : gotC}`);
    record(gotB === "not_connected", "calendar lookup: an owner with no connection gets none, never another member's", `B got ${gotB === connA ? "A's" : gotB === connC ? "C's" : gotB}`);

    // ---- the MCP endpoint ---------------------------------------------------
    let rpcId = 0;
    const rpc = async (token: string | undefined, method: string, params?: unknown) => {
      const res = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
      });
      const text = await res.text();
      let json: any = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
      return { status: res.status, json, headers: res.headers };
    };
    const call = async (who: Who, name: string, args: Record<string, unknown>) => {
      const r = await rpc(who.token, "tools/call", { name, arguments: args });
      const result = r.json?.result;
      return { status: r.status, isError: result?.isError === true, text: String(result?.content?.[0]?.text ?? "") };
    };

    // What Claude does first: ask with no token, read the 401, follow it.
    const first = await rpc(undefined, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "check", version: "1" } });
    const challenge = first.headers.get("www-authenticate") ?? "";
    const metadataUrl = /resource_metadata="([^"]+)"/.exec(challenge)?.[1] ?? "";
    record(first.status === 401 && metadataUrl === `${cfg.baseURL}/.well-known/oauth-protected-resource`, "mcp: with no token /mcp answers 401 and points at the protected-resource metadata", `${first.status} ${challenge}`);
    const prm = await http("GET", new URL(metadataUrl || "/x", cfg.baseURL).pathname);
    record(prm.status === 200 && prm.json?.resource === cfg.mcpResource && prm.json?.authorization_servers?.[0] === `${cfg.baseURL}/api/auth`, "discovery: that document names this MCP URL exactly and the issuer first", JSON.stringify(prm.json));
    const prm2 = await http("GET", "/.well-known/oauth-protected-resource/mcp");
    record(JSON.stringify(prm2.json) === JSON.stringify(prm.json), "discovery: the path-inserted location serves the same document");
    const asAlias = await http("GET", "/.well-known/oauth-authorization-server/api/auth");
    const asNative = await http("GET", "/api/auth/.well-known/oauth-authorization-server");
    record(
      asAlias.status === 200 && asAlias.json?.issuer === `${cfg.baseURL}/api/auth` && JSON.stringify(asAlias.json) === JSON.stringify(asNative.json) && asAlias.json?.code_challenge_methods_supported?.includes("S256") && !!asAlias.json?.registration_endpoint,
      "discovery: the RFC 8414 location serves Better Auth's server metadata (issuer, S256, registration)",
      `${asAlias.status} ${asAlias.json?.issuer}`,
    );
    const loginPageRes = await fetch(`${base}/login?x=1`);
    const consentPageRes = await fetch(`${base}/consent?x=1`);
    const loginHtml = await loginPageRes.text();
    const csp = loginPageRes.headers.get("content-security-policy") ?? "";
    record(
      loginPageRes.status === 200 && consentPageRes.status === 200 && /script-src 'nonce-[^']+'/.test(csp) && !/unsafe-inline|unsafe-eval/.test(csp) && /frame-ancestors 'none'/.test(csp) && (loginPageRes.headers.get("cache-control") ?? "").includes("no-store") && loginHtml.includes(csp.match(/nonce-([^']+)/)![1]),
      "pages: /login and /consent are served with a nonce-only CSP, no framing, no caching",
      csp.slice(0, 120),
    );
    const consentHtml = await consentPageRes.text();
    record(/protocol === 'https:'/.test(consentHtml) && /hostname === 'localhost'/.test(consentHtml) && /location\.assign\(url\)/.test(consentHtml) && !/javascript:/.test(consentHtml.replace(/'[^']*'/g, "")), "pages: the consent page only navigates to an https (or loopback http) address — the redirect-URI script-injection advisory");

    // The hand-off the login page performs: an unauthenticated authorize goes to /login, and after
    // sign-in the same query goes back to authorize and on to /consent.
    {
      const email = C.email;
      const verifier = randomBytes(32).toString("base64url");
      const q = new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: "https://claude.ai/api/mcp/auth_callback",
        scope: "offline_access",
        state: "s",
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
        resource: cfg.mcpResource,
      });
      const noSession = await http("GET", `/api/auth/oauth2/authorize?${q}`);
      const toLogin = String(noSession.json?.url ?? noSession.headers.get("location") ?? "");
      const signIn = await http("POST", "/api/auth/sign-in/email", { json: { email, password: PASSWORD } });
      const again = await http("GET", `/api/auth/oauth2/authorize${toLogin.slice(toLogin.indexOf("?"))}`, { cookie: signIn.cookie });
      const toConsent = String(again.json?.url ?? again.headers.get("location") ?? "");
      // /consent the first time; the callback with a code once consent is remembered (C has connected before).
      record(toLogin.startsWith("/login?") && (toConsent.startsWith("/consent?") || toConsent.startsWith("https://claude.ai/api/mcp/auth_callback?code=")), "login hand-off: no session → /login; sign in and return the same query → on to consent or straight to the callback with a code", `${toLogin.slice(0, 20)} → ${toConsent.slice(0, 40)}`);
    }

    // Scope variants a client may ask for: the connection must work whatever Claude requests.
    for (const scope of ["offline_access", "openid offline_access", ""]) {
      const t = await tokensFor(C.email, scope);
      const ok = (await rpc(t.access, "tools/list")).status === 200;
      record(ok && !!t.access, `oauth: a token obtained asking for scope "${scope}" works on /mcp${scope.includes("offline_access") ? ` (refresh token ${t.refresh ? "issued" : "NOT issued"})` : ""}`, "no token");
    }

    // The MCP handshake and the tool list, against the classification table.
    const init = await rpc(A.token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "check", version: "1" } });
    record(init.status === 200 && init.json?.result?.serverInfo?.name === "clipwise" && !!init.json?.result?.capabilities?.tools && typeof init.json?.result?.instructions === "string", "mcp: initialize answers with the server's name, tools capability and instructions", JSON.stringify(init.json)?.slice(0, 160));
    const listA = await rpc(A.token, "tools/list");
    const tools: any[] = listA.json?.result?.tools ?? [];
    const actualNames = tools.map((t) => t.name);
    const classified = Object.keys(MCP_TOOLS);
    record(
      sameSet(actualNames, classified),
      `mcp tools: the server's actual tool list (${actualNames.join(", ")}) is exactly the classified list (${classified.join(", ")})`,
      `unclassified: ${actualNames.filter((n) => !classified.includes(n)).join(",") || "-"}; missing: ${classified.filter((n) => !actualNames.includes(n)).join(",") || "-"}`,
    );
    record(tools.every((t) => t.annotations?.readOnlyHint === true && t.inputSchema?.type === "object" && typeof t.description === "string" && t.description.length > 100), "mcp tools: every tool is declared read-only, with an object input schema and a real description");
    const toolsB = await rpc(B.token, "tools/list");
    record(sameSet((toolsB.json?.result?.tools ?? []).map((t: any) => t.name), classified), "mcp tools: the same list for another member");

    // Tools run as the caller: same visibility as the REST routes.
    const searchVia = async (who: Who) => {
      const r = await call(who, "search_moments", { query: WORD, scope: "all", limit: 200 });
      let body: any = {};
      try {
        body = JSON.parse(r.text);
      } catch {
        body = {};
      }
      return { r, set: new Set<string>((body.moments ?? []).map((m: any) => String(m.title).replace(`${WORD} `, ""))), body };
    };
    const mA = await searchVia(A);
    const mB = await searchVia(B);
    const mC = await searchVia(C);
    record(sameSet(mA.set, [...sa.set]) && sameSet(mB.set, [...sb.set]) && sameSet(mC.set, [...sc.set]), "mcp search_moments: each caller gets exactly what the REST search gives them (owner, member, admin)", `${[...mB.set].join(",")}`);
    record(!mB.set.has("a1") && !mB.set.has("a3") && !mB.set.has("a2 personnel") && mB.body.totalMatches === 4, "mcp search_moments: another member's search leaves out the private call, the personal call and the personnel moment; the count agrees");

    const trB1 = await call(B, "get_transcript", { recordingId: rec.a1.id });
    const trB2 = await call(B, "get_transcript", { recordingId: rec.a2.id });
    const trA1 = await call(A, "get_transcript", { recordingId: rec.a1.id });
    record(trB1.isError && trB1.text.includes("recording_not_found") && !trB1.text.includes("words a1"), "mcp get_transcript: a private call is 'not found' to another member, as a tool error");
    record(!trB2.isError && trB2.text.includes("words a2") && trB2.text.includes("last page") && trB2.text.includes("[#0 0:00]"), "mcp get_transcript: a shared call reads as numbered, timed lines and says it is the last page", trB2.text.slice(0, 200));
    record(!trA1.isError && trA1.text.includes("words a1"), "mcp get_transcript: the owner reads their own private call");
    {
      const nf = (r: { isError: boolean; text: string }) => r.isError && r.text.includes("recording_not_found");
      const ok = (r: { isError: boolean; text: string }, words: string) => !r.isError && r.text.includes(words);
      const trC1 = await call(C, "get_transcript", { recordingId: rec.a1.id });
      const trC2 = await call(C, "get_transcript", { recordingId: rec.a2.id });
      const trB3 = await call(B, "get_transcript", { recordingId: rec.a3.id });
      const trB4 = await call(B, "get_transcript", { recordingId: rec.a4.id });
      const trA4 = await call(A, "get_transcript", { recordingId: rec.a4.id });
      record(nf(trC1), "mcp get_transcript: a private call is 'not found' to the admin too", trC1.text.slice(0, 120));
      record(ok(trC2, "words a2"), "mcp get_transcript: a shared call is readable by the admin", trC2.text.slice(0, 120));
      record(nf(trB3) && nf(trB4) && nf(trA4), "mcp get_transcript: a personal call is 'not found' to others, and a trashed call to everyone", [trB3, trB4, trA4].map((r) => r.text.slice(0, 40)).join(" / "));

      // captures 11 and 12, read through get_transcript.
      const xByCaptureId = await call(A, "get_transcript", { recordingId: capX.captureId });
      record(nf(xByCaptureId), "captures 11: get_transcript with a captureId (a UUID, but not a recording's id) as recordingId is a tool error, recording_not_found", xByCaptureId.text.slice(0, 120));
      const xOwn = await call(A, "get_transcript", { recordingId: xId });
      const xOther = await call(B, "get_transcript", { recordingId: xId });
      record(ok(xOwn, `hello ${WORD}`) && nf(xOther), "captures 12: the owner reads the capture's transcript through get_transcript; another member gets recording_not_found", `owner ${xOwn.isError ? xOwn.text.slice(0, 60) : "ok"}; other ${xOther.text.slice(0, 60)}`);

      // SAA-405: GET /recordings/:id/transcript is removed (it returned the stored
      // rows, without the mic naming). Control: the same token reads the same call
      // through get_transcript.
      const gone = await http("GET", `/recordings/${rec.a1.id}/transcript`, { token: A.token });
      const goneCtl = await call(A, "get_transcript", { recordingId: rec.a1.id });
      record(gone.status === 404 && ok(goneCtl, "words a1"), "removed route: GET /recordings/:id/transcript is 404 to the owner with a valid MCP token; get_transcript reads the same call", `route ${gone.status}; get_transcript ${goneCtl.isError ? goneCtl.text.slice(0, 60) : "ok"}`);
    }

    // SAA-226: a long transcript comes back a page at a time, every segment exactly once.
    const SEGS = 120;
    const [pr] = await db
      .insert(schema.recordings)
      .values({ accountId: acc, ownerMemberId: A.memberId, visibility: "shared", scope: "work", slug: `check-access-${tag}-long`, title: `long ${tag}`, source: "check-access", sourceId: `${tag}-long`, startedAt: new Date(), durationSec: SEGS * 3 })
      .returning({ id: schema.recordings.id });
    const [ptr] = await db.insert(schema.transcripts).values({ recordingId: pr.id, provider: "check", status: "ready" }).returning({ id: schema.transcripts.id });
    const filler = "lorem ipsum dolor sit amet ".repeat(11).trim();
    await db.insert(schema.segments).values(
      Array.from({ length: SEGS }, (_, i) => ({ accountId: acc, recordingId: pr.id, transcriptId: ptr.id, startSec: i * 3, endSec: i * 3 + 2.5, text: `${filler} #${i}`, orderIndex: i })),
    );
    const seen: number[] = [];
    let cursor: number | null = 0;
    let pages = 0;
    let longestPage = 0;
    let walked = true;
    while (cursor !== null && pages < 400) {
      const r = await call(B, "get_transcript", { recordingId: pr.id, fromSegment: cursor, maxChars: 5000 });
      if (r.isError) {
        walked = false;
        break;
      }
      pages++;
      longestPage = Math.max(longestPage, r.text.length);
      for (const m of r.text.matchAll(/^\[#(\d+) /gm)) seen.push(Number(m[1]));
      const next = /fromSegment=(\d+)/.exec(r.text);
      cursor = /NOT THE LAST PAGE/.test(r.text) && next ? Number(next[1]) : null;
    }
    record(walked && seen.length === SEGS && seen.every((v, i) => v === i) && pages > 1, `mcp get_transcript: a ${SEGS}-segment transcript read in ${pages} pages of 5,000 characters returns every segment exactly once`, `walked ${walked}; saw ${seen.length}; ${pages} pages`);
    record(longestPage < 5000 + 700, "mcp get_transcript: no page is longer than its budget plus the notice", `longest ${longestPage}`);
    const fromSec = await call(B, "get_transcript", { recordingId: pr.id, fromSec: 30, maxChars: 2000 });
    record(fromSec.text.includes("[#10 0:30]") && !fromSec.text.includes("[#9 "), "mcp get_transcript: fromSec jumps to the segment running at that second");
    const badId = await call(B, "get_transcript", { recordingId: "not-a-uuid" });
    record(badId.isError && badId.text.startsWith("invalid_arguments"), "mcp get_transcript: a bad argument is a tool error naming the problem");
    const unknownTool = await call(B, "delete_everything", {});
    record(unknownTool.isError && unknownTool.text.startsWith("unknown_tool"), "mcp: an unknown tool is a tool error");

    // Search results are cut to a size a client can take, and say so.
    const bulkRows = Array.from({ length: 150 }, (_, i) => ({
      accountId: acc,
      recordingId: pr.id,
      kind: "observation",
      title: `bulk${tag} ${i}`,
      summary: `bulk${tag} ${"filler text for size ".repeat(40)}${i}`,
      startSec: i,
      endSec: i + 1,
      metadata: { source: "hand_curated" },
    }));
    await db.insert(schema.moments).values(bulkRows);
    const bulk = await call(B, "search_moments", { query: `bulk${tag}`, scope: "all", limit: 200 });
    let bulkBody: any = {};
    try {
      bulkBody = JSON.parse(bulk.text);
    } catch {
      bulkBody = {};
    }
    record(
      bulk.text.length <= 60_000 && bulkBody.trimmedForSize === true && bulkBody.truncated === true && bulkBody.totalMatches === 150 && bulkBody.moments.length === bulkBody.returned && bulkBody.returned < 150 && bulkBody.returned > 10 && typeof bulkBody.note === "string",
      "mcp search_moments: a result over ~60,000 characters is cut from the end to fit, and says so (trimmedForSize, truncated, returned, totalMatches)",
      `${bulk.text.length} chars; returned ${bulkBody.returned} of ${bulkBody.totalMatches}`,
    );
    const small = await call(B, "search_moments", { query: `bulk${tag}`, scope: "all", limit: 5 });
    record(JSON.parse(small.text).trimmedForSize === undefined && JSON.parse(small.text).moments.length === 5, "mcp search_moments: a result that fits is not touched");

    // No token, a junk token, and the methods that are refused.
    record((await rpc(undefined, "tools/list")).status === 401 && (await rpc("junk.junk.junk", "tools/call", { name: "get_transcript", arguments: { recordingId: rec.a2.id } })).status === 401, "mcp: tools/list and tools/call without a valid token are 401, not tool results");
    const getMcp = await http("GET", "/mcp", { token: A.token });
    const delMcp = await http("DELETE", "/mcp", { token: A.token });
    record(getMcp.status === 405 && delMcp.status === 405 && (await http("GET", "/mcp")).status === 401, "mcp: GET and DELETE are 405 once authenticated, 401 before");

    // ---- the demo calls (SAA-198 step 6) ------------------------------------
    // A new member gets the two demo calls right after their membership is
    // saved: private, theirs, titled as demos, with their transcripts and no
    // moments (SAA-370 step 3), and nothing else (no people, attendee, invitee or
    // job row, no model call). seed.ts is imported here, so code without it fails
    // these cases rather than the run.
    const seedModule = await import("../demo/seed.js").catch(() => null);
    const demoTitles = [
      "Demo 1 of 2: Panfold beta planning (sample call, not a real meeting)",
      "Demo 2 of 2: Panfold beta check-in, a week later (sample call, not a real meeting)",
    ];
    const demoRows = async (memberId: string) =>
      (
        await pool.query<{ id: string; title: string; source_id: string; visibility: string; status: string; scope: string; started_at: Date; trashed_at: Date | null }>(
          `select id, title, source_id, visibility, status, scope, started_at, trashed_at from recordings where owner_member_id = $1 and source = 'clipwise-demo' order by started_at`,
          [memberId],
        )
      ).rows.map((r) => ({ ...r, title: viaColumn(schema.recordings.title, r.title) as string }));
    const countIn = async (table: string, ids: string[]) =>
      ids.length === 0 ? 0 : Number((await pool.query<{ n: string }>(`select count(*)::text n from ${table} where recording_id = any($1::uuid[])`, [ids])).rows[0].n);
    const peopleBefore = Number((await pool.query<{ n: string }>(`select count(*)::text n from people where account_id = $1`, [acc])).rows[0].n);
    const realFetchDemo = globalThis.fetch;
    let modelCalls = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith("https://api.anthropic.com/") || url.startsWith("https://api.voyageai.com/")) modelCalls++;
      return realFetchDemo(input, init);
    }) as typeof fetch;
    const seededAt = Date.now();
    let D: Who;
    try {
      D = await makeUser("dana", "member");
    } finally {
      globalThis.fetch = realFetchDemo;
    }
    const dDemos = await demoRows(D.memberId);
    const dIds = dDemos.map((r) => r.id);
    const daysBefore = (r: { started_at: Date }) => (seededAt - new Date(r.started_at).getTime()) / (24 * 3600 * 1000);
    record(
      dDemos.length === 2 &&
        dDemos[0].title === demoTitles[0] && dDemos[1].title === demoTitles[1] &&
        dDemos[0].source_id === `${D.memberId}:1` && dDemos[1].source_id === `${D.memberId}:2` &&
        dDemos.every((r) => r.visibility === "private" && r.status === "ready" && r.scope === "work" && r.trashed_at === null) &&
        Math.abs(daysBefore(dDemos[0]) - 8) < 0.01 && Math.abs(daysBefore(dDemos[1]) - 1) < 0.01,
      "demo: a new member gets two private demo calls of their own, titled as demos, 8 days and 1 day back",
      JSON.stringify(dDemos.map((r) => ({ title: r.title, source_id: r.source_id, visibility: r.visibility, days: daysBefore(r).toFixed(3) }))),
    );
    const segsPerCall = await Promise.all(dIds.map((id) => countIn("segments", [id])));
    const momentsD = await countIn("moments", dIds);
    record(
      segsPerCall.join("+") === "45+26" && momentsD === 0,
      "demo: the transcripts are copied from demo-call.json (45 and 26 segments), and no moment is seeded (SAA-370 step 3)",
      `segments ${segsPerCall.join("+") || "0"}, moments ${momentsD}`,
    );
    // Each demo call's first line, read back through its column (it is encrypted at rest).
    const firstLines = await Promise.all(
      dIds.map(async (id) => {
        const [s] = await db.select({ text: schema.segments.text }).from(schema.segments).where(eq(schema.segments.recordingId, id)).orderBy(schema.segments.orderIndex).limit(1);
        return { id, text: s?.text ?? "" };
      }),
    );
    const peopleAfter = Number((await pool.query<{ n: string }>(`select count(*)::text n from people where account_id = $1`, [acc])).rows[0].n);
    const attendeesD = await countIn("attendees", dIds);
    const inviteesD = await countIn("invitees", dIds);
    record(
      dIds.length === 2 && peopleAfter === peopleBefore && attendeesD === 0 && inviteesD === 0,
      "demo: seeding adds no people, attendee or invitee rows",
      `people ${peopleBefore}→${peopleAfter}, attendees ${attendeesD}, invitees ${inviteesD}`,
    );
    const jobsD = await countIn("jobs", dIds);
    record(dIds.length === 2 && jobsD === 0, "demo: the demo calls start no jobs (no extract, match or embed)", `jobs ${jobsD}`);
    record(dIds.length === 2 && modelCalls === 0, "demo: seeding calls no model (no Anthropic or Voyage request): $0 per member", `model calls ${modelCalls}`);

    // Each demo call reads back to its owner through get_transcript, with its first line.
    const unread: string[] = [];
    for (const f of firstLines) {
      const r = await call(D, "get_transcript", { recordingId: f.id });
      if (r.isError || f.text === "" || !r.text.includes(f.text)) unread.push(f.id);
    }
    record(dIds.length === 2 && unread.length === 0, "demo: get_transcript reads each demo call to its owner, first line included", `not read: ${unread.length}`);
    const otherSees: string[] = [];
    for (const f of firstLines) {
      const r = await call(B, "get_transcript", { recordingId: f.id });
      if (!r.isError || r.text.includes(f.text)) otherSees.push(f.id);
    }
    record(dIds.length === 2 && otherSees.length === 0, "demo: another member's get_transcript is refused for both", `readable by another member: ${otherSees.length}`);

    // Seeding again for the same member writes nothing.
    const again = seedModule ? await seedModule.seedDemoForNewMember({ id: D.memberId, accountId: acc }) : -1;
    record(again === 0 && (await demoRows(D.memberId)).length === 2, "demo: seeding the same member again adds nothing", `seeded again ${again}`);

    // A seeding failure never stops a member being added: forced here by a
    // trigger that refuses a demo recording, on this scratch branch only, and
    // dropped straight after. The trigger needs the tables' owner: when this
    // check runs as a limited login (SAA-243), the owner's URL is given in
    // CLIPWISE_CHECK_OWNER_DATABASE_URL and used for these four statements only;
    // unset, they go through the check's own pool, as before.
    const ownerUrl = process.env.CLIPWISE_CHECK_OWNER_DATABASE_URL;
    const ddl = ownerUrl ? new Pool({ connectionString: ownerUrl, connectionTimeoutMillis: 5000 }) : pool;
    const refuseFn = `check_access_refuse_demo_${tag}`;
    await ddl.query(`create function ${refuseFn}() returns trigger language plpgsql as $f$ begin if new.source = 'clipwise-demo' then raise exception 'check-access refuses a demo here'; end if; return new; end $f$`);
    await ddl.query(`create trigger ${refuseFn} before insert on recordings for each row execute function ${refuseFn}()`);
    const logged: string[] = [];
    const realLog = console.log;
    console.log = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
    let failedMember: { id: string } | null = null;
    let addError: string | null = null;
    try {
      failedMember = await addMember({ email: `erin-${tag}@clipwise.test`, role: "member", name: "Check erin" });
    } catch (err) {
      addError = err instanceof Error ? err.message : String(err);
    } finally {
      console.log = realLog;
      await ddl.query(`drop trigger if exists ${refuseFn} on recordings`);
      await ddl.query(`drop function if exists ${refuseFn}()`);
      if (ddl !== pool) await ddl.end();
    }
    const failedDemos = failedMember ? await demoRows(failedMember.id) : [];
    const failLine = failedMember ? logged.find((l) => l.includes(`demo: seeding failed for member=${failedMember!.id}`)) : undefined;
    record(
      !!failedMember && !addError && failedDemos.length === 0 && !!failLine && !/@/.test(failLine),
      "demo: a seeding failure is logged by member id (no address) and the member is still added, without a demo",
      `added ${!!failedMember}${addError ? ` (threw ${addError})` : ""}, demos ${failedDemos.length}, line ${failLine ?? "(none)"}`,
    );

    // /login's item and its two routes: the member's own demo calls only.
    const login = await (await fetch(`${base}/login`)).text();
    record(login.includes('id="demotrash"') && login.includes(">Move the demo calls to the trash</button>") && login.includes("/demo/status"), "/login offers \"Move the demo calls to the trash\", shown from the member's demo status");
    const dCookie = await sessionFor(D.email);
    const bCookie = await sessionFor(B.email);
    const statusBefore = await http("GET", "/demo/status", { cookie: dCookie });
    // Control: the same search as after the trash (no recordingId), while the
    // demo call is live.
    const trashQuery = { query: firstLines[0]?.text ?? "Panfold", scope: "all" };
    const beforeTrash = await call(D, "search_transcripts", trashQuery);
    let beforeBody: any = {};
    try { beforeBody = JSON.parse(beforeTrash.text); } catch {}
    const beforeHits = ((beforeBody.hits ?? []) as Array<{ recordingId: string }>).filter((h) => h.recordingId === dIds[0]).length;
    record(
      !beforeTrash.isError && beforeHits >= 1,
      "demo trash: control: before the trash, search_transcripts finds the first demo call's first line in that call",
      `${beforeTrash.isError ? "refused" : `hits ${beforeHits}`} (${beforeTrash.text.slice(0, 80)})`,
    );
    const bTrash = await http("POST", "/demo/trash", { cookie: bCookie });
    const dLiveAfterB = (await demoRows(D.memberId)).filter((r) => r.trashed_at === null).length;
    const dTrash = await http("POST", "/demo/trash", { cookie: dCookie });
    const statusAfter = await http("GET", "/demo/status", { cookie: dCookie });
    // Search after the trash: the same words, across every call (a trashed
    // recordingId is refused as recording_not_found, services/search-transcripts.ts),
    // and no hit may be in either demo call.
    const afterTrash = await call(D, "search_transcripts", trashQuery);
    let afterBody: any = {};
    try { afterBody = JSON.parse(afterTrash.text); } catch {}
    const afterDemoHits = ((afterBody.hits ?? []) as Array<{ recordingId: string }>).filter((h) => dIds.includes(h.recordingId)).length;
    record(
      statusBefore.status === 200 && statusBefore.json?.live === 2 && bTrash.status === 200 && dLiveAfterB === 2,
      "demo trash: another member's trash leaves this member's demo calls live",
      `status ${statusBefore.status} live ${statusBefore.json?.live}; other's trash ${bTrash.status} ${JSON.stringify(bTrash.json)}; still live ${dLiveAfterB}`,
    );
    record(
      dTrash.status === 200 && dTrash.json?.trashed === 2 && statusAfter.json?.live === 0 && !afterTrash.isError && Array.isArray(afterBody.hits) && afterBody.truncated !== true && afterDemoHits === 0,
      "demo trash: the owner's trash moves both demo calls to the trash, and search returns none of them after",
      `trash ${dTrash.status} ${JSON.stringify(dTrash.json)}; live after ${statusAfter.json?.live}; search after ${afterTrash.isError ? "refused" : `hits in demo calls ${afterDemoHits}`} (${afterTrash.text.slice(0, 80)})`,
    );

    // ---- 4. two kinds of token (SAA-244) -----------------------------------
    const FOUR = [...MCP_SCOPES] as string[];

    // The recorder client gets a capture token.
    const capClaims = capA.access ? await verifyAccessToken(capA.access, "capture") : null;
    const capAsMcp = capA.access ? await verifyAccessToken(capA.access, "mcp") : null;
    record(
      !!capClaims && capClaims.scope.includes(CAPTURE_SCOPE) && capAsMcp === null && !!capA.refresh,
      "recorder client: obtains a token for the capture resource with the capture scope and a refresh token (loopback redirect, any port)",
      `error ${capA.error} at ${capA.step}`,
    );
    // It works on a capture route, and is refused on /mcp and on a read route.
    const capCreate = await http("POST", `/accounts/${acc}/recordings`, { token: capA.access ?? "", json: { title: `check-access ${tag} capture`, slug: `check-access-${tag}-cap` } });
    record(capCreate.status === 201, "recorder token: works on a capture route (POST /accounts/:accountId/recordings creates a recording)", `${capCreate.status} ${capCreate.json?.error ?? ""}`);
    const capOnMcp = await rpc(capA.access ?? "", "tools/list");
    const capOnRead = await http("GET", "/accounts/me", { token: capA.access ?? "" });
    record(capOnMcp.status === 401 && capOnRead.status === 401, "recorder token: refused on /mcp and on a read route (GET /accounts/me)", `/mcp ${capOnMcp.status}, read ${capOnRead.status}`);
    // An MCP token is refused on a capture route with the scope it lacks.
    const mcpOnCapture = await http("POST", `/accounts/${acc}/recordings`, { token: A.token, json: { slug: `check-access-${tag}-mcp` } });
    record(
      mcpOnCapture.status === 403 &&
        mcpOnCapture.json?.error === "insufficient_scope" &&
        (mcpOnCapture.headers.get("www-authenticate") ?? "").includes('error="insufficient_scope"'),
      "MCP token: refused on a capture route with 403 insufficient_scope and a challenge naming the scope",
      `${mcpOnCapture.status} ${mcpOnCapture.json?.error ?? ""} ${mcpOnCapture.headers.get("www-authenticate") ?? ""}`,
    );

    // The recorder's Sign out (SAA-198 step 5): what the tray runs,
    // recorder/app/capture-sign-out.js, called here against this server, then
    // the refresh token tried. Loaded the way main.js loads it; code without it
    // signs out on the Mac only, and the token still works.
    const signOutModule = (() => {
      try {
        return createRequire(import.meta.url)("../../../recorder/app/capture-sign-out.js") as {
          REVOKE_PATH: string;
          revokeRefreshToken: (server: string, refresh: string, clientId: string) => Promise<string>;
        };
      } catch {
        return null;
      }
    })();
    const refreshWith = (refresh: string | null) =>
      http("POST", "/api/auth/oauth2/token", {
        form: { grant_type: "refresh_token", refresh_token: refresh ?? "", client_id: recorder.clientId, resource: cfg.captureResource },
      });
    const signedOut = await recFlow(A);
    const signOutOutcome = signOutModule ? await signOutModule.revokeRefreshToken(base, signedOut.refresh ?? "", recorder.clientId) : "(Mac's copy only: no revoke)";
    const afterSignOut = await refreshWith(signedOut.refresh);
    record(
      !!signedOut.refresh && afterSignOut.status >= 400 && !afterSignOut.json?.access_token,
      "recorder Sign out: the refresh token is revoked on the server, and a refresh with it afterwards is refused",
      `sign-out ${signOutOutcome}; refresh afterwards ${afterSignOut.status} ${afterSignOut.json?.error ?? (afterSignOut.json?.access_token ? "(new access token issued)" : "")}`,
    );
    const stillSignedIn = await recFlow(A);
    const notSignedOut = await refreshWith(stillSignedIn.refresh);
    record(
      notSignedOut.status === 200 && !!notSignedOut.json?.access_token,
      "recorder Sign out, the control: a refresh token that was not signed out still refreshes",
      `refresh ${notSignedOut.status} ${notSignedOut.json?.error ?? ""}`,
    );
    const discovery = await http("GET", "/.well-known/oauth-authorization-server/api/auth");
    const advertised = String(discovery.json?.revocation_endpoint ?? "");
    let advertisedPath = "";
    try { advertisedPath = new URL(advertised).pathname; } catch {}
    record(
      !!signOutModule && advertisedPath === signOutModule.REVOKE_PATH,
      "recorder Sign out: its fixed revoke path is the revocation_endpoint the discovery document names",
      `discovery ${advertisedPath || "(none)"}, recorder ${signOutModule?.REVOKE_PATH ?? "(no module)"}`,
    );

    // Every route that needs a token takes the kind its table entry says, and
    // refuses the other. A capture route answers an MCP token 403
    // insufficient_scope; an MCP route answers a capture token 401.
    const tableBody = (key: string): Record<string, unknown> =>
      key === "POST /accounts/:accountId/recordings" ? { slug: `check-access-${tag}-tbl` } : {};
    for (const key of listed) {
      const entry = ROUTES[key];
      if (!entry || entry.requires === "public") continue;
      const [method, path] = key.split(" ");
      const real = method === "ALL" ? "GET" : method;
      const json = real === "POST" ? tableBody(key) : undefined;
      const asMcp = await http(real, fill(path), { token: C.token, json });
      const asCap = await http(real, fill(path), { token: capC.access ?? "", json });
      const insufficient = (r: Reply) => r.status === 403 && r.json?.error === "insufficient_scope";
      const through = (r: Reply) => r.status !== 401 && !insufficient(r);
      // A session route takes neither token.
      const ok =
        entry.requires === "capture"
          ? insufficient(asMcp) && through(asCap)
          : entry.requires === "session"
            ? asMcp.status === 401 && asCap.status === 401
            : through(asMcp) && asCap.status === 401;
      record(
        ok,
        entry.requires === "session" ? `requires: ${key} takes a session and refuses both tokens` : `requires: ${key} takes a ${entry.requires} token and refuses the other`,
        `table says ${entry.requires}; MCP token → ${asMcp.status}${asMcp.json?.error ? ` ${asMcp.json.error}` : ""}; capture token → ${asCap.status}${asCap.json?.error ? ` ${asCap.json.error}` : ""}`,
      );
    }

    // Dynamic registration is open to anyone, and cannot reach the capture scope
    // or the capture resource.
    const dcrBody = (extra: Record<string, unknown>) => ({
      client_name: `check-access-${tag}-dcr`,
      redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      ...extra,
    });
    const register = async (json: Record<string, unknown>, via?: ReturnType<typeof createAuth>): Promise<{ status: number; json: any }> => {
      if (!via) return http("POST", "/api/auth/oauth2/register", { json });
      const res = await via.handler(
        new Request(`${cfg.baseURL}/api/auth/oauth2/register`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: cfg.baseURL },
          body: JSON.stringify(json),
        }),
      );
      const text = await res.text();
      let parsed: any = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
      return { status: res.status, json: parsed };
    };
    // THE assertion the second control targets: with the control it is the only
    // one that runs against a provider built without clientRegistrationDefaultScopes.
    const controlAuth = CONTROL === "no-registration-defaults" ? createAuth(cfg, { omitRegistrationDefaultScopes: true }) : undefined;
    const askCapture = await register(dcrBody({ scope: `openid ${CAPTURE_SCOPE}` }), controlAuth);
    record(
      askCapture.status === 400 && askCapture.json?.error === "invalid_scope",
      "dynamic registration: a client asking for the capture scope is refused (invalid_scope)",
      `${askCapture.status} ${askCapture.json?.error ?? ""}; registered scope: ${askCapture.json?.scope ?? "(none)"}`,
    );
    const askResource = await register(dcrBody({ resources: [cfg.captureResource] }));
    record(
      askResource.status === 400 && askResource.json?.error === "invalid_target",
      "dynamic registration: a client asking for the capture resource is refused (invalid_target)",
      `${askResource.status} ${askResource.json?.error ?? ""}`,
    );
    const plain = await register(dcrBody({}));
    const plainScopes = String(plain.json?.scope ?? "").split(" ").filter(Boolean);
    record(
      plain.status === 201 && sameSet(plainScopes, FOUR),
      "dynamic registration: a client that names no scope is registered with the four MCP scopes and nothing else",
      `${plain.status}; scope: ${plainScopes.join(" ")}`,
    );
    // And a dynamically registered client cannot ask for either at sign-in.
    const dcrId = String(plain.json?.client_id ?? "");
    const dcrCallback = "https://claude.ai/api/mcp/auth_callback";
    const dcrScope = await oauthFlow({ email: A.email, clientId: dcrId, redirectUri: dcrCallback, scope: `openid ${CAPTURE_SCOPE}`, resource: cfg.mcpResource });
    record(!dcrScope.access && dcrScope.error === "invalid_scope", "dynamic client at sign-in: asking for the capture scope is refused (invalid_scope)", `${dcrScope.error} at ${dcrScope.step}`);
    const dcrResource = await oauthFlow({ email: A.email, clientId: dcrId, redirectUri: dcrCallback, scope: "openid offline_access", resource: cfg.captureResource });
    record(!dcrResource.access && dcrResource.error === "invalid_target", "dynamic client at sign-in: asking for the capture resource is refused (invalid_target)", `${dcrResource.error} at ${dcrResource.step}`);

    // Only the recorder's client is linked to the capture resource, and making
    // it again changes nothing.
    const recorderAgain = await ensureRecorderClient();
    const links = await pool.query(`select "clientId" from "oauthClientResource" where "resourceId" = $1`, [cfg.captureResource]);
    const recorderRows = await pool.query(`select count(*)::int as n from "oauthClient" where "clientId" = $1`, [recorder.clientId]);
    record(
      sameSet(links.rows.map((r: any) => r.clientId), [recorder.clientId]) && recorderRows.rows[0].n === 1 && recorderAgain.created === false,
      "the recorder's client is the only one linked to the capture resource, and creating it again adds nothing",
      `linked: ${links.rows.map((r: any) => r.clientId).join(", ")}; client rows: ${recorderRows.rows[0].n}; second run created: ${recorderAgain.created}`,
    );

    // What claude.ai reads is unchanged, and an MCP client's refresh still works.
    const asMeta = await http("GET", "/.well-known/oauth-authorization-server/api/auth");
    const prMeta = await http("GET", "/.well-known/oauth-protected-resource");
    record(
      asMeta.status === 200 && sameSet(asMeta.json?.scopes_supported ?? [], FOUR) && prMeta.status === 200 && !("scopes_supported" in (prMeta.json ?? {})),
      "discovery is unchanged: the authorization server advertises the four MCP scopes, the protected-resource document advertises none",
      `AS ${JSON.stringify(asMeta.json?.scopes_supported)}; resource ${JSON.stringify(prMeta.json?.scopes_supported)}`,
    );
    const mcpTok = await tokensFor(A.email);
    const refreshed = await http("POST", "/api/auth/oauth2/token", {
      form: { grant_type: "refresh_token", refresh_token: mcpTok.refresh ?? "", client_id: mcpTok.clientId, resource: cfg.mcpResource },
    });
    const refreshedMcp = refreshed.json?.access_token ? await rpc(refreshed.json.access_token, "tools/list") : null;
    record(refreshedMcp?.status === 200, "an MCP client's refresh grant still yields a token that works on /mcp", `refresh ${refreshed.status}; /mcp ${refreshedMcp?.status ?? "(no token)"}`);

    // ---- an admin adds and removes members (SAA-347, routes/capture-members.ts) ----
    // Mira is added through the route, so she gets the two demo calls; she signs
    // in on both kinds of token and owns one call of each other kind: live
    // personal (naming a person no other call names), live work (naming one A's
    // calls name too), live unlabelled, trashed work. She has a calendar
    // connection. Google is a stand-in for the whole block: a POST to its revoke
    // URL is answered 200 and recorded, any other Google request fails.
    {
      const ADD = "/captures/members";
      const REMOVE = "/captures/members/remove";
      const miraEmail = `mira-${tag}@clipwise.test`;
      const nellEmail = `nell-${tag}@clipwise.test`;
      const memberRow = async (email: string) => (await db.select().from(schema.accountMembers).where(eq(schema.accountMembers.email, email)))[0] ?? null;
      const countOf = async (q: string, p: unknown[]) => Number((await pool.query(q, p)).rows[0].n);
      const rowsUnder = async (ids: string[]): Promise<Record<string, number>> => {
        const one = (q: string) => countOf(q, [ids]);
        const out: Record<string, number> = { recordings: await one(`select count(*) as n from recordings where id = any($1::uuid[])`) };
        for (const t of ["transcripts", "speakers", "segments", "moments", "clips", "attendees", "invitees", "jobs"]) {
          out[t] = await one(`select count(*) as n from ${t} where recording_id = any($1::uuid[])`);
        }
        out.shares = await one(`select count(*) as n from shares where recording_id = any($1::uuid[]) or clip_id in (select id from clips where recording_id = any($1::uuid[]))`);
        return out;
      };
      const show = (c: Record<string, number>) => Object.entries(c).map(([t, n]) => `${t}=${n}`).join(" ");
      const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
      const revokes: Array<{ method: string; type: string | null; body: string }> = [];
      const realFetchMembers = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url === REVOKE_URL) {
          revokes.push({ method: init?.method ?? "GET", type: new Headers(init?.headers).get("content-type"), body: String(init?.body ?? "") });
          return new Response("", { status: 200 });
        }
        if (/^https:\/\/([^/]*\.)?(googleapis|google)\.com\//.test(url)) throw new Error(`stand-in: a Google request that is not the revoke: ${url}`);
        return realFetchMembers(input, init);
      }) as typeof fetch;
      try {
        // Who may call them.
        const none = await http("POST", REMOVE, { json: { email: B.email } });
        const mcpAdd = await http("POST", ADD, { token: C.token, json: { email: miraEmail } });
        const mcpRemove = await http("POST", REMOVE, { token: C.token, json: { email: B.email } });
        record(
          none.status === 401 && mcpAdd.status === 403 && mcpAdd.json?.error === "insufficient_scope" && mcpRemove.status === 403 && mcpRemove.json?.error === "insufficient_scope",
          "members: POST /captures/members and /remove give no token 401, and an admin's MCP token 403 insufficient_scope",
          `got ${none.status} / ${mcpAdd.status} ${mcpAdd.json?.error ?? ""} / ${mcpRemove.status} ${mcpRemove.json?.error ?? ""}`,
        );
        const memberAdd = await http("POST", ADD, { token: capToken(A), json: { email: miraEmail } });
        const memberRemove = await http("POST", REMOVE, { token: capToken(A), json: { email: B.email } });
        record(
          memberAdd.status === 403 && memberAdd.json?.error === "admin_only" && memberRemove.status === 403 && memberRemove.json?.error === "admin_only"
            && (await memberRow(miraEmail)) === null && (await memberRow(B.email))?.removedAt === null,
          "members: a member's capture token is 403 admin_only on both, and nothing changes",
          `got ${memberAdd.status} ${memberAdd.json?.error ?? ""} / ${memberRemove.status} ${memberRemove.json?.error ?? ""}`,
        );
        const self = await http("POST", REMOVE, { token: capToken(C), json: { email: C.email } });
        record(self.status === 409 && self.json?.error === "cannot_remove_self" && (await memberRow(C.email))?.removedAt === null,
          "members: an admin removing themselves is 409 cannot_remove_self, and they stay", `got ${self.status} ${self.json?.error ?? ""}`);

        // Adding.
        const added = await http("POST", ADD, { token: capToken(C), json: { email: ` ${miraEmail.toUpperCase()} `, name: "Check mira" } });
        const mira = await memberRow(miraEmail);
        const demoIds = mira ? (await pool.query(`select id from recordings where owner_member_id = $1 and source = 'clipwise-demo'`, [mira.id])).rows.map((x) => String(x.id)) : [];
        record(
          added.status === 201 && sameSet(Object.keys(added.json?.added ?? {}), ["email", "role", "name"]) && added.json.added.email === miraEmail
            && added.json.added.role === "member" && mira?.role === "member" && mira.removedAt === null && demoIds.length === 2,
          "members: an admin adds a member by email (normalized), a member by default, with the two demo calls; the reply is the email, role and name",
          `got ${added.status} ${JSON.stringify(added.json)}; demo calls ${demoIds.length}`,
        );
        const twice = await http("POST", ADD, { token: capToken(C), json: { email: miraEmail } });
        const badEmail = await http("POST", ADD, { token: capToken(C), json: { email: "not-an-address" } });
        const extra = await http("POST", REMOVE, { token: capToken(C), json: { email: miraEmail, memberId: mira?.id } });
        record(
          twice.status === 409 && twice.json?.error === "already_member" && badEmail.status === 400 && badEmail.json?.error === "invalid_email"
            && extra.status === 400 && extra.json?.error === "invalid_request" && (await memberRow(miraEmail))?.removedAt === null,
          "members: adding an existing member is 409 already_member, a bad address 400 invalid_email, an extra field 400 invalid_request",
          `got ${twice.status} ${twice.json?.error ?? ""} / ${badEmail.status} ${badEmail.json?.error ?? ""} / ${extra.status} ${extra.json?.error ?? ""}`,
        );

        // Mira's sign-ins, calls and calendar.
        await createPasswordLogin(miraEmail, "Check mira", PASSWORD);
        const dt = await tokensFor(miraEmail);
        const D: Who = { email: miraEmail, memberId: mira!.id, token: dt.access, refresh: dt.refresh };
        const capD = await recFlow(D);
        const miraUser = (await pool.query<{ id: string }>(`select id from auth_user where email = $1`, [miraEmail])).rows[0]?.id ?? null;
        const onlyHers = (await db.insert(schema.people).values({ accountId: acc, email: `miraguest-${tag}@clipwise.test`, name: `Mira guest ${tag}` }).returning())[0];
        await mk("d-personal", { owner: D, visibility: "shared", scope: "personal", person: onlyHers });
        await mk("d-work", { owner: D, visibility: "shared", person: people.shared });
        await mk("d-unlabelled", { owner: D, visibility: "shared", scope: null });
        await mk("d-trashed", { owner: D, visibility: "shared", trashed: true });
        process.env.CALENDAR_TOKEN_ENCRYPTION_KEY ??= randomBytes(32).toString("base64");
        const miraRefresh = `check-access-${tag}-mira-refresh`;
        const [conn] = await db
          .insert(schema.calendarConnections)
          .values({
            accountId: acc, memberId: D.memberId, calendarEmail: miraEmail,
            accessToken: encrypt(`check-access-${tag}-mira-access`), refreshToken: encrypt(miraRefresh),
            tokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000), scope: "check", searchedCalendarIds: [miraEmail],
          })
          .returning({ id: schema.calendarConnections.id });
        const goes = [rec["d-personal"].id, rec["d-trashed"].id, ...demoIds];
        const stays = [rec["d-work"].id, rec["d-unlabelled"].id];
        // Per table, as the report names them. Access tokens here are JWTs, so
        // oauthAccessToken may hold none; the report must match whatever is there.
        type SignIns = { sessions: number; accessTokens: number; refreshTokens: number; consents: number };
        const signIns = async (): Promise<SignIns | null> => (miraUser === null ? null : (await pool.query<SignIns>(
          `select (select count(*) from auth_session where "userId" = $1)::int as sessions, (select count(*) from "oauthAccessToken" where "userId" = $1)::int as "accessTokens",
             (select count(*) from "oauthRefreshToken" where "userId" = $1)::int as "refreshTokens", (select count(*) from "oauthConsent" where "userId" = $1)::int as consents`, [miraUser])).rows[0]);
        const calendarRows = () => countOf(`select count(*) as n from calendar_connections where member_id = $1`, [D.memberId]);
        const beforeGoes = await rowsUnder(goes);
        const beforeStays = await rowsUnder(stays);
        const meBefore = await http("GET", "/accounts/me", { token: D.token });
        const capBefore = await http("GET", "/captures/me", { token: capD.access ?? "" });
        const signInsBefore = await signIns();
        record(
          beforeGoes.recordings === 4 && beforeGoes.segments >= 2 && beforeGoes.moments >= 2 && beforeStays.recordings === 2 && beforeStays.segments === 2
            && meBefore.status === 200 && capBefore.status === 200 && !!signInsBefore && signInsBefore.sessions > 0 && signInsBefore.refreshTokens > 0 && signInsBefore.consents > 0
            && (await calendarRows()) === 1,
          "members, control: before Mira's removal her six calls and the rows under them are there, both her tokens work, and she has sessions, refresh tokens, consents and a calendar connection",
          `goes ${show(beforeGoes)}; stays ${show(beforeStays)}; me ${meBefore.status}, capture ${capBefore.status}; sign-in rows ${JSON.stringify(signInsBefore)}`,
        );

        // Removing.
        const out = await http("POST", REMOVE, { token: capToken(C), json: { email: miraEmail } });
        const rep = out.json?.removed;
        record(
          out.status === 200 && rep?.memberId === D.memberId && rep.deleted?.recordings === 4 && rep.deleted.personal === 1 && rep.deleted.trashed === 1
            && rep.deleted.demo === 2 && rep.kept?.work === 1 && rep.kept.unlabelled === 1 && (await memberRow(miraEmail))?.removedAt != null,
          "members: removing Mira deletes her personal, trashed and two demo calls, keeps her work and unlabelled calls, and the report counts each",
          `got ${out.status} deleted ${JSON.stringify(rep?.deleted)} kept ${JSON.stringify(rep?.kept)}`,
        );
        const afterGoes = await rowsUnder(goes);
        const afterStays = await rowsUnder(stays);
        record(Object.values(afterGoes).every((n) => n === 0), "members: the deleted calls have 0 rows left in every table under a recording", show(afterGoes));
        record(show(afterStays) === show(beforeStays), "members: the kept calls and every row under them are unchanged", `before ${show(beforeStays)}; after ${show(afterStays)}`);
        const peopleLeft = new Set((await pool.query(`select id from people where id = any($1::uuid[])`, [[onlyHers.id, people.shared.id]])).rows.map((x) => String(x.id)));
        record(!peopleLeft.has(onlyHers.id) && peopleLeft.has(people.shared.id) && rep?.deleted?.peopleReleased >= 1,
          "members: the person only her deleted call named is deleted, the one a kept call names stays", `people_released ${rep?.deleted?.peopleReleased}`);
        record(
          (await calendarRows()) === 0 && rep?.calendar?.connectionsDeleted === 1 && JSON.stringify(rep.calendar.google) === JSON.stringify([{ connectionId: conn.id, outcome: "revoked" }]) && rep.adminNote === null,
          "members: her calendar connection is deleted (0 rows), revoked at Google, and the report has no Third-party apps line",
          `rows ${await calendarRows()}; ${JSON.stringify(rep?.calendar)}; note ${rep?.adminNote}`,
        );
        record(
          revokes.length === 1 && revokes[0].method === "POST" && revokes[0].type === "application/x-www-form-urlencoded" && revokes[0].body === `token=${miraRefresh}`,
          "members: Google is asked once, a form POST of her decrypted refresh token to the revoke URL (the stand-in, never Google)",
          `requests ${revokes.length}: ${JSON.stringify(revokes.map((x) => ({ ...x, body: x.body === `token=${miraRefresh}` ? "token=<hers>" : "other" })))}`,
        );
        const afterSignIns = await signIns();
        const mcpRefresh = D.refresh ? await http("POST", "/api/auth/oauth2/token", { form: { grant_type: "refresh_token", refresh_token: D.refresh, client_id: clientId, resource: cfg.mcpResource } }) : null;
        const capRefresh = capD.refresh ? await http("POST", "/api/auth/oauth2/token", { form: { grant_type: "refresh_token", refresh_token: capD.refresh, client_id: recorder.clientId, resource: cfg.captureResource } }) : null;
        const meAfter = await http("GET", "/accounts/me", { token: D.token });
        const mcpAfter = await rpc(D.token, "tools/list");
        const capAfter = await http("GET", "/captures/me", { token: capD.access ?? "" });
        record(
          !!afterSignIns && Object.values(afterSignIns).every((x) => x === 0) && !!signInsBefore
            && rep?.revoked?.sessions === signInsBefore.sessions && rep.revoked.accessTokens === signInsBefore.accessTokens
            && rep.revoked.refreshTokens === signInsBefore.refreshTokens && rep.revoked.consents === signInsBefore.consents
            && meAfter.status === 401 && mcpAfter.status === 401 && capAfter.status === 401
            && !!mcpRefresh && mcpRefresh.status >= 400 && !mcpRefresh.json?.access_token && !!capRefresh && capRefresh.status >= 400 && !capRefresh.json?.access_token,
          "members: her sessions, tokens and consents are deleted (0 rows, each counted in the report as it was before), her MCP and capture tokens are 401, and neither refresh token yields a token",
          `before ${JSON.stringify(signInsBefore)}; after ${JSON.stringify(afterSignIns)}; revoked ${JSON.stringify(rep?.revoked)}; me ${meAfter.status}, mcp ${mcpAfter.status}, capture ${capAfter.status}; refresh ${mcpRefresh?.status}/${capRefresh?.status}`,
        );
        const replyText = JSON.stringify(out.json ?? {});
        record(!replyText.includes("@") && !replyText.includes(miraRefresh), "members: the reply carries no email, no address and no token", replyText.slice(0, 300));
        const again = await http("POST", REMOVE, { token: capToken(C), json: { email: miraEmail } });
        const nobody = await http("POST", REMOVE, { token: capToken(C), json: { email: `nobody-${tag}@clipwise.test` } });
        record(again.status === 409 && again.json?.error === "already_removed" && nobody.status === 404 && nobody.json?.error === "not_a_member",
          "members: removing her again is 409 already_removed, an unknown address 404 not_a_member", `got ${again.status} ${again.json?.error ?? ""} / ${nobody.status} ${nobody.json?.error ?? ""}`);

        // An admin adds an admin, and removes her while another admin stays.
        const addAdmin = await http("POST", ADD, { token: capToken(C), json: { email: nellEmail, role: "admin" } });
        record(addAdmin.status === 201 && addAdmin.json?.added?.role === "admin" && (await memberRow(nellEmail))?.role === "admin",
          "members: an admin adds an admin", `got ${addAdmin.status} ${JSON.stringify(addAdmin.json)}`);
        const rmNell = await http("POST", REMOVE, { token: capToken(C), json: { email: nellEmail } });
        record(rmNell.status === 200 && rmNell.json?.removed?.deleted?.demo === 2 && rmNell.json.removed.calendar?.connectionsDeleted === 0 && (await memberRow(nellEmail))?.removedAt != null,
          "members: an admin removes another admin while an admin stays, and her demo calls go with her", `got ${rmNell.status} ${JSON.stringify(rmNell.json?.removed?.deleted)}`);
        const reAdd = await http("POST", ADD, { token: capToken(C), json: { email: nellEmail } });
        record(reAdd.status === 409 && reAdd.json?.error === "member_removed", "members: adding a removed member is 409 member_removed", `got ${reAdd.status} ${reAdd.json?.error ?? ""}`);
      } finally {
        globalThis.fetch = realFetchMembers;
      }
    }

    // ---- fail closed -------------------------------------------------------
    const saved = process.env.BETTER_AUTH_SECRET;
    delete process.env.BETTER_AUTH_SECRET;
    const unconfigured = await http("GET", "/accounts/me", { token: A.token });
    process.env.BETTER_AUTH_SECRET = saved;
    record(unconfigured.status === 503, "with no sign-in configured, content routes answer 503, not data", `status ${unconfigured.status}`);

    // ---- revocation --------------------------------------------------------
    // refresh_token_recoveries (SAA-251) has no foreign key to Better Auth's
    // tables, so nothing cascades from them and 18f's pg_constraint walk does not
    // find it: removeMember must delete its rows itself. One fixture row for B,
    // who is removed, and one for A, who is not (the control). The user ids are
    // read before the removal and the rows counted by them: a lookup by email
    // afterwards would count 0 for B if removal ever deleted the auth_user row,
    // whether or not the recovery rows went.
    const userIdOf = async (email: string): Promise<string | null> =>
      ((await pool.query<{ id: string }>(`select id from auth_user where email = $1`, [email])).rows[0]?.id ?? null);
    const bUserId = await userIdOf(B.email);
    const aUserId = await userIdOf(A.email);
    const recoveryFixture = async (userId: string | null) =>
      pool.query(
        `insert into refresh_token_recoveries (client_id, user_id, presented_token_id, rotated_token_id) values ($1, $2, $3, $4)`,
        [RECORDER_CLIENT_ID, userId, `check-access-${tag}-presented-${userId}`, `check-access-${tag}-rotated-${userId}`],
      );
    const recoveryCount = async (userId: string | null) =>
      Number((await pool.query(`select count(*) as n from refresh_token_recoveries where user_id = $1`, [userId])).rows[0].n);
    if (bUserId && aUserId) {
      await recoveryFixture(bUserId);
      await recoveryFixture(aUserId);
    }
    const recoveriesBefore = { b: await recoveryCount(bUserId), a: await recoveryCount(aUserId) };
    const before = await http("GET", `/accounts/${acc}/moments?q=${WORD}&scope=all`, { token: B.token });
    await removeMember(B.email);
    const recoveriesAfter = { b: await recoveryCount(bUserId), a: await recoveryCount(aUserId) };
    record(
      !!bUserId && !!aUserId && recoveriesBefore.b === 1 && recoveriesBefore.a === 1 && recoveriesAfter.b === 0 && recoveriesAfter.a === 1,
      "revocation: removing a member deletes their refresh_token_recoveries rows, and another member's stay",
      `user ids ${bUserId ? "read" : "missing"}/${aUserId ? "read" : "missing"}; before: removed ${recoveriesBefore.b}, other ${recoveriesBefore.a}; after: removed ${recoveriesAfter.b}, other ${recoveriesAfter.a}`,
    );
    await pool.query(`delete from refresh_token_recoveries where presented_token_id like $1`, [`check-access-${tag}-%`]);
    const after = await http("GET", `/accounts/${acc}/moments?q=${WORD}&scope=all`, { token: B.token });
    const afterMe = await http("GET", "/accounts/me", { token: B.token });
    const afterMcp = await rpc(B.token, "tools/list");
    record(before.status === 200 && after.status === 401 && afterMe.status === 401 && afterMcp.status === 401, "revocation: removing a member makes their still-valid token 401 on the very next call, on every route and on /mcp", `before ${before.status}; after ${after.status}/${afterMe.status}/mcp ${afterMcp.status}`);
    {
      const p = capPayload();
      const r = await capPost(B, p);
      record(r.status === 401 && (await capRows(p.captureId)).length === 0, "captures 13: a removed member's still-valid capture token is 401 on POST /captures, and nothing is written", `got ${r.status}`);
    }
    if (B.refresh) {
      const refreshed = await http("POST", "/api/auth/oauth2/token", { form: { grant_type: "refresh_token", refresh_token: B.refresh, client_id: clientId, resource: cfg.mcpResource } });
      record(refreshed.status >= 400 && !refreshed.json?.access_token, "revocation: a removed member's refresh token no longer yields a new access token", `status ${refreshed.status}`);
    } else {
      record(false, "revocation: a refresh token was issued to test with", "none issued");
    }
    record((await http("GET", `/accounts/${acc}/moments?q=${WORD}&scope=all`, { token: A.token })).status === 200, "revocation: other members are unaffected");

    // Waits 61 seconds, past the token endpoint's rate-limit window: 60 seconds
    // (oauth-provider authorize-K1WHCNih.mjs:5238), and the count resets after a
    // full window with no request (rate-limiter index.mjs:37).
    await new Promise((resolve) => setTimeout(resolve, 61_000));

    // A refresh whose reply is lost on the network. The recorder's refresh,
    // recorder/app/capture-refresh.js, runs with the recorder's server address
    // (cfg.baseURL), and a stand-in for fetch sends each of its requests to this
    // in-process server. Told to drop, the stand-in reads the server's whole reply
    // to the first request and then throws what a timed-out request throws
    // (cause code ETIMEDOUT), so the server has rotated the refresh token and the
    // recorder keeps the old one. The recorder's next refresh is made once the
    // server's reuse window for the rotated token (rotationReplayExpiresAt) has
    // passed.
    type RecorderTokens = { server: string; access: string; refresh: string; expiresAt?: number };
    const refreshModule = (() => {
      try {
        return createRequire(import.meta.url)("../../../recorder/app/capture-refresh.js") as {
          refreshCaptureTokens: (
            tokens: RecorderTokens,
            clientId: string,
            on: { signOut: (reason: string) => void; store: (tokens: RecorderTokens) => void },
          ) => Promise<"refreshed" | "signed-out" | "kept-network" | "kept-reply">;
        };
      } catch {
        return null;
      }
    })();
    // What the recorder holds: its tokens, or the reason it signed out.
    type Held = { tokens: RecorderTokens | null; signedOut: string | null };
    const heldFrom = (flow: FlowResult): Held => ({
      tokens: flow.access && flow.refresh ? { server: cfg.baseURL, access: flow.access, refresh: flow.refresh } : null,
      signedOut: null,
    });
    // null when the module is missing or nothing is held. The stand-in's first
    // request is delivered; dropped after the server's whole reply is read;
    // garbled: the server's whole reply is read and the recorder gets its status
    // with an empty body, the status recorded in `garbled`; or hung: never sent
    // to the server, and ended only when the request's own signal or `limit`
    // aborts, with `hung` recording which ended it and after how long. With `via`,
    // every request goes to that instance's handler instead of this server.
    const hung: { by: string | null; ms: number | null } = { by: null, ms: null };
    const garbled: { status: number | null } = { status: null };
    const recorderRefresh = async (held: Held, first: "deliver" | "drop" | "garble" | "hang", limit?: AbortSignal, via?: ReturnType<typeof createAuth>) => {
      if (!refreshModule || !held.tokens) return null;
      const realFetch = globalThis.fetch;
      let mode = first;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (!url.startsWith(cfg.baseURL)) throw new Error(`stand-in: a request outside ${cfg.baseURL}: ${url}`);
        if (mode === "hang") {
          mode = "deliver";
          const started = Date.now();
          const signal = init?.signal;
          return new Promise<Response>((_, reject) => {
            const end = (by: string, reason: unknown) => {
              if (hung.by !== null) return;
              hung.by = by;
              hung.ms = Date.now() - started;
              reject(reason);
            };
            signal?.addEventListener("abort", () => end("the request's signal", signal.reason));
            limit?.addEventListener("abort", () => end("the check's limit", limit.reason));
          });
        }
        const res = via ? await via.handler(new Request(url, init)) : await realFetch(base + url.slice(cfg.baseURL.length), init);
        if (mode === "garble") {
          mode = "deliver";
          await res.arrayBuffer();
          garbled.status = res.status;
          return new Response("", { status: res.status, headers: res.headers });
        }
        if (mode !== "drop") return res;
        mode = "deliver";
        await res.arrayBuffer();
        throw new TypeError("fetch failed", { cause: Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" }) });
      }) as typeof fetch;
      try {
        return await refreshModule.refreshCaptureTokens(held.tokens, recorder.clientId, {
          signOut: (reason) => {
            held.tokens = null;
            held.signedOut = reason;
          },
          store: (tokens) => {
            held.tokens = tokens;
          },
        });
      } finally {
        globalThis.fetch = realFetch;
      }
    };
    const F = await makeUser("frank", "member");

    const deliveredFlow = await recFlow(F);
    const delivered = heldFrom(deliveredFlow);
    const deliveredRefreshed = await recorderRefresh(delivered, "deliver");
    record(
      deliveredRefreshed === "refreshed" && !!delivered.tokens && delivered.signedOut === null,
      "recorder refresh, the control: with every reply delivered, the recorder's refresh stores new tokens and it stays signed in",
      `flow error ${deliveredFlow.error} at ${deliveredFlow.step}; module ${refreshModule ? "loaded" : "missing"}; refreshed ${deliveredRefreshed}; signed out ${delivered.signedOut}`,
    );

    const lostFlow = await recFlow(F);
    const lost = heldFrom(lostFlow);
    const firstRefresh = await recorderRefresh(lost, "drop");
    const { rows: windowRows } = await pool.query<{ until: Date | null }>(
      `select max("rotationReplayExpiresAt") as until from "oauthRefreshToken"
        where "clientId" = $1 and "userId" = (select id from auth_user where email = $2)`,
      [recorder.clientId, F.email],
    );
    const windowEnd = windowRows[0]?.until ?? null;
    if (windowEnd) {
      while (Date.now() <= windowEnd.getTime()) await new Promise((resolve) => setTimeout(resolve, windowEnd.getTime() - Date.now() + 1));
    }
    const nextRefresh = windowEnd ? await recorderRefresh(lost, "deliver") : null;
    record(
      !!windowEnd && nextRefresh === "refreshed" && !!lost.tokens && lost.signedOut === null,
      "recorder refresh, a reply lost on the network: the server answers and the reply is dropped; at the recorder's next refresh, after the server's reuse window, it is still signed in (no invalid_grant)",
      `flow error ${lostFlow.error} at ${lostFlow.step}; first refresh ${firstRefresh}; reuse window until ${windowEnd?.toISOString() ?? "(none recorded)"}; next refresh ${nextRefresh}; signed out ${lost.signedOut}`,
    );

    // A refresh whose first request is never answered. The check's own limit,
    // 12 seconds, longer than the recorder's 8-second refresh timeout, ends the
    // hung request if nothing else does, so the case reports instead of hanging.
    const hungFlow = await recFlow(F);
    const hungHeld = heldFrom(hungFlow);
    const hungRefresh = await recorderRefresh(hungHeld, "hang", AbortSignal.timeout(12_000));
    record(
      hung.by === "the request's signal" && hungRefresh === "refreshed" && !!hungHeld.tokens && hungHeld.signedOut === null,
      "recorder refresh, a request never answered: the recorder ends it at its own timeout, retries, and is refreshed and still signed in",
      `flow error ${hungFlow.error} at ${hungFlow.step}; hung request ended by ${hung.by} after ${hung.ms} ms; refresh ${hungRefresh}; signed out ${hungHeld.signedOut}`,
    );

    // A refresh whose first reply reaches the recorder as a 2xx with a body that
    // can't be read, after the server has answered it in full.
    const garbledFlow = await recFlow(F);
    const garbledHeld = heldFrom(garbledFlow);
    const garbledRefresh = await recorderRefresh(garbledHeld, "garble");
    record(
      garbled.status !== null && garbled.status >= 200 && garbled.status < 300 && garbledRefresh === "refreshed" && !!garbledHeld.tokens && garbledHeld.signedOut === null,
      "recorder refresh, a 2xx reply whose body can't be read: the recorder retries at once, and is refreshed and still signed in",
      `flow error ${garbledFlow.error} at ${garbledFlow.step}; server answered ${garbled.status}; refresh ${garbledRefresh}; signed out ${garbledHeld.signedOut}`,
    );

    // ---- lost-reply recovery (SAA-251, src/auth/refresh-recovery.ts) ---------
    // A refresh token presented after its reuse window, when the reply that
    // rotated it was lost. The rotations here are made by a second instance whose
    // window is 2 seconds (createAuth's control), so each case gets past a window
    // in about 3 seconds instead of 31. A reply "lost" is one this check asks for
    // and throws away, so the holder keeps the token it presented. Each case has
    // its own member: a family is one client and one user, and several of these
    // cases delete theirs.
    //
    // Waits 301 seconds first, past the sign-in rate limit's window (10 per 5
    // minutes, auth/auth.ts) and so past the token endpoint's 60 seconds too:
    // each case's member signs in once, and its recorder sign-in is a token
    // request to this server.
    await new Promise((resolve) => setTimeout(resolve, 301_000));
    const shortAuth = createAuth(cfg, { refreshTokenReuseInterval: 2 });
    type TokenReply = { status: number; json: any };
    const tokenVia = async (refresh: string | undefined, via: "short" | "server" = "short"): Promise<TokenReply> => {
      const form = { grant_type: "refresh_token", refresh_token: refresh ?? "", client_id: recorder.clientId, resource: cfg.captureResource };
      if (via === "server") {
        const r = await http("POST", "/api/auth/oauth2/token", { form });
        return { status: r.status, json: r.json };
      }
      const res = await shortAuth.handler(
        new Request(`${cfg.baseURL}/api/auth/oauth2/token`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", origin: cfg.baseURL },
          body: new URLSearchParams(form),
        }),
      );
      const text = await res.text();
      let json: any = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
      return { status: res.status, json };
    };
    // A member with a password login and nothing else; the recorder sign-in is
    // the case's own.
    const recoveryMember = async (label: string): Promise<{ who: Who; userId: string | null }> => {
      const email = `${label}-${tag}@clipwise.test`;
      const member = await addMember({ email, role: "member", name: `Check ${label}` });
      await createPasswordLogin(email, `Check ${label}`, PASSWORD);
      return { who: { email, memberId: member.id, token: "", refresh: null }, userId: await userIdOf(email) };
    };
    type FamilyRow = { token: string; revoked: Date | null; until: Date | null };
    const familyOf = async (userId: string | null): Promise<FamilyRow[]> =>
      (
        await pool.query<FamilyRow>(
          `select token, revoked, "rotationReplayExpiresAt" as until from "oauthRefreshToken" where "clientId" = $1 and "userId" = $2`,
          [recorder.clientId, userId],
        )
      ).rows;
    // Until every reuse window in the family has passed.
    const pastWindows = async (userId: string | null) => {
      const ends = (await familyOf(userId)).map((r) => r.until?.getTime() ?? 0);
      const end = Math.max(0, ...ends);
      while (Date.now() <= end) await new Promise((resolve) => setTimeout(resolve, end - Date.now() + 1));
    };
    // The stored form of a refresh token (oauth-provider utils defaultHasher).
    const storedForm = (refresh: string | undefined) => createHash("sha256").update(refresh ?? "").digest("base64url");
    // Intact: the family still has its rows, exactly one of them live, and the
    // live one is the token the holder now has.
    const describeFamily = (rows: FamilyRow[], held: string | undefined) => {
      const live = rows.filter((r) => r.revoked === null);
      return {
        intact: rows.length >= 2 && live.length === 1 && live[0].token === storedForm(held),
        text: `${rows.length} rows, ${live.length} live${live.length === 1 ? (live[0].token === storedForm(held) ? " (the one held)" : " (not the one held)") : ""}`,
      };
    };

    // R1. The reply is lost; the original is presented after the window, and its
    // successor was never used: refreshed, signed in, the family intact.
    {
      const { who, userId } = await recoveryMember("rena");
      const flow = await recFlow(who);
      const held = heldFrom(flow);
      const lost = await tokenVia(held.tokens?.refresh);
      await pastWindows(userId);
      const outcome = await recorderRefresh(held, "deliver", undefined, shortAuth);
      const fam = describeFamily(await familyOf(userId), held.tokens?.refresh);
      const recovered = await recoveryCount(userId);
      record(
        lost.status === 200 && outcome === "refreshed" && held.signedOut === null && fam.intact && recovered === 1,
        "refresh recovery: a reply lost, the original presented after the window with its successor unused: refreshed, still signed in, the family intact",
        `recorder sign-in ${flow.step}${flow.error ? ` (${flow.error})` : ""}; lost refresh ${lost.status}; recorder ${outcome}; signed out ${held.signedOut}; family ${fam.text}; recoveries ${recovered}`,
      );
    }

    // R2. The recovery's own reply is lost too, and the original is presented
    // again: recovered again through the chain (original, its successor rotated
    // by a recovery for it, that one's successor unused), the family intact.
    {
      const { who, userId } = await recoveryMember("rhea");
      const flow = await recFlow(who);
      const held = heldFrom(flow);
      const lost = await tokenVia(held.tokens?.refresh);
      await pastWindows(userId);
      const lostRecovery = await tokenVia(held.tokens?.refresh);
      await pastWindows(userId);
      const outcome = await recorderRefresh(held, "deliver", undefined, shortAuth);
      const fam = describeFamily(await familyOf(userId), held.tokens?.refresh);
      const recovered = await recoveryCount(userId);
      record(
        lost.status === 200 && lostRecovery.status === 200 && outcome === "refreshed" && held.signedOut === null && fam.intact && recovered === 2,
        "refresh recovery: the recovery's reply lost as well, the original presented again: recovered again through the chain, still signed in, the family intact",
        `recorder sign-in ${flow.step}${flow.error ? ` (${flow.error})` : ""}; lost refresh ${lost.status}; lost recovery ${lostRecovery.status} ${lostRecovery.json?.error ?? ""}; recorder ${outcome}; signed out ${held.signedOut}; family ${fam.text}; recoveries ${recovered}`,
      );
    }

    // C1 (control). The successor is used by an ordinary refresh, then the
    // original is presented after the window: two holders, so 400 and the family
    // deleted, as before the recovery existed.
    {
      const { who, userId } = await recoveryMember("ruth");
      const flow = await recFlow(who);
      const held = heldFrom(flow);
      const lost = await tokenVia(held.tokens?.refresh);
      const used = await tokenVia(lost.json?.refresh_token);
      await pastWindows(userId);
      const outcome = await recorderRefresh(held, "deliver", undefined, shortAuth);
      const rows = await familyOf(userId);
      const recovered = await recoveryCount(userId);
      record(
        lost.status === 200 && used.status === 200 && outcome === "signed-out" && held.signedOut === "refresh 400 invalid_grant" && rows.length === 0 && recovered === 0,
        "refresh recovery, control: the successor used by an ordinary refresh, then the original presented after the window: 400 invalid_grant and the family deleted",
        `recorder sign-in ${flow.step}${flow.error ? ` (${flow.error})` : ""}; lost refresh ${lost.status}; successor used ${used.status}; recorder ${outcome} (${held.signedOut}); family ${rows.length} rows; recoveries ${recovered}`,
      );
    }

    // C2 (control, recover once). A token that a recovery rotated is presented
    // after its window: it is a link, not an original, so 400 and the family
    // deleted. (Before the recovery exists, the recovery step here already
    // deletes the family, and this line passes on that.)
    {
      const { who, userId } = await recoveryMember("rosa");
      const flow = await recFlow(who);
      const held = heldFrom(flow);
      const lost = await tokenVia(held.tokens?.refresh);
      const successor: string | undefined = lost.json?.refresh_token;
      await pastWindows(userId);
      const recovery = await tokenVia(held.tokens?.refresh);
      await pastWindows(userId);
      const link = await tokenVia(successor);
      const rows = await familyOf(userId);
      record(
        lost.status === 200 && link.status === 400 && link.json?.error === "invalid_grant" && rows.length === 0,
        "refresh recovery, control: a token rotated by a recovery, presented after its window, is not recovered: 400 invalid_grant and the family deleted",
        `recorder sign-in ${flow.step}${flow.error ? ` (${flow.error})` : ""}; lost refresh ${lost.status}; recovery ${recovery.status}; link presented ${link.status} ${link.json?.error ?? ""}; family ${rows.length} rows`,
      );
    }

    // C3 (control). The chain has an ordinary rotation in it: the original is
    // recovered once, the holder then refreshes normally with what the recovery
    // gave, and the original is presented again: 400 and the family deleted.
    {
      const { who, userId } = await recoveryMember("rita");
      const flow = await recFlow(who);
      const held = heldFrom(flow);
      const lost = await tokenVia(held.tokens?.refresh);
      await pastWindows(userId);
      const recovery = await tokenVia(held.tokens?.refresh);
      const ordinary = await tokenVia(recovery.json?.refresh_token);
      await pastWindows(userId);
      const original = await tokenVia(held.tokens?.refresh);
      const rows = await familyOf(userId);
      record(
        lost.status === 200 && original.status === 400 && original.json?.error === "invalid_grant" && rows.length === 0,
        "refresh recovery, control: a chain with an ordinary rotation in it, the original presented again: 400 invalid_grant and the family deleted",
        `recorder sign-in ${flow.step}${flow.error ? ` (${flow.error})` : ""}; lost refresh ${lost.status}; recovery ${recovery.status}; ordinary refresh ${ordinary.status}; original presented ${original.status} ${original.json?.error ?? ""}; family ${rows.length} rows`,
      );
    }

    // C4 (control, inside the window). A reply lost and the token presented
    // again inside the 30-second window of this server: the library's replay
    // answers, with the same new refresh token, and no recovery is recorded.
    // Neither are any for F after the drop, hang and garble cases above.
    {
      const { who, userId } = await recoveryMember("rina");
      const flow = await recFlow(who);
      const held = heldFrom(flow);
      const lost = await tokenVia(held.tokens?.refresh, "server");
      const outcome = await recorderRefresh(held, "deliver");
      const recovered = await recoveryCount(userId);
      const recoveredF = await recoveryCount(await userIdOf(F.email));
      record(
        lost.status === 200 && outcome === "refreshed" && held.tokens?.refresh === lost.json?.refresh_token && recovered === 0 && recoveredF === 0,
        "refresh recovery, control: inside the reuse window the library's replay answers with the same tokens, and no recovery is recorded",
        `recorder sign-in ${flow.step}${flow.error ? ` (${flow.error})` : ""}; lost refresh ${lost.status}; recorder ${outcome}; same refresh token ${held.tokens?.refresh === lost.json?.refresh_token}; recoveries ${recovered}, F's ${recoveredF}`,
      );
    }
  } finally {
    server.close();
    await cleanup(acc);
  }
}

main()
  .catch((err) => {
    failed++;
    total++;
    process.stderr.write(`FAIL check-access crashed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  })
  .finally(async () => {
    process.stdout.write(`\n${total - failed}/${total} passed\n`);
    await pool.end();
    process.exit(failed === 0 ? 0 : 1);
  });
