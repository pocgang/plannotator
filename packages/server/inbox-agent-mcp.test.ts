/**
 * A paired agent on another computer, by MCP over the tailnet, with a standard MCP client and no relay: real Inbox
 * server and store in a temp data dir, the `tailscale` CLI scripted, "through serve" as the headers serve sets.
 *
 * What regresses if this fails: an agent elsewhere cannot connect without a relay; the tailnet reaches more than this
 * one door; a request without a live token gets in; an agent answers a decision meant for a person; the Inbox calls a
 * relay nobody named.
 */
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { TAGGED_HOST, taggedTailscale } from "../../tests/helpers/inbox-tagged-tailscale";
import { startInboxServer } from "./inbox";
import { INBOX_AGENT_MCP_PATH } from "./inbox-agent-mcp";
import { INBOX_RELAY_FILE, readRelayFile, relayUrl } from "./inbox-relay";

type Json = Record<string, any>;
const ADA = "ada@example.com";
const PLAN = "# Release plan\n\nShip version 1.\n";
const ENV = ["PLANNOTATOR_DATA_DIR", "PLANNOTATOR_INBOX_TAILSCALE", "PLANNOTATOR_INBOX_AGENT_MCP", "PLANNOTATOR_RELAY_URL"] as const;
const saved = ENV.map((name) => [name, process.env[name]] as const);
const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

async function world(config: Json = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "plannotator-agent-mcp-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  mkdirSync(dataDir);
  writeFileSync(join(dataDir, "config.json"), JSON.stringify({ inboxTailscale: true, inboxTailscaleAllow: [ADA], inboxDeciders: { ada: ADA }, inboxAgentMcp: true, ...config }));
  for (const name of ENV) delete process.env[name];
  process.env.PLANNOTATOR_DATA_DIR = dataDir;
  const server = await startInboxServer({ dataDir, binaryPath: null, phones: false, tailscale: taggedTailscale() });
  cleanups.push(() => server.stop());

  /** A request as `tailscale serve` hands it on: the served Host, and the login only where the peer has one. */
  const viaServe = (path: string, init: RequestInit = {}, login: string | null = null) => {
    const headers = new Headers(init.headers);
    headers.set("Host", `${TAGGED_HOST}:${server.port}`);
    headers.set("X-Forwarded-For", "100.64.0.9");
    if (login) headers.set("Tailscale-User-Login", login);
    return fetch(`http://127.0.0.1:${server.tailscale.listenerPort()}${path}`, { ...init, headers });
  };
  const window = async (path: string, body: Json) => {
    const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ serverSession: server.serverSession, ...body }),
    });
    return { status: response.status, json: (await response.json()) as Json };
  };
  const pair = async (name = "Far builder") => {
    const { json } = await window("/api/inbox/cloud-agents", { name, preset: "other" });
    const settings = JSON.parse(json.setup.json).mcpServers["plannotator-inbox"] as { url: string; headers: { Authorization: string } };
    return { ...settings, session: json.agent.session as string, setup: json.setup as Json, state: json.agent.link.state as string };
  };
  const connect = async (agent: { url: string; headers: { Authorization: string } }) => {
    const client = new Client({ name: "far-agent", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(agent.url), { requestInit: { headers: agent.headers }, fetch: (url, init) => viaServe(new URL(String(url)).pathname, init as RequestInit) }),
    );
    cleanups.push(() => client.close());
    const call = async (name: string, args: Json = {}) => (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[]; structuredContent: Json };
    return { client, call };
  };
  const initialize = (headers: Record<string, string>) =>
    viaServe(INBOX_AGENT_MCP_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } } }),
    });
  return { server, dataDir, viaServe, window, pair, connect, initialize };
}

const plan = { name: "release-plan.md", data: Buffer.from(PLAN).toString("base64") };
const ask = { body: "The release plan is ready.", attachments: [plan], approval: plan.name, decider: "ada", action: "merge pull request 12" };

test("a standard MCP client on another computer connects with its token, asks one named person and reads that person's receipt", async () => {
  const w = await world();
  const agent = await w.pair();
  expect(agent.url).toBe(`https://${TAGGED_HOST}:${w.server.port}${INBOX_AGENT_MCP_PATH}`);
  expect(agent.setup.claude).toContain(`claude mcp add --transport http plannotator-inbox ${agent.url} --header "Authorization: Bearer tok_`);
  expect(agent.state).toBe("waiting");

  const { client, call } = await w.connect(agent);
  const tools = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool.inputSchema as Json]));
  expect([...tools.keys()]).toEqual(expect.arrayContaining(["whoami", "fetch_file", "send_message", "read_thread"]));
  const send = tools.get("send_message")!.properties;
  expect(send.attachments.items.required).toEqual(["name", "data"]);
  expect(Object.keys(send)).toEqual(expect.arrayContaining(["project", "approval", "decider", "action"]));
  expect(Object.keys(send).filter((field) => field.startsWith("agent_") || field === "project_path")).toEqual([]);

  expect((await call("whoami")).content[0]!.text).toContain("You are Far builder");
  const sent = await call("send_message", ask);
  expect(sent.isError).toBeFalsy();
  const { message_id, thread_id } = sent.structuredContent;

  const thread = (await (await w.viaServe(`/api/inbox/threads/${thread_id}`, {}, ADA)).json()) as Json;
  const [asked] = thread.thread.messages;
  expect(asked.author).toMatchObject({ kind: "agent", name: "Far builder", session: agent.session });
  expect(asked.attachments).toHaveLength(1);
  const verdict = { attachment_id: asked.attachments[0].id, sha256: createHash("sha256").update(PLAN).digest("hex"), verdict: "approved" };
  const decide = async (headers: Record<string, string>, login: string | null) => {
    const response = await w.viaServe(`/api/inbox/messages/${message_id}/reply`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({ serverSession: w.server.serverSession, questions: [], words: "GO: release-plan.md.", attachment_verdict: verdict, idempotency_key: `d-${login}` }) }, login);
    return [response.status, ((await response.json()) as Json).code];
  };
  // The agent's own token is no person's login.
  expect(await decide(agent.headers, null)).toEqual([403, "tailnet_identity_required"]);
  expect(await decide({ Origin: `https://${TAGGED_HOST}:${w.server.port}` }, ADA)).toEqual([200, undefined]);

  const read = (await call("read_thread", { thread_id })).content[0]!.text;
  expect(read).toMatch(/Decision receipt msg_\w+: GO by ada/);
  expect(read).toContain(verdict.sha256);
});

test("without a live token nothing is served, and a removed agent is out at once", async () => {
  const w = await world();
  const agent = await w.pair();
  expect((await w.initialize({})).status).toBe(401);
  expect((await w.initialize({ Authorization: `Bearer tok_${"x".repeat(43)}` })).status).toBe(401);
  // Being let in as a person is no agent's token.
  expect((await w.viaServe(INBOX_AGENT_MCP_PATH, { method: "POST", body: "{}" }, ADA)).status).toBe(401);
  expect((await w.initialize({ ...agent.headers, Origin: "https://evil.example" })).status).toBe(403);
  expect((await w.initialize({ ...agent.headers, "Tailscale-Funnel-Request": "?1" })).status).toBe(403);
  expect((await w.initialize(agent.headers)).status).toBe(200);
  await w.window(`/api/inbox/cloud-agents/${agent.session}/remove`, {});
  expect((await w.initialize(agent.headers)).status).toBe(401);
});

test("the token opens this one door over the tailnet: no window route, no open /mcp, no device door", async () => {
  const w = await world();
  const { headers } = await w.pair();
  for (const path of ["/", "/api/inbox/threads", "/mcp", "/api/inbox/agent/call", "/api/inbox/device/threads", `${INBOX_AGENT_MCP_PATH}/x`]) {
    expect([path, (await w.viaServe(path, { headers })).status]).toEqual([path, 403]);
  }
});

test("an agent elsewhere cannot name itself, or hand over a path of this computer", async () => {
  const w = await world();
  const { call } = await w.connect(await w.pair());
  const named = await call("send_message", { body: "Hello.", agent_name: "Ada" });
  expect([named.isError, named.content[0]!.text]).toEqual([true, expect.stringContaining("identity_forced")]);
  const path = await call("send_message", { body: "Look.", attachments: [join(w.dataDir, "config.json")] });
  expect(path.isError).toBe(true);
  const unsent = await call("send_message", { ...ask, approval: "other.md" });
  expect(unsent.isError).toBe(true);
});

test("off by default; and off the tailnet no agent is made", async () => {
  const off = await world({ inboxAgentMcp: undefined });
  expect((await off.initialize({ Authorization: "Bearer tok_x" })).status).toBe(403);
  expect((await fetch(`http://127.0.0.1:${off.server.port}${INBOX_AGENT_MCP_PATH}`, { method: "POST", body: "{}" })).status).toBe(404);

  const alone = await world({ inboxTailscale: false });
  const refused = await alone.window("/api/inbox/cloud-agents", { name: "Far builder", preset: "other" });
  expect([refused.status, refused.json.code]).toEqual([422, "not_on_tailnet"]);
  const list = (await (await fetch(`http://127.0.0.1:${alone.server.port}/api/inbox/cloud-agents`)).json()) as Json;
  expect(list).toEqual({ agents: [], available: true });
});

test("no relay is called unless one is named, a mailbox of an earlier one included", async () => {
  const w = await world();
  const mailbox = { v: 1, url: "https://relay.example.com", mailbox_id: "mbx_1", secret: "s" };
  writeFileSync(join(w.dataDir, "inbox", INBOX_RELAY_FILE), JSON.stringify(mailbox));
  expect(relayUrl({})).toBe("http://127.0.0.1:1");
  expect(readRelayFile(w.dataDir)!.url).toBe("http://127.0.0.1:1");
  process.env.PLANNOTATOR_RELAY_URL = "https://relay.example.com/";
  expect(relayUrl()).toBe("https://relay.example.com");
  expect(readRelayFile(w.dataDir)!.url).toBe("https://relay.example.com");
});
