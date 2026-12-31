// commands/happyview/deploy.rs: `hpy hv deploy`, which makes an instance match the project:
// its plugins from happyview.lock, then its lexicons, scripts and modules.
import {
  type Admin,
  type DeployedProject,
  type DerelictHook,
  type Drifted,
  deployEmpty,
  type PluginDrift,
  type ProjectDeploy,
  problemText,
} from "../atproto/admin.ts";
import { AtprotoError } from "../atproto/error.ts";
import type { Args } from "../cli.ts";
import type { Ctx } from "../core/ctx.ts";
import { Failure } from "../core/failure.ts";
import type { Json } from "../core/output.ts";
import { type Bundle, bundle } from "../project/bundle.ts";
import { ProjectToml } from "../project/config.ts";
import {
  type PluginPlan,
  type PluginStep,
  planPlugins,
  stepText,
  type Target,
} from "../project/deploy.ts";
import { LOCK_FILE, Lockfile } from "../project/lock.ts";
import { buildAll, Toolchain } from "../project/modules.ts";
import { projectRoot } from "../project/prepare.ts";
import {
  acceptsRootConfigs,
  isRootConfig,
  ROOT_CONFIGS_SINCE,
  servedVersion,
} from "../project/root-configs.ts";
import { bundleFiles, classify } from "../project/sync.ts";
import * as instance from "./instance.ts";

/**
 * The lock as committed. A deploy installs exactly what it pins, so one that no longer matches
 * `happyview.toml` is refused, never re-resolved.
 */
function committedLock(ctx: Ctx): Lockfile {
  const root = projectRoot(ctx);
  let config: ProjectToml;
  let lock: Lockfile | null;
  try {
    config = ProjectToml.load(root);
    lock = Lockfile.load(root);
  } catch (e) {
    throw Failure.from(e);
  }
  if (!lock)
    throw Failure.usage(
      `there is no ${LOCK_FILE}; run \`hpy hv check\` to write it, and commit it`,
    );
  const drift = lock.drift(config);
  if (drift.length)
    throw Failure.usage(
      `${LOCK_FILE} does not match happyview.toml; run \`hpy hv add\` to update it:\n  ${drift.join("\n  ")}`,
    );
  return lock;
}

/** The target a step acts on, for the steps that grant capabilities. */
function target(step: PluginStep): Target | undefined {
  return step.kind === "remove" ? undefined : step.target;
}

/**
 * What a step grants, under it, so the capabilities are on screen before the prompt that
 * accepts them.
 *
 * A move or a replace also names the ones the installed version did not declare: that
 * difference is what an operator who already agreed to the old version is being asked to
 * agree to now. A fresh install names none of them separately, since every capability it
 * grants is new.
 */
export function capabilityLines(step: PluginStep): string[] {
  const t = target(step);
  if (!t) return [];
  const declared = t.capabilities ?? [];
  const lines = [
    declared.length === 0
      ? "      capabilities: none"
      : `      capabilities: ${declared.join(", ")}`,
  ];
  if (step.kind !== "install" && t.new_capabilities.length)
    lines.push(`      new: ${t.new_capabilities.join(", ")}`);
  return lines;
}

/**
 * A deploy accepts each plugin's capabilities on the operator's behalf, so a lock that does
 * not record them cannot be deployed: the set would have to come from whatever the registry
 * serves now, and holding it still is what the lock is for.
 */
export function capabilitiesRecorded(plan: PluginPlan): void {
  const missing = plan.steps
    .map(target)
    .filter((t): t is Target => t !== undefined && t.capabilities === undefined)
    .map((t) => t.id);
  if (missing.length === 0) return;
  throw Failure.usage(
    `${LOCK_FILE} records no capabilities for ${missing.join(", ")}, so this deploy cannot accept them for you. It was written by an hpy from before a deploy accepted them. To fix it, run:\n\n    hpy happyview check\n\nThat rewrites ${LOCK_FILE} without moving any version it pins; commit the change and deploy again`,
  );
}

function show(ctx: Ctx, plan: PluginPlan): void {
  if (plan.steps.length === 0) {
    ctx.out.status(`Plugins: up to date (${plan.unchanged.length} from ${LOCK_FILE})`);
  } else {
    const steps: string[] = [];
    for (const step of plan.steps) {
      steps.push(`  • ${stepText(step)}`);
      steps.push(...capabilityLines(step));
    }
    ctx.out.status(`Plugins:\n${steps.join("\n")}`);
  }
  if (plan.kept.length)
    ctx.out.status(
      `Kept, though ${LOCK_FILE} doesn't list them: ${plan.kept.join(", ")} (uninstall them with --prune-plugins)`,
    );
}

const labels = (steps: PluginStep[]) => steps.map(stepText);

/** A kind of change in the instance's answer, as one thing of that kind is called. */
function singular(kind: string): string {
  switch (kind) {
    case "lexicons":
      return "lexicon";
    case "scripts":
      return "script";
    case "modules":
      return "module";
    case "network_lexicons":
      return "network lexicon";
    case "labelers":
      return "labeler";
    default:
      return kind.replaceAll("_", " ");
  }
}

function showProject(ctx: Ctx, preview: ProjectDeploy): void {
  const lines: string[] = [];
  for (const [kind, changes] of Object.entries(preview.changes)) {
    const what = singular(kind);
    // A declaration dropped from happyview.toml leaves its row behind.
    const kept = kind === "network_lexicons" || kind === "labelers";
    lines.push(...changes.added.map((id) => `  + ${what} ${id}`));
    lines.push(...changes.changed.map((id) => `  ~ ${what} ${id}`));
    lines.push(
      ...changes.removed.map((id) =>
        kept
          ? `  - ${what} ${id} (no longer declared; kept as a dashboard row)`
          : `  - ${what} ${id}`,
      ),
    );
  }
  lines.push(...preview.backfills.map((nsid) => `  backfill ${nsid}, from the whole network`));
  if (lines.length === 0) ctx.out.status("Project: up to date");
  else ctx.out.status(`Project:\n${lines.join("\n")}`);
  for (const w of preview.warnings) ctx.out.status(`warning: ${problemText(w)}`);
}

/** A dashboard edit, as one line. */
function driftLine(d: Drifted): string {
  const what = singular(d.kind);
  const where = d.key.length ? `${d.path} ${d.key.join(".")}` : d.path;
  const both = d.state === "conflict" ? "; also changed here" : "";
  return `  • ${what} ${d.id} (${where}), by ${d.by} at ${d.at}${both}`;
}

/**
 * The plugins the instance runs at other versions than the last deploy recorded, which this
 * deploy would move back. One already at the version the lock pins is no change.
 */
export function pluginDrift(drift: PluginDrift[], lock: Lockfile): string[] {
  const lines: string[] = [];
  for (const d of drift) {
    const locked = lock.plugins.find((p) => p.id === d.id);
    if ((locked?.version ?? null) === d.installed) continue;
    const was = d.deployed ?? "not installed";
    const now = d.installed ?? "uninstalled";
    lines.push(`  • plugin ${d.id}: deployed ${was}, now ${now} on the instance`);
  }
  return lines;
}

/**
 * Changes made on the instance since the last deploy, which this one would undo. Refused
 * unless forced: `hpy happyview sync` brings them into the project first. A dry run only
 * reports them.
 */
function refuseDrift(
  ctx: Ctx,
  url: string,
  found: Drifted[],
  pluginsFound: PluginDrift[],
  lock: Lockfile,
  mode: "report" | "force" | "refuse",
): Json {
  const files = found.map(driftLine);
  const plugins = pluginDrift(pluginsFound, lock);
  const drift: Json = {
    edits: found.map((d) => ({
      kind: d.kind,
      id: d.id,
      path: d.path,
      key: d.key,
      state: d.state,
      at: d.at,
      by: d.by,
    })),
    plugins,
  };
  if (files.length === 0 && plugins.length === 0) return drift;
  const listed = [...files, ...plugins].join("\n");
  if (mode === "report") {
    ctx.out.status(
      `warning: ${url} was changed since the last deploy, and deploying would undo it:\n${listed}\nRun \`hpy happyview sync\` first, or deploy with --force`,
    );
    return drift;
  }
  if (mode === "force") {
    ctx.out.status(`warning: overwriting changes made on ${url} since the last deploy:\n${listed}`);
    return drift;
  }
  throw Failure.usage(
    `${url} was changed since the last deploy, and this deploy would undo it:\n${listed}\nRun \`hpy happyview sync\` to bring the changes into the project, or deploy with --force to overwrite them`,
  );
}

/**
 * The dashboard edits since the last deploy that the local bundle would undo, judged against
 * the bundles the instance keeps. One it no longer keeps leaves every edit counted.
 */
async function localDrift(
  admin: Admin,
  deployed: DeployedProject | null,
  b: Bundle,
): Promise<Drifted[]> {
  if (!deployed?.base || deployed.drift.length === 0) return [];
  const unjudged = deployed.drift.map((d) => ({ ...d, state: "remote" }));
  const [base, current] = await Promise.all([
    admin.projectBundle(deployed.base.sha256),
    admin.projectBundle(deployed.sha256),
  ]);
  if (base === null || current === null) return unjudged;
  try {
    return classify(deployed.drift, bundleFiles(base), bundleFiles(current), bundleFiles(b.bytes));
  } catch {
    return unjudged;
  }
}

function projectJson(p: ProjectDeploy): Json {
  const changes: { [k: string]: Json } = {};
  for (const [kind, c] of Object.entries(p.changes))
    changes[kind] = { added: c.added, changed: c.changed, removed: c.removed };
  return {
    sha256: p.sha256,
    deployedAt: p.deployed_at,
    changes,
    backfills: p.backfills,
    warnings: p.warnings.map(problemText),
  };
}

/** The project's compiled modules, built before anything is sent. */
async function buildModules(root: string): Promise<string[]> {
  const built = await buildAll(Toolchain.fromEnv(), root);
  return built.map(([name]) => name);
}

/**
 * The project as `url` takes it: with its root configs only when the instance's HappyView
 * accepts them, and a warning naming what was left behind when it doesn't.
 */
async function projectBundle(
  ctx: Ctx,
  root: string,
  modules: string[],
  url: string,
): Promise<Bundle> {
  const b = bundle(root, modules);
  const withConfigs = bundle(root, modules, true);
  if (withConfigs.files.length === b.files.length) return b;
  const version = await servedVersion(url);
  if (acceptsRootConfigs(version)) return withConfigs;
  const left = withConfigs.files.filter(isRootConfig).join(", ");
  ctx.out.status(
    `warning: not sending ${left}: ${url} runs ${version === undefined ? "a HappyView that doesn't say its version" : `HappyView ${version}`}, and deploys take root configs from ${ROOT_CONFIGS_SINCE}, so its scripts resolve imports without them`,
  );
  return b;
}

const asFailure = (e: unknown) => Failure.from(e);

/** The warning for scripts on plugin hooks nothing installed reaches, or none. */
export function derelictHookWarning(url: string, hooks: DerelictHook[]): string | null {
  if (hooks.length === 0) return null;
  const listed = hooks
    .map((h) => {
      const where = h.path ?? h.trigger_id;
      const why =
        h.reason === "plugin_not_installed"
          ? `${h.plugin_id} isn't installed`
          : `${h.plugin_id} doesn't declare ${h.hook}`;
      return `  • ${where} (${why})`;
    })
    .join("\n");
  const count =
    hooks.length === 1 ? "1 script on a plugin hook" : `${hooks.length} scripts on plugin hooks`;
  return `warning: ${count} on ${url} never run:\n${listed}`;
}

/** After a deploy, says which scripts on plugin hooks no installed plugin reaches. Advice only. */
async function warnDerelictHooks(
  ctx: Ctx,
  admin: { derelictHooks(): Promise<DerelictHook[] | null> },
  url: string,
): Promise<void> {
  let hooks: DerelictHook[] | null;
  try {
    hooks = await admin.derelictHooks();
  } catch {
    return;
  }
  const warning = derelictHookWarning(url, hooks ?? []);
  if (warning) ctx.out.status(warning);
}

export async function run(ctx: Ctx, args: Args): Promise<void> {
  const dryRun = args.dryRun === true;
  const lock = committedLock(ctx);
  const root = projectRoot(ctx);
  const modules = await buildModules(root);
  try {
    await deploy(ctx, args, lock, root, modules, dryRun);
  } catch (e) {
    throw asFailure(e);
  }
}

async function deploy(
  ctx: Ctx,
  args: Args,
  lock: Lockfile,
  root: string,
  modules: string[],
  dryRun: boolean,
): Promise<void> {
  const admin = await instance.admin(ctx, args.url as string | undefined);
  const url = admin.base;
  const b = await projectBundle(ctx, root, modules, url);
  const installed = await admin.plugins();
  const plan = planPlugins(lock.plugins, installed, args.prunePlugins === true);
  capabilitiesRecorded(plan);
  const deployed: DeployedProject | null = await admin.project();
  const seen = deployed?.sha256 ?? null;

  ctx.out.status(`Deploying to ${url}`);
  if (deployed && deployed.problems.length) {
    const problems = deployed.problems.map((p) => `  • ${problemText(p)}`);
    ctx.out.status(
      `warning: ${url} is serving no project: the one deployed there didn't build when it last started:\n${problems.join("\n")}`,
    );
  }
  show(ctx, plan);

  // The instance checks the project against the plugins it has now. A pending install may be
  // what the project needs, so with one pending a refusal waits for the deploy itself, after
  // the plugins.
  const pluginsPending = plan.steps.some((s) => s.kind !== "remove");
  let preview: ProjectDeploy | null;
  try {
    preview = await admin.deployProject(b.bytes, true, seen);
    showProject(ctx, preview);
  } catch (e) {
    if (!(pluginsPending && e instanceof AtprotoError && e.isUsage())) throw e;
    ctx.out.status(
      `Project: the instance can't check it until the plugins above are installed; it is checked again when deployed, after the plugins. As it stands:\n${e.message}`,
    );
    preview = null;
  }

  const force = args.force === true;
  // Before any plugin step. With plugins pending the instance couldn't build the project to
  // judge the drift, so it is judged here, from the bundles it keeps.
  const [found, pluginsFound] =
    preview !== null
      ? [preview.drift, preview.pluginDrift]
      : [await localDrift(admin, deployed, b), deployed?.pluginDrift ?? []];
  const drift = refuseDrift(
    ctx,
    url,
    found,
    pluginsFound,
    lock,
    dryRun ? "report" : force ? "force" : "refuse",
  );

  if (dryRun) {
    ctx.out.done("Dry run: nothing was changed.", {
      drift,
      instance: url,
      dryRun: true,
      plugins: { planned: labels(plan.steps), unchanged: plan.unchanged, kept: plan.kept },
      project: preview ? projectJson(preview) : null,
    });
    return;
  }
  // Unchanged only when the instance already serves these exact bytes: an empty diff alone
  // may be a first deploy, or a change only to tests.
  const projectUnchanged = preview !== null && deployEmpty(preview) && seen === preview.sha256;
  if (plan.steps.length === 0 && projectUnchanged) {
    ctx.out.done(`${url} is up to date`, {
      instance: url,
      dryRun: false,
      plugins: { applied: [], unchanged: plan.unchanged, kept: plan.kept },
      project: preview ? projectJson(preview) : null,
    });
    return;
  }
  if (!(await ctx.prompter.confirm(`Apply these changes to ${url}?`, args.yes === true)))
    throw Failure.runtime("cancelled");

  const applied: PluginStep[] = [];
  const stopped = (e: unknown) => {
    const done = applied.length === 0 ? "nothing" : labels(applied).join(", ");
    const f = Failure.from(e);
    return new Failure(f.code, `${f.message}\nDone before it stopped: ${done}`, f.quiet);
  };
  for (const step of plan.steps) {
    try {
      switch (step.kind) {
        case "install":
        case "replace": {
          const t = step.target;
          await admin.install(t.did, t.name, t.version, t.capabilities ?? []);
          break;
        }
        case "move":
          await admin.reload(step.target.id, step.target.version, step.target.capabilities ?? []);
          break;
        case "remove":
          await admin.remove(step.id);
          break;
      }
    } catch (e) {
      throw stopped(e);
    }
    ctx.out.status(`  ✓ ${stepText(step)}`);
    applied.push(step);
  }
  let project: ProjectDeploy | null;
  if (projectUnchanged) {
    project = preview;
  } else {
    let done: ProjectDeploy;
    try {
      done = await admin.deployProject(b.bytes, false, seen, force);
    } catch (e) {
      throw stopped(e);
    }
    if (preview === null) showProject(ctx, done);
    const short = [...done.sha256].slice(0, 12).join("");
    ctx.out.status(`  ✓ project ${short}`);
    project = done;
  }
  await warnDerelictHooks(ctx, admin, url);
  ctx.out.done(`Deployed to ${url}`, {
    instance: url,
    dryRun: false,
    plugins: { applied: labels(applied), unchanged: plan.unchanged, kept: plan.kept },
    project: project ? projectJson(project) : null,
  });
}
