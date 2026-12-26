/**
 * What a paired agent reaches by MCP (inbox-agent-mcp.ts): its own threads and nothing else. A thread is its own when
 * it wrote in it, or when a person sent it a message there or tagged it. The door itself (inbox-agent-door.ts) serves
 * every thread, for agents on computers the person trusts whole; an agent hosted elsewhere gets this.
 *
 * Four tools with the fields listed here. A tool or field the Inbox gains later is not served until it is added, so
 * check first that it reaches no other thread. `thread` stays out: a name another agent's thread may have.
 */
import type { Tool } from "@modelcontextprotocol/server";
import { inboxRowArchived } from "@plannotator/core/inbox-types";
import { InboxError } from "@plannotator/shared/inbox/schema";
import type { InboxStore } from "@plannotator/shared/inbox/store";
import type { InboxCloudAgent } from "./inbox-cloud-agents";
import { okComplete, type ToolResult } from "./inbox-mcp-result";

const FIELDS: Record<string, readonly string[]> = {
  whoami: [],
  read_thread: ["thread_id", "message_id", "limit", "expand", "before", "after"],
  send_message: ["body", "subject", "reply_to", "supersedes", "reason", "idempotency_key", "attachments", "approval", "decider", "action"],
  fetch_file: ["message_id", "file", "offset"],
};
/** The fields that name a thread or a message, one or a list. */
const ID_FIELDS = ["thread_id", "message_id", "reply_to", "supersedes", "expand", "before", "after"];
/** read_thread's own paging number, for `before` and `after` in place of an id. */
const isCursor = (field: string, value: unknown) => (field === "before" || field === "after") && /^\d+$/.test(String(value));
const DESCRIPTIONS: Record<string, string> = {
  whoami: "Your name here.",
  read_thread: "One of your threads (thread_id or message_id), or with neither, the list of your open threads, newest first.",
};
const LISTED = 20;

export function createInboxAgentOwn(store: InboxStore, inScope: (threadId: string, session: string) => boolean) {
  const owns = (agent: InboxCloudAgent, id: unknown): boolean => {
    const threadId = typeof id === "string" ? store.message(id.trim())?.thread_id : undefined;
    return threadId !== undefined && inScope(threadId, agent.session);
  };

  const list = (agent: InboxCloudAgent): ToolResult => {
    const threads = store
      .threadIds()
      .flatMap((id) => {
        const row = store.listRow(id);
        const thread = row && !inboxRowArchived(row) && inScope(id, agent.session) ? store.thread(id) : null;
        return thread ? [{ thread_id: id, subject: thread.subject ?? null, last_message_at: thread.messages.at(-1)!.created_at }] : [];
      })
      .sort((a, b) => b.last_message_at.localeCompare(a.last_message_at));
    const shown = threads.slice(0, LISTED);
    const lines = shown.map((thread) => `${thread.thread_id} · ${thread.last_message_at} · ${thread.subject ?? "no subject"}`);
    const head = threads.length === 0 ? "You have no open threads here. Start one with send_message." : `Your open threads, ${shown.length} of ${threads.length}, newest first:`;
    return okComplete([head, ...lines].join("\n"), { threads: shown, total: threads.length });
  };

  return {
    tools: (tools: readonly Tool[]): Tool[] =>
      tools.flatMap((tool) => {
        const fields = FIELDS[tool.name];
        if (!fields) return [];
        const properties = Object.fromEntries(Object.entries(tool.inputSchema.properties ?? {}).filter(([field]) => fields.includes(field)));
        return [{ ...tool, description: DESCRIPTIONS[tool.name] ?? tool.description, inputSchema: { ...tool.inputSchema, properties } as Tool["inputSchema"] }];
      }),

    /** The Inbox's own answer to a call, or null: the door answers it. Throws for a call that reaches past the agent's threads. */
    answer: (agent: InboxCloudAgent, tool: string, args: Record<string, unknown>): ToolResult | null => {
      const fields = Object.hasOwn(FIELDS, tool) ? FIELDS[tool]! : null;
      if (!fields) throw new InboxError("validation_error", `${JSON.stringify(tool)}: not a tool here. Tools: ${Object.keys(FIELDS).join(", ")}.`);
      const unknown = Object.keys(args).find((field) => !fields.includes(field));
      if (unknown !== undefined) throw new InboxError("validation_error", `${unknown}: not taken. ${tool} takes: ${fields.join(", ") || "no fields"}.`, { field: unknown });
      for (const field of ID_FIELDS) {
        if (args[field] === undefined || isCursor(field, args[field])) continue;
        // One refusal for a thread that is another's and for one that does not exist.
        if (![args[field]].flat().every((id) => owns(agent, id))) throw new InboxError("validation_error", `${field}: not in a thread of yours. read_thread with no fields lists them.`, { field });
      }
      if (tool === "whoami") return okComplete(`You are ${agent.name}. You reach your own threads here: those you started or wrote in, and those a person brought you into.`, { name: agent.name });
      if (tool === "read_thread" && args.thread_id === undefined && args.message_id === undefined) return list(agent);
      return null;
    },
  };
}
