import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  binaryPacker,
  executeTemplate,
  GZIP_MIME,
  type Packed,
  type Packer,
  packingVersion,
  prepareTemplate,
  readPackAnswer,
  type TemplatePrepared,
  templateArtifactToValue,
  templateRequirement,
} from "../../src/commands/template-publish.ts";
import type { Failure } from "../../src/core/failure.ts";
import { VersionReq } from "../../src/core/semver.ts";
import { rawCid } from "../../src/plugin/checksum.ts";
import { DID, FakeRegistry, FakeRepo, projectView } from "../support/fakes.ts";

const PACKAGE = new Uint8Array([0x1f, 0x8b, 8, 0, 1, 2, 3, 4]);
const PACKAGE_SHA256 = createHash("sha256").update(PACKAGE).digest("hex");
const TS = "at://did:plc:hp/software.release.project/happyview-typescript";

function packed(o: Partial<Packed> = {}): Packed {
  return {
    templateId: "bookmarks",
    name: "Bookmarks",
    version: "1.0.0",
    happyview: ">=3.0.0-beta.60",
    license: "MIT",
    requires: new Map([[TS, ">=1.0.0"]]),
    lexicons: ["at.happyproto.bookmarks.createBookmark"],
    networkLexicons: ["community.lexicon.bookmarks.bookmark"],
    scripts: ["xrpc.procedure:at.happyproto.bookmarks.createBookmark"],
    variables: [{ name: "SCOPE", description: "Whose.", required: true, default: "all" }],
    clientScopes: ["include:community.lexicon.bookmarks.authManageBookmarks"],
    sha256: PACKAGE_SHA256,
    size: PACKAGE.length,
    ...o,
  };
}

/** Writes PACKAGE where HappyView would, and answers `facts`. */
const packer =
  (facts: Packed = packed()): Packer =>
  async (_dir, out) => {
    writeFileSync(out, PACKAGE);
    return facts;
  };

const HPY_TOML =
  '[project]\nkind = "social"\nkeywords = ["bookmarks"]\nauthors = [{ name = "Ada" }]\nsecurity = [{ email = "s@x.io" }]\n\n[release]\nchangelog = "CHANGELOG.md"\n';

function templateDir(hpy: string | null = HPY_TOML): string {
  const dir = mkdtempSync(join(tmpdir(), "hpy-template-publish-"));
  writeFileSync(join(dir, "README.md"), "# Bookmarks\n\nSaves links.\n");
  writeFileSync(join(dir, "CHANGELOG.md"), "# Changelog\n\n## 1.0.0\n\n* first\n");
  if (hpy !== null) writeFileSync(join(dir, "hpy.toml"), hpy);
  return dir;
}

class TestUi {
  readonly summaries: string[] = [];
  warn(): void {}
  progress(): void {}
  async confirm(summary: string): Promise<boolean> {
    this.summaries.push(summary);
    return true;
  }
}

async function failure(p: Promise<unknown>): Promise<Failure> {
  try {
    await p;
  } catch (e) {
    return e as Failure;
  }
  throw new Error("expected a failure");
}

const prepared = (dir = templateDir()): Promise<TemplatePrepared> =>
  prepareTemplate(dir, undefined, packer());

it("the_artifact_carries_what_happyview_packed", async () => {
  const p = await prepared();
  expect(p.name).toBe("bookmarks");
  expect(p.version).toBe("1.0.0");
  expect(templateArtifactToValue(p.artifact)).toEqual({
    $type: "at.happyproto.template.v1",
    clientScopes: ["include:community.lexicon.bookmarks.authManageBookmarks"],
    happyview: ">=3.0.0-beta.60",
    lexicons: ["at.happyproto.bookmarks.createBookmark"],
    license: "MIT",
    networkLexicons: ["community.lexicon.bookmarks.bookmark"],
    package: {
      $type: "blob",
      ref: { $link: rawCid(PACKAGE) },
      mimeType: GZIP_MIME,
      size: PACKAGE.length,
    },
    requires: { [TS]: ">=1.0.0" },
    scripts: ["xrpc.procedure:at.happyproto.bookmarks.createBookmark"],
    sections: { description: "# Bookmarks\n\nSaves links.\n" },
    templateId: "bookmarks",
    variables: [{ name: "SCOPE", description: "Whose.", required: true, default: "all" }],
  });
  expect(p.changelog).toBe("* first");
  expect(p.details).toEqual({
    ok: {
      name: "bookmarks",
      publication: { name: "Bookmarks", description: undefined, icon: undefined },
      kind: "social",
      keywords: ["bookmarks"],
      authors: [{ name: "Ada", url: undefined, email: undefined }],
      security: [{ url: undefined, email: "s@x.io" }],
    },
  });
});

it("a_version_other_than_template_tomls_is_refused", async () => {
  const err = await failure(prepareTemplate(templateDir(), "1.1.0", packer()));
  expect(err.message).toContain("--version 1.1.0 is not template.toml's version, 1.0.0");
});

it("settings_template_toml_owns_are_refused_in_hpy_toml", async () => {
  const dir = templateDir(
    `${HPY_TOML}license = "MIT"\n\n[release.requires]\n"env:happyview" = ">=3.0.0"\n`,
  );
  const err = await failure(prepareTemplate(dir, undefined, packer()));
  expect(err.message).toContain("release.requires");
  expect(err.message).toContain("release.license");
});

it("a_project_name_other_than_the_template_id_is_refused", async () => {
  const err = await failure(
    prepareTemplate(templateDir(`[project]\nname = "other"\n`), undefined, packer()),
  );
  expect(err.message).toContain("template.toml's id is `bookmarks`");
});

it("a_template_without_a_readme_or_description_is_refused", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hpy-template-publish-"));
  writeFileSync(join(dir, "hpy.toml"), HPY_TOML.replace('changelog = "CHANGELOG.md"\n', ""));
  const err = await failure(prepareTemplate(dir, undefined, packer()));
  expect(err.message).toContain("artifact.sections.description");
});

it("a_pack_refusal_names_each_file", () => {
  let err: Failure | undefined;
  try {
    readPackAnswer(
      JSON.stringify({
        ok: false,
        diagnostics: [
          { path: "notes/x.txt", line: null, severity: "error", message: "is outside src/" },
          { path: "template.toml", line: 3, severity: "error", message: "bad version" },
        ],
      }),
    );
  } catch (e) {
    err = e as Failure;
  }
  expect(err?.message).toContain("notes/x.txt: is outside src/");
  expect(err?.message).toContain("template.toml:3: bad version");
});

it("a_refusal_with_only_warnings_shows_them", () => {
  let err: Failure | undefined;
  try {
    readPackAnswer(
      JSON.stringify({
        ok: false,
        diagnostics: [{ path: "src/a.ts", line: 2, severity: "warning", message: "unused import" }],
      }),
    );
  } catch (e) {
    err = e as Failure;
  }
  expect(err?.message).toContain("src/a.ts:2: unused import");
});

it("a_package_other_than_the_one_happyview_described_is_refused", async () => {
  const err = await failure(
    prepareTemplate(templateDir(), undefined, packer(packed({ sha256: "0".repeat(64) }))),
  );
  expect(err.message).toContain("but HappyView said");
  const short = await failure(
    prepareTemplate(templateDir(), undefined, packer(packed({ size: PACKAGE.length + 1 }))),
  );
  expect(short.message).toContain("but HappyView said");
});

it("a_pack_answer_reads_into_the_facts", () => {
  const facts = readPackAnswer(
    JSON.stringify({
      ok: true,
      templateId: "bookmarks",
      name: "Bookmarks",
      version: "1.0.0",
      happyview: ">=3.0.0",
      license: "MIT",
      requires: { [TS]: ">=1.0.0" },
      lexicons: [],
      networkLexicons: [],
      scripts: ["xrpc.query:a.b.c"],
      variables: [{ name: "X", description: "x", required: false }],
      clientScopes: [],
      sha256: "abc",
      size: 10,
      diagnostics: [],
    }),
  );
  expect(facts.requires.get(TS)).toBe(">=1.0.0");
  expect(facts.scripts).toEqual(["xrpc.query:a.b.c"]);
  expect(facts.variables[0]?.default).toBeUndefined();
});

it("a_first_publish_creates_the_template_then_uploads_the_package_and_releases_it", async () => {
  const p = await prepared();
  const repo = new FakeRepo();
  const reg = new FakeRegistry();
  const out = await executeTemplate(p, repo, reg, new TestUi(), "latest", false);
  expect("published" in out && out.published.createdProject).toBe(true);
  expect(reg.calls).toEqual([
    ["project", true],
    ["release", true],
    ["project", false],
    ["release", false],
  ]);
  expect(reg.putProjects[0]).toEqual({
    name: "bookmarks",
    publication: { name: "Bookmarks" },
    template: {
      authors: [{ name: "Ada" }],
      keywords: ["bookmarks"],
      kind: "social",
      security: [{ email: "s@x.io" }],
    },
  });
  const release = reg.published[0] as Record<string, unknown>;
  expect(release.template).toEqual(templateArtifactToValue(p.artifact));
  expect(release.artifact).toBeUndefined();
  expect(release.changelog).toBe("* first");
  expect(repo.blobs.map(([, mime]) => mime)).toEqual([GZIP_MIME]);
});

it("a_second_version_needs_no_project_write", async () => {
  const repo = new FakeRepo();
  const reg = new FakeRegistry();
  await executeTemplate(await prepared(), repo, reg, new TestUi(), "latest", false);
  reg.calls.length = 0;
  const next = await prepareTemplate(
    templateDir(),
    undefined,
    packer(packed({ version: "1.1.0" })),
  );
  await executeTemplate(next, repo, reg, new TestUi(), "latest", false);
  expect(reg.calls).toEqual([
    ["release", true],
    ["release", false],
  ]);
});

it("a_plugin_of_the_same_name_is_refused", async () => {
  const reg = new FakeRegistry();
  reg.project = projectView(DID, "bookmarks", "library");
  const err = await failure(
    executeTemplate(await prepared(), new FakeRepo(), reg, new TestUi(), "latest", false),
  );
  expect(err.message).toContain("`bookmarks` is a plugin in the registry, not a template");
  expect(reg.calls).toEqual([]);
});

it("a_version_held_with_another_artifact_is_refused", async () => {
  const reg = FakeRegistry.withVersion("bookmarks", "1.0.0", {
    $type: "at.happyproto.template.v1",
  });
  const err = await failure(
    executeTemplate(await prepared(), new FakeRepo(), reg, new TestUi(), "latest", false),
  );
  expect(err.message).toContain("versions are immutable");
});

it("a_grant_without_the_template_scopes_refuses_before_uploading", async () => {
  const repo = new FakeRepo();
  repo.scopes =
    "atproto repo:software.release.project repo:software.release.manifest repo:software.release.version repo:software.release.channel repo:software.release.status repo:at.happyproto.registry.project repo:site.standard.publication repo:site.standard.document blob:application/wasm blob:application/json blob:image/*";
  const err = await failure(
    executeTemplate(await prepared(), repo, new FakeRegistry(), new TestUi(), "latest", false),
  );
  expect(err.message).toContain("`blob:application/gzip`");
  expect(err.message).toContain("`repo:at.happyproto.registry.template`");
  expect(repo.blobs).toEqual([]);
});

it("a_dry_run_asks_the_registry_and_writes_nothing", async () => {
  const repo = new FakeRepo();
  const reg = new FakeRegistry();
  const out = await executeTemplate(await prepared(), repo, reg, new TestUi(), "latest", true);
  expect("dryRun" in out).toBe(true);
  expect(reg.calls).toEqual([
    ["project", true],
    ["release", true],
  ]);
  expect(repo.blobs).toEqual([]);
});

/** A stand-in `happyview` that runs `body` as sh. */
function fakeHappyView(body: string): string {
  const path = join(mkdtempSync(join(tmpdir(), "hpy-fake-hv-")), "happyview");
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

it.skipIf(process.platform === "win32")(
  "the_binary_packer_passes_the_plugins_and_reads_the_answer",
  async () => {
    const answer = JSON.stringify({
      ok: true,
      templateId: "bookmarks",
      name: "Bookmarks",
      version: "1.0.0",
      happyview: ">=3.0.0",
      license: "MIT",
      sha256: "abc",
      size: 2,
      diagnostics: [],
    });
    const bin = fakeHappyView(
      `printf '%s\\n' "$@" > "$(dirname "$0")/argv"\nprintf 'gz' > "$5"\necho '${answer}'`,
    );
    const out = join(mkdtempSync(join(tmpdir(), "hpy-pack-")), "p.tar.gz");
    const facts = await binaryPacker(bin, ["plugins/ts"])("pkg", out);
    expect(facts.templateId).toBe("bookmarks");
    expect(
      readFileSync(join(bin, "..", "argv"), "utf8")
        .trim()
        .split("\n"),
    ).toEqual(["template", "pack", "pkg", "--out", out, "--plugin", "plugins/ts"]);
  },
);

it
  .skipIf(process.platform === "win32")
  .each(["unknown template subcommand 'pack'", "unknown option '--out' for template pack"])(
  "a_happyview_without_pack_says_which_flag_to_use: %s",
  async (refusal) => {
    const bin = fakeHappyView(`echo "${refusal}" >&2\nexit 2`);
    const err = await failure(binaryPacker(bin, [])("pkg", "out"));
    expect(err.message).toContain("--happyview-version");
  },
);

const OK_ANSWER = JSON.stringify({
  ok: true,
  templateId: "bookmarks",
  name: "Bookmarks",
  version: "1.0.0",
  happyview: ">=3.0.0",
  license: "MIT",
  sha256: "abc",
  size: 2,
  diagnostics: [],
});

it.skipIf(process.platform === "win32")("pack_runs_without_hpy_variables", async () => {
  const bin = fakeHappyView(`env > "$(dirname "$0")/env"\necho '${OK_ANSWER}'`);
  process.env.HPY_CREDENTIAL = "secret";
  try {
    await binaryPacker(bin, [])("pkg", "out");
  } finally {
    delete process.env.HPY_CREDENTIAL;
  }
  const env = readFileSync(join(bin, "..", "env"), "utf8");
  expect(env).not.toContain("HPY_");
  expect(env).toContain("PATH=");
});

it.skipIf(process.platform === "win32")("a_pack_that_exits_nonzero_is_refused", async () => {
  const bin = fakeHappyView(`echo '${OK_ANSWER}'\nexit 3`);
  const err = await failure(binaryPacker(bin, [])("pkg", "out"));
  expect(err.message).toContain("`happyview template pack` exited 3");
});

it("the_packing_happyview_must_meet_template_tomls_requirement", () => {
  const dir = templateDir();
  writeFileSync(
    join(dir, "template.toml"),
    '[template]\nid = "b"\nhappyview = ">=3.0.0-beta.60"\n',
  );
  const wanted = templateRequirement(dir);
  expect(wanted?.toString()).toBe(">=3.0.0-beta.60");
  expect(packingVersion("3.0.0-beta.61", wanted)).toBe("3.0.0-beta.61");
  expect(() => packingVersion("3.0.0-beta.56", wanted)).toThrow(
    "--happyview-version 3.0.0-beta.56 is outside template.toml's happyview requirement, >=3.0.0-beta.60",
  );
  writeFileSync(join(dir, "template.toml"), '[template]\nid = "b"\n');
  expect(templateRequirement(dir)).toBeUndefined();
});

it("a_release_tag_names_the_packing_happyview_by_its_version", () => {
  const wanted = VersionReq.parse(">=3.0.0-beta.57");
  expect(packingVersion("v3.0.0-beta.57", wanted)).toBe("3.0.0-beta.57");
  expect(packingVersion("v3.0.0", undefined)).toBe("3.0.0");
  expect(() => packingVersion("latest", undefined)).toThrow(
    "--happyview-version latest is not a version",
  );
});
