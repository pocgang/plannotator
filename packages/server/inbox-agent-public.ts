/**
 * The Inbox's public MCP address, for agents that cannot join the tailnet: a listener of its own on loopback, which a
 * `tailscale funnel` (or any https proxy) publishes. Off unless config.json `inboxAgentMcpPublicUrl` names the address.
 *
 * It holds the paired agents' MCP (inbox-agent-mcp.ts) and its sign-in (inbox-agent-oauth.ts), and is not connected to
 * the Inbox's own request handler: no window, thread, file or approval route exists here, whatever the path or headers.
 */
import { INBOX_AGENT_MCP_PATH, type createInboxAgentMcp } from "./inbox-agent-mcp";
import type { createInboxAgentOauth } from "./inbox-agent-oauth";

const MAX_BODY_BYTES = 32 * 1024 * 1024;

export function startInboxAgentPublic(options: {
  url: string;
  port: number;
  mcp: ReturnType<typeof createInboxAgentMcp>;
  oauth: ReturnType<typeof createInboxAgentOauth>;
}): { port: number; stop: () => void } {
  const { mcp, oauth } = options;
  const { host, origin } = new URL(options.url);
  const refuse = (status: number, error: string, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify({ error }), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers } });
  const challenge = { "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource${INBOX_AGENT_MCP_PATH}"` };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: options.port,
    maxRequestBodySize: MAX_BODY_BYTES,
    fetch: async (req) => {
      if (req.headers.get("host") !== host) return refuse(403, "This address answers only its public name.");
      const url = new URL(req.url);
      try {
        if (url.pathname !== INBOX_AGENT_MCP_PATH) return (await oauth.handle(req, url)) ?? refuse(404, "Not found");
        const token = /^Bearer\s+(\S+)$/i.exec((req.headers.get("authorization") ?? "").trim())?.[1];
        // Only a token of this address's own sign-in counts: the pairing's token (`tok_…`) is for the tailnet.
        const device = token ? oauth.deviceOf(token) : null;
        const answer = device === null ? null : await mcp.handle(req, device);
        if (answer && answer.status !== 401) return answer;
        return refuse(401, "Sign in first: this address takes only its own sign-in.", challenge);
      } catch {
        return refuse(500, "The Inbox could not answer.");
      }
    },
  });
  return { port: server.port!, stop: () => server.stop(true) };
}
