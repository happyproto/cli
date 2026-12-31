// `hpy happyview template`: add, upgrade, remove and list a project's templates. On the project
// on disk, the pinned HappyView binary merges the package and hpy then adds the interpreters and
// libraries it needs. With --url, the instance installs it into its deployed project.
import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { Admin } from "../atproto/admin.ts";
import {
  type Conflict,
  conflictWhy,
  consentTo,
  type FileChange,
  RESOLUTIONS,
  type Resolution,
  type TemplatePreview,
} from "../atproto/templates.ts";
import type { Args } from "../cli.ts";
import type { Ctx } from "../core/ctx.ts";
import { Failure } from "../core/failure.ts";
import type { Json } from "../core/output.ts";
import { rustJoin } from "../core/paths.ts";
import { Version, VersionReq } from "../core/semver.ts";
import { projectUri } from "../plugin/validate.ts";
import { ensureBinary, HOST_TARGET, httpClient, ReleaseSource } from "../project/binary.ts";
import { cacheRoot } from "../project/cache.ts";
import { CONFIG_FILE, type PluginKind, ProjectToml } from "../project/config.ts";
import { chooseWithPrompter, projectRoot, REMOVED_ENV } from "../project/prepare.ts";
import { type Candidate, candidates } from "../project/resolve.ts";
import { finish, runSupervised } from "../project/run.ts";
import {
  type Installed,
  installed,
  manifestText,
  packagePath,
  type Required,
  requirements,
  written,
} from "../project/template-package.ts";
import { type Addition, addedLine, addIn, additionToJson } from "./add.ts";
import * as instance from "./instance.ts";

type Step = "add" | "upgrade";

const isUrl = (s: string) => /^https?:\/\//.test(s);

/** `--keep`, `--replace` and `--remove`, by path. */
export function resolutions(args: Args): Record<string, Resolution> {
  const out: Record<string, Resolution> = {};
  for (const r of RESOLUTIONS) {
    for (const path of (args[r] as string[] | undefined) ?? []) {
      const before = out[path];
      if (before !== undefined && before !== r)
        throw Failure.usage(`${path} is given to both --${before} and --${r}`);
      out[path] = r;
    }
  }
  return out;
}

const resolutionFlags = (r: Record<string, Resolution>) =>
  Object.entries(r).flatMap(([path, how]) => [`--${how}`, path]);

function readConfig(root: string): string {
  try {
    return readFileSync(rustJoin(root, CONFIG_FILE), "utf8");
  } catch (e) {
    throw Failure.from(e);
  }
}

function templatesIn(root: string): Map<string, Installed> {
  try {
    return installed(readConfig(root));
  } catch (e) {
    throw Failure.usage(`${CONFIG_FILE}: ${(e as Error).message}`);
  }
}

/** Runs `happyview template <argv>` on the project; under --json its report goes to stderr. */
async function runBinary(ctx: Ctx, root: string, argv: string[]): Promise<void> {
  let version: string;
  try {
    version = ProjectToml.load(root).happyviewVersion();
  } catch (e) {
    throw Failure.from(e);
  }
  const env = (k: string) => {
    const v = process.env[k];
    return v === undefined || v === "" ? undefined : v;
  };
  const binary = await ensureBinary(
    httpClient(),
    ReleaseSource.fromEnv(env),
    cacheRoot(),
    version,
    HOST_TARGET,
    (m) => ctx.out.status(m),
  );
  const stdout = ctx.out.isJson() ? "stderr" : "inherit";
  finish(await runSupervised(binary, ["template", ...argv], root, [], REMOVED_ENV, stdout));
}

const satisfies = (version: string, requirement: string): boolean => {
  try {
    return VersionReq.parse(requirement).matches(Version.parse(version));
  } catch {
    return false;
  }
};

/**
 * Adds to `happyview.toml` each plugin in `wanted` it doesn't name yet, by the key the plugin
 * answers to. A key the project already uses for another plugin is left alone.
 */
async function addRequired(ctx: Ctx, root: string, wanted: Required[]): Promise<Addition[]> {
  let config: ProjectToml;
  try {
    config = ProjectToml.load(root);
  } catch (e) {
    throw Failure.from(e);
  }
  const named = config.requirements();
  const missing = wanted.filter(
    (w) =>
      !named.some((n) => n.kind === w.kind && n.entry.did === w.did && n.entry.name === w.name),
  );
  if (missing.length === 0) return [];
  const registry = ctx.registry();
  const warn = (m: string) => ctx.out.status(`warning: ${m}`);
  const found = new Map<PluginKind, Candidate[]>();
  const out: Addition[] = [];
  for (const r of missing) {
    const uri = projectUri(r.did, r.name);
    let list = found.get(r.kind);
    if (list === undefined) {
      list = await candidates(registry, r.kind);
      found.set(r.kind, list);
    }
    const candidate = list.find((c) => c.project === uri);
    if (candidate === undefined) {
      warn(`the registry has no ${r.kind} ${r.name} from ${r.did}, which the template needs`);
      continue;
    }
    const key = candidate.key(r.kind);
    const table = r.kind === "interpreter" ? config.interpreters : config.libraries;
    if (table.has(key)) {
      warn(
        `${CONFIG_FILE} uses \`${key}\` for another ${r.kind}; the template needs ${r.name} from ${r.did}`,
      );
      continue;
    }
    const [added] = await addIn(
      root,
      registry,
      cacheRoot(),
      {
        plugins: [key],
        interpreter: r.kind === "interpreter",
        library: r.kind === "library",
        channel: undefined,
        version: undefined,
        project: uri,
      },
      chooseWithPrompter(ctx),
      warn,
    );
    for (const a of added) {
      if (!satisfies(a.version, r.version))
        warn(`\`${a.key}\` resolves to ${a.version}, and the template needs ${r.version}`);
      out.push(a);
    }
  }
  return out;
}

/** The plugins the package `entry` records needs, read from the copy HappyView keeps. */
function required(root: string, entry: Installed): Required[] {
  try {
    return requirements(manifestText(readFileSync(rustJoin(root, packagePath(entry.sha256)))));
  } catch (e) {
    throw Failure.runtime(
      `could not read the plugins the template needs from ${packagePath(entry.sha256)}: ${(e as Error).message}`,
    );
  }
}

async function addOrUpgradeHere(ctx: Ctx, args: Args, step: Step): Promise<void> {
  const root = projectRoot(ctx);
  const given = args.PACKAGE as string;
  const pkg = isUrl(given) || isAbsolute(given) ? given : resolve(ctx.dir, given);
  const before = templatesIn(root);
  const argv = [step, ".", pkg];
  if (typeof args.sha256 === "string") argv.push("--sha256", args.sha256);
  argv.push(...resolutionFlags(resolutions(args)));
  await runBinary(ctx, root, argv);
  const now = written(before, templatesIn(root));
  const additions = now === undefined ? [] : await addRequired(ctx, root, required(root, now[1]));
  const template =
    now === undefined ? null : { id: now[0], version: now[1].version, sha256: now[1].sha256 };
  ctx.out.done(additions.map((a) => addedLine(a, true)).join("\n"), {
    template,
    added: additions.map(additionToJson),
  });
}

const FILE_MARK: Record<string, string> = { added: "+", updated: "~", removed: "-" };

function fileLines(files: readonly FileChange[]): string[] {
  return files.map((f) => {
    const mark = FILE_MARK[f.action];
    return mark === undefined ? `  ${f.action} ${f.path}` : `  ${mark} ${f.path}`;
  });
}

/** The conflicts `chosen` leaves unsettled, refused in the binary's words. */
function refuseUnsettled(conflicts: readonly Conflict[], chosen: Record<string, Resolution>): void {
  const open = conflicts.filter((c) => chosen[c.path] === undefined);
  if (open.length === 0) return;
  const lines = open.map(
    (c) => `  ${c.path}: ${conflictWhy(c)} (${c.choices.map((r) => `--${r}`).join(" or ")})`,
  );
  throw Failure.usage(
    `nothing was changed; settle each of these with --keep, --replace, or --remove:\n${lines.join("\n")}`,
  );
}

function refusePreview(p: TemplatePreview, step: Step, args: Args): void {
  if (step === "add" && p.step === "upgrade")
    throw Failure.usage(
      `${p.id} ${p.installed_version ?? ""} is installed already; upgrade it with \`hpy hv template upgrade\``,
    );
  if (step === "upgrade" && p.step === "install")
    throw Failure.usage(`${p.id} isn't installed; add it with \`hpy hv template add\``);
  const stale = p.plugins.find((x) => x.status === "update");
  if (stale !== undefined)
    throw Failure.usage(
      `${p.id} needs ${stale.name} ${stale.requirement}, and ${stale.installed_version ?? "another version"} is installed; update it on the instance first`,
    );
  refuseUnsettled(p.conflicts, resolutions(args));
  const unset = p.variables.filter((v) => v.required && !v.set && v.default === undefined);
  if (unset.length > 0)
    throw Failure.usage(
      `${p.id} needs ${unset.map((v) => v.name).join(", ")} set on the instance first; put them in .env and run \`hpy hv env push\``,
    );
  const breaking = p.breaking.filter((b) => b.records > 0);
  if (breaking.length > 0 && args.acceptBreaking !== true)
    throw Failure.usage(
      `this upgrade changes ${breaking.map((b) => `${b.nsid} (${b.records} records)`).join(", ")} incompatibly, and records stored under it may no longer validate; pass --accept-breaking to go ahead`,
    );
  if (p.build.problems.length > 0)
    throw Failure.usage(
      `${p.id} wouldn't build on the instance:\n${p.build.problems.map((x) => `  ${x.path ? `${x.path}: ` : ""}${x.message}`).join("\n")}`,
    );
}

function previewLines(p: TemplatePreview, backfill: Record<string, boolean>): string[] {
  const lines = fileLines(p.files);
  for (const x of p.plugins.filter((x) => x.status === "install")) {
    const caps = x.preview?.capabilities.declared.map((c) => c.name) ?? [];
    lines.push(`  + ${x.kind} ${x.name} ${x.preview?.version ?? x.requirement}`);
    lines.push(`      capabilities: ${caps.length === 0 ? "none" : caps.join(", ")}`);
  }
  for (const nsid of p.network_lexicons_added) lines.push(`  + network lexicon ${nsid}`);
  for (const nsid of p.network_lexicons_removed) lines.push(`  - network lexicon ${nsid}`);
  for (const b of p.backfill)
    if (backfill[b.nsid] ?? b.default) lines.push(`  backfills ${b.nsid}`);
  for (const v of p.variables.filter((v) => !v.set && v.default !== undefined))
    lines.push(`  sets ${v.name} to its default`);
  return lines;
}

async function addOrUpgradeThere(ctx: Ctx, args: Args, step: Step): Promise<void> {
  const url = args.PACKAGE as string;
  if (!isUrl(url))
    throw Failure.usage(
      `--url installs from a URL the instance can fetch, and \`${url}\` is a path on this computer`,
    );
  const sha256 = typeof args.sha256 === "string" ? args.sha256 : undefined;
  const admin = await instance.admin(ctx, args.url as string);
  const p = await admin.previewTemplate(url, sha256);
  refusePreview(p, step, args);
  const backfill = Object.fromEntries(
    ((args.backfill as string[] | undefined) ?? []).map((nsid) => [nsid, true]),
  );
  const question =
    p.step === "install"
      ? `Install ${p.id} ${p.version} on ${admin.base}?`
      : `Upgrade ${p.id} from ${p.installed_version} to ${p.version} on ${admin.base}?`;
  ctx.out.status(`${p.id} ${p.version} on ${admin.base}:`);
  for (const line of previewLines(p, backfill)) ctx.out.status(line);
  if (!(await ctx.prompter.confirm(question, args.yes === true)))
    throw Failure.runtime("cancelled");
  const plugins = Object.fromEntries(
    p.plugins.flatMap((x) =>
      x.status === "install" && x.preview !== undefined ? [[x.name, consentTo(x.preview)]] : [],
    ),
  );
  const done = await admin.installTemplate({
    url,
    sha256,
    preview_digest: p.preview_digest,
    plugins,
    backfill,
    resolutions: resolutions(args),
    accept_breaking: args.acceptBreaking === true,
  });
  const lines = [
    `${p.step === "install" ? "added" : "upgraded"} ${done.id} ${done.version} on ${admin.base}`,
  ];
  for (const id of done.installed_plugins) lines.push(`  installed plugin ${id}`);
  for (const w of done.warnings) lines.push(`  warning: ${w.message}`);
  for (const name of done.unset_variables) lines.push(`  warning: could not set ${name}`);
  lines.push("bring it into the project on disk with `hpy hv sync`");
  ctx.out.done(lines.join("\n"), {
    instance: admin.base,
    template: { id: done.id, version: done.version, sha256: done.sha256 },
    files: done.files.map((f) => ({ path: f.path, action: f.action })),
    installedPlugins: done.installed_plugins,
    unsetVariables: done.unset_variables,
  });
}

async function addOrUpgrade(ctx: Ctx, args: Args, step: Step): Promise<void> {
  if (args.url === undefined) {
    if (args.backfill !== undefined && (args.backfill as string[]).length > 0)
      throw Failure.usage(
        "--backfill goes with --url; on the project, set backfill in happyview.toml",
      );
    return addOrUpgradeHere(ctx, args, step);
  }
  return addOrUpgradeThere(ctx, args, step);
}

export const add = (ctx: Ctx, args: Args) => addOrUpgrade(ctx, args, "add");
export const upgrade = (ctx: Ctx, args: Args) => addOrUpgrade(ctx, args, "upgrade");

async function removeThere(ctx: Ctx, admin: Admin, id: string, args: Args): Promise<void> {
  const removal = { resolutions: resolutions(args), keep_files: args.keepFiles === true };
  const plan = await admin.removeTemplate(id, removal, true);
  refuseUnsettled(plan.conflicts, removal.resolutions);
  ctx.out.status(`${id} on ${admin.base}:`);
  for (const line of fileLines(plan.files)) ctx.out.status(line);
  for (const nsid of plan.network_lexicons_removed) ctx.out.status(`  - network lexicon ${nsid}`);
  if (!(await ctx.prompter.confirm(`Remove ${id} from ${admin.base}?`, args.yes === true)))
    throw Failure.runtime("cancelled");
  const done = await admin.removeTemplate(id, removal, false);
  const lines = [`removed ${id} from ${admin.base}`];
  if (done.removable_plugins.length > 0)
    lines.push(
      `  still installed, and no other template needs them: ${done.removable_plugins.join(", ")}`,
    );
  if (plan.variables.length > 0) lines.push(`  its variables stay: ${plan.variables.join(", ")}`);
  lines.push("take it out of the project on disk with `hpy hv sync`");
  ctx.out.done(lines.join("\n"), {
    instance: admin.base,
    removed: id,
    files: done.files.map((f) => ({ path: f.path, action: f.action })),
    removablePlugins: done.removable_plugins,
  });
}

export async function remove(ctx: Ctx, args: Args): Promise<void> {
  const id = args.ID as string;
  if (args.url !== undefined)
    return removeThere(ctx, await instance.admin(ctx, args.url as string), id, args);
  const root = projectRoot(ctx);
  const argv = ["remove", ".", id];
  if (args.keepFiles === true) argv.push("--keep-files");
  argv.push(...resolutionFlags(resolutions(args)));
  await runBinary(ctx, root, argv);
  ctx.out.done("", { removed: id });
}

interface Listed {
  id: string;
  version: string;
  sha256: string;
  from: string | undefined;
  detached: string[];
}

export async function list(ctx: Ctx, args: Args): Promise<void> {
  const rows: Listed[] =
    args.url === undefined
      ? [...templatesIn(projectRoot(ctx))].map(([id, t]) => ({
          id,
          version: t.version,
          sha256: t.sha256,
          from: t.url ?? t.did,
          detached: t.detached,
        }))
      : (await (await instance.admin(ctx, args.url as string)).templates()).map((t) => ({
          id: t.id,
          version: t.version,
          sha256: t.sha256,
          from: t.url ?? t.did,
          detached: t.detached,
        }));
  const lines = rows.flatMap((r) => [
    r.from === undefined ? `${r.id} ${r.version}` : `${r.id} ${r.version} (${r.from})`,
    ...(r.detached.length > 0 ? [`  detached: ${r.detached.join(", ")}`] : []),
  ]);
  const json: Json = rows.map((r) => {
    const o: { [k: string]: Json } = {
      id: r.id,
      version: r.version,
      sha256: r.sha256,
      detached: r.detached,
    };
    if (r.from !== undefined) o.from = r.from;
    return o;
  });
  ctx.out.done(lines.length === 0 ? "no templates installed" : lines.join("\n"), {
    templates: json,
  });
}
