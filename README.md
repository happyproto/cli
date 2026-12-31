# hpy

The HappyProto command line. One tool for the HappyProto ecosystem. It
publishes and manages **HappyView plugins** in the HappyProto registry, and
builds **HappyView apps** from a project directory and deploys them to a
HappyView instance. More commands for managing instances, and OAuth clients,
will be added later (see
[docs/roadmap/happyview-admin.md](docs/roadmap/happyview-admin.md)).

```sh
hpy registry login                  # sign in to the registry with your atproto account
hpy registry plugin init            # describe your plugin for the registry
hpy registry plugin publish         # publish the plugin in this directory
hpy registry plugin status          # see what the registry has picked up

hpy happyview create --name my-app  # start a HappyView app
hpy happyview dev                   # run it, from anywhere inside it
hpy happyview login --url https://api.example.com  # sign in to your instance
hpy happyview deploy                # make the instance match the project
```

## Install

**macOS, Linux (Homebrew)**

```sh
brew install happyproto/tap/hpy
```

**Debian, Ubuntu**

```sh
curl -fsSL https://happyproto.github.io/cli/gpg.key | sudo gpg --dearmor -o /usr/share/keyrings/hpy.gpg
echo "deb [signed-by=/usr/share/keyrings/hpy.gpg] https://happyproto.github.io/cli/deb stable main" | sudo tee /etc/apt/sources.list.d/hpy.list
sudo apt update && sudo apt install hpy
```

**Fedora, RHEL, CentOS**

```sh
sudo curl -fsSL https://happyproto.github.io/cli/hpy.repo -o /etc/yum.repos.d/hpy.repo
sudo dnf install hpy
```

Upgrades then come with `apt upgrade` / `dnf upgrade`. Each release's `.deb`
and `.rpm` files are also attached to its GitHub Release, for installing
without the repository.

**Anything else (Linux, macOS)**

```sh
curl -fsSL https://happyproto.github.io/cli/install.sh | sh
```

On Alpine, or another Linux without glibc 2.31 or newer, the installer picks
the musl build, which needs the C++ runtime: `apk add libstdc++` first. (hpy
up to 1.0.0-alpha.32 was a static Rust binary and needed nothing.) The
installers and `hpy update` stop and say so when it is missing, so an older
copy that updates itself is left as it was until `libstdc++` is installed. On
glibc older than 2.31 there is no build that runs: use npm, below.

That installs the newest **stable** release, of which there is none until
`1.0.0` is cut — for now use the `beta` channel's installer, below.

`hpy` lands in `/usr/local/bin`. The release's own installer downloads it and
checks its checksum as you, in a temporary directory; then the script copies
it into place. When `/usr/local/bin` isn't writable by you (or, on a new
Apple-silicon Mac, doesn't exist yet), it says why and `sudo` asks for your
password once, for that copy alone. Nothing else runs as root, and the record
`hpy update` reads is written as you. Without a terminal, sudo can't ask, so
the script stops and prints the command to run instead.

To install without sudo, choose the directory yourself. `hpy` goes in its
`bin`, which you then add to your PATH:

```sh
curl -fsSL https://happyproto.github.io/cli/install.sh | HPY_CLI_INSTALL_DIR="$HOME/.local" sh
```

Earlier versions of this script installed into `~/.cargo/bin`. If you have
that copy, the script offers to remove it once the new one is in place, and
removes that one file only on a yes. A `~/.cargo/bin/hpy` that `cargo install`
built is left alone, with a warning that it may come first on your PATH.

**Windows**

```powershell
powershell -ExecutionPolicy Bypass -c "irm https://happyproto.github.io/cli/install-beta.ps1 | iex"
```

That installs the newest **beta** release. Once `1.0.0` is cut,
`install.ps1` in its place installs the newest stable one.

**With npm**

With Node 22.20 or newer (or 24.12 or newer):

```sh
npm install -g hpy@beta
```

npm keeps that copy up to date, so `hpy update` tells you the `npm` command
to run instead of replacing it. Prefer one of the options above when you
don't otherwise need Node: they install a single prebuilt binary.

**From source**

```sh
git clone https://github.com/happyproto/cli && cd cli
npm ci && npm run build
node dist/hpy.mjs --help
```

**Prereleases**

These install the stable channel. For the `beta` or `alpha` channel (see
[Updates](#updates)):

- Homebrew: `brew install happyproto/tap/hpy-beta` (or `hpy-alpha`).
- apt: write `beta` (or `alpha`) in place of `stable` in `hpy.list`.
- dnf: download `hpy-beta.repo` (or `hpy-alpha.repo`) in place of `hpy.repo`.
- The install script: `install-beta.sh` or `install-alpha.sh` in place of
  `install.sh`, which is the whole difference:

  ```sh
  curl -fsSL https://happyproto.github.io/cli/install-beta.sh | sh
  ```

- Windows: `install-beta.ps1` or `install-alpha.ps1` in place of
  `install.ps1`:

  ```powershell
  powershell -ExecutionPolicy Bypass -c "irm https://happyproto.github.io/cli/install-beta.ps1 | iex"
  ```

After installing, `hpy update` keeps you on the channel you installed from, and
`hpy channel` moves you between them.

The Linux packages contain the glibc build, so they install on glibc
distributions (Debian, Ubuntu, Fedora and the like), on x86_64 and arm64. On
Alpine and other musl distributions, use the shell installer, which installs
the musl build (it needs `libstdc++`: `apk add libstdc++`).

## How publishing works

Your plugin lives in **your own atproto repo**, as `software.release`
records that the registry indexes:

| Record | Key | What it is |
| --- | --- | --- |
| `software.release.project` | `<name>` | The plugin as a whole. |
| `site.standard.publication` | `<name>` | Its display name, description and icon. |
| `at.happyproto.registry.project` | `<name>` | What the registry adds: plugin type, keywords, authors, security contacts. |
| `software.release.manifest` | TID | One build: the `.wasm` and its `manifest.json` (uploaded as blobs), images, license, sections and `requires`. |
| `software.release.version` | `<name>:<version>` | A version, pointing at its manifest. |
| `software.release.channel` | `<name>:<channel>` | Where `latest`, `beta` or `alpha` points. |
| `software.release.status` | TID | A lifecycle event: end of support, end of life, … |
| `site.standard.document` | TID | A version's changelog. |

`hpy` signs you in through the registry's HappyView
(`https://api.happyproto.at`). It writes through the registry's gateway
procedures, which check what you send against the indexer's rules, explain
any refusal, and then write the records to your repo for you:

| Procedure | Used by |
| --- | --- |
| `putProject` | `init`, `edit` and `publish`: the project, its publication and the registry's sidecar. |
| `publishRelease` | `publish`: the manifest, the version, the channel it moves and the changelog. |
| `promoteRelease` | `publish --promote`: a new version of an existing version's build. |
| `putStatus` | `lifecycle`: a lifecycle event, or the withdrawal of one. |

`hpy` checks the same rules locally first, so most mistakes show up before
anything leaves your machine. It then asks the registry for its verdict
before uploading a single byte. Every upload is checked against the CID the record names it by, and an image a previous
version or the project already holds isn't sent again. Once a version is
written, the registry copies its blobs and marks it `available`.

**Versions are immutable.** A published version can never be changed. If a
publish is cut off partway, run it again: the registry finishes the version
it started rather than refusing it.

**Channels** (`latest`, `beta`, `alpha`) say which version to install by
default. A publish moves one channel to the new version (`--track` picks it).
Installing from a channel, or `hpy happyview add`, resolves it to an exact
version.

**Signing in again.** The default `oauth.scope` covers the `software.release`
collections, which an older `hpy` login does not. After updating `hpy`, run
`hpy registry login` again, and export a new `HPY_CREDENTIAL` for CI with
`hpy registry login --export`.

## Quick start

From a plugin directory, meaning one with a `manifest.json`:

```sh
hpy registry login alice.bsky.social
hpy registry plugin init            # prompts; writes [project] in hpy.toml and creates the project
cargo build --release --target wasm32-unknown-unknown
hpy registry plugin publish --wait  # validates, uploads, writes the version, waits for "available"
```

Every prompt has a flag equivalent, so this also works without a terminal:

```sh
hpy registry plugin init --no-input \
  --author "Ada <ada@example.com> (https://ada.dev)" \
  --security security@example.com --keyword atproto --yes
```

## Commands

| Command | Does |
| --- | --- |
| `hpy registry login [handle]` | Signs in through your browser. `--no-browser` prints the URL instead of opening it. `--export` signs in for CI and prints a credential instead of saving it (see below). |
| `hpy registry logout` | Revokes the session and deletes stored credentials. |
| `hpy registry whoami` | Shows the account you're signed in as. |
| `hpy registry plugin init` | Writes `[project]` in `hpy.toml` and creates the project, but only if the registry doesn't have it yet (`--local-only` skips that). `--name` sets the project name; `--display-name`, `--description`, `--author`, `--security` and `--keyword` fill in the rest. |
| `hpy registry plugin show` | Shows the project as the registry has it. |
| `hpy registry plugin edit` | Edits the project: with flags (`--display-name`, `--description`, `--author`, `--security`, `--keyword`, `--remove-keyword`; `--name` picks the project) or in `$EDITOR`. `hpy.toml` follows only when its `[project]` is this project. |
| `hpy registry plugin pull` | Copies the registry's project into `[project]` in `hpy.toml`. |
| `hpy registry plugin publish` | Publishes a new version. `--track latest\|beta\|alpha` picks the channel it moves (default: `latest` for a stable version, else the prerelease's name, `beta` or `alpha`); `--promote <from>` republishes an existing version's build as `--version` instead of building; `--dry-run` prints what would be published; `--wait` polls until the version is available; `--version` overrides the version; `--wasm` points at the module. |
| `hpy registry plugin status [version]` | Lists versions from your repo and from the registry, with each one's availability and lifecycle state. |
| `hpy registry plugin lifecycle <version> <event>` | Records a lifecycle event for a version: `endOfDevelopment`, `endOfSupport`, `supersededBy` (with `--superseded-by <version>`), `endOfDistribution` or `endOfLife`, with an optional `--kind` and `--reason`. `--project <event>` records it for the whole project. `--withdraw <status at-uri>` withdraws one recorded in error. A version at `endOfDistribution` or `endOfLife` is no longer offered for install. |
| `hpy registry template publish` | Publishes a new version of the template in the current directory (see [Publishing a template](#publishing-a-template)). `--track`, `--dry-run`, `--wait` and `--yes` work as they do for a plugin; `--version` must match `template.toml`; `--happyview-version` picks the HappyView that packs it (by default the newest release within `template.toml`'s `happyview` requirement, and never one outside it); `--plugin <dir>` names a plugin directory its scripts need to build. |
| `hpy update` | Updates `hpy` to the newest release on your channel (see [Updates](#updates)). |
| `hpy channel [stable\|beta\|alpha]` | Shows your release channel, or switches to another. `--yes` skips the confirmation. |

Global flags: `--json` (machine-readable output on stdout), `--no-input`
(never prompt), and `-C <dir>`.

Exit codes: `0` ok, `1` runtime or remote failure, `2` usage or validation
error, `3` not logged in.

## HappyView projects

A HappyView app can be a directory: lexicons and scripts under `src/`,
configuration in `happyview.toml`, exact plugin versions in `happyview.lock`.

HappyView has no Windows build, so on Windows `dev`, `check`, `test` and
`types`, which run HappyView itself, refuse to start; run them under WSL. The
other commands, `deploy` among them, work on Windows.

| Command | Does |
| --- | --- |
| `hpy happyview create --name <dir>` | Scaffolds a project: `happyview.toml`, `.gitignore`, `.env.example`, and one query lexicon with its handler. Prompts for the superadmin (default: the account `hpy registry login` holds), interpreters (TypeScript preselected, or Lua when the registry has no TypeScript), libraries and app name; `--superadmin`, `--interpreter`, `--library`, `--app-name` and `--happyview-version` answer them without a terminal, and `--project <at-uri>` picks between projects that answer to one name. Each plugin follows its project's `latest` channel, or the only channel it has. Writes the lock but downloads nothing. |
| `hpy happyview dev` | Runs the project with its pinned HappyView, in the foreground. |
| `hpy happyview add <plugin>` | Adds interpreters or libraries to `happyview.toml` and the lock, keeping the file's comments and order. Each follows a channel (`--channel`, default `latest`) or is pinned to `--version`; `--project <at-uri>` picks between projects that answer to one name. Adding a plugin again moves it to its channel's current version. With no plugin (or as `install`), brings the lock up to date and downloads it. |
| `hpy happyview scaffold [nsid…]` | Writes a starter handler beside each query or procedure lexicon under `src/` that has none, or only beside the ones named (any other NSID is refused). It has the lexicon's basename and the language of the first `[interpreters]` entry (TypeScript, JavaScript, or Lua). A query's handler answers `?uri=` with `db.get` and otherwise lists its collection through `happyview.db`; a procedure's creates a record with `happyview.record`. The collection is written into the file: `--collection <nsid>` names it for every handler the run writes; otherwise `hpy` asks, offering the project's record lexicons, and without a terminal writes the placeholder `COLLECTION` under a TODO comment and warns. An existing handler, in any language, is never replaced. If `happyview.toml` lacks a library a new handler calls, `hpy` offers to add it as `hpy happyview add` would, or without a terminal prints the command. |
| `hpy happyview check` | Builds the project without serving it; non-zero on any error. What CI runs. First warns of each query or procedure lexicon with no handler, naming the `scaffold` command that writes one; the warnings leave the exit code alone. |
| `hpy happyview test [--watch] [filter]` | Runs the project's tests. Needs a HappyView that has `happyview test`, which no release has yet; until one does, HappyView refuses it as an unknown command. |
| `hpy happyview login --url <instance> [handle]` | Signs in to an instance through your browser, as you do for the registry, so you can deploy to it. The handle defaults to the account `hpy registry login` holds; `--no-browser` prints the URL instead of opening it. For CI, `--key-stdin` signs in with an API key instead (see [Deploying from CI](#deploying-from-ci)). |
| `hpy happyview logout [--url <instance>]` | Signs out of the instance. |
| `hpy happyview whoami` | Lists the instances you're signed in to, and as whom. |
| `hpy happyview deploy [--url <instance>]` | Makes the instance match the project: its plugins from `happyview.lock`, then its lexicons, scripts and modules (see [Deploying](#deploying)). `--dry-run` shows the changes without making them; `--yes` skips the confirmation. |
| `hpy happyview env push [key…] [--url <instance>]` | Sends keys from the project's `.env` (or `--env-file <path>`) to the instance's script variables, which scripts read as `ctx.env`: every key, or only the ones named, each of which must be in the file. Before each key it asks `send KEY (new)?` or `send KEY (replaces existing)?`, defaulting to no; `--yes` sends them all without asking, and without a terminal it sends nothing unless given `--yes`. `--dry-run` lists each key as new or replacing an existing one; the instance shows values masked, so it can't say whether a value would change. Values are never shown, in the questions, the output, `--json` or an error. Keys come only from the file, never from your shell's environment, and a line HappyView can't read is refused by its line number. Exits non-zero if any key failed to send. |
| `hpy happyview pull [--url <instance>] [dir]` | Builds a project from what an instance serves now: its lexicons (a network lexicon goes in `[network_lexicons]`), scripts in their layout places, the interpreter modules scripts import (from a HappyView that serves `GET /admin/scripts/modules`; an older one gets a warning, and they have to be copied in by hand), plugins as `[interpreters]` and `[libraries]` with the lock resolved as `add` does, app name, superadmin and labelers. Only lexicon settings that differ from the defaults are written. Reads a v3 instance with your `hpy happyview login` sign-in. `--legacy` reads a v2 instance instead, with an API key from `HAPPYVIEW_API_KEY` (or `--api-key-env NAME`, else a hidden prompt) that has `lexicons:read`, `scripts:read`, `script-variables:read`, `plugins:read`, `labelers:read`, `users:read` and `settings:manage`; revoke it afterwards. It rewrites each script through the pinned HappyView's `happyview-codemod` and lists any it marked for a hand edit. A v2 plugin the official publisher has no registry project for is left out with a warning. Never pulls script variable values (their keys go to `.env.example`) or plugin secrets (it lists the ones to set). Refuses a directory that already has `happyview.toml`; `--diff` prints how the instance differs from it instead, and `--dry-run` prints what it would write. Ends by running `hpy happyview check`: the project is written either way, but a failed check makes the exit non-zero. |
| `hpy happyview types` | Writes editor types for the project into `.happyview/types/`, one directory per interpreter, so your editor's language server can check handlers against their lexicons, `ctx` and the installed libraries. Needs a HappyView that has `happyview types`. |

### Editor types

`hpy happyview dev` keeps `.happyview/types/` current as you work: HappyView
rewrites it after every build that changes what a script can see.
`hpy happyview types` writes it once, which is what to run before opening an
editor without the dev server, or in CI.

`dev`, `types` and `create` also write the settings file that points a
language server at those types, when the project does not have one yet:
`tsconfig.json` for TypeScript, `jsconfig.json` for JavaScript alone, and
`.luarc.json` for Lua (LuaLS). A file you already have is never changed; `hpy`
says what to add to it instead. The starter handler `create` writes already
names its types.

The `tsconfig.json` and `jsconfig.json` `hpy` writes map `@/*` to `src/*`, so
`import { shout } from "@/lib/format"` imports `src/lib/format.ts`. HappyView
resolves the same alias when the project has neither file.

`hv` is short for `happyview`. `dev`, `check`, `test` and `types` take `--locked`,
which fails instead of updating a lock that no longer matches
`happyview.toml`; use it in CI. They exit with HappyView's own exit code.

Each plugin in `happyview.toml` names its project by its publisher's DID and
its name, and follows a channel or is pinned to one version:

```toml
[interpreters]
typescript = { did = "did:plc:mo7vq4jbioxwafy5zkcc3eux", name = "happyview-typescript", channel = "latest" }

[libraries]
"happyview.db" = { did = "did:plc:mo7vq4jbioxwafy5zkcc3eux", name = "happyview-db", version = "1.2.0" }
```

A channel is resolved when the lock is written. The lock records the channel
it followed (`channel = "latest"`, left out for a pinned version) and keeps
that version until you `add` the plugin again, so `check` and `dev` stay
reproducible as the channel moves on; changing an entry's channel or version
in `happyview.toml` makes the lock out of date. A channel pointing at a
version its publisher has ended distribution of is refused. A pinned version
is used even then, with a warning, since pinning it was your call. A plain
version string (`typescript = "^1"`), from before the `software.release` registry, is
refused with the table form to use instead, and so is a `happyview.lock` from
then: delete it and run `hpy happyview check`.

A library a plugin requires is resolved to the highest installable version in
the range it asks for. Such a range never matches a prerelease unless it names
one, such as `"^0.1.0-alpha.3"`.

HappyView binaries are cached at `~/.cache/hpy/happyview/<version>/`
(`HPY_CACHE_DIR` moves the cache) and checked against the `.sha256`
published with each release. Plugins come from the registry into
`~/.cache/hpy/plugins/<id>/<version>/`. Their module and `manifest.json` are
checked against the blob CIDs in `happyview.lock`, and a registry whose
version no longer matches the manifest record the lock names is refused.
`dev`, `check` and `test` link them into the project's `.happyview/plugins/`
(on Windows they copy them), which `hpy` owns: anything else placed there is
removed.

### A local network

`hpy happyview dev --network local` runs the project against a private
atproto network on this computer instead of the real one, so test writes
never reach your real PDS or anyone's Jetstream. It needs Docker (with
Compose v2) and Deno 2.8 or later, on macOS or Linux.

The network is [Atmosphere in a Box](https://tangled.org/kandake.africa/atmosphereinabox)
v0.7.1 with its `full-stack` preset: a PLC directory, a PDS, a relay and
Jetstream, with private DNS and TLS. `hpy` downloads it once per project into
its data directory (`~/.local/share/hpy/networks/`, or `HPY_DATA_DIR`) and runs
HappyView inside it at `https://happyview.atmosbox.internal`, with your project
directory mounted, so saving a file works as it does natively. Sign in as
`user1.pds1.atmosbox.test`, which is the superadmin; `dev` prints its
password when it starts in a terminal.

The first run walks you through two things `hpy` never does for you: adding
the sandbox's hostnames to `/etc/hosts`, and trusting its certificate
authority in your browser or OS. Later runs check both and reuse the
network's accounts and records. Ctrl-C stops the network and keeps its data;
`--reset` discards it (with confirmation, or `--yes`). The local network keeps
its own database in `.happyview/local-network/`, apart from the one `dev` uses
against the real network.

Only one local network can run at a time, since its browser relay holds
`127.0.0.1:443`.

Each project's network gets a `/24` under `172.30.0.0/16`, chosen from the
project's path. If that range is already in use on your computer, by a VPN or
another Docker network, `dev` refuses to start and names what holds it. Pick
another range with `--subnet`, such as `--subnet 10.40.0.0/24`. It must be a
private IPv4 network, from `/16` to `/28`. The network keeps that range, even
through `--reset`, until you give another. A network that already exists can
move only by being recreated, so use `--reset --subnet <CIDR>` for that.

### Deploying

`hpy happyview deploy` makes an instance match the project. Sign in to the
instance first, through your browser:

```sh
hpy happyview login --url https://api.example.com
```

Your account must be one of the instance's admins; on HappyProto, the account
that created the instance is. The sign-in asks your PDS for HappyView's
instance-management permissions (`include:dev.happyview.adminFull`), so your
PDS must support atproto permission sets. A deploy can install plugins and replace the
project, and nothing else in the instance's dashboard.

A deploy shows everything it would change and asks before changing anything.
Then, in this order:

1. **Plugins.** Each plugin `happyview.lock` pins is installed at exactly its
   locked version, after the plugins it depends on. One the instance doesn't
   have is installed, one at another version is moved to the locked one, and
   one installed under the same name from a URL or another publisher is
   replaced. One the lock doesn't list is kept, unless you pass
   `--prune-plugins`.

   The plan lists the capabilities each plugin would be granted, and for one
   being moved or replaced which of them the installed version did not have.
   Confirming the deploy accepts them: HappyView grants a plugin only the
   capabilities an install explicitly accepts, so `hpy` sends the set
   `happyview.lock` records for that exact version. The lock pins the manifest
   those came from, so what you review in the lock is what is accepted, and a
   version whose manifest gained a capability after the lock was written is
   refused by the instance rather than installed quietly. A lock written by an
   hpy from before a deploy accepted them is refused with the plugins named;
   `hpy happyview check` rewrites it, without moving any version it pins, and
   `--locked` says the same rather than reporting a mismatch against
   `happyview.toml` that isn't there.
2. **The project.** `happyview.toml`, everything under `src/` and the builds of
   its `[modules]` (built first, as `hpy happyview build` does) go to the
   instance in one piece. The instance checks the project with the same rules
   `hpy happyview check` uses and switches to it all at once, or refuses it and
   keeps the one it had. Lexicons and scripts you add in the dashboard are
   kept; where the project defines the same one, the project's is used.

The lock must match `happyview.toml`, so a deploy installs what you tested;
run `hpy happyview add` to bring it up to date. A deploy stops at the first
change the instance refuses and says which changes it already made. If someone
else deploys between your preview and your deploy, yours is refused rather
than overwriting theirs; run it again.

A record lexicon is backfilled from the whole network only when
`happyview.toml` asks for it with `[lexicons."<nsid>"] backfill = true`, and
only the first time it is deployed. The preview lists every backfill a deploy
would start.

On a hosted instance, a deploy applies `[lexicons]`, `[scripts]`, `[modules]`,
`[network_lexicons]` and `[labels]` from `happyview.toml`. `[instance]`,
`[dev]`, `[jetstream]` and the HappyView version stay as the instance has
them; the preview warns when the project sets them.

With `--url` you choose the instance when you're signed in to several.

Your sign-ins are kept like your registry login: each one's key in the OS
keychain, under the service `hpy`, and the rest in `instances.json` in the
config directory, readable only by you. The instance keeps the session alive;
after about two weeks without one it asks you to sign in again.

#### Deploying from CI

CI has no browser, so it uses an API key. Create one in the instance's
dashboard with the `project:deploy`, `plugins:read` and `plugins:create`
permissions (and `plugins:delete` for `--prune-plugins`), store it as a
secret, and set `HPY_HV_URL` and `HPY_HV_API_KEY` for the deploy. To keep a
key on a machine instead, pipe it to `hpy happyview login --url <instance>
--key-stdin`.

## `hpy.toml`

This file sits next to `manifest.json`. `manifest.json` stays the file
HappyView's loader reads, and `hpy` takes the plugin's type, version,
capabilities and allowed hosts from it. `hpy.toml` holds what the registry
needs on top of that: `[project]` describes the plugin as a whole, and
`[release]` what every version carries.

`publish` creates the project from `[project]` when the registry doesn't
have it, and updates it when `[project]` has changed. `edit` changes it
directly, and `pull` copies it back into the file.

```toml
[project]
name = "happyview-atproto"          # default: manifest id
display_name = "Atproto"            # default: manifest name
description = "AT Protocol service resolution, blob download, labels, signing."
icon = { path = "assets/icon.png" }
keywords = ["atproto", "library"]
authors = [{ name = "Ada", url = "https://ada.dev", email = "ada@example.com" }]
security = [{ email = "security@example.com" }]

[release]
license = "MIT"
changelog = "CHANGELOG.md"          # this version's entry becomes its changelog

[release.sections]                  # Markdown file paths, or { text = "…" }
description = "README.md"
installation = { text = "Add it with `hpy happyview add happyview.atproto`." }

[release.requires]
"env:happyview" = ">=3.0.0"
# "at://did:plc:…/software.release.project/happyview-http" = "^0.1"

[release.artifacts]
banner = { path = "assets/banner.png" }
screenshots = [{ path = "assets/shot1.png", alt = "…" }]

[build]
command = "cargo build --release --target wasm32-unknown-unknown -p happyview-atproto"
wasm = "../../target/wasm32-unknown-unknown/release/happyview_atproto.wasm"
```

An `hpy.toml` written by an older `hpy`, with a `[profile]` table, is refused
until its fields move to `[project]` and `[release]`.

If `[build] wasm` and `--wasm` are both absent, `hpy` uses the manifest's
`wasm_file`. Failing that, it looks for `<cargo target dir>/wasm32-*/release/<crate>.wasm`,
which also works in a workspace with a shared `target/`. If it finds more than
one candidate, it lists them and asks you to choose with `--wasm`.

## Publishing a template

`hpy registry template publish` runs HappyView's `happyview template pack` on
the directory. HappyView checks and builds the template (with the plugin
directories you pass as `--plugin`), writes its tar.gz, and lists what it holds:
its lexicons, network lexicons, scripts, variables, client scopes and plugin
requirements. That list is what the release says about the template, so it is
always what HappyView itself reads. The id, version, license and HappyView
requirement come from `template.toml`.

An `hpy.toml` beside `template.toml` holds what the registry needs on top of
that. HappyView leaves it out of the package. Its `[project]` takes the same
fields as a plugin's (`name` must be the template's id, if given), plus `kind`:

```toml
[project]
display_name = "Bookmarks"          # default: template.toml name
description = "Save and list links."
kind = "social"                     # publishing, events, feeds, releases, social, …
keywords = ["bookmarks"]
authors = [{ name = "Ada" }]
security = [{ email = "security@example.com" }]

[release]
changelog = "CHANGELOG.md"

[release.sections]                  # default description: README.md
installation = { text = "Install it from Integrations > Templates." }

[release.artifacts]
screenshots = [{ path = "assets/shot1.png", alt = "…" }]
```

`[release] license`, `[release.requires]` and a banner are refused, since
`template.toml` already says the first two and a template has no banner.

Signing in for templates needs the `repo:at.happyproto.registry.template` and
`blob:application/gzip` scopes, which the default scope includes. A session
created before them can't publish a template: sign in again (or export a new CI
credential).

## Publishing from CI

CI can't open a browser, so you sign in once for it:

```sh
hpy registry login --export      # prints a credential; store it as a secret, e.g. HPY_CREDENTIAL
```

In CI, `HPY_CREDENTIAL` takes the place of a login:

```sh
HPY_CREDENTIAL=${{ secrets.HPY_CREDENTIAL }} \
  hpy registry plugin publish --no-input --yes --no-build --wasm path/to/plugin.wasm
```

The credential acts as you, so treat it like a password. It is a session of
its own: revoking it doesn't sign you out anywhere else, and signing out
locally doesn't break CI. Revoke it with `HPY_CREDENTIAL=… hpy registry logout`, or
from the HappyView dashboard.

On GitHub Actions, [`happyproto/actions/plugin-publish`](https://github.com/happyproto/actions)
installs `hpy` and does the above in one step:

```yaml
- uses: happyproto/actions/plugin-publish@v1
  with:
    version: 1.2.0
    credential: ${{ secrets.HPY_CREDENTIAL }}
    hpy-channel: beta    # until hpy 1.0.0 is out
```

## Updates

Every release is on one channel:

| Channel | Versions | Cut from |
| --- | --- | --- |
| `stable` | `1.2.0` | `main` |
| `beta` | `1.3.0-beta.1` | `beta` |
| `alpha` | `1.3.0-alpha.4` | `alpha` |

Channels are strict: `hpy` only ever offers the newest release on the channel
you follow, never a newer one from another channel. Until you choose one with
`hpy channel`, you follow the channel your installed version came from.

`hpy channel alpha` (or `beta`, or `stable`, which `main` also names) switches
channel and installs that channel's newest release. It asks first when the
channel is a prerelease channel, which can be unstable, or when its newest
release is older than the one you have. Without a terminal, pass `--yes`.

`hpy update` updates to the newest release on your channel now. Otherwise, on
the first command of each day (UTC), `hpy` checks GitHub for one. The check
runs alongside the command and never delays it by more than about two
seconds.

- **Installed with the install script, with cargo, or by hand:** `hpy`
  downloads the release's own binary and puts it where this one is, and
  `hpy channel` does the same for the channel you switch to. When that
  directory isn't writable by you, as `/usr/local/bin` usually isn't, `hpy`
  downloads the release as you and asks `sudo` to copy it over this one,
  which prompts for your password; without a terminal it prints that command
  and leaves `hpy` as it is. The daily check never asks for sudo: it tells you
  to run `hpy update`. After replacing a
  copy `cargo install` built, cargo still records the version it compiled, so
  installing hpy with cargo again rebuilds from source over it.
- **Installed with npm:** npm owns that copy, so `hpy` prints the command to
  run instead, e.g. `npm i -g hpy@beta`.
- **Installed with Homebrew, apt or dnf:** those track the files they own, and
  their next upgrade would revert a binary swapped underneath them, so `hpy`
  prints the command to run instead, e.g. `brew upgrade hpy`. Each channel has
  its own Homebrew formula (`hpy`, `hpy-beta`, `hpy-alpha`) and its own apt
  suite and yum repository.

The daily check is skipped in CI, when there's no terminal, and when
`HPY_NO_UPDATE_CHECK=1` is set.

## Configuration

`~/.config/hpy/config.toml` (`$XDG_CONFIG_HOME/hpy` if that's set,
`%APPDATA%\hpy` on Windows). Precedence: flag > environment > file > default.

| Key | Environment | Default |
| --- | --- | --- |
| `registry.url` | `HPY_REGISTRY_URL` | `https://api.happyproto.at` |
| `registry.client_key` | `HPY_CLIENT_KEY` | `hpy`'s API client on `api.happyproto.at` |
| `oauth.client_id` | `HPY_OAUTH_CLIENT_ID` | `https://happyproto.at/oauth/hpy/client-metadata.json` |
| `oauth.scope` | `HPY_OAUTH_SCOPE` | `atproto repo:software.release.project repo:software.release.manifest repo:software.release.version repo:software.release.channel repo:software.release.status repo:at.happyproto.registry.project repo:at.happyproto.registry.template repo:site.standard.publication repo:site.standard.document blob:application/wasm blob:application/json blob:application/gzip blob:image/*` |
| `oauth.redirect` | `HPY_OAUTH_REDIRECT` | `https://happyproto.at/oauth/hpy/callback` (the relay); or `loopback` |
| `oauth.client_auth` | `HPY_OAUTH_CLIENT_AUTH` | `assertion` (confidential, signed by HappyView); or `none` (public) |
| `credentials.store` | `HPY_CREDENTIAL_STORE` | `auto` (the OS keychain, falling back to the file); also `keychain` or `file` |

These are read from the environment only:

| Environment | Default |
| --- | --- |
| `HPY_CACHE_DIR` | `~/.cache/hpy` (`%LOCALAPPDATA%\hpy` on Windows): HappyView binaries and plugins |
| `HPY_HAPPYVIEW_REPO` | `gamesgamesgamesgamesgames/happyview`: the GitHub repository HappyView releases come from |
| `HPY_GITHUB_API` | `https://api.github.com`: where `create` looks for the newest HappyView release |
| `HPY_HV_URL` | None: the instance `hpy happyview deploy` acts on, when `--url` isn't given |
| `HPY_HV_API_KEY` | None: the instance's API key, used instead of a saved sign-in (for CI) |
| `HPY_HAPPYVIEW_DOWNLOAD` | `https://github.com/<HPY_HAPPYVIEW_REPO>/releases/download`: where binaries and their `.sha256` are downloaded from |

### Signing in: how the browser gets back to `hpy`

`hpy` signs in to your PDS as a *confidential* OAuth client, which the PDS
trusts with a long session (up to two years, versus two weeks for a public
client). HappyView signs the client assertion that proves it.

A confidential client must use an `https` redirect. So the PDS sends your
browser to `https://happyproto.at/oauth/hpy/callback`, a static page
(served by the `happyproto.at` site: `src/pages/oauth/hpy/callback.astro`, with its logic in `src/lib/hpy-relay.ts`). That page forwards the response to `hpy`
listening on `127.0.0.1`, at the port carried in the OAuth `state`. The page
never sees anything usable on its own: the code needs the PKCE verifier and
signing key that only the waiting `hpy` holds.

`hpy happyview login` signs in to an instance as a public client
(`https://happyproto.at/oauth/hpy-cli/client-metadata.json`), and comes back
through the same page. It could use a loopback redirect, but some PDSes accept
one only on the port it was registered with, and `hpy` listens on a different
port each time.

To run against an OAuth client of your own that is registered as a public
native app instead, set `HPY_OAUTH_REDIRECT=loopback` and
`HPY_OAUTH_CLIENT_AUTH=none`.

### Where your login is kept

Signing in gives `hpy` a signing key (a DPoP key) that the registry's
HappyView recognises you by; HappyView holds and refreshes your PDS session
itself. That key is the secret part:

- **The key** goes in the OS keychain: macOS Keychain, Windows Credential
  Manager, or the Secret Service (GNOME Keyring, KWallet) on Linux. It is
  stored under the service `hpy`.
- **Everything else** goes in `credentials.json` in the config directory,
  readable only by you. That's your DID, your handle, your PDS, and an access
  token that is useless without the key.

If there is no usable keychain, as on a headless server or in a container,
the key goes in `credentials.json` too, and `hpy registry login` tells you so. Set
`HPY_CREDENTIAL_STORE=keychain` to make that an error instead, or `file` to
skip the keychain entirely.

With the npm package on macOS, the program that creates the keychain item is
`node` itself, so the item trusts Node: any Node script you run can read the
key without a prompt, and a Node upgrade makes Keychain ask again. The
installed binaries don't share this, since each is its own program. If that
matters to you, use a binary install, or `HPY_CREDENTIAL_STORE=file`.

On macOS, after `hpy` updates itself, Keychain may ask once whether the new
`hpy` may use its key. Choose **Always Allow**. The macOS binaries are
signed ad hoc (`codesign --sign -`, which Apple silicon requires to run them at
all), not with a Developer ID, so macOS sees each update as a new app. The
install script and Homebrew download them with `curl`, which sets no
quarantine flag, so Gatekeeper doesn't stop them; a copy downloaded with a
browser would need `xattr -d com.apple.quarantine hpy` first.

## Development

hpy is TypeScript. It is developed and tested on Node, and ships two ways:
as the npm package `hpy`, and as single-file binaries compiled
with [Bun](https://bun.sh) for the install script, Homebrew, apt and dnf.

```sh
npm ci
npm run check        # biome, tsc, the build and vitest; what CI runs
npm run build        # dist/hpy.mjs, the npm package's bundle
node dist/hpy.mjs --help
npm run build:bun    # a Bun-compiled binary for this machine, in dist/bun
```

| Directory | Responsibility |
| --- | --- |
| `src/plugin` | No network: reads `manifest.json` and `hpy.toml`, validates against the registry's rules, computes blob CIDs, builds what the gateway is sent. |
| `src/atproto` | Signing in through HappyView: DPoP keys, PKCE, atproto OAuth with HappyView-signed client assertions, identity resolution. Also the credential and keychain storage, the `Repo` (reads from your PDS, writes through HappyView), and the `Registry` (queries and publish procedures). |
| `src/project` | HappyView app projects: `happyview.toml`, the lockfile, scaffolding, script modules, the HappyView binary, and the local network. |
| `src/commands`, `src/cli.ts`, `src/main.ts` | The `hpy` command tree, prompts and output. |
| `src/core` | Shared pieces, including ports of the Rust crates whose exact output hpy's messages and files depend on: serde_json, toml and toml_edit, semver, imagesize. |

hpy was written in Rust up to 1.0.0-alpha.32. The TypeScript port keeps its
output byte for byte: `test/parity` runs every case in `test/parity/cases.txt`
through both the last Rust build and this one and compares exit codes,
stdout, stderr, the files written and the requests sent. CI builds the Rust
reference from the last `alpha` commit that has the crates.

```sh
RUST_HPY=/path/to/rust/hpy node test/parity/run.mjs --strict-stderr [--offline] [filter]
```

`test/LEDGER.md` maps each of the Rust tests to the TypeScript test that
carries its name.

### Manual verification

The automated tests use in-memory fakes for the PDS and the registry. Before
a release, run through the real flow once, using a scratch project name:

1. `hpy registry login <handle>` with a bsky.social account: the browser opens, you
   approve, and `whoami` shows you with "key in the OS keychain". Keychain
   Access (or your OS's equivalent) shows an `hpy` item. Repeat with an account
   on a self-hosted PDS.
2. `hpy registry login --export`, then
   `HPY_CREDENTIAL=<it> hpy registry whoami` shows "from HPY_CREDENTIAL".
3. In a scratch plugin directory: `hpy registry plugin init`, then `hpy registry plugin show`.
4. `hpy registry plugin edit --keyword test`, then `hpy registry plugin show`.
5. `hpy registry plugin publish --dry-run`, then `hpy registry plugin publish --wait`.
6. `hpy registry plugin status` shows the version as `available`.
7. `hpy registry plugin lifecycle <version> endOfDistribution`, then `status`
   shows it `unavailable` and not installable; `lifecycle --withdraw <its uri>`
   undoes it.
8. `hpy registry logout`: the keychain item is gone, and `whoami` exits with code 3.
   `HPY_CREDENTIAL=<it> hpy registry logout` revokes the exported session.

### Releasing

Versions come from the commit history. This works the same way as HappyView.
On every push to `main` (stable), `beta` or `alpha` (prereleases), once the
tests pass, CI runs [semantic-release](https://semantic-release.gitbook.io).
It reads the [Conventional Commits](https://www.conventionalcommits.org) since
the last release:

- `fix:` makes a patch release.
- `feat:` makes a minor release.
- `feat!:` or a `BREAKING CHANGE:` footer makes a major release.
- Anything else makes no release.

semantic-release then sets the version in `package.json` and
`package-lock.json`, updates `CHANGELOG.md`, commits and tags `vX.Y.Z`, and
dispatches `release.yml`.

[dist](https://opensource.axo.dev/cargo-dist/) then compiles hpy with Bun for
every platform on GitHub-hosted runners (free, since this repository is public), creates the GitHub Release and updates the
Homebrew formula. After that, `publish-linux-packages.yml` builds the
`.deb`/`.rpm` packages, attaches them to the release, and publishes them to the
apt/yum repository on the `gh-pages` branch, and `publish-npm.yml` publishes
the npm package under its channel's dist-tag (`latest`, `beta` or `alpha`). Every release goes to its own
channel only: the `hpy`, `hpy-beta` or `hpy-alpha` formula, and the `stable`,
`beta` or `alpha` apt suite and yum repository (`packaging/channel.sh` decides
which). A prerelease no channel ships, such as `-rc.1`, gets packages attached
to its release and is published nowhere else.

`release.yml` is dist's generated workflow with one hand-added step:
`packaging/patch-installer.sh` adds the musl runtime check (libstdc++, glibc
2.31) to dist's shell installer before it is uploaded. `dist-workspace.toml`
pins dist and sets `allow-dirty = ["ci"]` so dist leaves the workflow alone.
After a dist upgrade, regenerate the workflow (`dist generate`), add that step
back, and run `packaging/test-musl-guard.sh` (CI's `packaging` job does): the
patch script fails if dist's installer template no longer has its anchors.

Never edit the version by hand. If `main` is ever protected, add a
`RELEASE_TOKEN` secret: a token that can push to it.

Repository setup:

- **Homebrew:** `publish-homebrew.yml` pushes the formula to
  `happyproto/homebrew-tap` as the `happyproto-infra-bump` GitHub App, using a
  short-lived token it mints each release. The app must be installed on the
  tap with Contents: read and write. This repository needs the
  `INFRA_APP_CLIENT_ID` variable and the `INFRA_APP_PRIVATE_KEY` secret, the
  same pair `happyproto/provisioner` uses.
- **npm:** `publish-npm.yml` publishes with npm trusted publishing, so there
  is no token secret. Set it up once on npmjs.com: the `hpy` package's
  settings, Trusted publisher, GitHub Actions, repository `happyproto/cli`,
  with both `release.yml` (the workflow that runs) and `publish-npm.yml` (the
  reusable one it calls) registered. If a publish fails with `E404`, the
  trusted publisher didn't match: check it, then re-run the failed job; a
  re-run skips a version npm already has.
- **Package signing key:** this is done. The key "HappyProto Packages
  <packages@happyproto.at>" has fingerprint
  `63B93CEDA23E09CFC42AE8A18B83C3B38ACAB74C`, and its public half is
  `packaging/hpy-packages.asc`. It is stored in the `LINUX_PACKAGES_GPG_KEY`
  and `LINUX_PACKAGES_GPG_PASSPHRASE` secrets. Keep an offline backup:
  replacing the key means every user re-imports `gpg.key`.
- **GitHub Pages:** after the first release (of any channel) creates the
  `gh-pages` branch, enable Pages for it (Settings → Pages → Deploy from a
  branch → `gh-pages` / root). To serve it from your own domain, set the custom domain there, set
  the repository variable `LINUX_PACKAGES_URL` (e.g. `https://pkg.happyproto.at`),
  and update the URLs in the Install section.

To re-publish packages for an existing release, run the *Publish Linux
packages* workflow by hand with its tag.

`packaging/test-repo.sh` tests the whole Linux path in Docker: it builds a
`hpy` with Bun, packages and publishes it to a local repository with a
throwaway key, installs it with `apt` on Debian and `dnf` on Fedora, then
publishes an alpha and a newer stable version and checks both upgrade within
their channel, then switches both to the alpha channel with the commands
`hpy channel` prints.
