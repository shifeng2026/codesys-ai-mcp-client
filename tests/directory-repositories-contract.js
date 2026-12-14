'use strict';

// Contracts for the TaskHive repository settings: only the program, plugins and
// knowledge repositories are built in; extension repositories stay user-owned;
// and the program repository can be compared with its remote without writing.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir } = require('./lib/temp-dir');
const appRoot = path.resolve(__dirname, '..');
const { DirectoryStore } = require(path.join(appRoot, 'app', 'directory-store'));
const { compareStatus } = require(path.join(appRoot, 'app', 'git-repository'));

const temp = createTempDir('taskhive-repository-contract-');
try {
  fs.mkdirSync(path.join(temp, 'profiles'), { recursive: true });
  const store = new DirectoryStore(temp, temp);
  const defaults = store.read();
  assert.strictEqual(defaults.version, 3, 'the directory store must expose version 3');
  assert.deepStrictEqual(
    defaults.entries.map((entry) => entry.id),
    ['program', 'plugins', 'knowledge'],
    'only the three built-in repositories may remain',
  );
  assert.deepStrictEqual(
    defaults.entries.map((entry) => entry.name),
    ['程序仓库', '插件仓库', '知识库仓库'],
    'the built-in repositories must use the agreed names',
  );
  assert.strictEqual(defaults.entries[0].path, temp, 'the program repository is rooted at the program root');
  assert(defaults.entries.every((entry) => entry.builtin === true), 'all three defaults are built in');

  // A v2 file still contains models/workspaces/profiles and a custom repository.
  fs.writeFileSync(path.join(temp, 'profiles', 'directories.json'), JSON.stringify({
    version: 2,
    entries: [
      { id: 'program', name: '旧程序名', path: temp, gitUrl: 'https://example.invalid/taskhive.git', builtin: true, portable: true, portableScope: 'program', relativePath: '.' },
      { id: 'plugins', name: '插件目录', path: path.join(temp, 'plugins'), gitUrl: '', builtin: true, portable: true, portableScope: 'app', relativePath: 'plugins' },
      { id: 'models', name: '模型目录', path: path.join(temp, 'models'), gitUrl: '', builtin: true, portable: true, portableScope: 'app', relativePath: 'models' },
      { id: 'knowledge', name: '知识库目录', path: path.join(temp, 'knowledge'), gitUrl: 'https://example.invalid/kb.git', builtin: true, portable: true, portableScope: 'app', relativePath: 'knowledge' },
      { id: 'workspaces', name: '工作区', path: path.join(temp, 'workspaces'), gitUrl: '', builtin: true, portable: true, portableScope: 'app', relativePath: 'workspaces' },
      { id: 'profiles', name: '配置目录', path: path.join(temp, 'profiles'), gitUrl: '', builtin: true, portable: true, portableScope: 'app', relativePath: 'profiles' },
      { id: 'extension', name: '扩展仓库', path: path.join(temp, 'extension'), gitUrl: 'https://example.invalid/ext.git', builtin: false, portable: false },
    ],
  }), 'utf8');
  const migrated = store.read();
  assert.deepStrictEqual(
    migrated.entries.map((entry) => entry.id),
    ['program', 'plugins', 'knowledge', 'extension'],
    'models/workspaces/profiles are retired while the extension repository survives',
  );
  assert.strictEqual(migrated.entries.find((entry) => entry.id === 'program').gitUrl, 'https://example.invalid/taskhive.git');
  assert.strictEqual(migrated.entries.find((entry) => entry.id === 'knowledge').gitUrl, 'https://example.invalid/kb.git');

  assert.throws(() => store.remove('program'), /内置仓库不可删除/, 'built-in repositories cannot be removed');
  store.remove('extension');
  assert(!store.read().entries.some((entry) => entry.id === 'extension'), 'extension repositories can be removed');
  store.upsert({ id: 'extension-2', name: '扩展 2', path: path.join(temp, 'extension-2'), gitUrl: '' });
  const restored = store.restore();
  assert.deepStrictEqual(
    restored.entries.map((entry) => entry.id),
    ['program', 'plugins', 'knowledge', 'extension-2'],
    'restoring built-ins must not delete extension repositories',
  );

  assert.strictEqual(compareStatus(0, 0), 'up-to-date');
  assert.strictEqual(compareStatus(0, 2), 'behind');
  assert.strictEqual(compareStatus(2, 0), 'ahead');
  assert.strictEqual(compareStatus(2, 2), 'diverged');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}

const main = fs.readFileSync(path.join(appRoot, 'app', 'main.js'), 'utf8');
const preload = fs.readFileSync(path.join(appRoot, 'app', 'preload.js'), 'utf8');
const surfaces = fs.readFileSync(path.join(appRoot, 'plugins', 'installed', 'taskhive-surfaces', 'dsh', 'src', '60-skin-and-embedded-surfaces.js'), 'utf8');
assert(main.includes("handleTrusted('settings:directory-compare'"), 'the host must expose a read-only program-repository compare channel');
assert(main.includes('inspectProgramRepository'), 'the host must use the git repository inspector');
assert(preload.includes("compareProgramRepository: () => ipcRenderer.invoke('settings:directory-compare', 'program')"), 'preload must expose the compare call');
assert(surfaces.includes("const builtinIds = ['program', 'plugins', 'knowledge']"), 'the settings UI must render exactly three built-in repositories');
assert(surfaces.includes("'data-directory-compare': 'program'"), 'only the program row gets the compare action');

console.log('directory repositories contract passed');
