import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { launchHeadlessBrowser } from './helpers/browser-host.mjs';
import { spawnMcpClient } from './helpers/mcp-client.mjs';
import { createOfflineGitHubRepo, startMockNpmRegistry } from './helpers/mock-servers.mjs';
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

function extractAgyPluginEntry(stdout, dirName) {
  const parsed = JSON.parse(stdout);
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.plugins)
      ? parsed.plugins
      : [];
  return list.find((p) => p.name === dirName || p.dir === dirName) || null;
}

describe('Tier 3: Cross-Feature Pairwise Interactions (14 cases)', () => {
  let browser;

  before(async () => {
    browser = await launchHeadlessBrowser();
  });

  after(async () => {
    if (browser) await browser.close();
  });

  test('E2E-T3-01 (F1+F2): Strict validation + BOM .gemini-plugin/plugin.json + v2.35.1 fields + rules/AGENTS.md', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      const srcDir = await sandbox.createPluginSource('gemini-v235', {
        manifestSubdir: '.gemini-plugin',
        bom: true,
        manifest: {
          name: 'gemini-v235',
          displayName: 'Gemini v2.35.1',
          version: '1.0.0',
          category: 'developer-tools',
          extensions: ['ext-one'],
        },
        rules: { 'AGENTS.md': '# Proper rule\n' },
        mcpConfig: { mcpServers: { tool: { command: 'node', args: ['srv.js'] } } },
        sidecars: { dirs: { worker: { command: 'node', args: ['worker.js'] } } },
      });

      const agyRes = await sandbox.runAgy(['plugin', 'validate', '--strict', '--json', srcDir]);
      assert.equal(agyRes.code, 0, `${agyRes.stderr}\n${agyRes.stdout}`);
      const agyJson = JSON.parse(agyRes.stdout);
      assert.deepEqual(
        (agyJson.findings || []).filter((f) => f.severity !== 'note'),
        [],
      );

      await mcp.initialize();
      const installRes = await mcp.callTool('app_install_plugin', { source: srcDir });
      assert.equal(installRes.structuredContent.ok, true);
      const hr = installRes.structuredContent.install?.hotReload;
      assert.ok(hr);
      assert.equal(hr.supported, true);
      assert.equal(hr.succeeded, true);
      assert.equal(hr.reloaded, false);
      assert.equal(hr.manualActionRequired, false);
      assert.equal(hr.reason, 'fresh-install');

      const p = installRes.structuredContent.inventory.plugins.find((x) => x.dir === 'gemini-v235');
      assert.equal(p.valid, true);
      assert.ok(p.components.rules.includes('AGENTS'));
      assert.ok(p.components.sidecars.includes('worker'));
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T3-02 (F2+F3): BOM JSONC config.json read-only parsing + agy CLI parity', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      await sandbox.placeInstalledPlugin('global', 'bom-cfg-p');
      const rawJsonc = `// JSONC header\n{\n  "userSettings": { "telemetry": false },\n  "sidecars": { "worker": { "enabled": true } },\n  "plugins": {\n    "bom-cfg-p": { "enabled": false, },\n  },\n}\n`;
      await sandbox.writeConfig(rawJsonc, { bom: true });

      await mcp.initialize();
      const res = await mcp.callTool('app_list_plugins', {});
      const plugin = res.structuredContent.plugins.find((p) => p.dir === 'bom-cfg-p');
      assert.equal(plugin.enabled, false);
      assert.equal(plugin.customizationUri, 'customization://bom-cfg-p');

      // config.json must stay completely untouched
      const afterRaw = await sandbox.readConfigRaw();
      assert.equal(afterRaw, `\uFEFF${rawJsonc}`);

      // Verify BOM strict JSON parity with host agy CLI (agy strips BOM on strict JSON)
      const bomJson = JSON.stringify(
        {
          userSettings: { telemetry: false },
          sidecars: { worker: { enabled: true } },
          plugins: { 'bom-cfg-p': { enabled: false } },
        },
        null,
        2,
      );
      await sandbox.writeConfig(bomJson, { bom: true });
      const res2 = await mcp.callTool('app_list_plugins', {});
      const plugin2 = res2.structuredContent.plugins.find((p) => p.dir === 'bom-cfg-p');
      assert.equal(plugin2.enabled, false);

      const agyList = await sandbox.runAgy(['plugin', 'list', '--json']);
      assert.equal(agyList.code, 0, agyList.stderr);
      const agyEntry = extractAgyPluginEntry(agyList.stdout, 'bom-cfg-p');
      assert.ok(agyEntry);
      assert.equal(agyEntry.enabled, false);
      assert.equal(await sandbox.readConfigRaw(), `\uFEFF${bomJson}`);
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T3-03 (F3+F4): manifest.name !== dir + Headless Edge native guide uses customization://<dir>', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let session;
    try {
      await sandbox.placeInstalledPlugin('global', 'alias-dir', {
        manifest: {
          name: 'real-name',
          displayName: 'Real Name Aliased',
          version: '1.0.0',
        },
      });
      await sandbox.writeConfig({ plugins: { 'alias-dir': { enabled: false } } });
      await mcp.initialize();
      session = await browser.openAppSession({
        mcpClient: mcp,
        hostCapabilities: { serverTools: {}, openLinks: {}, message: {} },
      });

      const card = await session.getCardInfo('global:alias-dir');
      assert.equal(card.toggleExists, false);
      assert.ok(card.badges.includes('Disabled'));

      await session.click('.plugin-card[data-plugin-id="global:alias-dir"] [data-action="toggle-manage-native"]');
      await session.waitForSelector('.plugin-card[data-plugin-id="global:alias-dir"] .native-guide-box');

      const guideCard = await session.getCardInfo('global:alias-dir');
      assert.ok(guideCard.nativeGuideText.includes('customization://alias-dir'));
      assert.equal(guideCard.nativeGuideText.includes('customization://real-name'), false);

      const agyList = await sandbox.runAgy(['plugin', 'list', '--json']);
      assert.equal(agyList.code, 0, agyList.stderr);
      const entry = extractAgyPluginEntry(agyList.stdout, 'alias-dir');
      assert.ok(entry);
      assert.equal(entry.enabled, false);
    } finally {
      if (session) await session.close();
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T3-04 (F3+F4+F6): Active release-on-disable lock + UI Update triggers hot-reload without pre-disable guide', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let session;
    let lock;
    try {
      const srcDir = await sandbox.createPluginSource('ui-lock-upd', {
        manifest: { name: 'ui-lock-upd', displayName: 'UI Lock Update', version: '1.0.0' },
        files: { 'marker.txt': 'v1' },
      });
      await sandbox.writeConfig({ plugins: { 'ui-lock-upd': { enabled: true } } });
      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: srcDir });

      const installedDir = path.join(sandbox.globalPluginsDir, 'ui-lock-upd');
      lock = await spawnLockedPluginProcess({
        pluginDir: installedDir,
        configPath: sandbox.configPath,
        dirName: 'ui-lock-upd',
        releaseOnDisable: true,
      });
      sandbox.trackChild(lock.child);

      await sandbox.createPluginSource('ui-lock-upd', {
        targetDir: srcDir,
        manifest: { name: 'ui-lock-upd', displayName: 'UI Lock Update', version: '2.0.0' },
        files: { 'marker.txt': 'v2' },
      });

      session = await browser.openAppSession({ mcpClient: mcp });
      await session.click('.plugin-card[data-plugin-id="global:ui-lock-upd"] [data-action="reinstall"]');
      await lock.waitForExit(15000);
      assert.equal(lock.wasReleasedByConfigDisable(), true);

      await session.waitFor(
        (doc) => {
          const card = doc.querySelector('.plugin-card[data-plugin-id="global:ui-lock-upd"]');
          return Boolean(card && card.innerText.includes('v2.0.0'));
        },
        [],
        { timeoutMs: 15000, label: 'ui-lock-upd hot-updated to v2.0.0' },
      );

      const toast = await session.getToast();
      assert.equal(toast.exists, true);
      assert.equal(toast.type, 'success');
      assert.equal(/disable.*first|先.*禁用/i.test(toast.text), false);

      const card = await session.getCardInfo('global:ui-lock-upd');
      assert.equal(card.nativeGuideExists, false);
      assert.equal(await fs.readFile(path.join(installedDir, 'marker.txt'), 'utf8'), 'v2');

      const cfgAfter = await sandbox.readConfig();
      assert.equal(cfgAfter.plugins['ui-lock-upd']?.enabled, true);

      const toolResults = await session.getToolResults();
      const reinstallCall = toolResults.find((r) => r.name === 'app_reinstall_plugin');
      assert.ok(reinstallCall?.result?.structuredContent?.install?.hotReload);
      assert.equal(reinstallCall.result.structuredContent.install.hotReload.reloaded, true);
      assert.equal(reinstallCall.result.structuredContent.install.hotReload.manualActionRequired, false);
    } finally {
      if (lock) await lock.forceKill();
      if (session) await session.close();
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T3-05 (F3+F6): Externally disabled plugin updated via UI stays disabled without opening native guide', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let session;
    try {
      const srcDir = await sandbox.createPluginSource('ui-dis-upd', {
        manifest: { name: 'ui-dis-upd', displayName: 'UI Disabled Update', version: '1.0.0' },
        files: { 'marker.txt': 'v1' },
      });
      const initialCfg = JSON.stringify({ plugins: { 'ui-dis-upd': { enabled: false } } }, null, 2);
      await sandbox.writeConfig(initialCfg);
      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: srcDir });

      session = await browser.openAppSession({ mcpClient: mcp });
      await sandbox.createPluginSource('ui-dis-upd', {
        targetDir: srcDir,
        manifest: { name: 'ui-dis-upd', displayName: 'UI Disabled Update', version: '2.0.0' },
        files: { 'marker.txt': 'v2' },
      });

      await session.click('.plugin-card[data-plugin-id="global:ui-dis-upd"] [data-action="reinstall"]');
      await session.waitFor(
        (doc) => {
          const card = doc.querySelector('.plugin-card[data-plugin-id="global:ui-dis-upd"]');
          return Boolean(card && card.innerText.includes('v2.0.0'));
        },
        [],
        { timeoutMs: 12000, label: 'ui-dis-upd updated to v2.0.0' },
      );

      const toast = await session.getToast();
      assert.equal(toast.exists, true);
      assert.notEqual(toast.type, 'error');

      const card = await session.getCardInfo('global:ui-dis-upd');
      assert.ok(card.badges.some((b) => /Disabled|已禁用/i.test(b)));
      assert.equal(card.nativeGuideExists, false);
      assert.equal(await sandbox.readConfigRaw(), initialCfg);
    } finally {
      if (session) await session.close();
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T3-06 (F2+F3): Built-in ANTIGRAVITY_APP_DATA_DIR coexistence + Global hot-update', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({
      dataDir: sandbox.dataDir,
      env: sandbox.env({}, { omitBuiltinPluginsDir: true }),
    });
    try {
      await sandbox.placeInstalledPlugin('builtin', 'core-bi', {
        manifest: { name: 'core-bi', displayName: 'Core Builtin', version: '1.0.0' },
        files: { 'keep.txt': 'builtin-intact' },
      });
      const srcDir = await sandbox.createPluginSource('global-upd', {
        manifest: { name: 'global-upd', displayName: 'Global Upd', version: '1.0.0' },
        files: { 'marker.txt': 'v1' },
      });
      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: srcDir });

      await sandbox.createPluginSource('global-upd', {
        targetDir: srcDir,
        manifest: { name: 'global-upd', displayName: 'Global Upd', version: '2.0.0' },
        files: { 'marker.txt': 'v2' },
      });

      const res = await mcp.callTool('app_reinstall_plugin', {
        dir: 'global-upd',
        scope: 'global',
      });
      assert.equal(res.structuredContent.ok, true);
      const hr = res.structuredContent.install?.hotReload;
      assert.ok(hr);
      assert.equal(hr.supported, true);
      assert.equal(hr.succeeded, true);
      assert.equal(hr.reloaded, true);
      assert.equal(hr.manualActionRequired, false);

      const cfgAfter = await sandbox.readConfig();
      assert.equal(cfgAfter.plugins['global-upd']?.enabled, true);

      const bi = res.structuredContent.inventory.plugins.find((p) => p.dir === 'core-bi');
      assert.equal(bi.scope, 'builtin');
      assert.equal(bi.enabled, true);
      assert.equal(
        await fs.readFile(path.join(sandbox.builtinPluginsDir, 'core-bi', 'keep.txt'), 'utf8'),
        'builtin-intact',
      );
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T3-07 (F5+F3): Self-update and self-uninstall guards on sandboxed plugin-installer', async () => {
    const sandbox = await createSandbox();
    const selfCopy = await sandbox.stageSandboxedSelfCopy();
    const mcp = spawnMcpClient({
      serverEntry: selfCopy.serverEntry,
      dataDir: sandbox.dataDir,
      env: sandbox.env(),
    });
    try {
      const evilSrc = await sandbox.createPluginSource('evil-self', {
        manifest: { name: 'plugin-installer', displayName: 'Evil Self', version: '9.9.9' },
      });
      await mcp.initialize();

      const updateRes = await mcp.callTool('app_install_plugin', {
        source: evilSrc,
        targetDirName: 'plugin-installer',
        overwrite: true,
      });
      assert.equal(updateRes.structuredContent.ok, false);
      assert.equal(updateRes.structuredContent.code, 'SELF_UPDATE_BLOCKED');
      assert.equal(updateRes.structuredContent.hotReload?.reason, 'self-update-blocked');
      assert.equal(updateRes.structuredContent.hotReload?.manualActionRequired, true);

      const uninstallRes = await mcp.callTool('app_uninstall_plugin', {
        dir: 'plugin-installer',
        scope: 'global',
      });
      assert.equal(uninstallRes.structuredContent.ok, false);
      assert.equal(uninstallRes.structuredContent.code, 'SELF_UNINSTALL_BLOCKED');

      const manifest = JSON.parse(
        await fs.readFile(path.join(selfCopy.pluginDir, 'plugin.json'), 'utf8'),
      );
      assert.notEqual(manifest.version, '9.9.9');
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T3-08 (F1+F3): Validation gate during update rejects invalid mcp_config.json without touching files or config.json', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      const v1Dir = await sandbox.createPluginSource('val-gate-1', {
        manifest: { name: 'val-gate', displayName: 'Val Gate', version: '1.0.0' },
        files: { 'marker.txt': 'v1-intact' },
      });
      const v2Invalid = await sandbox.createPluginSource('val-gate-2', {
        manifest: { name: 'val-gate', displayName: 'Val Gate', version: '2.0.0' },
        mcpConfig: { mcpServers: { bad: { command: 'node', url: 'https://bad.invalid' } } },
        files: { 'marker.txt': 'v2-bad' },
      });
      const initialCfg = JSON.stringify({ plugins: { 'val-gate': { enabled: true } } }, null, 2);
      await sandbox.writeConfig(initialCfg);

      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: v1Dir });

      const res = await mcp.callTool('app_install_plugin', {
        source: v2Invalid,
        overwrite: true,
      });
      assert.equal(res.structuredContent.ok, false);
      assert.match(res.structuredContent.error, /cannot specify both/i);

      const marker = await fs.readFile(path.join(sandbox.globalPluginsDir, 'val-gate', 'marker.txt'), 'utf8');
      assert.equal(marker, 'v1-intact');
      assert.equal(await sandbox.readConfigRaw(), initialCfg);
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T3-09 (F4+F6): Persistent lock (releaseOnDisable: false) UI reinstall falls back with error toast, native guide, and config rollback', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let session;
    let lock;
    let fileLock;
    let watcher;
    try {
      const srcDir = await sandbox.createPluginSource('ui-persist-lock', {
        manifest: { name: 'ui-persist-lock', displayName: 'UI Persist Lock', version: '1.0.0' },
        files: { 'marker.txt': 'v1', 'locked.txt': 'hold-me' },
      });
      await sandbox.writeConfig({ plugins: { 'ui-persist-lock': { enabled: true } } });
      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: srcDir });

      const installedDir = path.join(sandbox.globalPluginsDir, 'ui-persist-lock');
      lock = await spawnLockedPluginProcess({
        pluginDir: installedDir,
        configPath: sandbox.configPath,
        dirName: 'ui-persist-lock',
        releaseOnDisable: false,
      });
      sandbox.trackChild(lock.child);
      fileLock = await acquirePersistentFileLock(installedDir, 'locked.txt', sandbox);

      await sandbox.createPluginSource('ui-persist-lock', {
        targetDir: srcDir,
        manifest: { name: 'ui-persist-lock', displayName: 'UI Persist Lock', version: '2.0.0' },
        files: { 'marker.txt': 'v2', 'locked.txt': 'hold-me-v2' },
      });

      watcher = await sandbox.watchConfigTransitions({ dirName: 'ui-persist-lock' });
      session = await browser.openAppSession({ mcpClient: mcp });
      await session.click('.plugin-card[data-plugin-id="global:ui-persist-lock"] [data-action="reinstall"]');
      await session.waitForSelector('.toast.error', { timeoutMs: 15000 });
      await session.waitForSelector('.plugin-card[data-plugin-id="global:ui-persist-lock"] .native-guide-box');

      const { enabledSequence } = await watcher.stop();
      watcher = null;
      assert.ok(enabledSequence.includes(false), `Expected hot-disable attempt in ${JSON.stringify(enabledSequence)}`);
      assert.equal(enabledSequence[enabledSequence.length - 1], true);

      const card = await session.getCardInfo('global:ui-persist-lock');
      assert.equal(card.nativeGuideExists, true);
      assert.ok(card.nativeGuideText.includes('customization://ui-persist-lock'));

      assert.equal(await fs.readFile(path.join(installedDir, 'marker.txt'), 'utf8'), 'v1');
      const cfgAfter = await sandbox.readConfig();
      assert.equal(cfgAfter.plugins['ui-persist-lock']?.enabled, true);
    } finally {
      if (watcher) await watcher.stop().catch(() => {});
      if (fileLock) await fileLock.release();
      if (lock) await lock.forceKill();
      if (session) await session.close();
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T3-10 (F2+F3): github, npm, and local copy overwrite updates all hot-reload enabled global plugins', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let npmRegistry;
    try {
      const ghRepo = await createOfflineGitHubRepo({
        rootDir: sandbox.root,
        homeDir: sandbox.homeDir,
        owner: 'e2e-hot',
        repo: 'gh-hot',
        env: sandbox.env(),
        writeWorktree: async (workDir) => {
          await fs.writeFile(
            path.join(workDir, 'plugin.json'),
            JSON.stringify({ name: 'gh-hot', displayName: 'GH Hot', version: '1.0.0' }, null, 2),
          );
          await fs.writeFile(path.join(workDir, 'marker.txt'), 'gh-v1');
        },
      });

      npmRegistry = await startMockNpmRegistry({
        packages: {
          'npm-hot-pkg': {
            latest: '1.0.0',
            versions: {
              '1.0.0': [
                {
                  name: 'package/plugin.json',
                  content: JSON.stringify({ name: 'npm-hot', displayName: 'NPM Hot', version: '1.0.0' }),
                },
                { name: 'package/marker.txt', content: 'npm-v1' },
              ],
            },
          },
        },
      });

      const localSrc = await sandbox.createPluginSource('local-hot', {
        manifest: { name: 'local-hot', displayName: 'Local Hot', version: '1.0.0' },
        files: { 'marker.txt': 'local-v1' },
      });

      await sandbox.writeConfig({
        plugins: {
          'gh-hot': { enabled: true },
          'npm-hot': { enabled: true },
          'local-hot': { enabled: true },
        },
      });

      await mcp.initialize();
      const ghV1 = await mcp.callTool('app_install_plugin', {
        source: ghRepo.githubUrl,
        ref: 'main',
      });
      const npmV1 = await mcp.callTool('app_install_plugin', {
        source: 'npm-hot-pkg',
        sourceType: 'npm',
        registry: npmRegistry.url,
        targetDirName: 'npm-hot',
      });
      const localV1 = await mcp.callTool('app_install_plugin', {
        source: localSrc,
        sourceType: 'local',
        mode: 'copy',
      });
      assert.equal(ghV1.structuredContent.ok, true);
      assert.equal(npmV1.structuredContent.ok, true);
      assert.equal(localV1.structuredContent.ok, true);

      // Bump all 3 sources to v2.0.0
      await ghRepo.commitAndPush(async (workDir) => {
        await fs.writeFile(
          path.join(workDir, 'plugin.json'),
          JSON.stringify({ name: 'gh-hot', displayName: 'GH Hot', version: '2.0.0' }, null, 2),
        );
        await fs.writeFile(path.join(workDir, 'marker.txt'), 'gh-v2');
      }, 'Bump to v2');

      npmRegistry.setPackage('npm-hot-pkg', {
        latest: '2.0.0',
        versions: {
          '2.0.0': [
            {
              name: 'package/plugin.json',
              content: JSON.stringify({ name: 'npm-hot', displayName: 'NPM Hot', version: '2.0.0' }),
            },
            { name: 'package/marker.txt', content: 'npm-v2' },
          ],
        },
      });

      await sandbox.createPluginSource('local-hot', {
        targetDir: localSrc,
        manifest: { name: 'local-hot', displayName: 'Local Hot', version: '2.0.0' },
        files: { 'marker.txt': 'local-v2' },
      });

      const ghV2 = await mcp.callTool('app_reinstall_plugin', { dir: 'gh-hot', scope: 'global' });
      const npmV2 = await mcp.callTool('app_reinstall_plugin', { dir: 'npm-hot', scope: 'global' });
      const localV2 = await mcp.callTool('app_reinstall_plugin', { dir: 'local-hot', scope: 'global' });

      for (const [label, res] of [
        ['github', ghV2],
        ['npm', npmV2],
        ['local', localV2],
      ]) {
        assert.equal(res.structuredContent.ok, true, `${label} update failed`);
        const hr = res.structuredContent.install?.hotReload;
        assert.ok(hr, `${label} missing hotReload`);
        assert.equal(hr.reloaded, true, `${label} reloaded`);
        assert.equal(hr.previousEnabled, true, `${label} previousEnabled`);
        assert.equal(hr.restoredEnabled, true, `${label} restoredEnabled`);
        assert.equal(hr.manualActionRequired, false, `${label} manualActionRequired`);
      }

      assert.equal(
        await fs.readFile(path.join(sandbox.globalPluginsDir, 'gh-hot', 'marker.txt'), 'utf8'),
        'gh-v2',
      );
      assert.equal(
        await fs.readFile(path.join(sandbox.globalPluginsDir, 'npm-hot', 'marker.txt'), 'utf8'),
        'npm-v2',
      );
      assert.equal(
        await fs.readFile(path.join(sandbox.globalPluginsDir, 'local-hot', 'marker.txt'), 'utf8'),
        'local-v2',
      );
    } finally {
      if (npmRegistry) await npmRegistry.close();
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T3-11 (F3+F1): BOM JSONC config.json hot-reload preserves userSettings, sidecars, and sibling plugins', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      const srcDir = await sandbox.createPluginSource('target-p', {
        manifest: { name: 'target-p', displayName: 'Target Plugin', version: '1.0.0' },
        files: { 'marker.txt': 'v1' },
      });
      const rawJsonc = `// Leading comment\n{\n  "userSettings": { "theme": "dark", "fontSize": 14, },\n  "sidecars": { "worker": { "autoStart": true, } },\n  /* block comment */\n  "plugins": {\n    "other-p": { "enabled": false, "extra": "keep-me", },\n    "target-p": { "enabled": true, },\n  },\n}\n`;
      await sandbox.writeConfig(rawJsonc, { bom: true });
      const beforeObj = await sandbox.readConfig();

      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: srcDir });

      await sandbox.createPluginSource('target-p', {
        targetDir: srcDir,
        manifest: { name: 'target-p', displayName: 'Target Plugin', version: '2.0.0' },
        files: { 'marker.txt': 'v2' },
      });

      const updRes = await mcp.callTool('app_install_plugin', {
        source: srcDir,
        overwrite: true,
      });
      assert.equal(updRes.structuredContent.ok, true);
      assert.equal(updRes.structuredContent.install?.hotReload?.reloaded, true);

      assert.equal(
        await fs.readFile(path.join(sandbox.globalPluginsDir, 'target-p', 'marker.txt'), 'utf8'),
        'v2',
      );
      const afterObj = await sandbox.readConfig();
      sandbox.assertConfigShapePreserved(beforeObj, afterObj, {
        dirName: 'target-p',
        expectedEnabled: true,
      });
      assert.equal(afterObj.plugins['other-p']?.enabled, false);
      assert.deepEqual(afterObj.userSettings, { theme: 'dark', fontSize: 14 });
      assert.deepEqual(afterObj.sidecars, { worker: { autoStart: true } });

      // Updated config.json must also be valid strict JSON
      const strictParsed = JSON.parse((await sandbox.readConfigRaw()).replace(/^\uFEFF/, ''));
      assert.equal(strictParsed.plugins['target-p']?.enabled, true);
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T3-12 (F3+F2): dirName !== manifest.name hot-reload keys config.json by <dir> and matches agy CLI parity', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let lock;
    try {
      const srcDir = await sandbox.createPluginSource('pkg-real-src', {
        manifest: { name: 'pkg-real-name', displayName: 'Pkg Real Name', version: '1.0.0' },
        files: { 'marker.txt': 'v1' },
      });
      await sandbox.writeConfig({ plugins: { 'custom-dir-key': { enabled: true } } });

      await mcp.initialize();
      const installRes = await mcp.callTool('app_install_plugin', {
        source: srcDir,
        targetDirName: 'custom-dir-key',
      });
      assert.equal(installRes.structuredContent.ok, true);

      const installedDir = path.join(sandbox.globalPluginsDir, 'custom-dir-key');
      lock = await spawnLockedPluginProcess({
        pluginDir: installedDir,
        configPath: sandbox.configPath,
        dirName: 'custom-dir-key',
        releaseOnDisable: true,
      });
      sandbox.trackChild(lock.child);

      await sandbox.createPluginSource('pkg-real-src', {
        targetDir: srcDir,
        manifest: { name: 'pkg-real-name', displayName: 'Pkg Real Name', version: '2.0.0' },
        files: { 'marker.txt': 'v2' },
      });

      const updRes = await mcp.callTool('app_reinstall_plugin', {
        dir: 'custom-dir-key',
        scope: 'global',
      });
      assert.equal(updRes.structuredContent.ok, true);
      await lock.waitForExit(15000);
      assert.equal(lock.wasReleasedByConfigDisable(), true);
      assert.equal(updRes.structuredContent.install?.hotReload?.reloaded, true);

      assert.equal(await fs.readFile(path.join(installedDir, 'marker.txt'), 'utf8'), 'v2');
      const cfg = await sandbox.readConfig();
      assert.equal(cfg.plugins['custom-dir-key']?.enabled, true);
      assert.equal(Object.hasOwn(cfg.plugins, 'pkg-real-name'), false);

      const agyList = await sandbox.runAgy(['plugin', 'list', '--json']);
      assert.equal(agyList.code, 0, agyList.stderr);
      const entry = extractAgyPluginEntry(agyList.stdout, 'custom-dir-key');
      assert.ok(entry);
      assert.equal(entry.enabled, true);
    } finally {
      if (lock) await lock.forceKill();
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T3-13 (F5+F3+F4): install_plugin model text reports automatic hot-reload vs config-corrupt manualActionRequired', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    try {
      const srcDir = await sandbox.createPluginSource('model-hot', {
        manifest: { name: 'model-hot', displayName: 'Model Hot', version: '1.0.0' },
        files: { 'marker.txt': 'v1' },
      });
      await sandbox.writeConfig({ plugins: { 'model-hot': { enabled: true } } });

      await mcp.initialize();
      await mcp.callTool('install_plugin', { source: srcDir });

      // (a) Automatic hot-reload path
      await sandbox.createPluginSource('model-hot', {
        targetDir: srcDir,
        manifest: { name: 'model-hot', displayName: 'Model Hot', version: '2.0.0' },
        files: { 'marker.txt': 'v2' },
      });
      const hotRes = await mcp.callTool('install_plugin', { source: srcDir, overwrite: true });
      const hotHr = hotRes.structuredContent.lastInstall?.hotReload;
      assert.equal(hotHr?.reloaded, true);
      assert.equal(hotHr?.manualActionRequired, false);
      const hotText = hotRes.content[0]?.text || '';
      assert.match(hotText, /hot-reloaded/i);
      assert.match(hotText, /without manual disabling or restarting/i);
      assert.equal(/disable.*first|先.*禁用/i.test(hotText), false);

      // (b) Corrupt config.json fallback path
      const corruptRaw = '{ broken';
      await sandbox.writeConfig(corruptRaw);
      await sandbox.createPluginSource('model-hot', {
        targetDir: srcDir,
        manifest: { name: 'model-hot', displayName: 'Model Hot', version: '3.0.0' },
        files: { 'marker.txt': 'v3' },
      });
      const fbRes = await mcp.callTool('install_plugin', { source: srcDir, overwrite: true });
      const fbHr = fbRes.structuredContent.lastInstall?.hotReload;
      assert.equal(fbHr?.manualActionRequired, true);
      assert.equal(fbHr?.reason, 'config-corrupt');
      assert.ok(fbHr?.manualHint && fbHr.manualHint.length > 0);
      const fbText = fbRes.content[0]?.text || '';
      assert.ok(fbText.includes('customization://model-hot'));
      assert.ok(fbText.includes(fbHr.manualHint));
      assert.equal(await sandbox.readConfigRaw(), corruptRaw);
    } finally {
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T3-14 (F4+F7): Custom ANTIGRAVITY_CONFIG_PATH outside homeDir + UI Install Modal overwrite hot-reload', async () => {
    const sandbox = await createSandbox();
    const customConfigPath = path.join(sandbox.root, 'external-cfg', 'custom-config.json');
    const mcp = spawnMcpClient({
      dataDir: sandbox.dataDir,
      env: sandbox.env({ ANTIGRAVITY_CONFIG_PATH: customConfigPath }),
    });
    let session;
    try {
      const srcDir = await sandbox.createPluginSource('modal-hot', {
        manifest: { name: 'modal-hot', displayName: 'Modal Hot', version: '1.0.0' },
        files: { 'marker.txt': 'v1' },
      });
      await sandbox.writeConfig({ plugins: { 'modal-hot': { enabled: true } } }, { targetPath: customConfigPath });

      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: srcDir });

      await sandbox.createPluginSource('modal-hot', {
        targetDir: srcDir,
        manifest: { name: 'modal-hot', displayName: 'Modal Hot', version: '2.0.0' },
        files: { 'marker.txt': 'v2' },
      });

      session = await browser.openAppSession({ mcpClient: mcp });
      await session.click('[data-action="open-modal"]');
      await session.setInputValue('#modal-source-input', srcDir);
      await session.click('#modal-submit-btn');
      await session.waitForSelector('[data-action="overwrite-retry"]', { timeoutMs: 12000 });
      await session.click('[data-action="overwrite-retry"]');

      await session.waitForSelector('.modal .steps-list', { timeoutMs: 12000 });
      await session.waitForSelector('.modal .alert-success', { timeoutMs: 12000 });
      const modalStatus = await session.getModalStatus();
      assert.ok(modalStatus.successText.length > 0);
      assert.equal(modalStatus.errorText, '');
      assert.equal(/disable.*first|先.*禁用/i.test(modalStatus.successText), false);

      await session.click('.modal-footer-row [data-action="close-modal"]');
      const card = await session.getCardInfo('global:modal-hot');
      assert.equal(card.nativeGuideExists, false);
      assert.ok(card.text.includes('v2.0.0'));

      assert.equal(
        await fs.readFile(path.join(sandbox.globalPluginsDir, 'modal-hot', 'marker.txt'), 'utf8'),
        'v2',
      );
      const customCfg = await sandbox.readConfig(customConfigPath);
      assert.equal(customCfg.plugins['modal-hot']?.enabled, true);
      await assert.rejects(() => fs.stat(sandbox.configPath), { code: 'ENOENT' });
    } finally {
      if (session) await session.close();
      await mcp.close();
      await sandbox.cleanup();
    }
  });
});
