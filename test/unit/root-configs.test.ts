import { expect, it } from "vitest";
import { acceptsRootConfigs, isRootConfig } from "../../src/project/root-configs.ts";

it("root_configs_are_the_ts_and_js_configs_beside_happyview_toml", () => {
  for (const good of [
    "tsconfig.json",
    "jsconfig.json",
    "tsconfig.base.json",
    "jsconfig.paths.json",
    "tsconfig.app.dev.json",
  ])
    expect(isRootConfig(good), good).toBe(true);
  for (const bad of [
    "tsconfig",
    "tsconfig.json5",
    "tsconfig..json",
    "tsconfigx.json",
    "src/tsconfig.json",
    "package.json",
    "tsconfig.jsonc",
  ])
    expect(isRootConfig(bad), bad).toBe(false);
});

it("only_a_happyview_from_beta_57_takes_them", () => {
  for (const v of ["3.0.0-beta.57", "v3.0.0-beta.58", "3.0.0", "3.1.0-alpha.1"])
    expect(acceptsRootConfigs(v), v).toBe(true);
  for (const v of [
    undefined,
    "3.0.0-beta.56",
    "3.0.0-beta.55",
    "2.9.0",
    "3.0.0-alpha.99",
    "not a version",
  ])
    expect(acceptsRootConfigs(v), v).toBe(false);
});
