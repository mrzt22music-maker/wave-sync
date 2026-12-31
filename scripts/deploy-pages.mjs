#!/usr/bin/env node
// Build the site and publish dist/ to the gh-pages branch (GitHub Pages: Deploy from a branch).
//
// Why a branch deploy instead of GitHub Actions? It needs no workflow scope on the GitHub token
// and no CI minutes: `npm run deploy` builds locally and force-pushes the static output to
// gh-pages. The working tree and main history stay untouched; the throwaway repo lives in .tmp/.

import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, '.tmp', 'deploy-pages');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

function run(cmd, args, cwd, { inherit = false, shell = false } = {}) {
  return execFileSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    shell,
    stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
  });
}

function git(args, cwd, opts) {
  return run('git', args, cwd, opts);
}

const remote = git(['remote', 'get-url', 'origin'], root).trim();
const branch = process.env.DEPLOY_BRANCH || 'gh-pages';
const userName = git(['config', 'user.name'], root).trim() || 'Wave Sync Deploy';
const userEmail = git(['config', 'user.email'], root).trim() || 'deploy@users.noreply.github.com';

console.log('Building dist/ ...');
run(npm, ['run', 'build'], root, { inherit: true, shell: process.platform === 'win32' });
if (!existsSync(join(root, 'dist', 'index.html'))) {
  console.error('Build did not produce dist/index.html');
  process.exit(1);
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
cpSync(join(root, 'dist'), outDir, { recursive: true });
writeFileSync(join(outDir, '.nojekyll'), '');

git(['init', '-b', branch], outDir);
git(['config', 'user.name', userName], outDir);
git(['config', 'user.email', userEmail], outDir);
git(['add', '-A', '-f'], outDir);
git(['commit', '-m', `Deploy ${new Date().toISOString()}`], outDir);
console.log(`Pushing ${branch} to ${remote} ...`);
git(['push', '--force', remote, `${branch}:${branch}`], outDir, { inherit: true });
rmSync(outDir, { recursive: true, force: true });
const slug = remote.replace(/^.*github\.com[/:]/, '').replace(/\.git$/, '');
console.log(`Done. Make sure GitHub Pages serves "${branch}" from ${slug} (live URL: https://${slug.split('/')[0]}.github.io/${slug.split('/')[1]}/).`);
