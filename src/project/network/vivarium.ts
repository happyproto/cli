// `dev --network vivarium` (spike): the project's HappyView, natively on this computer, against
// vivarium (https://tangled.org/pardy.at/vivarium), one local process holding PLC, a PDS, a relay
// surface and Jetstream on one port. No Docker, no TLS, no /etc/hosts.
//
// vivarium is not bundled: `hpy` runs `HPY_VIVARIUM_BIN`, else `vivarium` on PATH (from
// `npm i -g --ignore-scripts @vivarium-dev/cli`, which pulls a ~108 MB binary per platform).
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { delimiter, join } from "node:path";
import { Failure } from "../../core/failure.ts";
import { createDirAll, ioErrorText } from "../../core/io.ts";

/** vivarium's own default port. */
export const DEFAULT_PORT = 2580;
export const PORT_ENV = "HPY_VIVARIUM_PORT";
export const BINARY_ENV = "HPY_VIVARIUM_BIN";
/** Under the project, beside the real-network database: network state and HappyView's own. */
export const STATE_DIR = ".happyview/vivarium";
/** The account seeded as the instance's superadmin. vivarium is passwordless. */
export const SUPERADMIN_HANDLE = "admin.vivarium.test";
const READY_TIMEOUT_MS = 20_000;

export interface Vivarium {
  url: string;
  child: ChildProcess;
  /** The data directory, kept between runs. */
  dataDir: string;
}

function onPath(name: string, env: NodeJS.ProcessEnv): string | undefined {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (dir === "") continue;
    const p = join(dir, name);
    if (existsSync(p)) return p;
  }
  return undefined;
}

export function findBinary(env: NodeJS.ProcessEnv = process.env): string {
  const named = env[BINARY_ENV];
  if (named !== undefined && named !== "") {
    if (!existsSync(named))
      throw Failure.usage(`${BINARY_ENV} names ${named}, which does not exist`);
    return named;
  }
  const found = onPath(process.platform === "win32" ? "vivarium.exe" : "vivarium", env);
  if (found !== undefined) return found;
  throw Failure.usage(
    "--network vivarium needs vivarium: install it with `npm i -g --ignore-scripts @vivarium-dev/cli`, " +
      `or set ${BINARY_ENV} to its binary`,
  );
}

export function port(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[PORT_ENV];
  if (raw === undefined || raw === "") return DEFAULT_PORT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535)
    throw Failure.usage(`${PORT_ENV} must be a port, got ${raw}`);
  return n;
}

function listening(p: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port: p });
    const done = (ok: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), 500);
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/** The project's vivarium state: discarded by `--reset`. */
export function stateDir(root: string): string {
  return join(root, STATE_DIR);
}

export function reset(root: string): void {
  const dir = stateDir(root);
  if (!existsSync(dir)) return;
  try {
    rmSync(dir, { recursive: true });
  } catch (e) {
    throw Failure.runtime(ioErrorText(e));
  }
}

async function xrpc<T>(url: string, method: string, body?: unknown): Promise<T> {
  const res = await fetch(`${url}/xrpc/${method}`, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw Failure.runtime(`vivarium refused ${method}: ${res.status} ${text}`);
  return JSON.parse(text) as T;
}

/**
 * Starts vivarium sealed (`--no-upstream`) on loopback with its data under the project, and waits
 * for it to answer. Its own process group, so the terminal's Ctrl-C reaches `hpy` and HappyView,
 * and `hpy` stops vivarium last.
 */
export async function start(root: string, status: (m: string) => void): Promise<Vivarium> {
  const binary = findBinary();
  const p = port();
  if (await listening(p)) {
    throw Failure.usage(
      `something already listens on 127.0.0.1:${p}; stop it, or set ${PORT_ENV} to another port`,
    );
  }
  const dataDir = join(stateDir(root), "network");
  try {
    createDirAll(dataDir);
  } catch (e) {
    throw Failure.runtime(ioErrorText(e));
  }
  const url = `http://localhost:${p}`;
  status(`starting vivarium on ${url}`);
  const child = spawn(
    binary,
    ["serve", "--port", String(p), "--host", "127.0.0.1", "--data", dataDir, "--no-upstream"],
    { cwd: root, detached: true, stdio: ["ignore", "ignore", "inherit"] },
  );
  let exited: number | null | undefined;
  child.once("exit", (code) => {
    exited = code;
  });
  const spawnError = new Promise<Error>((resolve) => child.once("error", resolve));
  const deadline = Date.now() + READY_TIMEOUT_MS;
  for (;;) {
    if (exited !== undefined)
      throw Failure.runtime(`vivarium exited with code ${exited} before it was ready`);
    const err = await Promise.race([spawnError, new Promise<undefined>((r) => setTimeout(r, 100))]);
    if (err !== undefined)
      throw Failure.runtime(`could not start vivarium (${binary}): ${err.message}`);
    try {
      const info = await xrpc<{ url?: string }>(url, "localhost.vivarium.getInfo");
      if (info.url !== undefined) break;
    } catch {}
    if (Date.now() > deadline) {
      stop({ url, child, dataDir });
      throw Failure.runtime(`vivarium did not answer on ${url} within ${READY_TIMEOUT_MS / 1000}s`);
    }
  }
  return { url, child, dataDir };
}

export function stop(v: Vivarium): void {
  if (v.child.exitCode !== null || v.child.pid === undefined) return;
  try {
    // The whole group: the npm wrapper, when that is what PATH found, forwards to the binary.
    process.kill(-v.child.pid, "SIGTERM");
  } catch {
    v.child.kill("SIGTERM");
  }
}

/** The superadmin's DID, creating the account on the first run. */
export async function seedSuperadmin(v: Vivarium): Promise<string> {
  const { accounts } = await xrpc<{ accounts: { did: string; handle: string }[] }>(
    v.url,
    "localhost.vivarium.listAccounts",
  );
  const have = accounts.find((a) => a.handle === SUPERADMIN_HANDLE);
  if (have !== undefined) return have.did;
  const made = await xrpc<{ did: string }>(v.url, "localhost.vivarium.createAccount", {
    handle: SUPERADMIN_HANDLE,
  });
  return made.did;
}

/** What HappyView's dev server is pointed at. Over plain HTTP: vivarium serves no TLS. */
export function happyviewEnv(v: Vivarium, root: string, superadmin: string): [string, string][] {
  const ws = v.url.replace(/^http/, "ws");
  return [
    ["PLC_URL", v.url],
    ["RELAY_URL", v.url],
    ["JETSTREAM_URL", `${ws}/subscribe`],
    ["SUPERADMIN_DID", superadmin],
    [
      "DATABASE_URL",
      `sqlite://${join(stateDir(root), "happyview.db").replaceAll("\\", "/")}?mode=rwc`,
    ],
  ];
}

export function banner(v: Vivarium, superadmin: string): string {
  return (
    `vivarium network ready: ${v.url}\n  sign in to the dashboard with ${superadmin} ` +
    `(${SUPERADMIN_HANDLE}; vivarium is passwordless, and HappyView cannot resolve .test handles, so use the DID)\n  ` +
    "writes stay on this computer; Ctrl-C stops HappyView and vivarium and keeps their data"
  );
}
