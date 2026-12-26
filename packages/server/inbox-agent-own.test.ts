/**
 * Two paired agents by MCP: each reaches its own threads and nothing of the other's. Real Inbox server and store in a
 * temp data dir, a standard MCP client per agent, Tailscale scripted.
 *
 * What regresses if this fails: a paired agent reads, finds or writes into a thread that is not its own; removing one
 * agent stops the other.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { TAGGED_HOST, taggedTailscale } from "../../tests/helpers/inbox-tagged-tailscale";
import { startInboxServer } from "./inbox";

type Json = Record<string, any>;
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

async function world() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "plannotator-agent-own-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  mkdirSync(dataDir);
  writeFileSync(join(dataDir, "config.json"), JSON.stringify({ inboxTailscale: true, inboxTailscaleAllow: ["ada@example.com"], inboxDeciders: { ada: "ada@example.com" }, inboxAgentMcp: true }));
  for (const name of ENV) delete process.env[name];
  process.env.PLANNOTATOR_DATA_DIR = dataDir;
  const server = await startInboxServer({ dataDir, binaryPath: null, phones: false, tailscale: taggedTailscale() });
  cleanups.push(() => server.stop());
  const window = async (path: string, body: Json) =>
    (await (await fetch(`http://127.0.0.1:${server.port}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ serverSession: server.serverSession, ...body }) })).json()) as Json;
  const agent = async (name: string) => {
    const made = await window("/api/inbox/cloud-agents", { name, preset: "other" });
    const { url, headers } = JSON.parse(made.setup.json).mcpServers["plannotator-inbox"];
    const client = new Client({ name, version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers },
        fetch: (to, init) => {
          const sent = new Headers(init?.headers);
          sent.set("Host", `${TAGGED_HOST}:${server.port}`);
          sent.set("X-Forwarded-For", "100.64.0.9");
          return fetch(`http://127.0.0.1:${server.tailscale.listenerPort()}${new URL(String(to)).pathname}`, { ...init, headers: sent } as RequestInit);
        },
      }),
    );
    cleanups.push(() => client.close());
    const call = async (tool: string, args: Json = {}) => (await client.callTool({ name: tool, arguments: args })) as { isError?: boolean; content: { text: string }[]; structuredContent: Json };
    return { client, call, session: made.agent.session as string };
  };
  return { server, window, agent };
}

const secretFile = { name: "secret-plan.md", data: Buffer.from("# Zebra\n").toString("base64") };

test("an agent reads, lists, answers and fetches in its own threads, and gets nothing of another agent's", async () => {
  const w = await world();
  const first = await w.agent("Kestrel");
  const second = await w.agent("Second");
  const sent = await first.call("send_message", { subject: "Zebra launch", body: "The zebra plan is secret.", attachments: [secretFile] });
  const { thread_id, message_id } = sent.structuredContent;
  const other = (await second.call("send_message", { subject: "Harmless", body: "Hello." })).structuredContent;

  // Its own.
  expect((await first.call("read_thread", { thread_id })).content[0]!.text).toContain("The zebra plan is secret.");
  expect((await first.call("fetch_file", { message_id, file: "secret-plan.md" })).isError).toBeFalsy();
  expect((await first.call("send_message", { reply_to: message_id, body: "One more thing." })).isError).toBeFalsy();
  const read = await first.call("read_thread", { thread_id });
  const cursor = Number(/^Cursor (\d+):/m.exec(read.content[0]!.text)![1]);
  expect((await first.call("read_thread", { thread_id, after: cursor })).isError).toBeFalsy();
  const list = await first.call("read_thread");
  expect(list.structuredContent.threads.map((thread: Json) => thread.thread_id)).toEqual([thread_id]);

  // The other's: refused, in the words of a thread that does not exist.
  const missing = "msg_01AAAAAAAAAAAAAAAAAAAAAAAA";
  const tries = (id: string): [string, Json][] => [
    ["read_thread", { thread_id: id }],
    ["read_thread", { message_id: id }],
    ["read_thread", { thread_id: other.thread_id, expand: [id] }],
    ["read_thread", { thread_id: other.thread_id, after: id }],
    ["fetch_file", { message_id: id, file: "secret-plan.md" }],
    ["send_message", { reply_to: id, body: "Let me in." }],
    ["send_message", { reply_to: other.message_id, supersedes: [id], body: "Closed." }],
  ];
  const refusals = async (id: string) => {
    const out: string[] = [];
    for (const [tool, args] of tries(id)) {
      const answer = await second.call(tool, args);
      expect([tool, answer.isError]).toEqual([tool, true]);
      out.push(answer.content[0]!.text);
    }
    return out;
  };
  expect(await refusals(message_id)).toEqual(await refusals(missing));

  // Nothing of it anywhere the second agent can look.
  const seen = JSON.stringify([await second.call("whoami"), await second.call("read_thread"), await second.call("read_thread", { thread_id: other.thread_id }), (await second.client.listTools()).tools]);
  expect(seen).toContain("Harmless");
  expect(seen).not.toMatch(/zebra|kestrel/i);
  expect((await first.call("read_thread", { thread_id })).content[0]!.text).not.toContain("Let me in.");
});

test("only the four tools an agent needs are offered or taken, with no way to name a thread or a project", async () => {
  const w = await world();
  const { client, call } = await w.agent("Kestrel");
  const tools = new Map((await client.listTools()).tools.map((tool) => [tool.name, Object.keys(tool.inputSchema.properties ?? {})]));
  expect([...tools.keys()].sort()).toEqual(["fetch_file", "read_thread", "send_message", "whoami"]);
  for (const field of ["thread", "project", "project_path", "asked_by", "priority_list", "priority"]) expect([...tools.values()].flat()).not.toContain(field);
  for (const [tool, args] of [
    ["search", { query: "plan" }],
    ["resolve_message", { message_id: "msg_1" }],
    ["add_rule", { rule: "x" }],
    ["upload_piece", {}],
    ["send_message", { body: "Hi.", thread: "launch" }],
    ["send_message", { body: "Hi.", project: "Inbox" }],
    ["read_thread", { priority_list: true }],
    ["read_thread", { asked_by: "anyone" }],
  ] as [string, Json][]) {
    expect([tool, args, (await call(tool, args)).isError]).toEqual([tool, args, true]);
  }
});

test("a person's message to an agent opens that thread to it, and to no other", async () => {
  const w = await world();
  const first = await w.agent("Kestrel");
  const second = await w.agent("Second");
  const { thread_id, message_id } = (await first.call("send_message", { subject: "Zebra launch", body: "Ready." })).structuredContent;
  const reply = await w.window(`/api/inbox/messages/${message_id}/reply`, { questions: [], words: "Second, please look.", idempotency_key: "tag", tags: [{ host: "cloud", session: second.session }] });
  expect(reply.error).toBeUndefined();
  const third = await w.agent("Third");
  expect((await second.call("read_thread", { thread_id })).content[0]!.text).toContain("Second, please look.");
  expect((await third.call("read_thread", { thread_id })).isError).toBe(true);
});

test("removing one agent leaves the other connected", async () => {
  const w = await world();
  const first = await w.agent("Kestrel");
  const second = await w.agent("Second");
  await w.window(`/api/inbox/cloud-agents/${first.session}/remove`, {});
  await expect(first.call("whoami")).rejects.toThrow();
  expect((await second.call("whoami")).content[0]!.text).toContain("You are Second");
});
