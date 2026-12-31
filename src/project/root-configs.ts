// The editor configs that travel with a project beside `happyview.toml`: `tsconfig.json`,
// `jsconfig.json`, and a `tsconfig.<name>.json` or `jsconfig.<name>.json` for one of them to
// extend. HappyView reads their import aliases when it builds the project, and one older than
// `ROOT_CONFIGS_SINCE` refuses a bundle that holds them.
import { parseJson } from "../atproto/http.ts";
import { trim } from "../core/rust-str.ts";
import { Version } from "../core/semver.ts";
import { httpClient } from "./binary.ts";

/** The first HappyView whose deploys accept root configs. */
export const ROOT_CONFIGS_SINCE = "3.0.0-beta.58";

/** Whether `path`, relative to the project root, is a root config. */
export function isRootConfig(path: string): boolean {
  if (path.includes("/")) return false;
  return ["tsconfig", "jsconfig"].some((stem) => {
    if (!path.startsWith(stem)) return false;
    const rest = path.slice(stem.length);
    return (
      rest === ".json" ||
      (rest.startsWith(".") && rest.endsWith(".json") && rest.length > ".json".length + 1)
    );
  });
}

/** Whether a HappyView reporting `version` accepts root configs. Unknown is no. */
export function acceptsRootConfigs(version: string | undefined): boolean {
  if (version === undefined) return false;
  let v = trim(version);
  while (v.startsWith("v")) v = v.slice(1);
  try {
    return Version.parse(v).cmpPrecedence(Version.parse(ROOT_CONFIGS_SINCE)) >= 0;
  } catch {
    return false;
  }
}

/** The HappyView version an instance runs, from its public `/config`, which v2 and v3 both serve with a `version`. */
export async function servedVersion(url: string): Promise<string | undefined> {
  try {
    const resp = await httpClient().request(`${url}/config`, { timeout: 30 });
    if (!resp.ok) return undefined;
    const config: unknown = parseJson(new Uint8Array(await resp.arrayBuffer()));
    const v =
      config !== null && typeof config === "object" && !Array.isArray(config)
        ? (config as Record<string, unknown>).version
        : undefined;
    return typeof v === "string" ? v : undefined;
  } catch {
    return undefined;
  }
}
