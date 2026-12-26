import type { TailscaleRunner } from "../../packages/shared/tailscale";

export const TAGGED_HOST = "shared-host.tail0000.ts.net";

/** A scripted `tailscale` on a tagged machine (it has no owner): the shared Inbox's host. */
export function taggedTailscale(): TailscaleRunner {
  const serve = new Map<number, string>();
  return (args) => {
    const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
    if (args[0] === "status") {
      return ok(JSON.stringify({ BackendState: "Running", Self: { DNSName: `${TAGGED_HOST}.`, UserID: 42, Tags: ["tag:server"] }, User: { "42": { ID: 42, LoginName: "tagged-devices" } } }));
    }
    if (args[1] === "status") {
      if (serve.size === 0) return ok("{}");
      const TCP = Object.fromEntries([...serve.keys()].map((p) => [String(p), { HTTPS: true }]));
      const Web = Object.fromEntries([...serve].map(([p, proxy]) => [`${TAGGED_HOST}:${p}`, { Handlers: { "/": { Proxy: proxy } } }]));
      return ok(JSON.stringify({ TCP, Web }));
    }
    const port = Number(/--https=(\d+)/.exec(args.join(" "))![1]);
    if (args.includes("off")) serve.delete(port);
    else serve.set(port, args.at(-1)!);
    return ok(`https://${TAGGED_HOST}:${port}/\n|-- proxy ${args.at(-1)}\n`);
  };
}
