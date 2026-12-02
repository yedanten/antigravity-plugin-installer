import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  getConfigPath,
  inspectAntigravityConfig,
  renameWithRetry,
  validatePluginDirName,
} from './plugins.mjs';

export const DEFAULT_DISABLE_SETTLE_MS = 600;

const configLocks = new Map();

function withConfigLock(configPath, fn) {
  const resolved = path.resolve(configPath || getConfigPath());
  const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const prev = configLocks.get(key) || Promise.resolve();
  const current = prev.catch(() => {}).then(() => fn());
  configLocks.set(key, current);
  return current.finally(() => {
    if (configLocks.get(key) === current) {
      configLocks.delete(key);
    }
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === 'object') {
    if (Array.isArray(b)) return false;
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (const k of keysA) {
      if (!Object.hasOwn(b, k) || !deepEqual(a[k], b[k])) return false;
    }
    return true;
  }
  return false;
}

function configsMatchOutsidePlugin(currentConfig, originalConfig, dirName) {
  if (!isPlainObject(currentConfig) || !isPlainObject(originalConfig)) return false;

  const curTop = Object.keys(currentConfig).filter((k) => k !== 'plugins').sort();
  const origTop = Object.keys(originalConfig).filter((k) => k !== 'plugins').sort();
  if (!deepEqual(curTop, origTop)) return false;
  for (const key of curTop) {
    if (!deepEqual(currentConfig[key], originalConfig[key])) return false;
  }

  const curPlugins = isPlainObject(currentConfig.plugins) ? currentConfig.plugins : {};
  const origPlugins = isPlainObject(originalConfig.plugins) ? originalConfig.plugins : {};
  const curPluginKeys = Object.keys(curPlugins).filter((k) => k !== dirName).sort();
  const origPluginKeys = Object.keys(origPlugins).filter((k) => k !== dirName).sort();
  if (!deepEqual(curPluginKeys, origPluginKeys)) return false;
  for (const key of curPluginKeys) {
    if (!deepEqual(curPlugins[key], origPlugins[key])) return false;
  }

  return true;
}

function defaultManualHint({ reason, dirName, customizationUri, configPath }) {
  const target = dirName || 'plugin';
  const uriSuffix = customizationUri ? ` (${customizationUri})` : '';
  switch (reason) {
    case 'workspace-scope':
      return `Plugin "${target}" cannot be hot-reloaded automatically because workspace-scoped plugins are not controlled via global config.json. Reload or restart Antigravity to apply the update.`;
    case 'builtin-scope':
      return `Built-in plugin "${target}" cannot be hot-reloaded automatically. Restart Antigravity to apply changes.`;
    case 'self-update-blocked':
      return `Cannot update Plugin Installer from inside its own running MCP server. Run "npm run install:local" or "agy plugin install", or update via Antigravity Customizations${uriSuffix} and restart Antigravity.`;
    case 'config-corrupt':
      return `Antigravity config at ${configPath || 'config.json'} is invalid or corrupt and was left untouched. Fix config.json or manage "${target}" in Customizations${uriSuffix} and restart Antigravity.`;
    case 'config-unwritable':
      return `Antigravity config at ${configPath || 'config.json'} is not writable. Ensure config.json is writable or manage "${target}" in Customizations${uriSuffix} and restart Antigravity.`;
    case 'hot-reload-disabled':
      return `Automatic hot-reload was skipped for "${target}". Toggle "${target}" off and back on in Customizations${uriSuffix} or restart Antigravity.`;
    case 'locked-after-disable':
      return `Files in "${target}" remained locked even after disabling it for hot-reload${uriSuffix}. Close any process holding the plugin files or restart Antigravity, then retry.`;
    case 'reenable-failed':
      return `Plugin "${target}" files were updated, but re-enabling it in config.json failed. Enable "${target}" in Customizations${uriSuffix} or restart Antigravity.`;
    case 'update-failed':
      return `Plugin "${target}" update failed and previous state was restored. Check file permissions or manage "${target}" in Customizations${uriSuffix}, then retry.`;
    case 'invalid-dir-name':
      return `Plugin directory name "${target}" is reserved or invalid for config.json hot-reload. Manage it manually or restart Antigravity.`;
    default:
      return `Manual action required for "${target}"${uriSuffix}. Manage it in Antigravity Customizations or restart Antigravity.`;
  }
}

export function buildHotReloadResult({
  dirName = '',
  supported = false,
  attempted = false,
  succeeded = false,
  reloaded = false,
  fallbackUsed = false,
  manualActionRequired = false,
  method = 'none',
  previousEnabled = null,
  restoredEnabled = null,
  reason = 'ok',
  manualHint,
  customizationUri,
  configPath,
} = {}) {
  const needsManual = Boolean(manualActionRequired);
  const resolvedUri =
    customizationUri !== undefined
      ? customizationUri
      : dirName && needsManual
        ? `customization://${dirName}`
        : undefined;

  const result = {
    supported: Boolean(supported),
    attempted: Boolean(attempted),
    succeeded: Boolean(succeeded),
    reloaded: Boolean(reloaded),
    fallbackUsed: Boolean(fallbackUsed),
    manualActionRequired: needsManual,
    method,
    previousEnabled: previousEnabled === undefined ? null : previousEnabled,
    restoredEnabled: restoredEnabled === undefined ? null : restoredEnabled,
    reason,
  };

  if (manualHint !== undefined) {
    result.manualHint = manualHint;
  } else if (needsManual) {
    result.manualHint = defaultManualHint({
      reason,
      dirName,
      customizationUri: resolvedUri,
      configPath,
    });
  }

  if (resolvedUri) {
    result.customizationUri = resolvedUri;
  }

  return result;
}

export async function inspectConfigSnapshot(configPath = getConfigPath()) {
  return inspectAntigravityConfig(configPath);
}

async function atomicWriteRawConfigUnlocked(
  configPath,
  rawText,
  { mode = 0o600, writeConfig = null, phase = 'write' } = {},
) {
  const resolvedPath = path.resolve(configPath);
  const fileMode = mode && (mode & 0o777) ? mode & 0o777 : 0o600;

  if (typeof writeConfig === 'function') {
    await writeConfig({
      configPath: resolvedPath,
      rawText,
      mode: fileMode,
      phase,
    });
    return;
  }

  const dir = path.dirname(resolvedPath);
  await fs.mkdir(dir, { recursive: true });
  const tempPath = path.join(dir, `.agy-config-${process.pid}-${randomUUID()}.tmp`);

  try {
    await fs.writeFile(tempPath, rawText, {
      encoding: 'utf8',
      mode: fileMode,
      flag: 'wx',
    });
    if (process.platform !== 'win32') {
      await fs.chmod(tempPath, fileMode).catch(() => {});
    }
    await renameWithRetry(tempPath, resolvedPath, {
      retries: 60,
      minDelayMs: 15,
      maxDelayMs: 45,
    });
  } finally {
    await fs.unlink(tempPath).catch(() => {});
  }
}

export async function atomicWriteRawConfig(configPath, rawText, options = {}) {
  return withConfigLock(configPath, () => atomicWriteRawConfigUnlocked(configPath, rawText, options));
}

async function atomicWriteConfigUnlocked(
  configPath,
  configObj,
  { mode = 0o600, writeConfig = null, phase = 'write' } = {},
) {
  const serialized = `${JSON.stringify(configObj, null, 2)}\n`;
  await atomicWriteRawConfigUnlocked(configPath, serialized, { mode, writeConfig, phase });
}

export async function atomicWriteConfig(configPath, configObj, options = {}) {
  return withConfigLock(configPath, () => atomicWriteConfigUnlocked(configPath, configObj, options));
}

async function mutatePluginEnablementUnlocked(
  snapshot,
  dirName,
  nextEnabled,
  { writeConfig = null, phase = nextEnabled ? 'reenable' : 'disable' } = {},
) {
  validatePluginDirName(dirName);
  if (typeof nextEnabled !== 'boolean') {
    throw new Error('nextEnabled must be a boolean.');
  }
  if (!snapshot || !snapshot.valid || !isPlainObject(snapshot.config)) {
    throw new Error('Cannot mutate invalid Antigravity config snapshot.');
  }

  const nextConfig = { ...snapshot.config };
  const nextPlugins = {
    ...(isPlainObject(snapshot.config.plugins) ? snapshot.config.plugins : {}),
  };
  const prevEntry =
    Object.hasOwn(nextPlugins, dirName) && isPlainObject(nextPlugins[dirName])
      ? nextPlugins[dirName]
      : {};

  nextPlugins[dirName] = {
    ...prevEntry,
    enabled: nextEnabled,
  };
  nextConfig.plugins = nextPlugins;

  await atomicWriteConfigUnlocked(snapshot.configPath, nextConfig, {
    mode: snapshot.mode || 0o600,
    writeConfig,
    phase,
  });

  return nextConfig;
}

export async function mutatePluginEnablement(snapshot, dirName, nextEnabled, options = {}) {
  return withConfigLock(snapshot?.configPath || getConfigPath(), () =>
    mutatePluginEnablementUnlocked(snapshot, dirName, nextEnabled, options),
  );
}

async function restoreConfigSnapshotUnlocked(
  snapshot,
  dirName,
  { configPath = snapshot?.configPath || getConfigPath(), writeConfig = null } = {},
) {
  validatePluginDirName(dirName);
  const resolvedPath = path.resolve(configPath);

  if (!snapshot) {
    return { restored: false, method: 'no-snapshot' };
  }

  const hadPreviousEntry =
    isPlainObject(snapshot.config?.plugins) && Object.hasOwn(snapshot.config.plugins, dirName);
  const previousEntry = hadPreviousEntry
    ? structuredClone(snapshot.config.plugins[dirName])
    : undefined;

  const current = await inspectConfigSnapshot(resolvedPath);

  if (!snapshot.exists) {
    if (!current.exists) {
      return { restored: true, method: 'already-absent' };
    }
    if (current.valid && isPlainObject(current.config)) {
      const otherTopKeys = Object.keys(current.config).filter((k) => k !== 'plugins');
      const otherPluginKeys = isPlainObject(current.config.plugins)
        ? Object.keys(current.config.plugins).filter((k) => k !== dirName)
        : [];
      if (otherTopKeys.length === 0 && otherPluginKeys.length === 0 && typeof writeConfig !== 'function') {
        await fs.unlink(resolvedPath);
        return { restored: true, method: 'unlinked' };
      }

      const nextConfig = { ...current.config };
      const nextPlugins = {
        ...(isPlainObject(current.config.plugins) ? current.config.plugins : {}),
      };
      delete nextPlugins[dirName];
      nextConfig.plugins = nextPlugins;
      await atomicWriteConfigUnlocked(resolvedPath, nextConfig, {
        mode: current.mode || 0o600,
        writeConfig,
        phase: 'rollback',
      });
      return { restored: true, method: 'entry-deleted' };
    }
    return { restored: false, method: 'current-invalid' };
  }

  if (
    snapshot.raw !== null &&
    current.exists &&
    current.valid &&
    isPlainObject(current.config) &&
    configsMatchOutsidePlugin(current.config, snapshot.config, dirName)
  ) {
    await atomicWriteRawConfigUnlocked(resolvedPath, snapshot.raw, {
      mode: snapshot.mode || 0o600,
      writeConfig,
      phase: 'rollback',
    });
    return { restored: true, method: 'raw-snapshot' };
  }

  const base =
    current.exists && current.valid && isPlainObject(current.config)
      ? { ...current.config }
      : { ...(isPlainObject(snapshot.config) ? snapshot.config : {}) };
  const nextPlugins = { ...(isPlainObject(base.plugins) ? base.plugins : {}) };
  if (hadPreviousEntry) {
    nextPlugins[dirName] = previousEntry;
  } else {
    delete nextPlugins[dirName];
  }
  base.plugins = nextPlugins;

  await atomicWriteConfigUnlocked(resolvedPath, base, {
    mode: snapshot.mode || 0o600,
    writeConfig,
    phase: 'rollback',
  });
  return { restored: true, method: 'entry-restore' };
}

export async function restoreConfigSnapshot(
  snapshot,
  dirName,
  options = {},
) {
  const targetPath = options?.configPath || snapshot?.configPath || getConfigPath();
  return withConfigLock(targetPath, () =>
    restoreConfigSnapshotUnlocked(snapshot, dirName, options),
  );
}

export async function assessHotReloadEligibility({
  dirName,
  scope = 'global',
  isSelfUpdate = false,
  hotReload = true,
  existingEnabled = true,
  configPath = getConfigPath(),
} = {}) {
  const resolvedConfigPath = path.resolve(configPath);

  if (scope === 'builtin') {
    return {
      eligible: false,
      snapshot: null,
      result: buildHotReloadResult({
        dirName,
        supported: false,
        attempted: false,
        succeeded: false,
        reloaded: false,
        fallbackUsed: true,
        manualActionRequired: true,
        method: 'manual-fallback',
        previousEnabled: null,
        restoredEnabled: null,
        reason: 'builtin-scope',
        configPath: resolvedConfigPath,
      }),
    };
  }

  if (scope === 'workspace') {
    return {
      eligible: false,
      snapshot: null,
      result: buildHotReloadResult({
        dirName,
        supported: false,
        attempted: false,
        succeeded: false,
        reloaded: false,
        fallbackUsed: true,
        manualActionRequired: true,
        method: 'manual-fallback',
        previousEnabled: null,
        restoredEnabled: null,
        reason: 'workspace-scope',
        configPath: resolvedConfigPath,
      }),
    };
  }

  if (isSelfUpdate) {
    return {
      eligible: false,
      snapshot: null,
      result: buildHotReloadResult({
        dirName,
        supported: false,
        attempted: false,
        succeeded: false,
        reloaded: false,
        fallbackUsed: true,
        manualActionRequired: true,
        method: 'manual-fallback',
        previousEnabled: null,
        restoredEnabled: null,
        reason: 'self-update-blocked',
        configPath: resolvedConfigPath,
      }),
    };
  }

  if (hotReload === false) {
    return {
      eligible: false,
      snapshot: null,
      result: buildHotReloadResult({
        dirName,
        supported: true,
        attempted: false,
        succeeded: false,
        reloaded: false,
        fallbackUsed: true,
        manualActionRequired: true,
        method: 'manual-fallback',
        previousEnabled: existingEnabled,
        restoredEnabled: existingEnabled,
        reason: 'hot-reload-disabled',
        configPath: resolvedConfigPath,
      }),
    };
  }

  try {
    validatePluginDirName(dirName);
  } catch {
    return {
      eligible: false,
      snapshot: null,
      result: buildHotReloadResult({
        dirName: typeof dirName === 'string' ? dirName : '',
        supported: false,
        attempted: false,
        succeeded: false,
        reloaded: false,
        fallbackUsed: true,
        manualActionRequired: true,
        method: 'manual-fallback',
        previousEnabled: existingEnabled ?? null,
        restoredEnabled: existingEnabled ?? null,
        reason: 'invalid-dir-name',
        customizationUri: '',
        configPath: resolvedConfigPath,
      }),
    };
  }

  if (existingEnabled === false) {
    return {
      eligible: false,
      snapshot: null,
      result: buildHotReloadResult({
        dirName,
        supported: true,
        attempted: false,
        succeeded: true,
        reloaded: false,
        fallbackUsed: false,
        manualActionRequired: false,
        method: 'none',
        previousEnabled: false,
        restoredEnabled: false,
        reason: 'originally-disabled',
        configPath: resolvedConfigPath,
      }),
    };
  }

  const snapshot = await inspectConfigSnapshot(resolvedConfigPath);
  if (!snapshot.valid) {
    return {
      eligible: false,
      snapshot,
      result: buildHotReloadResult({
        dirName,
        supported: false,
        attempted: false,
        succeeded: false,
        reloaded: false,
        fallbackUsed: true,
        manualActionRequired: true,
        method: 'manual-fallback',
        previousEnabled: existingEnabled,
        restoredEnabled: existingEnabled,
        reason: 'config-corrupt',
        configPath: snapshot.configPath,
      }),
    };
  }

  if (!snapshot.writable) {
    return {
      eligible: false,
      snapshot,
      result: buildHotReloadResult({
        dirName,
        supported: false,
        attempted: false,
        succeeded: false,
        reloaded: false,
        fallbackUsed: true,
        manualActionRequired: true,
        method: 'manual-fallback',
        previousEnabled: existingEnabled,
        restoredEnabled: existingEnabled,
        reason: 'config-unwritable',
        configPath: snapshot.configPath,
      }),
    };
  }

  return {
    eligible: true,
    snapshot,
    result: null,
  };
}

export async function beginHotReloadUpdate({
  dirName,
  scope = 'global',
  isSelfUpdate = false,
  hotReload = true,
  existingEnabled = true,
  disableSettleMs = DEFAULT_DISABLE_SETTLE_MS,
  configPath = getConfigPath(),
  writeConfig = null,
} = {}) {
  const resolvedConfigPath = path.resolve(configPath);
  const initialSession = await withConfigLock(resolvedConfigPath, async () => {
    const assessment = await assessHotReloadEligibility({
      dirName,
      scope,
      isSelfUpdate,
      hotReload,
      existingEnabled,
      configPath: resolvedConfigPath,
    });

    if (!assessment.eligible) {
      return {
        active: false,
        hotDisabled: false,
        dirName,
        scope,
        configPath: assessment.snapshot?.configPath || resolvedConfigPath,
        snapshot: assessment.snapshot,
        disabledConfig: null,
        writeConfig,
        preResult: assessment.result,
      };
    }

    let disabledConfig;
    try {
      disabledConfig = await mutatePluginEnablementUnlocked(assessment.snapshot, dirName, false, {
        writeConfig,
        phase: 'disable',
      });
    } catch {
      return {
        active: false,
        hotDisabled: false,
        dirName,
        scope,
        configPath: assessment.snapshot.configPath,
        snapshot: assessment.snapshot,
        disabledConfig: null,
        writeConfig,
        preResult: buildHotReloadResult({
          dirName,
          supported: false,
          attempted: false,
          succeeded: false,
          reloaded: false,
          fallbackUsed: true,
          manualActionRequired: true,
          method: 'manual-fallback',
          previousEnabled: existingEnabled,
          restoredEnabled: existingEnabled,
          reason: 'config-unwritable',
          configPath: assessment.snapshot.configPath,
        }),
      };
    }

    return {
      active: true,
      hotDisabled: true,
      dirName,
      scope,
      configPath: assessment.snapshot.configPath,
      snapshot: assessment.snapshot,
      disabledConfig,
      writeConfig,
      preResult: null,
    };
  });

  if (initialSession.hotDisabled) {
    const settleMs = Math.max(0, Number(disableSettleMs) || 0);
    if (settleMs > 0) {
      await sleep(settleMs);
    }
  }

  return initialSession;
}

export async function completeHotReloadUpdate(session, { usedInPlaceSync = false } = {}) {
  if (!session) {
    return {
      ok: true,
      hotReload: buildHotReloadResult({
        supported: true,
        attempted: false,
        succeeded: true,
        reloaded: false,
        fallbackUsed: Boolean(usedInPlaceSync),
        manualActionRequired: false,
        method: 'none',
        reason: 'ok',
      }),
    };
  }

  if (!session.hotDisabled) {
    const pre = session.preResult || {};
    if (pre.reason === 'originally-disabled') {
      return {
        ok: true,
        hotReload: buildHotReloadResult({
          ...pre,
          dirName: session.dirName,
          fallbackUsed: Boolean(usedInPlaceSync),
        }),
      };
    }
    return {
      ok: !pre.manualActionRequired,
      hotReload: buildHotReloadResult({
        ...pre,
        dirName: session.dirName,
        fallbackUsed: Boolean(pre.fallbackUsed || usedInPlaceSync),
        configPath: session.configPath,
      }),
    };
  }

  try {
    await withConfigLock(session.configPath, async () => {
      let targetSnapshot;
      const currentSnapshot = await inspectConfigSnapshot(session.configPath);
      if (currentSnapshot.exists) {
        if (!currentSnapshot.valid || !currentSnapshot.writable) {
          throw new Error(
            currentSnapshot.errorMessage || `Config at ${session.configPath} is not writable for re-enable.`,
          );
        }
        targetSnapshot = currentSnapshot;
      } else if (typeof session.writeConfig === 'function' && session.disabledConfig) {
        targetSnapshot = {
          ...session.snapshot,
          config: session.disabledConfig,
        };
      } else {
        targetSnapshot = {
          ...currentSnapshot,
          config: session.disabledConfig || session.snapshot.config,
        };
      }

      await mutatePluginEnablementUnlocked(targetSnapshot, session.dirName, true, {
        writeConfig: session.writeConfig,
        phase: 'reenable',
      });
    });

    return {
      ok: true,
      hotReload: buildHotReloadResult({
        dirName: session.dirName,
        supported: true,
        attempted: true,
        succeeded: true,
        reloaded: true,
        fallbackUsed: Boolean(usedInPlaceSync),
        manualActionRequired: false,
        method: usedInPlaceSync ? 'config-toggle+in-place-sync' : 'config-toggle',
        previousEnabled: true,
        restoredEnabled: true,
        reason: 'ok',
      }),
    };
  } catch (err) {
    return {
      ok: false,
      error: err,
      hotReload: buildHotReloadResult({
        dirName: session.dirName,
        supported: true,
        attempted: true,
        succeeded: false,
        reloaded: false,
        fallbackUsed: true,
        manualActionRequired: true,
        method: 'manual-fallback',
        previousEnabled: true,
        restoredEnabled: false,
        reason: 'reenable-failed',
        configPath: session.configPath,
      }),
    };
  }
}

export async function rollbackHotReloadUpdate(session, err) {
  if (!session) {
    return buildHotReloadResult({
      supported: false,
      attempted: false,
      succeeded: false,
      reloaded: false,
      fallbackUsed: true,
      manualActionRequired: true,
      method: 'manual-fallback',
      reason: err?.locked ? 'locked-after-disable' : 'update-failed',
    });
  }

  let hotReload;
  if (session.hotDisabled) {
    let rollbackOk = false;
    try {
      const res = await restoreConfigSnapshot(session.snapshot, session.dirName, {
        configPath: session.configPath,
        writeConfig: session.writeConfig,
      });
      rollbackOk = Boolean(res?.restored);
    } catch {
      rollbackOk = false;
    }

    hotReload = buildHotReloadResult({
      dirName: session.dirName,
      supported: true,
      attempted: true,
      succeeded: false,
      reloaded: false,
      fallbackUsed: true,
      manualActionRequired: true,
      method: 'manual-fallback',
      previousEnabled: true,
      restoredEnabled: rollbackOk ? true : false,
      reason: err?.locked ? 'locked-after-disable' : 'update-failed',
      configPath: session.configPath,
    });
  } else {
    const pre = session.preResult || {};
    const reason =
      pre.reason && pre.reason !== 'originally-disabled'
        ? pre.reason
        : err?.locked
          ? 'locked-after-disable'
          : 'update-failed';
    const prevEnabled = pre.previousEnabled ?? null;

    hotReload = buildHotReloadResult({
      dirName: session.dirName,
      supported: Boolean(pre.supported),
      attempted: false,
      succeeded: false,
      reloaded: false,
      fallbackUsed: true,
      manualActionRequired: true,
      method: 'manual-fallback',
      previousEnabled: prevEnabled,
      restoredEnabled: prevEnabled,
      reason,
      configPath: session.configPath,
    });
  }

  if (err && typeof err === 'object') {
    err.hotReload = hotReload;
    if (!err.customizationUri && hotReload.customizationUri) {
      err.customizationUri = hotReload.customizationUri;
    }
  }

  return hotReload;
}
