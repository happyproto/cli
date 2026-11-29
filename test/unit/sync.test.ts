// src/project/sync.ts: the three-way merge `hpy happyview sync` writes.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { bundle } from "../../src/project/bundle.ts";
import { bundleFiles, type Files, mergeToml, plan } from "../../src/project/sync.ts";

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
