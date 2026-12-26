/**
 * MCP for a paired agent on another computer: a standard remote MCP server at `/api/inbox/agent/mcp`, so any MCP
 * client connects with an address and its own token, and no relay is between them. Off unless config.json
 * `inboxAgentMcp` (or PLANNOTATOR_INBOX_AGENT_MCP) turns it on; then it also answers over the tailnet
 * (inbox-tailscale.ts), never through a funnel and never to a browser.
 *
 * The token is the agent door's (inbox-agent-door.ts), and every call goes through that door: the same tools, the same
 * name from the pairing, files as bytes, nothing read from this computer. It is an agent's way in and never a
 * person's: a request here carries no login, so it can ask for a named decision and never answer one.
 */
import { createMcpHandler, Server } from "@modelcontextprotocol/server";
import { INBOX_MAX_REQUEST_BYTES } from "@plannotator/shared/inbox/connection";
import type { createInboxAgentDoor } from "./inbox-agent-door";

export const INBOX_AGENT_MCP_PATH = "/api/inbox/agent/mcp";

const INSTRUCTIONS =
  "The person's Plannotator Inbox: threads where people and agents talk, and where people decide. Call whoami once to check your setup. " +
  "Ask with send_message and read answers with read_thread. For a binding GO or NO-GO, send the file as an attachment and name it in approval, with decider and action. " +
  "Nothing calls you when an answer comes unless a wake address is set: read the thread again. Act only on a decision receipt line, and read it again right before you act.";

export function createInboxAgentMcp(door: Pick<ReturnType<typeof createInboxAgentDoor>, "paired">) {
  /** `signedIn`: the agent device of an OAuth token (inbox-agent-public.ts), whose token is not the pairing's own. */
  const handle = async (req: Request, signedIn: string | null = null): Promise<Response> => {
    const agent = door.paired(req, signedIn);
    if (agent instanceof Response) return agent;
    const handler = createMcpHandler(
      () => {
        const server = new Server({ name: "plannotator-inbox", version: "1.0.0" }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });
        server.setRequestHandler("tools/list", async () => ({ tools: await agent.tools() }));
        server.setRequestHandler("tools/call", async ({ params }) => agent.call(params.name, params.arguments ?? {}));
        return server;
      },
      { legacy: "stateless", maxRequestBodySize: INBOX_MAX_REQUEST_BYTES },
    );
    return handler.fetch(req);
  };
  return { handle };
}
