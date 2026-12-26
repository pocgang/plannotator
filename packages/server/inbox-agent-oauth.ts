/**
 * OAuth 2.1 for agents that connect to the Inbox's public MCP address (inbox-agent-public.ts): authorization code with
 * PKCE S256, public clients, short access tokens and refresh tokens that change at each use.
 *
 * It signs in one paired agent, never a person. Settings → Cloud agents shows a one-time code with a new pairing; the
 * sign-in page takes that code and nothing else, so the page needs no login and gives no way to one. A token leads to
 * that agent's door alone (inbox-agent-door.ts), and removing the agent ends it.
 *
 * Tokens and codes are kept as hashes. A client's registration is its own signed id, so a stranger who registers
 * writes nothing here.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { inboxDir } from "@plannotator/shared/inbox/schema";
import { writeAgentFileAtomic } from "./agent-files";

export const INBOX_AGENT_OAUTH_FILE = "agent-oauth.json";
const CONNECT_CODE_MS = 15 * 60_000;
const AUTH_CODE_MS = 60_000;
const ACCESS_MS = 60 * 60_000;
const REFRESH_MS = 60 * 24 * 60 * 60_000;
/** An answer lost on the way: the refresh token before this one still works this long, then its use ends the sign-in. */
const REFRESH_GRACE_MS = 60_000;
const MAX_FORM_BYTES = 16 * 1024;

interface Grant {
  id: string;
  device_id: string;
  client: string;
  access: string;
  access_until: number;
  refresh: string;
  refresh_until: number;
  before?: { refresh: string; until: number };
}
interface OauthFile {
  v: 1;
  key: string;
  grants: Grant[];
}
interface Client {
  id: string;
  name: string;
  redirects: string[];
}
interface AuthCode {
  device_id: string;
  client: string;
  redirect: string;
  challenge: string;
  until: number;
  grant?: string;
}

const secret = (prefix: string) => `${prefix}${randomBytes(32).toString("base64url")}`;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
const NO_STORE = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...NO_STORE, "Content-Type": "application/json; charset=utf-8" } });
const oauthError = (error: string, error_description: string, status = 400) => json({ error, error_description }, status);

/** https, or a program on the person's own computer. Never a fragment or credentials. */
function redirectAllowed(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 500 || !URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.hash !== "" || value.includes("#") || url.username !== "" || url.password !== "") return false;
  return url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname));
}

async function formOf(req: Request): Promise<URLSearchParams | null> {
  if (Number(req.headers.get("content-length") ?? 0) > MAX_FORM_BYTES) return null;
  const text = await req.text();
  return text.length > MAX_FORM_BYTES ? null : new URLSearchParams(text);
}

export function createInboxAgentOauth(options: {
  dataDir: string;
  /** The public https origin, and the MCP address under it. */
  origin: string;
  resource: string;
  /** The agent's name while its pairing is live, else null. */
  agentName: (deviceId: string) => string | null;
  now?: () => number;
}) {
  const { origin, resource, agentName } = options;
  const now = options.now ?? Date.now;
  const path = join(inboxDir(options.dataDir), INBOX_AGENT_OAUTH_FILE);
  const connectCodes = new Map<string, { device_id: string; until: number }>();
  const authCodes = new Map<string, AuthCode>();

  // A file that cannot be read stops the sign-in rather than starting an empty one over it.
  const file: OauthFile = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as OauthFile) : { v: 1, key: randomBytes(32).toString("base64url"), grants: [] };
  const save = (grants: Grant[]) => {
    const kept = grants.filter((grant) => grant.refresh_until > now() && agentName(grant.device_id) !== null);
    writeAgentFileAtomic(path, `${JSON.stringify({ ...file, grants: kept }, null, 2)}\n`, 0o600);
    file.grants = kept;
  };
  if (!existsSync(path)) save([]);

  const sign = (payload: string) => createHmac("sha256", file.key).update(payload).digest();
  const signedHere = (payload: string, signature: string) => {
    const given = Buffer.from(signature, "base64url");
    const expected = sign(payload);
    return given.length === expected.length && timingSafeEqual(given, expected);
  };
  const clientOf = (id: string | null): Client | null => {
    const [payload, signature, more] = (id ?? "").split(".");
    if (!payload || !signature || more !== undefined) return null;
    if (!signedHere(payload, signature)) return null;
    const { n: name, r: redirects } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { n: string; r: string[] };
    return { id: id!, name, redirects };
  };

  const register = async (req: Request): Promise<Response> => {
    const text = await req.text();
    let body: { redirect_uris?: unknown; client_name?: unknown } | null = null;
    try {
      body = text.length > MAX_FORM_BYTES ? null : JSON.parse(text);
    } catch {}
    const redirects = body?.redirect_uris;
    if (!Array.isArray(redirects) || redirects.length === 0 || redirects.length > 5 || !redirects.every(redirectAllowed)) {
      return oauthError("invalid_redirect_uri", "redirect_uris: one to five https addresses, or http on this computer.");
    }
    const name = typeof body!.client_name === "string" ? body!.client_name.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim().slice(0, 60) : "";
    const payload = Buffer.from(JSON.stringify({ n: name, r: redirects })).toString("base64url");
    return json(
      {
        client_id: `${payload}.${sign(payload).toString("base64url")}`,
        client_id_issued_at: Math.floor(now() / 1000),
        client_name: name,
        redirect_uris: redirects,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      201,
    );
  };

  const page = (body: string, status: number, redirectOrigin = ""): Response =>
    new Response(
      `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Connect an agent</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:26rem;margin:12vh auto;padding:0 1.25rem;color:#16181d;background:#fff}h1{font-size:1.35rem}label{display:block;font-weight:600;margin-top:1.5rem}input{box-sizing:border-box;width:100%;font:inherit;padding:.65rem;margin:.4rem 0 1rem;border:1px solid #8a8f98;border-radius:8px}button{font:inherit;font-weight:600;padding:.65rem 1.2rem;border:0;border-radius:8px;background:#4f35e0;color:#fff}.e{color:#b00020}b{overflow-wrap:anywhere}</style>${body}</html>`,
      {
        status,
        headers: {
          ...NO_STORE,
          "Content-Type": "text/html; charset=utf-8",
          "Referrer-Policy": "no-referrer",
          "X-Frame-Options": "DENY",
          "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' ${redirectOrigin}`,
        },
      },
    );

  const FIELDS = ["response_type", "client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "resource", "scope"] as const;

  const authorize = async (req: Request, url: URL): Promise<Response> => {
    const asked = req.method === "POST" ? await formOf(req) : url.searchParams;
    const client = clientOf(asked?.get("client_id") ?? null);
    const redirect = asked?.get("redirect_uri") ?? (client?.redirects.length === 1 ? client.redirects[0]! : null);
    // Never sent on to an address the client did not register.
    if (!asked || !client || !redirect || !client.redirects.includes(redirect)) {
      return page("<h1>This sign-in link is not valid</h1><p>Start again from the agent.</p>", 400);
    }
    const back = (answer: Record<string, string>) => {
      const to = new URL(redirect);
      const state = asked.get("state");
      for (const [key, value] of Object.entries({ ...answer, ...(state === null ? {} : { state }), iss: origin })) to.searchParams.set(key, value);
      return new Response(null, { status: 303, headers: { ...NO_STORE, "Referrer-Policy": "no-referrer", Location: to.href } });
    };
    if (asked.get("response_type") !== "code") return back({ error: "unsupported_response_type" });
    const challenge = asked.get("code_challenge") ?? "";
    if (asked.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return back({ error: "invalid_request", error_description: "PKCE with S256 is required." });
    if (!resourceMatches(asked.get("resource"))) return back({ error: "invalid_target" });

    const given = req.method === "POST" ? (asked.get("connect_code") ?? "").trim() : null;
    const found = given === null ? undefined : connectCodes.get(hash(given));
    if (given !== null && found && found.until > now() && agentName(found.device_id) !== null) {
      connectCodes.delete(hash(given));
      const code = secret("oac_");
      authCodes.set(hash(code), { device_id: found.device_id, client: client.id, redirect, challenge, until: now() + AUTH_CODE_MS });
      return back({ code });
    }
    const hidden = FIELDS.flatMap((field) => (asked.get(field) === null ? [] : [`<input type="hidden" name="${field}" value="${escapeHtml(asked.get(field)!)}">`])).join("");
    const to = new URL(redirect);
    return page(
      `<h1>Connect an agent to this Inbox</h1><p><b>${escapeHtml(client.name || "An app")}</b> asks to connect. You will be sent to <b>${escapeHtml(to.host)}</b>.</p><p>It will read and write only in the agent's own threads, under the agent's name. It can never give a GO.</p><form method="post" action="/oauth/authorize">${hidden}<label for="c">One-time code</label><input id="c" name="connect_code" autocomplete="off" autocapitalize="off" spellcheck="false" required autofocus>${given === null ? "" : '<p class="e" role="alert">That code is wrong, used or older than 15 minutes.</p>'}<button>Connect</button></form><p>The code is in the Inbox under Settings, Cloud agents. If you did not start this, close the page.</p>`,
      given === null ? 200 : 403,
      to.origin,
    );
  };

  const resourceMatches = (value: string | null) => value === null || value.replace(/\/$/, "") === resource;

  /** A new pair of tokens for a sign-in; only their hashes are kept. */
  const issue = (grant: Pick<Grant, "id" | "device_id" | "client" | "before">): Response => {
    const access = secret("oat_");
    // It names its sign-in and is signed, so any earlier one is known when it comes back, with no list kept of them.
    const named = `${grant.id}.${secret("ort_")}`;
    const refresh = `${named}.${sign(named).toString("base64url")}`;
    const next: Grant = { ...grant, access: hash(access), access_until: now() + ACCESS_MS, refresh: hash(refresh), refresh_until: now() + REFRESH_MS };
    save([...file.grants.filter((one) => one.id !== grant.id), next]);
    return json({ access_token: access, token_type: "Bearer", expires_in: ACCESS_MS / 1000, refresh_token: refresh, scope: "inbox" });
  };
  const end = (id: string) => save(file.grants.filter((one) => one.id !== id));

  const token = async (req: Request): Promise<Response> => {
    const form = await formOf(req);
    const client = clientOf(form?.get("client_id") ?? null);
    if (!form || !client) return oauthError("invalid_client", "client_id: register first.", 401);
    if (!resourceMatches(form.get("resource"))) return oauthError("invalid_target", "resource: this Inbox's MCP address.");
    const grantType = form.get("grant_type");
    if (grantType === "authorization_code") {
      for (const [key, one] of authCodes) if (one.until <= now()) authCodes.delete(key);
      const code = authCodes.get(hash(form.get("code") ?? ""));
      const invalid = () => oauthError("invalid_grant", "The code is wrong, used or too old. Sign in again.");
      if (!code) return invalid();
      // A code used twice was seen by someone else: what it gave ends too.
      if (code.grant) {
        end(code.grant);
        return invalid();
      }
      const verifier = form.get("code_verifier") ?? "";
      const proven = /^[A-Za-z0-9._~-]{43,128}$/.test(verifier) && createHash("sha256").update(verifier).digest("base64url") === code.challenge;
      const redirect = form.get("redirect_uri");
      if (!proven || code.client !== client.id || (redirect !== null && redirect !== code.redirect) || agentName(code.device_id) === null) return invalid();
      code.grant = secret("grant_");
      return issue({ id: code.grant, device_id: code.device_id, client: client.id });
    }
    if (grantType === "refresh_token") {
      const raw = form.get("refresh_token") ?? "";
      const given = hash(raw);
      const [id, nonce, signature, more] = raw.split(".");
      const genuine = !!id && !!nonce && !!signature && more === undefined && signedHere(`${id}.${nonce}`, signature);
      const grant = genuine ? file.grants.find((one) => one.id === id) : undefined;
      const invalid = () => oauthError("invalid_grant", "This sign-in has ended. Connect the agent again.");
      if (!grant || grant.client !== client.id || grant.refresh_until <= now() || agentName(grant.device_id) === null) return invalid();
      if (grant.refresh === given) return issue({ id: grant.id, device_id: grant.device_id, client: grant.client, before: { refresh: given, until: now() + REFRESH_GRACE_MS } });
      if (grant.before?.refresh === given && grant.before.until > now()) return issue({ id: grant.id, device_id: grant.device_id, client: grant.client, before: grant.before });
      end(grant.id);
      return invalid();
    }
    return oauthError("unsupported_grant_type", "authorization_code or refresh_token.");
  };

  /** The sign-in's own routes; null for any other path. */
  const handle = async (req: Request, url: URL): Promise<Response | null> => {
    const get = req.method === "GET";
    const post = req.method === "POST";
    const { pathname } = url;
    if (get && (pathname === "/.well-known/oauth-protected-resource" || pathname === `/.well-known/oauth-protected-resource${new URL(resource).pathname}`)) {
      return json({ resource, authorization_servers: [origin], bearer_methods_supported: ["header"], scopes_supported: ["inbox"], resource_name: "Plannotator Inbox" });
    }
    if (get && pathname === "/.well-known/oauth-authorization-server") {
      return json({
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        registration_endpoint: `${origin}/oauth/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        scopes_supported: ["inbox"],
        authorization_response_iss_parameter_supported: true,
      });
    }
    if (post && pathname === "/oauth/register") return register(req);
    if ((get || post) && pathname === "/oauth/authorize") return authorize(req, url);
    if (post && pathname === "/oauth/token") return token(req);
    return null;
  };

  return {
    handle,
    /** A one-time code for the sign-in page: it connects one client to this agent. */
    connectCode: (deviceId: string): string => {
      for (const [key, one] of connectCodes) if (one.until <= now()) connectCodes.delete(key);
      const code = randomBytes(16).toString("base64url");
      connectCodes.set(hash(code), { device_id: deviceId, until: now() + CONNECT_CODE_MS });
      return code;
    },
    /** The agent device an access token is for, while the token and the sign-in are live. */
    deviceOf: (accessToken: string): string | null => {
      const given = hash(accessToken);
      return file.grants.find((grant) => grant.access === given && grant.access_until > now())?.device_id ?? null;
    },
  };
}
