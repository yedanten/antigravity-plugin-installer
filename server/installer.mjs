import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import {
  DEFAULT_DISABLE_SETTLE_MS,
  beginHotReloadUpdate,
  buildHotReloadResult,
  completeHotReloadUpdate,
  rollbackHotReloadUpdate,
} from './hot-reload.mjs';
import {
  expandHomePath,
  getGlobalPluginsDir,
  getWorkspacePluginsDir,
  isSamePath,
  readEnabledOverrides,
  registryKey,
  renameWithRetry,
  validatePluginDirName,
  withTargetLock,
} from './plugins.mjs';
import {
  findManifestPath,
  parseJsonc,
  sanitizePluginDirName,
  validatePluginDir,
} from './validator.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const RETRYABLE_RM_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);
const DEFAULT_REPLACE_RETRIES = 12;
const DEFAULT_REPLACE_RETRY_DELAY_MS = 150;
const DISABLED_RENAME_RETRIES = 2;
const DISABLED_RENAME_RETRY_DELAY_MS = 100;

const execFileAsync = promisify(execFile);

export const NPM_REGISTRIES = {
  official: 'https://registry.npmjs.org',
  npmmirror: 'https://registry.npmmirror.com',
};

const MAX_TARBALL_BYTES = 50 * 1024 * 1024; // 50 MiB
const SKIP_COPY_NAMES = new Set(['.git', '.DS_Store', 'Thumbs.db', 'desktop.ini']);
const NATIVE_BINARY_EXTS = new Set(['.exe', '.dll', '.node', '.pyd', '.so', '.dylib']);

function stripQuotes(str) {
  let s = String(str || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function isLikelyLocalPath(str) {
  if (!str) return false;
  if (str.startsWith('file://')) return true;
  if (str.startsWith('/') || str.startsWith('~/') || str.startsWith('~\\')) return true;
  if (str.startsWith('./') || str.startsWith('../') || str.startsWith('.\\') || str.startsWith('..\\')) {
    return true;
  }
  if (/^[A-Za-z]:[\\/]/.test(str)) return true;
  if (str.startsWith('\\\\')) return true;
  return false;
}

function parseNpmSpec(raw) {
  let spec = stripQuotes(raw);
  if (spec.startsWith('npm:')) {
    spec = spec.slice(4).trim();
  }
  const npmUrlMatch = spec.match(/^https?:\/\/(?:www\.)?npmjs\.com\/package\/(.+?)(?:[?#].*)?$/i);
  if (npmUrlMatch) {
    spec = decodeURIComponent(npmUrlMatch[1]).replace(/\/+$/, '');
    spec = spec.replace(/\/v\/([^/]+)$/, '@$1');
  }

  let pkgName = spec;
  let version = 'latest';

  if (spec.startsWith('@')) {
    const slashIdx = spec.indexOf('/');
    if (slashIdx === -1) {
      throw new Error(`Invalid scoped npm package name: "${spec}"`);
    }
    const atIdx = spec.indexOf('@', slashIdx + 1);
    if (atIdx !== -1) {
      pkgName = spec.slice(0, atIdx);
      version = spec.slice(atIdx + 1) || 'latest';
    }
  } else {
    const atIdx = spec.indexOf('@');
    if (atIdx !== -1) {
      pkgName = spec.slice(0, atIdx);
      version = spec.slice(atIdx + 1) || 'latest';
    }
  }

  if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(pkgName)) {
    throw new Error(`Invalid npm package name: "${pkgName}"`);
  }

  return {
    type: 'npm',
    packageName: pkgName,
    version,
    displaySource: version && version !== 'latest' ? `${pkgName}@${version}` : pkgName,
  };
}

function parseGitHubSpec(raw, { ref: explicitRef = '', subpath: explicitSubpath = '' } = {}) {
  let input = stripQuotes(raw);
  let owner = '';
  let repo = '';
  let ref = explicitRef.trim();
  let subpath = explicitSubpath.trim().replace(/^\/+|\/+$/g, '');
  let cloneUrl = '';

  if (input.startsWith('github:')) {
    input = input.slice('github:'.length).trim();
  }

  // SSH URL: git@github.com:owner/repo(.git)
  const sshMatch = input.match(/^git@github\.com:([^/\s]+)\/([^/\s#]+?)(?:\.git)?(?:#(.+))?$/i);
  if (sshMatch) {
    owner = sshMatch[1];
    repo = sshMatch[2];
    if (!ref && sshMatch[3]) ref = sshMatch[3];
    cloneUrl = `git@github.com:${owner}/${repo}.git`;
  } else {
    // HTTPS or github.com/owner/repo...
    let normalized = input;
    if (/^github\.com\//i.test(normalized)) {
      normalized = `https://${normalized}`;
    }

    if (/^https?:\/\/(?:www\.)?github\.com\//i.test(normalized)) {
      const url = new URL(normalized);
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts.length < 2) {
        throw new Error(`GitHub URL must include owner and repository: "${input}"`);
      }
      owner = parts[0];
      repo = parts[1].replace(/\.git$/i, '');

      if (parts[2] === 'tree' && parts.length >= 4) {
        if (!ref) ref = decodeURIComponent(parts[3]);
        if (!subpath && parts.length > 4) {
          subpath = parts.slice(4).map(decodeURIComponent).join('/');
        }
      }
      if (!ref && url.hash) {
        ref = url.hash.slice(1);
      }
      cloneUrl = `https://github.com/${owner}/${repo}.git`;
    } else {
      // Shorthand: owner/repo(#ref) or owner/repo/subdir
      let hashRef = '';
      const hashIdx = input.indexOf('#');
      if (hashIdx !== -1) {
        hashRef = input.slice(hashIdx + 1).trim();
        input = input.slice(0, hashIdx).trim();
      }
      const parts = input.split('/').filter(Boolean);
      if (parts.length < 2) {
        throw new Error(`Invalid GitHub repository format: "${raw}". Use https://github.com/owner/repo or owner/repo.`);
      }
      owner = parts[0];
      repo = parts[1].replace(/\.git$/i, '');
      if (!ref && hashRef) ref = hashRef;
      if (!subpath && parts.length > 2) {
        subpath = parts.slice(2).join('/');
      }
      cloneUrl = `https://github.com/${owner}/${repo}.git`;
    }
  }

  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error(`Invalid GitHub owner/repository identifier: "${owner}/${repo}"`);
  }

  return {
    type: 'github',
    owner,
    repo,
    ref,
    subpath,
    cloneUrl,
    webUrl: `https://github.com/${owner}/${repo}`,
    displaySource: `${owner}/${repo}${ref ? `#${ref}` : ''}${subpath ? ` (${subpath})` : ''}`,
  };
}

function parseLocalSpec(raw) {
  let cleaned = stripQuotes(raw);
  if (cleaned.startsWith('file://')) {
    cleaned = fileURLToPath(cleaned);
  }
  const resolvedPath = expandHomePath(cleaned);
  return {
    type: 'local',
    localPath: resolvedPath,
    displaySource: resolvedPath,
  };
}

export async function parsePluginSource(rawInput, options = {}) {
  const cleaned = stripQuotes(rawInput);
  if (!cleaned) {
    throw new Error('Please enter a GitHub URL, npm package name, or local directory path.');
  }

  const forcedType = options.sourceType && options.sourceType !== 'auto' ? options.sourceType : null;

  if (forcedType === 'github') {
    return parseGitHubSpec(cleaned, options);
  }
  if (forcedType === 'npm') {
    return parseNpmSpec(cleaned);
  }
  if (forcedType === 'local') {
    return parseLocalSpec(cleaned);
  }

  // Auto-detect
  if (
    /^https?:\/\/(?:www\.)?github\.com\//i.test(cleaned) ||
    /^github\.com\//i.test(cleaned) ||
    /^git@github\.com:/i.test(cleaned) ||
    cleaned.startsWith('github:')
  ) {
    return parseGitHubSpec(cleaned, options);
  }

  if (
    /^https?:\/\/(?:www\.)?npmjs\.com\/package\//i.test(cleaned) ||
    cleaned.startsWith('npm:')
  ) {
    return parseNpmSpec(cleaned);
  }

  if (isLikelyLocalPath(cleaned)) {
    return parseLocalSpec(cleaned);
  }

  if (cleaned.startsWith('@')) {
    return parseNpmSpec(cleaned);
  }

  // If it exists as a directory on disk, treat as local path
  try {
    const stat = await fs.stat(expandHomePath(cleaned));
    if (stat.isDirectory()) {
      return parseLocalSpec(cleaned);
    }
  } catch {
    // Not an existing local directory
  }

  if (cleaned.includes('/') && !cleaned.startsWith('http://') && !cleaned.startsWith('https://')) {
    return parseGitHubSpec(cleaned, options);
  }

  if (/^[a-z0-9._-]+(?:@[^@\s]+)?$/i.test(cleaned)) {
    return parseNpmSpec(cleaned);
  }

  throw new Error(
    `Could not recognize plugin source "${cleaned}". Enter a GitHub URL, npm package name, or local directory path.`,
  );
}

/**
 * Pure Node.js safe .tar.gz extractor (supports USTAR, GNU LongLink, and PAX path).
 * Prevents path traversal (ZipSlip) and enforces size bounds.
 */
export async function extractTarGz(buffer, destDir) {
  const tarBuf = zlib.gunzipSync(buffer);
  const resolvedDest = path.resolve(destDir);
  await fs.mkdir(resolvedDest, { recursive: true });

  let offset = 0;
  let totalWritten = 0;
  let nextLongPath = null;

  const readString = (buf, start, len) => {
    const slice = buf.subarray(start, start + len);
    const nullIdx = slice.indexOf(0);
    return slice.subarray(0, nullIdx === -1 ? len : nullIdx).toString('utf8');
  };

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    offset += 512;

    // Two consecutive zero blocks mark end-of-archive
    let allZero = true;
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const rawName = readString(header, 0, 100);
    const modeOctal = readString(header, 100, 8).trim();
    const parsedMode = modeOctal ? parseInt(modeOctal, 8) : 0o644;
    const sizeOctal = readString(header, 124, 12).trim();
    const typeFlag = String.fromCharCode(header[156] || 0);
    const prefix = readString(header, 345, 155);
    const fileSize = sizeOctal ? parseInt(sizeOctal, 8) : 0;

    if (!Number.isFinite(fileSize) || fileSize < 0) {
      throw new Error('Corrupt tar archive: invalid entry size.');
    }

    const dataStart = offset;
    const dataEnd = dataStart + fileSize;
    const paddedBlocks = Math.ceil(fileSize / 512) * 512;
    offset += paddedBlocks;

    if (dataEnd > tarBuf.length) {
      throw new Error('Corrupt tar archive: truncated entry.');
    }

    const entryData = tarBuf.subarray(dataStart, dataEnd);

    // GNU LongLink
    if (typeFlag === 'L') {
      nextLongPath = readString(entryData, 0, entryData.length);
      continue;
    }

    // PAX extended header
    if (typeFlag === 'x' || typeFlag === 'g') {
      const text = entryData.toString('utf8');
      for (const line of text.split('\n')) {
        const spaceIdx = line.indexOf(' ');
        if (spaceIdx === -1) continue;
        const kv = line.slice(spaceIdx + 1);
        if (kv.startsWith('path=')) {
          nextLongPath = kv.slice(5);
        }
      }
      continue;
    }

    const entryName = nextLongPath || (prefix ? `${prefix}/${rawName}` : rawName);
    nextLongPath = null;

    if (!entryName || entryName === '.' || entryName === './') continue;

    // Normalize & guard against path traversal
    const normalizedRel = entryName.replace(/\\/g, '/').replace(/^\/+/, '');
    if (normalizedRel.split('/').includes('..')) {
      throw new Error(`Unsafe archive entry path rejected: ${entryName}`);
    }

    const outPath = path.resolve(resolvedDest, normalizedRel);
    if (!outPath.startsWith(resolvedDest + path.sep) && outPath !== resolvedDest) {
      throw new Error(`Unsafe archive entry escaped destination: ${entryName}`);
    }

    if (typeFlag === '5') {
      await fs.mkdir(outPath, { recursive: true });
    } else if (typeFlag === '0' || typeFlag === '\0') {
      totalWritten += fileSize;
      if (totalWritten > MAX_TARBALL_BYTES) {
        throw new Error('Archive exceeds maximum allowed uncompressed size (50 MiB).');
      }
      await fs.mkdir(path.dirname(outPath), { recursive: true });
      await fs.writeFile(outPath, entryData);
      if (process.platform !== 'win32' && Number.isFinite(parsedMode) && parsedMode > 0) {
        await fs.chmod(outPath, (parsedMode & 0o777) | 0o200);
      }
    }
    // Symlinks / hardlinks inside remote tarballs are intentionally skipped for security
  }
}

async function copyDirFiltered(src, dest, { skipNames = SKIP_COPY_NAMES } = {}) {
  await fs.mkdir(dest, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    if (skipNames.has(entry.name)) continue;
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      await copyDirFiltered(srcPath, destPath, { skipNames });
    } else if (entry.isSymbolicLink()) {
      const target = await fs.readlink(srcPath);
      const targetStat = await fs.stat(srcPath).catch(() => null);
      const linkType = targetStat?.isDirectory()
        ? process.platform === 'win32'
          ? 'junction'
          : 'dir'
        : undefined;
      await fs.symlink(target, destPath, linkType);
    } else if (entry.isFile()) {
      await fs.copyFile(srcPath, destPath);
      if (process.platform !== 'win32') {
        const srcStat = await fs.stat(srcPath);
        await fs.chmod(destPath, srcStat.mode & 0o777);
      }
    }
  }
}

async function moveDirCrossDeviceSafe(srcPath, destPath) {
  try {
    await renameWithRetry(srcPath, destPath);
    return;
  } catch (err) {
    if (!err || err.code !== 'EXDEV') {
      throw err;
    }
  }
  const parentDir = path.dirname(destPath);
  await fs.mkdir(parentDir, { recursive: true });
  const tmpDest = path.join(
    parentDir,
    `.${path.basename(destPath)}.exdev-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
  );
  try {
    await copyDirFiltered(srcPath, tmpDest, { skipNames: new Set() });
    await renameWithRetry(tmpDest, destPath);
  } catch (copyErr) {
    await removePathSafe(tmpDest).catch(() => {});
    throw copyErr;
  }
  await removePathSafe(srcPath);
}

async function resolvePluginRootInExtracted(baseDir, explicitSubpath = '') {
  const resolvedBase = path.resolve(baseDir);

  if (explicitSubpath) {
    const candidate = path.resolve(resolvedBase, explicitSubpath);
    if (!candidate.startsWith(resolvedBase + path.sep) && candidate !== resolvedBase) {
      throw new Error('Subdirectory path escapes the downloaded repository.');
    }
    if (await findManifestPath(candidate)) {
      return { pluginRoot: candidate, note: `Used subdirectory "${explicitSubpath}".` };
    }
    throw new Error(`No plugin.json found in subdirectory "${explicitSubpath}".`);
  }

  if (await findManifestPath(resolvedBase)) {
    return { pluginRoot: resolvedBase, note: 'Found plugin.json at repository root.' };
  }

  // Search one level deep and under plugins/
  const found = [];
  const searchDirs = [resolvedBase, path.join(resolvedBase, 'plugins')];
  for (const dir of searchDirs) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const candidate = path.join(dir, entry.name);
      if (await findManifestPath(candidate)) {
        found.push(candidate);
      }
    }
  }

  if (found.length === 1) {
    const rel = path.relative(resolvedBase, found[0]).replace(/\\/g, '/');
    return { pluginRoot: found[0], note: `Auto-detected plugin at "${rel}".` };
  }

  if (found.length > 1) {
    const rels = found.map((p) => path.relative(resolvedBase, p).replace(/\\/g, '/'));
    throw new Error(
      `Multiple plugins found in this repository (${rels.join(', ')}). Specify one in the Subdirectory field.`,
    );
  }

  throw new Error(
    'No plugin.json (or .antigravity-plugin/plugin.json, .gemini-plugin/plugin.json) found in the repository root or subdirectories.',
  );
}

async function fetchGitHubToDir(spec, stageDir, steps) {
  const repoDir = path.join(stageDir, 'repo');

  // Prefer git clone --depth 1 (works with SSH and git credentials)
  let cloned = false;
  try {
    const args = ['clone', '--depth', '1'];
    if (spec.ref) {
      args.push('--branch', spec.ref);
    }
    args.push(spec.cloneUrl, repoDir);

    await execFileAsync('git', args, { timeout: 120_000 });
    cloned = true;
    steps.push({
      phase: 'fetch',
      status: 'ok',
      message: `Cloned ${spec.owner}/${spec.repo}${spec.ref ? ` (${spec.ref})` : ''} via git.`,
    });
  } catch (gitErr) {
    // If branch clone failed (e.g., commit SHA) or git is unavailable, fallback to codeload tarball for HTTPS
    if (spec.cloneUrl.startsWith('https://')) {
      await fs.rm(repoDir, { recursive: true, force: true }).catch(() => {});
      const refSeg = encodeURIComponent(spec.ref || 'HEAD');
      const tarballUrl = `https://codeload.github.com/${spec.owner}/${spec.repo}/tar.gz/${refSeg}`;
      const res = await fetch(tarballUrl, {
        headers: { 'User-Agent': 'antigravity-plugin-installer/1.0' },
        redirect: 'follow',
      });
      if (!res.ok) {
        const gitMsg = gitErr instanceof Error ? gitErr.message : String(gitErr);
        throw new Error(
          `Failed to fetch GitHub repository (HTTP ${res.status}). Git output: ${gitMsg}`,
        );
      }
      const arrBuf = await res.arrayBuffer();
      const extractDir = path.join(stageDir, 'tarball');
      await extractTarGz(Buffer.from(arrBuf), extractDir);

      // GitHub tarballs wrap content in a single top-level "<repo>-<ref>/" folder
      const topEntries = await fs.readdir(extractDir, { withFileTypes: true });
      const topDir = topEntries.find((e) => e.isDirectory());
      if (!topDir) {
        throw new Error('Downloaded GitHub archive did not contain a repository folder.');
      }
      await renameWithRetry(path.join(extractDir, topDir.name), repoDir);
      cloned = true;
      steps.push({
        phase: 'fetch',
        status: 'ok',
        message: `Downloaded ${spec.owner}/${spec.repo} archive from GitHub.`,
      });
    } else {
      throw new Error(`git clone failed: ${gitErr instanceof Error ? gitErr.message : String(gitErr)}`);
    }
  }

  if (!cloned) {
    throw new Error('Failed to fetch GitHub repository.');
  }

  return resolvePluginRootInExtracted(repoDir, spec.subpath);
}

function resolveNpmVersion(pkgDoc, requestedVersion) {
  const distTags = pkgDoc['dist-tags'] || {};
  const versions = pkgDoc.versions || {};

  if (!requestedVersion || requestedVersion === 'latest') {
    const tagVer = distTags.latest;
    if (tagVer && versions[tagVer]) return versions[tagVer];
  }

  if (distTags[requestedVersion] && versions[distTags[requestedVersion]]) {
    return versions[distTags[requestedVersion]];
  }

  if (versions[requestedVersion]) {
    return versions[requestedVersion];
  }

  // Basic ^ / ~ range support by selecting highest matching semver
  const rangeMatch = requestedVersion.match(/^([\^~])(\d+)\.(\d+)\.(\d+)/);
  if (rangeMatch) {
    const [, op, majStr, minStr, patStr] = rangeMatch;
    const maj = Number(majStr);
    const min = Number(minStr);
    const pat = Number(patStr);
    const candidates = Object.keys(versions)
      .map((v) => {
        const m = v.match(/^(\d+)\.(\d+)\.(\d+)$/);
        return m ? { v, maj: Number(m[1]), min: Number(m[2]), pat: Number(m[3]) } : null;
      })
      .filter(Boolean)
      .filter((c) => {
        if (op === '^') {
          if (c.maj !== maj) return false;
          if (c.min < min) return false;
          if (c.min === min && c.pat < pat) return false;
          return true;
        }
        return c.maj === maj && c.min === min && c.pat >= pat;
      })
      .sort((a, b) => b.maj - a.maj || b.min - a.min || b.pat - a.pat);

    if (candidates.length > 0) {
      return versions[candidates[0].v];
    }
  }

  throw new Error(
    `Version "${requestedVersion}" not found for npm package "${pkgDoc.name}".`,
  );
}

export function normalizeRegistryUrl(rawRegistry) {
  const trimmed = String(rawRegistry || '').trim();
  if (!trimmed || trimmed === 'official') return NPM_REGISTRIES.official;
  if (trimmed === 'npmmirror') return NPM_REGISTRIES.npmmirror;
  if (!/^https?:\/\//i.test(trimmed)) {
    throw new Error('Custom npm registry must start with https:// or http://.');
  }
  if (/[\s\u0000-\u001f\u007f"'&|><^%$;`\\]/.test(trimmed)) {
    throw new Error('Custom npm registry URL contains disallowed characters.');
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Custom npm registry must be a valid https:// or http:// URL.');
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    throw new Error('Custom npm registry must use a valid http:// or https:// URL.');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('Custom npm registry URL must not contain query parameters or fragments.');
  }
  return parsed.href.replace(/\/+$/, '');
}

async function fetchNpmToDir(spec, { registry, subpath = '' }, stageDir, steps) {
  const registryUrl = normalizeRegistryUrl(registry);
  const encodedName = spec.packageName.startsWith('@')
    ? `@${encodeURIComponent(spec.packageName.slice(1))}`
    : encodeURIComponent(spec.packageName);

  const metaUrl = `${registryUrl}/${encodedName}`;
  const res = await fetch(metaUrl, {
    headers: {
      Accept: 'application/vnd.npm.install-v1+json, application/json',
      'User-Agent': 'antigravity-plugin-installer/1.0',
    },
  });

  if (!res.ok) {
    throw new Error(
      `Failed to fetch npm package "${spec.packageName}" from ${registryUrl} (HTTP ${res.status}).`,
    );
  }

  const pkgDoc = await res.json();
  const verDoc = resolveNpmVersion(pkgDoc, spec.version);
  const tarballUrl = verDoc?.dist?.tarball;
  if (!tarballUrl) {
    throw new Error(`No tarball URL found for ${spec.packageName}@${verDoc?.version || spec.version}.`);
  }

  steps.push({
    phase: 'fetch',
    status: 'ok',
    message: `Resolved ${spec.packageName}@${verDoc.version} from ${registryUrl}.`,
  });

  const tgzRes = await fetch(tarballUrl, {
    headers: { 'User-Agent': 'antigravity-plugin-installer/1.0' },
  });
  if (!tgzRes.ok) {
    throw new Error(`Failed to download tarball (HTTP ${tgzRes.status}).`);
  }

  const tgzBuf = Buffer.from(await tgzRes.arrayBuffer());
  const extractDir = path.join(stageDir, 'npm-extracted');
  await extractTarGz(tgzBuf, extractDir);

  const pkgDir = path.join(extractDir, 'package');
  let rootCandidate = extractDir;
  try {
    const st = await fs.stat(pkgDir);
    if (st.isDirectory()) rootCandidate = pkgDir;
  } catch {
    // Some custom tarballs may not wrap in package/
  }

  const resolved = await resolvePluginRootInExtracted(rootCandidate, subpath);

  // Install runtime dependencies if the npm plugin declares them
  try {
    const pkgJsonRaw = await fs.readFile(path.join(resolved.pluginRoot, 'package.json'), 'utf8');
    const pkgJson = JSON.parse(pkgJsonRaw);
    const hasDeps = pkgJson.dependencies && Object.keys(pkgJson.dependencies).length > 0;
    if (hasDeps) {
      const npmEnv = { ...process.env };
      for (const key of Object.keys(npmEnv)) {
        if (key.toLowerCase() === 'npm_config_registry') {
          delete npmEnv[key];
        }
      }
      npmEnv.npm_config_registry = registryUrl;

      if (process.platform === 'win32') {
        await execFileAsync(
          process.env.ComSpec || 'cmd.exe',
          ['/d', '/s', '/c', 'npm.cmd install --omit=dev --no-audit --no-fund'],
          {
            cwd: resolved.pluginRoot,
            timeout: 180_000,
            env: npmEnv,
            windowsHide: true,
          },
        );
      } else {
        await execFileAsync(
          'npm',
          ['install', '--omit=dev', '--no-audit', '--no-fund'],
          {
            cwd: resolved.pluginRoot,
            timeout: 180_000,
            env: npmEnv,
          },
        );
      }
      steps.push({
        phase: 'deps',
        status: 'ok',
        message: 'Installed runtime npm dependencies.',
      });
    }
  } catch (depErr) {
    // Only warn if package.json exists and npm install failed
    if (depErr && depErr.code !== 'ENOENT') {
      steps.push({
        phase: 'deps',
        status: 'warn',
        message: `Skipped runtime dependency install: ${depErr instanceof Error ? depErr.message : String(depErr)}`,
      });
    }
  }

  return {
    ...resolved,
    resolvedVersion: verDoc.version,
    registryUrl,
  };
}

export async function previewPluginSource({ source, sourceType = 'auto', ref = '', subpath = '' }) {
  const parsed = await parsePluginSource(source, { sourceType, ref, subpath });
  const extra = {};

  if (parsed.type === 'local') {
    try {
      const validation = await validatePluginDir(parsed.localPath, { strict: false });
      extra.localExists = true;
      extra.valid = validation.valid;
      extra.detectedName = validation.manifest?.displayName || validation.manifest?.name || path.basename(parsed.localPath);
      extra.errors = validation.errors;
      extra.components = validation.components;
    } catch {
      extra.localExists = false;
    }
  }

  return {
    ok: true,
    parsed,
    ...extra,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPathEqualOrInside(childPath, parentPath) {
  const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const child = norm(childPath);
  const parent = norm(parentPath);
  return child === parent || child.startsWith(parent + path.sep);
}

async function resolveRealAllowMissing(targetPath) {
  const resolved = path.resolve(targetPath);
  const tail = [];
  let cur = resolved;
  while (true) {
    try {
      const real = await fs.realpath(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

async function pathExists(p) {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

async function resolveExistingEnabledState(dirName, destPath, { scope = 'global' } = {}) {
  if (scope === 'global') {
    const overrides = await readEnabledOverrides();
    const override = Object.hasOwn(overrides, dirName) ? overrides[dirName] : undefined;
    if (override && typeof override.enabled === 'boolean') {
      return { enabled: override.enabled, hasOverride: true };
    }
  }
  try {
    const manifestPath = await findManifestPath(destPath);
    if (manifestPath) {
      const raw = await fs.readFile(manifestPath, 'utf8');
      const manifest = parseJsonc(raw);
      return { enabled: manifest?.disabled !== true, hasOverride: false };
    }
  } catch {
    // Fall back to enabled default if existing manifest is unreadable
  }
  return { enabled: true, hasOverride: false };
}

async function removePathSafe(targetPath) {
  let st;
  try {
    st = await fs.lstat(targetPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }
  if (st.isSymbolicLink()) {
    await fs.unlink(targetPath);
  } else {
    await fs.rm(targetPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

async function removeBackupWithRetry(backupPath, steps) {
  const maxAttempts = 4;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await fs.rm(backupPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      return;
    } catch (err) {
      const code = err && typeof err === 'object' ? err.code : '';
      if (RETRYABLE_RM_CODES.has(code) && attempt < maxAttempts) {
        await sleep(150);
        continue;
      }
      steps.push({
        phase: 'cleanup',
        status: 'warn',
        message: `Installed successfully, but could not remove temporary backup "${path.basename(backupPath)}": ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }
  }
}

function resolveRelativeLockedPath(destPath, candidates) {
  if (!destPath) return '';
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'string') continue;
    const rel = path.relative(destPath, candidate).replace(/\\/g, '/');
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return rel;
    }
  }
  return '';
}

function createLockError(
  dirName,
  code,
  err,
  { alreadyDisabled = false, hotDisableAttempted = false, failedPath = '', destPath = '' } = {},
) {
  const customizationUri = `customization://${dirName}`;
  const rawMsg = err instanceof Error ? err.message : String(err);
  const rel = resolveRelativeLockedPath(destPath, [
    failedPath,
    err && typeof err === 'object' ? err.dest : '',
    err && typeof err === 'object' ? err.path : '',
  ]);
  const relDetail = rel ? ` at "${rel}"` : '';
  let message;
  if (alreadyDisabled) {
    message = `Failed to update disabled plugin "${dirName}" because files are locked (${code})${relDetail} by Antigravity or another process. Restart Antigravity or close the process holding the files, then retry: ${rawMsg}`;
  } else if (hotDisableAttempted) {
    message = `Failed to replace plugin "${dirName}" because files remained locked (${code})${relDetail} even after disabling it for hot-reload in Antigravity Customizations (${customizationUri}). Close any process holding the files or restart Antigravity, then retry: ${rawMsg}`;
  } else {
    message = `Failed to replace existing plugin directory "${dirName}" because files are locked (${code})${relDetail}. Disable "${dirName}" in Antigravity Customizations (${customizationUri}) first so its running MCP servers or sidecars stop, then retry: ${rawMsg}`;
  }

  const lockErr = new Error(message);
  lockErr.code = code;
  lockErr.locked = true;
  lockErr.alreadyDisabled = Boolean(alreadyDisabled);
  lockErr.customizationUri = customizationUri;
  return lockErr;
}

async function withFileOpRetry(fn, { targetPath = '', retries = 4, delayMs = 80 } = {}) {
  const maxAttempts = Math.max(1, Number(retries) + 1);
  const waitMs = Math.max(0, Number(delayMs) || 0);
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      const code = err && typeof err === 'object' ? err.code : '';
      if (RETRYABLE_RM_CODES.has(code) && attempt < maxAttempts) {
        if ((code === 'EPERM' || code === 'EACCES') && targetPath) {
          await fs.chmod(targetPath, 0o666).catch(() => {});
        }
        if (waitMs > 0) await sleep(waitMs);
        continue;
      }
      throw err;
    }
  }
  return undefined;
}

async function clearReadOnlyRecursive(targetPath) {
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
      await clearReadOnlyRecursive(path.join(targetPath, name));
    }
  } else {
    await fs.chmod(targetPath, 0o666).catch(() => {});
  }
}

async function removeEntryWithRetry(entryPath, { retries = 4, delayMs = 80 } = {}) {
  let st;
  try {
    st = await fs.lstat(entryPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    await withFileOpRetry(() => fs.unlink(entryPath), { targetPath: entryPath, retries, delayMs });
    return;
  }
  await withFileOpRetry(
    async () => {
      try {
        await fs.rm(entryPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 });
      } catch (err) {
        const code = err && typeof err === 'object' ? err.code : '';
        if (code === 'EPERM' || code === 'EACCES') {
          await clearReadOnlyRecursive(entryPath);
        }
        throw err;
      }
    },
    { targetPath: entryPath, retries, delayMs },
  );
}

async function dirContainsNonDirEntries(dirPath) {
  let entries;
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      return true;
    }
    if (await dirContainsNonDirEntries(path.join(dirPath, entry.name))) {
      return true;
    }
  }
  return false;
}

function normalizeEntryKey(name) {
  return process.platform === 'win32' ? name.toLowerCase() : name;
}

async function filesAreIdentical(srcPath, destPath) {
  try {
    const [srcStat, destStat] = await Promise.all([fs.stat(srcPath), fs.stat(destPath)]);
    if (!srcStat.isFile() || !destStat.isFile() || srcStat.size !== destStat.size) {
      return false;
    }
    if (srcStat.size === 0) return true;
    if (srcStat.size <= 4 * 1024 * 1024) {
      const [srcBuf, destBuf] = await Promise.all([fs.readFile(srcPath), fs.readFile(destPath)]);
      return srcBuf.equals(destBuf);
    }
    const [srcHandle, destHandle] = await Promise.all([fs.open(srcPath, 'r'), fs.open(destPath, 'r')]);
    try {
      const chunkSize = 64 * 1024;
      const srcChunk = Buffer.allocUnsafe(chunkSize);
      const destChunk = Buffer.allocUnsafe(chunkSize);
      let pos = 0;
      while (pos < srcStat.size) {
        const len = Math.min(chunkSize, srcStat.size - pos);
        const [r1, r2] = await Promise.all([
          srcHandle.read(srcChunk, 0, len, pos),
          destHandle.read(destChunk, 0, len, pos),
        ]);
        if (r1.bytesRead !== r2.bytesRead || r1.bytesRead === 0) return false;
        if (!srcChunk.subarray(0, r1.bytesRead).equals(destChunk.subarray(0, r2.bytesRead))) {
          return false;
        }
        pos += r1.bytesRead;
      }
      return true;
    } finally {
      await Promise.all([srcHandle.close().catch(() => {}), destHandle.close().catch(() => {})]);
    }
  } catch {
    return false;
  }
}

async function resolveBackupTarget(resolvedTargetRoot, dirName) {
  const backupName = `${dirName}.backup-${Date.now()}-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
  const parentDir = path.dirname(resolvedTargetRoot);
  if (parentDir && parentDir !== resolvedTargetRoot) {
    const externalBackupRoot = path.join(parentDir, '.agy-plugin-backups');
    try {
      await fs.mkdir(externalBackupRoot, { recursive: true });
      return {
        candidateBackupPath: path.join(externalBackupRoot, backupName),
        externalBackupRoot,
      };
    } catch {
      // Fall back to hidden sibling inside resolvedTargetRoot if parent is not writable
    }
  }
  return {
    candidateBackupPath: path.join(resolvedTargetRoot, `.${backupName}`),
    externalBackupRoot: '',
  };
}

/**
 * Synchronize `srcDir` into an existing `destDir` in-place without renaming or
 * removing `destDir` itself. Handles Windows directory-watcher handles (e.g.
 * `language_server.exe` holding `ReadDirectoryChangesW` handles on disabled
 * plugin subdirectories) while still failing loudly if any individual file is
 * genuinely locked.
 */
async function synchronizeDirInPlace(
  srcDir,
  destDir,
  {
    skipNames = SKIP_COPY_NAMES,
    bestEffort = false,
    retainedEmptyDirs = null,
    retries = 4,
    delayMs = 80,
  } = {},
) {
  const runOp = async (op) => {
    if (!bestEffort) return op();
    try {
      return await op();
    } catch {
      return undefined;
    }
  };

  async function copyPhase(curSrc, curDest) {
    await runOp(() => fs.mkdir(curDest, { recursive: true }));
    let srcEntries;
    try {
      srcEntries = await fs.readdir(curSrc, { withFileTypes: true });
    } catch (err) {
      if (bestEffort) return;
      throw err;
    }

    for (const entry of srcEntries) {
      if (skipNames.has(entry.name)) continue;
      const srcPath = path.join(curSrc, entry.name);
      const destPath = path.join(curDest, entry.name);
      const destStat = await fs.lstat(destPath).catch(() => null);

      if (entry.isDirectory()) {
        if (destStat && (!destStat.isDirectory() || destStat.isSymbolicLink())) {
          await runOp(() => removeEntryWithRetry(destPath, { retries, delayMs }));
        }
        await copyPhase(srcPath, destPath);
      } else if (entry.isSymbolicLink()) {
        if (destStat) {
          await runOp(() => removeEntryWithRetry(destPath, { retries, delayMs }));
        }
        await runOp(async () => {
          const target = await fs.readlink(srcPath);
          const targetStat = await fs.stat(srcPath).catch(() => null);
          const linkType = targetStat?.isDirectory()
            ? process.platform === 'win32'
              ? 'junction'
              : 'dir'
            : undefined;
          await withFileOpRetry(() => fs.symlink(target, destPath, linkType), {
            targetPath: destPath,
            retries,
            delayMs,
          });
        });
      } else if (entry.isFile()) {
        if (destStat && (destStat.isDirectory() || destStat.isSymbolicLink())) {
          await runOp(() => removeEntryWithRetry(destPath, { retries, delayMs }));
        }
        await runOp(() =>
          withFileOpRetry(
            async () => {
              try {
                await fs.copyFile(srcPath, destPath);
              } catch (copyErr) {
                const code = copyErr && typeof copyErr === 'object' ? copyErr.code : '';
                if (
                  RETRYABLE_RM_CODES.has(code) &&
                  destStat &&
                  destStat.isFile() &&
                  NATIVE_BINARY_EXTS.has(path.extname(destPath).toLowerCase()) &&
                  (await filesAreIdentical(srcPath, destPath))
                ) {
                  return;
                }
                throw copyErr;
              }
              if (process.platform !== 'win32') {
                const srcStat = await fs.stat(srcPath);
                await fs.chmod(destPath, srcStat.mode & 0o777);
              }
            },
            { targetPath: destPath, retries, delayMs },
          ),
        );
      }
    }
  }

  async function prunePhase(curSrc, curDest) {
    let destEntries;
    try {
      destEntries = await fs.readdir(curDest, { withFileTypes: true });
    } catch (err) {
      if ((err && err.code === 'ENOENT') || bestEffort) return;
      throw err;
    }

    const expectedMap = new Map();
    if (curSrc) {
      let srcEntries = [];
      try {
        srcEntries = await fs.readdir(curSrc, { withFileTypes: true });
      } catch (err) {
        if (!bestEffort && (!err || err.code !== 'ENOENT')) throw err;
      }
      for (const entry of srcEntries) {
        if (skipNames.has(entry.name)) continue;
        expectedMap.set(normalizeEntryKey(entry.name), entry);
      }
    }

    for (const destEntry of destEntries) {
      const destChild = path.join(curDest, destEntry.name);
      const key = normalizeEntryKey(destEntry.name);
      const srcEntry = expectedMap.get(key);

      if (srcEntry) {
        if (
          destEntry.isDirectory() &&
          !destEntry.isSymbolicLink() &&
          srcEntry.isDirectory() &&
          !srcEntry.isSymbolicLink()
        ) {
          await prunePhase(path.join(curSrc, srcEntry.name), destChild);
        }
        continue;
      }

      // Obsolete entry in destDir
      if (destEntry.isSymbolicLink() || !destEntry.isDirectory()) {
        await runOp(() =>
          withFileOpRetry(() => fs.unlink(destChild), {
            targetPath: destChild,
            retries,
            delayMs,
          }),
        );
      } else {
        // Recursively prune all files and nested dirs deepest-first
        await prunePhase(null, destChild);
        await runOp(async () => {
          try {
            await withFileOpRetry(() => fs.rmdir(destChild), {
              targetPath: destChild,
              retries: Math.min(retries, 2),
              delayMs: Math.min(delayMs, 60),
            });
          } catch (err) {
            const code = err && typeof err === 'object' ? err.code : '';
            if (code === 'ENOENT') return;
            if (RETRYABLE_RM_CODES.has(code)) {
              const hasFiles = await dirContainsNonDirEntries(destChild);
              if (!hasFiles) {
                if (Array.isArray(retainedEmptyDirs)) {
                  retainedEmptyDirs.push(destChild);
                }
                return;
              }
            }
            throw err;
          }
        });
      }
    }
  }

  await copyPhase(srcDir, destDir);
  await prunePhase(srcDir, destDir);
}

async function prepareExistingForReplaceWithRetry(
  destPath,
  isSymlink,
  {
    retries = DEFAULT_REPLACE_RETRIES,
    delayMs = DEFAULT_REPLACE_RETRY_DELAY_MS,
    removeTarget = null,
    moveExistingToBackup = null,
    backupPath = '',
    alreadyDisabled = false,
    hotDisableAttempted = false,
    allowExdevFallback = false,
  } = {},
) {
  const maxAttempts = Math.max(1, Number(retries) + 1);
  const waitMs = Math.max(0, Number(delayMs) || 0);

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      if (typeof removeTarget === 'function') {
        await removeTarget(destPath, { isSymlink, attempt, backupPath });
        return { backupPath: null };
      }
      if (isSymlink) {
        await fs.unlink(destPath);
        return { backupPath: null };
      }
      if (typeof moveExistingToBackup === 'function') {
        await moveExistingToBackup(destPath, backupPath, { attempt });
      } else {
        await fs.rename(destPath, backupPath);
      }
      return { backupPath };
    } catch (err) {
      const code = err && typeof err === 'object' ? err.code : '';
      if (code === 'EXDEV') {
        if (allowExdevFallback && backupPath) {
          try {
            await copyDirFiltered(destPath, backupPath, { skipNames: new Set() });
            await removePathSafe(destPath);
            return { backupPath };
          } catch (exdevErr) {
            await removePathSafe(backupPath).catch(() => {});
            const exCode = exdevErr && typeof exdevErr === 'object' ? exdevErr.code : '';
            if (RETRYABLE_RM_CODES.has(exCode)) {
              throw createLockError(path.basename(destPath), exCode, exdevErr, {
                alreadyDisabled,
                hotDisableAttempted,
                failedPath: exdevErr.path || '',
                destPath,
              });
            }
            throw exdevErr;
          }
        }
        throw err;
      }
      const canRetry = RETRYABLE_RM_CODES.has(code) && attempt < maxAttempts;
      if (!canRetry) {
        if (RETRYABLE_RM_CODES.has(code)) {
          throw createLockError(path.basename(destPath), code, err, {
            alreadyDisabled,
            hotDisableAttempted,
            destPath,
          });
        }
        throw err;
      }
      if (waitMs > 0) {
        await sleep(waitMs);
      }
    }
  }
  return { backupPath: null };
}

export async function installPlugin({
  source,
  sourceType = 'auto',
  registry = 'official',
  ref = '',
  subpath = '',
  mode = 'copy', // 'copy' | 'link' (link only for local)
  scope = 'global', // 'global' | 'workspace'
  workspacePath = '',
  targetDirName = '',
  overwrite = false,
  installRegistry = null,
  hotReload = true,
  disableSettleMs = DEFAULT_DISABLE_SETTLE_MS,
  writeConfig = null,
  removeRetries = DEFAULT_REPLACE_RETRIES,
  removeRetryDelayMs = DEFAULT_REPLACE_RETRY_DELAY_MS,
  removeTarget = null,
  moveExistingToBackup = null,
  pluginRoot = PLUGIN_ROOT,
}) {
  const steps = [];
  const parsed = await parsePluginSource(source, { sourceType, ref, subpath });
  steps.push({
    phase: 'parse',
    status: 'ok',
    message: `Detected ${parsed.type} source: ${parsed.displaySource}`,
  });

  const targetRoot =
    scope === 'workspace' ? getWorkspacePluginsDir(workspacePath) : getGlobalPluginsDir();
  if (!targetRoot) {
    throw new Error('Workspace path is required when installing at workspace scope.');
  }

  const stageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-plugin-install-'));
  let tmpBackupDir = '';

  try {
    let sourcePluginRoot = '';
    let resolvedVersion = '';
    let usedRegistry = '';

    if (parsed.type === 'github') {
      const res = await fetchGitHubToDir(parsed, stageDir, steps);
      sourcePluginRoot = res.pluginRoot;
      steps.push({ phase: 'locate', status: 'ok', message: res.note });
    } else if (parsed.type === 'npm') {
      const res = await fetchNpmToDir(parsed, { registry, subpath }, stageDir, steps);
      sourcePluginRoot = res.pluginRoot;
      resolvedVersion = res.resolvedVersion || '';
      usedRegistry = res.registryUrl || '';
      steps.push({ phase: 'locate', status: 'ok', message: res.note });
    } else if (parsed.type === 'local') {
      let stat;
      try {
        stat = await fs.stat(parsed.localPath);
      } catch {
        throw new Error(`Local path does not exist: ${parsed.localPath}`);
      }
      if (!stat.isDirectory()) {
        throw new Error(`Local path must be a directory: ${parsed.localPath}`);
      }
      sourcePluginRoot = parsed.localPath;
      steps.push({
        phase: 'fetch',
        status: 'ok',
        message: `Verified local directory: ${parsed.localPath}`,
      });
    }

    // Validate plugin structure & plugin.json BEFORE modifying live state
    const validation = await validatePluginDir(sourcePluginRoot, { strict: false });
    if (!validation.valid) {
      throw new Error(`Plugin validation failed:\n- ${validation.errors.join('\n- ')}`);
    }
    steps.push({
      phase: 'validate',
      status: 'ok',
      message: `Validated plugin "${validation.manifest?.name || path.basename(sourcePluginRoot)}" (${
        validation.components.skills.length
      } skills, ${validation.components.mcpServers.length} MCP servers).`,
    });

    const fallbackName =
      parsed.type === 'github'
        ? parsed.subpath
          ? path.basename(parsed.subpath)
          : parsed.repo
        : parsed.type === 'npm'
          ? parsed.packageName
          : path.basename(parsed.localPath);

    const rawDirCandidate = targetDirName || validation.manifest?.name || fallbackName;
    if (typeof rawDirCandidate === 'string' && rawDirCandidate.trim().toLowerCase() === '__proto__') {
      validatePluginDirName('__proto__');
    }
    const dirName = sanitizePluginDirName(rawDirCandidate);
    validatePluginDirName(dirName);

    const resolvedTargetRoot = path.resolve(targetRoot);
    const destPath = path.resolve(resolvedTargetRoot, dirName);
    if (!destPath.startsWith(resolvedTargetRoot + path.sep)) {
      throw new Error('Security violation: computed destination escapes plugins directory.');
    }

    return await withTargetLock({ scope, dirName, workspacePath }, async () => {
      let existingStat = null;
      try {
        existingStat = await fs.lstat(destPath);
      } catch {
        existingStat = null;
      }

      // Prevent self-copying onto the exact same directory or symlink/nested alias
      const realSource = await fs.realpath(sourcePluginRoot).catch(() => path.resolve(sourcePluginRoot));
      const realDestParent = await resolveRealAllowMissing(resolvedTargetRoot);
      const logicalDest = path.resolve(destPath);
      const realDest =
        existingStat && !existingStat.isSymbolicLink()
          ? await fs.realpath(destPath).catch(() => path.join(realDestParent, dirName))
          : path.join(realDestParent, dirName);

      const sourceLinksIntoDest = await (async () => {
        try {
          const sStat = await fs.lstat(sourcePluginRoot);
          if (sStat.isSymbolicLink()) {
            const target = await fs.readlink(sourcePluginRoot);
            const resolvedLink = path.resolve(path.dirname(sourcePluginRoot), target);
            if (isPathEqualOrInside(resolvedLink, logicalDest) || isPathEqualOrInside(resolvedLink, realDest)) {
              return true;
            }
          }
        } catch {
          // Ignore
        }
        return false;
      })();

      const destIsSymlinkToExternalSource =
        Boolean(existingStat?.isSymbolicLink()) &&
        !isPathEqualOrInside(logicalDest, realSource) &&
        !isPathEqualOrInside(realSource, logicalDest) &&
        !sourceLinksIntoDest;

      const sameOrNestedDest =
        isPathEqualOrInside(logicalDest, sourcePluginRoot) ||
        isPathEqualOrInside(sourcePluginRoot, logicalDest) ||
        sourceLinksIntoDest ||
        (!destIsSymlinkToExternalSource &&
          ((await isSamePath(sourcePluginRoot, destPath)) ||
            isPathEqualOrInside(realDest, realSource) ||
            isPathEqualOrInside(realSource, realDest)));

      if (sameOrNestedDest) {
        throw new Error('Source directory is already the target installation directory.');
      }

      await fs.mkdir(resolvedTargetRoot, { recursive: true });

    let finalEnabled = validation.manifest?.disabled !== true;
    let removedExisting = false;
    let backupPath = '';
    let movedToBackup = false;
    let usedInPlaceSync = false;
    let inPlaceBackupReady = false;
    let tmpBackupCopy = '';
    const previousLinkTarget = existingStat?.isSymbolicLink()
      ? await fs.readlink(destPath).catch(() => null)
      : null;
    let existingEnabledState = null;
    let hotReloadSession = null;

    if (existingStat) {
      if (!overwrite) {
        const err = new Error(
          `Plugin directory "${dirName}" already exists. Enable "Overwrite existing plugin" to replace it.`,
        );
        err.code = 'PLUGIN_EXISTS';
        err.existingDir = dirName;
        throw err;
      }

      if (await isSamePath(destPath, pluginRoot)) {
        const customizationUri = `customization://${dirName}`;
        const selfErr = new Error(
          'Cannot update Plugin Installer from inside its own running MCP server. Use "npm run install:local" or update via Antigravity CLI.',
        );
        selfErr.code = 'SELF_UPDATE_BLOCKED';
        selfErr.customizationUri = customizationUri;
        selfErr.existingDir = dirName;
        selfErr.hotReload = buildHotReloadResult({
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
          customizationUri,
        });
        throw selfErr;
      }

      existingEnabledState = await resolveExistingEnabledState(dirName, destPath, { scope });
      hotReloadSession = await beginHotReloadUpdate({
        dirName,
        scope,
        isSelfUpdate: false,
        hotReload,
        existingEnabled: scope === 'global' ? existingEnabledState.enabled : null,
        disableSettleMs,
        writeConfig,
      });
      if (hotReloadSession.hotDisabled) {
        steps.push({
          phase: 'hot-reload',
          status: 'ok',
          message: `Temporarily disabled "${dirName}" in config.json to release active plugin handles for hot-update.`,
        });
      }
    }

    const effectiveMode = parsed.type === 'local' && mode === 'link' ? 'link' : 'copy';
    const isOriginallyDisabled = Boolean(existingEnabledState && existingEnabledState.enabled === false);
    const hotDisableAttempted = Boolean(hotReloadSession?.hotDisabled);
    const isDisabledForReplace = isOriginallyDisabled || hotDisableAttempted;
    const canFallbackInPlaceOnLock =
      Boolean(existingStat) &&
      existingStat.isDirectory() &&
      !existingStat.isSymbolicLink() &&
      effectiveMode === 'copy' &&
      typeof removeTarget !== 'function';
    const canFallbackInPlaceOnExdev = canFallbackInPlaceOnLock && isDisabledForReplace;
    let externalBackupRoot = '';

    try {
      if (existingStat) {
        const backupTarget = await resolveBackupTarget(resolvedTargetRoot, dirName);
        const candidateBackupPath = backupTarget.candidateBackupPath;
        externalBackupRoot = backupTarget.externalBackupRoot;
        const renameRetries = isOriginallyDisabled
          ? Math.min(removeRetries, DISABLED_RENAME_RETRIES)
          : hotDisableAttempted
            ? Math.min(removeRetries, DEFAULT_REPLACE_RETRIES)
            : removeRetries;
        const renameDelayMs = isOriginallyDisabled
          ? Math.min(removeRetryDelayMs, DISABLED_RENAME_RETRY_DELAY_MS)
          : removeRetryDelayMs;

        try {
          const prep = await prepareExistingForReplaceWithRetry(
            destPath,
            existingStat.isSymbolicLink(),
            {
              retries: renameRetries,
              delayMs: renameDelayMs,
              removeTarget,
              moveExistingToBackup,
              backupPath: candidateBackupPath,
              alreadyDisabled: isOriginallyDisabled,
              hotDisableAttempted,
              allowExdevFallback: !canFallbackInPlaceOnExdev,
            },
          );
          removedExisting = true;
          if (prep.backupPath) {
            backupPath = prep.backupPath;
            movedToBackup = true;
          }
          steps.push({
            phase: 'replace',
            status: 'ok',
            message: movedToBackup
              ? `Backed up previous installation of "${dirName}" before replacement.`
              : `Removed previous installation at "${dirName}".`,
          });
        } catch (prepErr) {
          const prepCode = prepErr && typeof prepErr === 'object' ? prepErr.code : '';
          const shouldFallbackInPlace =
            (canFallbackInPlaceOnLock && prepErr?.locked && RETRYABLE_RM_CODES.has(prepCode)) ||
            (canFallbackInPlaceOnExdev && prepCode === 'EXDEV');
          if (shouldFallbackInPlace) {
            // Whole-directory rename is blocked (e.g. language_server.exe holding a
            // directory watcher handle or plugin child process holding cwd on Windows).
            // Back up to os.tmpdir() (outside plugins root) and synchronize files in-place.
            tmpBackupDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-plugin-backup-'));
            tmpBackupCopy = path.join(tmpBackupDir, 'backup');
            try {
              await fs.cp(destPath, tmpBackupCopy, {
                recursive: true,
                force: true,
                verbatimSymlinks: true,
              });
            } catch (cpErr) {
              const cpCode = cpErr && typeof cpErr === 'object' ? cpErr.code : '';
              if (RETRYABLE_RM_CODES.has(cpCode)) {
                throw createLockError(dirName, cpCode, cpErr, {
                  alreadyDisabled: isOriginallyDisabled,
                  hotDisableAttempted,
                  failedPath: cpErr.path || '',
                  destPath,
                });
              }
              throw cpErr;
            }
            usedInPlaceSync = true;
            inPlaceBackupReady = true;

            const retainedEmptyDirs = [];
            const syncRetries = hotDisableAttempted
              ? Math.min(Math.max(Number(removeRetries) || 0, 0), 8)
              : 4;
            const syncDelayMs = hotDisableAttempted
              ? Math.min(Math.max(Number(removeRetryDelayMs) || 0, 0), 150)
              : 80;
            await synchronizeDirInPlace(sourcePluginRoot, destPath, {
              skipNames: SKIP_COPY_NAMES,
              retainedEmptyDirs,
              retries: syncRetries,
              delayMs: syncDelayMs,
            });
            steps.push({
              phase: 'replace',
              status: 'ok',
              message: isOriginallyDisabled
                ? `Directory handle was watched/locked (${prepCode}); synchronized disabled plugin "${dirName}" in-place.`
                : hotDisableAttempted
                  ? `Directory handle was watched/locked (${prepCode}); synchronized "${dirName}" in-place after hot-disable.`
                  : `Directory handle was watched/locked (${prepCode}); synchronized "${dirName}" in-place.`,
            });
            if (retainedEmptyDirs.length > 0) {
              steps.push({
                phase: 'cleanup',
                status: 'warn',
                message: `Updated cleanly, but ${retainedEmptyDirs.length} obsolete empty folder(s) remained watched by the host and could not be removed yet.`,
              });
            }
          } else {
            throw prepErr;
          }
        }
      }

      if (!usedInPlaceSync) {
        if (effectiveMode === 'link') {
          const linkType = process.platform === 'win32' ? 'junction' : 'dir';
          await fs.symlink(sourcePluginRoot, destPath, linkType);
          steps.push({
            phase: 'install',
            status: 'ok',
            message: `Linked local plugin (${linkType}) -> ${destPath}`,
          });
        } else {
          await copyDirFiltered(sourcePluginRoot, destPath);
          steps.push({
            phase: 'install',
            status: 'ok',
            message: `Installed plugin files to ${destPath}`,
          });
        }
      }

      const meta = {
        dir: dirName,
        name: validation.manifest?.name || dirName,
        displayName: validation.manifest?.displayName || validation.manifest?.name || dirName,
        version: validation.manifest?.version || resolvedVersion || '',
        sourceType: parsed.type,
        rawSource: stripQuotes(source),
        displaySource: parsed.displaySource,
        registry: usedRegistry || (parsed.type === 'npm' ? normalizeRegistryUrl(registry) : ''),
        ref: parsed.ref || ref || '',
        subpath: parsed.subpath || subpath || '',
        mode: effectiveMode,
        scope,
        workspacePath: scope === 'workspace' ? expandHomePath(workspacePath) : '',
        installedAt: new Date().toISOString(),
      };

      if (installRegistry) {
        await installRegistry.record(registryKey(scope, dirName, workspacePath), meta);
      }

      if (backupPath && (await pathExists(backupPath))) {
        await removeBackupWithRetry(backupPath, steps);
      }
      if (externalBackupRoot) {
        await fs.rmdir(externalBackupRoot).catch(() => {});
      }

      let hotReloadResult;
      if (existingStat) {
        const completion = await completeHotReloadUpdate(hotReloadSession, { usedInPlaceSync });
        hotReloadResult = completion.hotReload;
        if (hotReloadResult.reason === 'reenable-failed') {
          finalEnabled = false;
          steps.push({
            phase: 'hot-reload',
            status: 'warn',
            message: hotReloadResult.manualHint,
          });
        } else if (hotReloadResult.reloaded) {
          finalEnabled = hotReloadResult.restoredEnabled ?? true;
          steps.push({
            phase: 'hot-reload',
            status: 'ok',
            message: usedInPlaceSync
              ? `Re-enabled "${dirName}" in config.json after in-place sync to trigger Antigravity hot-reload.`
              : `Re-enabled "${dirName}" in config.json to trigger Antigravity hot-reload.`,
          });
        } else if (hotReloadResult.manualActionRequired) {
          const currentState = await resolveExistingEnabledState(dirName, destPath, { scope });
          finalEnabled = currentState.enabled;
          steps.push({
            phase: 'hot-reload',
            status: 'warn',
            message: hotReloadResult.manualHint,
          });
        } else {
          const currentState = await resolveExistingEnabledState(dirName, destPath, { scope });
          finalEnabled = currentState.enabled;
          if (finalEnabled) {
            hotReloadResult = buildHotReloadResult({
              dirName,
              supported: true,
              attempted: false,
              succeeded: true,
              reloaded: false,
              fallbackUsed: Boolean(usedInPlaceSync),
              manualActionRequired: false,
              method: 'none',
              previousEnabled: false,
              restoredEnabled: true,
              reason: 'ok',
            });
            steps.push({
              phase: 'hot-reload',
              status: 'ok',
              message: `Updated "${dirName}"; updated manifest no longer sets disabled: true, so effective state is now enabled.`,
            });
          } else {
            steps.push({
              phase: 'hot-reload',
              status: 'ok',
              message: existingEnabledState?.hasOverride
                ? `Kept disabled plugin "${dirName}" disabled in config.json.`
                : `Updated disabled plugin "${dirName}" in place; it remains disabled via plugin.json.`,
            });
          }
        }
      } else {
        const currentState = await resolveExistingEnabledState(dirName, destPath, { scope });
        finalEnabled = currentState.enabled;
        hotReloadResult = buildHotReloadResult({
          dirName,
          supported: scope === 'global',
          attempted: false,
          succeeded: true,
          reloaded: false,
          fallbackUsed: false,
          manualActionRequired: false,
          method: 'none',
          previousEnabled: null,
          restoredEnabled: scope === 'global' ? finalEnabled : null,
          reason: 'fresh-install',
        });
      }

      return {
        ok: true,
        overwrote: Boolean(existingStat),
        replacementMode: usedInPlaceSync ? 'in-place' : existingStat ? 'replace' : 'fresh',
        enabled: finalEnabled,
        hotReload: hotReloadResult,
        plugin: {
          dir: dirName,
          customizationUri: `customization://${dirName}`,
          name: meta.name,
          displayName: meta.displayName,
          version: meta.version,
          description: validation.manifest?.description || '',
          path: destPath,
          scope,
          mode: effectiveMode,
          sourceType: parsed.type,
          displaySource: parsed.displaySource,
          components: validation.components,
          warnings: validation.warnings,
        },
        steps,
      };
    } catch (err) {
      let cleanupOk = true;
      let thrownErr = err;

      if (usedInPlaceSync) {
        if (inPlaceBackupReady && tmpBackupCopy && (await pathExists(tmpBackupCopy))) {
          await synchronizeDirInPlace(tmpBackupCopy, destPath, {
            skipNames: new Set(),
            bestEffort: true,
          }).catch(() => {});
        }
        const errCode = err && typeof err === 'object' ? err.code : '';
        if (!err?.locked && RETRYABLE_RM_CODES.has(errCode)) {
          thrownErr = createLockError(dirName, errCode, err, {
            alreadyDisabled: isOriginallyDisabled,
            hotDisableAttempted,
            failedPath: (err && typeof err === 'object' ? err.dest || err.path : '') || '',
            destPath,
          });
        }
      } else if (movedToBackup && backupPath && (await pathExists(backupPath))) {
        if (await pathExists(destPath)) {
          try {
            await removePathSafe(destPath);
          } catch {
            cleanupOk = false;
          }
        }
        if (cleanupOk && !(await pathExists(destPath))) {
          try {
            await moveDirCrossDeviceSafe(backupPath, destPath);
          } catch {
            // Rollback failed; original error is rethrown below
          }
        }
      } else if (
        existingStat?.isSymbolicLink() &&
        removedExisting &&
        previousLinkTarget
      ) {
        if (await pathExists(destPath)) {
          try {
            await removePathSafe(destPath);
          } catch {
            cleanupOk = false;
          }
        }
        if (cleanupOk && !(await pathExists(destPath))) {
          const linkType = process.platform === 'win32' ? 'junction' : 'dir';
          try {
            await fs.symlink(previousLinkTarget, destPath, linkType);
          } catch {
            // Rollback failed; original error is rethrown below
          }
        }
      }

      if (existingStat) {
        await rollbackHotReloadUpdate(hotReloadSession, thrownErr);
      }
      if (externalBackupRoot) {
        await fs.rmdir(externalBackupRoot).catch(() => {});
      }

      throw thrownErr;
    }
    });
  } finally {
    await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    if (tmpBackupDir) {
      await clearReadOnlyRecursive(tmpBackupDir).catch(() => {});
      await fs.rm(tmpBackupDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
    }
  }
}
