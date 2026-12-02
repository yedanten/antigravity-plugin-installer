import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';
import { launchHeadlessBrowser } from './helpers/browser-host.mjs';
import { spawnMcpClient } from './helpers/mcp-client.mjs';
import { resolvePowerShellBin, spawnLockedPluginProcess } from './helpers/process-lock.mjs';
import { REPO_ROOT, createSandbox } from './helpers/sandbox.mjs';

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

describe('Tier 4: Real-World End-to-End Application Scenarios (8 cases)', () => {
  let browser;

  before(async () => {
    browser = await launchHeadlessBrowser();
  });

  after(async () => {
    if (browser) await browser.close();
  });

  test('E2E-T4-01: Full UI Install -> agy Parity -> Active Locked Hot-Update & Hot-Reload -> agy Parity', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let session;
    let lock;
    try {
      const srcDir = await sandbox.createPluginSource('journey-one', {
        manifest: { name: 'journey-one', displayName: 'Journey One', version: '1.0.0' },
        rules: { 'AGENTS.md': '# Clean rule\n' },
        files: { 'marker.txt': 'v1' },
      });

      await mcp.initialize();
      session = await browser.openAppSession({ mcpClient: mcp });

      // Install via UI Install Modal
      await session.click('[data-action="open-modal"]');
      await session.setInputValue('#modal-source-input', srcDir);
      await session.click('#modal-submit-btn');
      await session.waitForSelector('.alert-success', { timeoutMs: 12000 });
      await session.click('.modal-footer-row [data-action="close-modal"]');
      await session.waitForSelector('.plugin-card[data-plugin-id="global:journey-one"]');

      // Verify agy strict validation and agy list parity
      const installedDir = path.join(sandbox.globalPluginsDir, 'journey-one');
      const valRes = await sandbox.runAgy(['plugin', 'validate', '--strict', installedDir]);
      assert.equal(valRes.code, 0, valRes.stderr);

      const listRes1 = await sandbox.runAgy(['plugin', 'list', '--json']);
      assert.equal(listRes1.code, 0, listRes1.stderr);
      const entry1 = extractAgyPluginEntry(listRes1.stdout, 'journey-one');
      assert.ok(entry1);
      assert.equal(entry1.enabled, true);

      // Lock the installed plugin directory (releaseOnDisable: true simulates Antigravity stopping active processes on disable)
      lock = await spawnLockedPluginProcess({
        pluginDir: installedDir,
        configPath: sandbox.configPath,
        dirName: 'journey-one',
        releaseOnDisable: true,
      });
      sandbox.trackChild(lock.child);

      // Bump source to v2.0.0 and click Update once in UI -> should hot-update & hot-reload automatically
      await sandbox.createPluginSource('journey-one', {
        targetDir: srcDir,
        manifest: { name: 'journey-one', displayName: 'Journey One', version: '2.0.0' },
        rules: { 'AGENTS.md': '# Clean rule v2\n' },
        files: { 'marker.txt': 'v2' },
      });

      await session.click('.plugin-card[data-plugin-id="global:journey-one"] [data-action="reinstall"]');
      await lock.waitForExit(15000);
      assert.equal(lock.wasReleasedByConfigDisable(), true);
      lock = null;

      await session.waitFor(
        (doc) => {
          const card = doc.querySelector('.plugin-card[data-plugin-id="global:journey-one"]');
          return Boolean(card && card.innerText.includes('v2.0.0'));
        },
        [],
        { timeoutMs: 15000, label: 'journey-one hot-updated to v2.0.0 in UI' },
      );

      const toast = await session.getToast();
      assert.equal(toast.exists, true);
      assert.equal(toast.type, 'success');

      const card = await session.getCardInfo('global:journey-one');
      assert.equal(card.nativeGuideExists, false);
      assert.equal(await fs.readFile(path.join(installedDir, 'marker.txt'), 'utf8'), 'v2');

      const cfgAfter = await sandbox.readConfig();
      assert.equal(cfgAfter.plugins['journey-one']?.enabled, true);

      const listRes2 = await sandbox.runAgy(['plugin', 'list', '--json']);
      assert.equal(listRes2.code, 0, listRes2.stderr);
      const entry2 = extractAgyPluginEntry(listRes2.stdout, 'journey-one');
      assert.ok(entry2);
      assert.equal(entry2.enabled, true);
    } finally {
      if (lock) await lock.forceKill();
      if (session) await session.close();
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T4-02: External agy Disable -> UI Refresh -> UI Update Preserves Disabled -> External Re-enable -> UI Refresh', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let session;
    try {
      const srcDir = await sandbox.createPluginSource('journey-two', {
        manifest: { name: 'journey-two', displayName: 'Journey Two', version: '1.0.0' },
        files: { 'marker.txt': 'v1' },
      });
      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: srcDir });

      session = await browser.openAppSession({ mcpClient: mcp });

      // External disable via agy CLI (simulating native state change)
      assert.equal((await sandbox.runAgy(['plugin', 'disable', 'journey-two'])).code, 0);
      await session.click('[data-action="refresh"]');
      await session.waitForText('Disabled');
      const cfgAfterDis = await sandbox.readConfigRaw();

      await sandbox.createPluginSource('journey-two', {
        targetDir: srcDir,
        manifest: { name: 'journey-two', displayName: 'Journey Two', version: '2.0.0' },
        files: { 'marker.txt': 'v2' },
      });

      await session.click('.plugin-card[data-plugin-id="global:journey-two"] [data-action="reinstall"]');
      await session.waitFor(
        (doc) => {
          const card = doc.querySelector('.plugin-card[data-plugin-id="global:journey-two"]');
          return Boolean(card && card.innerText.includes('v2.0.0'));
        },
        [],
        { timeoutMs: 12000, label: 'journey-two updated to v2.0.0' },
      );

      const toast = await session.getToast();
      assert.equal(toast.exists, true);
      assert.notEqual(toast.type, 'error');

      const afterUpdateCard = await session.getCardInfo('global:journey-two');
      assert.ok(afterUpdateCard.badges.includes('Disabled'));
      assert.equal(afterUpdateCard.nativeGuideExists, false);
      assert.equal(await sandbox.readConfigRaw(), cfgAfterDis);

      // External re-enable & UI refresh
      assert.equal((await sandbox.runAgy(['plugin', 'enable', 'journey-two'])).code, 0);
      await session.click('[data-action="refresh"]');
      await session.waitForText('Enabled');
    } finally {
      if (session) await session.close();
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T4-03: Multi-Scope (builtin + global name!==dir + workspace BOM) Management + Untouched userSettings/sidecars', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({
      dataDir: sandbox.dataDir,
      env: sandbox.env({}, { omitBuiltinPluginsDir: true }),
    });
    let session;
    try {
      await sandbox.placeInstalledPlugin('builtin', 'core-bi', {
        manifest: { name: 'core-bi', displayName: 'Core Builtin', version: '1.0.0' },
      });
      await sandbox.placeInstalledPlugin('global', 'alias-folder', {
        manifest: { name: 'actual-pkg', displayName: 'Aliased Global', version: '1.0.0' },
      });
      const wsSrc = await sandbox.createPluginSource('ws-bom-src', {
        bom: true,
        manifest: { name: 'ws-bom', displayName: 'Workspace BOM', version: '1.0.0' },
        files: { 'marker.txt': 'ws-v1' },
      });

      const initialCfg = JSON.stringify(
        {
          userSettings: { editorFont: 'JetBrains Mono' },
          sidecars: { autoStart: true },
          plugins: { 'alias-folder': { enabled: false } },
        },
        null,
        2,
      );
      await sandbox.writeConfig(initialCfg);

      await mcp.initialize();
      await mcp.callTool('app_install_plugin', {
        source: wsSrc,
        scope: 'workspace',
        workspacePath: sandbox.workspaceDir,
      });

      session = await browser.openAppSession({ mcpClient: mcp });
      await session.click('[data-action="toggle-workspace-bar"]');
      await session.setInputValue('#workspace-scan-input', sandbox.workspaceDir);
      await session.click('[data-action="apply-workspace"]');
      await session.waitForSelector('.plugin-card[data-plugin-id="workspace:ws-bom"]');

      const aliasCard = await session.getCardInfo('global:alias-folder');
      assert.ok(aliasCard.badges.includes('Disabled'));

      await sandbox.createPluginSource('ws-bom-src', {
        targetDir: wsSrc,
        bom: true,
        manifest: { name: 'ws-bom', displayName: 'Workspace BOM', version: '2.0.0' },
        files: { 'marker.txt': 'ws-v2' },
      });

      await session.click('[data-action="set-filter"][data-value="workspace"]');
      await session.click('.plugin-card[data-plugin-id="workspace:ws-bom"] [data-action="reinstall"]');
      await session.waitFor(
        (doc) => {
          const card = doc.querySelector('.plugin-card[data-plugin-id="workspace:ws-bom"]');
          return Boolean(card && card.innerText.includes('v2.0.0'));
        },
        [],
        { timeoutMs: 15000, label: 'ws-bom updated to v2.0.0' },
      );

      assert.equal(
        await fs.readFile(path.join(sandbox.workspacePluginsDir, 'ws-bom', 'marker.txt'), 'utf8'),
        'ws-v2',
      );
      // config.json must remain byte-for-byte untouched for workspace-scope updates
      assert.equal(await sandbox.readConfigRaw(), initialCfg);

      await session.click('[data-action="set-filter"][data-value="builtin"]');
      const biCard = await session.getCardInfo('builtin:core-bi');
      assert.equal(biCard.exists, true);
      assert.ok(biCard.badges.includes('Enabled'));
    } finally {
      if (session) await session.close();
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T4-04: Failed Update Recovery Journey (Broken v2 -> Preserved v1 & config.json -> Fix v2 -> Hot-Update Succeeds)', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let session;
    try {
      const srcDir = await sandbox.createPluginSource('recover-p', {
        manifest: { name: 'recover-p', displayName: 'Recover P', version: '1.0.0' },
        files: { 'marker.txt': 'v1-intact' },
      });
      const initialCfg = JSON.stringify(
        {
          userSettings: { keep: true },
          plugins: {
            sibling: { enabled: false },
            'recover-p': { enabled: true },
          },
        },
        null,
        2,
      );
      await sandbox.writeConfig(initialCfg);
      const beforeCfgObj = await sandbox.readConfig();
      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: srcDir });

      const installedDir = path.join(sandbox.globalPluginsDir, 'recover-p');
      session = await browser.openAppSession({ mcpClient: mcp });

      // Step 1: Break v2 source manifest and attempt Update (must fail in staging pre-toggle)
      await sandbox.createPluginSource('recover-p', {
        targetDir: srcDir,
        rawManifest: '{ broken json',
        files: { 'marker.txt': 'v2-broken' },
      });

      await session.click('.plugin-card[data-plugin-id="global:recover-p"] [data-action="reinstall"]');
      await session.waitForSelector('.toast.error', { timeoutMs: 10000 });
      assert.equal(await fs.readFile(path.join(installedDir, 'marker.txt'), 'utf8'), 'v1-intact');
      assert.equal(await sandbox.readConfigRaw(), initialCfg);

      // Step 2: Fix v2 source and retry Update (hot-reloads true -> false -> true)
      await sandbox.createPluginSource('recover-p', {
        targetDir: srcDir,
        manifest: { name: 'recover-p', displayName: 'Recover P', version: '2.0.0' },
        files: { 'marker.txt': 'v2-fixed' },
      });

      await session.click('.plugin-card[data-plugin-id="global:recover-p"] [data-action="reinstall"]');
      await session.waitFor(
        (doc) => {
          const card = doc.querySelector('.plugin-card[data-plugin-id="global:recover-p"]');
          return Boolean(card && card.innerText.includes('v2.0.0'));
        },
        [],
        { timeoutMs: 15000, label: 'recover-p updated to v2.0.0 after fix' },
      );

      assert.equal(await fs.readFile(path.join(installedDir, 'marker.txt'), 'utf8'), 'v2-fixed');
      const afterCfgObj = await sandbox.readConfig();
      sandbox.assertConfigShapePreserved(beforeCfgObj, afterCfgObj, {
        dirName: 'recover-p',
        expectedEnabled: true,
      });
    } finally {
      if (session) await session.close();
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T4-05: Repo Strict Validation Gate + Sandboxed Self-Protection vs Sibling Hot-Update Lifecycle', async () => {
    const sandbox = await createSandbox();
    let mcp;
    let session;
    try {
      const selfCopy = await sandbox.stageSandboxedSelfCopy();
      const agyStrict = await sandbox.runAgy(['plugin', 'validate', '--strict', '--json', selfCopy.pluginDir]);
      assert.equal(agyStrict.code, 0, agyStrict.stderr);
      const valSelf = await execFileAsync(
        process.execPath,
        [path.join(REPO_ROOT, 'scripts', 'validate-self.mjs')],
        { cwd: REPO_ROOT, env: sandbox.env(), timeout: 15000, windowsHide: true },
      );
      assert.match(valSelf.stdout, /Valid:\s+true/);
      mcp = spawnMcpClient({
        serverEntry: selfCopy.serverEntry,
        dataDir: sandbox.dataDir,
        env: sandbox.env(),
      });
      await mcp.initialize();

      const sibSrc = await sandbox.createPluginSource('sibling-p', {
        manifest: { name: 'sibling-p', displayName: 'Sibling Plugin', version: '1.0.0' },
        files: { 'marker.txt': 's1' },
      });
      const evilSelfSrc = await sandbox.createPluginSource('evil-self-v2', {
        manifest: { name: 'plugin-installer', displayName: 'Hijack', version: '9.9.9' },
      });

      session = await browser.openAppSession({ mcpClient: mcp });

      // Attempt self-overwrite and self-uninstall via MCP
      const selfOw = await mcp.callTool('app_install_plugin', {
        source: evilSelfSrc,
        targetDirName: 'plugin-installer',
        overwrite: true,
      });
      assert.equal(selfOw.structuredContent.ok, false);
      assert.equal(selfOw.structuredContent.code, 'SELF_UPDATE_BLOCKED');
      assert.equal(selfOw.structuredContent.hotReload?.reason, 'self-update-blocked');

      const selfUn = await mcp.callTool('app_uninstall_plugin', {
        dir: 'plugin-installer',
        scope: 'global',
      });
      assert.equal(selfUn.structuredContent.ok, false);
      assert.equal(selfUn.structuredContent.code, 'SELF_UNINSTALL_BLOCKED');

      // Sibling full lifecycle via UI: install, native guide, hot-update (auto-closes guide), uninstall
      await session.click('[data-action="open-modal"]');
      await session.setInputValue('#modal-source-input', sibSrc);
      await session.click('#modal-submit-btn');
      await session.waitForSelector('.alert-success', { timeoutMs: 12000 });
      await session.click('.modal-footer-row [data-action="close-modal"]');
      await session.waitForSelector('.plugin-card[data-plugin-id="global:sibling-p"]');

      await session.click('.plugin-card[data-plugin-id="global:sibling-p"] [data-action="toggle-manage-native"]');
      await session.waitForSelector('.plugin-card[data-plugin-id="global:sibling-p"] .native-guide-box');

      await sandbox.createPluginSource('sibling-p', {
        targetDir: sibSrc,
        manifest: { name: 'sibling-p', displayName: 'Sibling Plugin', version: '2.0.0' },
        files: { 'marker.txt': 's2' },
      });
      await session.click('.plugin-card[data-plugin-id="global:sibling-p"] [data-action="reinstall"]');
      await session.waitFor(
        (doc) => {
          const card = doc.querySelector('.plugin-card[data-plugin-id="global:sibling-p"]');
          return Boolean(card && card.innerText.includes('v2.0.0'));
        },
        [],
        { timeoutMs: 12000, label: 'sibling updated' },
      );

      const toast = await session.getToast();
      assert.equal(toast.exists, true);
      assert.equal(toast.type, 'success');
      const updatedSibCard = await session.getCardInfo('global:sibling-p');
      assert.equal(updatedSibCard.nativeGuideExists, false);

      await session.click('.plugin-card[data-plugin-id="global:sibling-p"] [data-action="ask-uninstall"]');
      await session.click('.plugin-card[data-plugin-id="global:sibling-p"] [data-action="confirm-uninstall"]');
      await session.waitFor(
        (doc) => !doc.querySelector('.plugin-card[data-plugin-id="global:sibling-p"]'),
        [],
        { label: 'sibling uninstalled' },
      );
    } finally {
      if (session) await session.close();
      if (mcp) await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T4-06: Bilingual zh/en Dark-Mode Narrow Aux-Pane Workflow + Chat Jump Link + External Sync + Hot-Update', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let session;
    try {
      const srcDir = await sandbox.createPluginSource('aux-p', {
        manifest: { name: 'aux-p', displayName: 'Aux Pane Plugin', version: '1.0.0' },
        files: { 'marker.txt': 'v1' },
      });
      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: srcDir });

      session = await browser.openAppSession({
        mcpClient: mcp,
        hostContext: { theme: 'dark', locale: 'zh-CN' },
        hostCapabilities: { serverTools: {}, openLinks: {}, message: {} },
        viewport: { width: 440, height: 720 },
      });

      assert.equal(
        await session.evalInApp((doc) => doc.documentElement.getAttribute('data-theme')),
        'dark',
      );
      await session.waitForText('已启用');

      // Open native management guide & send customization://aux-p link to chat
      await session.click('.plugin-card[data-plugin-id="global:aux-p"] [data-action="toggle-manage-native"]');
      await session.waitForSelector('.plugin-card[data-plugin-id="global:aux-p"] [data-action="send-native-link"]');
      await session.click('.plugin-card[data-plugin-id="global:aux-p"] [data-action="send-native-link"]');
      await session.waitForSelector('.toast');

      const sent = await session.getSentMessages();
      assert.equal(sent.length, 1);
      assert.match(JSON.stringify(sent[0]), /customization:\/\/aux-p/);

      // Close native guide manually before proceeding
      await session.click('.plugin-card[data-plugin-id="global:aux-p"] [data-action="toggle-manage-native"]');

      // External disable via agy CLI and refresh UI
      assert.equal((await sandbox.runAgy(['plugin', 'disable', 'aux-p'])).code, 0);
      await session.click('[data-action="refresh"]');
      await session.waitForText('已禁用');

      // Re-enable externally via agy CLI and refresh UI
      assert.equal((await sandbox.runAgy(['plugin', 'enable', 'aux-p'])).code, 0);
      await session.click('[data-action="refresh"]');
      await session.waitForText('已启用');

      // Switch locale to English
      await session.click('[data-action="toggle-locale"]');
      await session.waitForText('Enabled');

      // Update via narrow dark-mode English UI
      await sandbox.createPluginSource('aux-p', {
        targetDir: srcDir,
        manifest: { name: 'aux-p', displayName: 'Aux Pane Plugin', version: '2.0.0' },
        files: { 'marker.txt': 'v2' },
      });

      await session.click('.plugin-card[data-plugin-id="global:aux-p"] [data-action="reinstall"]');
      await session.waitFor(
        (doc) => {
          const card = doc.querySelector('.plugin-card[data-plugin-id="global:aux-p"]');
          return Boolean(card && card.innerText.includes('v2.0.0'));
        },
        [],
        { timeoutMs: 15000, label: 'aux-p updated to v2.0.0' },
      );

      const toast = await session.getToast();
      assert.equal(toast.exists, true);
      assert.equal(toast.type, 'success');

      const finalCard = await session.getCardInfo('global:aux-p');
      assert.equal(finalCard.toggleExists, false);
      assert.equal(finalCard.nativeGuideExists, false);
      assert.ok(finalCard.manageBtnRect.right <= finalCard.viewportWidth + 1);
      assert.ok(finalCard.scrollWidth <= finalCard.viewportWidth + 1);
      assert.equal(
        extractAgyPluginEntry((await sandbox.runAgy(['plugin', 'list', '--json'])).stdout, 'aux-p').enabled,
        true,
      );
    } finally {
      if (session) await session.close();
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T4-07: agy-powertools-Style Multi-Component Active Plugin Hot-Update via install_plugin', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let lockMcp;
    let lockSidecar;
    try {
      const srcDir = await sandbox.createPluginSource('power-suite-src', {
        manifest: {
          name: 'power-suite',
          displayName: 'Power Suite',
          version: '1.0.0',
          description: 'Multi-component suite v1',
        },
        mcpConfig: { mcpServers: { srv: { command: 'node', args: ['srv.js'] } } },
        sidecars: { dirs: { daemon: { command: 'node', args: ['daemon.js'] } } },
        skills: { 'suite-skill': '---\nname: suite-skill\ndescription: Skill v1\n---\n# v1\n' },
        agents: { 'suite-agent': '---\nname: suite-agent\ndescription: Agent v1\n---\n# v1\n' },
        rules: { 'AGENTS.md': '# Suite Rule v1\n' },
        hooks: { hooks: {} },
        files: { 'marker.txt': 'suite-v1' },
      });

      const rawBomCfg = `// suite config\n{\n  "userSettings": { "theme": "dark" },\n  "sidecars": { "daemon": { "port": 9100 } },\n  "plugins": {\n    "other": { "enabled": false, },\n    "power-suite-dir": { "enabled": true, },\n  },\n}\n`;
      await sandbox.writeConfig(rawBomCfg, { bom: true });
      const beforeCfg = await sandbox.readConfig();

      await mcp.initialize();
      const v1Res = await mcp.callTool('install_plugin', {
        source: srcDir,
        targetDirName: 'power-suite-dir',
      });
      assert.equal(v1Res.isError, undefined);

      const installedDir = path.join(sandbox.globalPluginsDir, 'power-suite-dir');
      // Spawn two concurrent active process locks simulating MCP server + sidecar daemon
      lockMcp = await spawnLockedPluginProcess({
        pluginDir: installedDir,
        lockFile: 'mcp.lock',
        configPath: sandbox.configPath,
        dirName: 'power-suite-dir',
        releaseOnDisable: true,
      });
      lockSidecar = await spawnLockedPluginProcess({
        pluginDir: installedDir,
        lockFile: 'sidecar.lock',
        configPath: sandbox.configPath,
        dirName: 'power-suite-dir',
        releaseOnDisable: true,
      });
      sandbox.trackChild(lockMcp.child);
      sandbox.trackChild(lockSidecar.child);

      // Update source to v2.0.0 across components
      await sandbox.createPluginSource('power-suite-src', {
        targetDir: srcDir,
        manifest: {
          name: 'power-suite',
          displayName: 'Power Suite',
          version: '2.0.0',
          description: 'Multi-component suite v2',
        },
        mcpConfig: { mcpServers: { srv: { command: 'node', args: ['srv-v2.js'] } } },
        sidecars: { dirs: { daemon: { command: 'node', args: ['daemon-v2.js'] } } },
        skills: { 'suite-skill': '---\nname: suite-skill\ndescription: Skill v2\n---\n# v2\n' },
        agents: { 'suite-agent': '---\nname: suite-agent\ndescription: Agent v2\n---\n# v2\n' },
        rules: { 'AGENTS.md': '# Suite Rule v2\n' },
        hooks: { hooks: {} },
        files: { 'marker.txt': 'suite-v2' },
      });

      const v2Res = await mcp.callTool('install_plugin', {
        source: srcDir,
        targetDirName: 'power-suite-dir',
        overwrite: true,
      });
      await Promise.all([lockMcp.waitForExit(15000), lockSidecar.waitForExit(15000)]);
      assert.equal(lockMcp.wasReleasedByConfigDisable(), true);
      assert.equal(lockSidecar.wasReleasedByConfigDisable(), true);
      lockMcp = null;
      lockSidecar = null;

      const hr = v2Res.structuredContent.lastInstall?.hotReload;
      assert.ok(hr);
      assert.equal(hr.reloaded, true);
      assert.equal(hr.manualActionRequired, false);
      assert.match(v2Res.content[0]?.text || '', /hot-reloaded/i);

      assert.equal(await fs.readFile(path.join(installedDir, 'marker.txt'), 'utf8'), 'suite-v2');
      assert.match(
        await fs.readFile(path.join(installedDir, 'skills', 'suite-skill', 'SKILL.md'), 'utf8'),
        /# v2/,
      );
      assert.match(
        await fs.readFile(path.join(installedDir, 'rules', 'AGENTS.md'), 'utf8'),
        /Suite Rule v2/,
      );

      const strictRes = await sandbox.runAgy(['plugin', 'validate', '--strict', installedDir]);
      assert.equal(strictRes.code, 0, `${strictRes.stderr}\n${strictRes.stdout}`);

      const afterCfg = await sandbox.readConfig();
      sandbox.assertConfigShapePreserved(beforeCfg, afterCfg, {
        dirName: 'power-suite-dir',
        expectedEnabled: true,
      });

      const agyList = await sandbox.runAgy(['plugin', 'list', '--json']);
      assert.equal(agyList.code, 0, agyList.stderr);
      const entry = extractAgyPluginEntry(agyList.stdout, 'power-suite-dir');
      assert.ok(entry);
      assert.equal(entry.enabled, true);
    } finally {
      if (lockMcp) await lockMcp.forceKill();
      if (lockSidecar) await lockSidecar.forceKill();
      await mcp.close();
      await sandbox.cleanup();
    }
  });

  test('E2E-T4-08: True Fallback & Recovery Journey (Corrupt config.json -> Persistent Lock Rollback -> Recovery)', async () => {
    const sandbox = await createSandbox();
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env() });
    let session;
    let lock;
    let fileLock;
    try {
      const srcDir = await sandbox.createPluginSource('fallback-p', {
        manifest: { name: 'fallback-p', displayName: 'Fallback Plugin', version: '1.0.0' },
        files: { 'marker.txt': 'v1', 'locked.txt': 'hold-v1' },
      });
      await mcp.initialize();
      await mcp.callTool('app_install_plugin', { source: srcDir });
      const installedDir = path.join(sandbox.globalPluginsDir, 'fallback-p');

      // Phase 1: Corrupt config.json -> UI reinstall refuses to overwrite corrupt config and opens fallback guide
      const corruptCfg = '{ broken';
      await sandbox.writeConfig(corruptCfg);
      await sandbox.createPluginSource('fallback-p', {
        targetDir: srcDir,
        manifest: { name: 'fallback-p', displayName: 'Fallback Plugin', version: '2.0.0' },
        files: { 'marker.txt': 'v2', 'locked.txt': 'hold-v2' },
      });

      session = await browser.openAppSession({ mcpClient: mcp });
      await session.click('.plugin-card[data-plugin-id="global:fallback-p"] [data-action="reinstall"]');
      await session.waitForSelector('.plugin-card[data-plugin-id="global:fallback-p"] .native-guide-box');
      await session.waitForSelector('.toast');

      const p1Toast = await session.getToast();
      assert.equal(p1Toast.exists, true);
      assert.ok(p1Toast.type === 'warning' || p1Toast.type === 'error');
      const p1Card = await session.getCardInfo('global:fallback-p');
      assert.equal(p1Card.nativeGuideExists, true);
      assert.ok(p1Card.nativeGuideText.includes('customization://fallback-p'));
      assert.equal(await sandbox.readConfigRaw(), corruptCfg);
      assert.equal(await fs.readFile(path.join(installedDir, 'marker.txt'), 'utf8'), 'v2');

      // Phase 2: Restore valid config.json + persistent external lock -> rollback enabled: true & .toast.error + guide
      await sandbox.writeConfig({ plugins: { 'fallback-p': { enabled: true } } });
      lock = await spawnLockedPluginProcess({
        pluginDir: installedDir,
        configPath: sandbox.configPath,
        dirName: 'fallback-p',
        releaseOnDisable: false,
      });
      sandbox.trackChild(lock.child);
      fileLock = await acquirePersistentFileLock(installedDir, 'locked.txt', sandbox);

      await sandbox.createPluginSource('fallback-p', {
        targetDir: srcDir,
        manifest: { name: 'fallback-p', displayName: 'Fallback Plugin', version: '3.0.0' },
        files: { 'marker.txt': 'v3', 'locked.txt': 'hold-v3' },
      });

      await session.click('.plugin-card[data-plugin-id="global:fallback-p"] [data-action="reinstall"]');
      await session.waitForSelector('.toast.error', { timeoutMs: 15000 });
      await session.waitForSelector('.plugin-card[data-plugin-id="global:fallback-p"] .native-guide-box');

      assert.equal(await fs.readFile(path.join(installedDir, 'marker.txt'), 'utf8'), 'v2');
      assert.equal((await sandbox.readConfig()).plugins['fallback-p']?.enabled, true);

      // Phase 3: Release persistent lock -> UI reinstall retries and succeeds to v3.0.0 cleanly
      await fileLock.release();
      fileLock = null;
      await lock.forceKill();
      lock = null;

      await session.click('.plugin-card[data-plugin-id="global:fallback-p"] [data-action="reinstall"]');
      await session.waitFor(
        (doc) => {
          const card = doc.querySelector('.plugin-card[data-plugin-id="global:fallback-p"]');
          return Boolean(card && card.innerText.includes('v3.0.0'));
        },
        [],
        { timeoutMs: 15000, label: 'fallback-p recovered to v3.0.0' },
      );

      const p3Toast = await session.getToast();
      assert.equal(p3Toast.exists, true);
      assert.equal(p3Toast.type, 'success');
      const p3Card = await session.getCardInfo('global:fallback-p');
      assert.equal(p3Card.nativeGuideExists, false);
      assert.equal(await fs.readFile(path.join(installedDir, 'marker.txt'), 'utf8'), 'v3');
      assert.equal((await sandbox.readConfig()).plugins['fallback-p']?.enabled, true);
    } finally {
      if (fileLock) await fileLock.release();
      if (lock) await lock.forceKill();
      if (session) await session.close();
      await mcp.close();
      await sandbox.cleanup();
    }
  });
});
