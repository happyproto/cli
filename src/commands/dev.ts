// crates/hpy/src/commands/happyview/dev.rs: `hpy hv dev`. The `--network local` branch is
// network.ts's `runLocal` (network.rs); the native branch runs HappyView's dev server here.
import type { Args } from "../cli.ts";
import type { Ctx } from "../core/ctx.ts";
import { Failure } from "../core/failure.ts";
import { readModules, Snapshot } from "../project/modules.ts";
import * as vivarium from "../project/network/vivarium.ts";
import { PrepareOptions, prepare } from "../project/prepare.ts";
import { finish, firstBuild, runRebuildingModules } from "../project/run.ts";
import { pointEditorsAtTypes } from "./check.ts";
import { type DevArgs, runLocal } from "./network.ts";

/** cli.rs `DevArgs`, from commander's parse. */
export function devArgs(args: Args): DevArgs & { network: string } {
  return {
    network: (args.network as string | undefined) ?? "real",
    locked: args.locked === true,
    reset: args.reset === true,
    subnet: args.subnet as string | undefined,
    yes: args.yes === true,
  };
}

export async function run(ctx: Ctx, raw: Args): Promise<void> {
  const args = devArgs(raw);
  if (args.network === "local") {
    // Nothing here has been verified on Windows, and Docker Desktop's path translation for the
    // project's bind mount is untested.
    if (process.platform === "win32")
      throw Failure.usage("--network local runs on macOS and Linux only for now");
    return runLocal(ctx, args);
  }
  if (args.network === "vivarium") return runVivarium(ctx, args);
  // clap's `requires` cannot name a value of `--network`.
  if (args.reset) throw Failure.usage("--reset applies only to --network local or vivarium");
  if (args.subnet !== undefined) throw Failure.usage("--subnet applies only to --network local");
  const p = await prepare(ctx, PrepareOptions.native(args.locked));
  // HappyView's dev server writes the types themselves, after every build.
  pointEditorsAtTypes(ctx, p.root);
  const specs = readModules(p.root);
  // Before the first build, so a save made while it runs is rebuilt.
  const from = Snapshot.take(p.root, specs);
  await firstBuild(p.root, from.modules());
  finish(await runRebuildingModules(p.binary, ["dev", "."], p.root, from));
}

/**
 * `dev --network vivarium` (spike): vivarium as a child process, HappyView natively pointed at
 * it, both stopped when HappyView exits or on Ctrl-C.
 */
async function runVivarium(ctx: Ctx, args: DevArgs): Promise<void> {
  if (args.subnet !== undefined) throw Failure.usage("--subnet applies only to --network local");
  const p = await prepare(ctx, PrepareOptions.native(args.locked));
  if (args.reset) {
    if (
      !(await ctx.prompter.confirm(
        "Discard the vivarium network's accounts, records and HappyView database?",
        args.yes,
      ))
    )
      throw Failure.runtime("cancelled");
    vivarium.reset(p.root);
  }
  pointEditorsAtTypes(ctx, p.root);
  const specs = readModules(p.root);
  const from = Snapshot.take(p.root, specs);
  await firstBuild(p.root, from.modules());
  const net = await vivarium.start(p.root, (m) => ctx.out.status(m));
  let code: number;
  try {
    const superadmin = await vivarium.seedSuperadmin(net);
    ctx.out.status(vivarium.banner(net, superadmin));
    code = await runRebuildingModules(
      p.binary,
      ["dev", "."],
      p.root,
      from,
      vivarium.happyviewEnv(net, p.root, superadmin),
      true,
    );
  } finally {
    vivarium.stop(net);
  }
  finish(code);
}
