// What `hpy happyview template` reads of a template: the plugins its package requires, and the
// templates a project's `happyview.toml` records as installed. HappyView does the install
// itself; hpy only needs enough to add the plugins it names to `[interpreters]` and
// `[libraries]`.
import { gunzipSync } from "node:zlib";
import { array, map, optional, str, struct, withDefault } from "../core/serde-json.ts";
import { fromStr } from "../core/toml.ts";
import { tarEntries } from "./binary.ts";
import type { PluginKind } from "./config.ts";

/** One `[requires.interpreters]` or `[requires.libraries]` entry of `template.toml`. */
export interface Required {
  kind: PluginKind;
  name: string;
  did: string;
  /** A Cargo version requirement, such as `>=1.0.0`. */
  version: string;
}

const REQUIREMENT = struct("Requirement", { did: str, version: str });
const REQUIRES = struct("Requires", {
  interpreters: withDefault(map(REQUIREMENT), () => new Map()),
  libraries: withDefault(map(REQUIREMENT), () => new Map()),
});
const MANIFEST = struct("TemplateManifest", {
  requires: withDefault(REQUIRES, () => ({ interpreters: new Map(), libraries: new Map() })),
});
const TEMPLATE_TABLE = struct("TemplateTable", {
  template: withDefault(
    optional(struct("Template", { happyview: withDefault(optional(str), undefined) })),
    undefined,
  ),
});
const INSTALLED = struct("InstalledTemplate", {
  version: str,
  sha256: str,
  url: withDefault(optional(str), undefined),
  did: withDefault(optional(str), undefined),
  detached: withDefault(array(str), () => []),
});
/** One `[templates.<id>]` entry of `happyview.toml`. */
export type Installed = ReturnType<typeof INSTALLED>;
const PROJECT = struct("ProjectTemplates", {
  templates: withDefault(map(INSTALLED), () => new Map()),
});

/** Where HappyView keeps an installed package, by its sha256, under the project root. */
export const packagePath = (sha256: string): string => `.happyview/templates/${sha256}.tar.gz`;

/** The templates `happyview.toml` records as installed, by id. Throws on a file that doesn't parse. */
export function installed(projectToml: string): Map<string, Installed> {
  return fromStr(projectToml, PROJECT).templates;
}

/**
 * The template `after` records that `before` did not, or records with another package: the one
 * an add or upgrade just wrote.
 */
export function written(
  before: Map<string, Installed>,
  after: Map<string, Installed>,
): [string, Installed] | undefined {
  return [...after].find(([id, t]) => before.get(id)?.sha256 !== t.sha256);
}

/** `template.toml` from a package archive, at its root or under its one top directory. */
export function manifestText(archive: Uint8Array): string {
  const files = new Map<string, Uint8Array>();
  for (const entry of tarEntries(gunzipSync(archive))) {
    if (entry.type !== 0x30 && entry.type !== 0) continue;
    files.set(entry.path.replace(/^(\.\/)+/, ""), entry.data);
  }
  const top = [...files.keys()].find((p) => /^[^/]+\/template\.toml$/.test(p));
  const bytes = files.get("template.toml") ?? (top === undefined ? undefined : files.get(top));
  if (bytes === undefined) throw new Error("the package has no template.toml");
  return Buffer.from(bytes).toString("utf8");
}

/** The plugins a `template.toml` requires, interpreters first, each kind in name order. */
export function requirements(manifest: string): Required[] {
  const { requires } = fromStr(manifest, MANIFEST);
  const of = (kind: PluginKind, table: Map<string, { did: string; version: string }>) =>
    [...table].map(([name, r]): Required => ({ kind, name, did: r.did, version: r.version }));
  return [...of("interpreter", requires.interpreters), ...of("library", requires.libraries)];
}

/** The HappyView requirement in a `template.toml`'s `[template]` table, if it has one. */
export function happyviewRequirement(manifest: string): string | undefined {
  return fromStr(manifest, TEMPLATE_TABLE).template?.happyview;
}
