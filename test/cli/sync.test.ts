// `hpy hv deploy` refusing to undo dashboard edits, and `hpy hv sync` bringing them into the
// project, against a stand-in for an instance's admin API.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { projectUri, versionUri } from "../../src/plugin/validate.ts";
import { bundle } from "../../src/project/bundle.ts";
import { type LockedPlugin, Lockfile } from "../../src/project/lock.ts";
import { bundleFiles } from "../../src/project/sync.ts";
import { Home, hpy } from "../support/hpy.ts";
import { MockServer, query } from "../support/mock-server.ts";

const KEY = "hv_0123456789abcdef0123456789abcdef";
const PUB = "did:plc:publisher";
const DOC = "src/lexicons/com/example/thing.json";

let home: Home;
let server: MockServer | undefined;
const dirs: string[] = [];
beforeEach(() => {
  home = new Home();
});
afterEach(async () => {
  home.dispose();
  server?.verify();
  await server?.stop();
  server = undefined;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const TOML = `# Mine
[happyview]
version = "3.0.0"

[interpreters]
lua = { did = "${PUB}", name = "lua", version = "1.1.0" }

[lexicons."com.example.thing"]
indexed = true # watched
`;

function lexicon(description: string): string {
  return `${JSON.stringify(
    { lexicon: 1, id: "com.example.thing", defs: { main: { type: "query", description } } },
    null,
    2,
  )}\n`;
}

function tree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "hpy-sync-"));
  dirs.push(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

/** A project at the base: its lock holds `lua` 1.1.0. */
function projectDir(): string {
  const dir = tree({ "happyview.toml": TOML, [DOC]: lexicon("one") });
  const lua: LockedPlugin = {
    id: "lua",
    kind: "interpreter",
    keys: ["lua"],
    project: projectUri(PUB, "lua"),
    version: "1.1.0",
    channel: undefined,
    version_uri: versionUri(PUB, "lua", "1.1.0"),
    manifest_cid: "bafyreimanifest",
    package_cid: "bafkreipackage",
    manifest_blob_cid: "bafkreimanifestblob",
    dependencies: [],
    capabilities: [],
  };
  new Lockfile({ version: 2, happyview: { version: "3.0.0" }, plugins: [lua] }).write(dir);
  return dir;
}

const EDITS = [
  {
    kind: "lexicon",
    id: "com.example.thing",
    path: DOC,
    at: "2026-11-29T20:00:00Z",
    by: "did:plc:editor",
  },
  {
    kind: "lexicon",
    id: "com.example.thing",
    path: "happyview.toml",
    key: ["lexicons", "com.example.thing", "indexed"],
    at: "2026-11-29T20:00:00Z",
    by: "did:plc:editor",
  },
];

async function instance(withLua = true): Promise<MockServer> {
  const s = await MockServer.start();
  server = s;
  const lua = {
    id: "lua",
    name: "lua",
    version: "1.1.0",
    source: "registry",
    enabled: true,
    plugin_type: "interpreter",
    capabilities: {},
    registry: {
      did: PUB,
      name: "lua",
      channel: null,
      unresolved: false,
      version_uri: versionUri(PUB, "lua", "1.1.0"),
    },
  };
  s.given("GET", "/admin/plugins", {
    json: { plugins: withLua ? [lua] : [], encryption_configured: true },
  });
  s.given("GET", "/admin/project", {
    json: {
      sha256: "now",
      deployed_at: "2026-11-29T20:00:00Z",
      deployed_by: "did:plc:editor",
      origin: "dashboard",
      base: { sha256: "base", deployed_at: "2026-11-28T20:00:00Z", deployed_by: "did:plc:me" },
      drift: EDITS,
      plugin_drift: [],
    },
  });
  const r = await hpy(home, ["hv", "login", "--url", s.url, "--key-stdin"], { input: `${KEY}\n` });
  expect(r.code, r.stderr).toBe(0);
  return s;
}

const answer = (dryRun: boolean, drift: unknown[]) => ({
  sha256: "local",
  dry_run: dryRun,
  deployed_at: dryRun ? null : "2026-11-29T21:00:00Z",
  changes: { lexicons: { added: [], changed: ["com.example.thing"], removed: [] } },
  backfills: [],
  warnings: [],
  drift,
  plugin_drift: [],
});

describe("drift since the last deploy", () => {
  it("deploy_refuses_to_undo_a_dashboard_edit", async () => {
    const project = projectDir();
    const s = await instance();
    s.given(
      "PUT",
      "/admin/project",
      {
        json: answer(
          true,
          EDITS.map((e) => ({ ...e, state: "remote" })),
        ),
      },
      query("dry_run", "true"),
    );
    s.given("PUT", "/admin/project", { status: 500 }, query("dry_run", "false")).expect(0);
    const r = await hpy(home, ["hv", "deploy", "--yes"], { cwd: project });
    expect(r.code, r.stderr).toBe(2);
    expect(r.stderr).toContain("lexicon com.example.thing");
    expect(r.stderr).toContain("by did:plc:editor");
    expect(r.stderr).toContain("hpy happyview sync");
    expect(r.stderr).toContain("--force");
  });

  it("a_forced_deploy_overwrites_and_says_so", async () => {
    const project = projectDir();
    const s = await instance();
    s.given(
      "PUT",
      "/admin/project",
      {
        json: answer(
          true,
          EDITS.map((e) => ({ ...e, state: "remote" })),
        ),
      },
      query("dry_run", "true"),
    );
    s.given(
      "PUT",
      "/admin/project",
      {
        json: answer(
          false,
          EDITS.map((e) => ({ ...e, state: "remote" })),
        ),
      },
      query("dry_run", "false"),
      query("force", "true"),
    ).expect(1);
    const r = await hpy(home, ["hv", "deploy", "--yes", "--force"], { cwd: project });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toContain("overwriting changes made on");
  });

  function mountBundles(s: MockServer): void {
    const base = bundle(projectDir(), []);
    const edited = bundle(
      tree({
        "happyview.toml": TOML.replace("indexed = true", "indexed = false"),
        [DOC]: lexicon("two"),
      }),
      [],
    );
    s.given("GET", "/admin/project/bundles/base", { body: Buffer.from(base.bytes) });
    s.given("GET", "/admin/project/bundles/now", { body: Buffer.from(edited.bytes) });
    s.given("GET", "/admin/script-variables", { json: [{ key: "API_TOKEN" }] });
  }

  it("sync_writes_the_dashboard_edits_into_the_project", async () => {
    const project = projectDir();
    // A local change elsewhere in happyview.toml stays.
    writeFileSync(
      join(project, "happyview.toml"),
      TOML.replace('version = "3.0.0"', 'version = "3.0.1"'),
    );
    const s = await instance();
    mountBundles(s);
    const r = await hpy(home, ["hv", "sync"], { cwd: project });
    expect(r.code, r.stderr).toBe(0);
    expect(readFileSync(join(project, DOC), "utf8")).toBe(lexicon("two"));
    const toml = readFileSync(join(project, "happyview.toml"), "utf8");
    expect(toml).toContain('version = "3.0.1"');
    expect(toml).toContain("indexed = false # watched");
    expect(toml.startsWith("# Mine\n")).toBe(true);
    expect(readFileSync(join(project, ".env.example"), "utf8")).toBe("API_TOKEN=\n");
  });

  it("a_dry_run_prints_the_diff_and_writes_nothing", async () => {
    const project = projectDir();
    const s = await instance();
    mountBundles(s);
    const r = await hpy(home, ["hv", "sync", "--dry-run"], { cwd: project });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout + r.stderr).toContain(`+++ b/${DOC}`);
    expect(r.stdout + r.stderr).toContain('"description": "two"');
    expect(readFileSync(join(project, DOC), "utf8")).toBe(lexicon("one"));
  });

  it("a_file_changed_on_both_sides_is_left_and_listed", async () => {
    const project = projectDir();
    writeFileSync(join(project, DOC), lexicon("mine"));
    const s = await instance();
    mountBundles(s);
    const r = await hpy(home, ["hv", "sync"], { cwd: project });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(DOC);
    expect(r.stderr).toContain("--theirs");
    expect(readFileSync(join(project, DOC), "utf8")).toBe(lexicon("mine"));
    // The setting changed only on the instance still lands.
    expect(readFileSync(join(project, "happyview.toml"), "utf8")).toContain("indexed = false");

    const theirs = await hpy(home, ["hv", "sync", "--theirs"], { cwd: project });
    expect(theirs.code, theirs.stderr).toBe(0);
    expect(readFileSync(join(project, DOC), "utf8")).toBe(lexicon("two"));
  });

  it("deploy_judges_drift_itself_before_installing_pending_plugins", async () => {
    const project = projectDir();
    // lua is still to be installed, so the instance can't build the project for the preview.
    const s = await instance(false);
    mountBundles(s);
    s.given(
      "PUT",
      "/admin/project",
      {
        status: 422,
        json: {
          error: "InvalidProject",
          message: "the project did not build, so nothing was applied",
          problems: [{ path: DOC, message: "no interpreter" }],
        },
      },
      query("dry_run", "true"),
    );
    s.given("POST", "*", { status: 500 }).expect(0);
    s.given("PUT", "/admin/project", { status: 500 }, query("dry_run", "false")).expect(0);
    const r = await hpy(home, ["hv", "deploy", "--yes"], { cwd: project });
    expect(r.code, r.stderr).toBe(2);
    expect(r.stderr).toContain("lexicon com.example.thing");
    expect(r.stderr).toContain("hpy happyview sync");
  });
});

describe("root configs", () => {
  const TSCONFIG = '{ "compilerOptions": { "paths": { "@/*": ["src/*"] } } }\n';

  async function serving(version: string): Promise<MockServer> {
    const s = await instance();
    s.given("GET", "/config", { json: { version, cli_client_key: "hvc_hpy" } });
    s.given("PUT", "/admin/project", { json: answer(true, []) }, query("dry_run", "true"));
    return s;
  }

  const sent = (s: MockServer) => {
    const put = s.requests.find((q) => q.method === "PUT" && q.path === "/admin/project");
    expect(put).toBeDefined();
    return bundleFiles(new Uint8Array(put?.body ?? []));
  };

  it("deploy_sends_them_to_a_happyview_that_takes_them", async () => {
    const project = projectDir();
    writeFileSync(join(project, "tsconfig.json"), TSCONFIG);
    const s = await serving("3.0.0-beta.58");
    const r = await hpy(home, ["hv", "deploy", "--dry-run"], { cwd: project });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).not.toContain("not sending");
    expect(new TextDecoder().decode(sent(s).get("tsconfig.json"))).toBe(TSCONFIG);
  });

  it("deploy_leaves_them_behind_for_an_older_happyview_and_says_so", async () => {
    const project = projectDir();
    writeFileSync(join(project, "tsconfig.json"), TSCONFIG);
    writeFileSync(join(project, "jsconfig.json"), "{}");
    const s = await serving("3.0.0-beta.57");
    const r = await hpy(home, ["hv", "deploy", "--dry-run"], { cwd: project });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toContain("not sending jsconfig.json, tsconfig.json");
    expect(r.stderr).toContain("HappyView 3.0.0-beta.57");
    expect(r.stderr).toContain("3.0.0-beta.58");
    expect([...sent(s).keys()].some((f) => f.endsWith("config.json"))).toBe(false);
  });

  it("a_project_without_them_never_asks_the_version", async () => {
    const project = projectDir();
    const s = await instance();
    s.given("GET", "/config", { status: 500 }).expect(0);
    s.given("PUT", "/admin/project", { json: answer(true, []) }, query("dry_run", "true"));
    const r = await hpy(home, ["hv", "deploy", "--dry-run"], { cwd: project });
    expect(r.code, r.stderr).toBe(0);
  });

  it("sync_brings_back_a_config_edited_on_the_instance", async () => {
    const project = projectDir();
    writeFileSync(join(project, "tsconfig.json"), TSCONFIG);
    const s = await instance();
    const base = bundle(project, [], true);
    const edited = TSCONFIG.replace('"@/*"', '"~/*"');
    const now = bundle(
      tree({ "happyview.toml": TOML, [DOC]: lexicon("one"), "tsconfig.json": edited }),
      [],
      true,
    );
    s.given("GET", "/admin/project/bundles/base", { body: Buffer.from(base.bytes) });
    s.given("GET", "/admin/project/bundles/now", { body: Buffer.from(now.bytes) });
    s.given("GET", "/admin/script-variables", { json: [] });
    const r = await hpy(home, ["hv", "sync"], { cwd: project });
    expect(r.code, r.stderr).toBe(0);
    expect(readFileSync(join(project, "tsconfig.json"), "utf8")).toBe(edited);
  });
});
