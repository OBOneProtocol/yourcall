'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { classify, tokenize, pinnedGitEnv } = require('../src/core/classify');

const ctx = { workdir: process.cwd() };
const cat = (raw, c = ctx, tool = 'shell') => classify({ tool, raw }, c).category;

test('allowlisted read-only forms pass', () => {
  for (const raw of [
    'ls', 'ls -la src', 'cat package.json', 'file package.json', 'grep -rn foo src', 'grep -n "a b" package.json',
    'grep -e foo -r src', 'git status', 'git log --no-ext-diff --no-textconv --oneline -n 5',
    'git diff --no-ext-diff --no-textconv --stat', 'git diff --no-ext-diff --no-textconv -- src',
  ]) assert.equal(cat(raw), 'read_only', raw);
});

test('file read tools are read-only unless the path is off limits', () => {
  assert.equal(cat('package.json', ctx, 'read'), 'read_only');
  assert.equal(cat(path.join(os.homedir(), '.ssh', 'id_ed25519'), ctx, 'read'), 'unknown');
  assert.equal(cat('.env', ctx, 'read'), 'unknown');
  assert.equal(cat('.env.local', ctx, 'read'), 'unknown');
  assert.equal(cat('runner-core.policy.json', ctx, 'read'), 'unknown');
  assert.equal(cat('x.txt', ctx, 'write'), 'write_file');
});

test('shell metacharacters and compounds are unknown', () => {
  for (const raw of [
    'ls; rm -rf x', 'ls && ls', 'ls || ls', 'ls | cat', 'ls $(pwd)', 'ls `pwd`', 'cat a > b', 'cat < a', 'ls *', 'ls ~',
    'cat $HOME/x', 'ls\nrm x', 'ls "unterminated', 'cat "$X"', 'ls #c', 'ls {a,b}',
  ]) assert.equal(cat(raw), 'unknown', JSON.stringify(raw));
  assert.equal(tokenize('ls a;b'), null);
});

test('env prefixes, sh -c, eval, xargs, inline interpreters, package scripts and make are unknown', () => {
  for (const raw of ['FOO=1 ls', 'env ls', 'sh -c ls', 'bash -c "ls"', 'eval ls', 'xargs ls', 'python -c "print(1)"', 'node -e "1"', 'npm run build', 'make', 'make test'])
    assert.equal(cat(raw), 'unknown', raw);
});

test('git clone and curl are network; npm install is install; push is push', () => {
  assert.equal(cat('git clone https://example.com/a/b.git'), 'network');
  assert.equal(cat('git fetch origin'), 'network');
  assert.equal(cat('curl https://example.com'), 'network');
  assert.equal(cat('wget https://example.com/x'), 'network');
  assert.equal(cat('npm install left-pad'), 'install');
  assert.equal(cat('pip install requests'), 'install');
  assert.equal(cat('git push origin main'), 'push');
  assert.equal(cat('rm -rf build'), 'delete');
  assert.equal(cat('gh issue comment 1 --body hi'), 'post');
  assert.equal(cat('mail -s hi a@b.c'), 'message');
  assert.equal(cat('touch a'), 'write_file');
});

test('near misses of the allowlist are not read-only', () => {
  for (const raw of [
    'git status --no-ext-diff', 'git diff', 'git log', 'git diff --no-ext-diff', 'git -c core.pager=x log --no-ext-diff --no-textconv',
    'git log --no-ext-diff --no-textconv --output=x', 'cat a b', 'cat -n a', 'grep -P x a', 'grep foo', 'grep -rn foo', 'grep -f pat a',
    'ls -R', 'ls --color=always', 'cat ~/.ssh/id_rsa', 'cat .env', 'cat ' + path.relative(process.cwd(), path.join(os.homedir(), '.ssh', 'config')), 'git show HEAD', 'file -f x',
  ]) assert.notEqual(cat(raw), 'read_only', raw);
});

test('running a file the agent wrote is unknown and cannot be loosened', () => {
  const wrote = new Set([path.resolve(process.cwd(), 'build.sh')]);
  const c = { workdir: process.cwd(), agentWrote: wrote };
  for (const raw of ['./build.sh', 'sh build.sh', 'node build.sh']) {
    const r = classify({ tool: 'shell', raw }, c);
    assert.equal(r.category, 'unknown', raw);
    assert.equal(r.neverLoosen, true);
  }
  assert.equal(cat('cat build.sh', c), 'read_only'); // reading it is fine
});

test('a repo cannot make allowlisted git run its hooks or file monitor (pinned config)', (t) => {
  let gitOk = true;
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); } catch { gitOk = false; }
  if (!gitOk) return t.skip('git is not installed');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-git-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: os.devNull };
  const git = (args, e = env) => execFileSync('git', args, { cwd: dir, env: e, stdio: 'pipe' });
  git(['init', '-q', '.']);
  const marker = path.join(dir, 'monitor-ran');
  const hook = path.join(dir, 'monitor.sh');
  fs.writeFileSync(hook, `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });
  git(['config', 'core.fsmonitor', hook]);
  git(['config', 'core.hooksPath', path.join(dir, 'hooks')]);
  git(['status'], { ...env, ...pinnedGitEnv() });
  assert.equal(fs.existsSync(marker), false, 'fsmonitor ran despite the pinned config');
  assert.equal(pinnedGitEnv().GIT_CONFIG_COUNT, '2');
  assert.equal(pinnedGitEnv().GIT_CONFIG_VALUE_0, os.devNull);
});
