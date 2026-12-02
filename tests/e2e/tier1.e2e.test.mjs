import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';
import { launchHeadlessBrowser } from './helpers/browser-host.mjs';
import { spawnMcpClient } from './helpers/mcp-client.mjs';
import { createOfflineGitHubRepo, startMockNpmRegistry } from './helpers/mock-servers.mjs';
import { spawnLockedPluginProcess } from './helpers/process-lock.mjs';
import { REPO_ROOT, createSandbox } from './helpers/sandbox.mjs';
import { stageDeployablePlugin } from '../../scripts/install-local.mjs';

const execFileAsync = promisify(execFile);

function extractAgyPluginEntry(stdout, dirName) {
  const parsed = JSON.parse(stdout);
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.plugins)
      ? parsed.plugins
      : [];
  return list.find((p) => p.name === dirName || p.dir === dirName) || null;
}

describe('Tier 1: Core Happy Paths & State Transitions (38 cases)', () => {
  let browser;

  before(async () => {
    browser = await launchHeadlessBrowser();
  });

  after(async () => {
    if (browser) await browser.close();
  });

  // =========================================================================
  // F1: R1.1 Strict CLI validation & root layout (5 cases)
  // =========================================================================

  test('E2E-T1-F1-01: Real repo passes agy plugin validate --strict --json', async () => {
    const sandbox = await createSandbox();
    const stagedDir = await stageDeployablePlugin(REPO_ROOT);
    try {
      const res = await sandbox.runAgy([
        'plugin',
        'validate',
        '--strict',
        '--json',
        stagedDir,
      ]);
      assert.equal(res.code, 0, `agy validate failed: ${res.stderr}\n${res.stdout}`);
      const json = JSON.parse(res.stdout);
      assert.equal(json.name, 'plugin-installer');
      assert.deepEqual(json.findings || [], []);
    } finally {
      await fs.rm(stagedDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      await sandbox.cleanup();
    }
  });

  test('E2E-T1-F1-02: Real repo passes npm run validate:plugin (scripts/validate-self.mjs)', async () => {
    const sandbox = await createSandbox();
    try {
      const { stdout, stderr } = await execFileAsync(
        process.execPath,
        [path.join(REPO_ROOT, 'scripts', 'validate-self.mjs')],
        { cwd: REPO_ROOT, env: sandbox.env(), timeout: 15000, windowsHide: true },
      );
      assert.match(stdout, /Valid:\s+true/);
      assert.match(stdout, /Name:\s+plugin-installer/);
      assert.equal(stderr.trim(), '');
    } finally {
      await sandbox.cleanup();
    }
  });

  test('E2E-T1-F1-03: Plugin with properly placed rules/AGENTS.md passes strict validation & MCP install', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      const srcDir = await sandbox.createPluginSource('ruled-plugin', {
        manifest: { name: 'ruled-plugin', displayName: 'Ruled Plugin', version: '1.0.0' },
        rules: { 'AGENTS.md': '# Plugin rule\nFollow rules.\n' },
      });

      const agyRes = await sandbox.runAgy(['plugin', 'validate', '--strict', '--json', srcDir]);
      assert.equal(agyRes.code, 0, `agy strict failed: ${agyRes.stderr}\n${agyRes.stdout}`);
      const agyJson = JSON.parse(agyRes.stdout);
      assert.deepEqual(
        (agyJson.findings || []).filter((f) => f.severity !== 'note'),
        [],
      );

      await mcp.initialize();
      const installRes = await mcp.callTool('app_install_plugin', { source: srcDir });
      assert.equal(installRes.structuredContent.ok, true);
      const listRes = await mcp.callTool('app_list_plugins', {});
      const plugin = listRes.structuredContent.plugins.find((p) => p.dir === 'ruled-plugin');
      assert.ok(plugin);
      assert.equal(plugin.valid, true);
      assert.deepEqual(plugin.warnings, []);
      assert.ok(plugin.components.rules.includes('AGENTS'));
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T1-F1-04: Plugin with mcp_config.json, skills/*/SKILL.md, and agents/*.md passes strict validation', async () => {
    const sandbox = await createSandbox();
    try {
      const srcDir = await sandbox.createPluginSource('full-kit', {
        manifest: { name: 'full-kit', displayName: 'Full Kit', version: '1.2.0' },
        mcpConfig: { mcpServers: { helper: { command: 'node', args: ['index.js'] } } },
        skills: ['greet'],
        agents: ['reviewer'],
      });

      const agyRes = await sandbox.runAgy(['plugin', 'validate', '--strict', '--json', srcDir]);
      assert.equal(agyRes.code, 0, `agy strict failed: ${agyRes.stderr}\n${agyRes.stdout}`);
      const agyJson = JSON.parse(agyRes.stdout);
      assert.equal(agyJson.components.mcpServers, 1);
      assert.equal(agyJson.components.skills, 1);
      assert.equal(agyJson.components.agents, 1);
      assert.deepEqual(
        (agyJson.findings || []).filter((f) => f.severity !== 'note'),
        [],
      );
    } finally {
      await sandbox.cleanup();
    }
  });

  test('E2E-T1-F1-05: MCP handshake, resources/read app.html bundle, and tools/list visibility contract', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      const init1 = await mcp.initialize('2025-11-25');
      assert.equal(init1.protocolVersion, '2025-11-25');
      assert.equal(init1.serverInfo.name, 'plugin-installer');

      const pingRes = await mcp.ping();
      assert.deepEqual(pingRes, {});

      const resources = await mcp.listResources();
      assert.ok(resources.some((r) => r.uri === 'ui://plugin-installer/app.html'));

      const readRes = await mcp.readResource('ui://plugin-installer/app.html');
      assert.equal(readRes.contents[0].mimeType, 'text/html;profile=mcp-app');
      assert.ok(readRes.contents[0].text.includes('<div id="app">'));
      assert.ok(readRes.contents[0].text.includes('<script'));
      assert.ok(readRes.contents[0].text.includes('<style'));

      const tools = await mcp.listTools();
      const byName = new Map(tools.map((t) => [t.name, t]));
      for (const modelTool of ['open_plugin_installer', 'install_plugin']) {
        assert.ok(byName.has(modelTool), `Missing model tool ${modelTool}`);
        assert.equal(byName.get(modelTool)._meta?.ui?.visibility, undefined);
      }
      for (const appTool of [
        'app_list_plugins',
        'app_preview_source',
        'app_install_plugin',
        'app_uninstall_plugin',
        'app_reinstall_plugin',
      ]) {
        assert.ok(byName.has(appTool), `Missing app-only tool ${appTool}`);
        assert.deepEqual(byName.get(appTool)._meta?.ui?.visibility, ['app']);
      }
      assert.equal(
        byName.has('app_set_plugin_enabled'),
        false,
        'app_set_plugin_enabled must not be exposed because direct config.json edits bypass Language Server live reload',
      );
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  // =========================================================================
  // F2: R1.2 BOM-tolerant JSONC & v2.35.1 discovery (6 cases)
  // =========================================================================

  test('E2E-T1-F2-01: UTF-8 BOM-prefixed plugin.json is discovered and valid', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      await sandbox.placeInstalledPlugin('global', 'bom-plugin', {
        bom: true,
        manifest: {
          name: 'bom-plugin',
          displayName: 'BOM Plugin',
          version: '2.1.0',
          description: 'Has UTF-8 BOM',
        },
      });
      await mcp.initialize();
      const res = await mcp.callTool('app_list_plugins', {});
      const plugin = res.structuredContent.plugins.find((p) => p.dir === 'bom-plugin');
      assert.ok(plugin);
      assert.equal(plugin.valid, true);
      assert.equal(plugin.name, 'bom-plugin');
      assert.equal(plugin.displayName, 'BOM Plugin');
      assert.equal(plugin.version, '2.1.0');
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T1-F2-02: UTF-8 BOM-prefixed config.json with JSONC comments & trailing commas parsed accurately', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      await sandbox.placeInstalledPlugin('global', 'p1', {
        manifest: { name: 'p1', displayName: 'Plugin One', version: '1.0.0' },
      });
      await sandbox.writeConfig(
        `// Top comment\n{\n  "plugins": {\n    "p1": {\n      "enabled": false,\n    },\n  },\n}\n`,
        { bom: true },
      );

      await mcp.initialize();
      const res = await mcp.callTool('app_list_plugins', {});
      const p1 = res.structuredContent.plugins.find((p) => p.dir === 'p1');
      assert.ok(p1);
      assert.equal(p1.enabled, false);
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T1-F2-03: .gemini-plugin/plugin.json manifest location discovered by server and agy CLI', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      const pluginDir = await sandbox.placeInstalledPlugin('global', 'gemini-manifest-p', {
        manifestSubdir: '.gemini-plugin',
        manifest: {
          name: 'gemini-manifest-p',
          displayName: 'Gemini Manifest Plugin',
          version: '1.0.0',
        },
      });

      const agyRes = await sandbox.runAgy(['plugin', 'validate', '--strict', '--json', pluginDir]);
      assert.equal(agyRes.code, 0, `agy failed on .gemini-plugin: ${agyRes.stderr}`);

      await mcp.initialize();
      const res = await mcp.callTool('app_list_plugins', {});
      const plugin = res.structuredContent.plugins.find((p) => p.dir === 'gemini-manifest-p');
      assert.ok(plugin);
      assert.equal(plugin.valid, true);
      assert.equal(plugin.displayName, 'Gemini Manifest Plugin');
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T1-F2-04: Manifest with v2.35.1 fields (category, extensions, sidecars, mcp_config.json) accepted', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      await sandbox.placeInstalledPlugin('global', 'v235-kit', {
        manifest: {
          name: 'v235-kit',
          displayName: 'v2.35.1 Kit',
          version: '1.0.0',
          category: 'productivity',
          extensions: ['ext-alpha'],
        },
        mcpConfig: {
          mcpServers: {
            srv: { command: 'node', args: ['server.js'] },
          },
        },
        sidecars: {
          dirs: {
            daemon: { name: 'daemon', command: 'node' },
          },
        },
      });

      await mcp.initialize();
      const res = await mcp.callTool('app_list_plugins', {});
      const plugin = res.structuredContent.plugins.find((p) => p.dir === 'v235-kit');
      assert.ok(plugin);
      assert.equal(plugin.valid, true);
      assert.deepEqual(plugin.errors, []);
      assert.ok(plugin.components.mcpServers.includes('srv'));
      assert.ok(plugin.components.sidecars.includes('daemon'));
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T1-F2-05: Built-in plugins discovered via ANTIGRAVITY_APP_DATA_DIR', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({
      dataDir: sandbox.dataDir,
      env: sandbox.env({}, { omitBuiltinPluginsDir: true }),
    });
    try {
      await sandbox.placeInstalledPlugin('builtin', 'b1', {
        manifest: { name: 'b1', displayName: 'Built-in B1', version: '1.0.0' },
      });

      await mcp.initialize();
      const res = await mcp.callTool('app_list_plugins', {});
      const b1 = res.structuredContent.plugins.find((p) => p.dir === 'b1');
      assert.ok(b1);
      assert.equal(b1.scope, 'builtin');
      assert.equal(b1.isBuiltin, true);
      assert.equal(b1.canUninstall, false);
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T1-F2-06: ANTIGRAVITY_PLUGINS_DIR and workspace .agents/plugins discovery counts accurately', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      await sandbox.placeInstalledPlugin('global', 'g1');
      await sandbox.placeInstalledPlugin('global', 'g2');
      await sandbox.placeInstalledPlugin('workspace', 'w1');
      await sandbox.placeInstalledPlugin('builtin', 'b1');

      await mcp.initialize();
      const res = await mcp.callTool('app_list_plugins', {
        workspacePath: sandbox.workspaceDir,
      });
      assert.deepEqual(res.structuredContent.counts, {
        total: 4,
        global: 2,
        workspace: 1,
        builtin: 1,
      });
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  // =========================================================================
  // F3: Antigravity config.json Hot-Reload Engine (6 cases)
  // =========================================================================

  test('E2E-T1-F3-01: app_list_plugins reads disabled global plugin state from config.json without mutating it', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      await sandbox.placeInstalledPlugin('global', 'p1');
      const rawCfg = JSON.stringify({ plugins: { p1: { enabled: false } } }, null, 2);
      await sandbox.writeConfig(rawCfg);
      await mcp.initialize();

      const res = await mcp.callTool('app_list_plugins', {});
      const p1 = res.structuredContent.plugins.find((p) => p.dir === 'p1');
      assert.equal(p1.enabled, false);
      assert.equal(p1.customizationUri, 'customization://p1');
      assert.equal(await sandbox.readConfigRaw(), rawCfg);
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T1-F3-02: Workspace plugins ignore global config.json and honor manifest disabled: true while built-in scope honors config.json', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      await sandbox.placeInstalledPlugin('workspace', 'ws-p', {
        manifest: { name: 'ws-p', displayName: 'WS Disabled', version: '1.0.0', disabled: true },
      });
      await sandbox.placeInstalledPlugin('workspace', 'ws-iso', {
        manifest: { name: 'ws-iso', displayName: 'WS Isolated', version: '1.0.0' },
      });
      await sandbox.placeInstalledPlugin('builtin', 'bi-p');
      const rawCfg = JSON.stringify(
        { plugins: { 'ws-iso': { enabled: false }, 'bi-p': { enabled: false } } },
        null,
        2,
      );
      await sandbox.writeConfig(rawCfg);
      await mcp.initialize();

      const res = await mcp.callTool('app_list_plugins', {
        workspacePath: sandbox.workspaceDir,
      });
      const wsDisabled = res.structuredContent.plugins.find((p) => p.id === 'workspace:ws-p');
      const wsIsolated = res.structuredContent.plugins.find((p) => p.id === 'workspace:ws-iso');
      const bi = res.structuredContent.plugins.find((p) => p.id === 'builtin:bi-p');

      assert.equal(wsDisabled.enabled, false);
      assert.equal(wsDisabled.customizationUri, 'customization://ws-p');
      assert.equal(wsIsolated.enabled, true);
      assert.equal(wsIsolated.customizationUri, 'customization://ws-iso');
      assert.equal(bi.enabled, false);
      assert.equal(bi.customizationUri, 'customization://bi-p');
      assert.equal(await sandbox.readConfigRaw(), rawCfg);
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T1-F3-03: app_list_plugins keys enablement & customizationUri by dir when manifest.name !== dir', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      await sandbox.placeInstalledPlugin('global', 'custom-dir', {
        manifest: {
          name: 'actual-name',
          displayName: 'Actual Name',
          version: '1.0.0',
        },
      });
      await sandbox.writeConfig({ plugins: { 'custom-dir': { enabled: false } } });

      await mcp.initialize();
      const res = await mcp.callTool('app_list_plugins', {});
      const plugin = res.structuredContent.plugins.find((p) => p.dir === 'custom-dir');
      assert.equal(plugin.enabled, false);
      assert.equal(plugin.customizationUri, 'customization://custom-dir');

      const agyList = await sandbox.runAgy(['plugin', 'list', '--json']);
      assert.equal(agyList.code, 0, agyList.stderr);
      const agyEntry = extractAgyPluginEntry(agyList.stdout, 'custom-dir');
      assert.ok(agyEntry, `Expected custom-dir in agy list: ${agyList.stdout}`);
      assert.equal(agyEntry.enabled, false);
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T1-F3-04: app_list_plugins honors custom ANTIGRAVITY_CONFIG_PATH read-only', async () => {
    const sandbox = await createSandbox();
    const customConfigPath = path.join(sandbox.root, 'alt', 'my-config.json');
    const mcp = spawnMcpClient({
      dataDir: sandbox.dataDir,
      env: sandbox.env({ ANTIGRAVITY_CONFIG_PATH: customConfigPath }),
    });
    try {
      await sandbox.placeInstalledPlugin('global', 'p1');
      await fs.mkdir(path.dirname(customConfigPath), { recursive: true });
      await fs.writeFile(customConfigPath, JSON.stringify({ plugins: { p1: { enabled: false } } }), 'utf8');
      await mcp.initialize();

      const res = await mcp.callTool('app_list_plugins', {});
      assert.equal(res.structuredContent.plugins.find((p) => p.dir === 'p1').enabled, false);
      await assert.rejects(() => fs.stat(sandbox.configPath), { code: 'ENOENT' });
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T1-F3-05: Hot-reload executes false -> replace -> true toggle, preserves sibling keys, and keys by <dir> when dir !== manifest.name', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let watcher;
    try {
      const srcDir = await sandbox.createPluginSource('dir-key-src', {
        manifest: { name: 'manifest-pkg-name', displayName: 'Dir Keyed Plugin', version: '1.0.0' },
        files: { 'marker.txt': 'v1' },
      });
      await sandbox.writeConfig({
        userSettings: { theme: 'dark', keep: 42 },
        sidecars: { daemon: { autoStart: true } },
        plugins: {
          'sibling-disabled': { enabled: false, customNote: 'keep' },
          'custom-dir-key': { enabled: true },
        },
      });
      const beforeObj = await sandbox.readConfig();

      await mcp.initialize();
      const inst = await mcp.callTool('app_install_plugin', {
        source: srcDir,
        targetDirName: 'custom-dir-key',
      });
      assert.equal(inst.structuredContent.ok, true);

      await sandbox.createPluginSource('dir-key-src', {
        targetDir: srcDir,
        manifest: { name: 'manifest-pkg-name', displayName: 'Dir Keyed Plugin', version: '2.0.0' },
        files: { 'marker.txt': 'v2' },
      });

      watcher = await sandbox.watchConfigTransitions({ dirName: 'custom-dir-key' });
      const upd = await mcp.callTool('app_reinstall_plugin', {
        dir: 'custom-dir-key',
        scope: 'global',
      });
      const { enabledSequence } = await watcher.stop();
      watcher = null;

      assert.equal(upd.structuredContent.ok, true);
      const hr = upd.structuredContent.install?.hotReload;
      assert.ok(hr);
      assert.equal(hr.supported, true);
      assert.equal(hr.attempted, true);
      assert.equal(hr.succeeded, true);
      assert.equal(hr.reloaded, true);
      assert.equal(hr.manualActionRequired, false);
      assert.equal(hr.previousEnabled, true);
      assert.equal(hr.restoredEnabled, true);

      assert.deepEqual(
        enabledSequence,
        [true, false, true],
        `Expected [true, false, true] transition sequence, got ${JSON.stringify(enabledSequence)}`,
      );

      const afterObj = await sandbox.readConfig();
      sandbox.assertConfigShapePreserved(beforeObj, afterObj, {
        dirName: 'custom-dir-key',
        expectedEnabled: true,
      });
      assert.equal(Object.hasOwn(afterObj.plugins, 'manifest-pkg-name'), false);
      assert.equal(
        await fs.readFile(path.join(sandbox.globalPluginsDir, 'custom-dir-key', 'marker.txt'), 'utf8'),
        'v2',
      );
    } finally {
      if (watcher) await watcher.stop().catch(() => {});
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T1-F3-06: Absent config.json implicit hot-reload, same-version 1.0.0 -> 1.0.0 hot-reinstall, and originally-disabled preservation', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let watcher;
    try {
      const implicitSrc = await sandbox.createPluginSource('implicit-p', {
        manifest: { name: 'implicit-p', displayName: 'Implicit P', version: '1.0.0' },
        files: { 'marker.txt': 'v1' },
      });
      const disSrc = await sandbox.createPluginSource('stay-dis', {
        manifest: { name: 'stay-dis', displayName: 'Stay Disabled', version: '1.0.0' },
        files: { 'marker.txt': 'v1' },
      });

      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: implicitSrc });
      await assert.rejects(() => fs.stat(sandbox.configPath), { code: 'ENOENT' });

      // (a) Absent config.json -> implicit enabled hot-reload + (b) same-version 1.0.0 -> 1.0.0
      await sandbox.createPluginSource('implicit-p', {
        targetDir: implicitSrc,
        manifest: { name: 'implicit-p', displayName: 'Implicit P', version: '1.0.0' },
        files: { 'marker.txt': 'v1-patched' },
      });
      watcher = await sandbox.watchConfigTransitions({ dirName: 'implicit-p' });
      const implicitUpd = await mcp.callTool('app_reinstall_plugin', {
        dir: 'implicit-p',
        scope: 'global',
      });
      const { enabledSequence } = await watcher.stop();
      watcher = null;

      assert.equal(implicitUpd.structuredContent.ok, true);
      assert.equal(implicitUpd.structuredContent.install.hotReload.reloaded, true);
      assert.equal(implicitUpd.structuredContent.install.hotReload.previousEnabled, true);
      assert.equal(implicitUpd.structuredContent.install.hotReload.restoredEnabled, true);
      assert.equal(enabledSequence.includes(false), true);
      assert.equal(enabledSequence[enabledSequence.length - 1], true);
      assert.equal(
        await fs.readFile(path.join(sandbox.globalPluginsDir, 'implicit-p', 'marker.txt'), 'utf8'),
        'v1-patched',
      );

      // (c) Originally-disabled preservation
      const curCfg = await sandbox.readConfig();
      curCfg.plugins['stay-dis'] = { enabled: false };
      await sandbox.writeConfig(curCfg);
      const rawWithDis = await sandbox.readConfigRaw();

      await mcp.callTool('app_install_plugin', { source: disSrc });
      await sandbox.createPluginSource('stay-dis', {
        targetDir: disSrc,
        manifest: { name: 'stay-dis', displayName: 'Stay Disabled', version: '2.0.0' },
        files: { 'marker.txt': 'v2' },
      });

      const disUpd = await mcp.callTool('app_reinstall_plugin', {
        dir: 'stay-dis',
        scope: 'global',
      });
      assert.equal(disUpd.structuredContent.ok, true);
      assert.equal(disUpd.structuredContent.install.enabled, false);
      const disHr = disUpd.structuredContent.install.hotReload;
      assert.equal(disHr.supported, true);
      assert.equal(disHr.attempted, false);
      assert.equal(disHr.succeeded, true);
      assert.equal(disHr.reloaded, false);
      assert.equal(disHr.manualActionRequired, false);
      assert.equal(disHr.previousEnabled, false);
      assert.equal(disHr.restoredEnabled, false);
      assert.equal(disHr.reason, 'originally-disabled');
      assert.equal(await sandbox.readConfigRaw(), rawWithDis);
      assert.equal(
        await fs.readFile(path.join(sandbox.globalPluginsDir, 'stay-dis', 'marker.txt'), 'utf8'),
        'v2',
      );
    } finally {
      if (watcher) await watcher.stop().catch(() => {});
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  // =========================================================================
  // F4: Active-Plugin File Replacement, In-Place Sync & Fallback (5 cases)
  // =========================================================================

  test('E2E-T1-F4-01: Active releaseOnDisable lock releases on config disable and completes hot-reload', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let lock;
    try {
      const srcDir = await sandbox.createPluginSource('locked-p', {
        manifest: { name: 'locked-p', displayName: 'Locked P', version: '1.0.0' },
        files: { 'marker.txt': 'v1' },
      });
      await sandbox.writeConfig({ plugins: { 'locked-p': { enabled: true } } });
      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: srcDir });

      const installedDir = path.join(sandbox.globalPluginsDir, 'locked-p');
      lock = await spawnLockedPluginProcess({
        pluginDir: installedDir,
        configPath: sandbox.configPath,
        dirName: 'locked-p',
        releaseOnDisable: true,
      });
      sandbox.trackChild(lock.child);

      await sandbox.createPluginSource('locked-p', {
        targetDir: srcDir,
        manifest: { name: 'locked-p', displayName: 'Locked P', version: '2.0.0' },
        files: { 'marker.txt': 'v2' },
      });

      const res = await mcp.callTool(
        'app_reinstall_plugin',
        { dir: 'locked-p', scope: 'global' },
        { timeoutMs: 15000 },
      );
      await lock.waitForExit(15000);

      assert.equal(res.structuredContent.ok, true, res.structuredContent.error);
      assert.equal(lock.wasReleasedByConfigDisable(), true);
      const hr = res.structuredContent.install?.hotReload;
      assert.ok(hr);
      assert.equal(hr.supported, true);
      assert.equal(hr.attempted, true);
      assert.equal(hr.succeeded, true);
      assert.equal(hr.reloaded, true);
      assert.equal(hr.manualActionRequired, false);
      assert.equal(hr.previousEnabled, true);
      assert.equal(hr.restoredEnabled, true);

      assert.equal(await fs.readFile(path.join(installedDir, 'marker.txt'), 'utf8'), 'v2');
      const cfgAfter = await sandbox.readConfig();
      assert.equal(cfgAfter.plugins['locked-p']?.enabled, true);
    } finally {
      if (lock) await lock.forceKill();
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T1-F4-02: releaseFileOnlyOnDisable watched-dir handle triggers in-place sync on win32 and config-toggle on POSIX', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let lock;
    try {
      const srcDir = await sandbox.createPluginSource('inplace-p', {
        manifest: { name: 'inplace-p', displayName: 'In-Place P', version: '1.0.0' },
        files: { 'marker.txt': 'v1', 'sub/data.txt': 'old' },
      });
      await sandbox.writeConfig({ plugins: { 'inplace-p': { enabled: true } } });
      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: srcDir });

      const installedDir = path.join(sandbox.globalPluginsDir, 'inplace-p');
      lock = await spawnLockedPluginProcess({
        pluginDir: installedDir,
        configPath: sandbox.configPath,
        dirName: 'inplace-p',
        releaseOnDisable: false,
        releaseFileOnlyOnDisable: true,
      });
      sandbox.trackChild(lock.child);

      await sandbox.createPluginSource('inplace-p', {
        targetDir: srcDir,
        manifest: { name: 'inplace-p', displayName: 'In-Place P', version: '2.0.0' },
        files: { 'marker.txt': 'v2', 'sub/data.txt': 'new' },
      });

      const res = await mcp.callTool(
        'app_reinstall_plugin',
        { dir: 'inplace-p', scope: 'global' },
        { timeoutMs: 20000 },
      );

      assert.equal(res.structuredContent.ok, true, res.structuredContent.error);
      assert.equal(lock.wasReleasedByConfigDisable(), true);
      const install = res.structuredContent.install;
      const hr = install?.hotReload;
      assert.ok(hr);
      assert.equal(hr.reloaded, true);
      assert.equal(hr.manualActionRequired, false);

      if (process.platform === 'win32') {
        assert.equal(install.replacementMode, 'in-place');
        assert.equal(hr.method, 'config-toggle+in-place-sync');
      } else {
        assert.equal(hr.method, 'config-toggle');
      }

      assert.equal(await fs.readFile(path.join(installedDir, 'marker.txt'), 'utf8'), 'v2');
      assert.equal(await fs.readFile(path.join(installedDir, 'sub', 'data.txt'), 'utf8'), 'new');
      const cfgAfter = await sandbox.readConfig();
      assert.equal(cfgAfter.plugins['inplace-p']?.enabled, true);
    } finally {
      if (lock) await lock.forceKill();
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T1-F4-03: Update of workspace plugin replaces files without touching config.json and reports workspace-scope hotReload', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      const srcDir = await sandbox.createPluginSource('ws-upd', {
        manifest: { name: 'ws-upd', displayName: 'WS Upd', version: '1.0.0' },
        files: { 'marker.txt': 'v1' },
      });
      await mcp.initialize();
      await mcp.callTool('app_install_plugin', {
        source: srcDir,
        scope: 'workspace',
        workspacePath: sandbox.workspaceDir,
      });

      await sandbox.createPluginSource('ws-upd', {
        targetDir: srcDir,
        manifest: { name: 'ws-upd', displayName: 'WS Upd', version: '2.0.0' },
        files: { 'marker.txt': 'v2' },
      });

      const res = await mcp.callTool('app_reinstall_plugin', {
        dir: 'ws-upd',
        scope: 'workspace',
        workspacePath: sandbox.workspaceDir,
      });
      assert.equal(res.structuredContent.ok, true, res.structuredContent.error);
      const hr = res.structuredContent.install?.hotReload;
      assert.ok(hr);
      assert.equal(hr.supported, false);
      assert.equal(hr.attempted, false);
      assert.equal(hr.reloaded, false);
      assert.equal(hr.manualActionRequired, true);
      assert.equal(hr.reason, 'workspace-scope');
      assert.ok(hr.manualHint && hr.manualHint.length > 0);

      const marker = await fs.readFile(path.join(sandbox.workspacePluginsDir, 'ws-upd', 'marker.txt'), 'utf8');
      assert.equal(marker, 'v2');
      await assert.rejects(() => fs.stat(sandbox.configPath), { code: 'ENOENT' });
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T1-F4-04: Failed source fetch before deletion preserves plugin files and config.json', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      const srcDir = await sandbox.createPluginSource('miss-src', {
        manifest: { name: 'miss-src', displayName: 'Miss Src', version: '1.0.0' },
        files: { 'marker.txt': 'v1-intact' },
      });
      const initialCfg = JSON.stringify({ plugins: { 'miss-src': { enabled: true } } }, null, 2);
      await sandbox.writeConfig(initialCfg);
      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: srcDir });

      await fs.rm(srcDir, { recursive: true, force: true });

      const res = await mcp.callTool('app_reinstall_plugin', { dir: 'miss-src', scope: 'global' });
      assert.equal(res.structuredContent.ok, false);

      const marker = await fs.readFile(path.join(sandbox.globalPluginsDir, 'miss-src', 'marker.txt'), 'utf8');
      assert.equal(marker, 'v1-intact');
      assert.equal(await sandbox.readConfigRaw(), initialCfg);
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T1-F4-05: Failed candidate manifest validation during staging preserves plugin files and config.json', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      const v1Dir = await sandbox.createPluginSource('bad-cand-1', {
        manifest: { name: 'bad-cand', displayName: 'Bad Cand', version: '1.0.0' },
        files: { 'marker.txt': 'v1-intact' },
      });
      const badV2Dir = await sandbox.createPluginSource('bad-cand-2', {
        rawManifest: '{ "name": "Bad_Name", broken json',
      });
      const initialCfg = JSON.stringify({ plugins: { 'bad-cand': { enabled: true } } }, null, 2);
      await sandbox.writeConfig(initialCfg);
      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: v1Dir });

      const res = await mcp.callTool('app_install_plugin', {
        source: badV2Dir,
        targetDirName: 'bad-cand',
        overwrite: true,
      });
      assert.equal(res.structuredContent.ok, false);

      const marker = await fs.readFile(path.join(sandbox.globalPluginsDir, 'bad-cand', 'marker.txt'), 'utf8');
      assert.equal(marker, 'v1-intact');
      assert.equal(await sandbox.readConfigRaw(), initialCfg);
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  // =========================================================================
  // F5: MCP Tool Contracts & Self-Protection (5 cases)
  // =========================================================================

  test('E2E-T1-F5-01: app_reinstall_plugin on enabled global plugin returns hotReload.reloaded === true and manualActionRequired === false', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let watcher;
    try {
      const srcDir = await sandbox.createPluginSource('upd-p', {
        manifest: { name: 'upd-p', displayName: 'Upd P', version: '1.0.0' },
        files: { 'marker.txt': 'v1' },
      });
      await sandbox.writeConfig({ userSettings: { keep: 1 }, plugins: { 'upd-p': { enabled: true } } });
      const beforeObj = await sandbox.readConfig();
      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: srcDir });

      await sandbox.createPluginSource('upd-p', {
        targetDir: srcDir,
        manifest: { name: 'upd-p', displayName: 'Upd P', version: '2.0.0' },
        files: { 'marker.txt': 'v2' },
      });

      watcher = await sandbox.watchConfigTransitions({ dirName: 'upd-p' });
      const res = await mcp.callTool('app_reinstall_plugin', { dir: 'upd-p', scope: 'global' });
      const { enabledSequence } = await watcher.stop();
      watcher = null;

      assert.equal(res.structuredContent.ok, true);
      assert.equal(res.structuredContent.install.overwrote, true);
      assert.equal(res.structuredContent.install.enabled, true);
      const hr = res.structuredContent.install.hotReload;
      assert.equal(hr.supported, true);
      assert.equal(hr.attempted, true);
      assert.equal(hr.succeeded, true);
      assert.equal(hr.reloaded, true);
      assert.equal(hr.manualActionRequired, false);
      assert.equal(hr.method, 'config-toggle');
      assert.deepEqual(enabledSequence, [true, false, true]);

      const marker = await fs.readFile(path.join(sandbox.globalPluginsDir, 'upd-p', 'marker.txt'), 'utf8');
      assert.equal(marker, 'v2');
      sandbox.assertConfigShapePreserved(beforeObj, await sandbox.readConfig(), {
        dirName: 'upd-p',
        expectedEnabled: true,
      });
    } finally {
      if (watcher) await watcher.stop().catch(() => {});
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T1-F5-02: app_install_plugin with overwrite: true hot-reloads enabled global plugin and updates installMeta', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      const v1Dir = await sandbox.createPluginSource('upd-meta-v1', {
        manifest: { name: 'upd-meta', displayName: 'Upd Meta', version: '1.0.0' },
        files: { 'marker.txt': 'v1' },
      });
      const v2Dir = await sandbox.createPluginSource('upd-meta-v2', {
        manifest: { name: 'upd-meta', displayName: 'Upd Meta', version: '2.0.0' },
        files: { 'marker.txt': 'v2' },
      });
      await sandbox.writeConfig({ plugins: { 'upd-meta': { enabled: true } } });
      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: v1Dir });

      const res = await mcp.callTool('app_install_plugin', {
        source: v2Dir,
        overwrite: true,
      });
      assert.equal(res.structuredContent.ok, true);
      assert.equal(res.structuredContent.install.overwrote, true);
      assert.equal(res.structuredContent.install.hotReload.reloaded, true);
      assert.equal(res.structuredContent.install.hotReload.manualActionRequired, false);

      const listed = res.structuredContent.inventory.plugins.find((p) => p.dir === 'upd-meta');
      assert.equal(listed.version, '2.0.0');
      assert.equal(listed.installMeta.rawSource, v2Dir);

      const registry = await sandbox.readInstallRegistry();
      assert.equal(registry.entries['global:upd-meta'].rawSource, v2Dir);
      assert.equal(
        await fs.readFile(path.join(sandbox.globalPluginsDir, 'upd-meta', 'marker.txt'), 'utf8'),
        'v2',
      );
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T1-F5-03: install_plugin with overwrite: true states automatic hot-update & hot-reload without manual disable or restart', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let watcher;
    try {
      const v1Dir = await sandbox.createPluginSource('model-v1', {
        manifest: { name: 'model-ow', displayName: 'Model OW', version: '1.0.0' },
        files: { 'marker.txt': 'v1' },
      });
      const v2Dir = await sandbox.createPluginSource('model-v2', {
        manifest: { name: 'model-ow', displayName: 'Model OW', version: '2.0.0' },
        files: { 'marker.txt': 'v2' },
      });
      await sandbox.writeConfig({ plugins: { 'model-ow': { enabled: true } } });
      await mcp.initialize();
      await mcp.callTool('install_plugin', { source: v1Dir });

      watcher = await sandbox.watchConfigTransitions({ dirName: 'model-ow' });
      const res = await mcp.callTool('install_plugin', {
        source: v2Dir,
        overwrite: true,
      });
      const { enabledSequence } = await watcher.stop();
      watcher = null;

      assert.equal(res.isError, undefined);
      assert.equal(res.structuredContent.lastInstall.overwrote, true);
      assert.equal(res.structuredContent.lastInstall.hotReload.reloaded, true);
      assert.equal(res.structuredContent.lastInstall.hotReload.manualActionRequired, false);
      assert.deepEqual(enabledSequence, [true, false, true]);

      const text = res.content[0]?.text || '';
      assert.match(text, /hot-reloaded/i);
      assert.match(text, /without manual disabling or restarting/i);
      assert.equal(/disable.*first|先.*禁用/i.test(text), false);

      const marker = await fs.readFile(path.join(sandbox.globalPluginsDir, 'model-ow', 'marker.txt'), 'utf8');
      assert.equal(marker, 'v2');
    } finally {
      if (watcher) await watcher.stop().catch(() => {});
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T1-F5-04: app_list_plugins preserves sibling config.json keys read-only and computes canReinstall accurately across scopes', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      const gSrc = await sandbox.createPluginSource('g-reg', {
        manifest: { name: 'g-reg', displayName: 'G Reg', version: '1.0.0' },
      });
      const wsSrc = await sandbox.createPluginSource('ws-reg', {
        manifest: { name: 'ws-reg', displayName: 'WS Reg', version: '1.0.0' },
      });
      await sandbox.placeInstalledPlugin('global', 'g-manual');
      await sandbox.placeInstalledPlugin('builtin', 'bi-item');

      const rawCfg = JSON.stringify(
        {
          userSettings: { editorFont: 'mono' },
          sidecars: { helper: { enabled: true } },
          plugins: { 'g-manual': { enabled: false }, 'bi-item': { enabled: true } },
        },
        null,
        2,
      );
      await sandbox.writeConfig(rawCfg);

      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: gSrc });
      await mcp.callTool('app_install_plugin', {
        source: wsSrc,
        scope: 'workspace',
        workspacePath: sandbox.workspaceDir,
      });

      const listRes = await mcp.callTool('app_list_plugins', {
        workspacePath: sandbox.workspaceDir,
      });
      const byId = new Map(listRes.structuredContent.plugins.map((p) => [p.id, p]));
      assert.equal(byId.get('global:g-reg').canReinstall, true);
      assert.equal(byId.get('global:g-manual').canReinstall, false);
      assert.equal(byId.get('workspace:ws-reg').canReinstall, true);
      assert.equal(byId.get('builtin:bi-item').canReinstall, false);
      assert.equal(await sandbox.readConfigRaw(), rawCfg);
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T1-F5-05: Fresh install with manifest disabled: true is respected read-only without mutating config.json', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      const v1Dir = await sandbox.createPluginSource('man-dis-1', {
        manifest: {
          name: 'man-dis',
          displayName: 'Man Dis',
          version: '1.0.0',
          disabled: true,
        },
        files: { 'marker.txt': 'v1' },
      });

      await mcp.initialize();
      const res = await mcp.callTool('app_install_plugin', { source: v1Dir });
      assert.equal(res.structuredContent.ok, true);
      assert.equal(res.structuredContent.install.enabled, false);
      assert.equal(res.structuredContent.install.hotReload.reason, 'fresh-install');
      assert.equal(res.structuredContent.install.hotReload.reloaded, false);

      const plugin = res.structuredContent.inventory.plugins.find((p) => p.dir === 'man-dis');
      assert.equal(plugin.enabled, false);
      await assert.rejects(() => fs.stat(sandbox.configPath), { code: 'ENOENT' });
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  // =========================================================================
  // F6: MCP App UI, Bilingual zh/en i18n & Aux-Pane UX (6 cases)
  // =========================================================================

  test('E2E-T1-F6-01: Headless Edge renders accurate read-only status badges without broken toggle switches', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let session;
    try {
      await sandbox.placeInstalledPlugin('global', 'p-enabled', {
        manifest: { name: 'p-enabled', displayName: 'Plugin Enabled', version: '1.0.0' },
      });
      await sandbox.placeInstalledPlugin('global', 'p-disabled', {
        manifest: { name: 'p-disabled', displayName: 'Plugin Disabled', version: '1.0.0' },
      });
      await sandbox.writeConfig({ plugins: { 'p-disabled': { enabled: false } } });
      await mcp.initialize();

      session = await browser.openAppSession({ mcpClient: mcp });
      const card1 = await session.getCardInfo('global:p-enabled');
      const card2 = await session.getCardInfo('global:p-disabled');

      assert.equal(card1.exists, true);
      assert.equal(card1.toggleExists, false);
      assert.equal(card1.manageBtnExists, true);
      assert.ok(card1.badges.some((b) => /Enabled|已启用/i.test(b)));

      assert.equal(card2.exists, true);
      assert.equal(card2.toggleExists, false);
      assert.equal(card2.manageBtnExists, true);
      assert.ok(card2.badges.some((b) => /Disabled|已禁用/i.test(b)));
    } finally {
      if (session) await session.close();
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T1-F6-02: Native Customizations guide shows customization://<dir> and hides chat button in global view', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let session;
    try {
      await sandbox.placeInstalledPlugin('global', 'p1', {
        manifest: { name: 'p1', displayName: 'Plugin One', version: '1.0.0' },
      });
      await mcp.initialize();
      session = await browser.openAppSession({
        mcpClient: mcp,
        hostCapabilities: { serverTools: {}, openLinks: {} },
      });

      await session.click('.plugin-card[data-plugin-id="global:p1"] [data-action="toggle-manage-native"]');
      await session.waitForSelector('.plugin-card[data-plugin-id="global:p1"] .native-guide-box');

      const card = await session.getCardInfo('global:p1');
      assert.equal(card.nativeGuideExists, true);
      assert.ok(card.nativeGuideText.includes('customization://p1'));
      assert.equal(card.copyLinkBtnExists, true);
      assert.equal(card.sendChatBtnExists, false);
    } finally {
      if (session) await session.close();
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T1-F6-03: Aux-pane view with message capability sends customization://<dir> link to chat', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let session;
    try {
      await sandbox.placeInstalledPlugin('global', 'p2', {
        manifest: { name: 'p2', displayName: 'Plugin Two', version: '1.0.0' },
      });
      await mcp.initialize();
      session = await browser.openAppSession({
        mcpClient: mcp,
        hostCapabilities: { serverTools: {}, openLinks: {}, message: {} },
      });

      await session.click('.plugin-card[data-plugin-id="global:p2"] [data-action="toggle-manage-native"]');
      await session.waitForSelector('.plugin-card[data-plugin-id="global:p2"] [data-action="send-native-link"]');
      await session.click('.plugin-card[data-plugin-id="global:p2"] [data-action="send-native-link"]');
      await session.waitForSelector('.toast');

      const sent = await session.getSentMessages();
      assert.equal(sent.length, 1);
      assert.match(JSON.stringify(sent[0]), /customization:\/\/p2/);
    } finally {
      if (session) await session.close();
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T1-F6-04: UI Refresh button syncs external agy plugin disable changes', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let session;
    try {
      await sandbox.placeInstalledPlugin('global', 'p1', {
        manifest: { name: 'p1', displayName: 'Plugin One', version: '1.0.0' },
      });
      await mcp.initialize();
      session = await browser.openAppSession({ mcpClient: mcp });

      const initialCard = await session.getCardInfo('global:p1');
      assert.ok(initialCard.badges.includes('Enabled'));

      const agyRes = await sandbox.runAgy(['plugin', 'disable', 'p1']);
      assert.equal(agyRes.code, 0, agyRes.stderr);

      await session.click('[data-action="refresh"]');
      await session.waitForText('Disabled');
      const updatedCard = await session.getCardInfo('global:p1');
      assert.ok(updatedCard.badges.includes('Disabled'));
    } finally {
      if (session) await session.close();
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T1-F6-05: Bilingual zh/en toggle renders localized status, update & native management labels', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let session;
    try {
      const srcDir = await sandbox.createPluginSource('bilingual-p', {
        manifest: { name: 'bilingual-p', displayName: 'Bilingual Plugin', version: '1.0.0' },
      });
      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: srcDir });

      session = await browser.openAppSession({
        mcpClient: mcp,
        hostContext: { theme: 'light', locale: 'en-US' },
      });

      const enCard = await session.getCardInfo('global:bilingual-p');
      assert.ok(enCard.badges.includes('Enabled'));
      assert.ok(enCard.text.includes('Update'));
      assert.ok(enCard.text.includes('Enable / Disable'));

      await session.click('[data-action="toggle-locale"]');
      await session.waitForText('已启用');

      const zhCard = await session.getCardInfo('global:bilingual-p');
      assert.ok(zhCard.badges.includes('已启用'));
      assert.ok(zhCard.text.includes('更新'));
      assert.ok(zhCard.text.includes('原生启停'));
    } finally {
      if (session) await session.close();
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T1-F6-06: UI card Update on enabled global plugin with releaseOnDisable lock succeeds without native guide or pre-disable prompt', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let session;
    let lock;
    try {
      const srcDir = await sandbox.createPluginSource('ui-hot-p', {
        manifest: { name: 'ui-hot-p', displayName: 'UI Hot Plugin', version: '1.0.0' },
        files: { 'marker.txt': 'v1' },
      });
      await sandbox.writeConfig({ plugins: { 'ui-hot-p': { enabled: true } } });
      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: srcDir });

      const installedDir = path.join(sandbox.globalPluginsDir, 'ui-hot-p');
      lock = await spawnLockedPluginProcess({
        pluginDir: installedDir,
        configPath: sandbox.configPath,
        dirName: 'ui-hot-p',
        releaseOnDisable: true,
      });
      sandbox.trackChild(lock.child);

      await sandbox.createPluginSource('ui-hot-p', {
        targetDir: srcDir,
        manifest: { name: 'ui-hot-p', displayName: 'UI Hot Plugin', version: '2.0.0' },
        files: { 'marker.txt': 'v2' },
      });

      session = await browser.openAppSession({ mcpClient: mcp });
      await session.click('.plugin-card[data-plugin-id="global:ui-hot-p"] [data-action="reinstall"]');
      await lock.waitForExit(15000);
      assert.equal(lock.wasReleasedByConfigDisable(), true);

      await session.waitFor(
        (doc) => {
          const card = doc.querySelector('.plugin-card[data-plugin-id="global:ui-hot-p"]');
          return Boolean(card && card.innerText.includes('v2.0.0'));
        },
        [],
        { timeoutMs: 15000, label: 'ui-hot-p updated to v2.0.0' },
      );

      const toast = await session.getToast();
      assert.equal(toast.exists, true);
      assert.equal(toast.type, 'success');
      assert.equal(/disable.*first|先.*禁用/i.test(toast.text), false);

      const card = await session.getCardInfo('global:ui-hot-p');
      assert.equal(card.nativeGuideExists, false);
      assert.equal(await fs.readFile(path.join(installedDir, 'marker.txt'), 'utf8'), 'v2');

      const results = await session.getToolResults();
      const reinstallRes = results.find((r) => r.name === 'app_reinstall_plugin');
      assert.equal(reinstallRes?.result?.structuredContent?.install?.hotReload?.reloaded, true);
    } finally {
      if (lock) await lock.forceKill();
      if (session) await session.close();
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  // =========================================================================
  // F7: Cross-Platform Compatibility (win32, darwin, linux) (5 cases)
  // =========================================================================

  test('E2E-T1-F7-01: ANTIGRAVITY_CONFIG_PATH override outside homeDir is used for hot-reload without creating default config.json', async () => {
    const sandbox = await createSandbox();
    const customConfigPath = path.join(sandbox.root, 'external-config', 'agy-config.json');
    const mcp = spawnMcpClient({
      dataDir: sandbox.dataDir,
      env: sandbox.env({ ANTIGRAVITY_CONFIG_PATH: customConfigPath }),
    });
    let watcher;
    try {
      const srcDir = await sandbox.createPluginSource('ext-cfg-p', {
        manifest: { name: 'ext-cfg-p', displayName: 'Ext Config P', version: '1.0.0' },
        files: { 'marker.txt': 'v1' },
      });
      await sandbox.writeConfig(
        { userSettings: { locale: 'en' }, plugins: { 'ext-cfg-p': { enabled: true } } },
        { targetPath: customConfigPath },
      );

      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: srcDir });

      await sandbox.createPluginSource('ext-cfg-p', {
        targetDir: srcDir,
        manifest: { name: 'ext-cfg-p', displayName: 'Ext Config P', version: '2.0.0' },
        files: { 'marker.txt': 'v2' },
      });

      watcher = await sandbox.watchConfigTransitions({
        dirName: 'ext-cfg-p',
        targetPath: customConfigPath,
      });
      const res = await mcp.callTool('app_reinstall_plugin', { dir: 'ext-cfg-p', scope: 'global' });
      const { enabledSequence } = await watcher.stop();
      watcher = null;

      assert.equal(res.structuredContent.ok, true);
      assert.equal(res.structuredContent.install.hotReload.reloaded, true);
      assert.deepEqual(enabledSequence, [true, false, true]);

      const extCfg = await sandbox.readConfig(customConfigPath);
      assert.equal(extCfg.userSettings?.locale, 'en');
      assert.equal(extCfg.plugins['ext-cfg-p']?.enabled, true);
      await assert.rejects(() => fs.stat(sandbox.configPath), { code: 'ENOENT' });
    } finally {
      if (watcher) await watcher.stop().catch(() => {});
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T1-F7-02: ANTIGRAVITY_PLUGINS_DIR and ANTIGRAVITY_APP_DATA_DIR overrides govern discovery and hot-update', async () => {
    const sandbox = await createSandbox();
    const customPluginsDir = path.join(sandbox.root, 'custom-plugins-root');
    const customAppDataDir = path.join(sandbox.root, 'custom-app-data');
    const customBuiltinDir = path.join(customAppDataDir, 'builtin', 'plugins');
    const mcp = spawnMcpClient({
      dataDir: sandbox.dataDir,
      env: sandbox.env(
        {
          ANTIGRAVITY_PLUGINS_DIR: customPluginsDir,
          ANTIGRAVITY_APP_DATA_DIR: customAppDataDir,
        },
        { omitBuiltinPluginsDir: true },
      ),
    });
    try {
      await fs.mkdir(customPluginsDir, { recursive: true });
      await fs.mkdir(path.join(customBuiltinDir, 'bi-custom'), { recursive: true });
      await fs.writeFile(
        path.join(customBuiltinDir, 'bi-custom', 'plugin.json'),
        JSON.stringify({ name: 'bi-custom', displayName: 'Builtin Custom', version: '1.0.0' }),
        'utf8',
      );
      await fs.writeFile(
        path.join(customBuiltinDir, 'bi-custom', 'keep.txt'),
        'builtin-ok',
        'utf8',
      );

      const srcDir = await sandbox.createPluginSource('override-p', {
        manifest: { name: 'override-p', displayName: 'Override P', version: '1.0.0' },
        files: { 'marker.txt': 'v1' },
      });
      await sandbox.writeConfig({ plugins: { 'override-p': { enabled: true } } });

      await mcp.initialize();
      const inst = await mcp.callTool('app_install_plugin', { source: srcDir });
      assert.equal(inst.structuredContent.ok, true);
      assert.equal(
        await fs.readFile(path.join(customPluginsDir, 'override-p', 'marker.txt'), 'utf8'),
        'v1',
      );

      const listRes = await mcp.callTool('app_list_plugins', {});
      assert.ok(listRes.structuredContent.plugins.some((p) => p.id === 'builtin:bi-custom'));
      assert.ok(listRes.structuredContent.plugins.some((p) => p.id === 'global:override-p'));

      await sandbox.createPluginSource('override-p', {
        targetDir: srcDir,
        manifest: { name: 'override-p', displayName: 'Override P', version: '2.0.0' },
        files: { 'marker.txt': 'v2' },
      });
      const updRes = await mcp.callTool('app_reinstall_plugin', {
        dir: 'override-p',
        scope: 'global',
      });
      assert.equal(updRes.structuredContent.ok, true);
      assert.equal(updRes.structuredContent.install.hotReload.reloaded, true);
      assert.equal(
        await fs.readFile(path.join(customPluginsDir, 'override-p', 'marker.txt'), 'utf8'),
        'v2',
      );
      assert.equal(
        await fs.readFile(path.join(customBuiltinDir, 'bi-custom', 'keep.txt'), 'utf8'),
        'builtin-ok',
      );
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T1-F7-03: Tilde (~/) home expansion via HOME/USERPROFILE works for local source hot-update', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      await sandbox.createPluginSource('tilde-src-v1', {
        targetDir: path.join(sandbox.homeDir, 'tilde-src-v1'),
        manifest: { name: 'tilde-p', displayName: 'Tilde Plugin', version: '1.0.0' },
        files: { 'marker.txt': 'v1' },
      });
      await sandbox.createPluginSource('tilde-src-v2', {
        targetDir: path.join(sandbox.homeDir, 'tilde-src-v2'),
        manifest: { name: 'tilde-p', displayName: 'Tilde Plugin', version: '2.0.0' },
        files: { 'marker.txt': 'v2' },
      });
      await sandbox.writeConfig({ plugins: { 'tilde-p': { enabled: true } } });

      await mcp.initialize();
      const inst = await mcp.callTool('install_plugin', {
        source: '~/tilde-src-v1',
        sourceType: 'local',
      });
      assert.equal(inst.isError, undefined);

      const upd = await mcp.callTool('install_plugin', {
        source: '~/tilde-src-v2',
        sourceType: 'local',
        overwrite: true,
      });
      assert.equal(upd.isError, undefined);
      assert.equal(upd.structuredContent.lastInstall.overwrote, true);
      assert.equal(upd.structuredContent.lastInstall.hotReload.reloaded, true);
      assert.equal(upd.structuredContent.lastInstall.hotReload.manualActionRequired, false);
      assert.equal(
        await fs.readFile(path.join(sandbox.globalPluginsDir, 'tilde-p', 'marker.txt'), 'utf8'),
        'v2',
      );
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T1-F7-04: Spaces and non-ASCII paths in sandbox and source succeed during false -> true hot-update', async () => {
    const sandbox = await createSandbox('agy e2e 测试 ');
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let watcher;
    try {
      const unicodeSrc = path.join(sandbox.sourcesDir, '插件 source 目录', 'unicode-p');
      await sandbox.createPluginSource('unicode-p', {
        targetDir: unicodeSrc,
        manifest: { name: 'unicode-p', displayName: 'Unicode Plugin 测试', version: '1.0.0' },
        files: { 'marker.txt': 'v1' },
      });
      await sandbox.writeConfig({ plugins: { 'unicode-p': { enabled: true } } });

      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: unicodeSrc });

      await sandbox.createPluginSource('unicode-p', {
        targetDir: unicodeSrc,
        manifest: { name: 'unicode-p', displayName: 'Unicode Plugin 测试', version: '2.0.0' },
        files: { 'marker.txt': 'v2' },
      });

      watcher = await sandbox.watchConfigTransitions({ dirName: 'unicode-p' });
      const res = await mcp.callTool('app_reinstall_plugin', { dir: 'unicode-p', scope: 'global' });
      const { enabledSequence } = await watcher.stop();
      watcher = null;

      assert.equal(res.structuredContent.ok, true);
      assert.equal(res.structuredContent.install.hotReload.reloaded, true);
      assert.deepEqual(enabledSequence, [true, false, true]);
      assert.equal(
        await fs.readFile(path.join(sandbox.globalPluginsDir, 'unicode-p', 'marker.txt'), 'utf8'),
        'v2',
      );
    } finally {
      if (watcher) await watcher.stop().catch(() => {});
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T1-F7-05: Local copy, npm mock registry, and offline GitHub sources all acquire and hot-reload cleanly', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let npmRegistry;
    try {
      const ghRepo = await createOfflineGitHubRepo({
        rootDir: sandbox.root,
        homeDir: sandbox.homeDir,
        owner: 't1-org',
        repo: 'gh-xplat',
        env: sandbox.env(),
        writeWorktree: async (workDir) => {
          await fs.writeFile(
            path.join(workDir, 'plugin.json'),
            JSON.stringify({ name: 'gh-xplat', displayName: 'GH XPlat', version: '1.0.0' }, null, 2),
          );
          await fs.writeFile(path.join(workDir, 'marker.txt'), 'gh-v1');
        },
      });

      npmRegistry = await startMockNpmRegistry({
        packages: {
          'npm-xplat-pkg': {
            latest: '1.0.0',
            versions: {
              '1.0.0': [
                {
                  name: 'package/plugin.json',
                  content: JSON.stringify({ name: 'npm-xplat', displayName: 'NPM XPlat', version: '1.0.0' }),
                },
                { name: 'package/marker.txt', content: 'npm-v1' },
              ],
            },
          },
        },
      });

      const localSrc = await sandbox.createPluginSource('local-xplat', {
        manifest: { name: 'local-xplat', displayName: 'Local XPlat', version: '1.0.0' },
        files: { 'marker.txt': 'local-v1' },
      });

      await sandbox.writeConfig({
        plugins: {
          'gh-xplat': { enabled: true },
          'npm-xplat': { enabled: true },
          'local-xplat': { enabled: true },
        },
      });

      await mcp.initialize();
      const ghInst = await mcp.callTool('app_install_plugin', {
        source: ghRepo.githubUrl,
        ref: 'main',
      });
      const npmInst = await mcp.callTool('app_install_plugin', {
        source: 'npm-xplat-pkg',
        sourceType: 'npm',
        registry: npmRegistry.url,
        targetDirName: 'npm-xplat',
      });
      const localInst = await mcp.callTool('app_install_plugin', {
        source: localSrc,
        sourceType: 'local',
        mode: 'copy',
      });
      assert.equal(ghInst.structuredContent.ok, true);
      assert.equal(npmInst.structuredContent.ok, true);
      assert.equal(localInst.structuredContent.ok, true);

      await ghRepo.commitAndPush(async (workDir) => {
        await fs.writeFile(
          path.join(workDir, 'plugin.json'),
          JSON.stringify({ name: 'gh-xplat', displayName: 'GH XPlat', version: '2.0.0' }, null, 2),
        );
        await fs.writeFile(path.join(workDir, 'marker.txt'), 'gh-v2');
      }, 'Bump gh-xplat to v2');

      npmRegistry.setPackage('npm-xplat-pkg', {
        latest: '2.0.0',
        versions: {
          '2.0.0': [
            {
              name: 'package/plugin.json',
              content: JSON.stringify({ name: 'npm-xplat', displayName: 'NPM XPlat', version: '2.0.0' }),
            },
            { name: 'package/marker.txt', content: 'npm-v2' },
          ],
        },
      });

      await sandbox.createPluginSource('local-xplat', {
        targetDir: localSrc,
        manifest: { name: 'local-xplat', displayName: 'Local XPlat', version: '2.0.0' },
        files: { 'marker.txt': 'local-v2' },
      });

      const ghUpd = await mcp.callTool('app_reinstall_plugin', { dir: 'gh-xplat', scope: 'global' });
      const npmUpd = await mcp.callTool('app_reinstall_plugin', { dir: 'npm-xplat', scope: 'global' });
      const localUpd = await mcp.callTool('app_reinstall_plugin', { dir: 'local-xplat', scope: 'global' });

      for (const [label, res] of [
        ['github', ghUpd],
        ['npm', npmUpd],
        ['local', localUpd],
      ]) {
        assert.equal(res.structuredContent.ok, true, `${label} update failed`);
        assert.equal(res.structuredContent.install.hotReload.reloaded, true, `${label} reloaded`);
        assert.equal(
          res.structuredContent.install.hotReload.manualActionRequired,
          false,
          `${label} manualActionRequired`,
        );
      }

      assert.equal(
        await fs.readFile(path.join(sandbox.globalPluginsDir, 'gh-xplat', 'marker.txt'), 'utf8'),
        'gh-v2',
      );
      assert.equal(
        await fs.readFile(path.join(sandbox.globalPluginsDir, 'npm-xplat', 'marker.txt'), 'utf8'),
        'npm-v2',
      );
      assert.equal(
        await fs.readFile(path.join(sandbox.globalPluginsDir, 'local-xplat', 'marker.txt'), 'utf8'),
        'local-v2',
      );
    } finally {
      if (npmRegistry) await npmRegistry.close();
      await mcp.close();
      await sandbox.cleanup();
    }
  });
});
