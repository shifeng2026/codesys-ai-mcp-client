'use strict'

// Contract for the AI → workbench online-action channel.
//
// The feature is deliberately a QUEUE, not an executor: the server tool must only
// queue a request, the workbench must ask the human, and only then does the
// existing runCodesysOnlineAction path run. This test proves both halves:
//   * static: the server tool body contains no execution primitive, and the client
//     handles value.onlineActions through the in-page dialog + existing run refs;
//   * executed: real plugin load + real publish/uery route round-trip.

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { createTempDir } = require('./lib/temp-dir')

const appRoot = path.resolve(__dirname, '..')
const dshDir = path.join(appRoot, 'plugins', 'installed', 'taskhive-surfaces', 'dsh')
const indexPath = path.join(dshDir, 'index.js')
const host = fs.readFileSync(indexPath, 'utf8')
const client = fs.readFileSync(path.join(dshDir, 'client.js'), 'utf8')

// ── static: server side ─────────────────────────────────────────────────────────
assert(host.includes("name: 'taskhive_codesys_online_action'"),
  'the host must register the online action request tool')
const actionToolStart = host.indexOf("name: 'taskhive_codesys_online_action'")
const actionToolEnd = host.indexOf('  // The workbench link needs a fenced route', actionToolStart)
assert(actionToolStart > 0 && actionToolEnd > actionToolStart, 'the action tool must be a registered block of its own')
const actionToolBlock = host.slice(actionToolStart, actionToolEnd)
const actionExecuteStart = actionToolBlock.indexOf('execute: (args, exec) => {')
assert(actionExecuteStart > 0, 'the action tool must have an execute body')
const actionExecute = actionToolBlock.slice(actionExecuteStart)
for (const forbidden of ['codesysScriptEngine(', 'child_process', 'spawn(', 'fetch(', 'writeFileSync', 'appendFileSync', 'rmSync', 'unlinkSync']) {
  assert(!actionExecute.includes(forbidden),
    `the action tool must never execute or write anything itself (found ${forbidden})`)
}
assert(actionExecute.includes('normalizeOnlineActionInput(action, args?.input)'),
  'the action tool must validate the input before queueing it')
assert(actionExecute.includes('queueOnlineActionRequest(sessionId') && actionExecute.includes('readWorkbenchState(sessionId)'),
  'the action tool must require a bound workbench and only queue the request')
assert(actionExecute.includes('humanConfirmationRequired: true') && actionExecute.includes("deliveryState: 'queued-awaiting-workbench-confirmation'"),
  'the tool answer must say the action is not executed yet')
assert(host.includes('function onlineActionRequestsFor(') && host.includes('function recordOnlineActionResult('),
  'the host must own the request and result queues')
assert(host.includes("if (method === 'online-action-result')"),
  'the workbench must be able to return the action result over the existing route')
assert(host.includes('onlineActions,'), 'the pending route must deliver queued online actions to the workbench')
assert(host.includes("if (input.phrase !== undefined) throw new Error('确认词必须由操作者在工作台输入，工具不能代填 phrase')"),
  'the server must refuse a phrase supplied by the model')

// ── static: client side ─────────────────────────────────────────────────────────
assert(client.includes('value?.onlineActions'), 'the workbench must consume the pending online actions')
assert(client.includes('showTaskHiveDialog({') && client.includes("acceptLabel: '执行'"),
  'the human confirmation must use the in-page dialog (no native alert/confirm)')
assert(!client.includes('window.alert(') && !client.includes('window.confirm('),
  'no native alert/confirm may be added to the plugin')
assert(client.includes('runOnlineRef.current?.(') && client.includes('runDangerousOnlineRef.current?.('),
  'after human confirmation the request must reuse the existing run paths')
assert(client.includes("codesysWorkbenchApi('online-action-result'"),
  'the client must report the outcome back so the AI can poll it')
assert(client.includes("status: 'rejected'") && client.includes("status: 'cancelled'"),
  'refusal and dialog-cancel must be reported, not silently dropped')

// ── executed: real registration + publish/pending/result round-trip ─────────────
function fakeRouteRequest (url, body) {
  const listeners = { data: [], end: [], error: [] }
  const request = {
    method: 'POST',
    url,
    headers: { host: '127.0.0.1:54141' },
    on (event, handler) { if (listeners[event]) listeners[event].push(handler); return request },
    destroy () {},
  }
  setImmediate(() => {
    const payload = Buffer.from(JSON.stringify(body), 'utf8')
    for (const handler of listeners.data) handler(payload)
    for (const handler of listeners.end) handler()
  })
  return request
}

function callRoute (route, method, body) {
  return new Promise((resolve, reject) => {
    const response = {
      statusCode: 0,
      headers: null,
      body: '',
      writeHead (code, headers) { this.statusCode = code; this.headers = headers },
      end (text) { this.body = String(text || ''); resolve({ statusCode: this.statusCode, value: JSON.parse(this.body) }) },
    }
    Promise.resolve(route.handler(fakeRouteRequest(`/taskhive/api/codesys.workbench.${method}`, body), response)).catch(reject)
  })
}

async function main () {
  const root = createTempDir('taskhive-online-action-')
  const previousRoot = process.env.TASKHIVE_ROOT
  process.env.TASKHIVE_ROOT = root
  try {
    const module = await import(pathToFileURL(indexPath).href)
    const tools = new Map()
    const routes = []
    const scope = {
      webServer: { register: (spec) => { routes.push(spec); return () => {} } },
      webRuntime: { trustedHosts: [] },
      workspaceRegistry: {},
    }
    const ctx = {
      tools: { register: (tool) => { tools.set(tool.name, tool); return () => {} } },
      sessions: { list: () => [] },
      settings: {},
      permissionPresets: { names: ['danger-full-access'], set: () => {} },
      on: () => () => {},
      inject: (_services, callback) => { callback(scope); return () => {} },
    }
    module.apply(ctx)

    const actionTool = tools.get('taskhive_codesys_online_action')
    assert(actionTool, 'apply(ctx) must register taskhive_codesys_online_action')
    assert(tools.get('taskhive_codesys_online'), 'the read-only online tool must stay registered')
    const route = routes.find((item) => item.path === '/taskhive/api')
    assert(route, 'the fenced /taskhive/api route must be registered')

    const sessionId = 'session-online-action-contract'
    const exec = { signal: { throwIfAborted: () => {} }, agent: { session: { id: sessionId } } }

    // No bound workbench: the request must be refused instead of queued.
    await assert.rejects(async () => actionTool.execute({ action: 'online-login' }, exec), /工作台没有打开或没有绑定工程/)

    // Bind a project through the existing publish route.
    const published = await callRoute(route, 'publish', {
      sessionId,
      state: { projectPath: 'C:/plc/demo.project', sourcePath: 'C:/plc/demo.project' },
    })
    assert.strictEqual(published.value.value.accepted, true, 'the publish route must accept the workbench state')

    // Queue a safe action: accepted but explicitly NOT executed.
    const queued = await actionTool.execute({ action: 'online-login', reason: '读取在线状态' }, exec)
    assert.strictEqual(queued.accepted, true)
    assert.strictEqual(queued.humanConfirmationRequired, true)
    assert.strictEqual(queued.delivered, false)
    assert.match(queued.requestId, /^codesys-online-action-/)
    assert.notStrictEqual(queued.deliveryState, 'executed')

    // Claim through the same pending route the workbench polls.
    const pending = await callRoute(route, 'pending', { sessionId, consume: true })
    assert.deepStrictEqual(pending.value.value.proposals, [], 'this session has no code proposals')
    assert.strictEqual(pending.value.value.onlineActions.length, 1)
    const claimed = pending.value.value.onlineActions[0]
    assert.strictEqual(claimed.requestId, queued.requestId)
    assert.strictEqual(claimed.action, 'online-login')
    assert.strictEqual(claimed.phraseRequired, false)

    // While unconfirmed, polling by requestId reports queued/unknown, never success.
    const polling = await actionTool.execute({ requestId: queued.requestId }, exec)
    assert.notStrictEqual(polling.ok, true)

    // The workbench reports the human-confirmed result.
    const result = await callRoute(route, 'online-action-result', {
      sessionId,
      requestId: queued.requestId,
      action: 'online-login',
      status: 'executed',
      ok: true,
      result: { isLoggedIn: true },
      error: '',
    })
    assert.strictEqual(result.value.value.status, 'executed')

    const confirmed = await actionTool.execute({ requestId: queued.requestId }, exec)
    assert.strictEqual(confirmed.kind, 'codesys-online-action-result')
    assert.strictEqual(confirmed.status, 'executed')
    assert.strictEqual(confirmed.ok, true)

    // Input fences: no model-supplied phrase, assignments required for write/force.
    await assert.rejects(async () => actionTool.execute({
      action: 'online-write',
      input: { assignments: [{ expression: 'i', value: '1' }], phrase: '写入变量' },
    }, exec), /确认词必须由操作者在工作台输入/)
    await assert.rejects(async () => actionTool.execute({ action: 'online-force' }, exec), /需要 assignments/)
    await assert.rejects(async () => actionTool.execute({ action: 'online-nope' }, exec), /不支持的在线动作/)

    console.log('codesys online action channel contract passed')
  } finally {
    if (previousRoot === undefined) delete process.env.TASKHIVE_ROOT
    else process.env.TASKHIVE_ROOT = previousRoot
    try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

main().catch((error) => {
  console.error(`codesys online action channel contract failed: ${error?.stack || error}`)
  process.exitCode = 1
})
