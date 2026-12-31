// What `hpy hv template` reads of a package and of happyview.toml, and what it sends an
// instance.
import { describe, expect, it } from "vitest";
import { conflictWhy, consentTo } from "../../src/atproto/templates.ts";
import { resolutions } from "../../src/commands/template.ts";
import {
  installed,
  manifestText,
  requirements,
  written,
} from "../../src/project/template-package.ts";
import { packageOf } from "../support/template.ts";

const MANIFEST = `[template]
id = "bookmarks"
version = "0.1.0"

[requires.interpreters]
happyview-typescript = { did = "did:plc:pub", version = ">=1.0.0" }

[requires.libraries]
happyview-record = { did = "did:plc:pub", version = ">=1.0.0" }
happyview-db = { did = "did:plc:pub", version = ">=1.0.0" }
`;

describe("template packages", () => {
  it("reads the plugins a package requires, interpreters first", () => {
    expect(requirements(MANIFEST)).toEqual([
      { kind: "interpreter", name: "happyview-typescript", did: "did:plc:pub", version: ">=1.0.0" },
      { kind: "library", name: "happyview-db", did: "did:plc:pub", version: ">=1.0.0" },
      { kind: "library", name: "happyview-record", did: "did:plc:pub", version: ">=1.0.0" },
    ]);
    expect(requirements('[template]\nid = "x"\nversion = "1.0.0"\n')).toEqual([]);
  });

  it("finds template.toml at the root or under one top directory", () => {
    expect(manifestText(packageOf({ "template.toml": MANIFEST, "README.md": "" }))).toBe(MANIFEST);
    expect(manifestText(packageOf({ "bookmarks/template.toml": MANIFEST }))).toBe(MANIFEST);
    expect(() => manifestText(packageOf({ "README.md": "" }))).toThrow("no template.toml");
  });

  it("tells which template an add or upgrade wrote", () => {
    const before = installed(
      '[happyview]\nversion = "3.0.0"\n\n[templates.feed]\nversion = "1.0.0"\nsha256 = "aa"\n',
    );
    const after = installed(
      '[templates.feed]\nversion = "1.0.0"\nsha256 = "aa"\n\n' +
        '[templates.bookmarks]\nversion = "0.1.0"\nsha256 = "bb"\nurl = "https://x/b.tar.gz"\n',
    );
    expect(written(before, after)).toEqual([
      "bookmarks",
      { version: "0.1.0", sha256: "bb", url: "https://x/b.tar.gz", did: undefined, detached: [] },
    ]);
    expect(written(after, after)).toBeUndefined();
    expect(installed('[happyview]\nversion = "3.0.0"\n').size).toBe(0);
  });
});

describe("resolutions", () => {
  it("collects --keep, --replace and --remove by path", () => {
    expect(resolutions({ keep: ["a"], replace: ["b"], remove: [] })).toEqual({
      a: "keep",
      b: "replace",
    });
  });

  it("refuses one path given two answers", () => {
    expect(() => resolutions({ keep: ["a"], remove: ["a"] })).toThrow(
      "a is given to both --keep and --remove",
    );
  });
});

describe("consent", () => {
  it("accepts everything a plugin's preview shows", () => {
    expect(
      consentTo({
        version: "1.0.0",
        capabilities: {
          declared: [
            { name: "script:host", collections: [], hosts: [] },
            { name: "record_scripts:named", collections: ["a.b.c"], hosts: [] },
            { name: "network:request", collections: [], hosts: ["x.example", "y.example"] },
          ],
        },
        lexicons: [{ id: "a.b.shipped" }],
        network_lexicons: [{ nsid: "a.b.declared" }],
        preview_digest: "d1",
      }),
    ).toEqual({
      preview_digest: "d1",
      accepted_capabilities: ["script:host", "record_scripts:named", "network:request"],
      accepted_collections: { "record_scripts:named": ["a.b.c"] },
      accepted_hosts: ["x.example", "y.example"],
      accepted_lexicons: ["a.b.shipped", "a.b.declared"],
    });
  });

  it("words a conflict as HappyView does, and an unknown reason as itself", () => {
    const c = { path: "p", choices: [], other_template: "feed" };
    expect(conflictWhy({ ...c, reason: "other_template" })).toBe(
      "template 'feed' has a different file here",
    );
    expect(conflictWhy({ ...c, reason: "something_new" })).toBe("something_new");
  });
});
