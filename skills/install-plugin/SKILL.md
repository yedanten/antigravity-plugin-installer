---
name: install-plugin
description: >-
  Open the interactive Plugin Installer UI or install/update an Antigravity
  plugin directly from a GitHub repository URL, an npm package name, or a local
  folder. Use when the user asks to install or update a custom plugin, open the
  plugin installer panel, or manage installed plugins.
---

# Install Plugin

Use this skill when the user wants to open the **Plugin Installer** UI or
install or update a third-party/local plugin from a GitHub URL, npm package, or
local directory path.

## Workflow

1. **Open the interactive UI**:
   - Call `plugin-installer_installer`'s `open_plugin_installer` tool when the
     user wants to browse installed plugins or open the `Install Plugin` modal.
   - If the user already provided a source (GitHub URL, npm package name, or
     local path) and wants to review options first, pass `initialSource` and
     `openModal: true` to `open_plugin_installer`.

2. **Direct installation and hot-updating from chat**:
   - If the user explicitly asks to install or update a specific GitHub URL, npm
     package, or local directory right away, call `install_plugin` with `source`
     (and optional `registry`, `ref`, `subpath`, `mode`, `overwrite`,
     `targetDirName`, or `workspacePath`).
   - For **fresh installs** in `~/.gemini/config/plugins/`, remind the user that
     Antigravity discovers new plugins automatically without a restart and they
     can toggle enable/disable live on Antigravity's native **Customizations**
     page using `[<name>](customization://<dir>)`.
   - For **updates** (`overwrite: true`, or clicking **Update** on a plugin card),
     global plugins automatically run **hot-update & hot-reload** (atomic
     `config.json` toggle + backup-replace or watched-directory in-place sync,
     preserving disabled state when originally disabled). When
     `hotReload.reloaded === true` or `hotReload.reason === 'originally-disabled'`,
     do **not** tell the user to pre-disable the plugin or restart Antigravity.
   - **Manual fallback only when needed**: When `hotReload.manualActionRequired`
     is `true` or an error such as `SELF_UPDATE_BLOCKED` or
     `locked-after-disable` is returned (for example: `workspace` or `builtin`
     plugins, self-updating `plugin-installer` via `npm run install:local` or
     `agy plugin install`, persistent external file locks, or invalid/unwritable
     `config.json`), relay `hotReload.manualHint`,
     `[<name>](customization://<dir>)`, or restart guidance to the user.

3. **Safety guardrails**:
   - Never suggest or run commands that manually hand-edit `~/.gemini/config/config.json`.
   - Always verify the source with the user if it comes from an untrusted or
     ambiguous origin.
