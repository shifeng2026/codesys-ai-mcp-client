const fs = require('fs');
const path = require('path');
const { readJson, writeJson } = require('./atomic-json');

// Three built-in repositories only. `models`, `workspaces` and `profiles` were
// runtime directories, not repositories, and only made the settings page noisy.
const DEFAULTS = Object.freeze([
  ['program', '程序仓库', 'program', '.'],
  ['plugins', '插件仓库', 'app', 'plugins'],
  ['knowledge', '知识库仓库', 'app', 'knowledge'],
]);
const BUILTIN_IDS = Object.freeze(DEFAULTS.map(([id]) => id));
const STORE_VERSION = 3;
const RETIRED_BUILTIN_IDS = Object.freeze(['models', 'workspaces', 'profiles']);

function validGitUrl(value) {
  const text = String(value || '').trim();
  return !text || /^(?:https?:\/\/|ssh:\/\/|git:\/\/|git@[^:]+:|file:\/\/).+/i.test(text);
}

class DirectoryStore {
  constructor(root, programRoot = root, options = {}) {
    this.root = path.resolve(root);
    this.programRoot = path.resolve(programRoot);
    // Damage to this file is reported through the caller's bootstrap log rather
    // than being silently absorbed, because "restored to defaults" and "the
    // user really has no custom directories" must not look the same.
    this.onProblem = typeof options.onProblem === 'function' ? options.onProblem : null;
    this.file = path.join(this.root, 'profiles', 'directories.json');
    if (!fs.existsSync(this.file)) this.write(this.defaults());
  }

  portablePath(scope, relativePath) {
    return path.resolve(scope === 'program' ? this.programRoot : this.root, relativePath);
  }

  defaults() {
    return {
      version: STORE_VERSION,
      entries: DEFAULTS.map(([id, name, portableScope, relativePath]) => ({
        id,
        name,
        path: this.portablePath(portableScope, relativePath),
        gitUrl: '',
        builtin: true,
        portable: true,
        portableScope,
        relativePath,
      })),
    };
  }

  normalizeEntry(entry, defaultsById) {
    if (!entry || typeof entry !== 'object') return null;
    const id = String(entry.id || '').trim();
    if (!id) return null;
    const builtin = entry.builtin === true && defaultsById.has(id) && !RETIRED_BUILTIN_IDS.includes(id);
    const fallback = builtin ? defaultsById.get(id) : null;
    const portable = builtin && entry.portable === true ? true : entry.portable === true && !builtin;
    const out = {
      ...(fallback || {}),
      ...entry,
      id,
      builtin,
      name: String((builtin && fallback?.name) || entry.name || fallback?.name || id).trim().slice(0, 80),
      gitUrl: String(entry.gitUrl || fallback?.gitUrl || '').trim(),
      portable,
    };
    if (!out.path || !path.isAbsolute(String(out.path))) {
      if (fallback) out.path = fallback.path;
      else return null;
    } else {
      out.path = path.resolve(String(out.path));
    }
    if (out.portable) {
      if (!out.portableScope || !out.relativePath) {
        out.portable = false;
        delete out.portableScope;
        delete out.relativePath;
      } else {
        out.path = this.portablePath(out.portableScope, out.relativePath);
      }
    } else {
      delete out.portableScope;
      delete out.relativePath;
    }
    return out;
  }

  normalizePortable(value) {
    if (!value || !Array.isArray(value.entries)) return this.defaults();
    const defaults = new Map(this.defaults().entries.map((entry) => [entry.id, entry]));
    const seen = new Set();
    const entries = [];
    for (const raw of value.entries) {
      if (raw?.id === 'videoModels') continue;
      if (raw?.builtin === true && RETIRED_BUILTIN_IDS.includes(String(raw.id))) continue;
      const entry = this.normalizeEntry(raw, defaults);
      if (!entry || seen.has(entry.id)) continue;
      seen.add(entry.id);
      entries.push(entry);
    }
    // A removed built-in may still be missing from an older file; recreate it.
    for (const id of BUILTIN_IDS) {
      if (seen.has(id)) continue;
      const entry = defaults.get(id);
      if (entry) entries.push(entry);
    }
    entries.sort((left, right) => {
      const leftIndex = BUILTIN_IDS.indexOf(left.id);
      const rightIndex = BUILTIN_IDS.indexOf(right.id);
      if (leftIndex >= 0 && rightIndex >= 0) return leftIndex - rightIndex;
      if (leftIndex >= 0) return -1;
      if (rightIndex >= 0) return 1;
      return left.name.localeCompare(right.name, 'zh-CN');
    });
    return { version: STORE_VERSION, entries };
  }

  // A missing file falls back to the defaults (first run); a damaged file is
  // quarantined and recovered from the last good generation instead of being
  // silently replaced by defaults that the next save would then persist.
  read() {
    return this.normalizePortable(readJson(this.file, this.defaults(), {
      label: '目录配置 profiles/directories.json',
      onProblem: this.onProblem,
    }));
  }

  // Written through a temp file + rename so an interrupted save cannot truncate
  // the directory list.
  write(value) {
    writeJson(this.file, value);
    return this.normalizePortable(value);
  }

  validate(input, currentId = '') {
    const id = String(input.id || currentId || '').trim().replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 64);
    const name = String(input.name || '').trim().slice(0, 80);
    const rawPath = String(input.path || '').trim();
    if (!path.isAbsolute(rawPath)) throw new Error('目录路径必须是绝对路径');
    const target = path.resolve(rawPath);
    const gitUrl = String(input.gitUrl || '').trim();
    if (!id || !name) throw new Error('目录项需要有效 ID、名称和绝对路径');
    if (!validGitUrl(gitUrl)) throw new Error('Git 地址必须是 HTTPS、SSH、git@ 或 file URL');
    return { id, name, path: target, gitUrl };
  }

  upsert(input) {
    const state = this.read();
    const priorId = String(input.previousId || input.id || '');
    const normalized = this.validate(input, priorId);
    if (normalized.id !== priorId && state.entries.some((entry) => entry.id === normalized.id)) throw new Error('目录 ID 已存在');
    const index = state.entries.findIndex((entry) => entry.id === priorId);
    const prior = index >= 0 ? state.entries[index] : null;
    if (prior?.builtin === true && normalized.id !== prior.id) throw new Error('内置仓库的 ID 不可修改');
    const pathChanged = prior && path.resolve(prior.path).toLowerCase() !== normalized.path.toLowerCase();
    const entry = {
      ...(prior || {}),
      ...normalized,
      builtin: prior?.builtin === true,
      portable: prior?.portable === true && !pathChanged,
      updatedAt: new Date().toISOString(),
    };
    if (!entry.portable) {
      delete entry.portableScope;
      delete entry.relativePath;
    }
    if (index >= 0) state.entries[index] = entry; else state.entries.push(entry);
    this.write(state);
    return this.read();
  }

  remove(id) {
    const key = String(id || '');
    if (BUILTIN_IDS.includes(key)) throw new Error('内置仓库不可删除');
    const state = this.read();
    const index = state.entries.findIndex((entry) => entry.id === key);
    if (index < 0) throw new Error('目录项不存在');
    state.entries.splice(index, 1);
    this.write(state);
    return this.read();
  }

  // Reset only the three built-ins; user-added extension repositories survive.
  restore() {
    const current = this.read();
    const defaults = this.defaults();
    const custom = current.entries.filter((entry) => entry.builtin !== true);
    this.write({ version: STORE_VERSION, entries: [...defaults.entries, ...custom] });
    return this.read();
  }
}

module.exports = { DirectoryStore, DEFAULTS, BUILTIN_IDS, RETIRED_BUILTIN_IDS, STORE_VERSION, validGitUrl };
