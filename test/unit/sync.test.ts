// src/project/sync.ts: the three-way merge `hpy happyview sync` writes.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { expect, it } from "vitest";
import { bundle } from "../../src/project/bundle.ts";
import {
  bundleFiles,
  classify,
  type Files,
  mergeToml,
  plan,
  unsafePath,
} from "../../src/project/sync.ts";

const enc = (s: string) => Buffer.from(s, "utf8");
const files = (pairs: Record<string, string>): Files =>
  new Map(Object.entries(pairs).map(([k, v]) => [k, enc(v)]));
const local = (pairs: Record<string, string>) => (p: string) =>
  Object.hasOwn(pairs, p) ? enc(pairs[p] as string) : undefined;
const DOC = "src/lexicons/com/example/thing.json";

it("a_file_changed_only_on_the_instance_is_taken", () => {
  const out = plan(files({ [DOC]: "a" }), files({ [DOC]: "b" }), local({ [DOC]: "a" }), false);
  expect(out.conflicts).toEqual([]);
  expect(out.writes.map((w) => [w.path, String(w.after)])).toEqual([[DOC, "b"]]);
});

it("a_file_already_carrying_the_change_is_left_alone", () => {
  const out = plan(files({ [DOC]: "a" }), files({ [DOC]: "b" }), local({ [DOC]: "b" }), false);
  expect(out).toEqual({ writes: [], conflicts: [] });
});

it("a_file_changed_on_both_sides_conflicts_unless_theirs", () => {
  const both = plan(files({ [DOC]: "a" }), files({ [DOC]: "b" }), local({ [DOC]: "c" }), false);
  expect(both.writes).toEqual([]);
  expect(both.conflicts).toEqual([{ path: DOC, key: undefined }]);
  const theirs = plan(files({ [DOC]: "a" }), files({ [DOC]: "b" }), local({ [DOC]: "c" }), true);
  expect(theirs.conflicts).toEqual([]);
  expect(String(theirs.writes[0]?.after)).toBe("b");
});

it("a_file_deleted_on_the_instance_is_removed", () => {
  const out = plan(files({ [DOC]: "a" }), files({}), local({ [DOC]: "a" }), false);
  expect(out.writes).toEqual([{ path: DOC, before: enc("a"), after: undefined }]);
});

it("module_builds_are_never_synced", () => {
  const out = plan(
    files({ ".happyview/build/x.wasm": "a" }),
    files({ ".happyview/build/x.wasm": "b" }),
    local({}),
    false,
  );
  expect(out).toEqual({ writes: [], conflicts: [] });
});

const BASE = `# Mine
[happyview]
version = "3.0.0" # pinned

[network_lexicons]
include = ["app.bsky.feed.post", "a.b.c"]

[lexicons."com.example.thing"]
indexed = true # watched
`;

it("a_setting_merges_into_happyview_toml_keeping_comments_and_local_edits", () => {
  const instance = BASE.replace("indexed = true # watched", "indexed = false # watched");
  const mine = BASE.replace('version = "3.0.0" # pinned', 'version = "3.1.0" # pinned');
  const out = mergeToml(BASE, instance, mine, false);
  expect(out.conflicts).toEqual([]);
  expect(out.text).toBe(mine.replace("indexed = true # watched", "indexed = false # watched"));
});

it("a_setting_changed_on_both_sides_conflicts", () => {
  const instance = BASE.replace("indexed = true", "indexed = false");
  const mine = BASE.replace("indexed = true # watched", "indexed = true\nbackfill = true");
  const changedBoth = mine.replace(
    '[lexicons."com.example.thing"]\nindexed = true',
    '[lexicons."com.example.thing"]\nindexed = 1',
  );
  const out = mergeToml(BASE, instance, changedBoth, false);
  expect(out.conflicts).toEqual([["lexicons", "com.example.thing", "indexed"]]);
  expect(out.text).toBe(changedBoth);
});

it("a_new_setting_gets_its_own_table", () => {
  const instance = `${BASE}\n[lexicons."com.example.other"]\nrate_limited = false\n`;
  const out = mergeToml(BASE, instance, BASE, false);
  expect(out.text).toContain('[lexicons."com.example.other"]\nrate_limited = false\n');
  expect(out.text.startsWith("# Mine\n")).toBe(true);
});

it("a_removed_table_goes_when_it_is_left_empty", () => {
  const instance = BASE.replace('[lexicons."com.example.thing"]\nindexed = true # watched\n', "");
  const out = mergeToml(BASE, instance, BASE, false);
  expect(out.text).not.toContain("com.example.thing");
});

it("a_network_lexicon_taken_out_on_the_instance_leaves_the_local_list", () => {
  const instance = BASE.replace('["app.bsky.feed.post", "a.b.c"]', '["a.b.c"]');
  const mine = BASE.replace(
    '["app.bsky.feed.post", "a.b.c"]',
    '["app.bsky.feed.post", "a.b.c", "x.y.z"]',
  );
  const out = mergeToml(BASE, instance, mine, false);
  expect(out.conflicts).toEqual([]);
  expect(out.text).toContain('include = ["a.b.c", "x.y.z"]');
});

it("a_bundle_reads_back_as_its_files", () => {
  const root = mkdtempSync(join(tmpdir(), "hpy-sync-"));
  try {
    writeFileSync(join(root, "happyview.toml"), BASE);
    mkdirSync(join(root, "src/lexicons/com/example"), { recursive: true });
    writeFileSync(join(root, DOC), "{}");
    const b = bundle(root, []);
    const got = bundleFiles(b.bytes);
    expect([...got.keys()].sort()).toEqual(["happyview.toml", DOC]);
    expect(String(got.get(DOC))).toBe("{}");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("a_table_the_instance_removed_but_was_changed_here_conflicts", () => {
  const instance = BASE.replace('[lexicons."com.example.thing"]\nindexed = true # watched\n', "");
  const mine = BASE.replace(
    "indexed = true # watched",
    "indexed = true # watched\nbackfill = true",
  );
  const out = mergeToml(BASE, instance, mine, false);
  expect(out.conflicts).toEqual([["lexicons", "com.example.thing"]]);
  expect(out.text).toBe(mine);
  const theirs = mergeToml(BASE, instance, mine, true);
  expect(theirs.conflicts).toEqual([]);
  expect(theirs.text).not.toContain("com.example.thing");
});

it("a_new_table_is_set_off_by_a_blank_line", () => {
  const instance = `${BASE}\n[lexicons."com.example.other"]\nrate_limited = false\n`;
  const out = mergeToml(BASE, instance, BASE, false);
  expect(out.text).toContain('# watched\n\n[lexicons."com.example.other"]');
});

it("unsafe_bundle_paths_are_named", () => {
  for (const bad of [
    "/etc/passwd",
    "../x",
    "src/../../x",
    "src//x.lua",
    "src/./x.lua",
    "src\\x.lua",
    "C:/x",
    ".env",
    "README.md",
    ".happyview/plugins/x.wasm",
    "src/../tsconfig.json",
    "./tsconfig.json",
    "package.json",
  ])
    expect(unsafePath(bad), bad).toBeDefined();
  for (const good of [
    "happyview.toml",
    "tsconfig.json",
    "jsconfig.json",
    "tsconfig.base.json",
    "src/lexicons/a/b.json",
    ".happyview/build/m.wasm",
  ])
    expect(unsafePath(good), good).toBeUndefined();
});

function rawTarGz(name: string, body: string): Uint8Array {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, "latin1");
  h.write("0000644\0", 100, 8, "latin1");
  h.write("0000000\0", 108, 8, "latin1");
  h.write("0000000\0", 116, 8, "latin1");
  h.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124, 12, "latin1");
  h.write("00000000000\0", 136, 12, "latin1");
  h[156] = 0x30;
  h.write("ustar\u000000", 257, 8, "latin1");
  h.fill(0x20, 148, 156);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "latin1");
  const data = Buffer.alloc(Math.ceil(body.length / 512) * 512);
  data.write(body, "latin1");
  return gzipSync(Buffer.concat([h, data, Buffer.alloc(1024)]));
}

it("a_bundle_with_an_unsafe_path_is_refused", () => {
  expect(() => bundleFiles(rawTarGz("../../outside", "x"))).toThrow(/outside/);
  expect(bundleFiles(rawTarGz("src/ok.lua", "x")).get("src/ok.lua")).toBeDefined();
});

it("drift_is_judged_by_file_key_and_membership", () => {
  const key = {
    kind: "lexicon",
    id: "com.example.thing",
    path: "happyview.toml",
    key: ["lexicons", "com.example.thing", "indexed"],
  };
  const doc = { kind: "lexicon", id: "com.example.thing", path: DOC, key: [] };
  const base = files({ "happyview.toml": BASE, [DOC]: "a" });
  const instance = files({
    "happyview.toml": BASE.replace("indexed = true", "indexed = false"),
    [DOC]: "b",
  });
  const carried = files({
    "happyview.toml": `# mine\n${BASE.replace("indexed = true", "indexed = false")}`,
    [DOC]: "b",
  });
  expect(classify([key, doc], base, instance, carried)).toEqual([]);
  expect(classify([key, doc], base, instance, base).map((d) => d.state)).toEqual([
    "remote",
    "remote",
  ]);
  expect(classify([doc], base, instance, files({ [DOC]: "c" }))[0]?.state).toBe("conflict");
});
