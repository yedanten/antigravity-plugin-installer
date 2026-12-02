import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { watch as fsWatch } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import {
  atomicWriteRawConfig,
  inspectConfigSnapshot,
  restoreConfigSnapshot,
} from '../server/hot-reload.mjs';
import {
  extractTarGz,
  installPlugin,
  normalizeRegistryUrl,
} from '../server/installer.mjs';
import {
  InstallRegistry,
  expandHomePath,
  findRegistryEntry,
  listInstalledPlugins,
  registryKey,
  uninstallPlugin,
} from '../server/plugins.mjs';
import { validatePluginDir } from '../server/validator.mjs';
import { findBrowserBin } from './e2e/helpers/browser-host.mjs';
import { spawnMcpClient } from './e2e/helpers/mcp-client.mjs';
import { resolvePowerShellBin } from './e2e/helpers/process-lock.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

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

function makeTarHeader({ name, size = 0, typeFlag = '0', mode = '0000644\0' }) {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, Math.min(100, Buffer.byteLength(name)), 'utf8');
  header.write(mode, 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii');
  header.fill(0x20, 148, 156);
  header.write(typeFlag, 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let checksum = 0;
  for (let i = 0; i < 512; i += 1) checksum += header[i];
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}

function padTarBlock(buf) {
  if (buf.length === 0) return Buffer.alloc(0);
  const paddedLen = Math.ceil(buf.length / 512) * 512;
  const out = Buffer.alloc(paddedLen, 0);
  buf.copy(out);
  return out;
}

function buildExtendedTarGz(entries) {
  const blocks = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.content, 'utf8');
    if (entry.gnuLongLink) {
      const nameBuf = Buffer.from(`${entry.name}\0`, 'utf8');
      blocks.push(makeTarHeader({ name: '././@LongLink', size: nameBuf.length, typeFlag: 'L' }));
      blocks.push(padTarBlock(nameBuf));
      blocks.push(makeTarHeader({ name: entry.name.slice(0, 99), size: data.length, typeFlag: '0' }));
      blocks.push(padTarBlock(data));
    } else if (entry.paxPath) {
      const bodyWithoutLen = ` path=${entry.name}\n`;
      let totalLen = Buffer.byteLength(bodyWithoutLen) + 2;
      while (Buffer.byteLength(`${totalLen}${bodyWithoutLen}`) !== totalLen) {
        totalLen = Buffer.byteLength(`${totalLen}${bodyWithoutLen}`);
      }
      const paxBuf = Buffer.from(`${totalLen}${bodyWithoutLen}`, 'utf8');
      blocks.push(makeTarHeader({ name: 'PaxHeader/entry', size: paxBuf.length, typeFlag: 'x' }));
      blocks.push(padTarBlock(paxBuf));
      blocks.push(makeTarHeader({ name: 'truncated-name', size: data.length, typeFlag: '0' }));
      blocks.push(padTarBlock(data));
    } else {
      blocks.push(makeTarHeader({ name: entry.name, size: data.length, typeFlag: '0' }));
      blocks.push(padTarBlock(data));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

async function acquireWindowsReadLock(targetFile) {
  const lockerProc = spawn(
    resolvePowerShellBin(),
    [
      '-NoProfile',
      '-Command',
      "$fs = [System.IO.File]::Open($env:LOCK_TARGET, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::Read); [Console]::Out.WriteLine('LOCKED'); [Console]::Out.Flush(); [Console]::In.ReadLine() | Out-Null; $fs.Dispose()",
    ],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, LOCK_TARGET: targetFile },
      windowsHide: true,
    },
  );

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for Windows file lock')), 10000);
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

  return async () => {
    if (lockerProc.exitCode !== null) return;
    await new Promise((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          lockerProc.kill();
        } catch {}
        resolve();
      }, 2000);
      lockerProc.once('close', () => {
        clearTimeout(killTimer);
        resolve();
      });
      try {
        lockerProc.stdin.write('\n');
        lockerProc.stdin.end();
      } catch {
        resolve();
      }
    });
  };
}

test('Bug #1: symlink/junction source pointing to destPath or ancestor is rejected without wiping files', async () => {
  await withIsolatedSandbox('agy-t5-bug1-', async ({ sandbox, pluginsDir, configPath }) => {
    const destPath = path.join(pluginsDir, 'sym-self');
    await fs.mkdir(destPath, { recursive: true });
    await fs.writeFile(
      path.join(destPath, 'plugin.json'),
      JSON.stringify({ name: 'sym-self', version: '1.0.0' }),
      'utf8',
    );
    await fs.writeFile(path.join(destPath, 'important.txt'), 'must-survive', 'utf8');
    await fs.writeFile(configPath, JSON.stringify({ plugins: { 'sym-self': { enabled: true } } }), 'utf8');

    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    const aliasToDest = path.join(sandbox, 'alias-to-dest');
    await fs.symlink(destPath, aliasToDest, linkType);

    await assert.rejects(
      () =>
        installPlugin({
          source: aliasToDest,
          targetDirName: 'sym-self',
          scope: 'global',
          overwrite: true,
          disableSettleMs: 0,
        }),
      /already the target installation directory/i,
    );

    // Existing files in destPath must be 100% intact
    assert.equal(await fs.readFile(path.join(destPath, 'important.txt'), 'utf8'), 'must-survive');
    assert.equal(JSON.parse(await fs.readFile(path.join(destPath, 'plugin.json'), 'utf8')).version, '1.0.0');

    // Also test source resolving to an ancestor of destPath (destPath inside realpath(source))
    await fs.writeFile(
      path.join(pluginsDir, 'plugin.json'),
      JSON.stringify({ name: 'sym-self', version: '2.0.0' }),
      'utf8',
    );
    const aliasToParent = path.join(sandbox, 'alias-to-parent');
    await fs.symlink(pluginsDir, aliasToParent, linkType);

    await assert.rejects(
      () =>
        installPlugin({
          source: aliasToParent,
          targetDirName: 'sym-self',
          scope: 'global',
          overwrite: true,
          disableSettleMs: 0,
        }),
      /already the target installation directory/i,
    );
    assert.equal(await fs.readFile(path.join(destPath, 'important.txt'), 'utf8'), 'must-survive');
  });
});

test('Bug #3: concurrent config updates, same-plugin updates, and InstallRegistry writes serialize without clobbering', async () => {
  await withIsolatedSandbox('agy-t5-bug3-', async ({ sandbox, pluginsDir, dataDir, configPath }) => {
    const srcA = path.join(sandbox, 'src-a');
    const srcB = path.join(sandbox, 'src-b');
    await fs.mkdir(srcA, { recursive: true });
    await fs.mkdir(srcB, { recursive: true });
    await fs.writeFile(path.join(srcA, 'plugin.json'), JSON.stringify({ name: 'p-a', version: '1.0.0' }));
    await fs.writeFile(path.join(srcB, 'plugin.json'), JSON.stringify({ name: 'p-b', version: '1.0.0' }));
    await fs.writeFile(
      configPath,
      JSON.stringify({
        userSettings: { keep: 'yes' },
        plugins: {
          'p-a': { enabled: true },
          'p-b': { enabled: true },
        },
      }),
      'utf8',
    );

    const reg = new InstallRegistry(dataDir);
    await installPlugin({ source: srcA, scope: 'global', installRegistry: reg });
    await installPlugin({ source: srcB, scope: 'global', installRegistry: reg });

    await fs.writeFile(path.join(srcA, 'plugin.json'), JSON.stringify({ name: 'p-a', version: '2.0.0' }));
    await fs.writeFile(path.join(srcB, 'plugin.json'), JSON.stringify({ name: 'p-b', version: '2.0.0' }));

    // 1. Concurrent updates on different plugins (p-a + p-b) must never clobber sibling enabled state
    const writeLog = [];
    const trackingWriteConfig = async ({ configPath: target, rawText, phase }) => {
      writeLog.push({ phase, parsed: JSON.parse(rawText) });
      await fs.writeFile(target, rawText, 'utf8');
    };

    const [resA, resB] = await Promise.all([
      installPlugin({
        source: srcA,
        scope: 'global',
        overwrite: true,
        disableSettleMs: 120,
        installRegistry: reg,
        writeConfig: trackingWriteConfig,
      }),
      installPlugin({
        source: srcB,
        scope: 'global',
        overwrite: true,
        disableSettleMs: 120,
        installRegistry: reg,
        writeConfig: trackingWriteConfig,
      }),
    ]);

    assert.equal(resA.hotReload.reloaded, true);
    assert.equal(resB.hotReload.reloaded, true);
    assert.equal(writeLog.length, 4);
    // Second disable must preserve first plugin's enabled: false (never clobber back to true)
    assert.equal(writeLog[1].phase, 'disable');
    assert.equal(writeLog[1].parsed.plugins['p-a'].enabled, false);
    assert.equal(writeLog[1].parsed.plugins['p-b'].enabled, false);

    const finalCfg = JSON.parse(await fs.readFile(configPath, 'utf8'));
    assert.deepEqual(finalCfg.userSettings, { keep: 'yes' });
    assert.equal(finalCfg.plugins['p-a'].enabled, true);
    assert.equal(finalCfg.plugins['p-b'].enabled, true);

    // 2. Concurrent updates on the SAME plugin serialize cleanly without misreading hot-disable
    const sameV2 = path.join(sandbox, 'same-v2');
    const sameV3 = path.join(sandbox, 'same-v3');
    await fs.mkdir(sameV2, { recursive: true });
    await fs.mkdir(sameV3, { recursive: true });
    await fs.writeFile(path.join(sameV2, 'plugin.json'), JSON.stringify({ name: 'p-a', version: '2.1.0' }));
    await fs.writeFile(path.join(sameV3, 'plugin.json'), JSON.stringify({ name: 'p-a', version: '3.0.0' }));

    const p1 = installPlugin({
      source: sameV2,
      targetDirName: 'p-a',
      scope: 'global',
      overwrite: true,
      disableSettleMs: 80,
      installRegistry: reg,
    });
    await new Promise((r) => setTimeout(r, 15));
    const p2 = installPlugin({
      source: sameV3,
      targetDirName: 'p-a',
      scope: 'global',
      overwrite: true,
      disableSettleMs: 40,
      installRegistry: reg,
    });

    const [same1, same2] = await Promise.all([p1, p2]);
    assert.equal(same1.hotReload.reloaded, true);
    assert.equal(same2.hotReload.reloaded, true);
    assert.notEqual(same2.hotReload.reason, 'originally-disabled');
    assert.equal(
      JSON.parse(await fs.readFile(path.join(pluginsDir, 'p-a', 'plugin.json'), 'utf8')).version,
      '3.0.0',
    );
    assert.equal(JSON.parse(await fs.readFile(configPath, 'utf8')).plugins['p-a'].enabled, true);

    // 3. Concurrent InstallRegistry.record / remove never loses entries
    const reg2 = new InstallRegistry(path.join(sandbox, 'reg-concurrent'));
    await Promise.all([
      reg2.record('global:k1', { dir: 'k1', rawSource: 's1' }),
      reg2.record('global:k2', { dir: 'k2', rawSource: 's2' }),
      reg2.record('global:k3', { dir: 'k3', rawSource: 's3' }),
      reg2.record('global:k4', { dir: 'k4', rawSource: 's4' }),
    ]);
    await Promise.all([
      reg2.remove('global:k2'),
      reg2.record('global:k5', { dir: 'k5', rawSource: 's5' }),
    ]);
    const allEntries = await reg2.readAll();
    assert.deepEqual(Object.keys(allEntries).sort(), ['global:k1', 'global:k3', 'global:k4', 'global:k5']);
  });
});

test('Bug #4: ~/ workspacePath normalizes identically across registryKey, installPlugin, and listInstalledPlugins', async () => {
  await withIsolatedSandbox('agy-t5-bug4-', async ({ sandbox, dataDir }) => {
    const fakeHome = os.homedir();
    const relName = `agy-t5-ws-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
    const realWs = path.join(fakeHome, relName);
    const tildeWs = `~/${relName}`;
    const srcDir = path.join(sandbox, 'ws-src');

    try {
      await fs.mkdir(realWs, { recursive: true });
      await fs.mkdir(srcDir, { recursive: true });
      await fs.writeFile(path.join(srcDir, 'plugin.json'), JSON.stringify({ name: 'ws-tilde', version: '1.0.0' }));

      const reg = new InstallRegistry(dataDir);
      const res = await installPlugin({
        source: srcDir,
        scope: 'workspace',
        workspacePath: tildeWs,
        installRegistry: reg,
      });

      assert.equal(res.ok, true);
      assert.equal(registryKey('workspace', 'ws-tilde', tildeWs), `workspace:${realWs}:ws-tilde`);

      const entries = await reg.readAll();
      assert.ok(entries[`workspace:${realWs}:ws-tilde`]);
      assert.equal(entries[`workspace:${realWs}:ws-tilde`].workspacePath, realWs);

      const invExpanded = await listInstalledPlugins({ registry: reg, workspacePath: realWs });
      const wsPlugin = invExpanded.plugins.find((p) => p.dir === 'ws-tilde' && p.scope === 'workspace');
      assert.ok(wsPlugin);
      assert.equal(wsPlugin.canReinstall, true);
      assert.equal(wsPlugin.installMeta?.workspacePath, realWs);
    } finally {
      await fs.rm(realWs, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});

test('Bug #5: originally-disabled manifest flip (disabled: true -> omitted) stays 100% consistent across enabled, hotReload, and steps', async () => {
  await withIsolatedSandbox('agy-t5-bug5-', async ({ sandbox, configPath }) => {
    const srcDir = path.join(sandbox, 'flip-src');
    await fs.mkdir(srcDir, { recursive: true });
    await fs.writeFile(
      path.join(srcDir, 'plugin.json'),
      JSON.stringify({ name: 'flip-dis', version: '1.0.0', disabled: true }),
      'utf8',
    );
    await fs.writeFile(configPath, '{"plugins":{}}', 'utf8');

    await installPlugin({ source: srcDir, scope: 'global' });

    // v2 still disabled via manifest (no config.json entry)
    await fs.writeFile(
      path.join(srcDir, 'plugin.json'),
      JSON.stringify({ name: 'flip-dis', version: '1.5.0', disabled: true }),
      'utf8',
    );
    const stillDisabled = await installPlugin({
      source: srcDir,
      scope: 'global',
      overwrite: true,
      disableSettleMs: 0,
    });
    assert.equal(stillDisabled.enabled, false);
    assert.equal(stillDisabled.hotReload.reason, 'originally-disabled');
    assert.equal(stillDisabled.hotReload.restoredEnabled, false);
    assert.doesNotMatch(
      stillDisabled.steps.map((s) => s.message).join('\n'),
      /disabled in config\.json/i,
    );

    // v3 omits disabled -> effective state flips to enabled, and telemetry/steps agree
    await fs.writeFile(
      path.join(srcDir, 'plugin.json'),
      JSON.stringify({ name: 'flip-dis', version: '2.0.0' }),
      'utf8',
    );
    const flippedRes = await installPlugin({
      source: srcDir,
      scope: 'global',
      overwrite: true,
      disableSettleMs: 0,
    });
    assert.equal(flippedRes.enabled, true);
    assert.equal(flippedRes.hotReload.previousEnabled, false);
    assert.equal(flippedRes.hotReload.restoredEnabled, true);
    assert.equal(flippedRes.hotReload.reason, 'ok');
    assert.doesNotMatch(
      flippedRes.steps.map((s) => s.message).join('\n'),
      /Kept disabled/i,
    );
    assert.equal(await fs.readFile(configPath, 'utf8'), '{"plugins":{}}');
  });
});

test('Bug #6: collectSkills rejects ../<dir>-sibling prefix bypass while accepting valid internal paths', async () => {
  await withIsolatedSandbox('agy-t5-bug6-', async ({ sandbox }) => {
    const pluginDir = path.join(sandbox, 'my-plugin');
    const siblingDir = path.join(sandbox, 'my-plugin-sibling');
    await fs.mkdir(path.join(pluginDir, 'extra-skills', 'good-skill'), { recursive: true });
    await fs.mkdir(path.join(siblingDir, 'evil-skill'), { recursive: true });

    await fs.writeFile(
      path.join(pluginDir, 'extra-skills', 'good-skill', 'SKILL.md'),
      '---\nname: good-skill\ndescription: ok\n---\n',
    );
    await fs.writeFile(
      path.join(siblingDir, 'evil-skill', 'SKILL.md'),
      '---\nname: evil-skill\ndescription: evil\n---\n',
    );
    await fs.writeFile(
      path.join(pluginDir, 'plugin.json'),
      JSON.stringify({
        name: 'my-plugin',
        version: '1.0.0',
        skills: ['../my-plugin-sibling', './extra-skills'],
      }),
    );

    const res = await validatePluginDir(pluginDir, { strict: false });
    assert.equal(res.valid, true);
    assert.deepEqual(res.components.skills, ['good-skill']);
    assert.equal(res.components.skills.includes('evil-skill'), false);
  });
});

test('Bug #7 & Coverage Gap #1: restoreConfigSnapshot preserves keys on ENOENT, entry-deleted, and external sibling mutation', async () => {
  await withIsolatedSandbox('agy-t5-bug7-gap1-', async ({ configPath }) => {
    // 1. Bug #7: snapshot.exists === true, config.json externally deleted (ENOENT) before rollback
    const origObj = {
      userSettings: { theme: 'dark' },
      sidecars: { daemon: { port: 9000 } },
      plugins: { p1: { enabled: true }, other: { enabled: false } },
    };
    await fs.writeFile(configPath, JSON.stringify(origObj, null, 2), 'utf8');
    const snap1 = await inspectConfigSnapshot(configPath);
    await fs.unlink(configPath);

    const resEnoent = await restoreConfigSnapshot(snap1, 'p1', { configPath });
    assert.equal(resEnoent.restored, true);
    const afterEnoent = JSON.parse(await fs.readFile(configPath, 'utf8'));
    assert.deepEqual(afterEnoent, origObj);

    // 2. Gap #1a: snapshot.exists === false, sibling plugin added before rollback -> entry-deleted preserves sibling
    await fs.unlink(configPath);
    const snapAbsent = await inspectConfigSnapshot(configPath);
    assert.equal(snapAbsent.exists, false);
    await fs.writeFile(
      configPath,
      JSON.stringify({
        plugins: {
          'target-p': { enabled: false },
          'added-sibling': { enabled: true },
        },
      }),
      'utf8',
    );
    const resEntryDel = await restoreConfigSnapshot(snapAbsent, 'target-p', { configPath });
    assert.equal(resEntryDel.restored, true);
    assert.equal(resEntryDel.method, 'entry-deleted');
    const afterEntryDel = JSON.parse(await fs.readFile(configPath, 'utf8'));
    assert.deepEqual(afterEntryDel, { plugins: { 'added-sibling': { enabled: true } } });

    // 3. Gap #1b: snapshot.exists === true, sibling mutated externally + dirName absent from original snapshot
    await fs.writeFile(
      configPath,
      JSON.stringify({
        userSettings: { font: 'mono' },
        plugins: { sib: { enabled: true } },
      }),
      'utf8',
    );
    const snapWithoutDir = await inspectConfigSnapshot(configPath);
    await fs.writeFile(
      configPath,
      JSON.stringify({
        userSettings: { font: 'mono' },
        plugins: { sib: { enabled: false }, 'new-target': { enabled: false } },
      }),
      'utf8',
    );
    const resMerge = await restoreConfigSnapshot(snapWithoutDir, 'new-target', { configPath });
    assert.equal(resMerge.restored, true);
    assert.equal(resMerge.method, 'entry-restore');
    const afterMerge = JSON.parse(await fs.readFile(configPath, 'utf8'));
    assert.deepEqual(afterMerge, {
      userSettings: { font: 'mono' },
      plugins: { sib: { enabled: false } },
    });
  });
});

test('Coverage Gap #2a: synchronizeDirInPlace prune-phase lock rollback & 0o444 read-only file overwrite', async () => {
  await withIsolatedSandbox('agy-t5-gap2a-', async ({ sandbox, pluginsDir, configPath }) => {
    const srcV1 = path.join(sandbox, 'src-v1');
    const srcV2 = path.join(sandbox, 'src-v2');
    await fs.mkdir(path.join(srcV1, 'sub'), { recursive: true });
    await fs.mkdir(path.join(srcV2, 'sub'), { recursive: true });

    await fs.writeFile(path.join(srcV1, 'plugin.json'), JSON.stringify({ name: 'prune-lock', version: '1.0.0' }));
    await fs.writeFile(path.join(srcV1, 'old-obsolete.txt'), 'v1-obsolete', 'utf8');
    await fs.writeFile(path.join(srcV1, 'readonly.txt'), 'v1-ro', 'utf8');
    await fs.writeFile(path.join(srcV1, 'sub', 'keep.txt'), 'v1-sub', 'utf8');

    await fs.writeFile(path.join(srcV2, 'plugin.json'), JSON.stringify({ name: 'prune-lock', version: '2.0.0' }));
    await fs.writeFile(path.join(srcV2, 'readonly.txt'), 'v2-ro-updated', 'utf8');
    await fs.writeFile(path.join(srcV2, 'sub', 'keep.txt'), 'v2-sub', 'utf8');

    await fs.writeFile(configPath, JSON.stringify({ plugins: { 'prune-lock': { enabled: false } } }), 'utf8');
    await installPlugin({ source: srcV1, scope: 'global' });

    const destPath = path.join(pluginsDir, 'prune-lock');
    const obsoletePath = path.join(destPath, 'old-obsolete.txt');
    const roPath = path.join(destPath, 'readonly.txt');
    await fs.chmod(roPath, 0o444);

    let watcher = null;
    let releaseLock = null;
    try {
      if (process.platform === 'win32') {
        watcher = fsWatch(path.join(destPath, 'sub'), () => {});
        releaseLock = await acquireWindowsReadLock(obsoletePath);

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
            assert.match(err.message, /old-obsolete\.txt/);
            return true;
          },
        );

        // Verify plugin.json was rolled back from v2.0.0 back to v1.0.0
        const rolledManifest = JSON.parse(await fs.readFile(path.join(destPath, 'plugin.json'), 'utf8'));
        assert.equal(rolledManifest.version, '1.0.0');
        assert.equal(await fs.readFile(obsoletePath, 'utf8'), 'v1-obsolete');

        await releaseLock();
        releaseLock = null;
        watcher.close();
        watcher = null;
      }

      // Now verify read-only (0o444) file overwrite succeeds cleanly via in-place sync
      if (process.platform === 'win32') {
        watcher = fsWatch(path.join(destPath, 'sub'), () => {});
      }
      const okRes = await installPlugin({
        source: srcV2,
        scope: 'global',
        overwrite: true,
        removeRetries: 2,
        removeRetryDelayMs: 20,
        moveExistingToBackup:
          process.platform === 'win32'
            ? null
            : async () => {
                const e = new Error('EPERM: simulated watcher lock');
                e.code = 'EPERM';
                throw e;
              },
      });
      assert.equal(okRes.ok, true);
      assert.equal(okRes.replacementMode, 'in-place');
      assert.equal(await fs.readFile(roPath, 'utf8'), 'v2-ro-updated');
      await assert.rejects(() => fs.lstat(obsoletePath), { code: 'ENOENT' });
    } finally {
      if (releaseLock) await releaseLock();
      if (watcher) {
        try {
          watcher.close();
        } catch {}
      }
      await fs.chmod(roPath, 0o666).catch(() => {});
    }
  });
});

test('Coverage Gap #2b: extractTarGz GNU LongLink (L) & PAX (x) >100-char paths + npm ^/~ semver range resolution', async () => {
  await withIsolatedSandbox('agy-t5-gap2b-', async ({ sandbox, pluginsDir }) => {
    const longDir = 'package/' + 'nested-folder/'.repeat(9); // > 110 chars
    const gnuLongPath = `${longDir}gnu-long-file.txt`;
    const paxLongPath = `${longDir}pax-long-file.txt`;
    assert.ok(gnuLongPath.length > 100);
    assert.ok(paxLongPath.length > 100);

    const gz = buildExtendedTarGz([
      { name: 'package/plugin.json', content: JSON.stringify({ name: 'long-tar', version: '1.0.0' }) },
      { name: gnuLongPath, content: 'gnu-content', gnuLongLink: true },
      { name: paxLongPath, content: 'pax-content', paxPath: true },
    ]);

    const extractOut = path.join(sandbox, 'tar-out');
    await extractTarGz(gz, extractOut);
    assert.equal(await fs.readFile(path.join(extractOut, gnuLongPath), 'utf8'), 'gnu-content');
    assert.equal(await fs.readFile(path.join(extractOut, paxLongPath), 'utf8'), 'pax-content');

    // Mock HTTP npm registry with versions 1.2.0, 1.2.5, 1.4.2, 2.0.0 to test ^ and ~ resolution
    const buildPkgTar = (ver) =>
      buildExtendedTarGz([
        {
          name: 'package/plugin.json',
          content: JSON.stringify({ name: 'semver-pkg', version: ver }),
        },
      ]);

    const tarByVer = {
      '1.2.0': buildPkgTar('1.2.0'),
      '1.2.5': buildPkgTar('1.2.5'),
      '1.4.2': buildPkgTar('1.4.2'),
      '2.0.0': buildPkgTar('2.0.0'),
    };

    let baseUrl = '';
    const srv = http.createServer((req, res) => {
      if (req.url === '/semver-pkg') {
        const versions = {};
        for (const ver of Object.keys(tarByVer)) {
          versions[ver] = { version: ver, dist: { tarball: `${baseUrl}/tgz/${ver}.tgz` } };
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ name: 'semver-pkg', 'dist-tags': { latest: '2.0.0' }, versions }));
        return;
      }
      const m = req.url?.match(/^\/tgz\/([^/]+)\.tgz$/);
      if (m && tarByVer[m[1]]) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(tarByVer[m[1]]);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${srv.address().port}`;

    try {
      const caretRes = await installPlugin({
        source: 'semver-pkg@^1.2.0',
        sourceType: 'npm',
        registry: baseUrl,
        targetDirName: 'semver-caret',
        scope: 'global',
      });
      assert.equal(caretRes.plugin.version, '1.4.2');

      const tildeRes = await installPlugin({
        source: 'semver-pkg@~1.2.0',
        sourceType: 'npm',
        registry: baseUrl,
        targetDirName: 'semver-tilde',
        scope: 'global',
      });
      assert.equal(tildeRes.plugin.version, '1.2.5');
      assert.equal(
        JSON.parse(await fs.readFile(path.join(pluginsDir, 'semver-caret', 'plugin.json'), 'utf8')).version,
        '1.4.2',
      );
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });
});

test('R2 Bug #1: expandHomePath strips trailing slashes on ~/dir/ and ~\\dir\\ across registryKey, install, list, and reinstall', async () => {
  await withIsolatedSandbox('agy-t5-r2-bug1-', async ({ sandbox, dataDir }) => {
    const fakeHome = path.resolve(os.homedir());
    const relName = `agy-t5-slash-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
    const expectedWs = path.resolve(fakeHome, relName);
    const tildeForwardSlash = `~/${relName}/`;
    const tildeBackSlash = `~\\${relName}\\`;

    assert.equal(expandHomePath('~'), fakeHome);
    assert.equal(expandHomePath('~/'), fakeHome);
    assert.equal(expandHomePath(tildeForwardSlash), expectedWs);
    assert.equal(expandHomePath(tildeBackSlash), expectedWs);
    assert.equal(registryKey('workspace', 'slash-p', tildeForwardSlash), `workspace:${expectedWs}:slash-p`);
    assert.equal(registryKey('workspace', 'slash-p', tildeBackSlash), `workspace:${expectedWs}:slash-p`);
    assert.equal(registryKey('workspace', 'slash-p', `${expectedWs}${path.sep}`), `workspace:${expectedWs}:slash-p`);

    const srcDir = path.join(sandbox, 'slash-src');
    try {
      await fs.mkdir(expectedWs, { recursive: true });
      await fs.mkdir(srcDir, { recursive: true });
      await fs.writeFile(path.join(srcDir, 'plugin.json'), JSON.stringify({ name: 'slash-p', version: '1.0.0' }));
      await fs.writeFile(path.join(srcDir, 'marker.txt'), 'v1', 'utf8');

      const reg = new InstallRegistry(dataDir);
      const res1 = await installPlugin({
        source: srcDir,
        scope: 'workspace',
        workspacePath: tildeForwardSlash,
        installRegistry: reg,
      });
      assert.equal(res1.ok, true);

      // Re-reading via expanded path with trailing slash or tilde path with trailing slash must find installMeta
      const invWithSlash = await listInstalledPlugins({
        registry: reg,
        workspacePath: expandHomePath(tildeForwardSlash) + path.sep,
      });
      const p1 = invWithSlash.plugins.find((p) => p.dir === 'slash-p' && p.scope === 'workspace');
      assert.ok(p1);
      assert.equal(p1.canReinstall, true);
      assert.equal(p1.installMeta?.workspacePath, expectedWs);

      // Reinstall lookup using saved metadata key
      const entries = await reg.readAll();
      const savedMeta = entries[registryKey('workspace', 'slash-p', expandHomePath(tildeForwardSlash))];
      assert.ok(savedMeta?.rawSource);

      await fs.writeFile(path.join(srcDir, 'plugin.json'), JSON.stringify({ name: 'slash-p', version: '2.0.0' }));
      await fs.writeFile(path.join(srcDir, 'marker.txt'), 'v2', 'utf8');
      const res2 = await installPlugin({
        source: savedMeta.rawSource,
        scope: 'workspace',
        workspacePath: tildeForwardSlash,
        overwrite: true,
        installRegistry: reg,
      });
      assert.equal(res2.ok, true);
      assert.equal(res2.plugin.version, '2.0.0');
      assert.equal(
        await fs.readFile(path.join(expectedWs, '.agents', 'plugins', 'slash-p', 'marker.txt'), 'utf8'),
        'v2',
      );
    } finally {
      await fs.rm(expectedWs, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});

test('R2 Bug #2: atomicWriteRawConfig succeeds under active readFileSync + fs.watch contention and fails cleanly when unwritable', async (t) => {
  await withIsolatedSandbox('agy-t5-r2-bug2-', async ({ sandbox, configPath }) => {
    await fs.writeFile(configPath, JSON.stringify({ plugins: { p1: { enabled: true } } }), 'utf8');

    const watcher = fsWatch(sandbox, () => {
      try {
        // Trigger watcher callback activity alongside poller
      } catch {}
    });
    const readerChild = spawn(
      process.execPath,
      [
        '-e',
        `
          const fs = require('node:fs');
          const cfg = process.argv[1];
          const stopAt = Date.now() + 15000;
          const timer = setInterval(() => {
            try { fs.readFileSync(cfg, 'utf8'); } catch {}
            if (Date.now() >= stopAt) clearInterval(timer);
          }, 10);
          while (Date.now() < stopAt) {
            try { fs.readFileSync(cfg, 'utf8'); } catch {}
            if (Date.now() % 17 === 0) break;
          }
        `,
        configPath,
      ],
      { stdio: 'ignore', windowsHide: true },
    );

    const pollReads = setInterval(() => {
      void fs.readFile(configPath, 'utf8').catch(() => {});
    }, 10);

    try {
      for (let i = 0; i < 10; i += 1) {
        const nextText = JSON.stringify({ plugins: { p1: { enabled: i % 2 === 0 } }, seq: i }, null, 2) + '\n';
        await atomicWriteRawConfig(configPath, nextText);
      }
      const finalObj = JSON.parse(await fs.readFile(configPath, 'utf8'));
      assert.equal(finalObj.seq, 9);
    } finally {
      clearInterval(pollReads);
      try {
        readerChild.kill();
      } catch {}
      try {
        watcher.close();
      } catch {}
    }

    // Verify genuinely unwritable/read-only config.json still fails cleanly
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() === 0) {
      t.skip('Skipping read-only config write failure check as root');
      return;
    }

    const beforeUnwritable = await fs.readFile(configPath, 'utf8');
    if (process.platform === 'win32') {
      await fs.chmod(configPath, 0o444);
    } else {
      await fs.chmod(configPath, 0o444);
      await fs.chmod(sandbox, 0o555);
    }

    try {
      await assert.rejects(
        () => atomicWriteRawConfig(configPath, '{"plugins":{},"shouldNotWrite":true}\n'),
        (err) => {
          assert.ok(err && (err.code === 'EPERM' || err.code === 'EACCES'));
          return true;
        },
      );
      assert.equal(await fs.readFile(configPath, 'utf8'), beforeUnwritable);
    } finally {
      if (process.platform !== 'win32') {
        await fs.chmod(sandbox, 0o755).catch(() => {});
      }
      await fs.chmod(configPath, 0o666).catch(() => {});
    }
  });
});

test('R2 Bug #3: InstallRegistry guards non-object entries (null, array) across readAll, record, remove, and listInstalledPlugins', async () => {
  await withIsolatedSandbox('agy-t5-r2-bug3-', async ({ dataDir, pluginsDir }) => {
    await fs.mkdir(dataDir, { recursive: true });
    await fs.mkdir(path.join(pluginsDir, 'sample-p'), { recursive: true });
    await fs.writeFile(
      path.join(pluginsDir, 'sample-p', 'plugin.json'),
      JSON.stringify({ name: 'sample-p', version: '1.0.0' }),
      'utf8',
    );

    const reg = new InstallRegistry(dataDir);

    for (const badPayload of [
      JSON.stringify({ version: 1, entries: null }),
      JSON.stringify({ version: 1, entries: [] }),
    ]) {
      await fs.writeFile(reg.filePath, badPayload, 'utf8');
      assert.deepEqual(await reg.readAll(), {});

      const inv = await listInstalledPlugins({ registry: reg });
      const item = inv.plugins.find((p) => p.dir === 'sample-p');
      assert.ok(item);
      assert.equal(item.installMeta, null);
      assert.equal(item.canReinstall, false);

      await reg.remove('global:sample-p');
      await reg.record('global:sample-p', { dir: 'sample-p', rawSource: '/tmp/sample-p' });
      const afterRecord = await reg.readAll();
      assert.equal(afterRecord['global:sample-p'].rawSource, '/tmp/sample-p');
    }
  });
});

test('R3 Bug #1: normalizeRegistryUrl rejects shell metacharacters / non-HTTP(S) URLs and fetchNpmToDir installs dependencies via npm_config_registry without DEP0190', async () => {
  assert.equal(normalizeRegistryUrl(''), 'https://registry.npmjs.org');
  assert.equal(normalizeRegistryUrl('official'), 'https://registry.npmjs.org');
  assert.equal(normalizeRegistryUrl('npmmirror'), 'https://registry.npmmirror.com');
  assert.equal(normalizeRegistryUrl('https://registry.npmjs.org/'), 'https://registry.npmjs.org');
  assert.equal(normalizeRegistryUrl('http://127.0.0.1:4873/custom/'), 'http://127.0.0.1:4873/custom');

  const invalidRegistries = [
    'ftp://example.com/npm',
    'javascript:alert(1)',
    'http://127.0.0.1:1/reg&echo=PWNED>out.txt',
    'http://127.0.0.1:1/reg|whoami',
    'http://127.0.0.1:1/reg;id',
    'http://127.0.0.1:1/reg%PATH%',
    'http://127.0.0.1:1/reg$(id)',
    'http://127.0.0.1:1/reg`id`',
    'http://127.0.0.1:1/reg"quoted',
    "http://127.0.0.1:1/reg'quoted",
    'http://127.0.0.1:1/reg^caret',
    'http://127.0.0.1:1/reg<in',
    'http://127.0.0.1:1/reg\\back',
    'http://127.0.0.1:1/reg with space',
    'http://127.0.0.1:1/reg\ttab',
    'http://127.0.0.1:1/reg?a=1&b=2',
    'http://127.0.0.1:1/reg#frag',
    'http://not a valid host',
    'https://',
  ];
  for (const bad of invalidRegistries) {
    assert.throws(() => normalizeRegistryUrl(bad), /registry/i, `Expected rejection for: ${bad}`);
  }

  await withIsolatedSandbox('agy-t5-r3-bug1-', async ({ sandbox, pluginsDir, configPath }) => {
    const injectedFile = path.join(sandbox, 'INJECTED.txt');
    const maliciousRegistry = `http://127.0.0.1:1/reg&echo=PWNED>"${injectedFile}"&`;
    await assert.rejects(
      () =>
        installPlugin({
          source: 'evil-pkg',
          sourceType: 'npm',
          registry: maliciousRegistry,
          scope: 'global',
        }),
      /registry/i,
    );
    await assert.rejects(() => fs.stat(injectedFile), { code: 'ENOENT' });

    // Real npm plugin with runtime dependency installed from local mock registry in child process
    // to verify npm_config_registry resolution and zero [DEP0190] warnings.
    const depTar = buildExtendedTarGz([
      {
        name: 'package/package.json',
        content: JSON.stringify({ name: 'tiny-dep', version: '1.0.0', main: 'index.js' }),
      },
      {
        name: 'package/index.js',
        content: 'module.exports = { ok: true };\n',
      },
    ]);
    const pluginTar = buildExtendedTarGz([
      {
        name: 'package/plugin.json',
        content: JSON.stringify({ name: 'dep-plugin', version: '1.0.0' }),
      },
      {
        name: 'package/package.json',
        content: JSON.stringify({
          name: 'dep-plugin',
          version: '1.0.0',
          dependencies: { 'tiny-dep': '1.0.0' },
        }),
      },
    ]);

    const sha1 = (buf) => crypto.createHash('sha1').update(buf).digest('hex');
    const integrity = (buf) => `sha512-${crypto.createHash('sha512').update(buf).digest('base64')}`;

    let baseUrl = '';
    const srv = http.createServer((req, res) => {
      if (req.url === '/custom-reg/dep-plugin') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            name: 'dep-plugin',
            'dist-tags': { latest: '1.0.0' },
            versions: {
              '1.0.0': {
                name: 'dep-plugin',
                version: '1.0.0',
                dist: {
                  tarball: `${baseUrl}/tgz/dep-plugin-1.0.0.tgz`,
                  shasum: sha1(pluginTar),
                  integrity: integrity(pluginTar),
                },
              },
            },
          }),
        );
        return;
      }
      if (req.url === '/custom-reg/tiny-dep') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            name: 'tiny-dep',
            'dist-tags': { latest: '1.0.0' },
            versions: {
              '1.0.0': {
                name: 'tiny-dep',
                version: '1.0.0',
                dist: {
                  tarball: `${baseUrl}/tgz/tiny-dep-1.0.0.tgz`,
                  shasum: sha1(depTar),
                  integrity: integrity(depTar),
                },
              },
            },
          }),
        );
        return;
      }
      if (req.url === '/tgz/dep-plugin-1.0.0.tgz') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(pluginTar);
        return;
      }
      if (req.url === '/tgz/tiny-dep-1.0.0.tgz') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(depTar);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${srv.address().port}`;
    const installerModuleUrl = pathToFileURL(
      path.resolve(__dirname, '..', 'server', 'installer.mjs'),
    ).href;
    const npmCacheDir = path.join(sandbox, 'npm-cache');

    try {
      const childRes = await new Promise((resolve, reject) => {
        const script = `
          import { installPlugin } from ${JSON.stringify(installerModuleUrl)};
          const warnings = [];
          process.on('warning', (w) => warnings.push({ name: w.name, code: w.code, message: w.message }));
          const res = await installPlugin({
            source: 'dep-plugin',
            sourceType: 'npm',
            registry: ${JSON.stringify(`${baseUrl}/custom-reg/`)},
            scope: 'global',
          });
          console.log(JSON.stringify({ ok: res.ok, steps: res.steps, warnings }));
        `;
        const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
          cwd: sandbox,
          env: {
            ...process.env,
            ANTIGRAVITY_PLUGINS_DIR: pluginsDir,
            ANTIGRAVITY_CONFIG_PATH: configPath,
            npm_config_cache: npmCacheDir,
            npm_config_prefer_offline: 'false',
            // Inject conflicting uppercase env var to confirm lowercase override wins cleanly
            NPM_CONFIG_REGISTRY: 'http://127.0.0.1:1/should-not-use',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (c) => {
          stdout += c;
        });
        child.stderr.on('data', (c) => {
          stderr += c;
        });
        const timer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {}
          reject(new Error(`npm child install timed out. stderr=${stderr}`));
        }, 60000);
        child.once('exit', (code, signal) => {
          clearTimeout(timer);
          resolve({ code, signal, stdout, stderr });
        });
      });

      assert.equal(childRes.code, 0, `Child failed: ${childRes.stderr}`);
      assert.doesNotMatch(childRes.stderr, /DEP0190|DeprecationWarning/i);
      const parsed = JSON.parse(childRes.stdout.trim());
      assert.equal(parsed.ok, true);
      assert.equal(parsed.warnings.length, 0);
      assert.ok(parsed.steps.some((s) => s.phase === 'deps' && s.status === 'ok'));

      const installedDep = await fs.readFile(
        path.join(pluginsDir, 'dep-plugin', 'node_modules', 'tiny-dep', 'index.js'),
        'utf8',
      );
      assert.match(installedDep, /ok: true/);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });
});

test('R3 Bug #2: openAppSession failing on waitForReady timeout cleans up hostServer, pageCdp, and targetId and exits cleanly', async (t) => {
  const browserBin = await findBrowserBin();
  if (!browserBin) {
    t.skip('No headless browser available on this host');
    return;
  }

  const sandboxHelperUrl = pathToFileURL(
    path.resolve(__dirname, 'e2e', 'helpers', 'sandbox.mjs'),
  ).href;
  const mcpHelperUrl = pathToFileURL(
    path.resolve(__dirname, 'e2e', 'helpers', 'mcp-client.mjs'),
  ).href;
  const browserHelperUrl = pathToFileURL(
    path.resolve(__dirname, 'e2e', 'helpers', 'browser-host.mjs'),
  ).href;

  const childScript = `
    import { createSandbox } from ${JSON.stringify(sandboxHelperUrl)};
    import { spawnMcpClient } from ${JSON.stringify(mcpHelperUrl)};
    import { launchHeadlessBrowser } from ${JSON.stringify(browserHelperUrl)};

    const sandbox = await createSandbox('t5-r3-bug2-');
    const mcp = spawnMcpClient({ dataDir: sandbox.dataDir, env: sandbox.env });
    await mcp.initialize();
    const browser = await launchHeadlessBrowser();
    try {
      await browser.openAppSession({
        mcpClient: mcp,
        toolDelayMs: 5000,
        readyTimeoutMs: 600,
      });
      console.error('UNEXPECTED_OPEN_SUCCESS');
      process.exitCode = 1;
    } catch (err) {
      console.log('OPEN_ERR=' + (err instanceof Error ? err.message : String(err)));
    } finally {
      await browser.close();
      await mcp.close();
      await sandbox.cleanup();
      console.log('FINALLY_DONE');
    }
  `;

  const result = await new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
      cwd: path.resolve(__dirname, '..'),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let exited = false;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => {
      stdout += c;
    });
    child.stderr.on('data', (c) => {
      stderr += c;
    });
    const timer = setTimeout(() => {
      if (!exited) {
        try {
          child.kill('SIGKILL');
        } catch {}
        resolve({ exited: false, code: null, stdout, stderr });
      }
    }, 20000);
    child.once('exit', (code) => {
      exited = true;
      clearTimeout(timer);
      resolve({ exited: true, code, stdout, stderr });
    });
  });

  assert.equal(result.exited, true, `Process hung instead of exiting cleanly. stdout=${result.stdout} stderr=${result.stderr}`);
  assert.equal(result.code, 0, `Non-zero exit ${result.code}. stdout=${result.stdout} stderr=${result.stderr}`);
  assert.match(result.stdout, /OPEN_ERR=Timed out waiting for/);
  assert.match(result.stdout, /FINALLY_DONE/);
});

test('R4 Bug #1: workspacePath case-insensitivity on win32 (list, reinstall, legacy lookup, remove) while preserving POSIX case-sensitivity', async () => {
  await withIsolatedSandbox('agy-t5-r4-bug1-', async ({ sandbox, pluginsDir, builtinDir, dataDir, configPath }) => {
    // 1. Cross-platform helper contracts: win32 is case-insensitive on workspacePath; POSIX is case-sensitive
    const sampleWsMixed = path.join(sandbox, 'WsCase');
    const sampleWsLower = sampleWsMixed.toLowerCase();
    const sampleWsUpper = sampleWsMixed.toUpperCase();
    const sampleKeyMixed = `workspace:${sampleWsMixed}:ws-helper`;
    const sampleEntries = {
      [sampleKeyMixed]: { dir: 'ws-helper', rawSource: '/src/ws-helper', workspacePath: sampleWsMixed },
    };

    const winExact = findRegistryEntry(sampleEntries, 'workspace', 'ws-helper', sampleWsMixed, { platform: 'win32' });
    assert.equal(winExact.key, sampleKeyMixed);
    assert.equal(winExact.entry?.rawSource, '/src/ws-helper');

    const winLower = findRegistryEntry(sampleEntries, 'workspace', 'ws-helper', sampleWsLower, { platform: 'win32' });
    assert.equal(winLower.key, sampleKeyMixed);
    assert.equal(winLower.entry?.rawSource, '/src/ws-helper');

    const winUpper = findRegistryEntry(sampleEntries, 'workspace', 'ws-helper', sampleWsUpper, { platform: 'win32' });
    assert.equal(winUpper.key, sampleKeyMixed);
    assert.equal(winUpper.entry?.rawSource, '/src/ws-helper');

    // POSIX (linux / darwin) must remain strictly case-sensitive
    for (const posixPlatform of ['linux', 'darwin']) {
      const posixExact = findRegistryEntry(sampleEntries, 'workspace', 'ws-helper', sampleWsMixed, {
        platform: posixPlatform,
      });
      assert.equal(posixExact.entry?.rawSource, '/src/ws-helper');

      const posixMismatch = findRegistryEntry(sampleEntries, 'workspace', 'ws-helper', sampleWsLower, {
        platform: posixPlatform,
      });
      assert.equal(posixMismatch.entry, null);
    }

    // InstallRegistry deduplication/cleanup on win32 vs isolation on POSIX
    const regWin = new InstallRegistry(path.join(sandbox, 'reg-win'), { platform: 'win32' });
    await regWin.record(sampleKeyMixed, { dir: 'ws-helper', rawSource: '/src/v1' });
    await regWin.record(`workspace:${sampleWsLower}:ws-helper`, { dir: 'ws-helper', rawSource: '/src/v2' });
    const winEntriesAfterRecord = await regWin.readAll();
    assert.deepEqual(Object.keys(winEntriesAfterRecord), [`workspace:${sampleWsLower}:ws-helper`]);
    await regWin.remove(`workspace:${sampleWsUpper}:ws-helper`);
    assert.deepEqual(await regWin.readAll(), {});

    const regPosix = new InstallRegistry(path.join(sandbox, 'reg-posix'), { platform: 'linux' });
    await regPosix.record(sampleKeyMixed, { dir: 'ws-helper', rawSource: '/src/v1' });
    await regPosix.record(`workspace:${sampleWsLower}:ws-helper`, { dir: 'ws-helper', rawSource: '/src/v2' });
    assert.equal(Object.keys(await regPosix.readAll()).length, 2);
    await regPosix.remove(`workspace:${sampleWsLower}:ws-helper`);
    assert.deepEqual(Object.keys(await regPosix.readAll()), [sampleKeyMixed]);

    // 2. End-to-end filesystem + MCP app_reinstall_plugin + legacy registry + uninstall test
    const wsMixed = path.join(sandbox, 'WsCase');
    const wsLower = wsMixed.toLowerCase();
    const srcDir = path.join(sandbox, 'ws-case-src');
    await fs.mkdir(wsMixed, { recursive: true });
    await fs.mkdir(srcDir, { recursive: true });
    await fs.writeFile(
      path.join(srcDir, 'plugin.json'),
      JSON.stringify({ name: 'ws-case-plugin', displayName: 'WS Case Plugin', version: '1.0.0' }),
      'utf8',
    );
    await fs.writeFile(path.join(srcDir, 'marker.txt'), 'v1', 'utf8');

    const reg = new InstallRegistry(dataDir);
    const installRes = await installPlugin({
      source: srcDir,
      scope: 'workspace',
      workspacePath: wsMixed,
      installRegistry: reg,
    });
    assert.equal(installRes.ok, true);

    if (process.platform === 'win32') {
      assert.notEqual(wsMixed, wsLower);

      // Listing with different casing must still resolve installMeta and set canReinstall: true
      const invLower = await listInstalledPlugins({ registry: reg, workspacePath: wsLower });
      const listed = invLower.plugins.find((p) => p.dir === 'ws-case-plugin' && p.scope === 'workspace');
      assert.ok(listed);
      assert.ok(listed.installMeta !== null);
      assert.equal(listed.canReinstall, true);
      assert.equal(listed.version, '1.0.0');

      // Update source to v2.0.0 and invoke app_reinstall_plugin via MCP server using different casing
      await fs.writeFile(
        path.join(srcDir, 'plugin.json'),
        JSON.stringify({ name: 'ws-case-plugin', displayName: 'WS Case Plugin', version: '2.0.0' }),
        'utf8',
      );
      await fs.writeFile(path.join(srcDir, 'marker.txt'), 'v2', 'utf8');

      const mcp = spawnMcpClient({
        dataDir,
        env: {
          ...process.env,
          ANTIGRAVITY_PLUGINS_DIR: pluginsDir,
          ANTIGRAVITY_BUILTIN_PLUGINS_DIR: builtinDir,
          ANTIGRAVITY_CONFIG_PATH: configPath,
        },
      });
      try {
        await mcp.initialize();
        const reinstallRes = await mcp.callTool('app_reinstall_plugin', {
          dir: 'ws-case-plugin',
          scope: 'workspace',
          workspacePath: wsLower,
        });
        assert.equal(reinstallRes.structuredContent.ok, true);
        assert.equal(reinstallRes.structuredContent.install.plugin.version, '2.0.0');
        const updatedItem = reinstallRes.structuredContent.inventory.plugins.find(
          (p) => p.dir === 'ws-case-plugin' && p.scope === 'workspace',
        );
        assert.ok(updatedItem);
        assert.equal(updatedItem.version, '2.0.0');
        assert.equal(updatedItem.canReinstall, true);
        assert.ok(updatedItem.installMeta !== null);
        assert.equal(
          await fs.readFile(path.join(wsMixed, '.agents', 'plugins', 'ws-case-plugin', 'marker.txt'), 'utf8'),
          'v2',
        );
      } finally {
        await mcp.close();
      }

      // Registry should have only one entry for ws-case-plugin (no stale casing duplicate)
      const entriesAfterReinstall = await reg.readAll();
      const wsKeys = Object.keys(entriesAfterReinstall).filter((k) => k.endsWith(':ws-case-plugin'));
      assert.equal(wsKeys.length, 1);

      // Backward-compatible lookup of a pre-existing legacy mixed-case key in install-registry.json
      const legacySrc = path.join(sandbox, 'legacy-ws-src');
      await fs.mkdir(legacySrc, { recursive: true });
      await fs.writeFile(
        path.join(legacySrc, 'plugin.json'),
        JSON.stringify({ name: 'legacy-ws', version: '1.0.0' }),
        'utf8',
      );
      const legacyDest = path.join(wsMixed, '.agents', 'plugins', 'legacy-ws');
      await fs.mkdir(legacyDest, { recursive: true });
      await fs.writeFile(
        path.join(legacyDest, 'plugin.json'),
        JSON.stringify({ name: 'legacy-ws', version: '1.0.0' }),
        'utf8',
      );
      const legacyRaw = JSON.parse(await fs.readFile(reg.filePath, 'utf8'));
      const legacyKey = `workspace:${wsMixed}:legacy-ws`;
      legacyRaw.entries[legacyKey] = {
        dir: 'legacy-ws',
        rawSource: legacySrc,
        sourceType: 'local',
        scope: 'workspace',
        workspacePath: wsMixed,
      };
      await fs.writeFile(reg.filePath, JSON.stringify(legacyRaw, null, 2), 'utf8');

      const legacyInv = await listInstalledPlugins({ registry: reg, workspacePath: wsLower });
      const legacyListed = legacyInv.plugins.find((p) => p.dir === 'legacy-ws' && p.scope === 'workspace');
      assert.ok(legacyListed);
      assert.ok(legacyListed.installMeta !== null);
      assert.equal(legacyListed.canReinstall, true);

      // Uninstalling with opposite casing must remove both the plugin dir and the legacy registry key
      await uninstallPlugin({
        dir: 'legacy-ws',
        scope: 'workspace',
        workspacePath: wsLower,
        registry: reg,
      });
      await uninstallPlugin({
        dir: 'ws-case-plugin',
        scope: 'workspace',
        workspacePath: wsMixed,
        registry: reg,
      });
      const entriesAfterUninstall = await reg.readAll();
      assert.equal(Object.hasOwn(entriesAfterUninstall, legacyKey), false);
      assert.equal(
        Object.keys(entriesAfterUninstall).some(
          (k) => k.endsWith(':ws-case-plugin') || k.endsWith(':legacy-ws'),
        ),
        false,
      );
    } else {
      // On POSIX, WsCase and wscase are distinct directories and must stay isolated
      await fs.mkdir(path.join(wsLower, '.agents', 'plugins', 'ws-case-plugin'), { recursive: true });
      await fs.writeFile(
        path.join(wsLower, '.agents', 'plugins', 'ws-case-plugin', 'plugin.json'),
        JSON.stringify({ name: 'ws-case-plugin', version: '1.0.0' }),
        'utf8',
      );
      const invPosixLower = await listInstalledPlugins({ registry: reg, workspacePath: wsLower });
      const listedLower = invPosixLower.plugins.find(
        (p) => p.dir === 'ws-case-plugin' && p.scope === 'workspace',
      );
      assert.ok(listedLower);
      assert.equal(listedLower.installMeta, null);
      assert.equal(listedLower.canReinstall, false);
    }
  });
});

test('R5 Windows lock hardening: external backup dir, workspace/unwritable in-place fallback, unchanged native binary skip, lock-aware uninstall, and install-local hot-update', async () => {
  await withIsolatedSandbox('agy-r5-lock-', async ({ sandbox, pluginsDir, configPath }) => {
    // 1. Atomic backup path lives outside pluginsDir (.agy-plugin-backups) and is cleaned up
    const srcV1 = path.join(sandbox, 'ext-bk-v1');
    const srcV2 = path.join(sandbox, 'ext-bk-v2');
    await fs.mkdir(srcV1, { recursive: true });
    await fs.mkdir(srcV2, { recursive: true });
    await fs.writeFile(path.join(srcV1, 'plugin.json'), JSON.stringify({ name: 'ext-bk', version: '1.0.0' }));
    await fs.writeFile(path.join(srcV2, 'plugin.json'), JSON.stringify({ name: 'ext-bk', version: '2.0.0' }));
    await fs.writeFile(configPath, JSON.stringify({ plugins: { 'ext-bk': { enabled: true } } }), 'utf8');

    await installPlugin({ source: srcV1, scope: 'global' });

    let observedBackupPath = '';
    const updBk = await installPlugin({
      source: srcV2,
      scope: 'global',
      overwrite: true,
      disableSettleMs: 0,
      moveExistingToBackup: async (dest, backup) => {
        observedBackupPath = backup;
        await fs.rename(dest, backup);
      },
    });
    assert.equal(updBk.ok, true);
    assert.equal(updBk.plugin.version, '2.0.0');
    assert.ok(observedBackupPath, 'Expected backupPath to be passed');
    assert.equal(
      path.resolve(path.dirname(observedBackupPath)),
      path.resolve(path.dirname(pluginsDir), '.agy-plugin-backups'),
      'Backup should be placed outside pluginsDir so Antigravity watcher ignores it',
    );
    await assert.rejects(
      () => fs.stat(path.join(path.dirname(pluginsDir), '.agy-plugin-backups')),
      { code: 'ENOENT' },
    );

    // 2. Workspace plugin under directory lock falls back to in-place sync cleanly (manualActionRequired: true)
    const wsRoot = path.join(sandbox, 'ws-lock');
    const wsV1 = path.join(sandbox, 'ws-src-v1');
    const wsV2 = path.join(sandbox, 'ws-src-v2');
    await fs.mkdir(path.join(wsV1, 'lib'), { recursive: true });
    await fs.mkdir(path.join(wsV2, 'lib'), { recursive: true });
    await fs.writeFile(path.join(wsV1, 'plugin.json'), JSON.stringify({ name: 'ws-locked', version: '1.0.0' }));
    await fs.writeFile(path.join(wsV1, 'lib', 'mod.mjs'), 'export const v = 1;\n');
    await fs.writeFile(path.join(wsV2, 'plugin.json'), JSON.stringify({ name: 'ws-locked', version: '2.0.0' }));
    await fs.writeFile(path.join(wsV2, 'lib', 'mod.mjs'), 'export const v = 2;\n');

    await installPlugin({ source: wsV1, scope: 'workspace', workspacePath: wsRoot });
    const wsUpd = await installPlugin({
      source: wsV2,
      scope: 'workspace',
      workspacePath: wsRoot,
      overwrite: true,
      removeRetries: 1,
      removeRetryDelayMs: 10,
      moveExistingToBackup: async () => {
        const e = new Error('EPERM: simulated directory watcher lock');
        e.code = 'EPERM';
        throw e;
      },
    });
    assert.equal(wsUpd.ok, true);
    assert.equal(wsUpd.replacementMode, 'in-place');
    assert.equal(wsUpd.plugin.version, '2.0.0');
    assert.equal(wsUpd.hotReload.reason, 'workspace-scope');
    assert.equal(wsUpd.hotReload.manualActionRequired, true);
    assert.equal(wsUpd.hotReload.fallbackUsed, true);
    assert.equal(
      await fs.readFile(path.join(wsRoot, '.agents', 'plugins', 'ws-locked', 'lib', 'mod.mjs'), 'utf8'),
      'export const v = 2;\n',
    );

    // 3. Windows-specific real lock checks: unchanged locked .node binary skip vs modified locked .node rollback,
    //    lock-aware uninstallPlugin, and install-local.mjs hot-update under active cwd lock
    if (process.platform === 'win32') {
      const binV1 = path.join(sandbox, 'bin-v1');
      const binV2Same = path.join(sandbox, 'bin-v2-same');
      const binV3Diff = path.join(sandbox, 'bin-v3-diff');
      await fs.mkdir(path.join(binV1, 'native'), { recursive: true });
      await fs.mkdir(path.join(binV2Same, 'native'), { recursive: true });
      await fs.mkdir(path.join(binV3Diff, 'native'), { recursive: true });
      await fs.writeFile(path.join(binV1, 'plugin.json'), JSON.stringify({ name: 'native-bin', version: '1.0.0' }));
      await fs.writeFile(path.join(binV1, 'native', 'addon.node'), Buffer.from('NATIVE-BINARY-V1'));
      await fs.writeFile(path.join(binV2Same, 'plugin.json'), JSON.stringify({ name: 'native-bin', version: '2.0.0' }));
      await fs.writeFile(path.join(binV2Same, 'native', 'addon.node'), Buffer.from('NATIVE-BINARY-V1'));
      await fs.writeFile(path.join(binV3Diff, 'plugin.json'), JSON.stringify({ name: 'native-bin', version: '3.0.0' }));
      await fs.writeFile(path.join(binV3Diff, 'native', 'addon.node'), Buffer.from('NATIVE-BINARY-V3-CHANGED'));
      await fs.writeFile(configPath, JSON.stringify({ plugins: { 'native-bin': { enabled: true } } }), 'utf8');

      await installPlugin({ source: binV1, scope: 'global' });
      const lockedAddon = path.join(pluginsDir, 'native-bin', 'native', 'addon.node');

      const binLocker = spawn(
        resolvePowerShellBin(),
        [
          '-NoProfile',
          '-Command',
          `$fs = [System.IO.File]::Open($env:LOCK_TARGET, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::Read); [Console]::Out.WriteLine('LOCKED'); [Console]::Out.Flush(); [Console]::In.ReadLine() | Out-Null; $fs.Dispose()`,
        ],
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, LOCK_TARGET: lockedAddon },
          windowsHide: true,
        },
      );
      try {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Timed out waiting for addon lock')), 8000);
          let out = '';
          binLocker.stdout.setEncoding('utf8');
          binLocker.stdout.on('data', (chunk) => {
            out += chunk;
            if (out.includes('LOCKED')) {
              clearTimeout(timer);
              resolve();
            }
          });
          binLocker.once('exit', (code) => {
            clearTimeout(timer);
            reject(new Error(`addon locker exited early (${code})`));
          });
        });

        // 3a. Same bytes on locked .node binary -> skipped cleanly, update succeeds!
        const sameUpd = await installPlugin({
          source: binV2Same,
          scope: 'global',
          overwrite: true,
          disableSettleMs: 0,
          removeRetries: 1,
          removeRetryDelayMs: 10,
        });
        assert.equal(sameUpd.ok, true);
        assert.equal(sameUpd.replacementMode, 'in-place');
        assert.equal(sameUpd.plugin.version, '2.0.0');

        // 3b. Different bytes on locked .node binary -> fails loudly & rolls back!
        await assert.rejects(
          () =>
            installPlugin({
              source: binV3Diff,
              scope: 'global',
              overwrite: true,
              disableSettleMs: 0,
              removeRetries: 1,
              removeRetryDelayMs: 10,
            }),
          (err) => err?.locked === true && err?.hotReload?.reason === 'locked-after-disable',
        );
        const rolledManifest = JSON.parse(
          await fs.readFile(path.join(pluginsDir, 'native-bin', 'plugin.json'), 'utf8'),
        );
        assert.equal(rolledManifest.version, '2.0.0');
      } finally {
        await new Promise((resolve) => {
          const t = setTimeout(() => {
            binLocker.kill();
            resolve();
          }, 2000);
          binLocker.once('exit', () => {
            clearTimeout(t);
            resolve();
          });
          try {
            binLocker.stdin.write('\n');
            binLocker.stdin.end();
          } catch {
            binLocker.kill();
          }
        });
      }

      // 4. uninstallPlugin lazily disables locked global plugin on Windows when process exits on enabled=false
      const unDir = path.join(pluginsDir, 'uninstall-locked');
      await fs.mkdir(unDir, { recursive: true });
      await fs.writeFile(
        path.join(unDir, 'plugin.json'),
        JSON.stringify({ name: 'uninstall-locked', version: '1.0.0' }),
      );
      await fs.writeFile(
        configPath,
        JSON.stringify({ plugins: { 'uninstall-locked': { enabled: true } } }, null, 2),
        'utf8',
      );
      const unWatcherScript = `
        const fs = require('node:fs');
        const cfg = process.env.CFG;
        console.log('READY');
        const iv = setInterval(() => {
          try {
            const j = JSON.parse(fs.readFileSync(cfg, 'utf8'));
            if (j?.plugins?.['uninstall-locked']?.enabled === false) {
              clearInterval(iv);
              process.chdir(require('node:os').tmpdir());
              process.exit(0);
            }
          } catch {}
        }, 25);
      `;
      const unChild = spawn(process.execPath, ['-e', unWatcherScript], {
        cwd: unDir,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, CFG: configPath },
      });
      try {
        await new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('unChild ready timeout')), 5000);
          unChild.stdout.on('data', (d) => {
            if (String(d).includes('READY')) {
              clearTimeout(t);
              resolve();
            }
          });
        });
        const unRes = await uninstallPlugin({
          dir: 'uninstall-locked',
          scope: 'global',
          disableSettleMs: 120,
        });
        assert.equal(unRes.ok, true);
        await assert.rejects(() => fs.stat(unDir), { code: 'ENOENT' });
        const cfgRestored = JSON.parse(await fs.readFile(configPath, 'utf8'));
        assert.equal(cfgRestored.plugins['uninstall-locked']?.enabled, true);
      } finally {
        try {
          unChild.kill();
        } catch {}
      }

      // 5. scripts/install-local.mjs hot-updates plugin-installer even while cwd is locked inside targetDir
      const repoRoot = path.resolve(__dirname, '..');
      const localTarget = path.join(pluginsDir, 'plugin-installer');
      await fs.mkdir(localTarget, { recursive: true });
      await fs.writeFile(
        path.join(localTarget, 'plugin.json'),
        JSON.stringify({ name: 'plugin-installer', version: '0.0.1' }),
      );
      await fs.writeFile(
        configPath,
        JSON.stringify({ plugins: { 'plugin-installer': { enabled: true } } }, null, 2),
        'utf8',
      );
      const localCwdLocker = spawn(process.execPath, ['-e', 'console.log("READY"); process.stdin.resume();'], {
        cwd: localTarget,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      try {
        await new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('localCwdLocker ready timeout')), 5000);
          localCwdLocker.stdout.on('data', (d) => {
            if (String(d).includes('READY')) {
              clearTimeout(t);
              resolve();
            }
          });
        });
        const scriptRes = await new Promise((resolve, reject) => {
          const child = spawn(process.execPath, [path.join(repoRoot, 'scripts', 'install-local.mjs')], {
            cwd: repoRoot,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: {
              ...process.env,
              ANTIGRAVITY_PLUGINS_DIR: pluginsDir,
              ANTIGRAVITY_CONFIG_PATH: configPath,
            },
          });
          let stdout = '';
          let stderr = '';
          child.stdout.on('data', (c) => {
            stdout += String(c);
          });
          child.stderr.on('data', (c) => {
            stderr += String(c);
          });
          child.once('error', reject);
          child.once('exit', (code) => resolve({ code, stdout, stderr }));
        });
        assert.equal(scriptRes.code, 0, `install-local.mjs failed: ${scriptRes.stderr}\n${scriptRes.stdout}`);
        assert.match(scriptRes.stdout, /config-toggle\+in-place-sync/);
        const deployedHotReload = await fs.stat(path.join(localTarget, 'server', 'hot-reload.mjs'));
        assert.equal(deployedHotReload.isFile(), true);
        const cfgFinal = JSON.parse(await fs.readFile(configPath, 'utf8'));
        assert.equal(cfgFinal.plugins['plugin-installer']?.enabled, true);
      } finally {
        localCwdLocker.kill();
      }
    }
  });
});
