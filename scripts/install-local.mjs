#!/usr/bin/env node
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installPlugin } from '../server/installer.mjs';
import { validatePluginDir } from '../server/validator.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

export const INCLUDE_FILES = [
  'plugin.json',
  'mcp_config.json',
  'README.md',
  'README.zh-CN.md',
  'CHANGELOG.md',
  'LICENSE',
];
export const INCLUDE_DIRS = ['assets', 'server', 'skills'];

async function copyRecursive(src, dest) {
  await fs.mkdir(dest, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === '.DS_Store' || entry.name === 'Thumbs.db') continue;
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      await copyRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      await fs.copyFile(srcPath, destPath);
    }
  }
}

export async function stageDeployablePlugin(repoRoot = REPO_ROOT) {
  const stageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-plugin-stage-'));
  for (const file of INCLUDE_FILES) {
    const src = path.join(repoRoot, file);
    try {
      await fs.copyFile(src, path.join(stageDir, file));
    } catch {
      // Optional doc file
    }
  }
  for (const dir of INCLUDE_DIRS) {
    const src = path.join(repoRoot, dir);
    await copyRecursive(src, path.join(stageDir, dir));
  }
  return stageDir;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const stageDir = await stageDeployablePlugin(REPO_ROOT);
  try {
    const validation = await validatePluginDir(stageDir, { strict: true });
    if (!validation.valid) {
      console.error('Validation failed:\n- ' + validation.errors.join('\n- '));
      process.exit(1);
    }

    const result = await installPlugin({
      source: stageDir,
      sourceType: 'local',
      mode: 'copy',
      scope: 'global',
      targetDirName: validation.manifest.name,
      overwrite: true,
      hotReload: true,
      pluginRoot: '',
    });

    const reloadNote = result.hotReload?.reloaded
      ? `hot-reloaded (${result.hotReload.method})`
      : result.replacementMode;
    console.log(
      `Synced "${validation.manifest.name}" v${validation.manifest.version} -> ${result.plugin.path} [${reloadNote}]`,
    );
    if (result.hotReload?.manualActionRequired && result.hotReload.manualHint) {
      console.log(`Note: ${result.hotReload.manualHint}`);
    }
  } finally {
    await fs.rm(stageDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
