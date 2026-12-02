import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

let cachedPowerShellBin = null;

/**
 * Prefer PowerShell 7 (`pwsh`) on Windows to avoid Windows PowerShell 5.1
 * startup/stdio hangs, falling back to `powershell.exe` when `pwsh` is absent.
 */
export function resolvePowerShellBin() {
  if (cachedPowerShellBin) return cachedPowerShellBin;
  const probe = spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], {
    stdio: 'ignore',
    windowsHide: true,
    timeout: 5000,
  });
  cachedPowerShellBin = !probe.error && probe.status === 0 ? 'pwsh' : 'powershell.exe';
  return cachedPowerShellBin;
}

function parseJsoncLooseChild(raw) {
  const source = String(raw ?? '').replace(/^\uFEFF/, '');
  let out = '';
  let i = 0;
  let inString = false;
  let escaped = false;

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }

  let cleaned = '';
  inString = false;
  escaped = false;
  for (let j = 0; j < out.length; j += 1) {
    const ch = out[j];
    if (inString) {
      cleaned += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ',') {
      let k = j + 1;
      while (k < out.length && /\s/.test(out[k])) k += 1;
      if (out[k] === '}' || out[k] === ']') continue;
    }
    cleaned += ch;
  }

  return JSON.parse(cleaned);
}

/**
 * Spawn a real child Node process holding `cwd` and an open file descriptor inside `pluginDir`
 * so Windows `fs.rm` / `fs.rename` fails with `EBUSY`.
 *
 * Options:
 * - `releaseOnDisable`: closes fd, leaves `pluginDir`, exits 0 once `plugins[dirName].enabled === false`.
 * - `releaseFileOnlyOnDisable`: closes fd on `enabled === false` while keeping `cwd` inside `pluginDir`
 *   (simulating Windows `ReadDirectoryChangesW` directory watcher handle for `in-place` sync).
 * - `lockConfigOnDisable`: releases plugin lock on `enabled === false`, then marks `configPath` unwritable
 *   to simulate `reenable-failed`.
 */
export async function spawnLockedPluginProcess({
  pluginDir,
  lockFile = 'runtime.lock',
  configPath = '',
  dirName = '',
  releaseOnDisable = true,
  releaseFileOnlyOnDisable = false,
  lockConfigOnDisable = false,
  releaseDelayMs = 150,
  safetyTimeoutMs = 30000,
  onCleanup = null,
} = {}) {
  const lockPath = path.join(pluginDir, lockFile);
  await fs.mkdir(pluginDir, { recursive: true });

  async function restoreConfigPermissions() {
    if (!configPath) return;
    if (process.platform !== 'win32') {
      await fs.chmod(path.dirname(configPath), 0o755).catch(() => {});
    }
    await fs.chmod(configPath, 0o666).catch(() => {});
  }

  if (lockConfigOnDisable && typeof onCleanup === 'function') {
    onCleanup(restoreConfigPermissions);
  }

  const childScript = `
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');

    const lockPath = process.env.E2E_LOCK_PATH;
    const configPath = process.env.E2E_CONFIG_PATH || '';
    const dirName = process.env.E2E_DIR_NAME || '';
    const releaseOnDisable = process.env.E2E_RELEASE_ON_DISABLE === '1';
    const releaseFileOnlyOnDisable = process.env.E2E_RELEASE_FILE_ONLY_ON_DISABLE === '1';
    const lockConfigOnDisable = process.env.E2E_LOCK_CONFIG_ON_DISABLE === '1';
    const releaseDelayMs = Number(process.env.E2E_RELEASE_DELAY_MS || '150');
    const safetyTimeoutMs = Number(process.env.E2E_SAFETY_TIMEOUT_MS || '30000');

    let fd = fs.openSync(lockPath, 'a+');
    fs.writeSync(fd, 'locked\\n');

    const parseJsoncLoose = (${parseJsoncLooseChild.toString()});

    let lastObservedEnabled = undefined;
    let releasing = false;
    let releasedFileOnly = false;

    function handleDisableDetected() {
      if (releaseFileOnlyOnDisable) {
        if (releasedFileOnly) return;
        releasedFileOnly = true;
        setTimeout(() => {
          try {
            if (fd !== null) {
              fs.closeSync(fd);
              fd = null;
            }
          } catch {}
          process.stdout.write('RELEASED_FILE_ONLY_ON_DISABLE\\n');
        }, releaseDelayMs);
        return;
      }

      if (!releaseOnDisable && !lockConfigOnDisable) return;
      if (releasing) return;
      releasing = true;
      setTimeout(() => {
        try {
          if (fd !== null) {
            fs.closeSync(fd);
            fd = null;
          }
        } catch {}
        try {
          process.chdir(os.tmpdir());
        } catch {}
        if (lockConfigOnDisable && configPath) {
          try {
            if (process.platform === 'win32') {
              fs.chmodSync(configPath, 0o444);
            } else {
              fs.chmodSync(configPath, 0o444);
              fs.chmodSync(path.dirname(configPath), 0o555);
            }
            process.stdout.write('CONFIG_LOCKED_ON_DISABLE\\n');
          } catch {}
        }
        process.stdout.write('RELEASED_ON_DISABLE\\n');
        process.exit(0);
      }, releaseDelayMs);
    }

    let pollTimer = null;
    if (configPath && dirName) {
      pollTimer = setInterval(() => {
        try {
          const raw = fs.readFileSync(configPath, 'utf8');
          const parsed = parseJsoncLoose(raw);
          const entry = parsed && parsed.plugins ? parsed.plugins[dirName] : undefined;
          const curEnabled = entry && typeof entry.enabled === 'boolean' ? entry.enabled : undefined;
          if (curEnabled !== lastObservedEnabled) {
            lastObservedEnabled = curEnabled;
            process.stdout.write('CONFIG_EVENT:' + JSON.stringify({ ts: Date.now(), enabled: curEnabled ?? null }) + '\\n');
          }
          if (curEnabled === false && (releaseOnDisable || releaseFileOnlyOnDisable || lockConfigOnDisable)) {
            if (!releaseFileOnlyOnDisable) {
              clearInterval(pollTimer);
            }
            handleDisableDetected();
          }
        } catch {
          // Config may not exist yet or be mid-rename
        }
      }, 15);
    }

    const keepAlive = setInterval(() => {}, 1000);
    const safety = setTimeout(() => {
      clearInterval(keepAlive);
      if (pollTimer) clearInterval(pollTimer);
      try {
        if (fd !== null) fs.closeSync(fd);
      } catch {}
      try {
        process.chdir(os.tmpdir());
      } catch {}
      process.exit(2);
    }, safetyTimeoutMs);
    safety.unref();

    process.on('SIGTERM', () => {
      try { if (fd !== null) fs.closeSync(fd); } catch {}
      try { process.chdir(os.tmpdir()); } catch {}
      process.exit(0);
    });

    process.stdout.write('READY\\n');
  `;

  const child = spawn(process.execPath, ['-e', childScript], {
    cwd: pluginDir,
    env: {
      ...process.env,
      E2E_LOCK_PATH: lockPath,
      E2E_CONFIG_PATH: configPath,
      E2E_DIR_NAME: dirName || path.basename(pluginDir),
      E2E_RELEASE_ON_DISABLE: releaseOnDisable ? '1' : '0',
      E2E_RELEASE_FILE_ONLY_ON_DISABLE: releaseFileOnlyOnDisable ? '1' : '0',
      E2E_LOCK_CONFIG_ON_DISABLE: lockConfigOnDisable ? '1' : '0',
      E2E_RELEASE_DELAY_MS: String(releaseDelayMs),
      E2E_SAFETY_TIMEOUT_MS: String(safetyTimeoutMs),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let stdoutBuf = '';
  let lineRemainder = '';
  let stderrBuf = '';
  let readyResolved = false;
  let releasedByDisable = false;
  let configLockedByDisable = false;
  const observedConfigStates = [];
  let exited = false;
  let exitInfo = null;

  const exitPromise = new Promise((resolve) => {
    child.on('exit', (code, signal) => {
      exited = true;
      exitInfo = { code, signal };
      resolve(exitInfo);
    });
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for lock child READY. Stderr: ${stderrBuf}`));
    }, 8000);

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk;
    });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk;
      lineRemainder += chunk;
      let nlIdx;
      while ((nlIdx = lineRemainder.indexOf('\n')) !== -1) {
        const line = lineRemainder.slice(0, nlIdx).trim();
        lineRemainder = lineRemainder.slice(nlIdx + 1);
        if (line === 'RELEASED_ON_DISABLE' || line === 'RELEASED_FILE_ONLY_ON_DISABLE') {
          releasedByDisable = true;
        } else if (line === 'CONFIG_LOCKED_ON_DISABLE') {
          configLockedByDisable = true;
        } else if (line.startsWith('CONFIG_EVENT:')) {
          try {
            observedConfigStates.push(JSON.parse(line.slice('CONFIG_EVENT:'.length)));
          } catch {
            // Ignore malformed line
          }
        }
      }
      if (!readyResolved && stdoutBuf.includes('READY')) {
        readyResolved = true;
        clearTimeout(timer);
        resolve();
      }
    });

    child.on('exit', (code) => {
      if (!readyResolved) {
        clearTimeout(timer);
        reject(new Error(`Lock child exited early (${code}). Stderr: ${stderrBuf}`));
      }
    });
  });

  async function waitForExit(timeoutMs = 10000) {
    if (exited) return exitInfo;
    return Promise.race([
      exitPromise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`Lock child did not exit within ${timeoutMs}ms`)), timeoutMs),
      ),
    ]);
  }

  async function forceKill() {
    if (exited) return exitInfo;
    try {
      child.kill('SIGKILL');
    } catch {
      // Ignore
    }
    return exitPromise;
  }

  return {
    child,
    pid: child.pid,
    lockPath,
    isAlive: () => !exited,
    wasReleasedByConfigDisable: () => releasedByDisable,
    wasConfigLockedOnDisable: () => configLockedByDisable,
    getObservedConfigStates: () => observedConfigStates.slice(),
    restoreConfigPermissions,
    waitForExit,
    forceKill,
    tmpDirRef: os.tmpdir(),
  };
}
