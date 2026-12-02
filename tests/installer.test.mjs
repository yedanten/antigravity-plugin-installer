import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { watch as fsWatch } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import {
  assessHotReloadEligibility,
  inspectConfigSnapshot,
  mutatePluginEnablement,
  restoreConfigSnapshot,
} from '../server/hot-reload.mjs';
import {
  extractTarGz,
  installPlugin,
  parsePluginSource,
} from '../server/installer.mjs';
import {
  InstallRegistry,
  getBuiltinPluginsDir,
  getConfigPath,
  getGlobalPluginsDir,
  getWorkspacePluginsDir,
  isSamePath,
  listInstalledPlugins,
  readAntigravityConfig,
  resolveAgyPath,
  uninstallPlugin,
  validatePluginDirName,
} from '../server/plugins.mjs';
import { parseJsonc, validatePluginDir } from '../server/validator.mjs';
import { stageDeployablePlugin } from '../scripts/install-local.mjs';
import { resolvePowerShellBin } from './e2e/helpers/process-lock.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function buildTarBuffer(entries) {
  const blocks = [];
  for (const { name, content } of entries) {
    const data = Buffer.from(content, 'utf8');
    const header = Buffer.alloc(512, 0);
    header.write(name, 0, Math.min(100, Buffer.byteLength(name)), 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii');
    header.fill(0x20, 148, 156);
    header.write('0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let checksum = 0;
    for (let i = 0; i < 512; i += 1) checksum += header[i];
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');

    blocks.push(header);
    if (data.length > 0) {
      const paddedLen = Math.ceil(data.length / 512) * 512;
      const padded = Buffer.alloc(paddedLen, 0);
      data.copy(padded);
      blocks.push(padded);
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

test('self plugin passes strict validation', async () => {
  const stagedDir = await stageDeployablePlugin(REPO_ROOT);
  try {
    const result = await validatePluginDir(stagedDir, { strict: true });
    assert.equal(result.valid, true, `Validation errors: ${result.errors.join('; ')}`);
    assert.equal(result.manifest.name, 'plugin-installer');
    assert.deepEqual(result.components.skills, ['install-plugin']);
    assert.deepEqual(result.components.mcpServers, ['installer']);
  } finally {
    await fs.rm(stagedDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('parseJsonc preserves URLs inside strings while stripping comments and trailing commas', () => {
  const raw = `\uFEFF{
    // Leading comment
    "name": "demo-plugin",
    "homepage": "https://example.com/docs//path", /* inline comment */
    "keywords": ["one", "two",],
  }`;
  const parsed = parseJsonc(raw);
  assert.equal(parsed.name, 'demo-plugin');
  assert.equal(parsed.homepage, 'https://example.com/docs//path');
  assert.deepEqual(parsed.keywords, ['one', 'two']);
});

test('parsePluginSource classifies GitHub, npm, and local inputs accurately', async () => {
  const gh1 = await parsePluginSource('https://github.com/acme/demo-plugin');
  assert.equal(gh1.type, 'github');
  assert.equal(gh1.owner, 'acme');
  assert.equal(gh1.repo, 'demo-plugin');

  const gh2 = await parsePluginSource('https://github.com/acme/monorepo/tree/main/plugins/sub-kit');
  assert.equal(gh2.type, 'github');
  assert.equal(gh2.ref, 'main');
  assert.equal(gh2.subpath, 'plugins/sub-kit');

  const gh3 = await parsePluginSource('acme/quick-plugin#v2');
  assert.equal(gh3.type, 'github');
  assert.equal(gh3.ref, 'v2');

  const npm1 = await parsePluginSource('@scope/agy-plugin@1.2.3');
  assert.equal(npm1.type, 'npm');
  assert.equal(npm1.packageName, '@scope/agy-plugin');
  assert.equal(npm1.version, '1.2.3');

  const npm2 = await parsePluginSource('https://www.npmjs.com/package/@scope/agy-plugin');
  assert.equal(npm2.type, 'npm');
  assert.equal(npm2.packageName, '@scope/agy-plugin');

  const local1 = await parsePluginSource('"~/my-local-plugin"');
  assert.equal(local1.type, 'local');
  assert.ok(local1.localPath.endsWith(path.join('my-local-plugin')));
});

test('extractTarGz extracts valid files and rejects path traversal', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-tar-test-'));
  try {
    const validGz = buildTarBuffer([
      { name: 'package/plugin.json', content: '{"name":"tar-demo"}' },
      { name: 'package/skills/hi/SKILL.md', content: '# Hi' },
    ]);
    await extractTarGz(validGz, path.join(tmpDir, 'ok'));
    const manifest = await fs.readFile(path.join(tmpDir, 'ok', 'package', 'plugin.json'), 'utf8');
    assert.equal(manifest, '{"name":"tar-demo"}');

    const evilGz = buildTarBuffer([
      { name: '../../escape.txt', content: 'pwned' },
    ]);
    await assert.rejects(
      () => extractTarGz(evilGz, path.join(tmpDir, 'evil')),
      /Unsafe archive entry/,
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('local plugin install (copy & link), overwrite guard, list, and safe uninstall', async () => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-install-sandbox-'));
  const prevPluginsDir = process.env.ANTIGRAVITY_PLUGINS_DIR;
  const prevBuiltinDir = process.env.ANTIGRAVITY_BUILTIN_PLUGINS_DIR;
  const prevConfigPath = process.env.ANTIGRAVITY_CONFIG_PATH;

  try {
    const pluginsDir = path.join(sandbox, 'global-plugins');
    const builtinDir = path.join(sandbox, 'builtin-plugins');
    const dataDir = path.join(sandbox, 'installer-data');
    const configPath = path.join(sandbox, 'config.json');
    const srcPlugin = path.join(sandbox, 'sample-src');

    process.env.ANTIGRAVITY_PLUGINS_DIR = pluginsDir;
    process.env.ANTIGRAVITY_BUILTIN_PLUGINS_DIR = builtinDir;
    process.env.ANTIGRAVITY_CONFIG_PATH = configPath;
    await fs.writeFile(configPath, '{"plugins":{}}', 'utf8');

    await fs.mkdir(path.join(srcPlugin, 'skills', 'greet'), { recursive: true });
    await fs.mkdir(path.join(srcPlugin, 'assets'), { recursive: true });
    await fs.writeFile(
      path.join(srcPlugin, 'plugin.json'),
      JSON.stringify({
        name: 'sample-demo',
        displayName: 'Sample Demo',
        version: '0.2.0',
        description: 'Demo plugin for automated tests.',
        logo: 'assets/logo.svg',
      }),
    );
    await fs.writeFile(
      path.join(srcPlugin, 'assets', 'logo.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"></svg>',
    );
    await fs.writeFile(
      path.join(srcPlugin, 'skills', 'greet', 'SKILL.md'),
      '---\nname: greet\ndescription: demo\n---\nHello\n',
    );

    const registry = new InstallRegistry(dataDir);

    // 1. Copy install
    const res1 = await installPlugin({
      source: srcPlugin,
      mode: 'copy',
      scope: 'global',
      installRegistry: registry,
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.plugin.dir, 'sample-demo');
    assert.equal(res1.plugin.mode, 'copy');
    assert.equal(res1.hotReload.reason, 'fresh-install');
    assert.equal(res1.hotReload.manualActionRequired, false);

    // 2. Duplicate without overwrite fails with PLUGIN_EXISTS
    await assert.rejects(
      () =>
        installPlugin({
          source: srcPlugin,
          mode: 'copy',
          scope: 'global',
          overwrite: false,
          installRegistry: registry,
        }),
      (err) => err.code === 'PLUGIN_EXISTS',
    );

    // 3. Overwrite with link mode succeeds and hot-reloads
    const res2 = await installPlugin({
      source: srcPlugin,
      mode: 'link',
      scope: 'global',
      overwrite: true,
      disableSettleMs: 0,
      installRegistry: registry,
    });
    assert.equal(res2.ok, true);
    assert.equal(res2.plugin.mode, 'link');
    assert.equal(res2.hotReload.reloaded, true);
    assert.equal(res2.hotReload.method, 'config-toggle');
    assert.equal(res2.hotReload.manualActionRequired, false);

    // 4. List installed plugins includes logo data URI & symlink flag
    const inventory = await listInstalledPlugins({ registry });
    assert.equal(inventory.counts.global, 1);
    assert.equal(inventory.plugins[0].dir, 'sample-demo');
    assert.equal(inventory.plugins[0].isSymlink, true);
    assert.ok(inventory.plugins[0].logoDataUri?.startsWith('data:image/svg+xml;base64,'));

    // 5. Uninstall removes symlink without touching original source folder
    const removed = await uninstallPlugin({
      dir: 'sample-demo',
      scope: 'global',
      registry,
    });
    assert.equal(removed.ok, true);
    assert.equal(removed.wasSymlink, true);
    const srcStillExists = await fs.stat(path.join(srcPlugin, 'plugin.json'));
    assert.equal(srcStillExists.isFile(), true);

    // 6. Builtin uninstall is always blocked
    await assert.rejects(
      () => uninstallPlugin({ dir: 'swarm', scope: 'builtin', registry }),
      /Built-in plugins cannot be uninstalled/,
    );
  } finally {
    if (prevPluginsDir === undefined) delete process.env.ANTIGRAVITY_PLUGINS_DIR;
    else process.env.ANTIGRAVITY_PLUGINS_DIR = prevPluginsDir;
    if (prevBuiltinDir === undefined) delete process.env.ANTIGRAVITY_BUILTIN_PLUGINS_DIR;
    else process.env.ANTIGRAVITY_BUILTIN_PLUGINS_DIR = prevBuiltinDir;
    if (prevConfigPath === undefined) delete process.env.ANTIGRAVITY_CONFIG_PATH;
    else process.env.ANTIGRAVITY_CONFIG_PATH = prevConfigPath;
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('MCP stdio server responds to initialize, tools/list, resources/read, and tools/call', async () => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-mcp-test-'));
  const configPath = path.join(sandbox, 'config.json');
  await fs.writeFile(configPath, '{"plugins":{}}', 'utf8');
  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'server', 'index.mjs'), '--data-dir', sandbox], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ANTIGRAVITY_PLUGINS_DIR: path.join(sandbox, 'plugins'),
      ANTIGRAVITY_BUILTIN_PLUGINS_DIR: path.join(sandbox, 'builtin'),
      ANTIGRAVITY_CONFIG_PATH: configPath,
    },
  });

  let stdoutBuf = '';
  const pending = new Map();

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk;
    let idx;
    while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const resolver = pending.get(msg.id);
      if (resolver) {
        pending.delete(msg.id);
        resolver(msg);
      }
    }
  });

  const rpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${method}`)), 5000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    const init = await rpc(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });
    assert.equal(init.result.protocolVersion, '2025-03-26');
    assert.equal(init.result.serverInfo.name, 'plugin-installer');

    const toolsList = await rpc(2, 'tools/list');
    const openTool = toolsList.result.tools.find((t) => t.name === 'open_plugin_installer');
    assert.ok(openTool, 'open_plugin_installer should be registered');
    assert.equal(openTool._meta.ui.resourceUri, 'ui://plugin-installer/app.html');
    assert.equal(openTool._meta['com.google.antigravity/ui'].entrypoints.length, 2);

    const appOnlyTool = toolsList.result.tools.find((t) => t.name === 'app_install_plugin');
    assert.deepEqual(appOnlyTool._meta.ui.visibility, ['app']);

    const resRead = await rpc(3, 'resources/read', { uri: 'ui://plugin-installer/app.html' });
    assert.equal(resRead.result.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.ok(resRead.result.contents[0].text.includes('<!doctype html>'));

    const callOpen = await rpc(4, 'tools/call', { name: 'open_plugin_installer', arguments: {} });
    assert.equal(callOpen.result.structuredContent.view, 'manager');
    assert.equal(callOpen.result.structuredContent.counts.total, 0);
  } finally {
    const exitPromise = new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      child.once('close', resolve);
      setTimeout(resolve, 1000);
    });
    child.stdin.end();
    child.kill();
    await exitPromise;
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('R1: v2.35.1 validator rules, .gemini-plugin discovery, sidecars, BOM/JSONC, and agy path discovery', async () => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-r1-compat-'));
  const prevBuiltin = process.env.ANTIGRAVITY_BUILTIN_PLUGINS_DIR;
  const prevAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevPath = process.env.PATH;

  try {
    // 1. .gemini-plugin/plugin.json with category, extensions, BOM, and sidecars
    const geminiPluginDir = path.join(sandbox, 'gemini-ext-plugin');
    await fs.mkdir(path.join(geminiPluginDir, '.gemini-plugin'), { recursive: true });
    await fs.mkdir(path.join(geminiPluginDir, 'sidecars', 'helper'), { recursive: true });
    await fs.writeFile(
      path.join(geminiPluginDir, '.gemini-plugin', 'plugin.json'),
      `\uFEFF${JSON.stringify({
        name: 'gemini-ext',
        displayName: 'Gemini Extension',
        version: '1.0.0',
        category: 'productivity',
        extensions: ['ext-a'],
      })}`,
      'utf8',
    );
    await fs.writeFile(
      path.join(geminiPluginDir, 'sidecars', 'helper', 'sidecar.json'),
      `\uFEFF${JSON.stringify({ name: 'helper', command: 'node', args: ['index.js'] })}`,
      'utf8',
    );

    const vOk = await validatePluginDir(geminiPluginDir, { strict: true });
    assert.equal(vOk.valid, true, `Expected valid, got: ${vOk.errors.join('; ')}`);
    assert.deepEqual(vOk.components.sidecars, ['helper']);

    // 2. mcp_config.json mutual exclusion between url/serverUrl and command/args/env
    const hybridMcpDir = path.join(sandbox, 'hybrid-mcp');
    await fs.mkdir(hybridMcpDir, { recursive: true });
    await fs.writeFile(path.join(hybridMcpDir, 'plugin.json'), '{"name":"hybrid-mcp","version":"1.0.0"}');
    await fs.writeFile(
      path.join(hybridMcpDir, 'mcp_config.json'),
      JSON.stringify({ mcpServers: { bad: { url: 'https://example.com/mcp', command: 'npx' } } }),
    );
    const vHybrid = await validatePluginDir(hybridMcpDir, { strict: false });
    assert.equal(vHybrid.valid, false);

    // 3. Misplaced files emit warnings in non-strict mode and errors in strict mode
    const misplacedDir = path.join(sandbox, 'misplaced-files');
    await fs.mkdir(path.join(misplacedDir, 'hooks'), { recursive: true });
    await fs.writeFile(path.join(misplacedDir, 'plugin.json'), '{"name":"misplaced-files","version":"1.0.0"}');
    await fs.writeFile(path.join(misplacedDir, 'AGENTS.md'), '# root agents\n');
    await fs.writeFile(path.join(misplacedDir, '.mcp.json'), '{}');
    await fs.writeFile(path.join(misplacedDir, 'hooks', 'hooks.json'), '{}');

    const vWarn = await validatePluginDir(misplacedDir, { strict: false });
    assert.equal(vWarn.valid, true);
    assert.ok(vWarn.warnings.length >= 3);

    const vStrict = await validatePluginDir(misplacedDir, { strict: true });
    assert.equal(vStrict.valid, false);
    assert.ok(vStrict.errors.length >= 3);

    // 4. ANTIGRAVITY_APP_DATA_DIR fallback for builtin plugins & resolveAgyPath
    delete process.env.ANTIGRAVITY_BUILTIN_PLUGINS_DIR;
    process.env.ANTIGRAVITY_APP_DATA_DIR = path.join(sandbox, 'appdata');
    assert.equal(
      getBuiltinPluginsDir(),
      path.join(path.resolve(sandbox, 'appdata'), 'builtin', 'plugins'),
    );

    const fakeBinDir = path.join(sandbox, 'bin');
    await fs.mkdir(fakeBinDir, { recursive: true });
    const fakeAgyName = process.platform === 'win32' ? 'agy.cmd' : 'agy';
    const fakeAgyPath = path.join(fakeBinDir, fakeAgyName);
    await fs.writeFile(fakeAgyPath, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', {
      mode: 0o755,
    });
    process.env.PATH = fakeBinDir;
    const resolvedAgy = await resolveAgyPath();
    assert.equal(resolvedAgy, fakeAgyPath);
  } finally {
    if (prevBuiltin === undefined) delete process.env.ANTIGRAVITY_BUILTIN_PLUGINS_DIR;
    else process.env.ANTIGRAVITY_BUILTIN_PLUGINS_DIR = prevBuiltin;
    if (prevAppData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData;
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('R2: config.json is read-only (BOM/JSONC/dir-keyed), never mutated, and validatePluginDirName guards invalid names', async () => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-r2-config-'));
  const prevConfig = process.env.ANTIGRAVITY_CONFIG_PATH;
  const prevPluginsDir = process.env.ANTIGRAVITY_PLUGINS_DIR;
  const prevBuiltinDir = process.env.ANTIGRAVITY_BUILTIN_PLUGINS_DIR;

  try {
    const configPath = path.join(sandbox, 'config.json');
    const pluginsDir = path.join(sandbox, 'plugins');
    const builtinDir = path.join(sandbox, 'builtin');
    process.env.ANTIGRAVITY_CONFIG_PATH = configPath;
    process.env.ANTIGRAVITY_PLUGINS_DIR = pluginsDir;
    process.env.ANTIGRAVITY_BUILTIN_PLUGINS_DIR = builtinDir;
    assert.equal(getConfigPath(), path.resolve(configPath));

    await fs.mkdir(path.join(pluginsDir, 'dir-slug'), { recursive: true });
    await fs.writeFile(
      path.join(pluginsDir, 'dir-slug', 'plugin.json'),
      JSON.stringify({ name: 'manifest-slug', displayName: 'Dir Slug', version: '1.0.0' }),
    );
    await fs.mkdir(path.join(pluginsDir, 'My_Custom.Plugin'), { recursive: true });
    await fs.writeFile(
      path.join(pluginsDir, 'My_Custom.Plugin', 'plugin.json'),
      JSON.stringify({ name: 'my-custom', displayName: 'My Custom', version: '1.0.0' }),
    );

    const originalRaw = `\uFEFF// BOM + JSONC config\n${JSON.stringify(
      {
        userSettings: { theme: 'dark', telemetry: false },
        sidecars: { inspector: { port: 9123 } },
        plugins: {
          'dir-slug': { enabled: false, note: 'existing' },
          'My_Custom.Plugin': { enabled: true },
        },
      },
      null,
      2,
    )}`;
    await fs.writeFile(configPath, originalRaw, 'utf8');

    const cfg = await readAntigravityConfig();
    assert.deepEqual(cfg.userSettings, { theme: 'dark', telemetry: false });
    assert.deepEqual(cfg.sidecars, { inspector: { port: 9123 } });
    assert.equal(cfg.plugins['dir-slug'].enabled, false);

    const inv = await listInstalledPlugins({});
    const dirSlug = inv.plugins.find((p) => p.dir === 'dir-slug');
    const customDir = inv.plugins.find((p) => p.dir === 'My_Custom.Plugin');
    assert.equal(dirSlug.enabled, false);
    assert.equal(dirSlug.customizationUri, 'customization://dir-slug');
    assert.equal(customDir.enabled, true);
    assert.equal(customDir.customizationUri, 'customization://My_Custom.Plugin');

    // config.json must remain byte-for-byte untouched
    assert.equal(await fs.readFile(configPath, 'utf8'), originalRaw);

    // Unsafe names remain rejected
    for (const badName of ['', '   ', ' bad ', '.', '..', '../evil', 'a/b', 'a\\b', 'a\0b', 'a\nb', '__proto__', 'constructor', 'prototype']) {
      assert.throws(() => validatePluginDirName(badName), /Invalid plugin directory name/);
    }
  } finally {
    if (prevConfig === undefined) delete process.env.ANTIGRAVITY_CONFIG_PATH;
    else process.env.ANTIGRAVITY_CONFIG_PATH = prevConfig;
    if (prevPluginsDir === undefined) delete process.env.ANTIGRAVITY_PLUGINS_DIR;
    else process.env.ANTIGRAVITY_PLUGINS_DIR = prevPluginsDir;
    if (prevBuiltinDir === undefined) delete process.env.ANTIGRAVITY_BUILTIN_PLUGINS_DIR;
    else process.env.ANTIGRAVITY_BUILTIN_PLUGINS_DIR = prevBuiltinDir;
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('R2 + R3: MCP stdio does not expose app_set_plugin_enabled and app_reinstall_plugin preserves config.json byte-for-byte', async () => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-mcp-r2-r3-'));
  const pluginsDir = path.join(sandbox, 'plugins');
  const builtinDir = path.join(sandbox, 'builtin');
  const dataDir = path.join(sandbox, 'data');
  const configPath = path.join(sandbox, 'config.json');
  const srcDir = path.join(sandbox, 'src-plugin');

  await fs.mkdir(path.join(builtinDir, 'builtin-tool'), { recursive: true });
  await fs.writeFile(path.join(builtinDir, 'builtin-tool', 'plugin.json'), '{"name":"builtin-tool","displayName":"Builtin Tool"}');

  await fs.mkdir(srcDir, { recursive: true });
  await fs.writeFile(
    path.join(srcDir, 'plugin.json'),
    JSON.stringify({ name: 'manifest-slug', displayName: 'Dir Mismatch Plugin', version: '1.0.0' }),
  );
  const initialConfig = JSON.stringify(
    {
      userSettings: { locale: 'zh-CN' },
      sidecars: { keep: true },
      plugins: { 'dir-slug': { enabled: false }, 'builtin-tool': { enabled: false } },
    },
    null,
    2,
  );
  await fs.writeFile(configPath, initialConfig, 'utf8');

  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'server', 'index.mjs'), '--data-dir', dataDir], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ANTIGRAVITY_PLUGINS_DIR: pluginsDir,
      ANTIGRAVITY_BUILTIN_PLUGINS_DIR: builtinDir,
      ANTIGRAVITY_CONFIG_PATH: configPath,
    },
  });

  let stdoutBuf = '';
  const pending = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk;
    let idx;
    while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const resolver = pending.get(msg.id);
      if (resolver) {
        pending.delete(msg.id);
        resolver(msg);
      }
    }
  });

  const rpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${method}`)), 8000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    await rpc(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });

    const toolsList = await rpc(2, 'tools/list');
    assert.equal(
      toolsList.result.tools.some((t) => t.name === 'app_set_plugin_enabled'),
      false,
      'app_set_plugin_enabled must not be registered',
    );

    // Install with targetDirName !== manifest.name
    const inst = await rpc(3, 'tools/call', {
      name: 'app_install_plugin',
      arguments: { source: srcDir, targetDirName: 'dir-slug', scope: 'global' },
    });
    assert.equal(inst.result.structuredContent.ok, true);
    assert.equal(inst.result.structuredContent.install.plugin.customizationUri, 'customization://dir-slug');

    // Verify app_list_plugins reflects disabled state from config.json keyed by dir-slug
    const listRes = await rpc(4, 'tools/call', { name: 'app_list_plugins', arguments: {} });
    const dirSlugCard = listRes.result.structuredContent.plugins.find((p) => p.dir === 'dir-slug');
    assert.equal(dirSlugCard.enabled, false);
    assert.equal(dirSlugCard.customizationUri, 'customization://dir-slug');
    const builtinCard = listRes.result.structuredContent.plugins.find((p) => p.dir === 'builtin-tool');
    assert.equal(builtinCard.enabled, false);
    assert.equal(builtinCard.customizationUri, 'customization://builtin-tool');

    // Reinstall disabled plugin -> updates version and never touches config.json
    await fs.writeFile(
      path.join(srcDir, 'plugin.json'),
      JSON.stringify({ name: 'manifest-slug', displayName: 'Dir Mismatch Plugin', version: '1.1.0' }),
    );
    const reinst = await rpc(5, 'tools/call', {
      name: 'app_reinstall_plugin',
      arguments: { dir: 'dir-slug', scope: 'global' },
    });
    assert.equal(reinst.result.structuredContent.ok, true);
    assert.equal(reinst.result.structuredContent.install.hotReload.reason, 'originally-disabled');
    assert.equal(reinst.result.structuredContent.install.hotReload.reloaded, false);
    assert.equal(reinst.result.structuredContent.install.hotReload.manualActionRequired, false);
    const updatedCard = reinst.result.structuredContent.inventory.plugins.find((p) => p.dir === 'dir-slug');
    assert.equal(updatedCard.version, '1.1.0');
    assert.equal(updatedCard.enabled, false);

    // config.json must still be byte-for-byte identical
    assert.equal(await fs.readFile(configPath, 'utf8'), initialConfig);
  } finally {
    const exitPromise = new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      child.once('close', resolve);
      setTimeout(resolve, 1000);
    });
    child.stdin.end();
    child.kill();
    await exitPromise;
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('R3: installPlugin hot-reloads on transient EBUSY, rolls back config.json on persistent locks, and blocks self-update with structured hotReload', async () => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-r3-update-'));
  const prevPluginsDir = process.env.ANTIGRAVITY_PLUGINS_DIR;
  const prevConfigPath = process.env.ANTIGRAVITY_CONFIG_PATH;

  try {
    const pluginsDir = path.join(sandbox, 'plugins');
    const configPath = path.join(sandbox, 'config.json');
    const srcDir = path.join(sandbox, 'src-plugin');
    process.env.ANTIGRAVITY_PLUGINS_DIR = pluginsDir;
    process.env.ANTIGRAVITY_CONFIG_PATH = configPath;

    await fs.mkdir(srcDir, { recursive: true });
    await fs.writeFile(path.join(srcDir, 'plugin.json'), '{"name":"lock-demo","version":"1.0.0"}');
    const initialConfig = '{"plugins":{"lock-demo":{"enabled":true}},"userSettings":{"theme":"dark"}}';
    await fs.writeFile(configPath, initialConfig, 'utf8');

    // Initial install
    await installPlugin({ source: srcDir, scope: 'global' });

    // 1. Overwrite plugin while simulating transient EBUSY lock on removal -> hot-disable + replace + re-enable
    await fs.writeFile(path.join(srcDir, 'plugin.json'), '{"name":"lock-demo","version":"2.0.0"}');
    let rmAttempts = 0;

    const resOk = await installPlugin({
      source: srcDir,
      scope: 'global',
      overwrite: true,
      disableSettleMs: 0,
      removeRetries: 4,
      removeRetryDelayMs: 5,
      removeTarget: async (destPath, { attempt }) => {
        rmAttempts = attempt;
        if (attempt < 3) {
          const e = new Error('EBUSY: resource busy or locked');
          e.code = 'EBUSY';
          throw e;
        }
        await fs.rm(destPath, { recursive: true, force: true });
      },
    });

    assert.equal(rmAttempts, 3);
    assert.equal(resOk.ok, true);
    assert.equal(resOk.overwrote, true);
    assert.equal(resOk.enabled, true);
    assert.equal(resOk.hotReload.reloaded, true);
    assert.equal(resOk.hotReload.attempted, true);
    assert.equal(resOk.hotReload.method, 'config-toggle');
    assert.equal(resOk.hotReload.manualActionRequired, false);
    const parsedAfterOk = JSON.parse(await fs.readFile(configPath, 'utf8'));
    assert.deepEqual(parsedAfterOk, {
      plugins: { 'lock-demo': { enabled: true } },
      userSettings: { theme: 'dark' },
    });

    // Restore compact config to verify exact rollback preservation in steps 2 & 3
    await fs.writeFile(configPath, initialConfig, 'utf8');

    // 2. Failed source validation never touches existing files or config.json
    const brokenSrc = path.join(sandbox, 'broken-src');
    await fs.mkdir(brokenSrc, { recursive: true });
    await fs.writeFile(path.join(brokenSrc, 'plugin.json'), '{bad json');
    await assert.rejects(
      () =>
        installPlugin({
          source: brokenSrc,
          targetDirName: 'lock-demo',
          scope: 'global',
          overwrite: true,
        }),
      /Invalid JSON/,
    );
    assert.equal(await fs.readFile(configPath, 'utf8'), initialConfig);

    // 3. Persistent EBUSY after hot-disable rolls back config.json and gives manual recovery guidance (not "Disable ... first")
    await assert.rejects(
      () =>
        installPlugin({
          source: srcDir,
          scope: 'global',
          overwrite: true,
          disableSettleMs: 0,
          removeRetries: 1,
          removeRetryDelayMs: 5,
          removeTarget: async () => {
            const e = new Error('EBUSY: still locked');
            e.code = 'EBUSY';
            throw e;
          },
        }),
      (err) => {
        assert.match(err.message, /files remained locked \(EBUSY\)/);
        assert.match(err.message, /customization:\/\/lock-demo/);
        assert.doesNotMatch(err.message, /Disable "lock-demo"/);
        assert.equal(err.locked, true);
        assert.equal(err.alreadyDisabled, false);
        assert.equal(err.customizationUri, 'customization://lock-demo');
        assert.equal(err.hotReload.attempted, true);
        assert.equal(err.hotReload.succeeded, false);
        assert.equal(err.hotReload.reloaded, false);
        assert.equal(err.hotReload.manualActionRequired, true);
        assert.equal(err.hotReload.reason, 'locked-after-disable');
        assert.equal(err.hotReload.restoredEnabled, true);
        return true;
      },
    );
    assert.equal(await fs.readFile(configPath, 'utf8'), initialConfig);

    // 4. Live self-overwrite guard blocks replacing running pluginRoot with structured hotReload
    await assert.rejects(
      () =>
        installPlugin({
          source: srcDir,
          scope: 'global',
          overwrite: true,
          pluginRoot: path.join(pluginsDir, 'lock-demo'),
        }),
      (err) => {
        assert.equal(err.code, 'SELF_UPDATE_BLOCKED');
        assert.equal(err.customizationUri, 'customization://lock-demo');
        assert.equal(err.hotReload.reason, 'self-update-blocked');
        assert.equal(err.hotReload.manualActionRequired, true);
        assert.equal(err.hotReload.method, 'manual-fallback');
        return true;
      },
    );
  } finally {
    if (prevPluginsDir === undefined) delete process.env.ANTIGRAVITY_PLUGINS_DIR;
    else process.env.ANTIGRAVITY_PLUGINS_DIR = prevPluginsDir;
    if (prevConfigPath === undefined) delete process.env.ANTIGRAVITY_CONFIG_PATH;
    else process.env.ANTIGRAVITY_CONFIG_PATH = prevConfigPath;
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('R3 hardening: atomic backup/swap keeps files intact on permanent lock and rolls back on post-backup failure', async () => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-r3-atomic-'));
  const prevPluginsDir = process.env.ANTIGRAVITY_PLUGINS_DIR;
  const prevConfigPath = process.env.ANTIGRAVITY_CONFIG_PATH;
  let lockerProc = null;

  try {
    const pluginsDir = path.join(sandbox, 'plugins');
    const configPath = path.join(sandbox, 'config.json');
    const srcV1 = path.join(sandbox, 'src-v1');
    const srcV2 = path.join(sandbox, 'src-v2');
    process.env.ANTIGRAVITY_PLUGINS_DIR = pluginsDir;
    process.env.ANTIGRAVITY_CONFIG_PATH = configPath;

    await fs.mkdir(srcV1, { recursive: true });
    await fs.writeFile(path.join(srcV1, 'aaa-first.txt'), 'keep-me-v1', 'utf8');
    await fs.writeFile(
      path.join(srcV1, 'plugin.json'),
      JSON.stringify({ name: 'perm-lock-demo', version: '1.0.0' }),
    );
    await fs.writeFile(path.join(srcV1, 'zzz-locked.txt'), 'locked-content', 'utf8');

    await fs.mkdir(srcV2, { recursive: true });
    await fs.writeFile(path.join(srcV2, 'aaa-first.txt'), 'updated-v2', 'utf8');
    await fs.writeFile(
      path.join(srcV2, 'plugin.json'),
      JSON.stringify({ name: 'perm-lock-demo', version: '2.0.0' }),
    );

    await fs.writeFile(configPath, '{"plugins":{}}', 'utf8');
    await installPlugin({ source: srcV1, scope: 'global' });

    const destPath = path.join(pluginsDir, 'perm-lock-demo');
    const lockedFile = path.join(destPath, 'zzz-locked.txt');

    if (process.platform === 'win32') {
      lockerProc = spawn(
        resolvePowerShellBin(),
        [
          '-NoProfile',
          '-Command',
          `$fs = [System.IO.File]::Open($env:LOCK_TARGET, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None); [Console]::Out.WriteLine('LOCKED'); [Console]::Out.Flush(); [Console]::In.ReadLine() | Out-Null; $fs.Dispose()`,
        ],
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, LOCK_TARGET: lockedFile },
        },
      );

      await new Promise((resolve, reject) => {
        let out = '';
        let errOut = '';
        const timer = setTimeout(
          () =>
            reject(
              new Error(
                `Timed out waiting for Windows file lock (out=${JSON.stringify(out)}, err=${JSON.stringify(errOut)})`,
              ),
            ),
          8000,
        );
        lockerProc.stdout.setEncoding('utf8');
        lockerProc.stderr.setEncoding('utf8');
        lockerProc.stdout.on('data', (chunk) => {
          out += chunk;
          if (out.includes('LOCKED')) {
            clearTimeout(timer);
            resolve();
          }
        });
        lockerProc.stderr.on('data', (chunk) => {
          errOut += chunk;
        });
        lockerProc.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`Locker exited early with code ${code}: ${errOut}`));
        });
      });

      await assert.rejects(
        () =>
          installPlugin({
            source: srcV2,
            scope: 'global',
            overwrite: true,
            disableSettleMs: 0,
            removeRetries: 2,
            removeRetryDelayMs: 25,
          }),
        (err) => {
          assert.match(err.message, /files (?:are|remained) locked/);
          assert.equal(err.locked, true);
          assert.equal(err.hotReload.reason, 'locked-after-disable');
          assert.equal(err.hotReload.restoredEnabled, true);
          return true;
        },
      );
    } else {
      await assert.rejects(
        () =>
          installPlugin({
            source: srcV2,
            scope: 'global',
            overwrite: true,
            disableSettleMs: 0,
            removeRetries: 1,
            removeRetryDelayMs: 10,
            moveExistingToBackup: async () => {
              const e = new Error('EPERM: simulated atomic rename lock');
              e.code = 'EPERM';
              throw e;
            },
            installRegistry: {
              record: async () => {
                const e = new Error('EBUSY: simulated file lock');
                e.code = 'EBUSY';
                throw e;
              },
            },
          }),
        (err) => {
          assert.match(err.message, /files (?:are|remained) locked/);
          assert.equal(err.locked, true);
          assert.equal(err.hotReload.reason, 'locked-after-disable');
          return true;
        },
      );
    }

    // All existing files in destPath must remain 100% intact and config.json untouched
    assert.equal(await fs.readFile(path.join(destPath, 'aaa-first.txt'), 'utf8'), 'keep-me-v1');
    const manifestAfterLock = JSON.parse(await fs.readFile(path.join(destPath, 'plugin.json'), 'utf8'));
    assert.equal(manifestAfterLock.version, '1.0.0');
    assert.equal((await fs.lstat(lockedFile)).isFile(), true);
    assert.equal(await fs.readFile(configPath, 'utf8'), '{"plugins":{}}');

    // Release the Windows file lock and confirm locked file content was also untouched
    if (lockerProc) {
      const proc = lockerProc;
      lockerProc = null;
      await new Promise((resolve) => {
        const killTimer = setTimeout(() => {
          proc.kill();
          resolve();
        }, 2000);
        proc.once('close', () => {
          clearTimeout(killTimer);
          resolve();
        });
        proc.stdin.write('\n');
        proc.stdin.end();
      });
    }
    assert.equal(await fs.readFile(lockedFile, 'utf8'), 'locked-content');

    // Post-backup failure (after rename succeeded and v2 was copied) must restore v1 without touching config.json
    await assert.rejects(
      () =>
        installPlugin({
          source: srcV2,
          scope: 'global',
          overwrite: true,
          installRegistry: {
            record: async () => {
              throw new Error('Simulated registry failure');
            },
          },
        }),
      /Simulated registry failure/,
    );

    const manifestAfterRollback = JSON.parse(await fs.readFile(path.join(destPath, 'plugin.json'), 'utf8'));
    assert.equal(manifestAfterRollback.version, '1.0.0');
    assert.equal(await fs.readFile(path.join(destPath, 'aaa-first.txt'), 'utf8'), 'keep-me-v1');
    assert.equal(await fs.readFile(configPath, 'utf8'), '{"plugins":{}}');
    const entriesAfterRollback = await fs.readdir(pluginsDir);
    assert.deepEqual(entriesAfterRollback, ['perm-lock-demo']);

    // Unlocked update succeeds, cleans up backup directory, and hot-reloads via config.json
    const resSuccess = await installPlugin({
      source: srcV2,
      scope: 'global',
      overwrite: true,
      disableSettleMs: 0,
    });
    assert.equal(resSuccess.ok, true);
    assert.equal(resSuccess.overwrote, true);
    assert.equal(resSuccess.enabled, true);
    assert.equal(resSuccess.hotReload.reloaded, true);
    assert.equal(resSuccess.hotReload.reason, 'ok');
    const cfgAfterSuccess = JSON.parse(await fs.readFile(configPath, 'utf8'));
    assert.equal(cfgAfterSuccess.plugins['perm-lock-demo']?.enabled, true);
    const manifestV2 = JSON.parse(await fs.readFile(path.join(destPath, 'plugin.json'), 'utf8'));
    assert.equal(manifestV2.version, '2.0.0');
    const entriesAfterSuccess = await fs.readdir(pluginsDir);
    assert.deepEqual(entriesAfterSuccess, ['perm-lock-demo']);
  } finally {
    if (lockerProc && lockerProc.exitCode === null) {
      lockerProc.kill();
    }
    if (prevPluginsDir === undefined) delete process.env.ANTIGRAVITY_PLUGINS_DIR;
    else process.env.ANTIGRAVITY_PLUGINS_DIR = prevPluginsDir;
    if (prevConfigPath === undefined) delete process.env.ANTIGRAVITY_CONFIG_PATH;
    else process.env.ANTIGRAVITY_CONFIG_PATH = prevConfigPath;
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('R3 hardening: SELF_UPDATE_BLOCKED and SELF_UNINSTALL_BLOCKED catch symlinks/junctions and case mismatches', async () => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-self-guard-'));
  const prevPluginsDir = process.env.ANTIGRAVITY_PLUGINS_DIR;
  const prevConfigPath = process.env.ANTIGRAVITY_CONFIG_PATH;
  let child = null;

  const flipDriveCase = (p) => {
    if (process.platform !== 'win32' || !/^[A-Za-z]:/.test(p)) return p;
    const ch = p[0];
    return (ch === ch.toUpperCase() ? ch.toLowerCase() : ch.toUpperCase()) + p.slice(1);
  };

  try {
    const pluginsDir = path.join(sandbox, 'plugins');
    const builtinDir = path.join(sandbox, 'builtin');
    const dataDir = path.join(sandbox, 'data');
    const configPath = path.join(sandbox, 'config.json');
    const fakeSelfRoot = path.join(sandbox, 'fake-self-root');
    const updateSrc = path.join(sandbox, 'update-src');

    process.env.ANTIGRAVITY_PLUGINS_DIR = pluginsDir;
    process.env.ANTIGRAVITY_CONFIG_PATH = configPath;

    await fs.mkdir(pluginsDir, { recursive: true });
    await fs.mkdir(builtinDir, { recursive: true });
    await fs.mkdir(fakeSelfRoot, { recursive: true });
    await fs.mkdir(updateSrc, { recursive: true });
    await fs.writeFile(path.join(fakeSelfRoot, 'plugin.json'), '{"name":"self-link","version":"1.0.0"}');
    await fs.writeFile(path.join(updateSrc, 'plugin.json'), '{"name":"self-link","version":"2.0.0"}');
    await fs.writeFile(configPath, '{"plugins":{}}', 'utf8');

    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    const linkedInstall = path.join(pluginsDir, 'self-link');
    await fs.symlink(fakeSelfRoot, linkedInstall, linkType);

    // isSamePath matches junctions/symlinks and Windows case differences
    assert.equal(await isSamePath(linkedInstall, fakeSelfRoot), true);
    if (process.platform === 'win32') {
      assert.equal(await isSamePath(flipDriveCase(fakeSelfRoot), fakeSelfRoot), true);
    }

    // SELF_UPDATE_BLOCKED via junction/symlink
    await assert.rejects(
      () =>
        installPlugin({
          source: updateSrc,
          targetDirName: 'self-link',
          scope: 'global',
          overwrite: true,
          pluginRoot: fakeSelfRoot,
        }),
      (err) => err.code === 'SELF_UPDATE_BLOCKED',
    );

    // SELF_UPDATE_BLOCKED via Windows drive/path case mismatch
    if (process.platform === 'win32') {
      await fs.writeFile(path.join(updateSrc, 'plugin.json'), '{"name":"self-case","version":"1.0.0"}');
      await installPlugin({ source: updateSrc, scope: 'global' });
      const caseDir = path.join(pluginsDir, 'self-case');
      await assert.rejects(
        () =>
          installPlugin({
            source: updateSrc,
            targetDirName: 'self-case',
            scope: 'global',
            overwrite: true,
            pluginRoot: flipDriveCase(caseDir).replace('self-case', 'SELF-CASE'),
          }),
        (err) => err.code === 'SELF_UPDATE_BLOCKED',
      );
    }

    // SELF_UNINSTALL_BLOCKED via junction/symlink directly
    await assert.rejects(
      () =>
        uninstallPlugin({
          dir: 'self-link',
          scope: 'global',
          pluginRoot: fakeSelfRoot,
        }),
      (err) => err.code === 'SELF_UNINSTALL_BLOCKED',
    );
    assert.equal((await fs.lstat(linkedInstall)).isSymbolicLink(), true);

    // SELF_DISABLE_BLOCKED and SELF_UNINSTALL_BLOCKED over MCP stdio with junction + flipped Windows drive casing
    const selfJunction = path.join(pluginsDir, 'plugin-installer');
    await fs.symlink(REPO_ROOT, selfJunction, linkType);

    child = spawn(process.execPath, [path.join(REPO_ROOT, 'server', 'index.mjs'), '--data-dir', dataDir], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ANTIGRAVITY_PLUGINS_DIR: flipDriveCase(pluginsDir),
        ANTIGRAVITY_BUILTIN_PLUGINS_DIR: builtinDir,
        ANTIGRAVITY_CONFIG_PATH: configPath,
      },
    });

    let stdoutBuf = '';
    const pending = new Map();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk;
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, idx).trim();
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const resolver = pending.get(msg.id);
        if (resolver) {
          pending.delete(msg.id);
          resolver(msg);
        }
      }
    });

    const rpc = (id, method, params = {}) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${method}`)), 8000);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });

    await rpc(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });

    const uninstRes = await rpc(2, 'tools/call', {
      name: 'app_uninstall_plugin',
      arguments: { dir: 'plugin-installer', scope: 'global' },
    });
    assert.equal(uninstRes.result.structuredContent.ok, false);
    assert.equal(uninstRes.result.structuredContent.code, 'SELF_UNINSTALL_BLOCKED');
    assert.equal((await fs.lstat(selfJunction)).isSymbolicLink(), true);
    assert.equal((await fs.stat(path.join(REPO_ROOT, 'plugin.json'))).isFile(), true);
  } finally {
    if (child) {
      const exitPromise = new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve();
          return;
        }
        child.once('close', resolve);
        setTimeout(resolve, 1000);
      });
      child.stdin.end();
      child.kill();
      await exitPromise;
    }
    if (prevPluginsDir === undefined) delete process.env.ANTIGRAVITY_PLUGINS_DIR;
    else process.env.ANTIGRAVITY_PLUGINS_DIR = prevPluginsDir;
    if (prevConfigPath === undefined) delete process.env.ANTIGRAVITY_CONFIG_PATH;
    else process.env.ANTIGRAVITY_CONFIG_PATH = prevConfigPath;
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('R3 hardening: symlink/junction overwrite with mode=copy failing mid-copy removes partial dir and restores junction without touching config.json', async () => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-link-copy-rollback-'));
  const prevPluginsDir = process.env.ANTIGRAVITY_PLUGINS_DIR;
  const prevConfigPath = process.env.ANTIGRAVITY_CONFIG_PATH;
  let lockerProc = null;

  try {
    const pluginsDir = path.join(sandbox, 'plugins');
    const dataDir = path.join(sandbox, 'data');
    const configPath = path.join(sandbox, 'config.json');
    const srcV1 = path.join(sandbox, 'src-v1');
    const srcV2 = path.join(sandbox, 'src-v2');

    process.env.ANTIGRAVITY_PLUGINS_DIR = pluginsDir;
    process.env.ANTIGRAVITY_CONFIG_PATH = configPath;

    await fs.mkdir(srcV1, { recursive: true });
    await fs.writeFile(
      path.join(srcV1, 'plugin.json'),
      JSON.stringify({ name: 'link-rollback', version: '1.0.0' }),
    );
    await fs.writeFile(path.join(srcV1, 'aaa-v1.txt'), 'v1-intact', 'utf8');

    await fs.mkdir(srcV2, { recursive: true });
    await fs.writeFile(path.join(srcV2, 'aaa-first.txt'), 'partial-v2', 'utf8');
    await fs.writeFile(
      path.join(srcV2, 'plugin.json'),
      JSON.stringify({ name: 'link-rollback', version: '2.0.0' }),
    );
    const v2LockedFile = path.join(srcV2, 'zzz-locked.txt');
    await fs.writeFile(v2LockedFile, 'locked-v2-source', 'utf8');
    const initialConfig = '{"plugins":{"link-rollback":{"enabled":true}}}';
    await fs.writeFile(configPath, initialConfig, 'utf8');

    const registry = new InstallRegistry(dataDir);
    await installPlugin({
      source: srcV1,
      sourceType: 'local',
      mode: 'link',
      scope: 'global',
      installRegistry: registry,
    });

    const destPath = path.join(pluginsDir, 'link-rollback');
    assert.equal((await fs.lstat(destPath)).isSymbolicLink(), true);
    assert.equal(await isSamePath(destPath, srcV1), true);

    if (process.platform === 'win32') {
      lockerProc = spawn(
        resolvePowerShellBin(),
        [
          '-NoProfile',
          '-Command',
          `$fs = [System.IO.File]::Open($env:LOCK_TARGET, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None); [Console]::Out.WriteLine('LOCKED'); [Console]::Out.Flush(); [Console]::In.ReadLine() | Out-Null; $fs.Dispose()`,
        ],
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, LOCK_TARGET: v2LockedFile },
        },
      );

      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for Windows source file lock')), 8000);
        let out = '';
        lockerProc.stdout.setEncoding('utf8');
        lockerProc.stdout.on('data', (chunk) => {
          out += chunk;
          if (out.includes('LOCKED')) {
            clearTimeout(timer);
            resolve();
          }
        });
        lockerProc.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`Locker exited early with code ${code}`));
        });
      });

      await assert.rejects(() =>
        installPlugin({
          source: srcV2,
          sourceType: 'local',
          mode: 'copy',
          scope: 'global',
          overwrite: true,
          installRegistry: registry,
        }),
      );
    } else {
      await assert.rejects(() =>
        installPlugin({
          source: srcV2,
          sourceType: 'local',
          mode: 'copy',
          scope: 'global',
          overwrite: true,
          installRegistry: {
            record: async () => {
              throw new Error('Simulated registry failure');
            },
          },
        }),
      );
    }

    // Partial copy must be gone and original junction -> srcV1 restored; config.json untouched
    const restoredStat = await fs.lstat(destPath);
    assert.equal(restoredStat.isSymbolicLink(), true);
    assert.equal(await isSamePath(destPath, srcV1), true);
    const restoredManifest = JSON.parse(await fs.readFile(path.join(destPath, 'plugin.json'), 'utf8'));
    assert.equal(restoredManifest.version, '1.0.0');
    assert.equal(await fs.readFile(path.join(destPath, 'aaa-v1.txt'), 'utf8'), 'v1-intact');
    await assert.rejects(() => fs.lstat(path.join(destPath, 'aaa-first.txt')));
    assert.equal(await fs.readFile(configPath, 'utf8'), initialConfig);
  } finally {
    if (lockerProc) {
      const proc = lockerProc;
      lockerProc = null;
      await new Promise((resolve) => {
        const killTimer = setTimeout(() => {
          proc.kill();
          resolve();
        }, 2000);
        proc.once('close', () => {
          clearTimeout(killTimer);
          resolve();
        });
        proc.stdin.write('\n');
        proc.stdin.end();
      });
    }
    if (prevPluginsDir === undefined) delete process.env.ANTIGRAVITY_PLUGINS_DIR;
    else process.env.ANTIGRAVITY_PLUGINS_DIR = prevPluginsDir;
    if (prevConfigPath === undefined) delete process.env.ANTIGRAVITY_CONFIG_PATH;
    else process.env.ANTIGRAVITY_CONFIG_PATH = prevConfigPath;
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('R4: disabled plugin falls back to in-place sync when directory rename is blocked by watcher/EPERM', async () => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-r4-inplace-ok-'));
  const prevPluginsDir = process.env.ANTIGRAVITY_PLUGINS_DIR;
  const prevConfigPath = process.env.ANTIGRAVITY_CONFIG_PATH;
  const watchers = [];

  try {
    const pluginsDir = path.join(sandbox, 'plugins');
    const configPath = path.join(sandbox, 'config.json');
    const srcV1 = path.join(sandbox, 'src-v1');
    const srcV2 = path.join(sandbox, 'src-v2');
    process.env.ANTIGRAVITY_PLUGINS_DIR = pluginsDir;
    process.env.ANTIGRAVITY_CONFIG_PATH = configPath;

    // v1 layout: includes subdir, obsolete file, obsolete watched dir, and file<->dir type flips
    await fs.mkdir(path.join(srcV1, 'sidecars', 'inspector'), { recursive: true });
    await fs.mkdir(path.join(srcV1, 'obsolete-dir'), { recursive: true });
    await fs.mkdir(path.join(srcV1, 'flip-dir-to-file'), { recursive: true });
    await fs.writeFile(
      path.join(srcV1, 'plugin.json'),
      JSON.stringify({ name: 'disabled-watch-demo', version: '1.0.0' }),
    );
    await fs.writeFile(path.join(srcV1, 'keep.txt'), 'v1-keep', 'utf8');
    await fs.writeFile(path.join(srcV1, 'obsolete-root.txt'), 'remove-me', 'utf8');
    await fs.writeFile(path.join(srcV1, 'sidecars', 'inspector', 'main.mjs'), 'console.log("v1");', 'utf8');
    await fs.writeFile(path.join(srcV1, 'obsolete-dir', 'old.txt'), 'old-nested', 'utf8');
    await fs.writeFile(path.join(srcV1, 'flip-dir-to-file', 'inside.txt'), 'was-dir', 'utf8');
    await fs.writeFile(path.join(srcV1, 'flip-file-to-dir'), 'was-file', 'utf8');

    // v2 layout
    await fs.mkdir(path.join(srcV2, 'sidecars', 'inspector'), { recursive: true });
    await fs.mkdir(path.join(srcV2, 'new-dir'), { recursive: true });
    await fs.mkdir(path.join(srcV2, 'flip-file-to-dir'), { recursive: true });
    await fs.writeFile(
      path.join(srcV2, 'plugin.json'),
      JSON.stringify({ name: 'disabled-watch-demo', version: '2.0.0' }),
    );
    await fs.writeFile(path.join(srcV2, 'keep.txt'), 'v2-keep', 'utf8');
    await fs.writeFile(path.join(srcV2, 'sidecars', 'inspector', 'main.mjs'), 'console.log("v2");', 'utf8');
    await fs.writeFile(path.join(srcV2, 'new-dir', 'added.txt'), 'brand-new', 'utf8');
    await fs.writeFile(path.join(srcV2, 'flip-dir-to-file'), 'now-file', 'utf8');
    await fs.writeFile(path.join(srcV2, 'flip-file-to-dir', 'child.txt'), 'now-dir-child', 'utf8');

    const initialConfig = JSON.stringify(
      { plugins: { 'disabled-watch-demo': { enabled: false } } },
      null,
      2,
    );
    await fs.writeFile(configPath, initialConfig, 'utf8');

    await installPlugin({ source: srcV1, scope: 'global' });
    const destPath = path.join(pluginsDir, 'disabled-watch-demo');

    // Simulate language_server.exe watching subdirectories on Windows, and fall back to simulated EPERM elsewhere
    let moveHook = null;
    if (process.platform === 'win32') {
      watchers.push(fsWatch(path.join(destPath, 'sidecars', 'inspector'), () => {}));
      watchers.push(fsWatch(path.join(destPath, 'obsolete-dir'), () => {}));
    } else {
      moveHook = async () => {
        const e = new Error('EPERM: simulated watcher lock on rename');
        e.code = 'EPERM';
        throw e;
      };
    }

    const res = await installPlugin({
      source: srcV2,
      scope: 'global',
      overwrite: true,
      removeRetries: 2,
      removeRetryDelayMs: 20,
      moveExistingToBackup: moveHook,
    });

    assert.equal(res.ok, true);
    assert.equal(res.overwrote, true);
    assert.equal(res.replacementMode, 'in-place');
    assert.equal(res.enabled, false);
    assert.equal(res.hotReload.reason, 'originally-disabled');
    assert.equal(res.hotReload.attempted, false);
    assert.equal(res.hotReload.reloaded, false);
    assert.equal(res.hotReload.fallbackUsed, true);
    assert.equal(res.hotReload.manualActionRequired, false);

    // Verify updated, added, flipped, and pruned files
    const manifest = JSON.parse(await fs.readFile(path.join(destPath, 'plugin.json'), 'utf8'));
    assert.equal(manifest.version, '2.0.0');
    assert.equal(await fs.readFile(path.join(destPath, 'keep.txt'), 'utf8'), 'v2-keep');
    assert.equal(
      await fs.readFile(path.join(destPath, 'sidecars', 'inspector', 'main.mjs'), 'utf8'),
      'console.log("v2");',
    );
    assert.equal(await fs.readFile(path.join(destPath, 'new-dir', 'added.txt'), 'utf8'), 'brand-new');
    assert.equal(await fs.readFile(path.join(destPath, 'flip-dir-to-file'), 'utf8'), 'now-file');
    assert.equal(
      await fs.readFile(path.join(destPath, 'flip-file-to-dir', 'child.txt'), 'utf8'),
      'now-dir-child',
    );
    await assert.rejects(() => fs.lstat(path.join(destPath, 'obsolete-root.txt')), { code: 'ENOENT' });
    await assert.rejects(() => fs.lstat(path.join(destPath, 'obsolete-dir', 'old.txt')), { code: 'ENOENT' });

    // config.json untouched and no sibling .backup directories left behind in pluginsDir
    assert.equal(await fs.readFile(configPath, 'utf8'), initialConfig);
    const rootEntries = await fs.readdir(pluginsDir);
    assert.deepEqual(rootEntries, ['disabled-watch-demo']);
  } finally {
    for (const w of watchers) {
      try {
        w.close();
      } catch {
        // Ignore
      }
    }
    if (prevPluginsDir === undefined) delete process.env.ANTIGRAVITY_PLUGINS_DIR;
    else process.env.ANTIGRAVITY_PLUGINS_DIR = prevPluginsDir;
    if (prevConfigPath === undefined) delete process.env.ANTIGRAVITY_CONFIG_PATH;
    else process.env.ANTIGRAVITY_CONFIG_PATH = prevConfigPath;
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('R4: disabled plugin in-place sync rolls back on genuinely locked file and reports locked=true + alreadyDisabled=true', async () => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-r4-inplace-rollback-'));
  const prevPluginsDir = process.env.ANTIGRAVITY_PLUGINS_DIR;
  const prevConfigPath = process.env.ANTIGRAVITY_CONFIG_PATH;
  let lockerProc = null;

  const stopLocker = async () => {
    if (!lockerProc) return;
    const proc = lockerProc;
    lockerProc = null;
    await new Promise((resolve) => {
      const killTimer = setTimeout(() => {
        proc.kill();
        resolve();
      }, 2000);
      proc.once('close', () => {
        clearTimeout(killTimer);
        resolve();
      });
      proc.stdin.write('\n');
      proc.stdin.end();
    });
  };

  try {
    const pluginsDir = path.join(sandbox, 'plugins');
    const configPath = path.join(sandbox, 'config.json');
    const srcV1 = path.join(sandbox, 'src-v1');
    const srcV2 = path.join(sandbox, 'src-v2');
    process.env.ANTIGRAVITY_PLUGINS_DIR = pluginsDir;
    process.env.ANTIGRAVITY_CONFIG_PATH = configPath;

    await fs.mkdir(srcV1, { recursive: true });
    await fs.writeFile(path.join(srcV1, 'aaa-first.txt'), 'v1-first', 'utf8');
    await fs.writeFile(
      path.join(srcV1, 'plugin.json'),
      JSON.stringify({ name: 'disabled-locked-file', version: '1.0.0' }),
    );
    await fs.writeFile(path.join(srcV1, 'zzz-locked.txt'), 'v1-locked', 'utf8');

    await fs.mkdir(srcV2, { recursive: true });
    await fs.writeFile(path.join(srcV2, 'aaa-first.txt'), 'v2-first', 'utf8');
    await fs.writeFile(path.join(srcV2, 'added-v2.txt'), 'should-be-rolled-back', 'utf8');
    await fs.writeFile(
      path.join(srcV2, 'plugin.json'),
      JSON.stringify({ name: 'disabled-locked-file', version: '2.0.0' }),
    );
    await fs.writeFile(path.join(srcV2, 'zzz-locked.txt'), 'v2-locked', 'utf8');

    const initialConfig = JSON.stringify(
      { plugins: { 'disabled-locked-file': { enabled: false } } },
      null,
      2,
    );
    await fs.writeFile(configPath, initialConfig, 'utf8');

    await installPlugin({ source: srcV1, scope: 'global' });
    const destPath = path.join(pluginsDir, 'disabled-locked-file');
    const lockedFile = path.join(destPath, 'zzz-locked.txt');

    if (process.platform === 'win32') {
      // Lock with FileShare.Read so backup copy succeeds, aaa-first.txt updates,
      // and then overwriting zzz-locked.txt fails mid-sync to exercise full rollback.
      lockerProc = spawn(
        resolvePowerShellBin(),
        [
          '-NoProfile',
          '-Command',
          `$fs = [System.IO.File]::Open($env:LOCK_TARGET, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::Read); [Console]::Out.WriteLine('LOCKED'); [Console]::Out.Flush(); [Console]::In.ReadLine() | Out-Null; $fs.Dispose()`,
        ],
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, LOCK_TARGET: lockedFile },
        },
      );

      await new Promise((resolve, reject) => {
        let out = '';
        let errOut = '';
        const timer = setTimeout(
          () =>
            reject(
              new Error(
                `Timed out waiting for Windows file lock (out=${JSON.stringify(out)}, err=${JSON.stringify(errOut)})`,
              ),
            ),
          8000,
        );
        lockerProc.stdout.setEncoding('utf8');
        lockerProc.stderr.setEncoding('utf8');
        lockerProc.stdout.on('data', (chunk) => {
          out += chunk;
          if (out.includes('LOCKED')) {
            clearTimeout(timer);
            resolve();
          }
        });
        lockerProc.stderr.on('data', (chunk) => {
          errOut += chunk;
        });
        lockerProc.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`Locker exited early with code ${code}: ${errOut}`));
        });
      });

      await assert.rejects(
        () =>
          installPlugin({
            source: srcV2,
            scope: 'global',
            overwrite: true,
            removeRetries: 1,
            removeRetryDelayMs: 20,
          }),
        (err) => {
          assert.equal(err.locked, true);
          assert.equal(err.alreadyDisabled, true);
          assert.equal(err.hotReload.reason, 'locked-after-disable');
          assert.equal(err.hotReload.attempted, false);
          assert.equal(err.hotReload.manualActionRequired, true);
          assert.equal(err.hotReload.previousEnabled, false);
          assert.equal(err.hotReload.restoredEnabled, false);
          assert.match(err.message, /disabled plugin/i);
          assert.match(err.message, /files are locked/i);
          assert.match(err.message, /at "zzz-locked\.txt"/);
          assert.doesNotMatch(err.message, /Disable "disabled-locked-file"/);
          return true;
        },
      );

      // Verify full rollback of modified and newly added files while locked file stays v1
      assert.equal(await fs.readFile(path.join(destPath, 'aaa-first.txt'), 'utf8'), 'v1-first');
      const rolledBackManifest = JSON.parse(await fs.readFile(path.join(destPath, 'plugin.json'), 'utf8'));
      assert.equal(rolledBackManifest.version, '1.0.0');
      await assert.rejects(() => fs.lstat(path.join(destPath, 'added-v2.txt')), { code: 'ENOENT' });
      assert.equal(await fs.readFile(configPath, 'utf8'), initialConfig);
      await stopLocker();
      assert.equal(await fs.readFile(lockedFile, 'utf8'), 'v1-locked');
    } else {
      // Cross-platform fallback: verify post-sync failure rolls back and non-writable file reports alreadyDisabled
      await assert.rejects(
        () =>
          installPlugin({
            source: srcV2,
            scope: 'global',
            overwrite: true,
            removeRetries: 1,
            removeRetryDelayMs: 10,
            moveExistingToBackup: async () => {
              const e = new Error('EPERM: simulated rename lock');
              e.code = 'EPERM';
              throw e;
            },
            installRegistry: {
              record: async () => {
                const e = new Error('EBUSY: simulated post-sync lock');
                e.code = 'EBUSY';
                throw e;
              },
            },
          }),
        (err) => {
          assert.equal(err.locked, true);
          assert.equal(err.alreadyDisabled, true);
          return true;
        },
      );
      assert.equal(await fs.readFile(path.join(destPath, 'aaa-first.txt'), 'utf8'), 'v1-first');
      await assert.rejects(() => fs.lstat(path.join(destPath, 'added-v2.txt')), { code: 'ENOENT' });
    }
  } finally {
    await stopLocker();
    if (prevPluginsDir === undefined) delete process.env.ANTIGRAVITY_PLUGINS_DIR;
    else process.env.ANTIGRAVITY_PLUGINS_DIR = prevPluginsDir;
    if (prevConfigPath === undefined) delete process.env.ANTIGRAVITY_CONFIG_PATH;
    else process.env.ANTIGRAVITY_CONFIG_PATH = prevConfigPath;
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('R4: enabled plugin under directory lock hot-reloads via config-toggle+in-place-sync', async () => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-r4-enabled-lock-'));
  const prevPluginsDir = process.env.ANTIGRAVITY_PLUGINS_DIR;
  const prevConfigPath = process.env.ANTIGRAVITY_CONFIG_PATH;
  let watcher = null;

  try {
    const pluginsDir = path.join(sandbox, 'plugins');
    const configPath = path.join(sandbox, 'config.json');
    const srcV1 = path.join(sandbox, 'src-v1');
    const srcV2 = path.join(sandbox, 'src-v2');
    process.env.ANTIGRAVITY_PLUGINS_DIR = pluginsDir;
    process.env.ANTIGRAVITY_CONFIG_PATH = configPath;

    await fs.mkdir(path.join(srcV1, 'sidecars', 'inspector'), { recursive: true });
    await fs.writeFile(
      path.join(srcV1, 'plugin.json'),
      JSON.stringify({ name: 'enabled-watch-demo', version: '1.0.0' }),
    );
    await fs.writeFile(path.join(srcV1, 'sidecars', 'inspector', 'main.mjs'), 'v1', 'utf8');

    await fs.mkdir(path.join(srcV2, 'sidecars', 'inspector'), { recursive: true });
    await fs.writeFile(
      path.join(srcV2, 'plugin.json'),
      JSON.stringify({ name: 'enabled-watch-demo', version: '2.0.0' }),
    );
    await fs.writeFile(path.join(srcV2, 'sidecars', 'inspector', 'main.mjs'), 'v2', 'utf8');

    const initialConfig = JSON.stringify(
      { plugins: { 'enabled-watch-demo': { enabled: true } } },
      null,
      2,
    );
    await fs.writeFile(configPath, initialConfig, 'utf8');

    await installPlugin({ source: srcV1, scope: 'global' });
    const destPath = path.join(pluginsDir, 'enabled-watch-demo');

    let moveHook = null;
    if (process.platform === 'win32') {
      watcher = fsWatch(path.join(destPath, 'sidecars', 'inspector'), () => {});
    } else {
      moveHook = async () => {
        const e = new Error('EPERM: simulated watcher lock');
        e.code = 'EPERM';
        throw e;
      };
    }

    const res = await installPlugin({
      source: srcV2,
      scope: 'global',
      overwrite: true,
      disableSettleMs: 0,
      removeRetries: 1,
      removeRetryDelayMs: 20,
      moveExistingToBackup: moveHook,
    });

    assert.equal(res.ok, true);
    assert.equal(res.overwrote, true);
    assert.equal(res.replacementMode, 'in-place');
    assert.equal(res.enabled, true);
    assert.equal(res.hotReload.supported, true);
    assert.equal(res.hotReload.attempted, true);
    assert.equal(res.hotReload.succeeded, true);
    assert.equal(res.hotReload.reloaded, true);
    assert.equal(res.hotReload.fallbackUsed, true);
    assert.equal(res.hotReload.manualActionRequired, false);
    assert.equal(res.hotReload.method, 'config-toggle+in-place-sync');
    assert.equal(res.hotReload.reason, 'ok');

    const manifest = JSON.parse(await fs.readFile(path.join(destPath, 'plugin.json'), 'utf8'));
    assert.equal(manifest.version, '2.0.0');
    assert.equal(await fs.readFile(path.join(destPath, 'sidecars', 'inspector', 'main.mjs'), 'utf8'), 'v2');
    const cfgAfter = JSON.parse(await fs.readFile(configPath, 'utf8'));
    assert.equal(cfgAfter.plugins['enabled-watch-demo'].enabled, true);
  } finally {
    if (watcher) {
      try {
        watcher.close();
      } catch {
        // Ignore
      }
    }
    if (prevPluginsDir === undefined) delete process.env.ANTIGRAVITY_PLUGINS_DIR;
    else process.env.ANTIGRAVITY_PLUGINS_DIR = prevPluginsDir;
    if (prevConfigPath === undefined) delete process.env.ANTIGRAVITY_CONFIG_PATH;
    else process.env.ANTIGRAVITY_CONFIG_PATH = prevConfigPath;
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test(
  'R4: MCP stdio app_reinstall_plugin succeeds in-place on watched disabled plugin and forwards alreadyDisabled on hard file lock',
  { skip: process.platform !== 'win32' },
  async () => {
    const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-r4-mcp-lock-'));
    const pluginsDir = path.join(sandbox, 'plugins');
    const builtinDir = path.join(sandbox, 'builtin');
    const dataDir = path.join(sandbox, 'data');
    const configPath = path.join(sandbox, 'config.json');
    const srcDir = path.join(sandbox, 'src-plugin');
    let child = null;
    let watcher = null;
    let lockerProc = null;

    const stopLocker = async () => {
      if (!lockerProc) return;
      const proc = lockerProc;
      lockerProc = null;
      await new Promise((resolve) => {
        const killTimer = setTimeout(() => {
          proc.kill();
          resolve();
        }, 2000);
        proc.once('close', () => {
          clearTimeout(killTimer);
          resolve();
        });
        proc.stdin.write('\n');
        proc.stdin.end();
      });
    };

    try {
      await fs.mkdir(path.join(srcDir, 'sidecars', 'inspector'), { recursive: true });
      await fs.writeFile(
        path.join(srcDir, 'plugin.json'),
        JSON.stringify({ name: 'mcp-watch-demo', displayName: 'MCP Watch Demo', version: '1.0.0' }),
      );
      await fs.writeFile(path.join(srcDir, 'sidecars', 'inspector', 'main.mjs'), 'v1', 'utf8');
      await fs.writeFile(
        configPath,
        JSON.stringify({ plugins: { 'mcp-watch-demo': { enabled: false } } }, null, 2),
        'utf8',
      );

      child = spawn(process.execPath, [path.join(REPO_ROOT, 'server', 'index.mjs'), '--data-dir', dataDir], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          ANTIGRAVITY_PLUGINS_DIR: pluginsDir,
          ANTIGRAVITY_BUILTIN_PLUGINS_DIR: builtinDir,
          ANTIGRAVITY_CONFIG_PATH: configPath,
        },
      });

      let stdoutBuf = '';
      const pending = new Map();
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdoutBuf += chunk;
        let idx;
        while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
          const line = stdoutBuf.slice(0, idx).trim();
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          const resolver = pending.get(msg.id);
          if (resolver) {
            pending.delete(msg.id);
            resolver(msg);
          }
        }
      });

      const rpc = (id, method, params = {}) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${method}`)), 12000);
          pending.set(id, (msg) => {
            clearTimeout(timer);
            resolve(msg);
          });
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        });

      await rpc(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });

      const inst = await rpc(2, 'tools/call', {
        name: 'app_install_plugin',
        arguments: { source: srcDir, scope: 'global' },
      });
      assert.equal(inst.result.structuredContent.ok, true);

      const destPath = path.join(pluginsDir, 'mcp-watch-demo');
      watcher = fsWatch(path.join(destPath, 'sidecars', 'inspector'), () => {});

      // 1. Disabled + watched subdir -> app_reinstall_plugin succeeds in-place
      await fs.writeFile(
        path.join(srcDir, 'plugin.json'),
        JSON.stringify({ name: 'mcp-watch-demo', displayName: 'MCP Watch Demo', version: '2.0.0' }),
      );
      await fs.writeFile(path.join(srcDir, 'sidecars', 'inspector', 'main.mjs'), 'v2', 'utf8');

      const updOk = await rpc(3, 'tools/call', {
        name: 'app_reinstall_plugin',
        arguments: { dir: 'mcp-watch-demo', scope: 'global' },
      });
      assert.equal(updOk.result.structuredContent.ok, true);
      assert.equal(updOk.result.structuredContent.install.replacementMode, 'in-place');
      assert.equal(updOk.result.structuredContent.install.plugin.version, '2.0.0');

      // 2. Disabled + genuinely locked file -> forwards locked=true, alreadyDisabled=true
      const lockedFile = path.join(destPath, 'sidecars', 'inspector', 'main.mjs');
      lockerProc = spawn(
        resolvePowerShellBin(),
        [
          '-NoProfile',
          '-Command',
          `$fs = [System.IO.File]::Open($env:LOCK_TARGET, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::Read); [Console]::Out.WriteLine('LOCKED'); [Console]::Out.Flush(); [Console]::In.ReadLine() | Out-Null; $fs.Dispose()`,
        ],
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, LOCK_TARGET: lockedFile },
        },
      );
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for lock')), 8000);
        let out = '';
        lockerProc.stdout.setEncoding('utf8');
        lockerProc.stdout.on('data', (chunk) => {
          out += chunk;
          if (out.includes('LOCKED')) {
            clearTimeout(timer);
            resolve();
          }
        });
        lockerProc.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`Locker exited early with code ${code}`));
        });
      });

      const updFail = await rpc(4, 'tools/call', {
        name: 'app_reinstall_plugin',
        arguments: { dir: 'mcp-watch-demo', scope: 'global' },
      });
      assert.equal(updFail.result.structuredContent.ok, false);
      assert.equal(updFail.result.structuredContent.locked, true);
      assert.equal(updFail.result.structuredContent.alreadyDisabled, true);
      assert.equal(updFail.result.structuredContent.hotReload.reason, 'locked-after-disable');
      assert.equal(updFail.result.structuredContent.hotReload.manualActionRequired, true);

      // 3. Enabled + watched subdir -> hot-reloads in-place via config-toggle+in-place-sync
      await stopLocker();
      await fs.writeFile(
        configPath,
        JSON.stringify({ plugins: { 'mcp-watch-demo': { enabled: true } } }, null, 2),
        'utf8',
      );
      await fs.writeFile(
        path.join(srcDir, 'plugin.json'),
        JSON.stringify({ name: 'mcp-watch-demo', displayName: 'MCP Watch Demo', version: '2.1.0' }),
      );
      await fs.writeFile(path.join(srcDir, 'sidecars', 'inspector', 'main.mjs'), 'v2.1', 'utf8');
      const updEnabledHot = await rpc(5, 'tools/call', {
        name: 'app_install_plugin',
        arguments: { source: srcDir, scope: 'global', overwrite: true },
      });
      assert.equal(updEnabledHot.result.structuredContent.ok, true);
      assert.equal(updEnabledHot.result.structuredContent.install.replacementMode, 'in-place');
      assert.equal(updEnabledHot.result.structuredContent.install.enabled, true);
      assert.equal(updEnabledHot.result.structuredContent.install.hotReload.reloaded, true);
      assert.equal(updEnabledHot.result.structuredContent.install.hotReload.method, 'config-toggle+in-place-sync');
      assert.equal(updEnabledHot.result.structuredContent.install.hotReload.manualActionRequired, false);
      assert.equal(
        await fs.readFile(path.join(destPath, 'sidecars', 'inspector', 'main.mjs'), 'utf8'),
        'v2.1',
      );
    } finally {
      await stopLocker();
      if (watcher) {
        try {
          watcher.close();
        } catch {
          // Ignore
        }
      }
      if (child) {
        const exitPromise = new Promise((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) {
            resolve();
            return;
          }
          child.once('close', resolve);
          setTimeout(resolve, 1000);
        });
        child.stdin.end();
        child.kill();
        await exitPromise;
      }
      await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  },
);


// ============================================================================
// Milestone M1 Expansion: Groups A, B, C, D
// ============================================================================

async function withIsolatedSandbox(prefix, fn) {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const prevPluginsDir = process.env.ANTIGRAVITY_PLUGINS_DIR;
  const prevBuiltinDir = process.env.ANTIGRAVITY_BUILTIN_PLUGINS_DIR;
  const prevConfigPath = process.env.ANTIGRAVITY_CONFIG_PATH;
  const prevAppDataDir = process.env.ANTIGRAVITY_APP_DATA_DIR;

  const pluginsDir = path.join(sandbox, 'plugins');
  const builtinDir = path.join(sandbox, 'builtin');
  const dataDir = path.join(sandbox, 'data');
  const configPath = path.join(sandbox, 'config.json');

  process.env.ANTIGRAVITY_PLUGINS_DIR = pluginsDir;
  process.env.ANTIGRAVITY_BUILTIN_PLUGINS_DIR = builtinDir;
  process.env.ANTIGRAVITY_CONFIG_PATH = configPath;

  try {
    return await fn({ sandbox, pluginsDir, builtinDir, dataDir, configPath });
  } finally {
    if (prevPluginsDir === undefined) delete process.env.ANTIGRAVITY_PLUGINS_DIR;
    else process.env.ANTIGRAVITY_PLUGINS_DIR = prevPluginsDir;
    if (prevBuiltinDir === undefined) delete process.env.ANTIGRAVITY_BUILTIN_PLUGINS_DIR;
    else process.env.ANTIGRAVITY_BUILTIN_PLUGINS_DIR = prevBuiltinDir;
    if (prevConfigPath === undefined) delete process.env.ANTIGRAVITY_CONFIG_PATH;
    else process.env.ANTIGRAVITY_CONFIG_PATH = prevConfigPath;
    if (prevAppDataDir === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppDataDir;
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

async function withMcpServer({ dataDir, pluginsDir, builtinDir, configPath }, fn) {
  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'server', 'index.mjs'), '--data-dir', dataDir], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ANTIGRAVITY_PLUGINS_DIR: pluginsDir,
      ANTIGRAVITY_BUILTIN_PLUGINS_DIR: builtinDir,
      ANTIGRAVITY_CONFIG_PATH: configPath,
    },
  });

  let stdoutBuf = '';
  const pending = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk;
    let idx;
    while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const resolver = pending.get(msg.id);
      if (resolver) {
        pending.delete(msg.id);
        resolver(msg);
      }
    }
  });

  let nextId = 1;
  const rpc = (method, params = {}) => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${method}`)), 12000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  };

  try {
    await rpc('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0' },
    });
    return await fn({ rpc });
  } finally {
    const exitPromise = new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      child.once('close', resolve);
      setTimeout(resolve, 1000);
    });
    child.stdin.end();
    child.kill();
    await exitPromise;
  }
}

test('Group A1: installPlugin and MCP tools execute strict false -> replace -> true hot-reload without pre-disable prompts', async () => {
  await withIsolatedSandbox('agy-m1-a1-', async ({ sandbox, pluginsDir, builtinDir, dataDir, configPath }) => {
    const srcDir = path.join(sandbox, 'src-hot');
    await fs.mkdir(srcDir, { recursive: true });
    await fs.writeFile(
      path.join(srcDir, 'plugin.json'),
      JSON.stringify({ name: 'hot-demo', displayName: 'Hot Demo', version: '1.0.0' }),
    );
    await fs.writeFile(path.join(srcDir, 'marker.txt'), 'v1', 'utf8');
    await fs.writeFile(configPath, JSON.stringify({ plugins: { 'hot-demo': { enabled: true } } }), 'utf8');

    const registry = new InstallRegistry(dataDir);
    await installPlugin({ source: srcDir, scope: 'global', installRegistry: registry });

    // 1. Direct installPlugin call verifies strict false -> replace -> true ordering
    await fs.writeFile(
      path.join(srcDir, 'plugin.json'),
      JSON.stringify({ name: 'hot-demo', displayName: 'Hot Demo', version: '2.0.0' }),
    );
    await fs.writeFile(path.join(srcDir, 'marker.txt'), 'v2', 'utf8');

    let enabledDuringReplace = null;
    const directRes = await installPlugin({
      source: srcDir,
      scope: 'global',
      overwrite: true,
      disableSettleMs: 0,
      installRegistry: registry,
      moveExistingToBackup: async (destPath, backupPath) => {
        const midCfg = JSON.parse(await fs.readFile(configPath, 'utf8'));
        enabledDuringReplace = midCfg.plugins['hot-demo']?.enabled;
        await fs.rename(destPath, backupPath);
      },
    });

    assert.equal(enabledDuringReplace, false, 'config.json must be set to enabled:false during replacement');
    assert.equal(directRes.ok, true);
    assert.equal(directRes.overwrote, true);
    assert.equal(directRes.enabled, true);
    assert.deepEqual(directRes.hotReload, {
      supported: true,
      attempted: true,
      succeeded: true,
      reloaded: true,
      fallbackUsed: false,
      manualActionRequired: false,
      method: 'config-toggle',
      previousEnabled: true,
      restoredEnabled: true,
      reason: 'ok',
    });
    const afterDirectCfg = JSON.parse(await fs.readFile(configPath, 'utf8'));
    assert.equal(afterDirectCfg.plugins['hot-demo'].enabled, true);

    // 2. MCP tools: install_plugin, app_install_plugin, app_reinstall_plugin
    await withMcpServer({ dataDir, pluginsDir, builtinDir, configPath }, async ({ rpc }) => {
      await fs.writeFile(
        path.join(srcDir, 'plugin.json'),
        JSON.stringify({ name: 'hot-demo', displayName: 'Hot Demo', version: '3.0.0' }),
      );
      await fs.writeFile(path.join(srcDir, 'marker.txt'), 'v3', 'utf8');

      const modelRes = await rpc('tools/call', {
        name: 'install_plugin',
        arguments: { source: srcDir, scope: 'global', overwrite: true },
      });
      assert.equal(modelRes.result.isError, undefined);
      const modelText = modelRes.result.content[0].text;
      assert.match(modelText, /hot-reloaded/i);
      assert.match(modelText, /without manual disabling or restarting/i);
      assert.doesNotMatch(modelText, /Manage it in Customizations/i);
      assert.doesNotMatch(modelText, /Disable .* first/i);
      assert.equal(modelRes.result.structuredContent.lastInstall.hotReload.reloaded, true);
      assert.equal(modelRes.result.structuredContent.lastInstall.hotReload.reason, 'ok');

      // app_install_plugin (overwrite with link mode)
      await fs.writeFile(
        path.join(srcDir, 'plugin.json'),
        JSON.stringify({ name: 'hot-demo', displayName: 'Hot Demo', version: '4.0.0' }),
      );
      const appInst = await rpc('tools/call', {
        name: 'app_install_plugin',
        arguments: { source: srcDir, scope: 'global', mode: 'link', overwrite: true },
      });
      assert.equal(appInst.result.structuredContent.ok, true);
      assert.equal(appInst.result.structuredContent.install.plugin.mode, 'link');
      assert.equal(appInst.result.structuredContent.install.hotReload.reloaded, true);

      // app_reinstall_plugin
      await fs.writeFile(
        path.join(srcDir, 'plugin.json'),
        JSON.stringify({ name: 'hot-demo', displayName: 'Hot Demo', version: '5.0.0' }),
      );
      const appReinst = await rpc('tools/call', {
        name: 'app_reinstall_plugin',
        arguments: { dir: 'hot-demo', scope: 'global' },
      });
      assert.equal(appReinst.result.structuredContent.ok, true);
      assert.equal(appReinst.result.structuredContent.install.plugin.version, '5.0.0');
      assert.equal(appReinst.result.structuredContent.install.hotReload.reloaded, true);
    });
    // 3. Missing config.json (ENOENT): rollback unlinks newly created config.json, success creates enabled:true
    await fs.rm(configPath, { force: true });
    await assert.rejects(
      () =>
        installPlugin({
          source: srcDir,
          scope: 'global',
          overwrite: true,
          disableSettleMs: 0,
          removeRetries: 0,
          removeTarget: async () => {
            const e = new Error('EBUSY');
            e.code = 'EBUSY';
            throw e;
          },
        }),
      (err) => err.locked === true && err.hotReload.reason === 'locked-after-disable',
    );
    await assert.rejects(() => fs.lstat(configPath), { code: 'ENOENT' });

    const enoentSuccess = await installPlugin({
      source: srcDir,
      scope: 'global',
      overwrite: true,
      disableSettleMs: 0,
      installRegistry: registry,
    });
    assert.equal(enoentSuccess.hotReload.reloaded, true);
    const createdCfg = JSON.parse(await fs.readFile(configPath, 'utf8'));
    assert.equal(createdCfg.plugins['hot-demo'].enabled, true);
  });
});

test('Group A2 + A3: preserves sibling keys & entry metadata, handles same-version & external global plugins, and keeps manifest-disabled plugins disabled', async () => {
  await withIsolatedSandbox('agy-m1-a2-', async ({ sandbox, pluginsDir, builtinDir, dataDir, configPath }) => {
    const extInstalled = path.join(pluginsDir, 'ext-plugin');
    const extSrc = path.join(sandbox, 'ext-src');
    await fs.mkdir(extInstalled, { recursive: true });
    await fs.mkdir(extSrc, { recursive: true });

    await fs.writeFile(
      path.join(extInstalled, 'plugin.json'),
      JSON.stringify({ name: 'ext-plugin', displayName: 'External Plugin', version: '1.0.0' }),
    );
    await fs.writeFile(path.join(extInstalled, 'payload.txt'), 'old-external', 'utf8');

    await fs.writeFile(
      path.join(extSrc, 'plugin.json'),
      JSON.stringify({ name: 'ext-plugin', displayName: 'External Plugin', version: '1.0.0' }),
    );
    await fs.writeFile(path.join(extSrc, 'payload.txt'), 'new-same-version', 'utf8');

    // Manifest-disabled plugin with NO entry in config.json
    const disInstalled = path.join(pluginsDir, 'manifest-disabled');
    const disSrc = path.join(sandbox, 'dis-src');
    await fs.mkdir(disInstalled, { recursive: true });
    await fs.mkdir(disSrc, { recursive: true });
    await fs.writeFile(
      path.join(disInstalled, 'plugin.json'),
      JSON.stringify({ name: 'manifest-disabled', version: '1.0.0', disabled: true }),
    );
    await fs.writeFile(
      path.join(disSrc, 'plugin.json'),
      JSON.stringify({ name: 'manifest-disabled', version: '2.0.0', disabled: true }),
    );

    const seededConfig = {
      userSettings: { editorFontSize: 14 },
      sidecars: { telemetry: { port: 4444 } },
      plugins: {
        'other-plugin': { enabled: false, pinned: true },
        'ext-plugin': { enabled: true, note: 'keep-me' },
      },
    };
    await fs.writeFile(configPath, JSON.stringify(seededConfig, null, 2), 'utf8');

    // Same-version update of untracked external plugin via MCP install_plugin
    await withMcpServer({ dataDir, pluginsDir, builtinDir, configPath }, async ({ rpc }) => {
      const res = await rpc('tools/call', {
        name: 'install_plugin',
        arguments: { source: extSrc, scope: 'global', overwrite: true },
      });
      assert.equal(res.result.isError, undefined);
      assert.equal(res.result.structuredContent.lastInstall.hotReload.reloaded, true);
      assert.equal(await fs.readFile(path.join(extInstalled, 'payload.txt'), 'utf8'), 'new-same-version');
    });

    const cfgAfterExt = JSON.parse(await fs.readFile(configPath, 'utf8'));
    assert.deepEqual(cfgAfterExt.userSettings, seededConfig.userSettings);
    assert.deepEqual(cfgAfterExt.sidecars, seededConfig.sidecars);
    assert.deepEqual(cfgAfterExt.plugins['other-plugin'], seededConfig.plugins['other-plugin']);
    assert.deepEqual(cfgAfterExt.plugins['ext-plugin'], { enabled: true, note: 'keep-me' });

    // Manifest-disabled plugin stays disabled and never touches config.json
    const rawBeforeDisabled = await fs.readFile(configPath, 'utf8');
    const disRes = await installPlugin({
      source: disSrc,
      scope: 'global',
      overwrite: true,
      disableSettleMs: 0,
    });
    assert.equal(disRes.ok, true);
    assert.equal(disRes.enabled, false);
    assert.equal(disRes.hotReload.reason, 'originally-disabled');
    assert.equal(disRes.hotReload.attempted, false);
    assert.equal(disRes.hotReload.reloaded, false);
    assert.equal(disRes.hotReload.manualActionRequired, false);
    assert.equal(await fs.readFile(configPath, 'utf8'), rawBeforeDisabled);
  });
});

test('Group B1-B5: fallback & manual guidance for workspace, builtin, corrupt/unwritable config, reenable failure, and SELF_UPDATE_BLOCKED', async () => {
  await withIsolatedSandbox('agy-m1-b-', async ({ sandbox, pluginsDir, builtinDir, dataDir, configPath }) => {
    const workspaceDir = path.join(sandbox, 'workspace');
    const srcV1 = path.join(sandbox, 'src-v1');
    const srcV2 = path.join(sandbox, 'src-v2');
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(srcV1, { recursive: true });
    await fs.mkdir(srcV2, { recursive: true });
    await fs.writeFile(path.join(srcV1, 'plugin.json'), JSON.stringify({ name: 'fb-demo', displayName: 'Fallback Demo', version: '1.0.0' }));
    await fs.writeFile(path.join(srcV2, 'plugin.json'), JSON.stringify({ name: 'fb-demo', displayName: 'Fallback Demo', version: '2.0.0' }));

    // B1a: builtin scope guard
    const builtinAssess = await assessHotReloadEligibility({ dirName: 'swarm', scope: 'builtin' });
    assert.equal(builtinAssess.eligible, false);
    assert.equal(builtinAssess.result.supported, false);
    assert.equal(builtinAssess.result.manualActionRequired, true);
    assert.equal(builtinAssess.result.reason, 'builtin-scope');
    assert.ok(builtinAssess.result.manualHint.length > 0);

    // B1b: workspace scope update via installPlugin & MCP install_plugin
    const globalCfgRaw = '{"plugins":{"fb-demo":{"enabled":true}}}';
    await fs.writeFile(configPath, globalCfgRaw, 'utf8');
    await installPlugin({ source: srcV1, scope: 'workspace', workspacePath: workspaceDir });
    const wsRes = await installPlugin({
      source: srcV2,
      scope: 'workspace',
      workspacePath: workspaceDir,
      overwrite: true,
    });
    assert.equal(wsRes.ok, true);
    assert.equal(wsRes.hotReload.supported, false);
    assert.equal(wsRes.hotReload.manualActionRequired, true);
    assert.equal(wsRes.hotReload.reason, 'workspace-scope');
    assert.equal(wsRes.hotReload.method, 'manual-fallback');
    assert.equal(await fs.readFile(configPath, 'utf8'), globalCfgRaw);

    await withMcpServer({ dataDir, pluginsDir, builtinDir, configPath }, async ({ rpc }) => {
      const wsMcp = await rpc('tools/call', {
        name: 'install_plugin',
        arguments: { source: srcV2, scope: 'workspace', workspacePath: workspaceDir, overwrite: true },
      });
      assert.equal(wsMcp.result.isError, undefined);
      assert.match(wsMcp.result.content[0].text, /manual action/i);
      assert.match(wsMcp.result.content[0].text, /workspace/i);
    });

    // B2: corrupt config.json ({broken, [], {"plugins":[]}) never overwritten
    await installPlugin({ source: srcV1, scope: 'global' });
    for (const corruptText of ['{broken', '[]', '{"plugins":[]}']) {
      await fs.writeFile(configPath, corruptText, 'utf8');
      const unlockedCorrupt = await installPlugin({
        source: srcV2,
        scope: 'global',
        overwrite: true,
      });
      assert.equal(unlockedCorrupt.ok, true);
      assert.equal(unlockedCorrupt.hotReload.supported, false);
      assert.equal(unlockedCorrupt.hotReload.manualActionRequired, true);
      assert.equal(unlockedCorrupt.hotReload.reason, 'config-corrupt');
      assert.equal(await fs.readFile(configPath, 'utf8'), corruptText);
    }

    // Locked overwrite with corrupt config.json surfaces config-corrupt over API & MCP
    await fs.writeFile(configPath, '{broken', 'utf8');
    await assert.rejects(
      () =>
        installPlugin({
          source: srcV2,
          scope: 'global',
          overwrite: true,
          removeRetries: 0,
          removeTarget: async () => {
            const e = new Error('EBUSY');
            e.code = 'EBUSY';
            throw e;
          },
        }),
      (err) => err.hotReload.reason === 'config-corrupt' && err.hotReload.manualActionRequired === true,
    );
    assert.equal(await fs.readFile(configPath, 'utf8'), '{broken');

    // B3: unwritable config.json (simulated EACCES and chmod 0o444)
    const validCfg = JSON.stringify({ plugins: { 'fb-demo': { enabled: true } } }, null, 2);
    await fs.writeFile(configPath, validCfg, 'utf8');
    const unwritableHookRes = await installPlugin({
      source: srcV2,
      scope: 'global',
      overwrite: true,
      writeConfig: async () => {
        const e = new Error('EACCES: simulated unwritable config');
        e.code = 'EACCES';
        throw e;
      },
    });
    assert.equal(unwritableHookRes.ok, true);
    assert.equal(unwritableHookRes.hotReload.reason, 'config-unwritable');
    assert.equal(unwritableHookRes.hotReload.manualActionRequired, true);
    assert.equal(unwritableHookRes.hotReload.customizationUri, 'customization://fb-demo');
    assert.equal(await fs.readFile(configPath, 'utf8'), validCfg);

    await fs.chmod(configPath, 0o444);
    try {
      const readOnlySnap = await inspectConfigSnapshot(configPath);
      if (!readOnlySnap.writable) {
        const roRes = await installPlugin({
          source: srcV2,
          scope: 'global',
          overwrite: true,
        });
        assert.equal(roRes.hotReload.reason, 'config-unwritable');
        assert.equal(roRes.hotReload.manualActionRequired, true);
        assert.equal(await fs.readFile(configPath, 'utf8'), validCfg);
      }
    } finally {
      await fs.chmod(configPath, 0o644).catch(() => {});
    }

    // B4: re-enable failure after replacement keeps v2 files, sets enabled=false, surfaces reenable-failed
    await fs.writeFile(configPath, validCfg, 'utf8');
    const reenableFailRes = await installPlugin({
      source: srcV2,
      scope: 'global',
      overwrite: true,
      disableSettleMs: 0,
      writeConfig: async ({ configPath: targetCfg, rawText, phase }) => {
        if (phase === 'reenable') {
          const e = new Error('EACCES: simulated re-enable failure');
          e.code = 'EACCES';
          throw e;
        }
        await fs.writeFile(targetCfg, rawText, 'utf8');
      },
    });
    assert.equal(reenableFailRes.ok, true);
    assert.equal(reenableFailRes.enabled, false);
    assert.equal(reenableFailRes.hotReload.reason, 'reenable-failed');
    assert.equal(reenableFailRes.hotReload.attempted, true);
    assert.equal(reenableFailRes.hotReload.succeeded, false);
    assert.equal(reenableFailRes.hotReload.reloaded, false);
    assert.equal(reenableFailRes.hotReload.manualActionRequired, true);
    assert.equal(reenableFailRes.hotReload.customizationUri, 'customization://fb-demo');
    assert.ok(reenableFailRes.steps.some((s) => s.phase === 'hot-reload' && s.status === 'warn'));
    const diskManifest = JSON.parse(await fs.readFile(path.join(pluginsDir, 'fb-demo', 'plugin.json'), 'utf8'));
    assert.equal(diskManifest.version, '2.0.0');

    // B5: SELF_UPDATE_BLOCKED structured propagation over MCP install_plugin and app_install_plugin
    const selfJunction = path.join(pluginsDir, 'plugin-installer');
    await fs.symlink(REPO_ROOT, selfJunction, process.platform === 'win32' ? 'junction' : 'dir');
    await fs.writeFile(path.join(sandbox, 'self-v2.txt'), 'unused');
    const selfCandidate = path.join(sandbox, 'self-candidate');
    await fs.mkdir(selfCandidate, { recursive: true });
    await fs.writeFile(path.join(selfCandidate, 'plugin.json'), JSON.stringify({ name: 'plugin-installer', version: '9.9.9' }));

    await withMcpServer({ dataDir, pluginsDir, builtinDir, configPath }, async ({ rpc }) => {
      const mRes = await rpc('tools/call', {
        name: 'install_plugin',
        arguments: { source: selfCandidate, targetDirName: 'plugin-installer', scope: 'global', overwrite: true },
      });
      assert.equal(mRes.result.isError, true);
      assert.equal(mRes.result.structuredContent.ok, false);
      assert.equal(mRes.result.structuredContent.code, 'SELF_UPDATE_BLOCKED');
      assert.equal(mRes.result.structuredContent.hotReload.reason, 'self-update-blocked');
      assert.equal(mRes.result.structuredContent.hotReload.manualActionRequired, true);

      const aRes = await rpc('tools/call', {
        name: 'app_install_plugin',
        arguments: { source: selfCandidate, targetDirName: 'plugin-installer', scope: 'global', overwrite: true },
      });
      assert.equal(aRes.result.isError, false);
      assert.equal(aRes.result.structuredContent.ok, false);
      assert.equal(aRes.result.structuredContent.code, 'SELF_UPDATE_BLOCKED');
      assert.equal(aRes.result.structuredContent.hotReload.reason, 'self-update-blocked');
    });
  });
});

test('Group C1: cross-platform path resolution and zero hardcoded host paths in server/*.mjs', async () => {
  await withIsolatedSandbox('agy-m1-c1-', async ({ sandbox }) => {
    const customWs = path.join(sandbox, 'ws-root');
    assert.equal(getWorkspacePluginsDir(customWs), path.join(path.resolve(customWs), '.agents', 'plugins'));
    assert.equal(getWorkspacePluginsDir(''), null);
    assert.equal(getGlobalPluginsDir(), path.resolve(process.env.ANTIGRAVITY_PLUGINS_DIR));
    assert.equal(getConfigPath(), path.resolve(process.env.ANTIGRAVITY_CONFIG_PATH));

    delete process.env.ANTIGRAVITY_BUILTIN_PLUGINS_DIR;
    process.env.ANTIGRAVITY_APP_DATA_DIR = path.join(sandbox, 'app-data');
    assert.equal(getBuiltinPluginsDir(), path.join(path.resolve(sandbox, 'app-data'), 'builtin', 'plugins'));

    // Static scan of all server/*.mjs files for hardcoded user/host paths
    const serverDir = path.join(REPO_ROOT, 'server');
    const serverFiles = (await fs.readdir(serverDir)).filter((f) => f.endsWith('.mjs'));
    const forbiddenPatterns = [
      /[A-Za-z]:\\Users\\/i,
      /[A-Za-z]:\\antigravity/i,
      /\/Users\/[A-Za-z0-9._-]+/,
      /\/home\/[A-Za-z0-9._-]+/,
    ];
    for (const file of serverFiles) {
      const content = await fs.readFile(path.join(serverDir, file), 'utf8');
      for (const re of forbiddenPatterns) {
        assert.doesNotMatch(content, re, `server/${file} must not contain hardcoded host path matching ${re}`);
      }
    }
  });
});

test(
  'Group C2: POSIX executable bit (0o755) preserved across copyDirFiltered, synchronizeDirInPlace, and extractTarGz',
  { skip: process.platform === 'win32' },
  async () => {
    await withIsolatedSandbox('agy-m1-c2-', async ({ sandbox, pluginsDir, configPath }) => {
      const srcV1 = path.join(sandbox, 'src-v1');
      const srcV2 = path.join(sandbox, 'src-v2');
      await fs.mkdir(path.join(srcV1, 'bin'), { recursive: true });
      await fs.mkdir(path.join(srcV2, 'bin'), { recursive: true });
      await fs.writeFile(path.join(srcV1, 'plugin.json'), JSON.stringify({ name: 'posix-exec', version: '1.0.0' }));
      await fs.writeFile(path.join(srcV1, 'bin', 'run.sh'), '#!/bin/sh\necho v1\n', { mode: 0o644 });

      await fs.writeFile(path.join(srcV2, 'plugin.json'), JSON.stringify({ name: 'posix-exec', version: '2.0.0' }));
      await fs.writeFile(path.join(srcV2, 'bin', 'run.sh'), '#!/bin/sh\necho v2\n', { mode: 0o755 });
      await fs.chmod(path.join(srcV2, 'bin', 'run.sh'), 0o755);

      await fs.writeFile(configPath, JSON.stringify({ plugins: { 'posix-exec': { enabled: true } } }), 'utf8');
      await installPlugin({ source: srcV1, scope: 'global' });

      // 1. Overwrite via replace
      const resReplace = await installPlugin({ source: srcV2, scope: 'global', overwrite: true, disableSettleMs: 0 });
      assert.equal(resReplace.replacementMode, 'replace');
      const destScript = path.join(pluginsDir, 'posix-exec', 'bin', 'run.sh');
      assert.equal((await fs.stat(destScript)).mode & 0o111, 0o111);

      // 2. Downgrade to 0o644 then overwrite via in-place sync to 0o755
      await fs.chmod(destScript, 0o644);
      const resInPlace = await installPlugin({
        source: srcV2,
        scope: 'global',
        overwrite: true,
        disableSettleMs: 0,
        removeRetries: 1,
        removeRetryDelayMs: 5,
        moveExistingToBackup: async () => {
          const e = new Error('EPERM: force in-place');
          e.code = 'EPERM';
          throw e;
        },
      });
      assert.equal(resInPlace.replacementMode, 'in-place');
      assert.equal((await fs.stat(destScript)).mode & 0o111, 0o111);

      // 3. extractTarGz preserves 0o755 mode
      const header = Buffer.alloc(512, 0);
      const data = Buffer.from('#!/bin/sh\necho tar\n', 'utf8');
      header.write('pkg/tool.sh', 0, 11, 'utf8');
      header.write('0000755\0', 100, 8, 'ascii');
      header.write('0000000\0', 108, 8, 'ascii');
      header.write('0000000\0', 116, 8, 'ascii');
      header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
      header.write('00000000000\0', 136, 12, 'ascii');
      header.fill(0x20, 148, 156);
      header.write('0', 156, 1, 'ascii');
      header.write('ustar\0', 257, 6, 'ascii');
      header.write('00', 263, 2, 'ascii');
      let sum = 0;
      for (let i = 0; i < 512; i += 1) sum += header[i];
      header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
      const padded = Buffer.alloc(512, 0);
      data.copy(padded);
      const tarGz = zlib.gzipSync(Buffer.concat([header, padded, Buffer.alloc(1024, 0)]));
      const tarOut = path.join(sandbox, 'tar-out');
      await extractTarGz(tarGz, tarOut);
      assert.equal((await fs.stat(path.join(tarOut, 'pkg', 'tool.sh'))).mode & 0o111, 0o111);
    });
  },
);

test('Group C3 + C4: EXDEV cross-device rename fallback, Windows case-insensitive sync, directory junctions, and retainedEmptyDirs', async () => {
  await withIsolatedSandbox('agy-m1-c3-', async ({ sandbox, pluginsDir, configPath }) => {
    const srcV1 = path.join(sandbox, 'src-v1');
    const srcV2 = path.join(sandbox, 'src-v2');
    const sharedSub = path.join(sandbox, 'shared-assets');
    await fs.mkdir(sharedSub, { recursive: true });
    await fs.writeFile(path.join(sharedSub, 'icon.txt'), 'icon', 'utf8');

    await fs.mkdir(path.join(srcV1, 'Docs'), { recursive: true });
    await fs.writeFile(path.join(srcV1, 'plugin.json'), JSON.stringify({ name: 'exdev-demo', version: '1.0.0' }));
    await fs.writeFile(path.join(srcV1, 'Docs', 'Readme.txt'), 'v1-readme', 'utf8');

    await fs.mkdir(path.join(srcV2, 'docs'), { recursive: true });
    await fs.writeFile(path.join(srcV2, 'plugin.json'), JSON.stringify({ name: 'exdev-demo', version: '2.0.0' }));
    await fs.writeFile(path.join(srcV2, 'docs', 'readme.txt'), 'v2-readme', 'utf8');
    await fs.symlink(
      sharedSub,
      path.join(srcV2, 'linked-assets'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    await fs.writeFile(configPath, JSON.stringify({ plugins: { 'exdev-demo': { enabled: true } } }), 'utf8');
    await installPlugin({ source: srcV1, scope: 'global' });

    // C3a: EXDEV during hot-disabled update triggers in-place sync fallback cleanly
    const resExdevInPlace = await installPlugin({
      source: srcV2,
      scope: 'global',
      overwrite: true,
      disableSettleMs: 0,
      moveExistingToBackup: async () => {
        const e = new Error('EXDEV: cross-device link not permitted');
        e.code = 'EXDEV';
        throw e;
      },
    });
    assert.equal(resExdevInPlace.ok, true);
    assert.equal(resExdevInPlace.replacementMode, 'in-place');
    assert.equal(resExdevInPlace.hotReload.method, 'config-toggle+in-place-sync');
    assert.equal(
      await fs.readFile(path.join(pluginsDir, 'exdev-demo', 'docs', 'readme.txt'), 'utf8'),
      'v2-readme',
    );
    assert.equal(
      await fs.readFile(path.join(pluginsDir, 'exdev-demo', 'linked-assets', 'icon.txt'), 'utf8'),
      'icon',
    );

    // C3b: EXDEV when allowExdevFallback=true (hotReload: false) falls back to copy+remove backup
    await fs.writeFile(path.join(srcV2, 'plugin.json'), JSON.stringify({ name: 'exdev-demo', version: '3.0.0' }));
    const resExdevCopy = await installPlugin({
      source: srcV2,
      scope: 'global',
      overwrite: true,
      hotReload: false,
      moveExistingToBackup: async () => {
        const e = new Error('EXDEV: cross-device link not permitted');
        e.code = 'EXDEV';
        throw e;
      },
    });
    assert.equal(resExdevCopy.ok, true);
    assert.equal(resExdevCopy.replacementMode, 'replace');
    assert.equal(resExdevCopy.plugin.version, '3.0.0');
    assert.equal(resExdevCopy.hotReload.reason, 'hot-reload-disabled');

    // C4: retainedEmptyDirs emits cleanup warn step when an obsolete subdir remains watched during in-place sync
    if (process.platform === 'win32') {
      const obsSrcV1 = path.join(sandbox, 'obs-v1');
      const obsSrcV2 = path.join(sandbox, 'obs-v2');
      await fs.mkdir(path.join(obsSrcV1, 'obsolete-watched'), { recursive: true });
      await fs.writeFile(path.join(obsSrcV1, 'plugin.json'), JSON.stringify({ name: 'obs-watch', version: '1.0.0' }));
      await fs.writeFile(path.join(obsSrcV1, 'obsolete-watched', 'old.txt'), 'old', 'utf8');
      await fs.mkdir(obsSrcV2, { recursive: true });
      await fs.writeFile(path.join(obsSrcV2, 'plugin.json'), JSON.stringify({ name: 'obs-watch', version: '2.0.0' }));
      await fs.writeFile(configPath, JSON.stringify({ plugins: { 'obs-watch': { enabled: true } } }), 'utf8');

      await installPlugin({ source: obsSrcV1, scope: 'global' });
      const obsWatchedDir = path.join(pluginsDir, 'obs-watch', 'obsolete-watched');
      const cwdLocker = spawn(process.execPath, ['-e', 'console.log("READY"); process.stdin.resume();'], {
        cwd: obsWatchedDir,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      try {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Timed out waiting for cwd locker')), 5000);
          cwdLocker.stdout.once('data', () => {
            clearTimeout(timer);
            resolve();
          });
          cwdLocker.once('exit', (code) => {
            clearTimeout(timer);
            reject(new Error(`cwd locker exited early (${code})`));
          });
        });

        const obsRes = await installPlugin({
          source: obsSrcV2,
          scope: 'global',
          overwrite: true,
          disableSettleMs: 0,
          removeRetries: 1,
          removeRetryDelayMs: 10,
        });
        assert.equal(obsRes.ok, true);
        assert.equal(obsRes.replacementMode, 'in-place');
        assert.equal(obsRes.hotReload.method, 'config-toggle+in-place-sync');
        assert.ok(obsRes.steps.some((s) => s.phase === 'cleanup' && s.status === 'warn' && /obsolete empty folder/i.test(s.message)));
      } finally {
        cwdLocker.stdin.end();
        cwdLocker.kill();
        await new Promise((resolve) => {
          if (cwdLocker.exitCode !== null || cwdLocker.signalCode !== null) resolve();
          else {
            cwdLocker.once('close', resolve);
            setTimeout(resolve, 1000);
          }
        });
      }
    }
  });
});

test('Group D1: <dir> keying (vs manifest.name), UTF-8 BOM + JSONC handling, sibling preservation, and raw JSONC rollback', async () => {
  await withIsolatedSandbox('agy-m1-d1-', async ({ sandbox, pluginsDir, configPath }) => {
    const srcV1 = path.join(sandbox, 'src-v1');
    const srcV2 = path.join(sandbox, 'src-v2');
    await fs.mkdir(srcV1, { recursive: true });
    await fs.mkdir(srcV2, { recursive: true });
    await fs.writeFile(path.join(srcV1, 'plugin.json'), JSON.stringify({ name: 'manifest-slug', version: '1.0.0' }));
    await fs.writeFile(path.join(srcV2, 'plugin.json'), JSON.stringify({ name: 'manifest-slug', version: '2.0.0' }));

    const jsoncConfig = `\uFEFF{\n  // Leading comment\n  "userSettings": { "theme": "light", },\n  "sidecars": { "alpha": { "port": 9001 } },\n  "plugins": {\n    "peer-plugin": { "enabled": false, },\n    "custom-dir-name": { "enabled": true, "extra": "keep", },\n  },\n}\n`;
    await fs.writeFile(configPath, jsoncConfig, 'utf8');

    await installPlugin({ source: srcV1, targetDirName: 'custom-dir-name', scope: 'global' });

    // Rollback restores original raw JSONC byte-for-byte
    await assert.rejects(
      () =>
        installPlugin({
          source: srcV2,
          targetDirName: 'custom-dir-name',
          scope: 'global',
          overwrite: true,
          disableSettleMs: 0,
          installRegistry: {
            record: async () => {
              throw new Error('Abort to test JSONC raw rollback');
            },
          },
        }),
      /Abort to test JSONC raw rollback/,
    );
    assert.equal(await fs.readFile(configPath, 'utf8'), jsoncConfig);

    // Successful hot-update writes clean JSON without BOM, keyed strictly by custom-dir-name
    const res = await installPlugin({
      source: srcV2,
      targetDirName: 'custom-dir-name',
      scope: 'global',
      overwrite: true,
      disableSettleMs: 0,
    });
    assert.equal(res.hotReload.reloaded, true);
    const rawAfter = await fs.readFile(configPath, 'utf8');
    assert.equal(rawAfter.startsWith('\uFEFF'), false);
    const parsedAfter = JSON.parse(rawAfter);
    assert.deepEqual(parsedAfter.userSettings, { theme: 'light' });
    assert.deepEqual(parsedAfter.sidecars, { alpha: { port: 9001 } });
    assert.deepEqual(parsedAfter.plugins['peer-plugin'], { enabled: false });
    assert.deepEqual(parsedAfter.plugins['custom-dir-name'], { enabled: true, extra: 'keep' });
    assert.equal(parsedAfter.plugins['manifest-slug'], undefined);
  });
});

test('Group D2: live child process watching config.json releases lock only on enabled=false with ordered timestamps', async () => {
  await withIsolatedSandbox('agy-m1-d2-', async ({ sandbox, pluginsDir, configPath }) => {
    const srcV1 = path.join(sandbox, 'src-v1');
    const srcV2 = path.join(sandbox, 'src-v2');
    await fs.mkdir(srcV1, { recursive: true });
    await fs.mkdir(srcV2, { recursive: true });
    await fs.writeFile(path.join(srcV1, 'plugin.json'), JSON.stringify({ name: 'live-watch-plugin', version: '1.0.0' }));
    await fs.writeFile(path.join(srcV1, 'sidecar.lock'), 'locked-v1', 'utf8');
    await fs.writeFile(path.join(srcV2, 'plugin.json'), JSON.stringify({ name: 'live-watch-plugin', version: '2.0.0' }));
    await fs.writeFile(path.join(srcV2, 'sidecar.lock'), 'updated-v2', 'utf8');

    await fs.writeFile(configPath, JSON.stringify({ plugins: { 'live-watch-plugin': { enabled: true } } }), 'utf8');
    await installPlugin({ source: srcV1, scope: 'global' });

    const destPath = path.join(pluginsDir, 'live-watch-plugin');
    const lockFile = path.join(destPath, 'sidecar.lock');
    const releaseLogPath = path.join(sandbox, 'release-timing.json');

    // Child process holds exclusive OS lock (Windows FileShare.None, POSIX chmod/lock marker)
    // and releases ONLY after observing plugins['live-watch-plugin'].enabled === false in config.json.
    let watcherChild = null;
    if (process.platform === 'win32') {
      const psScript = [
        '$ErrorActionPreference = "Stop"',
        '$fs = [System.IO.File]::Open($env:LOCK_FILE, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)',
        '[Console]::Out.WriteLine("LOCKED")',
        '[Console]::Out.Flush()',
        'while ($true) {',
        '  Start-Sleep -Milliseconds 20',
        '  try {',
        '    $raw = [System.IO.File]::ReadAllText($env:CFG_PATH)',
        '    $json = $raw | ConvertFrom-Json',
        '    if ($json.plugins."live-watch-plugin".enabled -eq $false) {',
        '      $ts = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()',
        '      $fs.Dispose()',
        '      Set-Content -Path $env:LOG_PATH -Value ("{`"tRelease`":" + $ts + "}") -Encoding UTF8',
        '      break',
        '    }',
        '  } catch {}',
        '}',
      ].join('\n');
      watcherChild = spawn(resolvePowerShellBin(), ['-NoProfile', '-Command', psScript], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, LOCK_FILE: lockFile, CFG_PATH: configPath, LOG_PATH: releaseLogPath },
        windowsHide: true,
      });
    } else {
      const nodeLockerScript = `
        const fs = require('node:fs');
        const cfgPath = process.env.CFG_PATH;
        const logPath = process.env.LOG_PATH;
        const destDir = process.env.DEST_DIR;
        process.chdir(destDir);
        const fd = fs.openSync(process.env.LOCK_FILE, 'r+');
        fs.chmodSync(destDir, 0o555);
        process.stdout.write('LOCKED\\n');
        const timer = setInterval(() => {
          try {
            const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
            if (cfg.plugins?.['live-watch-plugin']?.enabled === false) {
              clearInterval(timer);
              const tRelease = Date.now();
              fs.chmodSync(destDir, 0o755);
              fs.closeSync(fd);
              fs.writeFileSync(logPath, JSON.stringify({ tRelease }));
              process.exit(0);
            }
          } catch {}
        }, 20);
      `;
      watcherChild = spawn(process.execPath, ['-e', nodeLockerScript], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, LOCK_FILE: lockFile, CFG_PATH: configPath, LOG_PATH: releaseLogPath, DEST_DIR: destPath },
      });
    }

    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for live lock child')), 8000);
        let out = '';
        watcherChild.stdout.setEncoding('utf8');
        watcherChild.stdout.on('data', (chunk) => {
          out += chunk;
          if (out.includes('LOCKED')) {
            clearTimeout(timer);
            resolve();
          }
        });
        watcherChild.once('exit', (code) => {
          clearTimeout(timer);
          if (!out.includes('LOCKED')) reject(new Error(`Lock child exited early (${code})`));
        });
      });

      const events = [];
      let tReplace = 0;
      const res = await installPlugin({
        source: srcV2,
        scope: 'global',
        overwrite: true,
        disableSettleMs: 350,
        writeConfig: async ({ configPath: targetCfg, rawText, phase }) => {
          const t = Date.now();
          events.push({ phase, t });
          await fs.writeFile(targetCfg, rawText, 'utf8');
        },
        moveExistingToBackup: async (d, b) => {
          tReplace = Date.now();
          await fs.rename(d, b);
        },
      });

      assert.equal(res.ok, true);
      assert.equal(res.hotReload.reloaded, true);
      assert.equal(await fs.readFile(lockFile, 'utf8'), 'updated-v2');
      const { tRelease } = JSON.parse((await fs.readFile(releaseLogPath, 'utf8')).replace(/^\uFEFF/, ''));
      const tDisable = events.find((e) => e.phase === 'disable').t;
      const tReenable = events.find((e) => e.phase === 'reenable').t;
      assert.ok(tDisable <= tRelease, `Expected tDisable (${tDisable}) <= tRelease (${tRelease})`);
      assert.ok(tRelease <= tReplace, `Expected tRelease (${tRelease}) <= tReplace (${tReplace})`);
      assert.ok(tReplace <= tReenable, `Expected tReplace (${tReplace}) <= tReenable (${tReenable})`);
    } finally {
      if (watcherChild && watcherChild.exitCode === null) {
        watcherChild.kill();
      }
      await fs.chmod(destPath, 0o755).catch(() => {});
    }
  });
});

test(
  'Group D3: agy CLI sandbox parity confirms <dir> key compatibility in isolated HOME/USERPROFILE',
  { skip: !(await resolveAgyPath()) },
  async () => {
    const agyBin = await resolveAgyPath();
    await withIsolatedSandbox('agy-m1-d3-', async ({ sandbox }) => {
      const fakeHome = path.join(sandbox, 'fake-home');
      const isolatedGlobalPlugins = path.join(fakeHome, '.gemini', 'config', 'plugins');
      const isolatedConfigPath = path.join(fakeHome, '.gemini', 'config', 'config.json');
      await fs.mkdir(isolatedGlobalPlugins, { recursive: true });

      process.env.ANTIGRAVITY_PLUGINS_DIR = isolatedGlobalPlugins;
      process.env.ANTIGRAVITY_CONFIG_PATH = isolatedConfigPath;

      const srcV1 = path.join(sandbox, 'src-v1');
      const srcV2 = path.join(sandbox, 'src-v2');
      await fs.mkdir(srcV1, { recursive: true });
      await fs.mkdir(srcV2, { recursive: true });
      await fs.writeFile(path.join(srcV1, 'plugin.json'), JSON.stringify({ name: 'manifest-slug', version: '1.0.0' }));
      await fs.writeFile(path.join(srcV2, 'plugin.json'), JSON.stringify({ name: 'manifest-slug', version: '2.0.0' }));

      await fs.writeFile(isolatedConfigPath, JSON.stringify({ plugins: { 'custom-dir-name': { enabled: true } } }), 'utf8');
      await installPlugin({ source: srcV1, targetDirName: 'custom-dir-name', scope: 'global' });
      const upd = await installPlugin({
        source: srcV2,
        targetDirName: 'custom-dir-name',
        scope: 'global',
        overwrite: true,
        disableSettleMs: 0,
      });
      assert.equal(upd.hotReload.reloaded, true);

      const runAgy = (args) =>
        new Promise((resolve, reject) => {
          const child = spawn(agyBin, args, {
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome },
          });
          let out = '';
          let err = '';
          child.stdout.on('data', (c) => { out += c; });
          child.stderr.on('data', (c) => { err += c; });
          child.once('close', (code) => {
            if (code !== 0) reject(new Error(`agy ${args.join(' ')} failed (${code}): ${err || out}`));
            else resolve(out);
          });
        });

      const listJson = JSON.parse(await runAgy(['plugin', 'list', '--json']));
      assert.equal(listJson.length, 1);
      assert.equal(listJson[0].name, 'custom-dir-name');
      assert.equal(listJson[0].enabled, true);
      assert.equal(listJson[0].version, '2.0.0');

      await runAgy(['plugin', 'disable', 'custom-dir-name']);
      const cfgDisabled = JSON.parse(await fs.readFile(isolatedConfigPath, 'utf8'));
      assert.equal(cfgDisabled.plugins['custom-dir-name'].enabled, false);

      await runAgy(['plugin', 'enable', 'custom-dir-name']);
      const cfgEnabled = JSON.parse(await fs.readFile(isolatedConfigPath, 'utf8'));
      assert.equal(cfgEnabled.plugins['custom-dir-name'].enabled, true);
    });
  },
);

test('Group E1: reserved dirName (constructor, prototype, __proto__) rejected consistently in installPlugin and handled safely in assessHotReloadEligibility', async () => {
  await withIsolatedSandbox('agy-m1-e1-', async ({ sandbox, pluginsDir, builtinDir, dataDir, configPath }) => {
    const workspaceDir = path.join(sandbox, 'workspace');
    await fs.mkdir(workspaceDir, { recursive: true });

    for (const reserved of ['constructor', 'prototype', '__proto__']) {
      const srcByManifest = path.join(sandbox, `src-manifest-${reserved}`);
      await fs.mkdir(srcByManifest, { recursive: true });
      await fs.writeFile(
        path.join(srcByManifest, 'plugin.json'),
        JSON.stringify({ name: reserved, displayName: `Reserved ${reserved}`, version: '1.0.0' }),
      );

      const srcByTarget = path.join(sandbox, `src-target-${reserved}`);
      await fs.mkdir(srcByTarget, { recursive: true });
      await fs.writeFile(
        path.join(srcByTarget, 'plugin.json'),
        JSON.stringify({ name: 'safe-plugin-name', displayName: 'Safe Name', version: '1.0.0' }),
      );

      const installCases = [
        { source: srcByTarget, targetDirName: reserved, scope: 'global' },
        { source: srcByTarget, targetDirName: reserved, scope: 'global', overwrite: true, hotReload: false },
        { source: srcByTarget, targetDirName: reserved, scope: 'workspace', workspacePath: workspaceDir },
        { source: srcByTarget, targetDirName: reserved, scope: 'workspace', workspacePath: workspaceDir, overwrite: true },
      ];
      if (reserved !== '__proto__') {
        installCases.unshift(
          { source: srcByManifest, scope: 'global' },
          { source: srcByManifest, scope: 'global', overwrite: true },
        );
      } else {
        await assert.rejects(
          () => installPlugin({ source: srcByManifest, scope: 'global' }),
          /Plugin validation failed/,
        );
      }

      for (const opts of installCases) {
        await assert.rejects(
          () => installPlugin(opts),
          (err) => err?.code === 'INVALID_PLUGIN_DIR' && /Invalid plugin directory name/.test(err.message),
        );
      }

      // Neither pluginsDir nor workspace plugins dir should contain the reserved folder
      await assert.rejects(() => fs.stat(path.join(pluginsDir, reserved)), { code: 'ENOENT' });
      await assert.rejects(
        () => fs.stat(path.join(workspaceDir, '.agents', 'plugins', reserved)),
        { code: 'ENOENT' },
      );

      // assessHotReloadEligibility remains non-throwing across scopes/options
      const globalAssess = await assessHotReloadEligibility({ dirName: reserved, scope: 'global', configPath });
      assert.equal(globalAssess.eligible, false);
      assert.equal(globalAssess.result.supported, false);
      assert.equal(globalAssess.result.manualActionRequired, true);
      assert.equal(globalAssess.result.method, 'manual-fallback');
      assert.equal(globalAssess.result.reason, 'invalid-dir-name');

      const wsAssess = await assessHotReloadEligibility({ dirName: reserved, scope: 'workspace', configPath });
      assert.equal(wsAssess.eligible, false);
      assert.equal(wsAssess.result.supported, false);
      assert.equal(wsAssess.result.manualActionRequired, true);
      assert.equal(wsAssess.result.method, 'manual-fallback');
      assert.equal(wsAssess.result.reason, 'workspace-scope');
      assert.equal(wsAssess.result.previousEnabled, null);
      assert.equal(wsAssess.result.restoredEnabled, null);

      const builtinAssess = await assessHotReloadEligibility({ dirName: reserved, scope: 'builtin', configPath });
      assert.equal(builtinAssess.eligible, false);
      assert.equal(builtinAssess.result.reason, 'builtin-scope');
      assert.equal(builtinAssess.result.previousEnabled, null);
      assert.equal(builtinAssess.result.restoredEnabled, null);

      const disabledHrAssess = await assessHotReloadEligibility({
        dirName: reserved,
        scope: 'global',
        hotReload: false,
        configPath,
      });
      assert.equal(disabledHrAssess.eligible, false);
      assert.equal(disabledHrAssess.result.manualActionRequired, true);
      assert.equal(disabledHrAssess.result.method, 'manual-fallback');
      assert.equal(disabledHrAssess.result.reason, 'hot-reload-disabled');

      // Direct config mutation still strictly throws
      await assert.rejects(
        () => mutatePluginEnablement({ valid: true, configPath, config: {}, mode: 0o600 }, reserved, false),
        (err) => err?.code === 'INVALID_PLUGIN_DIR',
      );
    }

    // Also verify pre-existing reserved dir on disk is rejected cleanly on overwrite
    const preExistingDir = path.join(pluginsDir, 'constructor');
    await fs.mkdir(preExistingDir, { recursive: true });
    await fs.writeFile(path.join(preExistingDir, 'plugin.json'), JSON.stringify({ name: 'constructor', version: '1.0.0' }));
    const srcNormal = path.join(sandbox, 'src-normal');
    await fs.mkdir(srcNormal, { recursive: true });
    await fs.writeFile(path.join(srcNormal, 'plugin.json'), JSON.stringify({ name: 'safe-name', version: '2.0.0' }));
    await assert.rejects(
      () => installPlugin({ source: srcNormal, targetDirName: 'constructor', scope: 'global', overwrite: true }),
      (err) => err?.code === 'INVALID_PLUGIN_DIR',
    );

    // MCP install_plugin propagates INVALID_PLUGIN_DIR cleanly
    await withMcpServer({ dataDir, pluginsDir, builtinDir, configPath }, async ({ rpc }) => {
      const mcpRes = await rpc('tools/call', {
        name: 'install_plugin',
        arguments: { source: srcNormal, targetDirName: 'prototype', scope: 'global' },
      });
      assert.equal(mcpRes.result.isError, true);
      assert.equal(mcpRes.result.structuredContent.ok, false);
      assert.equal(mcpRes.result.structuredContent.code, 'INVALID_PLUGIN_DIR');
    });
  });
});

test('Group E2: workspace scope plugin sharing dirName with disabled global plugin does not leak global override', async () => {
  await withIsolatedSandbox('agy-m1-e2-', async ({ sandbox, pluginsDir, builtinDir, dataDir, configPath }) => {
    const workspaceDir = path.join(sandbox, 'workspace');
    const srcV1 = path.join(sandbox, 'src-v1');
    const srcV2 = path.join(sandbox, 'src-v2');
    const srcDisabledV2 = path.join(sandbox, 'src-disabled-v2');
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(srcV1, { recursive: true });
    await fs.mkdir(srcV2, { recursive: true });
    await fs.mkdir(srcDisabledV2, { recursive: true });

    await fs.writeFile(
      path.join(srcV1, 'plugin.json'),
      JSON.stringify({ name: 'shared-slug', displayName: 'Shared Slug', version: '1.0.0' }),
    );
    await fs.writeFile(
      path.join(srcV2, 'plugin.json'),
      JSON.stringify({ name: 'shared-slug', displayName: 'Shared Slug', version: '2.0.0' }),
    );
    await fs.writeFile(
      path.join(srcDisabledV2, 'plugin.json'),
      JSON.stringify({ name: 'shared-slug', displayName: 'Shared Slug', version: '2.1.0', disabled: true }),
    );

    // Global plugin sharing dirName 'shared-slug' is disabled in global config.json
    const globalCfgRaw = JSON.stringify({ plugins: { 'shared-slug': { enabled: false } } }, null, 2);
    const globalEnabledCfgRaw = JSON.stringify({ plugins: { 'shared-slug': { enabled: true } } }, null, 2);
    await fs.writeFile(configPath, globalCfgRaw, 'utf8');
    await installPlugin({ source: srcV1, scope: 'global' });

    // Workspace fresh install with same dirName must not leak global config override
    const wsFresh = await installPlugin({ source: srcV1, scope: 'workspace', workspacePath: workspaceDir });
    assert.equal(wsFresh.ok, true);
    assert.equal(wsFresh.enabled, true);
    assert.equal(wsFresh.hotReload.previousEnabled, null);
    assert.equal(wsFresh.hotReload.restoredEnabled, null);

    // Workspace overwrite update must not leak global disabled override into enabled, hotReload telemetry, or listInstalledPlugins
    const wsUpd = await installPlugin({
      source: srcV2,
      scope: 'workspace',
      workspacePath: workspaceDir,
      overwrite: true,
    });
    assert.equal(wsUpd.ok, true);
    assert.equal(wsUpd.enabled, true);
    assert.equal(wsUpd.hotReload.supported, false);
    assert.equal(wsUpd.hotReload.manualActionRequired, true);
    assert.equal(wsUpd.hotReload.reason, 'workspace-scope');
    assert.equal(wsUpd.hotReload.previousEnabled, null);
    assert.equal(wsUpd.hotReload.restoredEnabled, null);
    assert.equal(await fs.readFile(configPath, 'utf8'), globalCfgRaw);

    const invAfterUpd = await listInstalledPlugins({ workspacePath: workspaceDir });
    const wsAfterUpd = invAfterUpd.plugins.find((p) => p.dir === 'shared-slug' && p.scope === 'workspace');
    const globalAfterUpd = invAfterUpd.plugins.find((p) => p.dir === 'shared-slug' && p.scope === 'global');
    assert.equal(wsAfterUpd?.enabled, true);
    assert.equal(globalAfterUpd?.enabled, false);

    // Workspace plugin with disabled: true in its own manifest reflects manifest disabled even if global config enables shared-slug
    const wsManifestDisabled = await installPlugin({
      source: srcDisabledV2,
      scope: 'workspace',
      workspacePath: workspaceDir,
      overwrite: true,
    });
    assert.equal(wsManifestDisabled.ok, true);
    assert.equal(wsManifestDisabled.enabled, false);
    assert.equal(wsManifestDisabled.hotReload.reason, 'workspace-scope');
    assert.equal(wsManifestDisabled.hotReload.previousEnabled, null);
    assert.equal(wsManifestDisabled.hotReload.restoredEnabled, null);
    assert.equal(await fs.readFile(configPath, 'utf8'), globalCfgRaw);

    await fs.writeFile(configPath, globalEnabledCfgRaw, 'utf8');
    const invReverse = await listInstalledPlugins({ workspacePath: workspaceDir });
    const wsReverse = invReverse.plugins.find((p) => p.dir === 'shared-slug' && p.scope === 'workspace');
    const globalReverse = invReverse.plugins.find((p) => p.dir === 'shared-slug' && p.scope === 'global');
    assert.equal(wsReverse?.enabled, false);
    assert.equal(globalReverse?.enabled, true);

    // MCP install_plugin and app_reinstall_plugin inventory.plugins must stay consistent with installPlugin
    await fs.writeFile(configPath, globalCfgRaw, 'utf8');
    await withMcpServer({ dataDir, pluginsDir, builtinDir, configPath }, async ({ rpc }) => {
      const mcpInstallEnabled = await rpc('tools/call', {
        name: 'install_plugin',
        arguments: {
          source: srcV2,
          scope: 'workspace',
          workspacePath: workspaceDir,
          overwrite: true,
        },
      });
      assert.equal(mcpInstallEnabled.result.isError, undefined);
      assert.equal(mcpInstallEnabled.result.structuredContent.lastInstall.enabled, true);
      const wsFromInstall = mcpInstallEnabled.result.structuredContent.plugins.find(
        (p) => p.dir === 'shared-slug' && p.scope === 'workspace',
      );
      const globalFromInstall = mcpInstallEnabled.result.structuredContent.plugins.find(
        (p) => p.dir === 'shared-slug' && p.scope === 'global',
      );
      assert.equal(wsFromInstall?.enabled, true);
      assert.equal(globalFromInstall?.enabled, false);
      assert.equal(await fs.readFile(configPath, 'utf8'), globalCfgRaw);

      const mcpReinstallEnabled = await rpc('tools/call', {
        name: 'app_reinstall_plugin',
        arguments: {
          dir: 'shared-slug',
          scope: 'workspace',
          workspacePath: workspaceDir,
        },
      });
      assert.equal(mcpReinstallEnabled.result.structuredContent.ok, true);
      assert.equal(mcpReinstallEnabled.result.structuredContent.install.enabled, true);
      const wsFromReinstall = mcpReinstallEnabled.result.structuredContent.inventory.plugins.find(
        (p) => p.dir === 'shared-slug' && p.scope === 'workspace',
      );
      const globalFromReinstall = mcpReinstallEnabled.result.structuredContent.inventory.plugins.find(
        (p) => p.dir === 'shared-slug' && p.scope === 'global',
      );
      assert.equal(wsFromReinstall?.enabled, true);
      assert.equal(globalFromReinstall?.enabled, false);
      assert.equal(await fs.readFile(configPath, 'utf8'), globalCfgRaw);

      // Reverse case via MCP: global config has enabled: true while workspace manifest has disabled: true
      await fs.writeFile(configPath, globalEnabledCfgRaw, 'utf8');
      const mcpInstallDisabled = await rpc('tools/call', {
        name: 'install_plugin',
        arguments: {
          source: srcDisabledV2,
          scope: 'workspace',
          workspacePath: workspaceDir,
          overwrite: true,
        },
      });
      assert.equal(mcpInstallDisabled.result.isError, undefined);
      assert.equal(mcpInstallDisabled.result.structuredContent.lastInstall.enabled, false);
      const wsDisabledInstall = mcpInstallDisabled.result.structuredContent.plugins.find(
        (p) => p.dir === 'shared-slug' && p.scope === 'workspace',
      );
      const globalEnabledInstall = mcpInstallDisabled.result.structuredContent.plugins.find(
        (p) => p.dir === 'shared-slug' && p.scope === 'global',
      );
      assert.equal(wsDisabledInstall?.enabled, false);
      assert.equal(globalEnabledInstall?.enabled, true);

      const mcpReinstallDisabled = await rpc('tools/call', {
        name: 'app_reinstall_plugin',
        arguments: {
          dir: 'shared-slug',
          scope: 'workspace',
          workspacePath: workspaceDir,
        },
      });
      assert.equal(mcpReinstallDisabled.result.structuredContent.ok, true);
      assert.equal(mcpReinstallDisabled.result.structuredContent.install.enabled, false);
      const wsDisabledReinstall = mcpReinstallDisabled.result.structuredContent.inventory.plugins.find(
        (p) => p.dir === 'shared-slug' && p.scope === 'workspace',
      );
      const globalEnabledReinstall = mcpReinstallDisabled.result.structuredContent.inventory.plugins.find(
        (p) => p.dir === 'shared-slug' && p.scope === 'global',
      );
      assert.equal(wsDisabledReinstall?.enabled, false);
      assert.equal(globalEnabledReinstall?.enabled, true);
      assert.equal(await fs.readFile(configPath, 'utf8'), globalEnabledCfgRaw);
    });
  });
});
