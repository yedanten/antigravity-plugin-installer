import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

const execFileAsync = promisify(execFile);

/**
 * Build an in-memory .tar.gz buffer using pure Node zlib (ustar format).
 */
export function buildTarGz(entries) {
  const blocks = [];
  for (const { name, content, mode } of entries) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    const header = Buffer.alloc(512, 0);
    header.write(name, 0, Math.min(100, Buffer.byteLength(name)), 'utf8');
    let tarMode = '0000644\0';
    if (typeof mode === 'number') {
      tarMode = `${(mode & 0o7777).toString(8).padStart(7, '0')}\0`;
    } else if (typeof mode === 'string' && mode) {
      tarMode = mode.endsWith('\0') ? mode : `${mode.padStart(7, '0')}\0`;
    }
    header.write(tarMode.slice(0, 8), 100, 8, 'ascii');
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

/**
 * Ephemeral local HTTP mock npm registry bound to 127.0.0.1:0.
 *
 * packages: {
 *   [pkgName]: {
 *     latest: '1.0.0',
 *     versions: {
 *       '1.0.0': [{ name: 'package/plugin.json', content: '...' }, ...]
 *     }
 *   }
 * }
 */
export async function startMockNpmRegistry({ packages = {}, failWithStatus = null } = {}) {
  const pkgMap = new Map(Object.entries(packages));
  let currentFailStatus = failWithStatus;
  const requests = [];

  let baseUrl = '';

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', baseUrl || 'http://127.0.0.1');
    requests.push({ method: req.method, pathname: reqUrl.pathname });

    if (currentFailStatus) {
      res.writeHead(currentFailStatus, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Simulated registry failure HTTP ${currentFailStatus}` }));
      return;
    }

    const tarballPrefix = '/-/tarball/';
    if (reqUrl.pathname.startsWith(tarballPrefix)) {
      const rest = decodeURIComponent(reqUrl.pathname.slice(tarballPrefix.length));
      const lastSlash = rest.lastIndexOf('/');
      if (lastSlash === -1) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const pkgName = rest.slice(0, lastSlash);
      const versionWithExt = rest.slice(lastSlash + 1);
      const version = versionWithExt.replace(/\.tgz$/, '');
      const pkg = pkgMap.get(pkgName);
      const entries = pkg?.versions?.[version];
      if (!entries) {
        res.writeHead(404);
        res.end('Tarball not found');
        return;
      }
      const tgz = buildTarGz(entries);
      res.writeHead(200, {
        'Content-Type': 'application/gzip',
        'Content-Length': String(tgz.length),
      });
      res.end(tgz);
      return;
    }

    const pkgName = decodeURIComponent(reqUrl.pathname.replace(/^\/+/, ''));
    const pkg = pkgMap.get(pkgName);
    if (!pkg) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Package "${pkgName}" not found` }));
      return;
    }

    const versionsDoc = {};
    const versionKeys = Object.keys(pkg.versions || {});
    for (const ver of versionKeys) {
      versionsDoc[ver] = {
        name: pkgName,
        version: ver,
        dist: {
          tarball: `${baseUrl}/-/tarball/${encodeURIComponent(pkgName)}/${encodeURIComponent(ver)}.tgz`,
        },
      };
    }

    const latest = pkg.latest || versionKeys[versionKeys.length - 1] || '1.0.0';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        name: pkgName,
        'dist-tags': { latest },
        versions: versionsDoc,
      }),
    );
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    url: baseUrl,
    port: addr.port,
    requests,
    setFailStatus(status) {
      currentFailStatus = status;
    },
    setPackage(name, pkgDef) {
      pkgMap.set(name, pkgDef);
    },
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

/**
 * Create an offline bare git repo under `sandboxRoot/git-remotes/<owner>/<repo>.git`
 * and configure `<homeDir>/.gitconfig` to rewrite `https://github.com/<owner>/` -> `file://.../`.
 */
export async function createOfflineGitHubRepo({
  rootDir,
  homeDir,
  owner = 'e2e-org',
  repo = 'gh-plugin',
  branch = 'main',
  env = process.env,
  writeWorktree,
}) {
  const remoteBase = path.join(rootDir, 'git-remotes', owner);
  const bareDir = path.join(remoteBase, `${repo}.git`);
  const workDir = path.join(rootDir, 'git-worktrees', `${owner}-${repo}`);

  await fs.mkdir(remoteBase, { recursive: true });
  await fs.mkdir(workDir, { recursive: true });

  await execFileAsync('git', ['init', '--bare', bareDir], { env, windowsHide: true });
  await execFileAsync('git', ['init', '-b', branch, workDir], { env, windowsHide: true });
  await execFileAsync('git', ['config', 'user.name', 'E2E Bot'], { cwd: workDir, env, windowsHide: true });
  await execFileAsync('git', ['config', 'user.email', 'e2e@example.invalid'], {
    cwd: workDir,
    env,
    windowsHide: true,
  });

  if (typeof writeWorktree === 'function') {
    await writeWorktree(workDir);
  }

  await execFileAsync('git', ['add', '-A'], { cwd: workDir, env, windowsHide: true });
  await execFileAsync('git', ['commit', '-m', 'Initial commit'], {
    cwd: workDir,
    env,
    windowsHide: true,
  });
  await execFileAsync('git', ['remote', 'add', 'origin', bareDir], {
    cwd: workDir,
    env,
    windowsHide: true,
  });
  await execFileAsync('git', ['push', '-u', 'origin', branch], {
    cwd: workDir,
    env,
    windowsHide: true,
  });

  const remoteBaseUrl = `${pathToFileURL(remoteBase).href.replace(/\/+$/, '')}/`;
  const gitConfigPath = path.join(homeDir, '.gitconfig');
  const existingGitConfig = await fs.readFile(gitConfigPath, 'utf8').catch(() => '');
  const insteadOfBlock = `[url "${remoteBaseUrl}"]\n\tinsteadOf = https://github.com/${owner}/\n`;
  if (!existingGitConfig.includes(insteadOfBlock)) {
    await fs.writeFile(gitConfigPath, `${existingGitConfig}\n${insteadOfBlock}`, 'utf8');
  }

  return {
    githubUrl: `https://github.com/${owner}/${repo}`,
    bareDir,
    workDir,
    async commitAndPush(updateFn, message = 'Update commit') {
      await updateFn(workDir);
      await execFileAsync('git', ['add', '-A'], { cwd: workDir, env, windowsHide: true });
      await execFileAsync('git', ['commit', '-m', message], {
        cwd: workDir,
        env,
        windowsHide: true,
      });
      await execFileAsync('git', ['push', 'origin', branch], {
        cwd: workDir,
        env,
        windowsHide: true,
      });
    },
  };
}
