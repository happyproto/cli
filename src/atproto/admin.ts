// hpy-atproto/src/admin.rs: a HappyView instance's admin API, as `hpy` talks
// to it: signed in with the session `hpy happyview login` registered, or with
// an `hv_` API key (for CI) sent as a bearer token, and the calls a deploy makes.
import { type Json, sortKeys } from "../core/output.ts";
import {
  array,
  bool,
  type Decoder,
  field,
  fromSlice,
  fromValueNode,
  map,
  type Node,
  node,
  optional,
  str as strDe,
  struct,
  u32,
  withDefault,
} from "../core/serde-json.ts";
import type { Credential } from "./credential.ts";
import { AtprotoError } from "./error.ts";
import { nodeJson, request, statusText, transportError } from "./http.ts";
import {
  INSTALLED_LIST,
  type InstalledTemplate,
  TEMPLATE_INSTALLED,
  TEMPLATE_PREVIEW,
  TEMPLATE_REMOVED,
  type TemplateInstall,
  type TemplateInstalled,
  type TemplatePreview,
  type TemplateRemoval,
  type TemplateRemoved,
} from "./templates.ts";

/** instance.rs `KEY_VAR`, repeated here so admin.ts does not import instance.ts. */
const KEY_VAR = "HPY_HV_API_KEY";

/** How a request proves who sends it. */
type AdminAuth = { kind: "apiKey"; key: string } | { kind: "session"; cred: Credential };

/** A plugin as `GET /admin/plugins` lists it; only what a deploy compares. */
export interface InstalledPlugin {
  id: string;
  version: string;
  plugin_type: string;
  /** The registry project it was installed from; null for a URL or file install. */
  registry: InstalledFrom | null;
  /** What the installed version declares, by name. */
  capabilities: { declared: { name: string }[] };
}

export interface InstalledFrom {
  did: string | null;
  name: string | null;
  version_uri: string | null;
}

export const declaredCapabilities = (p: InstalledPlugin): string[] =>
  p.capabilities.declared.map((c) => c.name);

/**
 * admin/script_variables.rs: a variable as `GET /admin/script-variables` lists it. The masked
 * preview is left out: it is the same fixed mask for every variable.
 */
export interface ScriptVariable {
  key: string;
  /** The instance can't read the stored value with its current key, so setting it again is the only way to recover it. */
  unreadable: boolean;
  created_at: string | undefined;
  updated_at: string | undefined;
}

const SCRIPT_VARIABLE = struct("ScriptVariable", {
  key: strDe,
  unreadable: withDefault(bool, false),
  created_at: withDefault(optional(strDe), undefined),
  updated_at: withDefault(optional(strDe), undefined),
});

const DERELICT_HOOK = struct("DerelictHook", {
  trigger_id: strDe,
  plugin_id: strDe,
  hook: strDe,
  reason: strDe,
  path: withDefault(optional(strDe), undefined),
});

/**
 * A script on a plugin hook nothing installed reaches: its plugin isn't installed
 * (`plugin_not_installed`), or no longer declares the plugin hook (`hook_not_declared`).
 */
export interface DerelictHook {
  trigger_id: string;
  plugin_id: string;
  hook: string;
  reason: string;
  path?: string;
}

/** Something wrong with a project file, as the instance's loader says it. */
export interface ProjectProblem {
  path: string;
  line: number | null;
  message: string;
}

export function problemText(p: ProjectProblem): string {
  if (p.path === "") return p.message;
  return p.line !== null ? `${p.path}:${p.line}: ${p.message}` : `${p.path}: ${p.message}`;
}

/**
 * One place the dashboard changed in the deployed project since the last deploy: a file, a key
 * of `happyview.toml` (`key`), or for a network lexicon or labeler, the list it left.
 */
export interface DriftEdit {
  kind: string;
  id: string;
  path: string;
  key: string[];
  at: string;
  by: string;
}

/** A dashboard edit a deploy would undo: changed there only (`remote`), or in both. */
export interface Drifted extends DriftEdit {
  state: string;
}

/** An interpreter or library installed at another version than the last deploy recorded. */
export interface PluginDrift {
  id: string;
  deployed: string | null;
  installed: string | null;
}

/** A deploy as the instance recorded it. */
export interface DeploySummary {
  sha256: string;
  deployed_at: string | null;
  deployed_by: string | null;
}

/** The project an instance serves, as `GET /admin/project` answers. */
export interface DeployedProject {
  sha256: string;
  deployed_at: string | null;
  deployed_by: string | null;
  /** Why the stored project failed to build at the last boot; empty when it is served. */
  problems: ProjectProblem[];
  /** `hpy` or `dashboard`; null from a HappyView that doesn't say. */
  origin: string | null;
  /** The last `hpy happyview deploy`; null from a HappyView that doesn't track dashboard edits. */
  base: DeploySummary | null;
  /** What the dashboard changed since `base`. */
  drift: DriftEdit[];
  pluginDrift: PluginDrift[];
}

/** What one kind of thing in the project gained, changed or lost. */
export interface Changes {
  added: string[];
  changed: string[];
  removed: string[];
}

export const changesEmpty = (c: Changes) =>
  c.added.length === 0 && c.changed.length === 0 && c.removed.length === 0;

/** What `PUT /admin/project` did, or on a dry run would do. */
export interface ProjectDeploy {
  sha256: string;
  dry_run: boolean;
  deployed_at: string | null;
  /** By kind (`lexicons`, `scripts`, …), in key order as a BTreeMap holds them. */
  changes: Record<string, Changes>;
  backfills: string[];
  warnings: ProjectProblem[];
  /** Dashboard edits since the last deploy that this bundle would undo. */
  drift: Drifted[];
  pluginDrift: PluginDrift[];
}

/** Nothing in the project differs from what the instance serves. */
export const deployEmpty = (d: ProjectDeploy) =>
  Object.values(d.changes).every(changesEmpty) && d.backfills.length === 0;

/** What `getOptional` got. */
export type Optional =
  | { kind: "read"; value: Json }
  | { kind: "notServed" }
  | { kind: "notPermitted" };

interface Refusal {
  error: string | null;
  message: string | null;
  actionUrl: string | null;
  actionLabel: string | null;
  dependents: string[];
  problems: ProjectProblem[];
}

// The structs serde derives in admin.rs, with their Rust names (they appear in errors).
const PROBLEM = struct("ProjectProblem", {
  path: withDefault(strDe, ""),
  line: withDefault(optional(u32), undefined),
  message: strDe,
});
const toProblem = (p: { path: string; line: number | undefined; message: string }) => ({
  path: p.path,
  line: p.line ?? null,
  message: p.message,
});
const INSTALLED_PLUGIN = struct("InstalledPlugin", {
  id: strDe,
  version: strDe,
  plugin_type: strDe,
  registry: withDefault(
    optional(
      struct("InstalledFrom", {
        did: withDefault(optional(strDe), undefined),
        name: withDefault(optional(strDe), undefined),
        version_uri: withDefault(optional(strDe), undefined),
      }),
    ),
    undefined,
  ),
  capabilities: withDefault(
    struct("InstalledCapabilities", {
      declared: withDefault(array(struct("DeclaredCapability", { name: strDe })), () => []),
    }),
    () => ({ declared: [] }),
  ),
});
const toPlugin = (p: ReturnType<typeof INSTALLED_PLUGIN>): InstalledPlugin => ({
  id: p.id,
  version: p.version,
  plugin_type: p.plugin_type,
  registry:
    p.registry === undefined
      ? null
      : {
          did: p.registry.did ?? null,
          name: p.registry.name ?? null,
          version_uri: p.registry.version_uri ?? null,
        },
  capabilities: { declared: p.capabilities.declared.map((c) => ({ name: c.name })) },
});
const PLUGIN_LIST = struct("PluginList", { plugins: array(INSTALLED_PLUGIN) });
const REFUSAL = struct("Refusal", {
  error: optional(strDe),
  message: optional(strDe),
  action_url: field(optional(strDe), { rename: "actionUrl" }),
  action_label: field(optional(strDe), { rename: "actionLabel" }),
  dependents: withDefault(array(strDe), () => []),
  problems: withDefault(array(PROBLEM), () => []),
});
const DRIFT_EDIT = {
  kind: strDe,
  id: strDe,
  path: withDefault(strDe, ""),
  key: withDefault(array(strDe), () => []),
  at: withDefault(strDe, ""),
  by: withDefault(strDe, ""),
};
const EDIT = struct("Edit", DRIFT_EDIT);
const DRIFTED = struct("Drifted", { ...DRIFT_EDIT, state: withDefault(strDe, "remote") });
const PLUGIN_DRIFT = struct("PluginDrift", {
  id: strDe,
  deployed: withDefault(optional(strDe), undefined),
  installed: withDefault(optional(strDe), undefined),
});
const toPluginDrift = (p: ReturnType<typeof PLUGIN_DRIFT>): PluginDrift => ({
  id: p.id,
  deployed: p.deployed ?? null,
  installed: p.installed ?? null,
});
const RAW_DEPLOYED = struct("RawDeployed", {
  sha256: strDe,
  deployed_at: withDefault(optional(strDe), undefined),
  deployed_by: withDefault(optional(strDe), undefined),
  origin: withDefault(optional(strDe), undefined),
  base: withDefault(
    optional(
      struct("DeploySummary", {
        sha256: strDe,
        deployed_at: withDefault(optional(strDe), undefined),
        deployed_by: withDefault(optional(strDe), undefined),
      }),
    ),
    undefined,
  ),
  drift: withDefault(array(EDIT), () => []),
  plugin_drift: withDefault(array(PLUGIN_DRIFT), () => []),
  error: withDefault(
    optional(struct("RawBootError", { problems: withDefault(array(PROBLEM), () => []) })),
    undefined,
  ),
});
const CHANGES = struct("Changes", {
  added: withDefault(array(strDe), () => []),
  changed: withDefault(array(strDe), () => []),
  removed: withDefault(array(strDe), () => []),
});
const PROJECT_DEPLOY = struct("ProjectDeploy", {
  sha256: strDe,
  dry_run: bool,
  deployed_at: withDefault(optional(strDe), undefined),
  changes: withDefault(map(CHANGES), () => new Map()),
  backfills: withDefault(array(strDe), () => []),
  warnings: withDefault(array(PROBLEM), () => []),
  drift: withDefault(array(DRIFTED), () => []),
  plugin_drift: withDefault(array(PLUGIN_DRIFT), () => []),
});

/** `serde_json::from_slice(..).unwrap_or_default()`: any shape that does not fit is no refusal at all. */
function refusal(bytes: Uint8Array): Refusal {
  try {
    const r = fromSlice(bytes, REFUSAL);
    return {
      error: r.error ?? null,
      message: r.message ?? null,
      actionUrl: r.action_url ?? null,
      actionLabel: r.action_label ?? null,
      dependents: r.dependents,
      problems: r.problems.map(toProblem),
    };
  } catch {
    return {
      error: null,
      message: null,
      actionUrl: null,
      actionLabel: null,
      dependents: [],
      problems: [],
    };
  }
}

type Body = { kind: "none" } | { kind: "json"; value: Json } | { kind: "gzip"; bytes: Uint8Array };

/** One path segment, as `form_urlencoded::byte_serialize` writes it. */
function segment(s: string): string {
  return new URLSearchParams({ x: s }).toString().slice(2);
}

export class Admin {
  readonly base: string;
  readonly #auth: AdminAuth;

  private constructor(base: string, auth: AdminAuth) {
    this.base = base.replace(/\/+$/, "");
    this.#auth = auth;
  }

  /** Signed in with an API key. */
  static withKey(base: string, key: string): Admin {
    return new Admin(base, { kind: "apiKey", key });
  }

  /** Signed in as the user whose session `cred` holds, on the instance it was registered with. */
  static withSession(cred: Credential): Admin {
    return new Admin(cred.registry, { kind: "session", cred });
  }

  /** The key is a secret; never print it. */
  toString(): string {
    return `Admin { base: ${JSON.stringify(this.base)}, .. }`;
  }
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return this.toString();
  }

  /** Sends one admin request; only a request that never got an answer is an error here. */
  async #request(
    what: string,
    method: string,
    path: string,
    body: Body,
    ifMatch: string | null = null,
  ): Promise<{ status: number; bytes: Uint8Array }> {
    const url = `${this.base}/admin${path}`;
    const headers: Record<string, string> = {};
    if (this.#auth.kind === "apiKey") {
      headers.authorization = `Bearer ${this.#auth.key}`;
    } else {
      const c = this.#auth.cred;
      headers.authorization = `DPoP ${c.accessToken}`;
      headers.dpop = await c.dpopKey.proof(method, url, c.accessToken, null);
      headers["x-client-key"] = c.clientKey;
    }
    let payload: string | Uint8Array | undefined;
    if (body.kind === "json") {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(sortKeys(body.value));
    } else if (body.kind === "gzip") {
      headers["content-type"] = "application/gzip";
      payload = body.bytes;
    }
    if (ifMatch !== null) headers["if-match"] = `"${ifMatch}"`;
    let resp: Response;
    try {
      resp = await request(url, {
        method,
        headers,
        ...(payload !== undefined ? { body: payload } : {}),
        timeout: 120,
      });
    } catch (e) {
      throw AtprotoError.other(`could not reach ${this.base} (${what}): ${transportError(e)}`);
    }
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await resp.arrayBuffer());
    } catch (e) {
      throw AtprotoError.other(transportError(e));
    }
    return { status: resp.status, bytes };
  }

  /** The JSON body of a successful answer (null for an empty one), or the refusal as an error. */
  #answer(what: string, status: number, bytes: Uint8Array): Json {
    return nodeJson(this.#answerNode(what, status, bytes));
  }

  /** `#send`, keeping the answer as a `Value` for a typed decode. */
  async #sendNode(what: string, method: string, path: string, body?: Json): Promise<Node> {
    const { status, bytes } = await this.#request(
      what,
      method,
      path,
      body === undefined ? { kind: "none" } : { kind: "json", value: body },
    );
    return this.#answerNode(what, status, bytes);
  }

  /** `serde_json::from_value::<T>`, its error worded `<base> <what>: <error>`. */
  #decode<T>(value: Node, decoder: Decoder<T>, what: string): T {
    try {
      return fromValueNode(value, decoder);
    } catch (e) {
      throw AtprotoError.other(`${this.base} ${what}: ${(e as Error).message}`);
    }
  }

  async #send(what: string, method: string, path: string, body?: Json): Promise<Json> {
    const { status, bytes } = await this.#request(
      what,
      method,
      path,
      body === undefined ? { kind: "none" } : { kind: "json", value: body },
    );
    return this.#answer(what, status, bytes);
  }

  /** The project the instance serves; null when none was ever deployed. */
  async project(): Promise<DeployedProject | null> {
    const what = "reading the deployed project";
    const { status, bytes } = await this.#request(what, "GET", "/project", { kind: "none" });
    if (status === 404) {
      if (refusal(bytes).error === "NoProject") return null;
      throw AtprotoError.other(
        `${this.base} has no project deploys; it runs a HappyView too old for \`hpy happyview deploy\``,
      );
    }
    const raw = this.#decode(
      this.#answerNode(what, status, bytes),
      RAW_DEPLOYED,
      "described its project unreadably",
    );
    return {
      sha256: raw.sha256,
      deployed_at: raw.deployed_at ?? null,
      deployed_by: raw.deployed_by ?? null,
      problems: (raw.error?.problems ?? []).map(toProblem),
      origin: raw.origin ?? null,
      base:
        raw.base === undefined
          ? null
          : {
              sha256: raw.base.sha256,
              deployed_at: raw.base.deployed_at ?? null,
              deployed_by: raw.base.deployed_by ?? null,
            },
      drift: raw.drift,
      pluginDrift: raw.plugin_drift.map(toPluginDrift),
    };
  }

  /** A bundle the instance keeps, by its hash; null when it keeps none by that hash. */
  async projectBundle(sha256: string): Promise<Uint8Array | null> {
    const what = "reading a deployed bundle";
    const { status, bytes } = await this.#request(
      what,
      "GET",
      `/project/bundles/${segment(sha256)}`,
      { kind: "none" },
    );
    if (status === 404) return null;
    if (status < 200 || status >= 300) throw this.#refused(what, status, refusal(bytes));
    return bytes;
  }

  /**
   * Sends a project bundle. `seen` is the sha256 of the project this deploy
   * compared against, so one deployed meanwhile is not overwritten. `force`
   * deploys over dashboard edits the bundle would undo.
   */
  async deployProject(
    bundle: Uint8Array,
    dryRun: boolean,
    seen: string | null,
    force = false,
  ): Promise<ProjectDeploy> {
    const what = dryRun ? "checking the project" : "deploying the project";
    const { status, bytes } = await this.#request(
      what,
      "PUT",
      `/project?dry_run=${dryRun}${force ? "&force=true" : ""}`,
      { kind: "gzip", bytes: bundle },
      seen,
    );
    const d = this.#decode(
      this.#answerNode(what, status, bytes),
      PROJECT_DEPLOY,
      `answered ${what} unreadably`,
    );
    return {
      sha256: d.sha256,
      dry_run: d.dry_run,
      deployed_at: d.deployed_at ?? null,
      changes: Object.fromEntries(d.changes),
      backfills: d.backfills,
      warnings: d.warnings.map(toProblem),
      drift: d.drift,
      pluginDrift: d.plugin_drift.map(toPluginDrift),
    };
  }

  #refused(what: string, status: number, r: Refusal): AtprotoError {
    const base = this.base;
    const said = (needle: string) => [r.error, r.message].some((m) => m?.includes(needle));
    if (status === 401) {
      return this.#auth.kind === "session"
        ? AtprotoError.loginRequired(
            `your sign-in to ${base} has expired or was revoked; run \`hpy hv login --url ${base}\``,
          )
        : AtprotoError.loginRequired(
            `${base} refused the API key; create a new one in its dashboard and set ${KEY_VAR} (or pipe it to \`hpy hv login --url ${base} --key-stdin\`)`,
          );
    }
    // Before the 403 arms: a limit isn't a missing permission.
    if (r.error === "LimitReached") {
      const why =
        r.message !== null && r.message.trim() !== ""
          ? r.message
          : "the instance's limits don't allow it";
      let message = `${base} refused ${what}: ${why.trim()}`;
      if (r.actionLabel !== null && r.actionUrl !== null) {
        const label = r.actionLabel.trim();
        const url = r.actionUrl.trim();
        if (label !== "" && (url.startsWith("https://") || url.startsWith("http://")))
          message += `\n  ${label}: ${url}`;
      }
      return AtprotoError.other(message);
    }
    if (r.error === "InvalidProject") {
      let message = `${base} refused the project`;
      if (r.message !== null) message = `${message}: ${r.message}`;
      for (const p of r.problems) message += `\n  • ${problemText(p)}`;
      return AtprotoError.registry("InvalidProject", message);
    }
    if (status === 412)
      return AtprotoError.other(
        `the project on ${base} changed since this deploy read it; run the deploy again to see what it would change now`,
      );
    if (status === 409 && r.error === "ProjectFromFile")
      return AtprotoError.other(
        `${base} takes its project from a directory (HAPPYVIEW_PROJECT), so a deploy can't change it; update that directory instead`,
      );
    if (status === 413)
      return AtprotoError.other(
        `the project is too large for ${base} to accept; it takes bundles up to 50 MB compressed`,
      );
    if (status === 403) {
      if (said("not a user"))
        return AtprotoError.other(
          `your account isn't an admin of ${base}; ask its owner to add you in its dashboard`,
        );
      if (said("API client's session"))
        return AtprotoError.loginRequired(
          `${base} doesn't accept this sign-in for deploying; run \`hpy hv login --url ${base}\``,
        );
      if (said("did not grant dev.happyview.adminFull"))
        return AtprotoError.loginRequired(
          `your sign-in to ${base} didn't grant managing it; run \`hpy hv login --url ${base}\` and approve managing your HappyView instances`,
        );
      const why = r.message ?? r.error;
      return this.#auth.kind === "session"
        ? AtprotoError.other(
            `${base} refused ${what}: ${why ?? "your account is not allowed to"}. Ask its owner to give your account that permission in its dashboard`,
          )
        : AtprotoError.other(
            `${base} refused ${what}: ${why ?? "the API key's user is not allowed to"}. Give the API key that permission in the dashboard, or create one that has it`,
          );
    }
    let detail =
      r.error !== null && r.message !== null
        ? `${r.error}: ${r.message}`
        : (r.error ?? r.message ?? `HTTP ${statusText(status)}`);
    if (r.dependents.length > 0) detail = `${detail} (${r.dependents.join(", ")} depend on it)`;
    return AtprotoError.other(`${base} refused ${what} (${detail})`);
  }

  /**
   * `#answer`, keeping the answer as serde_json's `Value` holds it (its numbers' kinds, for a
   * caller that writes it back out).
   */
  #answerNode(what: string, status: number, bytes: Uint8Array): Node {
    if (status >= 200 && status < 300) {
      if (bytes.length === 0) return { kind: "null", value: null, start: 0, end: 0 };
      try {
        return fromSlice(bytes, node);
      } catch (e) {
        throw AtprotoError.other(
          `${this.base} answered ${what} with something unreadable: ${(e as Error).message}`,
        );
      }
    }
    throw this.#refused(what, status, refusal(bytes));
  }

  /** `get`, as a parsed `Value`. */
  async getNode(what: string, path: string): Promise<Node> {
    const { status, bytes } = await this.#request(what, "GET", path, { kind: "none" });
    return this.#answerNode(what, status, bytes);
  }

  /** `getIfPermitted`, as a parsed `Value`; undefined when not permitted. */
  async getNodeIfPermitted(what: string, path: string): Promise<Node | undefined> {
    const { status, bytes } = await this.#request(what, "GET", path, { kind: "none" });
    if (status === 403 && refusal(bytes).error !== "LimitReached") return undefined;
    return this.#answerNode(what, status, bytes);
  }

  /** `getOptional`, as a parsed `Value`. */
  async getNodeOptional(
    what: string,
    path: string,
  ): Promise<{ kind: "read"; value: Node } | { kind: "notServed" } | { kind: "notPermitted" }> {
    const { status, bytes } = await this.#request(what, "GET", path, { kind: "none" });
    if (status === 404) return { kind: "notServed" };
    if (status === 403 && refusal(bytes).error !== "LimitReached") return { kind: "notPermitted" };
    return { kind: "read", value: this.#answerNode(what, status, bytes) };
  }

  /** Any admin read, as the JSON it answers; `path` is under `/admin`. */
  async get(what: string, path: string): Promise<Json> {
    return this.#send(what, "GET", path);
  }

  /** `get`, answering null rather than an error on a 403 that is not a reached limit. */
  async getIfPermitted(what: string, path: string): Promise<Json | null> {
    const { status, bytes } = await this.#request(what, "GET", path, { kind: "none" });
    if (status === 403 && refusal(bytes).error !== "LimitReached") return null;
    return this.#answer(what, status, bytes);
  }

  /** `get` for a read an older instance may not serve: 404 is notServed, 403 notPermitted. */
  async getOptional(what: string, path: string): Promise<Optional> {
    const { status, bytes } = await this.#request(what, "GET", path, { kind: "none" });
    if (status === 404) return { kind: "notServed" };
    if (status === 403 && refusal(bytes).error !== "LimitReached") return { kind: "notPermitted" };
    return { kind: "read", value: this.#answer(what, status, bytes) };
  }

  /**
   * Scripts on plugin hooks nothing installed reaches. Null from an instance that
   * predates plugin hooks, which has no such scripts.
   */
  async derelictHooks(): Promise<DerelictHook[] | null> {
    const what = "listing scripts on derelict plugin hooks";
    const { status, bytes } = await this.#request(what, "GET", "/scripts/derelict-hooks", {
      kind: "none",
    });
    if (status === 404) return null;
    return this.#decode(
      this.#answerNode(what, status, bytes),
      array(DERELICT_HOOK),
      "listed its scripts on derelict plugin hooks unreadably",
    ) as DerelictHook[];
  }

  /** Every installed plugin. */
  async plugins(): Promise<InstalledPlugin[]> {
    const out = await this.#sendNode("listing plugins", "GET", "/plugins");
    return this.#decode(out, PLUGIN_LIST, "listed its plugins unreadably").plugins.map(toPlugin);
  }

  /**
   * Installs one exact version of a registry project, accepting `capabilities`
   * on the operator's behalf. The accepted set is sent even when empty: an
   * absent `accepted_capabilities` reads as accepting nothing.
   */
  async install(
    did: string,
    name: string,
    version: string,
    capabilities: string[],
  ): Promise<InstalledPlugin> {
    const out = await this.#sendNode(`installing ${name} ${version}`, "POST", "/plugins", {
      registry: { did, name, version },
      accepted_capabilities: capabilities,
    });
    return toPlugin(
      this.#decode(out, INSTALLED_PLUGIN, `answered the install of ${name} unreadably`),
    );
  }

  /** Moves an installed registry plugin to one exact version, accepting `capabilities` for it. */
  async reload(id: string, version: string, capabilities: string[]): Promise<void> {
    await this.#send(`moving ${id} to ${version}`, "POST", `/plugins/${segment(id)}/reload`, {
      registry: { version },
      accepted_capabilities: capabilities,
    });
  }

  /** Uninstalls a plugin; refused while others depend on it. */
  async remove(id: string): Promise<void> {
    await this.#send(`removing ${id}`, "DELETE", `/plugins/${segment(id)}`);
  }

  // admin/templates.rs.

  /** The templates the deployed project records as installed. */
  async templates(): Promise<InstalledTemplate[]> {
    const out = await this.#sendNode("listing templates", "GET", "/templates");
    return this.#decode(out, INSTALLED_LIST, "listed its templates unreadably");
  }

  /** What installing or upgrading the package at `url` would do. */
  async previewTemplate(url: string, sha256: string | undefined): Promise<TemplatePreview> {
    const body: { [k: string]: Json } = { url };
    if (sha256 !== undefined) body.sha256 = sha256;
    const out = await this.#sendNode(`previewing ${url}`, "POST", "/templates/preview", body);
    return this.#decode(out, TEMPLATE_PREVIEW, "previewed the template unreadably");
  }

  /** Installs or upgrades a template as its preview showed it. */
  async installTemplate(install: TemplateInstall): Promise<TemplateInstalled> {
    const out = await this.#sendNode(`installing ${install.url}`, "POST", "/templates", install);
    return this.#decode(out, TEMPLATE_INSTALLED, "answered the template install unreadably");
  }

  /** Removes an installed template, or with `dryRun` says what removing it would do. */
  async removeTemplate(
    id: string,
    removal: TemplateRemoval,
    dryRun: boolean,
  ): Promise<TemplateRemoved> {
    const out = await this.#sendNode(
      dryRun ? `checking the removal of ${id}` : `removing ${id}`,
      "DELETE",
      `/templates/${segment(id)}?dry_run=${dryRun}`,
      removal,
    );
    return this.#decode(out, TEMPLATE_REMOVED, `answered the removal of ${id} unreadably`);
  }

  // admin/script_variables.rs. A variable's value is a secret: it goes out in the body of the
  // request that sets it and nowhere else, and the errors are built from the call's name and
  // the instance's answer, never from what was sent.

  /** Every variable the instance has, without its value. */
  async scriptVariables(): Promise<ScriptVariable[]> {
    const out = await this.#sendNode("listing script variables", "GET", "/script-variables");
    return this.#decode(
      out,
      array(SCRIPT_VARIABLE),
      "listed its script variables unreadably",
    ) as ScriptVariable[];
  }

  /** Creates the variable `key`, or replaces its value. */
  async setScriptVariable(key: string, value: string): Promise<void> {
    await this.#send(`setting ${key}`, "POST", "/script-variables", { key, value });
  }
}
