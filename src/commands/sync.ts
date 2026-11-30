// `hpy happyview sync`: bring the dashboard's edits to a deployed project into the project on
// disk, so the next `hpy happyview deploy` carries them rather than undoing them.
//
// The instance keeps the bundle the last deploy sent (the base) beside the one its dashboard
// edits made, and each file is merged from the three (src/project/sync.ts). Plugins the
// dashboard moved to another version are pinned to it, as `hpy happyview add --version` would.
// A script variable added in the dashboard gets an empty line in `.env.example`; its value stays
// on the instance.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Admin, PluginDrift } from "../atproto/admin.ts";
import type { Args } from "../cli.ts";
import type { Ctx } from "../core/ctx.ts";
import { Failure } from "../core/failure.ts";
import type { Json } from "../core/output.ts";
import { rustJoin } from "../core/paths.ts";
import { unifiedDiff } from "../core/similar.ts";
import { cacheRoot } from "../project/cache.ts";
import { type LockedPlugin, Lockfile } from "../project/lock.ts";
import { chooseWithPrompter, projectRoot } from "../project/prepare.ts";
import { bundleFiles, type Conflict, type Files, plan, type Write } from "../project/sync.ts";
import { addIn } from "./add.ts";
import * as instance from "./instance.ts";

const ENV_EXAMPLE = ".env.example";

function readLocal(root: string, path: string): Uint8Array | undefined {
  try {
    return readFileSync(rustJoin(root, ...path.split("/")));
  } catch {
    return undefined;
  }
}

const text = (b: Uint8Array | undefined) =>
  b === undefined ? "" : Buffer.from(b).toString("utf8");

function diffOf(w: Write): string {
  const a = w.before !== undefined ? `a/${w.path}` : "/dev/null";
  const b = w.after !== undefined ? `b/${w.path}` : "/dev/null";
  const out = unifiedDiff(text(w.before), text(w.after), a, b);
  return out.endsWith("\n") ? out : `${out}\n`;
}

function conflictText(c: Conflict): string {
  return c.key === undefined ? c.path : `${c.path} ${c.key.join(".")}`;
}

async function fetchBundle(admin: Admin, sha256: string, which: string): Promise<Files> {
  const bytes = await admin.projectBundle(sha256);
  if (bytes === null)
    throw Failure.runtime(
      `${admin.base} no longer keeps the ${which} bundle (${sha256.slice(0, 12)}); run \`hpy happyview pull --diff\` to compare by hand`,
    );
  try {
    return bundleFiles(bytes);
  } catch (e) {
    throw Failure.runtime(
      `${admin.base} sent a ${which} bundle sync can't use: ${(e as Error).message ?? String(e)}`,
    );
  }
}

/** A plugin move the lock can follow: one the lock holds, now at another installed version. */
interface PluginMove {
  drift: PluginDrift;
  locked: LockedPlugin | undefined;
}

/**
 * The plugin changes sync makes and the ones it can only name. The lock already at the
 * installed version is no drift; the lock moved away from the deployed version is a local
 * change, and wins unless `theirs`.
 */
function pluginPlan(
  drift: PluginDrift[],
  lock: Lockfile | null,
  theirs: boolean,
): { moves: PluginMove[]; manual: string[]; conflicts: string[] } {
  const out = { moves: [] as PluginMove[], manual: [] as string[], conflicts: [] as string[] };
  for (const d of drift) {
    const locked = lock?.plugins.find((p) => p.id === d.id);
    if (locked?.version === d.installed) continue;
    if (locked && locked.version !== d.deployed && !theirs) {
      out.conflicts.push(`plugin ${d.id}`);
      continue;
    }
    if (d.installed === null)
      out.manual.push(
        `${d.id} was uninstalled on the instance; take it out of happyview.toml if that should stand`,
      );
    else if (!locked)
      out.manual.push(
        `${d.id} ${d.installed} was installed on the instance; add it with \`hpy happyview add ${d.id} --version ${d.installed}\``,
      );
    else out.moves.push({ drift: d, locked });
  }
  return out;
}

/** Keys the instance holds that `.env.example` doesn't list. */
function newEnvKeys(root: string, keys: string[]): string[] {
  const listed = new Set(
    text(readLocal(root, ENV_EXAMPLE))
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l !== "" && !l.startsWith("#"))
      .map((l) => l.split("=")[0]?.trim() ?? ""),
  );
  return keys.filter((k) => !listed.has(k)).sort();
}

export async function run(ctx: Ctx, args: Args): Promise<void> {
  const dryRun = args.dryRun === true;
  const theirs = args.theirs === true;
  const root = projectRoot(ctx);
  const admin = await instance.admin(ctx, args.url as string | undefined);
  const url = admin.base;
  const deployed = await admin.project();
  if (!deployed)
    throw Failure.usage(`nothing has been deployed to ${url} with \`hpy happyview deploy\``);
  if (!deployed.base)
    throw Failure.usage(
      `${url} runs a HappyView that doesn't keep dashboard edits to a deployed project apart; compare with \`hpy happyview pull --diff\``,
    );

  let files: { writes: Write[]; conflicts: Conflict[] } = { writes: [], conflicts: [] };
  if (deployed.drift.length > 0) {
    const base = await fetchBundle(admin, deployed.base.sha256, "last deployed");
    const current = await fetchBundle(admin, deployed.sha256, "current");
    try {
      files = plan(base, current, (p) => readLocal(root, p), theirs);
    } catch (e) {
      throw Failure.runtime(
        `could not merge happyview.toml: ${(e as Error).message ?? String(e)}; fix it so it parses, then sync again`,
      );
    }
  }
  const lock = (() => {
    try {
      return Lockfile.load(root);
    } catch (e) {
      throw Failure.from(e);
    }
  })();
  const plugins = pluginPlan(deployed.pluginDrift, lock, theirs);
  // Only their keys, for .env.example; a sign-in that can't read them skips this.
  let envKeys: string[] = [];
  try {
    envKeys = newEnvKeys(
      root,
      (await admin.scriptVariables()).map((v) => v.key),
    );
  } catch {}

  const conflicts = [...files.conflicts.map(conflictText), ...plugins.conflicts];
  const lines: string[] = [];
  for (const w of files.writes)
    lines.push(
      w.after === undefined
        ? `  - ${w.path}`
        : w.before === undefined
          ? `  + ${w.path}`
          : `  ~ ${w.path}`,
    );
  for (const m of plugins.moves)
    lines.push(`  ~ plugin ${m.drift.id} ${m.locked?.version} → ${m.drift.installed}`);
  if (envKeys.length) lines.push(`  + ${ENV_EXAMPLE}: ${envKeys.join(", ")}`);

  const report: { [k: string]: Json } = {
    instance: url,
    dryRun,
    written: files.writes.map((w) => w.path),
    plugins: plugins.moves.map((m) => ({ id: m.drift.id, version: m.drift.installed })),
    envKeys,
    conflicts,
    manual: plugins.manual,
  };

  let human = lines.length
    ? `From ${url}:\n${lines.join("\n")}`
    : `${root} has every change made on ${url}`;
  if (plugins.manual.length)
    human += `\nTo do by hand:\n${plugins.manual.map((m) => `  • ${m}`).join("\n")}`;

  if (dryRun) {
    const diff = files.writes.map(diffOf).join("");
    report.diff = diff;
    if (diff) human += `\n\n${diff.trimEnd()}`;
  } else {
    for (const w of files.writes) {
      const target = rustJoin(root, ...w.path.split("/"));
      if (w.after === undefined) rmSync(target, { force: true });
      else {
        const parent = dirname(target);
        if (!existsSync(parent)) mkdirSync(parent, { recursive: true });
        writeFileSync(target, w.after);
      }
    }
    if (envKeys.length) {
      const before = text(readLocal(root, ENV_EXAMPLE));
      const sep = before === "" || before.endsWith("\n") ? "" : "\n";
      writeFileSync(
        rustJoin(root, ENV_EXAMPLE),
        `${before}${sep}${envKeys.map((k) => `${k}=\n`).join("")}`,
      );
    }
    for (const m of plugins.moves) {
      const locked = m.locked as LockedPlugin;
      await addIn(
        root,
        ctx.registry(),
        cacheRoot(),
        {
          plugins: [locked.keys[0] ?? locked.id],
          interpreter: locked.kind === "interpreter",
          library: locked.kind === "library",
          channel: undefined,
          version: m.drift.installed ?? undefined,
          project: locked.project,
        },
        chooseWithPrompter(ctx),
        (msg) => ctx.out.status(`warning: ${msg}`),
      );
    }
  }

  if (conflicts.length) {
    ctx.out.status(human);
    throw Failure.runtime(
      `changed both here and on ${url}, so left as they are:\n${conflicts.map((c) => `  • ${c}`).join("\n")}\nResolve them by hand, or run again with --theirs to take the instance's side`,
    );
  }
  ctx.out.done(dryRun ? `Dry run: nothing was written.\n${human}` : human, report);
}
