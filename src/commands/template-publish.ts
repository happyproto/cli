// `hpy registry template publish`: a new version of the template in the current directory,
// through the registry's gateway. HappyView packs the package and says what it holds
// (`happyview template pack`), so the facts a release carries are the ones HappyView reads.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import type { ProjectView, PublishOut, Registry } from "../atproto/registry.ts";
import type { Repo } from "../atproto/repo.ts";
import { TEMPLATE_PUBLISH_COLLECTIONS } from "../atproto/scope.ts";
import type { Args } from "../cli.ts";
import type { Ctx } from "../core/ctx.ts";
import { Failure } from "../core/failure.ts";
import { ioErrorText } from "../core/io.ts";
import { type Json, sortKeys, toJson } from "../core/output.ts";
import { rustJoin } from "../core/paths.ts";
import { Version, VersionReq } from "../core/semver.ts";
import {
  array,
  bool,
  type Decoder,
  fromStr,
  fromValue,
  map,
  optional,
  str,
  struct,
  u32,
  withDefault,
} from "../core/serde-json.ts";
import {
  IMAGE_MIMES,
  type Image,
  MAX_IMAGE_BYTES,
  MAX_SCREENSHOTS,
  predictedBlob,
  type Sections,
} from "../plugin/artifact.ts";
import {
  AUTHOR,
  CONTACT,
  releaseChangelog,
  releaseConfig,
  releaseSections,
} from "../plugin/config.ts";
import { TEMPLATE_ARTIFACT_TYPE } from "../plugin/nsid.ts";
import { Problem } from "../plugin/problem.ts";
import { type TemplateDetails, templateInput, templateProblems } from "../plugin/project.ts";
import { rangeProblem, requiresKeyProblem, tooLong, versionProblem } from "../plugin/validate.ts";
import {
  ensureBinary,
  HOST_TARGET,
  httpClient,
  latestVersion,
  ReleaseSource,
} from "../project/binary.ts";
import { cacheRoot } from "../project/cache.ts";
import { REMOVED_ENV } from "../project/prepare.ts";
import { childEnv } from "../project/run.ts";
import { happyviewRequirement } from "../project/template-package.ts";
import { currentIcon, loadToml } from "./profile.ts";
import {
  Blob,
  blobCids,
  call,
  checkGrant,
  checkUploadLimit,
  DEFAULT_TIMING,
  deepEqual,
  isMissingBlob,
  isProjectMissing,
  loadImage,
  type Published,
  publishedJson,
  TerminalUi,
  trackFor,
  type Ui,
  uploadChecked,
  waitForAvailable,
} from "./publish.ts";

export const GZIP_MIME = "application/gzip";
export const MAX_TEMPLATE_PACKAGE_BYTES = 5 * 1024 * 1024;
const README = "README.md";

export interface TemplateVariable {
  name: string;
  description: string;
  required: boolean;
  default?: string | undefined;
}

/** What `happyview template pack` prints for a package it packed. */
export interface Packed {
  templateId: string;
  name: string;
  version: string;
  happyview: string;
  license: string;
  requires: Map<string, string>;
  lexicons: string[];
  networkLexicons: string[];
  scripts: string[];
  variables: TemplateVariable[];
  clientScopes: string[];
  sha256: string;
  size: number;
}

interface PackDiagnostic {
  path: string;
  line?: number | undefined;
  severity: string;
  message: string;
}

const opt = <T>(d: Decoder<T>) => withDefault(optional(d), undefined);
const strings = withDefault(array(str), () => []);
const DIAGNOSTIC: Decoder<PackDiagnostic> = struct("Diagnostic", {
  path: str,
  line: opt(u32),
  severity: str,
  message: str,
});
const PACKED: Decoder<Packed> = struct("Packed", {
  templateId: str,
  name: str,
  version: str,
  happyview: str,
  license: str,
  requires: withDefault(map(str), () => new Map<string, string>()),
  lexicons: strings,
  networkLexicons: strings,
  scripts: strings,
  variables: withDefault(
    array(
      struct("Variable", {
        name: str,
        description: str,
        required: withDefault(bool, false),
        default: opt(str),
      }),
    ),
    () => [],
  ),
  clientScopes: strings,
  sha256: str,
  size: u32,
});
const PACK_ANSWER = struct("PackAnswer", {
  ok: bool,
  error: opt(str),
  diagnostics: withDefault(array(DIAGNOSTIC), () => []),
});

/** Packs the package in `dir` into `out`, answering what HappyView says it holds. */
export type Packer = (dir: string, out: string) => Promise<Packed>;

const located = (d: PackDiagnostic) =>
  new Problem(d.line !== undefined ? `${d.path}:${d.line}` : d.path, d.message);

/** Reads `happyview template pack`'s answer. */
export function readPackAnswer(stdout: string): Packed {
  let answer: ReturnType<typeof PACK_ANSWER>;
  try {
    answer = fromStr(stdout, PACK_ANSWER);
  } catch {
    throw Failure.runtime(
      `HappyView answered \`template pack\` with something unreadable: ${stdout.trim().slice(0, 300)}`,
    );
  }
  if (!answer.ok) {
    if (answer.error !== undefined) throw Failure.runtime(answer.error);
    const errors = answer.diagnostics.filter((d) => d.severity === "error");
    const shown = errors.length > 0 ? errors : answer.diagnostics;
    if (shown.length === 0)
      throw Failure.runtime("HappyView refused the package without saying why");
    throw Failure.problems("cannot publish: HappyView refused the package:", shown.map(located));
  }
  try {
    return fromStr(stdout, PACKED);
  } catch (e) {
    throw Failure.runtime(`HappyView's \`template pack\` answer ${(e as Error).message}`);
  }
}

/** The pinned HappyView binary's `template pack`, with `plugins` as its interpreters and libraries. */
export function binaryPacker(binary: string, plugins: readonly string[]): Packer {
  return async (dir, out) => {
    const argv = ["template", "pack", dir, "--out", out];
    for (const p of plugins) argv.push("--plugin", p);
    const r = spawnSync(binary, argv, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
      env: childEnv([], REMOVED_ENV),
    });
    if (r.error) throw Failure.runtime(`could not run ${binary}: ${ioErrorText(r.error)}`);
    if (/unknown (template subcommand 'pack'|option '[^']*' for template pack)/.test(r.stderr)) {
      throw Failure.usage(
        "this HappyView has no `template pack`; pass --happyview-version with a release that does",
      );
    }
    const ended = r.signal !== null ? `was stopped by ${r.signal}` : `exited ${r.status}`;
    if (r.stdout.trim() === "")
      throw Failure.runtime(`\`happyview template pack\` ${ended}: ${r.stderr.trim()}`);
    process.stderr.write(r.stderr);
    const packed = readPackAnswer(r.stdout);
    if (r.status !== 0) throw Failure.runtime(`\`happyview template pack\` ${ended}`);
    return packed;
  };
}

export interface TemplateArtifact {
  package: Json;
  templateId: string;
  happyview: string;
  requires: Map<string, string>;
  lexicons: string[];
  networkLexicons: string[];
  scripts: string[];
  variables: TemplateVariable[];
  clientScopes: string[];
  screenshots: Image[];
  license: string;
  sections: Sections;
}

function imageJson(i: Image): Json {
  const o: Record<string, Json> = { image: i.blob, width: i.width, height: i.height };
  if (i.alt !== undefined) o.alt = i.alt;
  return o;
}

/** The artifact as the manifest carries it: with `$type`, empty lists left out, keys sorted. */
export function templateArtifactToValue(a: TemplateArtifact): Json {
  const o: Record<string, Json> = {
    $type: TEMPLATE_ARTIFACT_TYPE,
    package: a.package,
    templateId: a.templateId,
    happyview: a.happyview,
    license: a.license,
  };
  if (a.requires.size > 0) o.requires = Object.fromEntries(a.requires);
  const lists = {
    lexicons: a.lexicons,
    networkLexicons: a.networkLexicons,
    scripts: a.scripts,
    clientScopes: a.clientScopes,
  };
  for (const [k, v] of Object.entries(lists)) if (v.length > 0) o[k] = v;
  if (a.variables.length > 0) {
    o.variables = a.variables.map((v) => {
      const out: Record<string, Json> = {
        name: v.name,
        description: v.description,
        required: v.required,
      };
      if (v.default !== undefined) out.default = v.default;
      return out;
    });
  }
  if (a.screenshots.length > 0) o.screenshots = a.screenshots.map(imageJson);
  const sections: Record<string, Json> = { description: a.sections.description };
  for (const k of ["installation", "security"] as const) {
    const v = a.sections[k];
    if (v !== undefined && v.trim() !== "") sections[k] = v;
  }
  o.sections = sections;
  return sortKeys(o);
}

/** What the registry refuses in an artifact that HappyView's own checks don't already cover. */
export function templateArtifactProblems(a: TemplateArtifact): Problem[] {
  const out: Problem[] = [];
  const size = (a.package as { size?: number }).size ?? 0;
  if (size > MAX_TEMPLATE_PACKAGE_BYTES)
    out.push(
      new Problem(
        "artifact.package",
        `is ${size} bytes; at most ${MAX_TEMPLATE_PACKAGE_BYTES} are accepted`,
      ),
    );
  for (const [n, image] of a.screenshots.entries()) {
    const path = `artifact.screenshots[${n}]`;
    const mime = (image.blob as { mimeType?: string }).mimeType ?? "";
    if (!IMAGE_MIMES.includes(mime)) out.push(new Problem(`${path}.image`, `is ${mime}`));
    const bytes = (image.blob as { size?: number }).size ?? 0;
    if (bytes > MAX_IMAGE_BYTES)
      out.push(
        new Problem(`${path}.image`, `is ${bytes} bytes; at most ${MAX_IMAGE_BYTES} are accepted`),
      );
    if (image.alt !== undefined) tooLong(out, `${path}.alt`, image.alt, 300, 3000);
  }
  if (a.screenshots.length > MAX_SCREENSHOTS)
    out.push(new Problem("artifact.screenshots", `has more than ${MAX_SCREENSHOTS} screenshots`));
  for (const [key, range] of a.requires) {
    const path = `artifact.requires[${JSON.stringify(key)}]`;
    const k = key.startsWith("env:") ? "the HappyView requirement goes in `happyview`" : null;
    const problem = k ?? requiresKeyProblem(key) ?? rangeProblem(range);
    if (problem !== null) out.push(new Problem(path, problem));
  }
  if (a.sections.description.trim() === "")
    out.push(
      new Problem(
        "artifact.sections.description",
        `is required: add ${README} beside template.toml, or set [release.sections] description in hpy.toml`,
      ),
    );
  for (const name of ["description", "installation", "security"] as const) {
    const text = a.sections[name];
    if (text !== undefined) tooLong(out, `artifact.sections.${name}`, text, 2000, 20000);
  }
  return out;
}

export interface TemplatePrepared {
  name: string;
  version: string;
  /** What `putProject` would send; a template the registry already has needs no `[project]`. */
  details: { ok: TemplateDetails } | { err: Problem[] };
  icon: Blob | undefined;
  artifact: TemplateArtifact;
  /** The package, then the screenshots. */
  blobs: Blob[];
  changelog: string | null;
  packed: Packed;
}

function readReadme(dir: string): string | undefined {
  try {
    return readFileSync(rustJoin(dir, README), "utf8");
  } catch {
    return undefined;
  }
}

/** Packs the template and reads hpy.toml, reporting every problem at once. */
export async function prepareTemplate(
  dir: string,
  version: string | undefined,
  pack: Packer,
): Promise<TemplatePrepared> {
  const toml = loadToml(dir) ?? {};
  const releaseCfg = toml.release ?? releaseConfig();
  const problems: Problem[] = [];
  if (releaseCfg.requires.size > 0)
    problems.push(
      new Problem("release.requires", "comes from template.toml's [requires] for a template"),
    );
  if (releaseCfg.license !== undefined)
    problems.push(new Problem("release.license", "comes from template.toml for a template"));
  if (releaseCfg.artifacts.banner !== undefined)
    problems.push(new Problem("release.artifacts.banner", "a template release has no banner"));

  const scratch = mkdtempSync(rustJoin(tmpdir(), "hpy-template-"));
  let packed: Packed;
  let bytes: Uint8Array;
  try {
    const file = rustJoin(scratch, "package.tar.gz");
    packed = await pack(dir, file);
    try {
      bytes = readFileSync(file);
    } catch (e) {
      throw Failure.runtime(`cannot read the packed template: ${ioErrorText(e)}`);
    }
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (sha256 !== packed.sha256 || bytes.length !== packed.size)
      throw Failure.runtime(
        `the packed template is ${bytes.length} bytes with sha256 ${sha256}, but HappyView said ${packed.size} bytes with sha256 ${packed.sha256}`,
      );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  const name = packed.templateId;
  if (toml.project?.name !== undefined && toml.project.name !== name)
    problems.push(
      new Problem(
        "project.name",
        `is \`${toml.project.name}\`, but template.toml's id is \`${name}\`; a template's project is named by its id`,
      ),
    );
  if (version !== undefined && version !== packed.version) {
    const p = versionProblem(version);
    problems.push(
      new Problem(
        "version",
        p ?? `--version ${version} is not template.toml's version, ${packed.version}`,
      ),
    );
  }

  const [sections, sectionProblems] = releaseSections(releaseCfg, dir);
  problems.push(...sectionProblems);
  if (releaseCfg.sections.description === undefined) sections.description = readReadme(dir) ?? "";
  let changelog: string | null = null;
  try {
    changelog = releaseChangelog(releaseCfg, dir, packed.version);
  } catch (e) {
    if (!(e instanceof Problem)) throw e;
    problems.push(e);
  }
  const screenshots: [Image, Blob][] = [];
  for (const [i, c] of releaseCfg.artifacts.screenshots.entries()) {
    const s = loadImage(dir, c, `release.artifacts.screenshots[${i}]`, problems);
    if (s !== undefined) screenshots.push(s);
  }
  const projectCfg = toml.project;
  const iconCfg = projectCfg?.icon;
  const icon =
    iconCfg !== undefined ? loadImage(dir, iconCfg, "project.icon", problems)?.[1] : undefined;
  if (problems.length > 0) throw Failure.problems("cannot publish:", problems);

  const pkg = new Blob(bytes, GZIP_MIME, "package");
  const artifact: TemplateArtifact = {
    package: predictedBlob(bytes, GZIP_MIME),
    templateId: name,
    happyview: packed.happyview,
    requires: packed.requires,
    lexicons: packed.lexicons,
    networkLexicons: packed.networkLexicons,
    scripts: packed.scripts,
    variables: packed.variables,
    clientScopes: packed.clientScopes,
    screenshots: screenshots.map(([image]) => image),
    license: packed.license,
    sections,
  };
  const later = templateArtifactProblems(artifact);
  let details: TemplatePrepared["details"];
  if (projectCfg !== undefined) {
    const d: TemplateDetails = {
      name,
      publication: {
        name: projectCfg.display_name ?? packed.name,
        description: projectCfg.description,
        icon: icon ? predictedBlob(icon.bytes, icon.mime) : undefined,
      },
      kind: projectCfg.kind,
      keywords: [...projectCfg.keywords],
      authors: projectCfg.authors.map((a) => ({ ...a })),
      security: projectCfg.security.map((c) => ({ ...c })),
    };
    later.push(...templateProblems(d));
    details = { ok: d };
  } else {
    details = { err: [new Problem("hpy.toml", "has no [project] table")] };
  }
  if (later.length > 0) throw Failure.problems("cannot publish:", later);
  return {
    name,
    version: packed.version,
    details,
    icon,
    artifact,
    blobs: [pkg, ...screenshots.map(([, blob]) => blob)],
    changelog,
    packed,
  };
}

export function templateSummary(p: TemplatePrepared, track: string): string {
  const a = p.artifact;
  const pkg = p.blobs[0] as Blob;
  const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const lines = [
    `Publishing the template ${p.name} ${p.version} to ${track}`,
    `  package:   ${pkg.cid} (${pkg.bytes.length} bytes)`,
    `  happyview: ${a.happyview}`,
    `  holds:     ${count(a.lexicons.length, "lexicon", "lexicons")}, ${count(a.scripts.length, "script", "scripts")}, ${count(a.networkLexicons.length, "network lexicon", "network lexicons")}`,
  ];
  if (a.requires.size > 0) {
    const reqs = [...a.requires].map(([k, v]) => `${k} ${v}`);
    lines.push(`  requires:  ${reqs.join(", ")}`);
  }
  for (const b of p.blobs.slice(1)) lines.push(`  image:     ${b.what} ${b.cid}`);
  if (p.changelog !== null) lines.push("  changelog: from [release] changelog");
  lines.push("Versions are immutable: this one can never be changed or reused.");
  return lines.join("\n");
}

/** Whether `putProject` would change anything the registry shows for the template. */
export function templateDiffers(d: TemplateDetails, view: ProjectView): boolean {
  const icon = d.publication.icon;
  const named = (icon as { ref?: { $link?: unknown } } | null | undefined)?.ref?.$link;
  return (
    view.publication.name !== d.publication.name ||
    view.publication.description !== d.publication.description ||
    (icon !== undefined &&
      view.publication.icon !== (typeof named === "string" ? named : undefined)) ||
    view.kind !== d.kind ||
    !deepEqual(view.keywords, d.keywords) ||
    !deepEqual(readAs(view.authors, AUTHOR), d.authors) ||
    !deepEqual(readAs(view.security, CONTACT), d.security)
  );
}

/** Read back as the types hpy writes, so `null` and an absent field are the same person. */
function readAs<T>(v: Json[], decoder: Decoder<T>): T[] | undefined {
  try {
    return fromValue(v, array(decoder));
  } catch {
    return undefined;
  }
}

export type TemplateOutcome = { dryRun: Json } | { published: Published };

export async function executeTemplate(
  p: TemplatePrepared,
  repo: Repo,
  registry: Registry,
  ui: Ui,
  track: string,
  dryRun: boolean,
): Promise<TemplateOutcome> {
  const did = repo.did();
  const ours = templateArtifactToValue(p.artifact);
  try {
    const view = await registry.getVersion(did, p.name, p.version);
    if (view !== null && !deepEqual(view.artifact, ours)) {
      throw Failure.usage(
        `the registry already holds ${p.name} ${p.version} with a different artifact (manifest ${view.manifest.cid}); versions are immutable, so bump the version`,
      );
    }
  } catch (e) {
    if (e instanceof Failure) throw e;
    ui.warn(`could not check the registry (${e instanceof Error ? e.message : e}); continuing`);
  }
  const mimes = p.blobs.map((b) => b.mime);
  if (p.icon !== undefined) mimes.push(p.icon.mime);
  checkGrant(repo, mimes, p.name, p.version, TEMPLATE_PUBLISH_COLLECTIONS);
  await checkUploadLimit(repo, p.icon === undefined ? p.blobs : [...p.blobs, p.icon]);
  const project = await call(registry.getProject(did, p.name));
  if (project !== null && project.type !== "template") {
    throw Failure.usage(`\`${p.name}\` is a ${project.type} in the registry, not a template`);
  }
  let put: TemplateDetails | undefined;
  if (project === null) {
    if ("err" in p.details) {
      throw Failure.problems(
        `the registry has no \`${p.name}\` template, and hpy.toml cannot create one; add a [project] table:`,
        p.details.err,
      );
    }
    put = p.details.ok;
  } else if ("ok" in p.details && templateDiffers(p.details.ok, project)) {
    put = p.details.ok;
  }
  const release: { [k: string]: Json } = {
    name: p.name,
    version: p.version,
    track,
    template: ours,
  };
  if (p.changelog !== null) release.changelog = p.changelog;
  let projectInputJson: { [k: string]: Json } | null = null;
  if (put !== undefined) {
    const input = templateInput(put) as { [k: string]: Json };
    if (project !== null) {
      if (put.publication.icon === undefined) {
        const icon = await currentIcon(repo, p.name);
        if (icon !== undefined) (input.publication as { [k: string]: Json }).icon = icon;
      }
      if (project.sidecar.cid !== undefined) input.swapCid = project.sidecar.cid;
    }
    projectInputJson = input;
  }

  if (projectInputJson !== null)
    await call(registry.putProject(structuredClone(projectInputJson), true));
  try {
    await registry.publishRelease(structuredClone(release), true);
  } catch (e) {
    if (!(isProjectMissing(e) && project === null)) throw Failure.from(e);
  }

  if (dryRun) {
    return { dryRun: { dryRun: true, project: projectInputJson, template: ours } };
  }
  let text = templateSummary(p, track);
  if (put !== undefined) {
    text += `\nThe \`${p.name}\` template will be ${project !== null ? "updated" : "created"} from hpy.toml.`;
  }
  if (!(await ui.confirm(text))) throw Failure.runtime("cancelled");

  let createdProject = false;
  if (projectInputJson !== null) {
    if (p.icon !== undefined && project?.publication.icon !== p.icon.cid) {
      ui.progress("Uploading icon…");
      await uploadChecked(repo, p.icon);
    }
    const out = await call(registry.putProject(projectInputJson, false));
    if (out === null) throw Failure.runtime("putProject answered something unreadable");
    createdProject = out.created;
  }

  // As a plugin publish does: blobs the previous version already names are on the PDS.
  const held = new Set<string>();
  let versions: Awaited<ReturnType<Registry["listVersions"]>> = [];
  try {
    versions = await registry.listVersions(did, p.name);
  } catch {
    versions = [];
  }
  const newest = versions.find((v) => v.availability !== "deletedAtSource");
  if (newest !== undefined) blobCids(newest.artifact, held);
  let uploaded = false;
  const skipped: Blob[] = [];
  for (const blob of p.blobs) {
    if (held.has(blob.cid)) {
      skipped.push(blob);
      continue;
    }
    uploaded = true;
    ui.progress(`Uploading ${blob.what}…`);
    await uploadChecked(repo, blob);
  }

  let out: PublishOut | null;
  try {
    out = await registry.publishRelease(structuredClone(release), false);
  } catch (e) {
    if (!(isMissingBlob(e) && skipped.length > 0)) throw Failure.from(e);
    uploaded = true;
    for (const blob of skipped) {
      ui.progress(`Uploading ${blob.what}…`);
      await uploadChecked(repo, blob);
    }
    out = await call(registry.publishRelease(release, false));
  }
  if (out === null) throw Failure.runtime("publishRelease answered something unreadable");
  return {
    published: {
      uri: out.version.uri,
      cid: out.version.cid,
      createdProject,
      resumed: out.resumed,
      uploaded,
    },
  };
}

const optArg = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

function parsedVersion(text: string): Version {
  try {
    return Version.parse(text.replace(/^v/, ""));
  } catch {
    throw Failure.usage(`--happyview-version ${text} is not a version`);
  }
}

/**
 * The HappyView version `--happyview-version` names, without a release tag's
 * `v`, refused when template.toml's requirement doesn't allow it.
 */
export function packingVersion(given: string, wanted: VersionReq | undefined): string {
  const version = parsedVersion(given);
  if (wanted !== undefined && !wanted.matches(version))
    throw Failure.usage(
      `--happyview-version ${given} is outside template.toml's happyview requirement, ${wanted}`,
    );
  return version.toString();
}

/** `template.toml`'s HappyView requirement, which the HappyView that packs it must meet. */
export function templateRequirement(dir: string): VersionReq | undefined {
  let text: string;
  try {
    text = readFileSync(rustJoin(dir, "template.toml"), "utf8");
  } catch (e) {
    throw Failure.usage(`cannot read template.toml: ${ioErrorText(e)}`);
  }
  let requirement: string | undefined;
  try {
    requirement = happyviewRequirement(text);
  } catch (e) {
    throw Failure.usage(`template.toml: ${(e as Error).message}`);
  }
  if (requirement === undefined) return undefined;
  try {
    return VersionReq.parse(requirement);
  } catch {
    throw Failure.usage(
      `template.toml's happyview requirement, ${requirement}, is not a version requirement`,
    );
  }
}

async function packerFor(ctx: Ctx, args: Args): Promise<Packer> {
  const env = (k: string) => {
    const v = process.env[k];
    return v === undefined || v === "" ? undefined : v;
  };
  const source = ReleaseSource.fromEnv(env);
  const wanted = templateRequirement(ctx.dir);
  const given = optArg(args.happyviewVersion);
  const version =
    given !== undefined
      ? packingVersion(given, wanted)
      : await latestVersion(httpClient(), source, HOST_TARGET, wanted);
  const binary = await ensureBinary(httpClient(), source, cacheRoot(), version, HOST_TARGET, (m) =>
    ctx.out.status(m),
  );
  return binaryPacker(binary, (args.plugin as string[] | undefined) ?? []);
}

export async function run(ctx: Ctx, args: Args): Promise<void> {
  const prepared = await prepareTemplate(ctx.dir, optArg(args.version), await packerFor(ctx, args));
  const track = trackFor(prepared.version, optArg(args.track));
  const session = await ctx.session();
  const registry = session.registry();
  const outcome = await executeTemplate(
    prepared,
    session.repo,
    registry,
    new TerminalUi(ctx, !!args.yes),
    track,
    !!args.dryRun,
  );
  if ("dryRun" in outcome) {
    ctx.out.status(templateSummary(prepared, track));
    ctx.out.done(toJson(outcome.dryRun), outcome.dryRun);
    return;
  }
  const out = outcome.published;
  if (out.createdProject) ctx.out.status(`Created the \`${prepared.name}\` template`);
  ctx.out.status(`Published ${out.uri}`);
  let availability: string | null = null;
  if (args.wait) {
    availability = await waitForAvailable(
      registry,
      session.repo.did(),
      prepared.name,
      prepared.version,
      DEFAULT_TIMING,
      (msg) => ctx.out.status(msg),
    );
  }
  ctx.out.done(`${prepared.name} ${prepared.version} published`, publishedJson(out, availability));
}
