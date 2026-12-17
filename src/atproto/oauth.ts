// hpy-atproto/src/oauth.rs: the atproto OAuth requests hpy makes to a PDS's
// authorization server, as a confidential client whose assertions HappyView
// signs: PAR, the loopback callback, and the token exchange. Every request
// carries a DPoP proof made with the key HappyView provisioned.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fromSlice, get, type Node, node } from "../core/serde-json.ts";
import type { DpopKey } from "./dpop.ts";
import { AtprotoError } from "./error.ts";
import { request, statusText, transportError } from "./http.ts";
import type { AuthServer } from "./resolve.ts";

const ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";

export interface ParParams {
  clientId: string;
  redirectUri: string;
  scope: string;
  state: string;
  codeChallenge: string;
  loginHint?: string | null;
  /** HappyView-signed, for a confidential client; null for a public one. */
  clientAssertion: string | null;
}

export interface TokenParams {
  clientId: string;
  redirectUri: string;
  code: string;
  codeVerifier: string;
  clientAssertion: string | null;
}

export interface TokenSet {
  accessToken: string;
  refreshToken: string | null;
  expiresIn: number | null;
  scope: string;
  sub: string;
}

export interface Callback {
  code: string;
  state: string;
  iss: string | null;
}

/** `url::form_urlencoded`, as reqwest's `.form()` writes it. */
export function formEncode(pairs: [string, string][]): string {
  return new URLSearchParams(pairs).toString();
}

/** `body[name].as_str()`: a string member of an object, or undefined. */
function str(body: Node | undefined, name: string): string | undefined {
  const v = body === undefined ? undefined : get(body, name);
  return v?.kind === "string" ? v.value : undefined;
}

/** A form POST with a DPoP proof, retried once when the server asks for a nonce. */
async function postForm(
  what: string,
  url: string,
  form: [string, string][],
  key: DpopKey,
  startNonce: string | null,
): Promise<{ body: Node | undefined; nonce: string | null }> {
  let nonce = startNonce;
  for (let attempt = 0; attempt < 2; attempt++) {
    const proof = await key.proof("POST", url, null, nonce);
    let resp: Response;
    try {
      resp = await request(url, {
        method: "POST",
        headers: { dpop: proof, "content-type": "application/x-www-form-urlencoded" },
        body: formEncode(form),
        timeout: 30,
      });
    } catch (e) {
      throw AtprotoError.other(
        `could not reach the authorization server (${what}): ${transportError(e)}`,
      );
    }
    const newNonce = resp.headers.get("dpop-nonce");
    // `resp.json().unwrap_or(Value::Null)`.
    let body: Node | undefined;
    try {
      body = fromSlice(new Uint8Array(await resp.arrayBuffer()), node);
    } catch {}
    if (resp.ok) return { body, nonce: newNonce ?? nonce };
    if (str(body, "error") === "use_dpop_nonce" && attempt === 0 && newNonce !== null) {
      nonce = newNonce;
      continue;
    }
    const error = str(body, "error") ?? "unknown_error";
    const d = str(body, "error_description");
    const description = d !== undefined ? `: ${d}` : "";
    throw AtprotoError.other(
      `${what} was refused (${statusText(resp.status)}) — ${error}${description}`,
    );
  }
  throw new Error("unreachable: the loop returns on its second attempt");
}

/** Pushed authorization request; answers the `request_uri` and the nonce to use next. */
export async function par(auth: AuthServer, p: ParParams, key: DpopKey) {
  const form: [string, string][] = [
    ["response_type", "code"],
    ["client_id", p.clientId],
    ["redirect_uri", p.redirectUri],
    ["scope", p.scope],
    ["state", p.state],
    ["code_challenge", p.codeChallenge],
    ["code_challenge_method", "S256"],
  ];
  if (p.clientAssertion !== null) {
    form.push(["client_assertion_type", ASSERTION_TYPE]);
    form.push(["client_assertion", p.clientAssertion]);
  }
  if (p.loginHint !== undefined && p.loginHint !== null) form.push(["login_hint", p.loginHint]);
  const { body, nonce } = await postForm("the sign-in request", auth.parEndpoint, form, key, null);
  const requestUri = str(body, "request_uri");
  if (requestUri === undefined)
    throw AtprotoError.other("the authorization server answered no request_uri");
  return { requestUri, nonce };
}

export function authorizeUrl(auth: AuthServer, clientId: string, requestUri: string): string {
  return `${auth.authorizationEndpoint}?${formEncode([
    ["client_id", clientId],
    ["request_uri", requestUri],
  ])}`;
}

export async function exchange(
  auth: AuthServer,
  p: TokenParams,
  key: DpopKey,
  nonce: string | null,
): Promise<TokenSet> {
  const form: [string, string][] = [
    ["grant_type", "authorization_code"],
    ["code", p.code],
    ["redirect_uri", p.redirectUri],
    ["code_verifier", p.codeVerifier],
    ["client_id", p.clientId],
  ];
  if (p.clientAssertion !== null) {
    form.push(["client_assertion_type", ASSERTION_TYPE]);
    form.push(["client_assertion", p.clientAssertion]);
  }
  const { body } = await postForm("the token request", auth.tokenEndpoint, form, key, nonce);
  const field = (name: string) => {
    const v = str(body, name);
    if (v === undefined) throw AtprotoError.other(`the token response has no ${name}`);
    return v;
  };
  // `as_u64()`: a non-negative integer, not a float such as `3600.0`.
  const expires = body === undefined ? undefined : get(body, "expires_in");
  return {
    accessToken: field("access_token"),
    refreshToken: str(body, "refresh_token") ?? null,
    expiresIn: expires?.kind === "number" && expires.type === "u64" ? Number(expires.value) : null,
    scope: field("scope"),
    sub: field("sub"),
  };
}

/**
 * The callback's query as Rust collects `form_urlencoded::parse` into a HashMap: a name given
 * more than once keeps its last value.
 */
export function callbackParams(query: string): Map<string, string> {
  // A leading `&` keeps URLSearchParams from dropping a leading `?`, which Rust keeps.
  return new Map(new URLSearchParams(`&${query}`));
}

/** Text as HTML: `&`, `<`, `>`, `"` and `'` as character references. */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** How the browser's trip back went, for the page it lands on. */
export type CallbackOutcome = { kind: "signed-in" } | { kind: "failed"; message: string };

const MARK =
  '<svg class=mark viewBox="71.97 122.5 264.58 264.58" aria-hidden=true><path fill=currentColor d="m 202.95,150.74 c -114.16,0 -159.78,115.07 -112.55,202.09 0.81,1.43 1.89,2.01 3.24,2.01 H 136.56 c 2.43,0 2.97,-1.43 0.81,-2.86 -39.13,-27.48 -35.63,-155.14 65.58,-156.29 101.75,-1.14 93.11,90.17 83.4,107.63 -3.11,5.49 -12.68,27.32 -13.45,6.58 0,-11.15 0.02,-34.91 0.02,-81.06 0,-1.72 -1.08,-2.86 -2.7,-2.86 h -39.13 c -1.62,0 -2.7,1.14 -2.7,2.86 v 0.15 c -0.08,0.3 -0.13,0.62 -0.13,0.97 l 0,16.21 c 0,16.26 -1.57,19.17 -16.19,19.55 -0.51,0 -1.04,0 -1.57,0 -0.87,0 -1.7,0 -2.49,0.02 -0.79,-0.01 -1.62,-0.02 -2.49,-0.02 -0.54,0 -1.06,0 -1.57,0 -14.52,-0.38 -16.32,-3.02 -16.32,-20.68 v -16.21 c 0,-1.72 -1.08,-2.86 -2.7,-2.86 h -39.13 c -1.62,0 -2.7,1.14 -2.7,2.86 0,186.76 0.08,6.94 0.08,107.89 0,1.72 1.08,2.86 2.7,2.86 h 39.13 c 1.62,0 2.7,-1.14 2.7,-2.86 v -16.21 c 0,-17.53 1.78,-20.26 16.02,-20.66 0.56,0 1.13,0 1.72,0 0.9,0 1.75,0 2.57,-0.02 0.82,0.01 1.67,0.02 2.57,0.02 0.58,0 1.16,0 1.72,0 9.24,0.26 13.73,2.56 16.76,8.81 2.74,9.39 1.78,22.36 6.5,33.22 1.04,1.66 2.17,3.17 3.38,4.54 8.34,9.41 20.59,12.17 32.91,12.37 1.33,0.04 2.66,0.06 3.99,0.06 80.16,0 103.64,-208.1 -72.87,-208.1 z m 69.9,153.7 c 0,0.86 0,2.23 0,3.79 0,-0.39 0,-0.79 0,-1.21 z"/></svg>';

const STYLE = `
:root{color-scheme:dark;--bg:#060606;--surface:#0d0d0d;--border:#292929;--fg:#f5f5f5;--muted:#a4a4a4;--accent:#2fcdfb;--danger:#e88780}
@media (prefers-color-scheme:light){:root{color-scheme:light;--bg:#f5f5f5;--surface:#fff;--border:#a4a4a4;--fg:#060606;--muted:#595959;--accent:#042e3a;--danger:#a8322b}}
*{box-sizing:border-box}
body{display:grid;place-items:center;min-height:100vh;margin:0;padding:1.5rem;background:var(--bg);color:var(--fg);font:16px/1.5 "Space Grotesk",ui-sans-serif,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
main{display:grid;justify-items:center;gap:1.25rem;width:min(26rem,100%);padding:2.5rem 2rem;border:1px solid var(--border);border-radius:16px;background:var(--surface);text-align:center}
.mark{width:72px;height:72px;color:var(--accent);animation:hop 2.4s ease-in-out infinite}
.failed .mark{color:var(--danger);animation:none}
h1{margin:0;font-size:1.5rem;font-weight:500;line-height:1.3;overflow-wrap:anywhere;text-wrap:balance}
p{margin:0;color:var(--muted);text-wrap:balance}
.prompt{padding:.5rem .875rem;border-radius:8px;background:var(--bg);color:var(--fg);font:14px "Space Mono",ui-monospace,"SF Mono",Menlo,monospace}
.prompt::before{content:"$ ";color:var(--accent)}
.prompt::after{content:"";display:inline-block;width:.55em;height:1.1em;margin-left:.15em;vertical-align:-.2em;background:var(--accent);animation:blink 1.1s steps(1) infinite}
@keyframes hop{0%,60%,100%{transform:none}30%{transform:translateY(-6px) rotate(-4deg)}}
@keyframes blink{50%{opacity:0}}
@media (prefers-reduced-motion:reduce){.mark,.prompt::after{animation:none}}
`;

/** The page the browser lands on after sign-in: self-contained, so it loads nothing. */
export function callbackPage(outcome: CallbackOutcome): string {
  const heading =
    outcome.kind === "signed-in" ? "You're signed in to hpy." : escapeHtml(outcome.message);
  return `<!doctype html><html lang=en><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>hpy</title><style>${STYLE}</style><body><main class=${outcome.kind}>${MARK}<h1>${heading}</h1><p>You can close this tab and return to your terminal.</p><code class=prompt aria-hidden=true>hpy</code></main></body></html>`;
}

/**
 * Binds the loopback redirect listener; answers its port and the callback,
 * which resolves when the browser comes back to `/oauth/callback`.
 */
export async function listen(): Promise<{
  port: number;
  callback: Promise<Callback>;
  close: () => void;
}> {
  let settle!: (r: { ok: Callback } | { err: AtprotoError }) => void;
  const done = new Promise<{ ok: Callback } | { err: AtprotoError }>((res) => {
    settle = res;
  });
  const server = createServer((req, res) => {
    const target = req.url ?? "";
    const q = target.indexOf("?");
    const path = q === -1 ? target : target.slice(0, q);
    const query = q === -1 ? "" : target.slice(q + 1);
    if (path !== "/oauth/callback") {
      res.writeHead(404, { "Content-Length": "0", Connection: "close" }).end();
      return;
    }
    const params = callbackParams(query);
    const error = params.get("error") ?? null;
    const code = params.get("code") ?? null;
    const state = params.get("state") ?? null;
    let result: { ok: Callback } | { err: AtprotoError };
    let outcome: CallbackOutcome;
    if (error !== null) {
      const why = params.get("error_description") ?? error;
      result = { err: AtprotoError.other(`sign-in was not completed: ${why}`) };
      outcome = { kind: "failed", message: `Sign-in was not completed: ${why}.` };
    } else if (code !== null && state !== null) {
      result = { ok: { code, state, iss: params.get("iss") ?? null } };
      outcome = { kind: "signed-in" };
    } else {
      result = { err: AtprotoError.other("the sign-in response had no code") };
      outcome = { kind: "failed", message: "Sign-in failed: the response had no code." };
    }
    const html = callbackPage(outcome);
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "Content-Length": String(Buffer.byteLength(html)),
      Connection: "close",
    });
    res.end(html, () => {
      server.close();
      settle(result);
    });
  });
  await new Promise<void>((res, rej) => {
    server.once("error", rej);
    server.listen(0, "127.0.0.1", () => res());
  });
  const port = (server.address() as AddressInfo).port;
  const callback = done.then((r) => {
    if ("err" in r) throw r.err;
    return r.ok;
  });
  // A callback that fails before anyone awaits it (a stray request during PAR) is reported
  // when the caller gets to it, not as an unhandled rejection that kills the process.
  callback.catch(() => {});
  return {
    port,
    callback,
    close: () => server.close(),
  };
}
