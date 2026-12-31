// `hpy hv template`: on the project, against a fake HappyView binary and a fake registry; with
// --url, against a stand-in for an instance's admin API.
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hpy } from "../support/hpy.ts";
import { HV_DID, mountRegistry, Plugin, Stack, says } from "../support/hv-stack.ts";
import { query } from "../support/mock-server.ts";
import { packageOf } from "../support/template.ts";

const unix = process.platform !== "win32";
const KEY = "hv_0123456789abcdef0123456789abcdef";
const PKG = "https://templates.example/bookmarks-0.1.0.tar.gz";

let stacks: Stack[] = [];
afterEach(async () => {
  for (const s of stacks) {
    s.server.verify();
    await s.dispose();
  }
  stacks = [];
});
const newStack = async () => {
  const s = await Stack.start();
  stacks.push(s);
  return s;
};

const read = (p: string) => readFileSync(p, "utf8");

const MANIFEST = `[template]
id = "bookmarks"
version = "0.1.0"

[requires.interpreters]
happyview-typescript = { did = "${HV_DID}", version = ">=1.0.0" }

[requires.libraries]
happyview-db = { did = "${HV_DID}", version = ">=1.0.0" }
`;

const RECORDED = `\n[templates.bookmarks]\nversion = "0.1.0"\nsha256 = "bb"\nurl = "${PKG}"\n`;

/** The binary's add, as far as hpy reads it: the entry it records and the package it keeps. */
function binaryAdds(stack: Stack): Record<string, string> {
  mkdirSync(join(stack.project, ".happyview/templates"), { recursive: true });
  writeFileSync(
    join(stack.project, ".happyview/templates/bb.tar.gz"),
    packageOf({ "template.toml": MANIFEST }),
  );
  const extra = join(stack.project, "recorded.toml");
  writeFileSync(extra, RECORDED);
  return { HV_THEN: `cat ${extra} >> happyview.toml` };
}

describe("on the project", () => {
  it.skipIf(!unix)("adds the template with the binary, then the plugins it needs", async () => {
    const stack = await newStack();
    mountRegistry(stack, [
      Plugin.interpreter("happyview-typescript", "typescript", "\0asm ts"),
      Plugin.library("happyview-db", "db", "\0asm db"),
    ]);
    const r = await stack.hpy(
      ["hv", "template", "add", "pkg.tar.gz", "--keep", "src/a.ts", "--json"],
      binaryAdds(stack),
    );
    expect(r.code, r.stderr).toBe(0);
    expect(stack.readLog()).toContain(
      `template add . ${join(realpathSync(stack.project), "pkg.tar.gz")} --keep src/a.ts`,
    );
    const toml = read(join(stack.project, "happyview.toml"));
    expect(toml).toContain(
      `typescript = { did = "${HV_DID}", name = "happyview-typescript", channel = "latest" }`,
    );
    expect(toml).toContain(`db = { did = "${HV_DID}", name = "happyview-db", channel = "latest" }`);
    const out = JSON.parse(r.stdout);
    expect(out.template).toEqual({ id: "bookmarks", version: "0.1.0", sha256: "bb" });
    expect(out.added.map((a: { key: string }) => a.key)).toEqual(["typescript", "db"]);
  });

  it.skipIf(!unix)("leaves a plugin the project already names", async () => {
    const stack = await newStack();
    writeFileSync(
      join(stack.project, "happyview.toml"),
      `[happyview]\nversion = "3.0.0-alpha.12"\n[interpreters]\n` +
        `ts = { did = "${HV_DID}", name = "happyview-typescript", version = "1.4.2" }\n` +
        `[libraries]\ndb = { did = "${HV_DID}", name = "happyview-db", version = "1.4.2" }\n`,
    );
    const r = await stack.hpy(["hv", "template", "add", PKG], binaryAdds(stack));
    expect(r.code, r.stderr).toBe(0);
    expect(stack.server.requests.filter((q) => q.path.includes("xrpc"))).toEqual([]);
    expect(read(join(stack.project, "happyview.toml"))).not.toContain("typescript =");
  });

  it.skipIf(!unix)("stops where the binary fails, adding nothing", async () => {
    const stack = await newStack();
    const r = await stack.hpy(["hv", "template", "add", PKG], { HV_EXIT: "1" });
    expect(r.code).toBe(1);
    expect(stack.server.requests.filter((q) => q.path.includes("xrpc"))).toEqual([]);
  });

  it.skipIf(!unix)("removes with the binary", async () => {
    const stack = await newStack();
    const r = await stack.hpy([
      "hv",
      "template",
      "remove",
      "bookmarks",
      "--keep-files",
      "--remove",
      "src/x.ts",
    ]);
    expect(r.code, r.stderr).toBe(0);
    expect(stack.readLog()).toContain("template remove . bookmarks --keep-files --remove src/x.ts");
  });

  it("lists from happyview.toml", async () => {
    const stack = await newStack();
    writeFileSync(
      join(stack.project, "happyview.toml"),
      `[happyview]\nversion = "3.0.0"\n${RECORDED}detached = ["src/a.ts"]\n`,
    );
    const r = await stack.hpy(["hv", "template", "list"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toBe(`bookmarks 0.1.0 (${PKG})\n  detached: src/a.ts\n`);
    expect(stack.readLog()).toBe("");
  });
});

const PLUGIN_PREVIEW = {
  id: "happyview-db",
  name: "happyview-db",
  version: "1.4.2",
  capabilities: {
    declared: [{ name: "records:read", risk: "low", description: "Read records." }],
    required_by_imports: [],
    undeclared: [],
  },
  lexicons: [],
  sha256: "cc",
  preview_digest: "plugin-digest",
};

function preview(over: Record<string, unknown> = {}) {
  return {
    id: "bookmarks",
    name: "Bookmarks",
    version: "0.1.0",
    sha256: "bb",
    url: PKG,
    happyview: ">=3.0.0",
    step: "install",
    plugins: [
      {
        kind: "library",
        name: "happyview-db",
        did: HV_DID,
        requirement: ">=1.0.0",
        status: "install",
        preview: PLUGIN_PREVIEW,
      },
    ],
    files: [{ path: "src/lexicons/a/b.json", action: "added" }],
    conflicts: [],
    breaking: [],
    network_lexicons_added: ["community.lexicon.bookmarks.bookmark"],
    network_lexicons_removed: [],
    settings_kept: [],
    backfill: [{ nsid: "community.lexicon.bookmarks.bookmark", default: false }],
    build: { deferred: true, backfills: [], warnings: [], problems: [] },
    variables: [],
    client_scopes: [],
    preview_digest: "template-digest",
    ...over,
  };
}

async function signedIn(stack: Stack): Promise<void> {
  stack.server.given("GET", "/admin/plugins", { json: { plugins: [] } });
  const r = await hpy(stack.home, ["hv", "login", "--url", stack.server.url, "--key-stdin"], {
    input: `${KEY}\n`,
    env: stack.env(),
  });
  expect(r.code, r.stderr).toBe(0);
}

describe("with --url", () => {
  it("installs from the preview, accepting what each new plugin asks for", async () => {
    const stack = await newStack();
    await signedIn(stack);
    stack.server.given("POST", "/admin/templates/preview", { json: preview() }).expect(1);
    stack.server
      .given("POST", "/admin/templates", {
        json: {
          id: "bookmarks",
          version: "0.1.0",
          step: "install",
          sha256: "rev",
          files: [{ path: "src/lexicons/a/b.json", action: "added" }],
          installed_plugins: ["happyview-db"],
          unset_variables: [],
          backfills: [],
          warnings: [],
        },
      })
      .expect(1);
    const url = stack.server.url;
    const r = await stack.hpy([
      "hv",
      "template",
      "add",
      PKG,
      "--url",
      url,
      "--backfill",
      "community.lexicon.bookmarks.bookmark",
      "--yes",
    ]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toContain("+ src/lexicons/a/b.json");
    expect(r.stderr).toContain("+ library happyview-db 1.4.2");
    expect(r.stderr).toContain("capabilities: records:read");
    expect(r.stderr).toContain("backfills community.lexicon.bookmarks.bookmark");
    expect(r.stdout).toContain(`added bookmarks 0.1.0 on ${url}`);
    expect(r.stdout).toContain("installed plugin happyview-db");
    const sent = stack.server.requests.find(
      (q) => q.method === "POST" && q.path === "/admin/templates",
    );
    expect(sent?.json()).toEqual({
      url: PKG,
      preview_digest: "template-digest",
      plugins: {
        "happyview-db": {
          preview_digest: "plugin-digest",
          accepted_capabilities: ["records:read"],
          accepted_collections: {},
          accepted_hosts: [],
          accepted_lexicons: [],
        },
      },
      backfill: { "community.lexicon.bookmarks.bookmark": true },
      resolutions: {},
      accept_breaking: false,
    });
  });

  it("refuses a path on this computer", async () => {
    const stack = await newStack();
    const r = await stack.hpy([
      "hv",
      "template",
      "add",
      "pkg.tar.gz",
      "--url",
      stack.server.url,
      "--yes",
    ]);
    expect(r.code).toBe(2);
    expect(says(r.stderr, "is a path on this computer")).toBe(true);
    expect(stack.server.requests).toEqual([]);
  });

  it("refuses unsettled conflicts and an unset required variable before installing", async () => {
    const stack = await newStack();
    await signedIn(stack);
    stack.server.given("POST", "/admin/templates", { status: 500 }).expect(0);
    stack.server.given(
      "POST",
      "/admin/templates/preview",
      {
        json: preview({
          conflicts: [{ path: "src/a.ts", reason: "differs", choices: ["keep", "replace"] }],
        }),
      },
      () => stack.server.requests.filter((q) => q.path === "/admin/templates/preview").length === 1,
    );
    stack.server.given("POST", "/admin/templates/preview", {
      json: preview({
        variables: [{ name: "API_TOKEN", description: "", required: true, set: false }],
      }),
    });
    const url = stack.server.url;
    let r = await stack.hpy(["hv", "template", "add", PKG, "--url", url, "--yes"]);
    expect(r.code).toBe(2);
    expect(
      says(r.stderr, "src/a.ts: the project has a different file here (--keep or --replace)"),
    ).toBe(true);
    r = await stack.hpy(["hv", "template", "add", PKG, "--url", url, "--yes"]);
    expect(r.code).toBe(2);
    expect(says(r.stderr, "needs API_TOKEN set on the instance first")).toBe(true);
  });

  it("sends an upgrade only to an installed template", async () => {
    const stack = await newStack();
    await signedIn(stack);
    stack.server.given("POST", "/admin/templates/preview", { json: preview() });
    const r = await stack.hpy([
      "hv",
      "template",
      "upgrade",
      PKG,
      "--url",
      stack.server.url,
      "--yes",
    ]);
    expect(r.code).toBe(2);
    expect(says(r.stderr, "bookmarks isn't installed")).toBe(true);
  });

  it("removes after a dry run", async () => {
    const stack = await newStack();
    await signedIn(stack);
    const answer = (dryRun: boolean) => ({
      json: {
        id: "bookmarks",
        dry_run: dryRun,
        files: [{ path: "src/lexicons/a/b.json", action: "removed" }],
        conflicts: [],
        network_lexicons_removed: [],
        removable_plugins: ["happyview-db"],
        variables: [],
      },
    });
    stack.server
      .given("DELETE", "/admin/templates/bookmarks", answer(true), query("dry_run", "true"))
      .expect(1);
    stack.server
      .given("DELETE", "/admin/templates/bookmarks", answer(false), query("dry_run", "false"))
      .expect(1);
    const url = stack.server.url;
    const r = await stack.hpy([
      "hv",
      "template",
      "remove",
      "bookmarks",
      "--url",
      url,
      "--keep",
      "src/x.ts",
      "--yes",
    ]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toContain("- src/lexicons/a/b.json");
    expect(r.stdout).toContain(`removed bookmarks from ${url}`);
    expect(r.stdout).toContain("no other template needs them: happyview-db");
    const bodies = stack.server.requests.filter((q) => q.method === "DELETE").map((q) => q.json());
    expect(bodies).toEqual([
      { resolutions: { "src/x.ts": "keep" }, keep_files: false },
      { resolutions: { "src/x.ts": "keep" }, keep_files: false },
    ]);
  });

  it("lists the deployed project's templates", async () => {
    const stack = await newStack();
    await signedIn(stack);
    stack.server.given("GET", "/admin/templates", {
      json: [{ id: "bookmarks", version: "0.1.0", sha256: "bb", url: PKG, detached: [] }],
    });
    const r = await stack.hpy(["hv", "template", "list", "--url", stack.server.url, "--json"]);
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({
      templates: [{ id: "bookmarks", version: "0.1.0", sha256: "bb", from: PKG, detached: [] }],
    });
  });
});
