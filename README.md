# Luna Raly Launcher

A portable, open-source launcher for **Minecraft: Java Edition** on Windows, built with Electron.
便携式开源 Minecraft Java 版启动器（Windows / Electron）。

![Luna Raly Launcher](screenshot.png)

## What it does

- **Install game versions** from the official version manifest (`piston-meta.mojang.com`), with an
  optional BMCLAPI mirror for faster downloads in mainland China. Libraries, natives and roughly
  3,600 asset objects are verified and fetched in parallel.
- **Launch the game** with a bundled Java runtime — no system-wide Java installation required.
  Memory, JVM arguments, window size and game arguments are configurable per instance.
- **Mod loaders**: install **Forge**, **Fabric** or **NeoForge** on top of any vanilla version in one click.
  NeoForge builds are matched to game versions by prefix (47.x → 1.20.1, 20.4.x → 1.20.4, 21.1.x → 1.21.1, …);
  note that `maven.neoforged.net` is unreachable from some networks (DNS pollution) — configure a
  proxy in Settings → 网络 in that case.
  Fabric is resolved purely from `meta.fabricmc.net` profile JSON; Forge runs the official installer
  headless (`--installClient`) and then places the patched client jar into the version slot the
  launcher expects. Both result in a normal version entry that can be launched or removed on its own.
- **Pack import**: four formats are recognised automatically — **Modrinth** `.mrpack`, **CurseForge**
  manifests, **Prism/MultiMC** exports, and plain zips that simply contain `mods/` + `config/`
  (the "someone sent me a pack" case). The first three create their own instance; a plain zip has no
  version information, so its contents are merged into the currently selected instance.
  CurseForge packages that contain only a manifest are rejected with an explanation: without an API
  key there is no way to fetch the referenced mods.
- **Modrinth modpacks**: import a `.mrpack` in one step. The launcher resolves the declared loader
  version, installs it if missing, downloads every file listed in `modrinth.index.json` (verifying
  SHA-1), and unpacks `overrides/` and `client-overrides/` (`server-overrides/` is skipped). The pack
  becomes its own instance by inheriting from the loader version, so two packs sharing a loader never
  pollute each other.
- **Content management**: a dedicated page per instance for **mods, resource packs, shader packs and
  datapacks**. Metadata (name, version, author) is read from inside the archive — `fabric.mod.json`,
  `quilt.mod.json`, `META-INF/mods.toml` / `neoforge.mods.toml`, legacy `mcmod.info`, `pack.mcmeta` —
  falling back to the file name. Disabling renames to `.disabled` instead of deleting, files can be
  installed via the file picker or by dragging them onto the list, and datapacks are scoped per world.
- **Shader support in one click**: the shader tab detects whether the instance can run shaders and
  offers to install **Iris** (Fabric) or **Oculus** (Forge) from Modrinth, resolving required
  dependencies automatically — Iris pulls Sodium, so nothing is hard-coded.
- **Multi-instance launching**: run several game instances at once — each gets its own process,
  log file and runtime timer. Starting a second one asks for confirmation and adds up the configured
  memory of everything that would be running, warning when it exceeds 85% of physical RAM.
- **Instance management**: rename an instance (version directory, JSON, and every child that inherits
  from it are updated together) or duplicate one — the copy is a new version that inherits the
  original, so mods and config are duplicated but the client jar is not.
- **Isolated instances**: each version gets its own `mods` / `saves` / `config` folder, so mods never
  leak between versions.
- **Live log view** that parses the log4j event stream emitted by `client-1.12.xml`
  (`<LegacyXMLLayout/>`), mapping WARN / ERROR / stack frames to the right visual level.
- **Accounts**: offline accounts (single-player and LAN), Microsoft sign-in through the OAuth 2.0
  device code flow, and **third-party Yggdrasil servers** (LittleSkin, self-hosted Blessing Skin,
  etc.) via `authlib-injector` injected as a JVM agent. Login passwords are never stored — only the
  returned access/client tokens, encrypted at rest.

## Networking

All outbound traffic goes through one gateway (`core/net.js`), so the **proxy setting in Settings
applies to everything** — version manifests, library and asset downloads, Modrinth, and the Microsoft
/ Xbox authentication chain. Both `http(s)://` proxies (via `CONNECT`) and `socks5://` are supported,
with optional credentials. No third-party dependency: the tunnel is implemented on top of `node:net`
and `node:tls`.

## Build

```bash
npm install
npm run dist     # → dist/LunaRalyLauncher-<version>-win64.zip
```

Pushing a `v*` tag (or running the workflow manually) triggers a GitHub Actions build
that attaches the zip and the single-file exe to the matching Release automatically.

The zip is fully portable: extract anywhere and run. `game/` and `.lrl/` are created
next to the executable on first launch — nothing is written to %APPDATA%. Two notes:

- **JRE 8 and JRE 21 are bundled** inside the zip (`runtime/jre-8`, `runtime/jre-21`, Temurin builds
  via the Adoptium project). Old versions (≤ 1.16.5) run on the bundled JRE 8, everything from 1.17
  on runs on the bundled JRE 21 — no Java installation or first-run download needed at all.
  A system JRE or a self-dropped `runtime/` entry still takes precedence when configured.
- If your network cannot reach GitHub, set `ELECTRON_BUILDER_BINARIES_MIRROR` to a mirror (for
  example `https://npmmirror.com/mirrors/electron-builder-binaries/`) before running `npm run dist`.

### Single-file build

A one-exe variant can be produced on top of the zip: a small PyInstaller bootstrapper (`build-sfx/`)
carries the whole zip appended to itself.

```bash
pip install pyinstaller
python -m PyInstaller --onefile --noconsole --name lrl-bootstrap build-sfx/bootstrap.py \
    --distpath build-sfx/dist --workpath build-sfx/work --specpath build-sfx
python build-sfx/compose_sfx.py build-sfx/dist/lrl-bootstrap.exe \
    dist/LunaRalyLauncher-<version>-win64.zip dist/LunaRalyLauncher-<version>-win64-single.exe <version>
```

The embedded version is compared against `app/.lrl/sfx-version` on every launch:
when you ship an updated exe, the files in `app/` are re-extracted automatically
(user data inside `app/.lrl/` survives updates).

First double-click extracts everything to an `app/` folder next to the exe (about ten seconds for
the ~195 MB build), every later double-click starts instantly. Deleting the exe and the `app/`
folder removes every trace. Two caveats: the exe is unsigned, so SmartScreen / antivirus may warn
on first run; and if the exe is moved elsewhere without its `app/` folder, the files are extracted
again at the new location.

## Portable by design

Everything lives next to the executable:

```
<launcher>/
  game/          versions, libraries, assets, per-instance folders
  runtime/       bundled JRE 8 + JRE 21 (shipped in the zip, replaceable)
  .lrl/          config.json, accounts.json (DPAPI-encrypted tokens), logs
```

Chromium's own profile is redirected into `.lrl/chromium` as well, so nothing is written to
`%APPDATA%`. Deleting the folder removes every trace of the launcher.

## Microsoft sign-in

Sign-in uses a self-registered Azure application (public client, device code flow, scopes
`XboxLive.signin offline_access`), then the standard chain:

```
Microsoft token → Xbox Live (XBL) → XSTS → api.minecraftservices.com
                                              ├── authentication/login_with_xbox
                                              └── minecraft/profile
```

> **Current status:** the application ID is awaiting approval in Mojang's
> *Java Edition Game Service API* review. Until it is allow-listed,
> `api.minecraftservices.com` rejects the final step with
> `403 Invalid app registration`. Everything before that step (device code, Microsoft token,
> Xbox Live, XSTS) succeeds.

Access tokens are never stored in plaintext: the refresh token and the Minecraft access token are
encrypted with Windows DPAPI (`safeStorage`) and only decrypted in memory when launching.

The launcher does **not** bypass authentication, does **not** modify game files, and cannot launch
the game without a legitimately owned account.

## Build & run

```bash
npm install
npm start          # normal
npm run soft       # --disable-gpu, for machines where Chromium's GPU process fails
```

Requires Node.js 20+ on Windows.

## Design

The UI is a glassmorphism design system (deep blue-gray base, light-cyan accent) with a custom
24px icon set, self-drawn window chrome, and a frosted dropdown that replaces the unstylable native
`<select>` popup. It ships in both dark and light themes.

## License

GPL-3.0
