/**
 * The public MCP address: a standard MCP client signs in by itself (discovery, registration, PKCE, tokens) with a
 * one-time code, and a stranger gets nothing. Real Inbox server and store in a temp data dir; the public https name is
 * the Host header a funnel hands on, Tailscale is scripted.
 *
 * What regresses if this fails: an agent outside the tailnet cannot connect; the public address reaches a window route
 * or a GO; a code or token works twice, for another agent, after removal, or without its proof.
 */
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auth, Client, StreamableHTTPClientTransport, type OAuthClientProvider } from "@modelcontextprotocol/client";
import { TAGGED_HOST, taggedTailscale } from "../../tests/helpers/inbox-tagged-tailscale";
import { startInboxServer } from "./inbox";
import { INBOX_AGENT_MCP_PATH } from "./inbox-agent-mcp";
import { createInboxAgentOauth, INBOX_AGENT_OAUTH_FILE } from "./inbox-agent-oauth";

type Json = Record<string, any>;
const ORIGIN = "https://hub.example.com:8443";
const MCP = `${ORIGIN}${INBOX_AGENT_MCP_PATH}`;
const CALLBACK = "https://agent.example.net/callback";
const ADA = "ada@example.com";
const PLAN = "# Release plan\n";
const VERIFIER = "v".repeat(50);
const challengeOf = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");
const ENV = ["PLANNOTATOR_DATA_DIR", "PLANNOTATOR_INBOX_TAILSCALE", "PLANNOTATOR_INBOX_AGENT_MCP", "PLANNOTATOR_RELAY_URL", "PLANNOTATOR_INBOX_AGENT_MCP_PUBLIC_URL", "PLANNOTATOR_INBOX_AGENT_MCP_PUBLIC_PORT"] as const;
const saved = ENV.map((name) => [name, process.env[name]] as const);
const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function freePort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port!;
  probe.stop(true);
  return port;
}

async function world() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "plannotator-agent-public-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  mkdirSync(dataDir);
  const port = freePort();
  writeFileSync(
    join(dataDir, "config.json"),
    JSON.stringify({ inboxTailscale: true, inboxTailscaleAllow: [ADA], inboxDeciders: { ada: ADA }, inboxAgentMcp: true, inboxAgentMcpPublicUrl: ORIGIN, inboxAgentMcpPublicPort: port }),
  );
  for (const name of ENV) delete process.env[name];
  process.env.PLANNOTATOR_DATA_DIR = dataDir;
  const server = await startInboxServer({ dataDir, binaryPath: null, phones: false, tailscale: taggedTailscale() });
  cleanups.push(() => server.stop());

  /** A request as the funnel hands it on. */
  const outside = (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (!headers.has("Host")) headers.set("Host", new URL(ORIGIN).host);
    return fetch(`http://127.0.0.1:${port}${path}`, { redirect: "manual", ...init, headers });
  };
  const outsideFetch = (url: string | URL, init?: RequestInit) => {
    const to = new URL(String(url));
    expect(to.origin).toBe(ORIGIN);
    return outside(`${to.pathname}${to.search}`, init);
  };
  const window = async (path: string, body: Json) => {
    const response = await fetch(`http://127.0.0.1:${server.port}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ serverSession: server.serverSession, ...body }) });
    return (await response.json()) as Json;
  };
  const pair = async (name = "Far builder") => {
    const made = await window("/api/inbox/cloud-agents", { name, preset: "other" });
    return { session: made.agent.session as string, ...(made.setup.public as { url: string; code: string }), setup: made.setup as Json };
  };
  const form = (path: string, fields: Record<string, string>) => outside(path, { method: "POST", body: new URLSearchParams(fields) });
  const register = async (redirects: unknown = [CALLBACK]) =>
    outside("/oauth/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_name: "Agent <b>app</b>", redirect_uris: redirects }) });
  const ask = (client: string, extra: Record<string, string> = {}) => ({ response_type: "code", client_id: client, redirect_uri: CALLBACK, state: "s1", code_challenge: challengeOf(VERIFIER), code_challenge_method: "S256", ...extra });
  const signIn = async (code: string, client?: string) => {
    const id = client ?? ((await (await register()).json()) as Json).client_id;
    const answer = await form("/oauth/authorize", { ...ask(id), connect_code: code });
    return { client: id as string, answer, code: answer.status === 303 ? new URL(answer.headers.get("Location")!).searchParams.get("code")! : "" };
  };
  const tokens = async (fields: Record<string, string>) => {
    const response = await form("/oauth/token", fields);
    return { status: response.status, json: (await response.json()) as Json };
  };
  const redeem = (client: string, code: string, extra: Record<string, string> = {}) => tokens({ grant_type: "authorization_code", client_id: client, code, code_verifier: VERIFIER, redirect_uri: CALLBACK, ...extra });
  const initialize = async (token?: string) =>
    (
      await outside(INBOX_AGENT_MCP_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } } }),
      })
    ).status;
  return { server, dataDir, port, outside, outsideFetch, window, pair, form, register, ask, signIn, tokens, redeem, initialize };
}

test("a standard MCP client signs in by itself with the one-time code, asks a named person and reads the receipt", async () => {
  const w = await world();
  const agent = await w.pair();
  expect(agent.url).toBe(MCP);
  const kept: Json = {};
  const provider: OAuthClientProvider = {
    redirectUrl: CALLBACK,
    clientMetadata: { client_name: "Agent app", redirect_uris: [CALLBACK] },
    clientInformation: () => kept.client,
    saveClientInformation: (client) => void (kept.client = client),
    tokens: () => kept.tokens,
    saveTokens: (next) => void (kept.tokens = next),
    redirectToAuthorization: (url) => void (kept.url = url),
    saveCodeVerifier: (verifier) => void (kept.verifier = verifier),
    codeVerifier: () => kept.verifier,
  };
  expect(await auth(provider, { serverUrl: MCP, fetchFn: w.outsideFetch as typeof fetch })).toBe("REDIRECT");
  const signIn = kept.url as URL;
  const page = await w.outsideFetch(signIn);
  expect([page.status, page.headers.get("X-Frame-Options")]).toEqual([200, "DENY"]);
  expect(await page.text()).toContain("agent.example.net");
  const back = await w.form("/oauth/authorize", { ...Object.fromEntries(signIn.searchParams), connect_code: agent.code });
  const to = new URL(back.headers.get("Location")!);
  expect([back.status, to.origin + to.pathname, to.searchParams.get("iss")]).toEqual([303, CALLBACK, ORIGIN]);
  expect(await auth(provider, { serverUrl: MCP, authorizationCode: to.searchParams.get("code")!, iss: ORIGIN, fetchFn: w.outsideFetch as typeof fetch })).toBe("AUTHORIZED");

  const client = new Client({ name: "far-agent", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(MCP), { authProvider: provider, fetch: w.outsideFetch as typeof fetch }));
  cleanups.push(() => client.close());
  const call = async (name: string, args: Json = {}) => (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; structuredContent: Json };
  expect((await call("whoami")).content[0]!.text).toContain("You are Far builder");
  const sent = await call("send_message", { body: "The release plan is ready.", attachments: [{ name: "release-plan.md", data: Buffer.from(PLAN).toString("base64") }], approval: "release-plan.md", decider: "ada", action: "merge pull request 12" });
  const { message_id, thread_id } = sent.structuredContent;

  // Ada answers over the tailnet, as ever.
  const host = `${TAGGED_HOST}:${w.server.port}`;
  const ada = (path: string, body?: Json) =>
    fetch(`http://127.0.0.1:${w.server.tailscale.listenerPort()}${path}`, {
      method: body ? "POST" : "GET",
      headers: { Host: host, "Tailscale-User-Login": ADA, ...(body ? { "Content-Type": "application/json", Origin: `https://${host}` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const asked = ((await (await ada(`/api/inbox/threads/${thread_id}`)).json()) as Json).thread.messages[0];
  const answer = { serverSession: w.server.serverSession, questions: [], words: "GO: release-plan.md.", idempotency_key: "go", attachment_verdict: { attachment_id: asked.attachments[0].id, sha256: createHash("sha256").update(PLAN).digest("hex"), verdict: "approved" } };
  // The agent's token gives no GO here, whatever login it claims.
  const forged = await w.outside(`/api/inbox/messages/${message_id}/reply`, { method: "POST", headers: { Authorization: `Bearer ${kept.tokens.access_token}`, "Tailscale-User-Login": ADA, "Content-Type": "application/json" }, body: JSON.stringify(answer) });
  expect(forged.status).toBe(404);
  expect((await ada(`/api/inbox/messages/${message_id}/reply`, answer)).status).toBe(200);
  expect((await call("read_thread", { thread_id })).content[0]!.text).toMatch(/Decision receipt msg_\w+: GO by ada/);
});

test("only a sign-in opens the public address: the token of the agent's tailnet pairing does not", async () => {
  const w = await world();
  const { setup } = await w.pair();
  const { headers } = JSON.parse(setup.json).mcpServers["plannotator-inbox"] as { headers: { Authorization: string } };
  const pairing = headers.Authorization.replace("Bearer ", "");
  expect(pairing).toStartWith("tok_");
  expect(await w.initialize(pairing)).toBe(401);
});

test("two agents signed in at the public address reach their own threads only, and removing one leaves the other", async () => {
  const w = await world();
  const agent = async (name: string) => {
    const paired = await w.pair(name);
    const { client: id, code } = await w.signIn(paired.code);
    const { access_token } = (await w.redeem(id, code)).json;
    const client = new Client({ name, version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(MCP), { requestInit: { headers: { Authorization: `Bearer ${access_token}` } }, fetch: w.outsideFetch as typeof fetch }));
    cleanups.push(() => client.close());
    const call = async (tool: string, args: Json = {}) => (await client.callTool({ name: tool, arguments: args })) as { isError?: boolean; content: { text: string }[]; structuredContent: Json };
    return { client, call, session: paired.session };
  };
  const first = await agent("Kestrel");
  const second = await agent("Second");
  expect((await second.client.listTools()).tools.map((tool) => tool.name).sort()).toEqual(["fetch_file", "read_thread", "send_message", "whoami"]);
  const { thread_id, message_id } = (await first.call("send_message", { subject: "Zebra launch", body: "The zebra plan.", attachments: [{ name: "zebra.md", data: Buffer.from("# Zebra\n").toString("base64") }] })).structuredContent;

  const tries: [string, Json][] = [
    ["read_thread", { thread_id }],
    ["read_thread", { message_id }],
    ["send_message", { reply_to: message_id, body: "Let me in." }],
    ["fetch_file", { message_id, file: "zebra.md" }],
    ["search", { query: "zebra" }],
  ];
  for (const [tool, args] of tries) expect([tool, (await second.call(tool, args)).isError]).toEqual([tool, true]);
  expect(JSON.stringify([await second.call("whoami"), await second.call("read_thread")])).not.toMatch(/zebra|kestrel/i);

  // A person tags the second agent: that thread and its file open to it.
  await w.window(`/api/inbox/messages/${message_id}/reply`, { questions: [], words: "Second, please look.", idempotency_key: "tag", tags: [{ host: "cloud", session: second.session }] });
  expect((await second.call("read_thread", { thread_id })).content[0]!.text).toContain("Second, please look.");
  expect((await second.call("fetch_file", { message_id, file: "zebra.md" })).isError).toBeFalsy();

  await w.window(`/api/inbox/cloud-agents/${first.session}/remove`, {});
  await expect(first.call("whoami")).rejects.toThrow();
  expect((await second.call("whoami")).content[0]!.text).toContain("You are Second");
});

test("nothing else is behind the public address, and only its own name is answered", async () => {
  const w = await world();
  const { code } = await w.pair();
  const { client, code: authCode } = await w.signIn(code);
  const { access_token } = (await w.redeem(client, authCode)).json;
  const headers = { Authorization: `Bearer ${access_token}`, "Tailscale-User-Login": ADA, "X-Forwarded-For": "127.0.0.1" };
  for (const path of ["/", "/mcp", "/api/inbox/threads", "/api/inbox/cloud-agents", "/api/inbox/agent/call", "/api/inbox/device/threads", `${INBOX_AGENT_MCP_PATH}/../../threads`, "/oauth", "/.well-known/openid-configuration"]) {
    for (const method of ["GET", "POST"]) expect([path, method, (await w.outside(path, { method, headers })).status]).toEqual([path, method, 404]);
  }
  expect((await w.outside(INBOX_AGENT_MCP_PATH, { method: "POST", headers: { ...headers, Host: `127.0.0.1:${w.port}` } })).status).toBe(403);
  const unsigned = await w.outside(INBOX_AGENT_MCP_PATH, { method: "POST", headers: { "Tailscale-User-Login": ADA }, body: "{}" });
  expect(unsigned.status).toBe(401);
  expect(unsigned.headers.get("WWW-Authenticate")).toBe(`Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource${INBOX_AGENT_MCP_PATH}"`);
});

test("a one-time code works once, only for its own agent, and not when it is guessed or replaced", async () => {
  const w = await world();
  const first = await w.pair();
  expect((await w.signIn("wrong")).answer.status).toBe(403);
  const used = await w.signIn(first.code);
  expect(used.answer.status).toBe(303);
  expect((await w.signIn(first.code)).answer.status).toBe(403);

  const second = await w.pair("Second");
  const again = await w.window(`/api/inbox/cloud-agents/${second.session}/pairing`, {});
  expect((await w.signIn(second.code)).answer.status).toBe(403);
  const { client, code } = await w.signIn(again.setup.public.code);
  const { access_token } = (await w.redeem(client, code)).json;
  expect(await w.initialize(access_token)).toBe(200);
});

test("a code needs its proof, its client and its first use; using it twice ends what it gave", async () => {
  const w = await world();
  const { code } = await w.pair();
  const { client, code: authCode } = await w.signIn(code);
  const other = ((await (await w.register()).json()) as Json).client_id;
  const otherRedirect = ((await (await w.register(["https://other.example.net/cb"])).json()) as Json).client_id;
  expect(other).toBe(client);
  expect((await w.redeem(client, authCode, { code_verifier: "w".repeat(50) })).json.error).toBe("invalid_grant");
  expect((await w.redeem(otherRedirect, authCode)).json.error).toBe("invalid_grant");
  expect((await w.redeem(client, authCode, { redirect_uri: "https://other.example.net/cb" })).json.error).toBe("invalid_grant");
  expect((await w.redeem(client, authCode, { resource: "https://elsewhere.example/mcp" })).json.error).toBe("invalid_target");
  const good = await w.redeem(client, authCode, { resource: MCP });
  expect(good.status).toBe(200);
  expect(await w.initialize(good.json.access_token)).toBe(200);
  expect((await w.redeem(client, authCode)).json.error).toBe("invalid_grant");
  expect(await w.initialize(good.json.access_token)).toBe(401);
});

test("a sign-in goes only to an address the client registered, and only with PKCE", async () => {
  const w = await world();
  const { client_id } = (await (await w.register()).json()) as Json;
  const open = (extra: Record<string, string>, id = client_id) => w.outside(`/oauth/authorize?${new URLSearchParams(w.ask(id, extra))}`);
  const refused = await open({ redirect_uri: "https://evil.example/cb" });
  expect([refused.status, refused.headers.get("Location")]).toEqual([400, null]);
  expect((await open({}, `${client_id}x`)).status).toBe(400);
  expect((await open({}, `${Buffer.from(JSON.stringify({ n: "x", r: ["https://evil.example/cb"] })).toString("base64url")}.${client_id.split(".")[1]}`)).status).toBe(400);
  const plain = await open({ code_challenge_method: "plain" });
  expect(new URL(plain.headers.get("Location")!).searchParams.get("error")).toBe("invalid_request");
  for (const bad of [[], ["http://agent.example.net/cb"], ["javascript:alert(1)"], ["https://a.example/#x"], ["https://u:p@a.example/"], "https://a.example/"]) expect((await w.register(bad)).status).toBe(400);
  const page = await (await open({ state: '"><script>alert(1)</script>' })).text();
  expect(page).not.toContain("<script>");
  expect(page).not.toContain("<b>app</b>");
});

test("a removed agent is out at once, also with a token it could still refresh", async () => {
  const w = await world();
  const agent = await w.pair();
  const { client, code } = await w.signIn(agent.code);
  const { access_token, refresh_token } = (await w.redeem(client, code)).json;
  expect(await w.initialize(access_token)).toBe(200);
  await w.window(`/api/inbox/cloud-agents/${agent.session}/remove`, {});
  expect(await w.initialize(access_token)).toBe(401);
  expect((await w.tokens({ grant_type: "refresh_token", client_id: client, refresh_token })).json.error).toBe("invalid_grant");
});

test("tokens run out, change at each refresh, survive a restart, and an old refresh token ends the sign-in", async () => {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "plannotator-agent-oauth-")));
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  mkdirSync(join(dataDir, "inbox"));
  let at = 1_000_000;
  const start = () => createInboxAgentOauth({ dataDir, origin: ORIGIN, resource: MCP, agentName: (id) => (id === "dev_1" ? "Far builder" : null), now: () => at });
  let oauth = start();
  const post = async (path: string, body: BodyInit) => {
    const response = (await oauth.handle(new Request(`${ORIGIN}${path}`, { method: "POST", body }), new URL(`${ORIGIN}${path}`)))!;
    return { response, json: response.headers.get("Content-Type")?.includes("json") ? ((await response.json()) as Json) : {} };
  };
  const { client_id } = (await post("/oauth/register", JSON.stringify({ redirect_uris: [CALLBACK] }))).json;
  const page = (code: string) => post("/oauth/authorize", new URLSearchParams({ response_type: "code", client_id, redirect_uri: CALLBACK, code_challenge: challengeOf(VERIFIER), code_challenge_method: "S256", connect_code: code }));
  const late = oauth.connectCode("dev_1");
  at += 15 * 60_000;
  expect((await page(late)).response.status).toBe(403);
  const location = new URL((await page(oauth.connectCode("dev_1"))).response.headers.get("Location")!);
  const first = (await post("/oauth/token", new URLSearchParams({ grant_type: "authorization_code", client_id, code: location.searchParams.get("code")!, code_verifier: VERIFIER }))).json;
  expect(oauth.deviceOf(first.access_token)).toBe("dev_1");

  const text = readFileSync(join(dataDir, "inbox", INBOX_AGENT_OAUTH_FILE), "utf8");
  for (const token of [first.access_token, first.refresh_token]) expect(text).not.toContain(token);
  expect(statSync(join(dataDir, "inbox", INBOX_AGENT_OAUTH_FILE)).mode & 0o777).toBe(0o600);

  oauth = start();
  expect(oauth.deviceOf(first.access_token)).toBe("dev_1");
  at += 60 * 60_000;
  expect(oauth.deviceOf(first.access_token)).toBeNull();
  const refresh = async (refresh_token: string) => (await post("/oauth/token", new URLSearchParams({ grant_type: "refresh_token", client_id, refresh_token }))).json;
  const second = await refresh(first.refresh_token);
  expect(oauth.deviceOf(second.access_token)).toBe("dev_1");
  // The answer was lost: the same token again, right away, still works.
  const third = await refresh(first.refresh_token);
  expect(oauth.deviceOf(third.access_token)).toBe("dev_1");
  at += 60_000;
  expect((await refresh(first.refresh_token)).error).toBe("invalid_grant");
  expect(oauth.deviceOf(third.access_token)).toBeNull();
  expect((await refresh(third.refresh_token)).error).toBe("invalid_grant");

  // Two refreshes later the first token still ends the sign-in; one that only looks like it does not.
  const again = new URL((await page(oauth.connectCode("dev_1"))).response.headers.get("Location")!);
  const r0 = (await post("/oauth/token", new URLSearchParams({ grant_type: "authorization_code", client_id, code: again.searchParams.get("code")!, code_verifier: VERIFIER }))).json;
  const r2 = await refresh((await refresh(r0.refresh_token)).refresh_token);
  expect((await refresh(`${r0.refresh_token.slice(0, -4)}AAAA`)).error).toBe("invalid_grant");
  expect(oauth.deviceOf(r2.access_token)).toBe("dev_1");
  expect((await refresh(r0.refresh_token)).error).toBe("invalid_grant");
  expect(oauth.deviceOf(r2.access_token)).toBeNull();
});

test("without a public address nothing listens and no code is shown", async () => {
  const w = await world();
  await w.server.stop();
  process.env.PLANNOTATOR_INBOX_AGENT_MCP_PUBLIC_URL = "off";
  process.env.PLANNOTATOR_INBOX_AGENT_MCP = "1";
  const server = await startInboxServer({ dataDir: w.dataDir, binaryPath: null, phones: false, tailscale: taggedTailscale() });
  cleanups.push(() => server.stop());
  expect(await w.outside("/").then(() => "answered", () => "closed")).toBe("closed");
  const made = (await (await fetch(`http://127.0.0.1:${server.port}/api/inbox/cloud-agents`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ serverSession: server.serverSession, name: "Near", preset: "other" }) })).json()) as Json;
  expect(made.setup.kind).toBe("mcp");
  expect(made.setup.public).toBeUndefined();
});
