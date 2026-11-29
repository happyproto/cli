// What `hpy happyview sync` writes: the dashboard's edits to a deployed project, merged into the
// project on disk from three versions of each file. The base is the bundle the last
// `hpy happyview deploy` sent, `instance` the one the instance serves now, and `local` what is
// on disk.
//
// A file the instance changed and the project did not takes the instance's bytes. A file both
// changed, differently, is a conflict and is left alone, unless `theirs` takes the instance's
// side. `happyview.toml` merges key by key, so an edit elsewhere in the file is no conflict, and
// its comments and layout are kept.
import { gunzipSync } from "node:zlib";
import {
  asTableLike,
  DocumentMut,
  Formatted,
  InlineTable,
  type Item,
  Key,
  Table,
  TomlArray,
} from "../core/toml-edit.ts";
import { tarEntries } from "./binary.ts";
import { CONFIG_FILE } from "./config.ts";

/** A bundle's files by project path. */
export type Files = Map<string, Uint8Array>;

/** The regular files of a `.tar.gz` bundle by path. Throws on an unreadable archive. */
export function bundleFiles(gz: Uint8Array): Files {
  const out: Files = new Map();
  for (const entry of tarEntries(gunzipSync(gz))) {
    // Regular files only: old-style `\0` and ustar `0`.
    if (entry.type !== 0x30 && entry.type !== 0) continue;
    let path = entry.path;
    while (path.startsWith("./")) path = path.slice(2);
    out.set(path, entry.data);
  }
  return out;
}

/** One file sync would change. `after` undefined removes it. */
export interface Write {
  path: string;
  before: Uint8Array | undefined;
  after: Uint8Array | undefined;
}

/** A place both sides changed, differently. `key` is set inside `happyview.toml`. */
export interface Conflict {
  path: string;
  key: string[] | undefined;
}

export interface Plan {
  writes: Write[];
  conflicts: Conflict[];
}

const same = (a: Uint8Array | undefined, b: Uint8Array | undefined) =>
  a === undefined || b === undefined ? a === b : Buffer.from(a).equals(Buffer.from(b));

/** Compiled module builds are made locally from source the instance never holds. */
const built = (path: string) => path.startsWith(".happyview/");

export function plan(
  base: Files,
  instance: Files,
  local: (path: string) => Uint8Array | undefined,
  theirs: boolean,
): Plan {
  const out: Plan = { writes: [], conflicts: [] };
  const paths = [...new Set([...base.keys(), ...instance.keys()])].sort();
  for (const path of paths) {
    if (built(path)) continue;
    const b = base.get(path);
    const i = instance.get(path);
    if (same(b, i)) continue;
    const l = local(path);
    if (path === CONFIG_FILE) {
      const text = (bytes: Uint8Array | undefined) =>
        bytes === undefined ? "" : Buffer.from(bytes).toString("utf8");
      const merged = mergeToml(text(b), text(i), text(l), theirs);
      out.conflicts.push(...merged.conflicts.map((key) => ({ path, key })));
      const after = Buffer.from(merged.text, "utf8");
      if (!same(l, after)) out.writes.push({ path, before: l, after });
      continue;
    }
    if (same(l, i)) continue;
    if (same(l, b) || theirs) out.writes.push({ path, before: l, after: i });
    else out.conflicts.push({ path, key: undefined });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// happyview.toml, key by key

/** The lists whose members are added and removed one by one rather than replaced whole. */
const MEMBER_LISTS = ["network_lexicons.include", "labels.subscribe"];

/** A value as plain data, for comparing across documents whatever their formatting. */
function plain(item: Item | undefined): unknown {
  if (item === undefined) return undefined;
  if (item instanceof Formatted) return [item.type, String(item.value)];
  if (item instanceof TomlArray) return item.values.map(plain);
  const t = asTableLike(item);
  if (t) {
    const o: Record<string, unknown> = {};
    for (const [k, v] of t.iter().sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) o[k] = plain(v);
    return o;
  }
  return null;
}

const plainEq = (a: Item | undefined, b: Item | undefined) =>
  JSON.stringify(plain(a)) === JSON.stringify(plain(b));

/** Every value in the document by key path, through tables and inline tables. */
function leaves(doc: DocumentMut): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const walk = (t: Table | InlineTable, path: string[]) => {
    for (const [k, item] of t.iter()) {
      const here = [...path, k];
      const child = asTableLike(item);
      if (child) walk(child, here);
      else out.set(JSON.stringify(here), here);
    }
  };
  walk(doc.root, []);
  return out;
}

function at(doc: DocumentMut, path: string[]): Item | undefined {
  let t: Table | InlineTable | undefined = doc.root;
  for (const k of path.slice(0, -1)) {
    t = asTableLike(t?.get(k));
    if (!t) return undefined;
  }
  return t?.get(path[path.length - 1] as string);
}

/** Set `path` to `item` in `doc`, making tables on the way; a replaced value keeps its comments. */
function setAt(doc: DocumentMut, path: string[], item: Item): void {
  let t: Table | InlineTable = doc.root;
  for (const [n, k] of path.slice(0, -1).entries()) {
    let next: Table | InlineTable | undefined = asTableLike(t.get(k));
    if (!next) {
      if (t instanceof Table) {
        const made = new Table();
        // Only the table that holds the value gets a header of its own.
        made.setImplicit(n < path.length - 2);
        t.insert(k, made);
        next = made;
      } else {
        const made = new InlineTable();
        t.items.set(k, { key: new Key(k), item: made });
        next = made;
      }
    }
    t = next;
  }
  const key = path[path.length - 1] as string;
  const old = t.get(key);
  const value = (item as Formatted | TomlArray).clone();
  if (old && (old instanceof Formatted || old instanceof TomlArray))
    value.decor = old.decor.clone();
  if (t instanceof Table) t.set(key, value);
  else t.insert(key, value);
}

/** Remove `path` from `doc`, and any table that leaves empty. */
function removeAt(doc: DocumentMut, path: string[]): void {
  const chain: (Table | InlineTable)[] = [doc.root];
  for (const k of path.slice(0, -1)) {
    const next = asTableLike(chain[chain.length - 1]?.get(k));
    if (!next) return;
    chain.push(next);
  }
  for (let n = path.length - 1; n >= 0; n--) {
    const t = chain[n] as Table | InlineTable;
    const k = path[n] as string;
    if (n < path.length - 1 && (asTableLike(t.get(k))?.size ?? 1) > 0) break;
    if (t instanceof Table) t.remove(k);
    else t.items.delete(k);
  }
}

function members(item: Item | undefined): string[] {
  return item instanceof TomlArray
    ? item.values.flatMap((v) =>
        v instanceof Formatted && v.type === "string" ? [String(v.value)] : [],
      )
    : [];
}

function mergeMembers(
  local: DocumentMut,
  path: string[],
  base: Item | undefined,
  inst: Item | undefined,
) {
  const was = members(base);
  const now = members(inst);
  const removed = was.filter((m) => !now.includes(m));
  const added = now.filter((m) => !was.includes(m));
  let list = at(local, path);
  if (!(list instanceof TomlArray)) {
    if (added.length === 0) return;
    setAt(local, path, new TomlArray());
    list = at(local, path) as TomlArray;
  }
  const array = list as TomlArray;
  const lead = array.values[0]?.decor.prefix;
  array.values = array.values.filter(
    (v) => !(v instanceof Formatted && v.type === "string" && removed.includes(String(v.value))),
  );
  for (const m of added) if (!members(array).includes(m)) array.push(m);
  const first = array.values[0];
  if (first && lead !== undefined) first.decor.prefix = lead;
}

export function mergeToml(
  base: string,
  instance: string,
  local: string,
  theirs: boolean,
): { text: string; conflicts: string[][] } {
  const b = DocumentMut.parse(base);
  const i = DocumentMut.parse(instance);
  const l = DocumentMut.parse(local);
  const conflicts: string[][] = [];
  const keys = new Map([...leaves(b), ...leaves(i)]);
  for (const path of [...keys.values()].sort((x, y) => (x.join("\0") < y.join("\0") ? -1 : 1))) {
    const bv = at(b, path);
    const iv = at(i, path);
    if (plainEq(bv, iv)) continue;
    if (MEMBER_LISTS.includes(path.join("."))) {
      mergeMembers(l, path, bv, iv);
      continue;
    }
    const lv = at(l, path);
    if (plainEq(lv, iv)) continue;
    if (!plainEq(lv, bv) && !theirs) {
      conflicts.push(path);
      continue;
    }
    if (iv === undefined) removeAt(l, path);
    else setAt(l, path, iv);
  }
  return { text: l.toString(), conflicts };
}
