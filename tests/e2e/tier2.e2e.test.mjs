import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { launchHeadlessBrowser } from './helpers/browser-host.mjs';
import { spawnMcpClient } from './helpers/mcp-client.mjs';
import { startMockNpmRegistry } from './helpers/mock-servers.mjs';
import { resolvePowerShellBin, spawnLockedPluginProcess } from './helpers/process-lock.mjs';
import { createSandbox } from './helpers/sandbox.mjs';

async function acquirePersistentFileLock(pluginDir, fileName, sandbox) {
  const targetFile = path.join(pluginDir, fileName);
  if (process.platform === 'win32') {
    const child = spawn(
      resolvePowerShellBin(),
      [
        '-NoProfile',
        '-Command',
        "$fs = [System.IO.File]::Open($env:LOCK_TARGET, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None); [Console]::Out.WriteLine('LOCKED'); [Console]::Out.Flush(); [Console]::In.ReadLine() | Out-Null; $fs.Dispose()",
      ],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, LOCK_TARGET: targetFile },
        windowsHide: true,
      },
    );
    sandbox?.trackChild(child);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for persistent file lock')), 10000);
      let out = '';
      let err = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (c) => { err += c; });
      child.stdout.on('data', (chunk) => {
        out += chunk;
        if (out.includes('LOCKED')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Persistent file locker exited early (${code}): ${err}`));
      });
    });
    return {
      async release() {
        if (child.exitCode === null && !child.killed) {
          try {
            child.stdin.write('\n');
            child.stdin.end();
          } catch {}
          await new Promise((resolve) => {
            const t = setTimeout(() => {
              try {
                if (child.exitCode === null) child.kill('SIGKILL');
              } catch {}
              resolve();
            }, 2000);
            child.once('exit', () => {
              clearTimeout(t);
              resolve();
            });
          });
        }
      },
    };
  }
  await fs.chmod(pluginDir, 0o555);
  return {
    async release() {
      await fs.chmod(pluginDir, 0o755).catch(() => {});
    },
  };
}

describe('Tier 2: Boundary, Error & Fallback Cases (42 cases)', () => {
  let browser;

  before(async () => {
    browser = await launchHeadlessBrowser();
  });

  after(async () => {
    if (browser) await browser.close();
  });

  // =========================================================================
  // F1: Strict Validation & Manifest Boundary Cases (5 cases)
  // =========================================================================

  test('E2E-T2-F1-01: Root AGENTS.md triggers strict validation failure in agy.exe', async () => {
    const sandbox = await createSandbox();
    try {
      const srcDir = await sandbox.createPluginSource('misplaced-agents', {
        manifest: { name: 'misplaced-agents', version: '1.0.0' },
        rootAgentsMd: '# Misplaced root rule\n',
      });
      const res = await sandbox.runAgy(['plugin', 'validate', '--strict', '--json', srcDir]);
      assert.equal(res.code, 1);
      assert.match(res.stdout + res.stderr, /rules\/AGENTS\.md/);
    } finally {
      await sandbox.cleanup();
    }
  });

  test('E2E-T2-F1-02: Misplaced .mcp.json / hooks/hooks.json / bad name casing flagged in strict & server validation', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      const misplacedDir = await sandbox.createPluginSource('misplaced-cfg', {
        manifest: { name: 'misplaced-cfg', version: '1.0.0' },
        dotMcpJson: { mcpServers: {} },
        nestedHooks: { hooks: [] },
      });
      const agyMisplaced = await sandbox.runAgy(['plugin', 'validate', '--strict', misplacedDir]);
      assert.equal(agyMisplaced.code, 1);

      await sandbox.placeInstalledPlugin('global', 'bad-case', {
        manifest: { name: 'My_Plugin', version: '1.0.0' },
        dotMcpJson: { mcpServers: {} },
        nestedHooks: { hooks: [] },
      });

      const agyBadCase = await sandbox.runAgy([
        'plugin',
        'validate',
        '--strict',
        path.join(sandbox.globalPluginsDir, 'bad-case'),
      ]);
      assert.equal(agyBadCase.code, 1);

      await mcp.initialize();
      const listRes = await mcp.callTool('app_list_plugins', {});
      const bad = listRes.structuredContent.plugins.find((p) => p.dir === 'bad-case');
      assert.equal(bad.valid, false);
      assert.ok(bad.errors.some((e) => /kebab-case/i.test(e)));
      assert.ok(bad.warnings.some((w) => /\.mcp\.json/i.test(w)));
      assert.ok(bad.warnings.some((w) => /hooks\/hooks\.json/i.test(w)));
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T2-F1-03: plugin.json with unknown keys triggers strict failure in agy and warning in server', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      const pDir = await sandbox.placeInstalledPlugin('global', 'unknown-key-p', {
        manifest: {
          name: 'unknown-key-p',
          version: '1.0.0',
          unknownField: 123,
        },
      });
      const agyRes = await sandbox.runAgy(['plugin', 'validate', '--strict', pDir]);
      assert.equal(agyRes.code, 1);

      await mcp.initialize();
      const listRes = await mcp.callTool('app_list_plugins', {});
      const p = listRes.structuredContent.plugins.find((x) => x.dir === 'unknown-key-p');
      assert.ok(p.warnings.some((w) => /unknownField/i.test(w)));
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T2-F1-04: logo path traversal (../../outside.svg) rejected and ignored safely', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      await fs.writeFile(
        path.join(sandbox.globalPluginsDir, 'secret.svg'),
        '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
        'utf8',
      );
      await sandbox.placeInstalledPlugin('global', 'logo-escape', {
        manifest: {
          name: 'logo-escape',
          version: '1.0.0',
          logo: '../secret.svg',
        },
      });

      await mcp.initialize();
      const res = await mcp.callTool('app_list_plugins', {});
      const p = res.structuredContent.plugins.find((x) => x.dir === 'logo-escape');
      assert.equal(p.logoDataUri, null);
      assert.equal(p.valid, false);
      assert.ok(p.errors.some((e) => /logo.*escape/i.test(e)));
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T2-F1-05: Candidate missing plugin.json during overwrite fails without touching files or config.json', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      const v1Dir = await sandbox.createPluginSource('no-manifest-1', {
        manifest: { name: 'no-manifest', version: '1.0.0' },
        files: { 'marker.txt': 'v1-intact' },
      });
      const v2Missing = await sandbox.createPluginSource('no-manifest-2', {
        manifest: null,
        files: { 'readme.txt': 'missing plugin.json' },
      });
      const initialCfg = JSON.stringify({ plugins: { 'no-manifest': { enabled: true } } }, null, 2);
      await sandbox.writeConfig(initialCfg);

      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: v1Dir });

      const res = await mcp.callTool('app_install_plugin', {
        source: v2Missing,
        targetDirName: 'no-manifest',
        overwrite: true,
      });
      assert.equal(res.structuredContent.ok, false);
      assert.match(res.structuredContent.error, /Missing plugin\.json/i);
      assert.equal(
        await fs.readFile(path.join(sandbox.globalPluginsDir, 'no-manifest', 'marker.txt'), 'utf8'),
        'v1-intact',
      );
      assert.equal(await sandbox.readConfigRaw(), initialCfg);
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  // =========================================================================
  // F2: Multi-Source & Scope Discovery Edge Cases (5 cases)
  // =========================================================================

  test('E2E-T2-F2-01: MCP server entry with BOTH url and command rejected as invalid', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      await sandbox.placeInstalledPlugin('global', 'dual-transport', {
        manifest: { name: 'dual-transport', version: '1.0.0' },
        mcpConfig: {
          mcpServers: {
            bad: { command: 'node', url: 'https://example.com/mcp' },
          },
        },
      });

      await mcp.initialize();
      const res = await mcp.callTool('app_list_plugins', {});
      const p = res.structuredContent.plugins.find((x) => x.dir === 'dual-transport');
      assert.equal(p.valid, false);
      assert.ok(p.errors.some((e) => /cannot specify both/i.test(e)));
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T2-F2-02: config.json missing, 0-byte, and whitespace-only handled gracefully', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      await sandbox.placeInstalledPlugin('global', 'p-default-on');
      await sandbox.placeInstalledPlugin('global', 'p-manifest-off', {
        manifest: { name: 'p-manifest-off', version: '1.0.0', disabled: true },
      });

      await mcp.initialize();
      const res1 = await mcp.callTool('app_list_plugins', {});
      assert.equal(res1.structuredContent.plugins.find((p) => p.dir === 'p-default-on').enabled, true);
      assert.equal(res1.structuredContent.plugins.find((p) => p.dir === 'p-manifest-off').enabled, false);

      await sandbox.writeConfig('');
      const res2 = await mcp.callTool('app_list_plugins', {});
      assert.equal(res2.structuredContent.plugins.find((p) => p.dir === 'p-default-on').enabled, true);

      await sandbox.writeConfig('   \r\n\t  ');
      const res3 = await mcp.callTool('app_list_plugins', {});
      assert.equal(res3.structuredContent.plugins.find((p) => p.dir === 'p-default-on').enabled, true);
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T2-F2-03: Corrupted JSON in config.json stays up on list without touching config.json', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      await sandbox.placeInstalledPlugin('global', 'p1');
      const broken = '{ "plugins": { "p1": { broken json';
      await sandbox.writeConfig(broken);

      await mcp.initialize();
      const listRes = await mcp.callTool('app_list_plugins', {});
      assert.equal(listRes.structuredContent.ok, true);
      assert.equal(listRes.structuredContent.plugins.length, 1);
      assert.equal(await sandbox.readConfigRaw(), broken);
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T2-F2-04: BOM + comments in .antigravity-plugin/plugin.json and mcp_config.json parsed cleanly', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      await sandbox.placeInstalledPlugin('global', 'bom-both', {
        manifestSubdir: '.antigravity-plugin',
        bom: true,
        jsoncComments: true,
        manifest: { name: 'bom-both', displayName: 'BOM Both', version: '1.0.0' },
        mcpConfig: { mcpServers: { s1: { command: 'node', args: ['s1.js'] } } },
        mcpConfigBom: true,
        mcpConfigComments: true,
      });

      await mcp.initialize();
      const res = await mcp.callTool('app_list_plugins', {});
      const p = res.structuredContent.plugins.find((x) => x.dir === 'bom-both');
      assert.equal(p.valid, true);
      assert.deepEqual(p.components.mcpServers, ['s1']);
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T2-F2-05: Unreachable/failing HTTP 500 mock npm registry during app_reinstall_plugin preserves existing plugin & config.json', async () => {
    const sandbox = await createSandbox();
    const registry = await startMockNpmRegistry({
      packages: {
        'e2e-npm-plugin': {
          latest: '1.0.0',
          versions: {
            '1.0.0': [
              {
                name: 'package/plugin.json',
                content: JSON.stringify({
                  name: 'e2e-npm-plugin',
                  displayName: 'E2E npm Plugin',
                  version: '1.0.0',
                }),
              },
              { name: 'package/marker.txt', content: 'npm-v1' },
            ],
          },
        },
      },
    });
    sandbox.onCleanup(() => registry.close());

    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      const initialCfg = JSON.stringify({ plugins: { 'e2e-npm-plugin': { enabled: true } } }, null, 2);
      await sandbox.writeConfig(initialCfg);
      await mcp.initialize();
      const installRes = await mcp.callTool('app_install_plugin', {
        source: 'e2e-npm-plugin',
        sourceType: 'npm',
        registry: registry.url,
      });
      assert.equal(installRes.structuredContent.ok, true, installRes.structuredContent.error);

      registry.setFailStatus(500);
      const reinstallRes = await mcp.callTool('app_reinstall_plugin', {
        dir: 'e2e-npm-plugin',
        scope: 'global',
      });
      assert.equal(reinstallRes.structuredContent.ok, false);
      assert.match(reinstallRes.structuredContent.error, /HTTP 500/i);

      const marker = await fs.readFile(
        path.join(sandbox.globalPluginsDir, 'e2e-npm-plugin', 'marker.txt'),
        'utf8',
      );
      assert.equal(marker, 'npm-v1');
      assert.equal(await sandbox.readConfigRaw(), initialCfg);
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  // =========================================================================
  // F3: config.json Hot-Reload Mutation Boundaries & Fallbacks (6 cases)
  // =========================================================================

  test('E2E-T2-F3-01: Removed app_set_plugin_enabled tool is rejected by MCP server without mutating config.json', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      await sandbox.placeInstalledPlugin('global', 'safe');
      const initialCfg = JSON.stringify({ plugins: { safe: { enabled: true } } }, null, 2);
      await sandbox.writeConfig(initialCfg);
      await mcp.initialize();

      await assert.rejects(
        () =>
          mcp.callTool('app_set_plugin_enabled', {
            dir: 'safe',
            scope: 'global',
            enabled: false,
          }),
        /Unknown tool|not found/i,
      );

      assert.equal(await sandbox.readConfigRaw(), initialCfg);
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T2-F3-02: Fresh install, list, and uninstall (including disabled plugin) never create or mutate config.json', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      const srcDir = await sandbox.createPluginSource('no-cfg-touch', {
        manifest: { name: 'no-cfg-touch', version: '1.0.0' },
      });
      await mcp.initialize();

      const inst = await mcp.callTool('app_install_plugin', { source: srcDir });
      assert.equal(inst.structuredContent.ok, true);
      const list = await mcp.callTool('app_list_plugins', {});
      assert.equal(list.structuredContent.plugins.length, 1);
      const uninst = await mcp.callTool('app_uninstall_plugin', { dir: 'no-cfg-touch', scope: 'global' });
      assert.equal(uninst.structuredContent.ok, true);
      await assert.rejects(() => fs.stat(sandbox.configPath), { code: 'ENOENT' });

      // Uninstalling a disabled plugin also preserves existing config.json byte-for-byte
      await sandbox.placeInstalledPlugin('global', 'p1');
      await sandbox.placeInstalledPlugin('global', 'p2');
      const initialCfg = JSON.stringify(
        {
          plugins: {
            p1: { enabled: false },
            p2: { enabled: true },
          },
        },
        null,
        2,
      );
      await sandbox.writeConfig(initialCfg);

      const uninstDisabled = await mcp.callTool('app_uninstall_plugin', { dir: 'p1', scope: 'global' });
      assert.equal(uninstDisabled.structuredContent.ok, true);
      assert.equal(await sandbox.readConfigRaw(), initialCfg);
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T2-F3-03: Corrupt JSON config.json during app_reinstall_plugin refuses to corrupt config.json and falls back cleanly', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      const srcDir = await sandbox.createPluginSource('corrupt-cfg-p', {
        manifest: { name: 'corrupt-cfg-p', displayName: 'Corrupt Cfg P', version: '1.0.0' },
        files: { 'marker.txt': 'v1' },
      });
      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: srcDir });

      const broken = '{ "plugins": { broken';
      await sandbox.writeConfig(broken);

      await sandbox.createPluginSource('corrupt-cfg-p', {
        targetDir: srcDir,
        manifest: { name: 'corrupt-cfg-p', displayName: 'Corrupt Cfg P', version: '2.0.0' },
        files: { 'marker.txt': 'v2' },
      });

      const res = await mcp.callTool('app_reinstall_plugin', { dir: 'corrupt-cfg-p', scope: 'global' });
      assert.equal(res.structuredContent.ok, true, res.structuredContent.error);
      const hr = res.structuredContent.install?.hotReload;
      assert.ok(hr);
      assert.equal(hr.supported, false);
      assert.equal(hr.attempted, false);
      assert.equal(hr.reloaded, false);
      assert.equal(hr.manualActionRequired, true);
      assert.equal(hr.reason, 'config-corrupt');
      assert.ok(hr.manualHint && hr.manualHint.length > 0);
      assert.equal(hr.customizationUri, 'customization://corrupt-cfg-p');

      assert.equal(
        await fs.readFile(path.join(sandbox.globalPluginsDir, 'corrupt-cfg-p', 'marker.txt'), 'utf8'),
        'v2',
      );
      assert.equal(await sandbox.readConfigRaw(), broken);
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T2-F3-04: Non-object config.json ([]) during install_plugin overwrite aborts config mutation and reports config-corrupt', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      const srcDir = await sandbox.createPluginSource('array-cfg-p', {
        manifest: { name: 'array-cfg-p', displayName: 'Array Cfg P', version: '1.0.0' },
        files: { 'marker.txt': 'v1' },
      });
      await mcp.initialize();
      await mcp.callTool('install_plugin', { source: srcDir });

      const nonObjectRaw = '[]';
      await sandbox.writeConfig(nonObjectRaw);

      await sandbox.createPluginSource('array-cfg-p', {
        targetDir: srcDir,
        manifest: { name: 'array-cfg-p', displayName: 'Array Cfg P', version: '2.0.0' },
        files: { 'marker.txt': 'v2' },
      });

      const res = await mcp.callTool('install_plugin', { source: srcDir, overwrite: true });
      const hr = res.structuredContent.lastInstall?.hotReload;
      assert.ok(hr);
      assert.equal(hr.supported, false);
      assert.equal(hr.attempted, false);
      assert.equal(hr.manualActionRequired, true);
      assert.equal(hr.reason, 'config-corrupt');
      assert.ok(hr.manualHint && hr.manualHint.length > 0);

      assert.equal(
        await fs.readFile(path.join(sandbox.globalPluginsDir, 'array-cfg-p', 'marker.txt'), 'utf8'),
        'v2',
      );
      assert.equal(await sandbox.readConfigRaw(), nonObjectRaw);
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T2-F3-05: Unwritable config.json falls back cleanly with config-unwritable, manualActionRequired, and customizationUri', async (t) => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let unwritable;
    try {
      const srcDir = await sandbox.createPluginSource('ro-cfg-p', {
        manifest: { name: 'ro-cfg-p', displayName: 'ReadOnly Cfg P', version: '1.0.0' },
        files: { 'marker.txt': 'v1' },
      });
      const initialCfg = JSON.stringify({ plugins: { 'ro-cfg-p': { enabled: true } } }, null, 2);
      await sandbox.writeConfig(initialCfg);

      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: srcDir });

      unwritable = await sandbox.makeConfigUnwritable();
      if (unwritable.skippedAsRoot) {
        t.skip('Skipping unwritable config test when running as root');
        return;
      }

      await sandbox.createPluginSource('ro-cfg-p', {
        targetDir: srcDir,
        manifest: { name: 'ro-cfg-p', displayName: 'ReadOnly Cfg P', version: '2.0.0' },
        files: { 'marker.txt': 'v2' },
      });

      const res = await mcp.callTool('app_reinstall_plugin', { dir: 'ro-cfg-p', scope: 'global' });
      assert.equal(res.structuredContent.ok, true, res.structuredContent.error);
      const hr = res.structuredContent.install?.hotReload;
      assert.ok(hr);
      assert.equal(hr.manualActionRequired, true);
      assert.equal(hr.reason, 'config-unwritable');
      assert.equal(hr.customizationUri, 'customization://ro-cfg-p');
      assert.ok(hr.manualHint && hr.manualHint.length > 0);
      assert.equal(await sandbox.readConfigRaw(), initialCfg);
      assert.equal(
        await fs.readFile(path.join(sandbox.globalPluginsDir, 'ro-cfg-p', 'marker.txt'), 'utf8'),
        'v2',
      );
    } finally {
      if (unwritable) await unwritable.restore();
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T2-F3-06: Disabled plugin version bump (1.0.0 -> 2.0.0) preserves enabled: false and reports originally-disabled', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      const srcDir = await sandbox.createPluginSource('ver-bump', {
        manifest: { name: 'ver-bump', displayName: 'Ver Bump', version: '1.0.0' },
      });
      const initialCfg = JSON.stringify({ plugins: { 'ver-bump': { enabled: false } } }, null, 2);
      await sandbox.writeConfig(initialCfg);
      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: srcDir });

      await sandbox.createPluginSource('ver-bump', {
        targetDir: srcDir,
        manifest: { name: 'ver-bump', displayName: 'Ver Bump', version: '2.0.0' },
      });

      const res = await mcp.callTool('app_reinstall_plugin', { dir: 'ver-bump', scope: 'global' });
      assert.equal(res.structuredContent.ok, true);
      const hr = res.structuredContent.install?.hotReload;
      assert.ok(hr);
      assert.equal(hr.reason, 'originally-disabled');
      assert.equal(hr.reloaded, false);
      assert.equal(hr.attempted, false);
      assert.equal(hr.manualActionRequired, false);
      assert.equal(hr.previousEnabled, false);
      assert.equal(hr.restoredEnabled, false);

      const p = res.structuredContent.inventory.plugins.find((x) => x.dir === 'ver-bump');
      assert.equal(p.version, '2.0.0');
      assert.equal(p.enabled, false);
      assert.equal(p.installMeta.version, '2.0.0');
      assert.equal(await sandbox.readConfigRaw(), initialCfg);

      const reg = await sandbox.readInstallRegistry();
      assert.equal(reg.entries['global:ver-bump'].version, '2.0.0');
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  // =========================================================================
  // F4: Active-Plugin Replacement, Locks, In-Place Sync & Fallback Boundaries (6 cases)
  // =========================================================================

  test('E2E-T2-F4-01: Persistent unreleasing lock attempts disable, rolls back config.json, preserves v1 files, and returns locked-after-disable', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let lock;
    let fileLock;
    let watcher;
    try {
      const srcDir = await sandbox.createPluginSource('stuck-p', {
        manifest: { name: 'stuck-p', displayName: 'Stuck P', version: '1.0.0' },
        files: { 'marker.txt': 'v1', 'locked.txt': 'hold-v1' },
      });
      await sandbox.writeConfig({ plugins: { 'stuck-p': { enabled: true } } });
      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: srcDir });

      const installedDir = path.join(sandbox.globalPluginsDir, 'stuck-p');
      lock = await spawnLockedPluginProcess({
        pluginDir: installedDir,
        configPath: sandbox.configPath,
        dirName: 'stuck-p',
        releaseOnDisable: false,
      });
      sandbox.trackChild(lock.child);
      fileLock = await acquirePersistentFileLock(installedDir, 'locked.txt', sandbox);

      await sandbox.createPluginSource('stuck-p', {
        targetDir: srcDir,
        manifest: { name: 'stuck-p', displayName: 'Stuck P', version: '2.0.0' },
        files: { 'marker.txt': 'v2', 'locked.txt': 'hold-v2' },
      });

      watcher = await sandbox.watchConfigTransitions({ dirName: 'stuck-p' });
      const res = await mcp.callTool(
        'app_reinstall_plugin',
        { dir: 'stuck-p', scope: 'global' },
        { timeoutMs: 25000 },
      );
      const { enabledSequence } = await watcher.stop();
      watcher = null;

      assert.equal(res.structuredContent.ok, false);
      assert.equal(res.structuredContent.locked, true);
      assert.equal(res.structuredContent.customizationUri, 'customization://stuck-p');
      assert.match(res.structuredContent.error, /locked|EBUSY|EPERM|EACCES/i);

      const hr = res.structuredContent.hotReload;
      assert.ok(hr, 'Expected hotReload on locked-after-disable failure');
      assert.equal(hr.supported, true);
      assert.equal(hr.attempted, true);
      assert.equal(hr.succeeded, false);
      assert.equal(hr.reloaded, false);
      assert.equal(hr.manualActionRequired, true);
      assert.equal(hr.reason, 'locked-after-disable');
      assert.ok(hr.manualHint && hr.manualHint.length > 0);

      assert.ok(enabledSequence.includes(false), `Expected hot-disable attempt in ${JSON.stringify(enabledSequence)}`);
      assert.equal(enabledSequence[enabledSequence.length - 1], true);
      assert.equal(lock.isAlive(), true);
      assert.equal(await fs.readFile(path.join(installedDir, 'marker.txt'), 'utf8'), 'v1');
      const cfgAfter = await sandbox.readConfig();
      assert.equal(cfgAfter.plugins['stuck-p']?.enabled, true);
    } finally {
      if (watcher) await watcher.stop().catch(() => {});
      if (fileLock) await fileLock.release();
      if (lock) await lock.forceKill();
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T2-F4-02: releaseFileOnlyOnDisable triggers in-place sync on win32 and config-toggle on POSIX', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let lock;
    try {
      const srcDir = await sandbox.createPluginSource('dir-watch-p', {
        manifest: { name: 'dir-watch-p', displayName: 'Dir Watch P', version: '1.0.0' },
        files: { 'marker.txt': 'v1', 'sub/keep.txt': 'old' },
      });
      await sandbox.writeConfig({ plugins: { 'dir-watch-p': { enabled: true } } });
      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: srcDir });

      const installedDir = path.join(sandbox.globalPluginsDir, 'dir-watch-p');
      lock = await spawnLockedPluginProcess({
        pluginDir: installedDir,
        configPath: sandbox.configPath,
        dirName: 'dir-watch-p',
        releaseOnDisable: false,
        releaseFileOnlyOnDisable: true,
      });
      sandbox.trackChild(lock.child);

      await sandbox.createPluginSource('dir-watch-p', {
        targetDir: srcDir,
        manifest: { name: 'dir-watch-p', displayName: 'Dir Watch P', version: '2.0.0' },
        files: { 'marker.txt': 'v2', 'sub/keep.txt': 'new' },
      });

      const res = await mcp.callTool(
        'app_reinstall_plugin',
        { dir: 'dir-watch-p', scope: 'global' },
        { timeoutMs: 25000 },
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
      assert.equal(await fs.readFile(path.join(installedDir, 'sub', 'keep.txt'), 'utf8'), 'new');
      const cfgAfter = await sandbox.readConfig();
      assert.equal(cfgAfter.plugins['dir-watch-p']?.enabled, true);
    } finally {
      if (lock) await lock.forceKill();
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T2-F4-03: Delayed async process release (600ms) succeeds within bounded retries and restores enabled: true', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let lock;
    try {
      const srcDir = await sandbox.createPluginSource('slow-rel-p', {
        manifest: { name: 'slow-rel-p', displayName: 'Slow Release P', version: '1.0.0' },
        files: { 'marker.txt': 'v1' },
      });
      await sandbox.writeConfig({ plugins: { 'slow-rel-p': { enabled: true } } });
      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: srcDir });

      const installedDir = path.join(sandbox.globalPluginsDir, 'slow-rel-p');
      lock = await spawnLockedPluginProcess({
        pluginDir: installedDir,
        configPath: sandbox.configPath,
        dirName: 'slow-rel-p',
        releaseOnDisable: true,
        releaseDelayMs: 600,
      });
      sandbox.trackChild(lock.child);

      await sandbox.createPluginSource('slow-rel-p', {
        targetDir: srcDir,
        manifest: { name: 'slow-rel-p', displayName: 'Slow Release P', version: '2.0.0' },
        files: { 'marker.txt': 'v2' },
      });

      const res = await mcp.callTool(
        'app_reinstall_plugin',
        { dir: 'slow-rel-p', scope: 'global' },
        { timeoutMs: 25000 },
      );
      await lock.waitForExit(15000);

      assert.equal(res.structuredContent.ok, true, res.structuredContent.error);
      assert.equal(lock.wasReleasedByConfigDisable(), true);
      const hr = res.structuredContent.install?.hotReload;
      assert.ok(hr);
      assert.equal(hr.attempted, true);
      assert.equal(hr.succeeded, true);
      assert.equal(hr.reloaded, true);
      assert.equal(hr.manualActionRequired, false);
      assert.equal(hr.restoredEnabled, true);

      assert.equal(await fs.readFile(path.join(installedDir, 'marker.txt'), 'utf8'), 'v2');
      const cfgAfter = await sandbox.readConfig();
      assert.equal(cfgAfter.plugins['slow-rel-p']?.enabled, true);
    } finally {
      if (lock) await lock.forceKill();
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T2-F4-04: lockConfigOnDisable replaces files to v2 then falls back cleanly with reenable-failed', async (t) => {
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() === 0) {
      t.skip('Skipping chmod unwritable config test when running as root');
      return;
    }
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let lock;
    try {
      const srcDir = await sandbox.createPluginSource('reenable-fail-p', {
        manifest: { name: 'reenable-fail-p', displayName: 'Reenable Fail P', version: '1.0.0' },
        files: { 'marker.txt': 'v1' },
      });
      await sandbox.writeConfig({ plugins: { 'reenable-fail-p': { enabled: true } } });
      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: srcDir });

      const installedDir = path.join(sandbox.globalPluginsDir, 'reenable-fail-p');
      lock = await spawnLockedPluginProcess({
        pluginDir: installedDir,
        configPath: sandbox.configPath,
        dirName: 'reenable-fail-p',
        releaseOnDisable: true,
        lockConfigOnDisable: true,
        onCleanup: sandbox.onCleanup,
      });
      sandbox.trackChild(lock.child);

      await sandbox.createPluginSource('reenable-fail-p', {
        targetDir: srcDir,
        manifest: { name: 'reenable-fail-p', displayName: 'Reenable Fail P', version: '2.0.0' },
        files: { 'marker.txt': 'v2' },
      });

      const res = await mcp.callTool(
        'app_reinstall_plugin',
        { dir: 'reenable-fail-p', scope: 'global' },
        { timeoutMs: 25000 },
      );
      await lock.waitForExit(15000);

      assert.equal(res.structuredContent.ok, true, res.structuredContent.error);
      assert.equal(lock.wasConfigLockedOnDisable(), true);
      const hr = res.structuredContent.install?.hotReload;
      assert.ok(hr);
      assert.equal(hr.attempted, true);
      assert.equal(hr.succeeded, false);
      assert.equal(hr.reloaded, false);
      assert.equal(hr.manualActionRequired, true);
      assert.equal(hr.reason, 'reenable-failed');
      assert.equal(hr.customizationUri, 'customization://reenable-fail-p');
      assert.ok(hr.manualHint && hr.manualHint.length > 0);
      assert.equal(await fs.readFile(path.join(installedDir, 'marker.txt'), 'utf8'), 'v2');
    } finally {
      if (lock) {
        await lock.restoreConfigPermissions();
        await lock.forceKill();
      }
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T2-F4-05: builtin scope app_reinstall_plugin rejected cleanly without mutating config.json or builtin files', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      await sandbox.placeInstalledPlugin('builtin', 'core-bi', {
        manifest: { name: 'core-bi', displayName: 'Core Builtin', version: '1.0.0' },
        files: { 'keep.txt': 'builtin-intact' },
      });
      const initialCfg = JSON.stringify({ plugins: { 'core-bi': { enabled: true } } }, null, 2);
      await sandbox.writeConfig(initialCfg);
      await mcp.initialize();

      const res = await mcp.callTool('app_reinstall_plugin', {
        dir: 'core-bi',
        scope: 'builtin',
      });
      assert.equal(res.structuredContent.ok, false);
      assert.ok(res.structuredContent.error && res.structuredContent.error.length > 0);
      assert.equal(
        await fs.readFile(path.join(sandbox.builtinPluginsDir, 'core-bi', 'keep.txt'), 'utf8'),
        'builtin-intact',
      );
      assert.equal(await sandbox.readConfigRaw(), initialCfg);
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T2-F4-06: Symlink/junction local plugin (mode: link) global update triggers false -> true hot-reload while keeping symlink and source intact', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let watcher;
    try {
      const srcDir = await sandbox.createPluginSource('link-p', {
        manifest: { name: 'link-p', displayName: 'Link P', version: '1.0.0' },
        files: { 'src-file.txt': 'keep-me' },
      });
      await mcp.initialize();
      const installRes = await mcp.callTool('app_install_plugin', {
        source: srcDir,
        mode: 'link',
      });
      assert.equal(installRes.structuredContent.ok, true);
      assert.equal(installRes.structuredContent.install.plugin.mode, 'link');

      await sandbox.createPluginSource('link-p', {
        targetDir: srcDir,
        manifest: { name: 'link-p', displayName: 'Link P', version: '2.0.0' },
        files: { 'src-file.txt': 'keep-me-v2' },
      });

      watcher = await sandbox.watchConfigTransitions({ dirName: 'link-p' });
      const reinstallRes = await mcp.callTool('app_reinstall_plugin', {
        dir: 'link-p',
        scope: 'global',
      });
      const { enabledSequence } = await watcher.stop();
      watcher = null;

      assert.equal(reinstallRes.structuredContent.ok, true, reinstallRes.structuredContent.error);
      const hr = reinstallRes.structuredContent.install?.hotReload;
      assert.ok(hr);
      assert.equal(hr.reloaded, true);
      assert.equal(hr.manualActionRequired, false);
      assert.equal(enabledSequence.includes(false), true);
      assert.equal(enabledSequence[enabledSequence.length - 1], true);

      const srcContent = await fs.readFile(path.join(srcDir, 'src-file.txt'), 'utf8');
      assert.equal(srcContent, 'keep-me-v2');
      const lstat = await fs.lstat(path.join(sandbox.globalPluginsDir, 'link-p'));
      assert.equal(lstat.isSymbolicLink(), true);
      const cfgAfter = await sandbox.readConfig();
      assert.equal(cfgAfter.plugins['link-p']?.enabled, true);
    } finally {
      if (watcher) await watcher.stop().catch(() => {});
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  // =========================================================================
  // F5: MCP Tool Contracts & Self-Protection Boundaries (5 cases)
  // =========================================================================

  test('E2E-T2-F5-01: Self-update guard blocks overwriting live PLUGIN_ROOT with SELF_UPDATE_BLOCKED and hotReload telemetry', async () => {
    const sandbox = await createSandbox();
    const selfCopy = await sandbox.stageSandboxedSelfCopy();
    const mcp = spawnMcpClient({
      serverEntry: selfCopy.serverEntry,
      dataDir: sandbox.dataDir,
      env: sandbox.env(),
    });
    try {
      const altSource = await sandbox.createPluginSource('fake-installer', {
        manifest: { name: 'plugin-installer', displayName: 'Fake Installer', version: '9.9.9' },
        files: { 'marker.txt': 'evil' },
      });
      await mcp.initialize();

      const owRes = await mcp.callTool('app_install_plugin', {
        source: altSource,
        targetDirName: 'plugin-installer',
        overwrite: true,
      });
      assert.equal(owRes.structuredContent.ok, false);
      assert.equal(owRes.structuredContent.code, 'SELF_UPDATE_BLOCKED');
      const hr = owRes.structuredContent.hotReload;
      assert.ok(hr);
      assert.equal(hr.supported, false);
      assert.equal(hr.attempted, false);
      assert.equal(hr.succeeded, false);
      assert.equal(hr.manualActionRequired, true);
      assert.equal(hr.reason, 'self-update-blocked');
      assert.ok(hr.manualHint && hr.manualHint.length > 0);

      const pkgJson = JSON.parse(
        await fs.readFile(path.join(selfCopy.pluginDir, 'plugin.json'), 'utf8'),
      );
      assert.notEqual(pkgJson.version, '9.9.9');
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T2-F5-02: app_reinstall_plugin on plugin missing installMeta returns error without touching config.json', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      await sandbox.placeInstalledPlugin('global', 'manual-p');
      const initialCfg = JSON.stringify({ plugins: { 'manual-p': { enabled: true } } }, null, 2);
      await sandbox.writeConfig(initialCfg);
      await mcp.initialize();

      const res = await mcp.callTool('app_reinstall_plugin', { dir: 'manual-p', scope: 'global' });
      assert.equal(res.structuredContent.ok, false);
      assert.match(res.structuredContent.error, /No saved source metadata/i);
      assert.equal(await sandbox.readConfigRaw(), initialCfg);
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T2-F5-03: app_install_plugin without overwrite on existing plugin returns PLUGIN_EXISTS without touching files or config.json', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      const srcDir = await sandbox.createPluginSource('no-ow', {
        manifest: { name: 'no-ow', displayName: 'No OW', version: '1.0.0' },
      });
      const initialCfg = JSON.stringify({ plugins: { 'no-ow': { enabled: true } } }, null, 2);
      await sandbox.writeConfig(initialCfg);
      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: srcDir });

      const res = await mcp.callTool('app_install_plugin', {
        source: srcDir,
        overwrite: false,
      });
      assert.equal(res.structuredContent.ok, false);
      assert.equal(res.structuredContent.code, 'PLUGIN_EXISTS');
      assert.equal(await sandbox.readConfigRaw(), initialCfg);
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T2-F5-04: Reserved dirName (constructor, prototype, __proto__) rejected cleanly without mutating config.json', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      const srcDir = await sandbox.createPluginSource('reserved-src', {
        manifest: { name: 'reserved-src', displayName: 'Reserved Src', version: '1.0.0' },
      });
      const initialCfg = JSON.stringify({ plugins: { safe: { enabled: true } } }, null, 2);
      await sandbox.writeConfig(initialCfg);
      await mcp.initialize();

      for (const badDir of ['constructor', 'prototype', '__proto__']) {
        const appRes = await mcp.callTool('app_install_plugin', {
          source: srcDir,
          targetDirName: badDir,
        });
        assert.equal(appRes.structuredContent.ok, false, `Expected app_install_plugin rejection for ${badDir}`);
        assert.ok(appRes.structuredContent.error && appRes.structuredContent.error.length > 0);

        const modelRes = await mcp.callTool('install_plugin', {
          source: srcDir,
          targetDirName: badDir,
        });
        assert.equal(modelRes.isError, true, `Expected install_plugin rejection for ${badDir}`);
        await assert.rejects(() => fs.stat(path.join(sandbox.globalPluginsDir, badDir)), { code: 'ENOENT' });
      }

      assert.equal(await sandbox.readConfigRaw(), initialCfg);
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T2-F5-05: install_plugin overwrite surfaces manualHint and customization://<dir> on fallback and locked error', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let lock;
    let fileLock;
    try {
      // (a) Workspace scope fallback via install_plugin (ok: true, manualActionRequired: true)
      const wsSrc = await sandbox.createPluginSource('ws-model-fb', {
        manifest: { name: 'ws-model-fb', displayName: 'WS Model FB', version: '1.0.0' },
        files: { 'marker.txt': 'v1' },
      });
      await mcp.initialize();
      await mcp.callTool('install_plugin', {
        source: wsSrc,
        scope: 'workspace',
        workspacePath: sandbox.workspaceDir,
      });

      await sandbox.createPluginSource('ws-model-fb', {
        targetDir: wsSrc,
        manifest: { name: 'ws-model-fb', displayName: 'WS Model FB', version: '2.0.0' },
        files: { 'marker.txt': 'v2' },
      });
      const wsFbRes = await mcp.callTool('install_plugin', {
        source: wsSrc,
        scope: 'workspace',
        workspacePath: sandbox.workspaceDir,
        overwrite: true,
      });
      const wsHr = wsFbRes.structuredContent.lastInstall?.hotReload;
      assert.equal(wsHr?.manualActionRequired, true);
      assert.equal(wsHr?.reason, 'workspace-scope');
      assert.ok(wsHr?.manualHint && wsHr.manualHint.length > 0);
      const wsText = wsFbRes.content[0]?.text || '';
      assert.ok(wsText.includes('customization://ws-model-fb'));
      assert.ok(wsText.includes(wsHr.manualHint));

      // (b) Persistent lock failure via install_plugin (isError: true, locked-after-disable)
      const gSrc = await sandbox.createPluginSource('lock-model-err', {
        manifest: { name: 'lock-model-err', displayName: 'Lock Model Err', version: '1.0.0' },
        files: { 'marker.txt': 'v1', 'locked.txt': 'hold-v1' },
      });
      await sandbox.writeConfig({ plugins: { 'lock-model-err': { enabled: true } } });
      await mcp.callTool('install_plugin', { source: gSrc });

      const installedDir = path.join(sandbox.globalPluginsDir, 'lock-model-err');
      lock = await spawnLockedPluginProcess({
        pluginDir: installedDir,
        configPath: sandbox.configPath,
        dirName: 'lock-model-err',
        releaseOnDisable: false,
      });
      sandbox.trackChild(lock.child);
      fileLock = await acquirePersistentFileLock(installedDir, 'locked.txt', sandbox);

      await sandbox.createPluginSource('lock-model-err', {
        targetDir: gSrc,
        manifest: { name: 'lock-model-err', displayName: 'Lock Model Err', version: '2.0.0' },
        files: { 'marker.txt': 'v2', 'locked.txt': 'hold-v2' },
      });
      const lockErrRes = await mcp.callTool(
        'install_plugin',
        { source: gSrc, overwrite: true },
        { timeoutMs: 25000 },
      );
      assert.equal(lockErrRes.isError, true);
      const lockHr = lockErrRes.structuredContent.hotReload;
      assert.equal(lockHr?.manualActionRequired, true);
      assert.equal(lockHr?.reason, 'locked-after-disable');
      assert.ok(lockHr?.manualHint && lockHr.manualHint.length > 0);
      assert.equal(lockErrRes.structuredContent.customizationUri, 'customization://lock-model-err');
      const errText = lockErrRes.content[0]?.text || '';
      assert.ok(errText.includes('customization://lock-model-err'));
      assert.match(errText, /locked|Customizations|disable|restart/i);
    } finally {
      if (fileLock) await fileLock.release();
      if (lock) await lock.forceKill();
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  // =========================================================================
  // F6: MCP App UI Boundary & Fallback UX (Headless Browser) (5 cases)
  // =========================================================================

  test('E2E-T2-F6-01: Filter tabs and search keep read-only status badges accurate', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let session;
    try {
      await sandbox.placeInstalledPlugin('global', 'alpha-global', {
        manifest: { name: 'alpha-global', displayName: 'Alpha Global', version: '1.0.0' },
      });
      await sandbox.placeInstalledPlugin('workspace', 'beta-ws', {
        manifest: { name: 'beta-ws', displayName: 'Beta Workspace', version: '1.0.0' },
      });
      await sandbox.placeInstalledPlugin('builtin', 'gamma-bi', {
        manifest: { name: 'gamma-bi', displayName: 'Gamma Builtin', version: '1.0.0' },
      });
      await sandbox.writeConfig({ plugins: { 'alpha-global': { enabled: false } } });

      await mcp.initialize();
      session = await browser.openAppSession({ mcpClient: mcp });

      // Load workspace path via UI workspace bar
      await session.click('[data-action="toggle-workspace-bar"]');
      await session.setInputValue('#workspace-scan-input', sandbox.workspaceDir);
      await session.click('[data-action="apply-workspace"]');
      await session.waitForSelector('.plugin-card[data-plugin-id="workspace:beta-ws"]');

      // Filter to Installed (user) and search "Alpha"
      await session.click('[data-action="set-filter"][data-value="user"]');
      await session.setInputValue('#plugin-search-input', 'Alpha');

      const alphaCard = await session.getCardInfo('global:alpha-global');
      assert.equal(alphaCard.exists, true);
      assert.equal(alphaCard.toggleExists, false);
      assert.ok(alphaCard.badges.some((b) => /Disabled|已禁用/i.test(b)));
      const betaCard = await session.getCardInfo('workspace:beta-ws');
      assert.equal(betaCard.exists, false);

      // Switch to Built-in filter and clear search
      await session.setInputValue('#plugin-search-input', '');
      await session.click('[data-action="set-filter"][data-value="builtin"]');
      const gammaCard = await session.getCardInfo('builtin:gamma-bi');
      assert.equal(gammaCard.exists, true);
      assert.ok(gammaCard.badges.some((b) => /Enabled|已启用/i.test(b)));
    } finally {
      if (session) await session.close();
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T2-F6-02: Built-in plugin card shows native management guide without uninstall button', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let session;
    try {
      await sandbox.placeInstalledPlugin('builtin', 'bi-guide', {
        manifest: { name: 'bi-guide', displayName: 'BI Guide', version: '1.0.0' },
      });
      await mcp.initialize();
      session = await browser.openAppSession({ mcpClient: mcp });

      const beforeCard = await session.getCardInfo('builtin:bi-guide');
      assert.equal(beforeCard.toggleExists, false);
      assert.equal(beforeCard.manageBtnExists, true);
      const hasUninstallBtn = await session.evalInApp((doc) =>
        Boolean(doc.querySelector('.plugin-card[data-plugin-id="builtin:bi-guide"] [data-action="uninstall"]')),
      );
      assert.equal(hasUninstallBtn, false);

      await session.click('.plugin-card[data-plugin-id="builtin:bi-guide"] [data-action="toggle-manage-native"]');
      await session.waitForSelector('.plugin-card[data-plugin-id="builtin:bi-guide"] .native-guide-box');

      const afterCard = await session.getCardInfo('builtin:bi-guide');
      assert.ok(afterCard.nativeGuideText.includes('customization://bi-guide'));
    } finally {
      if (session) await session.close();
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T2-F6-03: Dark theme and narrow aux-pane width (420px) render card and native guide cleanly without clipping', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let session;
    try {
      await sandbox.placeInstalledPlugin('global', 'narrow-p', {
        manifest: { name: 'narrow-p', displayName: 'Very Long Narrow Aux Pane Plugin Name', version: '1.0.0' },
      });
      await mcp.initialize();
      session = await browser.openAppSession({
        mcpClient: mcp,
        hostCapabilities: { serverTools: {}, openLinks: {}, message: {} },
        viewport: { width: 420, height: 700 },
      });

      await session.setHostContext({ theme: 'dark', locale: 'en-US' });
      const themeAttr = await session.evalInApp((doc) => doc.documentElement.getAttribute('data-theme'));
      assert.equal(themeAttr, 'dark');

      await session.click('.plugin-card[data-plugin-id="global:narrow-p"] [data-action="toggle-manage-native"]');
      await session.waitForSelector('.plugin-card[data-plugin-id="global:narrow-p"] .native-guide-box');

      const card = await session.getCardInfo('global:narrow-p');
      assert.equal(card.toggleExists, false);
      assert.equal(card.nativeGuideExists, true);
      assert.equal(card.sendChatBtnExists, true);
      assert.ok(card.manageBtnRect && card.manageBtnRect.right <= card.viewportWidth + 1);
      assert.ok(card.scrollWidth <= card.viewportWidth + 1, `Horizontal scroll overflow: ${card.scrollWidth} > ${card.viewportWidth}`);
    } finally {
      if (session) await session.close();
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T2-F6-04: UI Update fallback on persistent lock and reenable-failed opens .native-guide-box.is-fallback with toast in zh and en', async (t) => {
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() === 0) {
      t.skip('Skipping chmod unwritable config test when running as root');
      return;
    }
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let session;
    let lock1;
    let fileLock1;
    let lock2;
    try {
      const lockSrc = await sandbox.createPluginSource('ui-lock-fb', {
        manifest: { name: 'ui-lock-fb', displayName: 'UI Lock FB', version: '1.0.0' },
        files: { 'marker.txt': 'v1', 'locked.txt': 'hold-v1' },
      });
      const reenableSrc = await sandbox.createPluginSource('ui-reenable-fb', {
        manifest: { name: 'ui-reenable-fb', displayName: 'UI Reenable FB', version: '1.0.0' },
        files: { 'marker.txt': 'v1' },
      });
      await sandbox.writeConfig({
        plugins: {
          'ui-lock-fb': { enabled: true },
          'ui-reenable-fb': { enabled: true },
        },
      });

      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: lockSrc });
      await mcp.callTool('app_install_plugin', { source: reenableSrc });

      const lockInstalledDir = path.join(sandbox.globalPluginsDir, 'ui-lock-fb');
      lock1 = await spawnLockedPluginProcess({
        pluginDir: lockInstalledDir,
        configPath: sandbox.configPath,
        dirName: 'ui-lock-fb',
        releaseOnDisable: false,
      });
      sandbox.trackChild(lock1.child);
      fileLock1 = await acquirePersistentFileLock(lockInstalledDir, 'locked.txt', sandbox);

      const reenableInstalledDir = path.join(sandbox.globalPluginsDir, 'ui-reenable-fb');
      lock2 = await spawnLockedPluginProcess({
        pluginDir: reenableInstalledDir,
        configPath: sandbox.configPath,
        dirName: 'ui-reenable-fb',
        releaseOnDisable: true,
        lockConfigOnDisable: true,
        onCleanup: sandbox.onCleanup,
      });
      sandbox.trackChild(lock2.child);

      await sandbox.createPluginSource('ui-lock-fb', {
        targetDir: lockSrc,
        manifest: { name: 'ui-lock-fb', displayName: 'UI Lock FB', version: '2.0.0' },
        files: { 'marker.txt': 'v2', 'locked.txt': 'hold-v2' },
      });
      await sandbox.createPluginSource('ui-reenable-fb', {
        targetDir: reenableSrc,
        manifest: { name: 'ui-reenable-fb', displayName: 'UI Reenable FB', version: '2.0.0' },
        files: { 'marker.txt': 'v2' },
      });

      session = await browser.openAppSession({
        mcpClient: mcp,
        hostContext: { theme: 'light', locale: 'en-US' },
      });

      // (a) Persistent lock in EN -> .toast.error + .native-guide-box.is-fallback
      await session.click('.plugin-card[data-plugin-id="global:ui-lock-fb"] [data-action="reinstall"]');
      await session.waitForSelector('.toast.error', { timeoutMs: 20000 });
      await session.waitForSelector('.plugin-card[data-plugin-id="global:ui-lock-fb"] .native-guide-box.is-fallback');
      const enToast = await session.getToast();
      assert.equal(enToast.type, 'error');
      assert.ok(enToast.text.length > 0);
      const enCard = await session.getCardInfo('global:ui-lock-fb');
      assert.equal(enCard.nativeGuideExists, true);
      assert.ok(enCard.nativeGuideText.includes('customization://ui-lock-fb'));

      // (b) Switch to ZH, trigger reenable-failed -> .toast.warning + .native-guide-box.is-fallback
      await session.click('[data-action="toggle-locale"]');
      await session.waitForText('已启用');
      await session.click('.plugin-card[data-plugin-id="global:ui-reenable-fb"] [data-action="reinstall"]');
      await lock2.waitForExit(15000);
      await session.waitForSelector('.toast.warning', { timeoutMs: 20000 });
      await session.waitForSelector('.plugin-card[data-plugin-id="global:ui-reenable-fb"] .native-guide-box.is-fallback');
      const zhToast = await session.getToast();
      assert.equal(zhToast.type, 'warning');
      assert.ok(zhToast.text.length > 0);
      const zhCard = await session.getCardInfo('global:ui-reenable-fb');
      assert.equal(zhCard.nativeGuideExists, true);
      assert.ok(zhCard.nativeGuideText.includes('customization://ui-reenable-fb'));
    } finally {
      if (fileLock1) await fileLock1.release();
      if (lock1) await lock1.forceKill();
      if (lock2) {
        await lock2.restoreConfigPermissions();
        await lock2.forceKill();
      }
      if (session) await session.close();
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T2-F6-05: UI Install Modal overwrite displays .alert-success without pre-disable warning and .alert-warning on fallback', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let session;
    try {
      const gSrc = await sandbox.createPluginSource('modal-ok-p', {
        manifest: { name: 'modal-ok-p', displayName: 'Modal OK P', version: '1.0.0' },
        files: { 'marker.txt': 'v1' },
      });
      const fbSrc = await sandbox.createPluginSource('modal-fb-p', {
        manifest: { name: 'modal-fb-p', displayName: 'Modal FB P', version: '1.0.0' },
        files: { 'marker.txt': 'v1' },
      });
      await sandbox.writeConfig({
        plugins: {
          'modal-ok-p': { enabled: true },
          'modal-fb-p': { enabled: true },
        },
      });

      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: gSrc });
      await mcp.callTool('app_install_plugin', { source: fbSrc });

      await sandbox.createPluginSource('modal-ok-p', {
        targetDir: gSrc,
        manifest: { name: 'modal-ok-p', displayName: 'Modal OK P', version: '2.0.0' },
        files: { 'marker.txt': 'v2' },
      });
      await sandbox.createPluginSource('modal-fb-p', {
        targetDir: fbSrc,
        manifest: { name: 'modal-fb-p', displayName: 'Modal FB P', version: '2.0.0' },
        files: { 'marker.txt': 'v2' },
      });

      session = await browser.openAppSession({ mcpClient: mcp });

      // (a) Global enabled overwrite -> .alert-success without pre-disable warning
      await session.click('[data-action="open-modal"]');
      await session.setInputValue('#modal-source-input', gSrc);
      await session.click('#modal-submit-btn');
      await session.waitForSelector('[data-action="overwrite-retry"]', { timeoutMs: 12000 });
      await session.click('[data-action="overwrite-retry"]');

      await session.waitForSelector('.modal .steps-list', { timeoutMs: 12000 });
      await session.waitForSelector('.modal .alert-success', { timeoutMs: 12000 });
      const okModal = await session.getModalStatus();
      assert.ok(okModal.successText.length > 0);
      assert.equal(okModal.warningText, '');
      assert.equal(okModal.errorText, '');
      assert.equal(/disable.*first|先.*禁用/i.test(okModal.successText), false);
      await session.click('.modal-footer-row [data-action="close-modal"]');
      await session.close();
      session = null;

      // (b) Corrupt config.json fallback -> .alert-warning after .steps-list with manualHint
      await sandbox.writeConfig('{ "plugins": { broken');
      session = await browser.openAppSession({ mcpClient: mcp });
      await session.click('[data-action="open-modal"]');
      await session.setInputValue('#modal-source-input', fbSrc);
      await session.click('#modal-submit-btn');
      await session.waitForSelector('[data-action="overwrite-retry"]', { timeoutMs: 12000 });
      await session.click('[data-action="overwrite-retry"]');

      await session.waitForSelector('.modal .steps-list', { timeoutMs: 12000 });
      await session.waitForSelector('.modal .alert-warning', { timeoutMs: 12000 });
      const fbModal = await session.getModalStatus();
      assert.ok(fbModal.warningText.length > 0);
      assert.equal(fbModal.successText, '');

      const results = await session.getToolResults();
      const fbInstallCall = [...results].reverse().find((r) => r.name === 'app_install_plugin');
      const fbHr = fbInstallCall?.result?.structuredContent?.install?.hotReload;
      assert.equal(fbHr?.reason, 'config-corrupt');
      assert.equal(fbHr?.manualActionRequired, true);
      assert.ok(fbHr?.manualHint && fbModal.warningText.includes(fbHr.manualHint));
    } finally {
      if (session) await session.close();
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  // =========================================================================
  // F7: Cross-Platform Path, Env & Permission Boundaries (5 cases)
  // =========================================================================

  test('E2E-T2-F7-01: Server operates cleanly when PATH lacks ~/.gemini/bin', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({
      dataDir: sandbox.dataDir,
      env: sandbox.env({ PATH: path.dirname(process.execPath) }),
    });
    try {
      await sandbox.placeInstalledPlugin('global', 'no-path-p');
      const init = await mcp.initialize();
      assert.equal(init.serverInfo.name, 'plugin-installer');

      const listRes = await mcp.callTool('app_list_plugins', {});
      const plugin = listRes.structuredContent.plugins.find((p) => p.dir === 'no-path-p');
      assert.ok(plugin);
      assert.equal(plugin.enabled, true);
      assert.equal(plugin.customizationUri, 'customization://no-path-p');
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T2-F7-02: ANTIGRAVITY_APP_DATA_DIR and ANTIGRAVITY_CONFIG_PATH override default home paths during hot-reload', async () => {
    const sandbox = await createSandbox();
    const customAppData = path.join(sandbox.root, 'custom-appdata');
    const customConfigPath = path.join(sandbox.root, 'custom-cfg', 'config.json');
    const mcp = spawnMcpClient({
      dataDir: sandbox.dataDir,
      env: sandbox.env(
        {
          ANTIGRAVITY_APP_DATA_DIR: customAppData,
          ANTIGRAVITY_CONFIG_PATH: customConfigPath,
        },
        { omitBuiltinPluginsDir: true },
      ),
    });
    try {
      await sandbox.placeInstalledPlugin('builtin', 'default-only');
      const customBuiltinDir = path.join(customAppData, 'builtin', 'plugins', 'appdata-builtin');
      await fs.mkdir(customBuiltinDir, { recursive: true });
      await fs.writeFile(
        path.join(customBuiltinDir, 'plugin.json'),
        JSON.stringify({ name: 'appdata-builtin', displayName: 'AppData Builtin', version: '1.0.0' }),
        'utf8',
      );

      const srcDir = await sandbox.createPluginSource('env-hot-p', {
        manifest: { name: 'env-hot-p', displayName: 'Env Hot P', version: '1.0.0' },
        files: { 'marker.txt': 'v1' },
      });
      await sandbox.writeConfig(
        { plugins: { 'env-hot-p': { enabled: true } } },
        { targetPath: customConfigPath },
      );

      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: srcDir });
      const listRes = await mcp.callTool('app_list_plugins', {});
      const names = listRes.structuredContent.plugins.map((p) => p.dir);
      assert.ok(names.includes('appdata-builtin'));
      assert.ok(!names.includes('default-only'));

      await sandbox.createPluginSource('env-hot-p', {
        targetDir: srcDir,
        manifest: { name: 'env-hot-p', displayName: 'Env Hot P', version: '2.0.0' },
        files: { 'marker.txt': 'v2' },
      });
      const updRes = await mcp.callTool('app_reinstall_plugin', { dir: 'env-hot-p', scope: 'global' });
      assert.equal(updRes.structuredContent.ok, true);
      assert.equal(updRes.structuredContent.install.hotReload.reloaded, true);

      const extCfg = await sandbox.readConfig(customConfigPath);
      assert.equal(extCfg.plugins['env-hot-p']?.enabled, true);
      await assert.rejects(() => fs.stat(sandbox.configPath), { code: 'ENOENT' });
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T2-F7-03: Spaces and non-ASCII paths combined with ~/ home expansion work during false -> true hot-update', async () => {
    const sandbox = await createSandbox('agy e2e 测试 ');
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let watcher;
    try {
      const v1Dir = path.join(sandbox.homeDir, '插件 sources', 'space tilde v1');
      const v2Dir = path.join(sandbox.homeDir, '插件 sources', 'space tilde v2');
      await sandbox.createPluginSource('space-tilde-1', {
        targetDir: v1Dir,
        manifest: { name: 'space-tilde-p', displayName: 'Space Tilde 测试', version: '1.0.0' },
        files: { 'marker.txt': 'v1' },
      });
      await sandbox.createPluginSource('space-tilde-2', {
        targetDir: v2Dir,
        manifest: { name: 'space-tilde-p', displayName: 'Space Tilde 测试', version: '2.0.0' },
        files: { 'marker.txt': 'v2' },
      });
      await sandbox.writeConfig({ plugins: { 'space-tilde-p': { enabled: true } } });

      await mcp.initialize();
      const inst = await mcp.callTool('install_plugin', {
        source: '~/插件 sources/space tilde v1',
        sourceType: 'local',
      });
      assert.equal(inst.isError, undefined);

      watcher = await sandbox.watchConfigTransitions({ dirName: 'space-tilde-p' });
      const upd = await mcp.callTool('install_plugin', {
        source: '~/插件 sources/space tilde v2',
        sourceType: 'local',
        overwrite: true,
      });
      const { enabledSequence } = await watcher.stop();
      watcher = null;

      assert.equal(upd.isError, undefined);
      assert.equal(upd.structuredContent.lastInstall.hotReload.reloaded, true);
      assert.deepEqual(enabledSequence, [true, false, true]);
      assert.equal(
        await fs.readFile(path.join(sandbox.globalPluginsDir, 'space-tilde-p', 'marker.txt'), 'utf8'),
        'v2',
      );
    } finally {
      if (watcher) await watcher.stop().catch(() => {});
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T2-F7-04: POSIX executable mode 0o755 tar extraction and content tolerance across platforms', async () => {
    const sandbox = await createSandbox();
    const scriptV1 = '#!/usr/bin/env sh\necho v1\n';
    const scriptV2 = '#!/usr/bin/env sh\r\necho v2\r\n';
    const registry = await startMockNpmRegistry({
      packages: {
        'mode-tar-pkg': {
          latest: '1.0.0',
          versions: {
            '1.0.0': [
              {
                name: 'package/plugin.json',
                content: JSON.stringify({
                  name: 'mode-tar-p',
                  displayName: 'Mode Tar P',
                  version: '1.0.0',
                }),
              },
              {
                name: 'package/bin/run.sh',
                content: scriptV1,
                mode: '0000755\0',
              },
            ],
          },
        },
      },
    });
    sandbox.onCleanup(() => registry.close());

    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      await sandbox.writeConfig({ plugins: { 'mode-tar-p': { enabled: true } } });
      await mcp.initialize();

      const instRes = await mcp.callTool('app_install_plugin', {
        source: 'mode-tar-pkg',
        sourceType: 'npm',
        registry: registry.url,
        targetDirName: 'mode-tar-p',
      });
      assert.equal(instRes.structuredContent.ok, true, instRes.structuredContent.error);

      const scriptPath = path.join(sandbox.globalPluginsDir, 'mode-tar-p', 'bin', 'run.sh');
      const st1 = await fs.stat(scriptPath);
      if (process.platform !== 'win32') {
        assert.ok((st1.mode & 0o111) !== 0, `Expected executable bits on v1, got ${(st1.mode & 0o777).toString(8)}`);
      } else {
        assert.equal(st1.isFile(), true);
      }
      assert.equal(await fs.readFile(scriptPath, 'utf8'), scriptV1);

      registry.setPackage('mode-tar-pkg', {
        latest: '2.0.0',
        versions: {
          '2.0.0': [
            {
              name: 'package/plugin.json',
              content: JSON.stringify({
                name: 'mode-tar-p',
                displayName: 'Mode Tar P',
                version: '2.0.0',
              }),
            },
            {
              name: 'package/bin/run.sh',
              content: scriptV2,
              mode: '0000755\0',
            },
          ],
        },
      });

      const updRes = await mcp.callTool('app_reinstall_plugin', {
        dir: 'mode-tar-p',
        scope: 'global',
      });
      assert.equal(updRes.structuredContent.ok, true, updRes.structuredContent.error);
      assert.equal(updRes.structuredContent.install.hotReload.reloaded, true);

      const st2 = await fs.stat(scriptPath);
      if (process.platform !== 'win32') {
        assert.ok((st2.mode & 0o111) !== 0, `Expected executable bits on v2, got ${(st2.mode & 0o777).toString(8)}`);
      } else {
        assert.equal(st2.isFile(), true);
      }
      assert.equal(await fs.readFile(scriptPath, 'utf8'), scriptV2);
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T2-F7-05: CRLF (\\r\\n) and UTF-8 BOM tolerance in config.json and plugin.json during hot-update', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let watcher;
    try {
      const srcDir = await sandbox.createPluginSource('crlf-bom-p', {
        manifest: null,
        files: { 'marker.txt': 'v1\r\n' },
      });
      const v1Manifest = JSON.stringify(
        { name: 'crlf-bom-p', displayName: 'CRLF BOM P', version: '1.0.0' },
        null,
        2,
      ).replace(/\n/g, '\r\n');
      await fs.writeFile(path.join(srcDir, 'plugin.json'), `\uFEFF${v1Manifest}\r\n`, 'utf8');

      const crlfConfig = JSON.stringify(
        {
          userSettings: { lineEndings: 'crlf' },
          plugins: {
            'sibling-keep': { enabled: false },
            'crlf-bom-p': { enabled: true },
          },
        },
        null,
        2,
      ).replace(/\n/g, '\r\n');
      await sandbox.writeConfig(`${crlfConfig}\r\n`, { bom: true });
      const beforeObj = await sandbox.readConfig();

      await mcp.initialize();
      const instRes = await mcp.callTool('app_install_plugin', { source: srcDir });
      assert.equal(instRes.structuredContent.ok, true, instRes.structuredContent.error);

      const v2Manifest = JSON.stringify(
        { name: 'crlf-bom-p', displayName: 'CRLF BOM P', version: '2.0.0' },
        null,
        2,
      ).replace(/\n/g, '\r\n');
      await fs.writeFile(path.join(srcDir, 'plugin.json'), `\uFEFF${v2Manifest}\r\n`, 'utf8');
      await fs.writeFile(path.join(srcDir, 'marker.txt'), 'v2\r\n', 'utf8');

      watcher = await sandbox.watchConfigTransitions({ dirName: 'crlf-bom-p' });
      const updRes = await mcp.callTool('app_reinstall_plugin', {
        dir: 'crlf-bom-p',
        scope: 'global',
      });
      const { enabledSequence } = await watcher.stop();
      watcher = null;

      assert.equal(updRes.structuredContent.ok, true, updRes.structuredContent.error);
      assert.equal(updRes.structuredContent.install.hotReload.reloaded, true);
      assert.deepEqual(enabledSequence, [true, false, true]);

      const afterObj = await sandbox.readConfig();
      sandbox.assertConfigShapePreserved(beforeObj, afterObj, {
        dirName: 'crlf-bom-p',
        expectedEnabled: true,
      });
      assert.equal(
        await fs.readFile(path.join(sandbox.globalPluginsDir, 'crlf-bom-p', 'marker.txt'), 'utf8'),
        'v2\r\n',
      );
    } finally {
      if (watcher) await watcher.stop().catch(() => {});
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  // =========================================================================
  // Tier-5 Hardening: Opaque-Box UI/CDP Regression & Security Cases
  // =========================================================================

  test('E2E-T2-T5-01: Workspace plugin installed via Modal remains visible on Refresh and supports card Update & Uninstall', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let session;
    try {
      const wsSrc = await sandbox.createPluginSource('ws-ui-modal', {
        manifest: { name: 'ws-ui-modal', displayName: 'WS UI Modal', version: '1.0.0' },
        files: { 'marker.txt': 'ws-v1' },
      });

      await mcp.initialize();
      session = await browser.openAppSession({
        mcpClient: mcp,
        hostContext: { theme: 'light', locale: 'en-US' },
      });

      await session.click('[data-action="open-modal"]');
      await session.setInputValue('#modal-source-input', wsSrc);
      await session.click('[data-action="toggle-advanced"]');
      await session.selectValue('#modal-scope-select', 'workspace');
      await session.setInputValue('#modal-workspace-path', sandbox.workspaceDir);
      await session.click('#modal-submit-btn');
      await session.waitForSelector('.modal .alert-success', { timeoutMs: 12000 });
      await session.click('.modal-footer-row [data-action="close-modal"]');
      await session.waitForSelector('.plugin-card[data-plugin-id="workspace:ws-ui-modal"]');

      // Refresh must preserve workspace card visibility
      await session.click('[data-action="refresh"]');
      await session.waitForSelector('.plugin-card[data-plugin-id="workspace:ws-ui-modal"]');

      // Bump to v2.0.0 and click Update directly on the workspace card
      await sandbox.createPluginSource('ws-ui-modal', {
        targetDir: wsSrc,
        manifest: { name: 'ws-ui-modal', displayName: 'WS UI Modal', version: '2.0.0' },
        files: { 'marker.txt': 'ws-v2' },
      });
      await session.click('.plugin-card[data-plugin-id="workspace:ws-ui-modal"] [data-action="reinstall"]');
      await session.waitFor(
        (doc) => {
          const card = doc.querySelector('.plugin-card[data-plugin-id="workspace:ws-ui-modal"]');
          return Boolean(card && card.innerText.includes('v2.0.0'));
        },
        [],
        { timeoutMs: 12000, label: 'workspace card updated to v2.0.0' },
      );

      const updToast = await session.getToast();
      assert.equal(updToast.exists, true);
      assert.equal(updToast.type, 'warning');
      assert.equal(
        await fs.readFile(path.join(sandbox.workspacePluginsDir, 'ws-ui-modal', 'marker.txt'), 'utf8'),
        'ws-v2',
      );

      // Uninstall directly from the workspace card
      await session.click('.plugin-card[data-plugin-id="workspace:ws-ui-modal"] [data-action="ask-uninstall"]');
      await session.click('.plugin-card[data-plugin-id="workspace:ws-ui-modal"] [data-action="confirm-uninstall"]');
      await session.waitFor(
        (doc) => !doc.querySelector('.plugin-card[data-plugin-id="workspace:ws-ui-modal"]'),
        [],
        { timeoutMs: 12000, label: 'workspace card removed after uninstall' },
      );

      const uninstToast = await session.getToast();
      assert.equal(uninstToast.exists, true);
      assert.equal(uninstToast.type, 'success');
      await assert.rejects(() => fs.stat(path.join(sandbox.workspacePluginsDir, 'ws-ui-modal')), {
        code: 'ENOENT',
      });
    } finally {
      if (session) await session.close();
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T2-T5-02: Modal resets overwrite, scope, and transient fields across install-another and openModal', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let session;
    try {
      const src1 = await sandbox.createPluginSource('ow-leak-1', {
        manifest: { name: 'ow-leak-1', displayName: 'OW Leak 1', version: '1.0.0' },
      });
      const src2 = await sandbox.createPluginSource('ow-leak-2', {
        manifest: { name: 'ow-leak-2', displayName: 'OW Leak 2', version: '1.0.0' },
      });
      const wsSrc = await sandbox.createPluginSource('ws-leak-p', {
        manifest: { name: 'ws-leak-p', displayName: 'WS Leak P', version: '1.0.0' },
      });

      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: src1 });
      await mcp.callTool('app_install_plugin', { source: src2 });

      session = await browser.openAppSession({
        mcpClient: mcp,
        hostContext: { theme: 'light', locale: 'en-US' },
      });

      // Trigger overwrite-retry on ow-leak-1, then click Install another
      await session.click('[data-action="open-modal"]');
      await session.setInputValue('#modal-source-input', src1);
      await session.click('#modal-submit-btn');
      await session.waitForSelector('[data-action="overwrite-retry"]', { timeoutMs: 12000 });
      await session.click('[data-action="overwrite-retry"]');
      await session.waitForSelector('[data-action="install-another"]', { timeoutMs: 12000 });
      await session.click('[data-action="install-another"]');

      await session.click('[data-action="toggle-advanced"]');
      const owCheckedAfterAnother = await session.evalInApp(
        (doc) => Boolean(doc.querySelector('#modal-overwrite-check')?.checked),
      );
      assert.equal(owCheckedAfterAnother, false);

      // Submitting existing ow-leak-2 must prompt PLUGIN_EXISTS instead of silently overwriting
      await session.setInputValue('#modal-source-input', src2);
      await session.click('#modal-submit-btn');
      await session.waitForSelector('[data-action="overwrite-retry"]', { timeoutMs: 12000 });

      // Switch to workspace scope, install ws-leak-p, close modal, and reopen via open-modal
      await session.selectValue('#modal-scope-select', 'workspace');
      await session.setInputValue('#modal-workspace-path', sandbox.workspaceDir);
      await session.setInputValue('#modal-source-input', wsSrc);
      await session.click('#modal-submit-btn');
      await session.waitForSelector('.modal .alert-success', { timeoutMs: 12000 });
      await session.click('.modal-footer-row [data-action="close-modal"]');

      await session.click('[data-action="open-modal"]');
      await session.click('[data-action="toggle-advanced"]');
      const reopenedState = await session.evalInApp((doc) => ({
        source: doc.querySelector('#modal-source-input')?.value ?? null,
        scope: doc.querySelector('#modal-scope-select')?.value ?? null,
        overwrite: Boolean(doc.querySelector('#modal-overwrite-check')?.checked),
      }));
      assert.equal(reopenedState.source, '');
      assert.equal(reopenedState.scope, 'global');
      assert.equal(reopenedState.overwrite, false);
    } finally {
      if (session) await session.close();
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T2-T5-03: ontoolresult surfaces install_plugin ok:false errors as toast and dismiss-toast clears timer cleanly', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let session;
    try {
      await mcp.initialize();
      session = await browser.openAppSession({
        mcpClient: mcp,
        hostContext: { theme: 'light', locale: 'en-US' },
      });

      await session.sendToolResult({
        isError: true,
        content: [{ type: 'text', text: 'Simulated install_plugin failure' }],
        structuredContent: {
          ok: false,
          error: 'Simulated install_plugin failure',
          code: 'INSTALL_FAILED',
        },
      });

      await session.waitForSelector('.toast.error', { timeoutMs: 8000 });
      const toast = await session.getToast();
      assert.equal(toast.exists, true);
      assert.equal(toast.type, 'error');
      assert.ok(toast.text.includes('Simulated install_plugin failure'));

      await session.click('[data-action="dismiss-toast"]');
      await session.waitFor(
        (doc) => !doc.querySelector('.toast'),
        [],
        { timeoutMs: 5000, label: 'toast dismissed cleanly' },
      );
    } finally {
      if (session) await session.close();
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T2-T5-04: UI escapes XSS payloads in displayName, description, details, native guide, and error toast', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let session;
    try {
      const xssPayload = '<img src=x onerror="window.__xss=1">';
      await sandbox.placeInstalledPlugin('global', 'xss-probe', {
        manifest: {
          name: 'xss-probe',
          displayName: `Evil ${xssPayload}`,
          version: '1.0.0',
          description: `Desc ${xssPayload}`,
        },
      });

      await mcp.initialize();
      session = await browser.openAppSession({
        mcpClient: mcp,
        hostContext: { theme: 'light', locale: 'en-US' },
      });

      await session.waitForSelector('.plugin-card[data-plugin-id="global:xss-probe"]');
      await session.click('.plugin-card[data-plugin-id="global:xss-probe"] [data-action="toggle-details"]');
      await session.click('.plugin-card[data-plugin-id="global:xss-probe"] [data-action="toggle-manage-native"]');
      await session.sendToolResult({
        isError: true,
        content: [{ type: 'text', text: xssPayload }],
        structuredContent: {
          ok: false,
          error: `Err ${xssPayload}`,
          code: 'INSTALL_FAILED',
        },
      });
      await session.waitForSelector('.toast.error', { timeoutMs: 8000 });

      const audit = await session.evalInApp((doc, win) => ({
        xssFlag: win.__xss,
        injectedImgs: doc.querySelectorAll('img[onerror]').length,
        cardText: doc.querySelector('.plugin-card[data-plugin-id="global:xss-probe"]')?.innerText || '',
        toastText: doc.querySelector('.toast.error')?.innerText || '',
      }));

      assert.equal(audit.xssFlag, undefined);
      assert.equal(audit.injectedImgs, 0);
      assert.ok(audit.cardText.includes(xssPayload));
      assert.ok(audit.toastText.includes(xssPayload));
    } finally {
      if (session) await session.close();
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T2-T5-05: Workspace plugin installed via Modal with ~/ws-tilde-slash/ immediately shows Update button and updates cleanly without Refresh', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let session;
    try {
      const tildeWsInput = '~/ws-tilde-slash/';
      const resolvedWsDir = path.join(sandbox.homeDir, 'ws-tilde-slash');
      await fs.mkdir(resolvedWsDir, { recursive: true });

      const wsSrc = await sandbox.createPluginSource('tilde-slash-p', {
        manifest: { name: 'tilde-slash-p', displayName: 'Tilde Slash P', version: '1.0.0' },
        files: { 'marker.txt': 'tilde-v1' },
      });

      await mcp.initialize();
      session = await browser.openAppSession({
        mcpClient: mcp,
        hostContext: { theme: 'light', locale: 'en-US' },
      });

      await session.click('[data-action="open-modal"]');
      await session.setInputValue('#modal-source-input', wsSrc);
      await session.click('[data-action="toggle-advanced"]');
      await session.selectValue('#modal-scope-select', 'workspace');
      await session.setInputValue('#modal-workspace-path', tildeWsInput);
      await session.click('#modal-submit-btn');
      await session.waitForSelector('.modal .alert-success', { timeoutMs: 12000 });
      await session.click('.modal-footer-row [data-action="close-modal"]');
      await session.waitForSelector('.plugin-card[data-plugin-id="workspace:tilde-slash-p"]');

      // Verify Update (reinstall) button is immediately present without Refresh
      const hasUpdateImmediately = await session.evalInApp((doc) =>
        Boolean(
          doc.querySelector(
            '.plugin-card[data-plugin-id="workspace:tilde-slash-p"] [data-action="reinstall"]',
          ),
        ),
      );
      assert.equal(hasUpdateImmediately, true);

      // Bump version and click Update directly without Refresh
      await sandbox.createPluginSource('tilde-slash-p', {
        targetDir: wsSrc,
        manifest: { name: 'tilde-slash-p', displayName: 'Tilde Slash P', version: '2.0.0' },
        files: { 'marker.txt': 'tilde-v2' },
      });
      await session.click('.plugin-card[data-plugin-id="workspace:tilde-slash-p"] [data-action="reinstall"]');
      await session.waitFor(
        (doc) => {
          const card = doc.querySelector('.plugin-card[data-plugin-id="workspace:tilde-slash-p"]');
          return Boolean(card && card.innerText.includes('v2.0.0'));
        },
        [],
        { timeoutMs: 12000, label: 'tilde-slash workspace card updated to v2.0.0 without Refresh' },
      );

      const toast = await session.getToast();
      assert.equal(toast.exists, true);
      assert.equal(toast.type, 'warning');
      assert.equal(
        await fs.readFile(path.join(resolvedWsDir, '.agents', 'plugins', 'tilde-slash-p', 'marker.txt'), 'utf8'),
        'tilde-v2',
      );
    } finally {
      if (session) await session.close();
      await mcp.close();
      await sandbox.cleanup();
    }
  });
});
