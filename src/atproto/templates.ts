// admin/templates.rs: what an instance's template endpoints answer, as `hpy happyview template`
// reads it. Only the fields hpy shows or sends back are decoded.
import {
  array,
  bool,
  i64,
  optional,
  str,
  struct,
  unitEnum,
  withDefault,
} from "../core/serde-json.ts";

export const RESOLUTIONS = ["keep", "replace", "remove"] as const;
export type Resolution = (typeof RESOLUTIONS)[number];

const none = () => [];
const strs = withDefault(array(str), none);

const RESOLUTION = unitEnum("Resolution", RESOLUTIONS);

const INSTALLED = struct("InstalledSummary", {
  id: str,
  version: str,
  sha256: str,
  url: withDefault(optional(str), undefined),
  did: withDefault(optional(str), undefined),
  channel: withDefault(optional(str), undefined),
  detached: strs,
});
export type InstalledTemplate = ReturnType<typeof INSTALLED>;
export const INSTALLED_LIST = array(INSTALLED);

const FILE_CHANGE = struct("FileChange", { path: str, action: str });
export type FileChange = ReturnType<typeof FILE_CHANGE>;

const CONFLICT = struct("Conflict", {
  path: str,
  reason: str,
  other_template: withDefault(optional(str), undefined),
  choices: withDefault(array(RESOLUTION), none),
});
export type Conflict = ReturnType<typeof CONFLICT>;

const CAPABILITY = struct("CapabilityEntry", {
  name: str,
  collections: strs,
  hosts: strs,
});

const PLUGIN_PREVIEW = struct("PluginPreviewResponse", {
  version: str,
  capabilities: struct("CapabilityReport", { declared: withDefault(array(CAPABILITY), none) }),
  lexicons: withDefault(array(struct("ShippedLexicon", { id: str })), none),
  network_lexicons: withDefault(array(struct("DeclaredLexicon", { nsid: str })), none),
  preview_digest: str,
});
export type PluginPreview = ReturnType<typeof PLUGIN_PREVIEW>;

const PLUGIN_PLAN = struct("PluginPlan", {
  kind: unitEnum("RequiredKind", ["interpreter", "library"]),
  name: str,
  did: str,
  requirement: str,
  status: unitEnum("PluginStatus", ["satisfied", "install", "update"]),
  installed_version: withDefault(optional(str), undefined),
  preview: withDefault(optional(PLUGIN_PREVIEW), undefined),
});
export type PluginPlan = ReturnType<typeof PLUGIN_PLAN>;

const PROBLEM = struct("Problem", {
  path: withDefault(str, ""),
  line: withDefault(optional(i64), undefined),
  message: str,
});

export const TEMPLATE_PREVIEW = struct("TemplatePreview", {
  id: str,
  version: str,
  sha256: str,
  step: unitEnum("Step", ["install", "upgrade"]),
  installed_version: withDefault(optional(str), undefined),
  plugins: withDefault(array(PLUGIN_PLAN), none),
  files: withDefault(array(FILE_CHANGE), none),
  conflicts: withDefault(array(CONFLICT), none),
  breaking: withDefault(array(struct("BreakingChange", { nsid: str, records: i64 })), none),
  network_lexicons_added: strs,
  network_lexicons_removed: strs,
  backfill: withDefault(
    array(
      struct("BackfillChoice", {
        nsid: str,
        default: bool,
        note: withDefault(optional(str), undefined),
      }),
    ),
    none,
  ),
  build: withDefault(
    struct("Build", {
      deferred: withDefault(bool, false),
      problems: withDefault(array(PROBLEM), none),
    }),
    () => ({ deferred: false, problems: [] }),
  ),
  variables: withDefault(
    array(
      struct("VariablePlan", {
        name: str,
        description: withDefault(str, ""),
        default: withDefault(optional(str), undefined),
        required: bool,
        set: bool,
      }),
    ),
    none,
  ),
  preview_digest: str,
});
export type TemplatePreview = ReturnType<typeof TEMPLATE_PREVIEW>;

export const TEMPLATE_INSTALLED = struct("TemplateInstalled", {
  id: str,
  version: str,
  sha256: str,
  files: withDefault(array(FILE_CHANGE), none),
  installed_plugins: strs,
  unset_variables: strs,
  backfills: strs,
  warnings: withDefault(array(PROBLEM), none),
});
export type TemplateInstalled = ReturnType<typeof TEMPLATE_INSTALLED>;

export const TEMPLATE_REMOVED = struct("TemplateRemoved", {
  id: str,
  dry_run: bool,
  files: withDefault(array(FILE_CHANGE), none),
  conflicts: withDefault(array(CONFLICT), none),
  network_lexicons_removed: strs,
  removable_plugins: strs,
  variables: strs,
});
export type TemplateRemoved = ReturnType<typeof TEMPLATE_REMOVED>;

/** One plugin's consent, as `plugins.<name>` of an install takes it. */
export type PluginConsent = {
  preview_digest: string;
  accepted_capabilities: string[];
  accepted_collections: Record<string, string[]>;
  accepted_hosts: string[];
  accepted_lexicons: string[];
};

/** `POST /admin/templates`. */
export type TemplateInstall = {
  url: string;
  sha256?: string;
  preview_digest: string;
  plugins: Record<string, PluginConsent>;
  backfill: Record<string, boolean>;
  resolutions: Record<string, Resolution>;
  accept_breaking: boolean;
};

/** The body of `DELETE /admin/templates/{id}`. */
export type TemplateRemoval = {
  resolutions: Record<string, Resolution>;
  keep_files: boolean;
};

/** Everything a plugin's preview shows, accepted. */
export function consentTo(preview: PluginPreview): PluginConsent {
  const declared = preview.capabilities.declared;
  return {
    preview_digest: preview.preview_digest,
    accepted_capabilities: declared.map((c) => c.name),
    accepted_collections: Object.fromEntries(
      declared.filter((c) => c.collections.length > 0).map((c) => [c.name, c.collections]),
    ),
    accepted_hosts: [...new Set(declared.flatMap((c) => c.hosts))],
    accepted_lexicons: [
      ...preview.lexicons.map((l) => l.id),
      ...preview.network_lexicons.map((l) => l.nsid),
    ],
  };
}

/** merge.rs `Conflict::why`. */
export function conflictWhy(c: Conflict): string {
  switch (c.reason) {
    case "differs":
      return "the project has a different file here";
    case "other_template":
      return `template '${c.other_template ?? ""}' has a different file here`;
    case "changed_on_both":
      return "changed here and in the new version";
    case "changed_but_removed":
      return "changed here, and the new version removes it";
    case "removed_but_changed":
      return "removed here, and the new version changes it";
    case "changed_on_remove":
      return "changed since it was installed";
    case "lexicon_on_remove":
      return "a lexicon; its records stay either way";
    case "manual_lexicon":
      return "the instance has a dashboard lexicon with this id, which this file would answer in place of";
    case "network_lexicon":
      return "its authority publishes this lexicon here, so the template can't bundle it";
    case "manual_script":
      return "the instance has a dashboard script for this trigger, which this file would answer in place of";
    default:
      return c.reason;
  }
}
