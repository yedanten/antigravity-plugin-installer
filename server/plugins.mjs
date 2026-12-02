import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseJsonc, validatePluginDir } from './validator.mjs';

const MAX_LOGO_BYTES = 256 * 1024;
const RENAME_RETRY_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const RETRYABLE_UNINSTALL_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);
const targetLocks = new Map();
const registryLocks = new Map();

function enqueueKeyedLock(lockMap, rawKey, fn) {
  const key = process.platform === 'win32' ? String(rawKey).toLowerCase() : String(rawKey);
  const prev = lockMap.get(key) || Promise.resolve();
  const current = prev.catch(() => {}).then(() => fn());
  lockMap.set(key, current);
  return current.finally(() => {
    if (lockMap.get(key) === current) {
      lockMap.delete(key);
    }
  });
}

export function withTargetLock({ scope = 'global', dirName = '', workspacePath = '' } = {}, fn) {
  const rootDir =
    scope === 'workspace'
      ? getWorkspacePluginsDir(workspacePath) || ''
      : scope === 'builtin'
        ? getBuiltinPluginsDir()
        : getGlobalPluginsDir();
  return enqueueKeyedLock(targetLocks, `${scope}:${rootDir}:${dirName}`, fn);
}
const MIME_BY_EXT = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function renameWithRetry(
  fromPath,
  toPath,
  { retries = 4, delayMs = 80, minDelayMs = null, maxDelayMs = null, jitterMs = 0 } = {},
) {
  const maxAttempts = Math.max(1, Number(retries) + 1);
  const hasRange =
    minDelayMs !== null &&
    minDelayMs !== undefined &&
    maxDelayMs !== null &&
    maxDelayMs !== undefined;
  const baseMin = hasRange
    ? Math.max(0, Number(minDelayMs) || 0)
    : Math.max(0, Number(delayMs) || 0);
  const baseMax = hasRange
    ? Math.max(baseMin, Number(maxDelayMs) || baseMin)
    : baseMin + Math.max(0, Number(jitterMs) || 0);

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await fs.rename(fromPath, toPath);
      return;
    } catch (err) {
      const code = err && typeof err === 'object' ? err.code : '';
      if (RENAME_RETRY_CODES.has(code) && attempt < maxAttempts) {
        const waitMs =
          baseMax > baseMin
            ? baseMin + Math.floor(Math.random() * (baseMax - baseMin + 1))
            : baseMin;
        if (waitMs > 0) await sleep(waitMs);
        continue;
      }
      throw err;
    }
  }
}

export function getGlobalPluginsDir() {
  if (process.env.ANTIGRAVITY_PLUGINS_DIR) {
    return path.resolve(process.env.ANTIGRAVITY_PLUGINS_DIR);
  }
  return path.join(os.homedir(), '.gemini', 'config', 'plugins');
}

export function getBuiltinPluginsDir() {
  if (process.env.ANTIGRAVITY_BUILTIN_PLUGINS_DIR) {
    return path.resolve(process.env.ANTIGRAVITY_BUILTIN_PLUGINS_DIR);
  }
  if (process.env.ANTIGRAVITY_APP_DATA_DIR) {
    return path.join(path.resolve(process.env.ANTIGRAVITY_APP_DATA_DIR), 'builtin', 'plugins');
  }
  return path.join(os.homedir(), '.gemini', 'antigravity', 'builtin', 'plugins');
}

export function getWorkspacePluginsDir(workspacePath) {
  if (!workspacePath || !String(workspacePath).trim()) return null;
  const resolved = expandHomePath(String(workspacePath).trim());
  return path.join(resolved, '.agents', 'plugins');
}

export function expandHomePath(rawPath) {
  let cleaned = String(rawPath || '').trim();
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  if (cleaned === '~') return path.resolve(os.homedir());
  if (cleaned.startsWith('~/') || cleaned.startsWith('~\\')) {
    return path.resolve(os.homedir(), cleaned.slice(2).replace(/^[/\\]+/, ''));
  }
  return path.resolve(cleaned);
}

async function isExecutableFile(candidate) {
  try {
    const st = await fs.stat(candidate);
    if (!st.isFile()) return false;
    if (process.platform !== 'win32') {
      await fs.access(candidate, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export async function resolveAgyPath() {
  const pathEnv = process.env.PATH || '';
  const pathDirs = pathEnv
    .split(path.delimiter)
    .map((dir) => dir.trim())
    .filter(Boolean);

  const binNames = process.platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy'] : ['agy'];

  for (const dir of pathDirs) {
    for (const binName of binNames) {
      const candidate = path.join(dir, binName);
      if (await isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }

  const fallbackBin = process.platform === 'win32' ? 'agy.exe' : 'agy';
  const homeCandidate = path.join(os.homedir(), '.gemini', 'bin', fallbackBin);
  if (await isExecutableFile(homeCandidate)) {
    return homeCandidate;
  }

  return null;
}

export function getConfigPath() {
  if (process.env.ANTIGRAVITY_CONFIG_PATH) {
    return path.resolve(process.env.ANTIGRAVITY_CONFIG_PATH);
  }
  return path.join(os.homedir(), '.gemini', 'config', 'config.json');
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

async function findNearestExistingAncestor(dirPath) {
  let current = path.resolve(dirPath);
  while (true) {
    try {
      await fs.stat(current);
      return current;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  }
}

function isTransientReadCode(code) {
  if (code === 'EBUSY') return true;
  if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) return true;
  return false;
}

async function readConfigWithRetry(
  resolvedPath,
  { retries = 10, minDelayMs = 20, maxDelayMs = 55, withStat = false } = {},
) {
  const maxAttempts = Math.max(1, Number(retries) + 1);
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const st = withStat ? await fs.stat(resolvedPath) : null;
      const raw = await fs.readFile(resolvedPath, 'utf8');
      return { st, raw };
    } catch (err) {
      const code = err && typeof err === 'object' ? err.code : '';
      if (isTransientReadCode(code) && attempt < maxAttempts) {
        const waitMs =
          maxDelayMs > minDelayMs
            ? minDelayMs + Math.floor(Math.random() * (maxDelayMs - minDelayMs + 1))
            : minDelayMs;
        if (waitMs > 0) await sleep(waitMs);
        continue;
      }
      throw err;
    }
  }
  return { st: null, raw: '' };
}

export async function inspectAntigravityConfig(configPath = getConfigPath()) {
  const resolvedPath = path.resolve(configPath);
  let st;
  let raw;
  try {
    ({ st, raw } = await readConfigWithRetry(resolvedPath, { withStat: true }));
  } catch (err) {
    const code = err && typeof err === 'object' ? err.code : '';
    if (code === 'ENOENT') {
      const ancestor = await findNearestExistingAncestor(path.dirname(resolvedPath));
      let writable = false;
      let errorCode = null;
      let errorMessage = '';
      if (ancestor) {
        try {
          await fs.access(ancestor, fsConstants.W_OK);
          writable = true;
        } catch (accErr) {
          errorCode = 'CONFIG_UNWRITABLE';
          errorMessage = accErr instanceof Error ? accErr.message : String(accErr);
        }
      } else {
        errorCode = 'CONFIG_UNWRITABLE';
        errorMessage = `No writable ancestor directory for ${resolvedPath}`;
      }
      return {
        configPath: resolvedPath,
        exists: false,
        valid: true,
        writable,
        raw: null,
        config: {},
        mode: 0o600,
        errorCode,
        errorMessage,
      };
    }

    return {
      configPath: resolvedPath,
      exists: true,
      valid: false,
      writable: false,
      raw: null,
      config: null,
      mode: 0o600,
      errorCode: 'CONFIG_UNWRITABLE',
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }

  const mode = st && typeof st.mode === 'number' && (st.mode & 0o777) ? st.mode & 0o777 : 0o600;
  let parsed;
  if (!raw.trim()) {
    parsed = {};
  } else {
    try {
      parsed = parseJsonc(raw);
    } catch (err) {
      return {
        configPath: resolvedPath,
        exists: true,
        valid: false,
        writable: false,
        raw,
        config: null,
        mode,
        errorCode: 'CONFIG_CORRUPT',
        errorMessage: `Invalid JSON in ${resolvedPath}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  if (!isPlainObject(parsed)) {
    return {
      configPath: resolvedPath,
      exists: true,
      valid: false,
      writable: false,
      raw,
      config: null,
      mode,
      errorCode: 'CONFIG_CORRUPT',
      errorMessage: `Invalid Antigravity config at ${resolvedPath}: expected a JSON object.`,
    };
  }

  if (Object.hasOwn(parsed, 'plugins') && parsed.plugins !== undefined && !isPlainObject(parsed.plugins)) {
    return {
      configPath: resolvedPath,
      exists: true,
      valid: false,
      writable: false,
      raw,
      config: null,
      mode,
      errorCode: 'CONFIG_CORRUPT',
      errorMessage: `Invalid Antigravity config at ${resolvedPath}: "plugins" must be a JSON object.`,
    };
  }

  let writable = false;
  let errorCode = null;
  let errorMessage = '';
  try {
    await fs.access(resolvedPath, fsConstants.W_OK);
    writable = true;
  } catch (err) {
    writable = false;
    errorCode = 'CONFIG_UNWRITABLE';
    errorMessage = err instanceof Error ? err.message : String(err);
  }

  return {
    configPath: resolvedPath,
    exists: true,
    valid: true,
    writable,
    raw,
    config: parsed,
    mode,
    errorCode,
    errorMessage,
  };
}

export async function readAntigravityConfig() {
  const configPath = getConfigPath();
  let raw;
  try {
    ({ raw } = await readConfigWithRetry(path.resolve(configPath), { withStat: false }));
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return {};
    }
    throw err;
  }

  if (!raw.trim()) {
    return {};
  }

  const parsed = parseJsonc(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid Antigravity config at ${configPath}: expected a JSON object.`);
  }
  return parsed;
}

/**
 * Inspect ~/.gemini/config/config.json to read plugin enablement overrides.
 */
export async function readEnabledOverrides() {
  try {
    const json = await readAntigravityConfig();
    if (json && typeof json.plugins === 'object' && json.plugins !== null && !Array.isArray(json.plugins)) {
      return json.plugins;
    }
  } catch {
    // Missing or unreadable config.json falls back to manifest defaults
  }
  return {};
}

export async function isSamePath(a, b) {
  if (!a || !b) return false;
  const resolveReal = async (targetPath) => {
    const resolved = path.resolve(targetPath);
    try {
      return await fs.realpath(resolved);
    } catch {
      return resolved;
    }
  };
  const [realA, realB] = await Promise.all([resolveReal(a), resolveReal(b)]);
  if (process.platform === 'win32') {
    return realA.toLowerCase() === realB.toLowerCase();
  }
  return realA === realB;
}

export function validatePluginDirName(dirName) {
  if (
    !dirName ||
    typeof dirName !== 'string' ||
    dirName.trim() !== dirName ||
    dirName === '.' ||
    dirName === '..' ||
    dirName.includes('/') ||
    dirName.includes('\\') ||
    /[\u0000-\u001f\u007f]/.test(dirName) ||
    dirName === '__proto__' ||
    dirName === 'constructor' ||
    dirName === 'prototype'
  ) {
    const err = new Error(`Invalid plugin directory name: "${String(dirName)}"`);
    err.code = 'INVALID_PLUGIN_DIR';
    throw err;
  }
}

export class InstallRegistry {
  constructor(dataDir, { platform = process.platform } = {}) {
    this.dataDir = dataDir ? path.resolve(dataDir) : path.join(os.homedir(), '.gemini', 'antigravity', 'plugin-installer-data');
    this.filePath = path.join(this.dataDir, 'install-registry.json');
    this.platform = platform;
  }

  async readAll() {
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (
        isPlainObject(parsed) &&
        parsed.entries &&
        typeof parsed.entries === 'object' &&
        !Array.isArray(parsed.entries)
      ) {
        return parsed.entries;
      }
    } catch {
      // File may not exist yet
    }
    return {};
  }

  async record(key, metadata) {
    return enqueueKeyedLock(registryLocks, this.filePath, async () => {
      await fs.mkdir(this.dataDir, { recursive: true });
      const entries = await this.readAll();
      for (const matchedKey of findMatchingWorkspaceRegistryKeys(entries, key, this.platform)) {
        if (matchedKey !== key) {
          delete entries[matchedKey];
        }
      }
      entries[key] = {
        ...metadata,
        updatedAt: new Date().toISOString(),
      };
      const tmpPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(
          tmpPath,
          JSON.stringify({ version: 1, entries }, null, 2),
          'utf8',
        );
        await renameWithRetry(tmpPath, this.filePath);
      } finally {
        await fs.unlink(tmpPath).catch(() => {});
      }
    });
  }

  async remove(key) {
    return enqueueKeyedLock(registryLocks, this.filePath, async () => {
      const entries = await this.readAll();
      const matchedKeys = findMatchingWorkspaceRegistryKeys(entries, key, this.platform);
      if (matchedKeys.length === 0) return;
      for (const matchedKey of matchedKeys) {
        delete entries[matchedKey];
      }
      await fs.mkdir(this.dataDir, { recursive: true });
      const tmpPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(
          tmpPath,
          JSON.stringify({ version: 1, entries }, null, 2),
          'utf8',
        );
        await renameWithRetry(tmpPath, this.filePath);
      } finally {
        await fs.unlink(tmpPath).catch(() => {});
      }
    });
  }
}

export function registryKey(scope, dir, workspacePath) {
  if (scope === 'workspace' && workspacePath) {
    return `workspace:${expandHomePath(workspacePath)}:${dir}`;
  }
  return `global:${dir}`;
}

function findMatchingWorkspaceRegistryKeys(entries, targetKey, platform = process.platform) {
  if (!isPlainObject(entries) || typeof targetKey !== 'string') return [];
  const matches = [];
  if (Object.hasOwn(entries, targetKey)) {
    matches.push(targetKey);
  }
  const prefix = 'workspace:';
  if (platform !== 'win32' || !targetKey.startsWith(prefix)) {
    return matches;
  }
  const lastColon = targetKey.lastIndexOf(':');
  if (lastColon <= prefix.length || lastColon >= targetKey.length - 1) {
    return matches;
  }
  const targetWsLower = targetKey.slice(prefix.length, lastColon).toLowerCase();
  const dirPart = targetKey.slice(lastColon + 1);
  const suffix = `:${dirPart}`;
  for (const candidateKey of Object.keys(entries)) {
    if (candidateKey === targetKey) continue;
    if (!candidateKey.startsWith(prefix) || !candidateKey.endsWith(suffix)) continue;
    if (candidateKey.length <= prefix.length + suffix.length) continue;
    const candidateWs = candidateKey.slice(prefix.length, candidateKey.length - suffix.length);
    if (candidateWs.toLowerCase() === targetWsLower) {
      matches.push(candidateKey);
    }
  }
  return matches;
}

export function findRegistryEntry(entries, scope, dir, workspacePath = '', { platform = process.platform } = {}) {
  if (!isPlainObject(entries) || !dir) {
    return { key: null, entry: null };
  }
  if (scope === 'workspace' && !String(workspacePath || '').trim()) {
    return { key: null, entry: null };
  }
  const exactKey = registryKey(scope, dir, workspacePath);
  if (Object.hasOwn(entries, exactKey)) {
    return { key: exactKey, entry: entries[exactKey] || null };
  }
  if (scope === 'workspace' && workspacePath && platform === 'win32') {
    const matchedKeys = findMatchingWorkspaceRegistryKeys(entries, exactKey, platform);
    if (matchedKeys.length > 0) {
      const matchedKey = matchedKeys[0];
      return { key: matchedKey, entry: entries[matchedKey] || null };
    }
  }
  return { key: exactKey, entry: null };
}

async function readLogoDataUri(pluginDir, logoRelPath) {
  if (!logoRelPath || typeof logoRelPath !== 'string') return null;
  const resolvedBase = path.resolve(pluginDir);
  const resolvedLogo = path.resolve(resolvedBase, logoRelPath);
  if (!resolvedLogo.startsWith(resolvedBase + path.sep)) return null;

  const ext = path.extname(resolvedLogo).toLowerCase();
  const mime = MIME_BY_EXT[ext];
  if (!mime) return null;

  try {
    const stat = await fs.stat(resolvedLogo);
    if (!stat.isFile() || stat.size > MAX_LOGO_BYTES) return null;
    const buf = await fs.readFile(resolvedLogo);
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch {
    return null;
  }
}

async function scanPluginsRoot(rootDir, scope, overrides, registryEntries, workspacePath) {
  const results = [];
  let dirEntries;
  try {
    dirEntries = await fs.readdir(rootDir, { withFileTypes: true });
  } catch {
    return results;
  }

  for (const entry of dirEntries) {
    if (entry.name.startsWith('.')) continue;
    const fullPath = path.join(rootDir, entry.name);

    let lstat;
    let stat;
    try {
      lstat = await fs.lstat(fullPath);
      stat = await fs.stat(fullPath);
    } catch {
      continue;
    }

    if (!stat.isDirectory()) continue;

    const isSymlink = lstat.isSymbolicLink();
    let linkTarget = null;
    if (isSymlink) {
      try {
        linkTarget = await fs.realpath(fullPath);
      } catch {
        linkTarget = null;
      }
    }

    const validation = await validatePluginDir(fullPath, { strict: false });
    const manifest = validation.manifest || {};
    const override = Object.hasOwn(overrides, entry.name) ? overrides[entry.name] : undefined;
    const enabled =
      override && typeof override.enabled === 'boolean'
        ? override.enabled
        : manifest.disabled !== true;

    const { entry: installMeta } = findRegistryEntry(registryEntries, scope, entry.name, workspacePath);
    const logoDataUri = manifest.logo ? await readLogoDataUri(fullPath, manifest.logo) : null;

    const author =
      typeof manifest.author === 'string'
        ? manifest.author
        : manifest.author && typeof manifest.author === 'object'
          ? manifest.author.name || ''
          : '';

    results.push({
      id: `${scope}:${entry.name}`,
      dir: entry.name,
      customizationUri: `customization://${entry.name}`,
      name: manifest.name || entry.name,
      displayName: manifest.displayName || manifest.name || entry.name,
      description: manifest.description || '',
      version: manifest.version || '',
      author,
      homepage: manifest.homepage || '',
      repository:
        typeof manifest.repository === 'string'
          ? manifest.repository
          : manifest.repository?.url || '',
      scope,
      path: fullPath,
      enabled,
      isBuiltin: scope === 'builtin',
      isSymlink,
      linkTarget,
      logoDataUri,
      valid: validation.valid,
      errors: validation.errors,
      warnings: validation.warnings,
      components: validation.components,
      installMeta,
      canUninstall: scope !== 'builtin',
      canReinstall: scope !== 'builtin' && Boolean(installMeta?.rawSource),
    });
  }

  return results;
}

export async function listInstalledPlugins({ registry, workspacePath = '' } = {}) {
  const globalDir = getGlobalPluginsDir();
  const builtinDir = getBuiltinPluginsDir();
  const workspaceDir = getWorkspacePluginsDir(workspacePath);

  const [overrides, registryEntries] = await Promise.all([
    readEnabledOverrides(),
    registry ? registry.readAll() : Promise.resolve({}),
  ]);

  const scans = [
    scanPluginsRoot(globalDir, 'global', overrides, registryEntries, ''),
    scanPluginsRoot(builtinDir, 'builtin', overrides, registryEntries, ''),
  ];
  if (workspaceDir) {
    scans.push(scanPluginsRoot(workspaceDir, 'workspace', {}, registryEntries, workspacePath));
  }

  const [globalPlugins, builtinPlugins, workspacePlugins = []] = await Promise.all(scans);

  const plugins = [...workspacePlugins, ...globalPlugins, ...builtinPlugins].sort((a, b) => {
    if (a.isBuiltin !== b.isBuiltin) return a.isBuiltin ? 1 : -1;
    return a.displayName.localeCompare(b.displayName);
  });

  return {
    plugins,
    paths: {
      globalDir,
      builtinDir,
      workspaceDir,
    },
    counts: {
      total: plugins.length,
      global: globalPlugins.length,
      workspace: workspacePlugins.length,
      builtin: builtinPlugins.length,
    },
  };
}

async function clearReadOnlyTree(targetPath) {
  let st;
  try {
    st = await fs.lstat(targetPath);
  } catch {
    return;
  }
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    await fs.chmod(targetPath, 0o777).catch(() => {});
    const entries = await fs.readdir(targetPath).catch(() => []);
    for (const name of entries) {
      await clearReadOnlyTree(path.join(targetPath, name));
    }
  } else {
    await fs.chmod(targetPath, 0o666).catch(() => {});
  }
}

async function removeTargetForUninstall(targetPath, isSymlink, { retries = 4, delayMs = 80 } = {}) {
  const maxAttempts = Math.max(1, Number(retries) + 1);
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      if (isSymlink) {
        await fs.unlink(targetPath);
      } else {
        await fs.rm(targetPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      }
      return;
    } catch (err) {
      const code = err && typeof err === 'object' ? err.code : '';
      if (code === 'ENOENT') return;
      if (RETRYABLE_UNINSTALL_CODES.has(code) && attempt < maxAttempts) {
        if (!isSymlink && (code === 'EPERM' || code === 'EACCES')) {
          await clearReadOnlyTree(targetPath);
        }
        if (delayMs > 0) await sleep(delayMs);
        continue;
      }
      throw err;
    }
  }
}

export async function uninstallPlugin({
  dir,
  scope = 'global',
  workspacePath = '',
  registry,
  pluginRoot = '',
  disableSettleMs = 600,
}) {
  if (!dir || typeof dir !== 'string' || dir.includes('/') || dir.includes('\\') || dir === '.' || dir === '..') {
    throw new Error('Invalid plugin directory name.');
  }

  if (scope === 'builtin') {
    throw new Error('Built-in plugins cannot be uninstalled.');
  }

  const rootDir =
    scope === 'workspace' ? getWorkspacePluginsDir(workspacePath) : getGlobalPluginsDir();
  if (!rootDir) {
    throw new Error('Workspace path is required to uninstall a workspace plugin.');
  }

  const resolvedRoot = path.resolve(rootDir);
  const targetPath = path.resolve(resolvedRoot, dir);
  if (!targetPath.startsWith(resolvedRoot + path.sep)) {
    throw new Error('Security violation: target path escapes plugins directory.');
  }

  return withTargetLock({ scope, dirName: dir, workspacePath }, async () => {
    let lstat;
    try {
      lstat = await fs.lstat(targetPath);
    } catch {
      throw new Error(`Plugin "${dir}" not found at ${targetPath}.`);
    }

    if (pluginRoot && (await isSamePath(targetPath, pluginRoot))) {
      const selfErr = new Error(
        'Cannot uninstall Plugin Installer from its own panel because doing so would delete its running MCP server and UI.',
      );
      selfErr.code = 'SELF_UNINSTALL_BLOCKED';
      throw selfErr;
    }

    const isSymlink = lstat.isSymbolicLink();
    try {
      await removeTargetForUninstall(targetPath, isSymlink, { retries: 3, delayMs: 80 });
    } catch (firstErr) {
      const firstCode = firstErr && typeof firstErr === 'object' ? firstErr.code : '';
      if (!RETRYABLE_UNINSTALL_CODES.has(firstCode)) {
        throw firstErr;
      }

      // On Windows, a running global plugin can hold directory/file handles.
      // Only touch config.json lazily after initial removal fails due to a lock.
      let hotDisableSession = null;
      if (scope === 'global') {
        const { beginHotReloadUpdate, restoreConfigSnapshot, rollbackHotReloadUpdate } = await import(
          './hot-reload.mjs'
        );
        const overrides = await readEnabledOverrides();
        const override = Object.hasOwn(overrides, dir) ? overrides[dir] : undefined;
        const currentlyEnabled =
          override && typeof override.enabled === 'boolean' ? override.enabled : true;
        if (currentlyEnabled) {
          hotDisableSession = await beginHotReloadUpdate({
            dirName: dir,
            scope: 'global',
            isSelfUpdate: false,
            hotReload: true,
            existingEnabled: true,
            disableSettleMs,
          });
        }
        try {
          await removeTargetForUninstall(targetPath, isSymlink, { retries: 10, delayMs: 150 });
          if (hotDisableSession?.hotDisabled) {
            await restoreConfigSnapshot(hotDisableSession.snapshot, dir, {
              configPath: hotDisableSession.configPath,
            }).catch(() => {});
          }
        } catch (retryErr) {
          const retryCode = retryErr && typeof retryErr === 'object' ? retryErr.code : firstCode;
          const customizationUri = `customization://${dir}`;
          const lockErr = new Error(
            `Failed to uninstall plugin "${dir}" because files are locked (${retryCode}). Disable "${dir}" in Antigravity Customizations (${customizationUri}) or restart Antigravity, then retry: ${
              retryErr instanceof Error ? retryErr.message : String(retryErr)
            }`,
          );
          lockErr.code = retryCode || 'EBUSY';
          lockErr.locked = true;
          lockErr.customizationUri = customizationUri;
          if (hotDisableSession) {
            await rollbackHotReloadUpdate(hotDisableSession, lockErr).catch(() => {});
          }
          throw lockErr;
        }
      } else {
        const lockErr = new Error(
          `Failed to uninstall plugin "${dir}" because files are locked (${firstCode}). Close any process holding the plugin files or restart Antigravity, then retry: ${
            firstErr instanceof Error ? firstErr.message : String(firstErr)
          }`,
        );
        lockErr.code = firstCode || 'EBUSY';
        lockErr.locked = true;
        throw lockErr;
      }
    }

    if (registry) {
      await registry.remove(registryKey(scope, dir, workspacePath));
    }

    return {
      ok: true,
      dir,
      scope,
      removedPath: targetPath,
      wasSymlink: isSymlink,
    };
  });
}
