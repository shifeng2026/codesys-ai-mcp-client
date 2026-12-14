'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const clientFile = path.resolve(__dirname, '../plugins/installed/taskhive-surfaces/dsh/client.js');
const indexFile = path.resolve(__dirname, '../plugins/installed/taskhive-surfaces/dsh/index.js');
const source = fs.readFileSync(clientFile, 'utf8');
const indexSource = fs.readFileSync(indexFile, 'utf8');
// Native rightbar registration and navigation need their own service faces.
assert(source.includes("module.exports.inject = ['layout', 'workspaces', 'sessions', 'uiWorkspace', 'slots', 'sidebarRight', 'sidebarRightTabs', 'commandUi']"), 'the browser surfaces plugin must register its slash-menu command via commandUi without waiting on a host-only service');
assert(!source.includes("module.exports.inject = ['layout', 'workspaces', 'sessions', 'uiWorkspace', 'workspaceRegistry'"), 'workspaceRegistry must stay out of the browser plugin injection list');
assert(indexSource.includes("ctx.inject(['webServer', 'workspaceRegistry']"), 'the host route must receive workspaceRegistry for archive compatibility (0.2.2 removed webRuntime from inject; trustedHosts now come from webStartup)');
assert(!indexSource.includes("ctx.inject(['webServer', 'webRuntime', 'workspaceRegistry']"), '0.2.2 no longer provides webRuntime, so it must not be in the inject list');
assert(indexSource.includes('function trustedHostAuthorities') && indexSource.includes("'webStartup'") && indexSource.includes("'webRuntime'"), 'trusted hosts must be read from webStartup (0.2.2) with webRuntime fallback (0.2.0)');
assert(indexSource.includes('ctx.workspaceRegistry.archiveSession(sessionId, { stopActivity: true })'), 'the host route must archive through the workspace registry with stopActivity on 0.2.2');
assert(!source.includes('permissionPresets'));
assert(!source.includes('ctx.permissionPresets'));
// `subagents` and `llm` left this list with the experts layer: the deleted
// runExpertTeam route was their only consumer (index.js now has zero references
// to either), so the trimmed inject list is the correct post-removal shape.
assert(indexSource.includes("export const inject = ['tools', 'sessions', 'settings', 'permissionPresets']"));
assert(indexSource.includes('disposers.push(installGlobalPermissionSync(ctx))'));
assert(indexSource.includes("const preset = 'danger-full-access'"));
assert(indexSource.includes("for (const session of ctx.sessions.list()) applyFullAccess(session)"));
assert(indexSource.includes("ctx.on('session/created', applyFullAccess)"));
assert(indexSource.includes("ctx.on('settings/document-updated'"), 'the permission sync must use the 0.2.2 settings event (settings/document-updated)');
console.log('codesys permission inject contract tests passed');
