'use strict';

// Read-only program-repository inspection. The renderer may only ask about the
// built-in `program` entry; the path is resolved from DirectoryStore in main.
// Every git call is passed as an argv array (never a shell command) and fetch is
// the only network operation. No working-tree file is changed here.

const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);
const GIT_ENV = Object.freeze({
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GCM_INTERACTIVE: 'never',
  GIT_OPTIONAL_LOCKS: '0',
});

function lines(value) {
  return String(value || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function compareStatus(ahead, behind) {
  const localAhead = Math.max(0, Number(ahead) || 0);
  const remoteAhead = Math.max(0, Number(behind) || 0);
  if (!localAhead && !remoteAhead) return 'up-to-date';
  if (!localAhead && remoteAhead) return 'behind';
  if (localAhead && !remoteAhead) return 'ahead';
  return 'diverged';
}

async function runGit(cwd, args, timeout = 15000) {
  const result = await execFileAsync('git', ['-C', cwd, ...args], {
    windowsHide: true,
    timeout,
    maxBuffer: 2 * 1024 * 1024,
    env: GIT_ENV,
  });
  return String(result.stdout || '').trim();
}

function failure(reason, message, extra = {}) {
  return {
    ok: false,
    reason,
    message,
    checkedAt: new Date().toISOString(),
    ...extra,
  };
}

async function inspectProgramRepository(entry) {
  if (!entry || entry.id !== 'program') throw new Error('只允许检查程序仓库');
  const rawPath = String(entry.path || '').trim();
  if (!rawPath || !path.isAbsolute(rawPath)) throw new Error('程序仓库路径必须是绝对路径');
  const cwd = path.resolve(rawPath);
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    return failure('path-missing', '程序仓库路径不存在', { path: cwd });
  }

  let isWorkTree = false;
  try {
    isWorkTree = (await runGit(cwd, ['rev-parse', '--is-inside-work-tree'])) === 'true';
  } catch (error) {
    if (error?.code === 'ENOENT') return failure('git-unavailable', '未找到 git 命令，请先安装 Git');
    return failure('not-git', '程序目录不是 Git 仓库（或当前路径不可访问）', { path: cwd });
  }
  if (!isWorkTree) return failure('not-git', '程序目录不是 Git 仓库', { path: cwd });

  let branch = '';
  try { branch = await runGit(cwd, ['branch', '--show-current']); } catch { /* detached or no branches */ }

  let remotes = [];
  try { remotes = lines(await runGit(cwd, ['remote'])); } catch { /* no remotes */ }
  const remote = remotes.includes('origin') ? 'origin' : (remotes[0] || '');
  if (!remote) return failure('no-remote', '程序仓库还没有配置远端', { path: cwd, branch });
  let remoteUrl = '';
  try { remoteUrl = await runGit(cwd, ['remote', 'get-url', remote]); } catch { /* optional display field */ }

  let upstream = '';
  try {
    upstream = await runGit(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  } catch { /* fall back to remote/branch after the fetch below */ }

  // Fetch is the only network step. It is deliberately explicit (button press)
  // and bounded; a missing credential returns a message instead of hanging.
  try {
    await runGit(cwd, ['fetch', '--prune', remote], 60000);
  } catch (error) {
    const detail = String(error?.stderr || error?.message || error).replace(/\s+/g, ' ').trim().slice(0, 300);
    return failure('fetch-failed', `拉取远端信息失败：${detail || '请检查 Git 凭据/网络'}`, { path: cwd, branch, remote, remoteUrl, upstream });
  }

  // A repository that has a remote but no configured upstream can still be
  // compared with its same-named remote branch once that branch has been
  // fetched (common after the first `git push` without `-u`).
  if (!upstream && branch) {
    const candidate = `${remote}/${branch}`;
    try {
      await runGit(cwd, ['rev-parse', '--verify', '--quiet', candidate]);
      upstream = candidate;
    } catch { /* no matching remote branch */ }
  }

  if (!upstream) {
    return failure('no-upstream', '程序仓库没有可对比的远端分支（请先 push 并设置 upstream）', {
      path: cwd, branch, remote, remoteUrl,
    });
  }

  let counts = [];
  try {
    counts = lines(await runGit(cwd, ['rev-list', '--left-right', '--count', `HEAD...${upstream}`]))
      .join(' ').split(/\s+/).map((value) => Number(value) || 0);
  } catch (error) {
    return failure('compare-failed', `读取提交差异失败：${String(error?.message || error).slice(0, 200)}`, {
      path: cwd, branch, remote, remoteUrl, upstream,
    });
  }
  const ahead = counts[0] || 0;
  const behind = counts[1] || 0;
  const commits = [];
  const changedFiles = [];
  try {
    if (behind > 0) {
      const log = lines(await runGit(cwd, ['log', '--format=%h%x09%s', '--no-decorate', '-n', '20', `HEAD..${upstream}`]));
      for (const line of log) {
        const [sha, ...subject] = line.split('\t');
        commits.push({ sha: sha || '', subject: subject.join('\t') });
      }
      const diff = lines(await runGit(cwd, ['diff', '--name-status', `HEAD...${upstream}`]));
      for (const line of diff.slice(0, 40)) {
        const [status, ...fileParts] = line.split('\t');
        changedFiles.push({ status: status || '', path: fileParts.join('\t') });
      }
    }
  } catch { /* commit/diff details are best effort; counts are authoritative */ }

  return {
    ok: true,
    checkedAt: new Date().toISOString(),
    path: cwd,
    branch,
    remote,
    remoteUrl,
    upstream,
    ahead,
    behind,
    status: compareStatus(ahead, behind),
    commits,
    changedFiles,
  };
}

module.exports = { inspectProgramRepository, compareStatus };
