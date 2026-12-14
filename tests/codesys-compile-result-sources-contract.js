'use strict'
// T230 契约：编译结果的**取数**必须两条通道各自可用，任何一条断了都要被另一条救回，
// 两条都断时必须由冷进程兜底 —— 绝不允许再把"读不到"直接当成"无法判定"就收场。
//
// 现场报障（用户原话）：「为什么之前修复过现在依然这样」——
// 「TaskHive 离线编译（全量重建）」永远「无法判定编译结果」：
//   [Info] 无法判定编译结果：CODESYS 输出里没有可解析的汇总行（N错误,N警告），
//          且没有错误明细；原始输出已完整保留，请勿按"编译成功"处理。
//
// 真因是**取数**，不是解析（上一轮修的恰恰是解析与显示）：
//   · Python 侧的消息 API 调用签名全错：把字符串 'Compiler'/'Build' 当类别传给
//     get_message_objects（CODESYS 直接抛 "GUID 应包含带 4 个短划线的 32 位数"），
//     又用了不存在的 "全部严重度" 枚举值 —— 异常被裸 except 吞掉 ⇒ 结构化消息恒为空；
//   · 常驻 worker 的编译汇总行只存在于 stdio 日志的**新增字节**里，而现场那三份日志
//     从创建起就是 0 字节（CODESYS 进程却真的编译了 8–10 秒）。
// 两条通道同时为空 ⇒ unknown。本契约同时钉住取数（①）与兜底（③④），并钉住现场第二处
// 实证缺陷：两个引擎实例共用一个 worker 目录会互删对方的交换文件（⑤）。
//
// 生产端 = `plugins/installed/codesys-monitor/scriptengine.cjs`（生成的 Python + 宿主）。
// 常量桩说明：doctor 被桩成 **process.execPath** —— `coldCompileAvailable()` 只要求
// "可执行文件真实存在"，而本契约的冷进程走注入的 runProcess 仿真器，不会真去 spawn。

const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { EventEmitter } = require('node:events')
const { createTempDir } = require('./lib/temp-dir')

const enginePath = path.join(__dirname, '..', 'plugins', 'installed', 'codesys-monitor', 'scriptengine.cjs')
const engineModule = require(enginePath)
const { CodesysScriptEngine } = engineModule

const BUILD_ACTIONS = new Set(['build', 'rebuild', 'apply-and-build'])
const roots = []
function makeRoot () {
  const root = createTempDir('taskhive-compile-sources-')
  roots.push(root)
  fs.mkdirSync(path.join(root, 'logs'), { recursive: true })
  return root
}
function findPython () {
  for (const candidate of [['python'], ['py', '-3'], ['python3']]) {
    const probe = spawnSync(candidate[0], [...candidate.slice(1), '--version'], { stdio: 'ignore' })
    if (probe.status === 0) return candidate
  }
  return null
}
function argValue (argv, prefix) {
  const found = (argv || []).find((item) => String(item).startsWith(prefix))
  return found ? String(found).slice(prefix.length).replace(/^"|"$/g, '') : ''
}

// ── 常驻 worker 仿真器：**从不**写控制台日志（现场就是 0 字节），只在结果里给消息 ──────
function makeWorkerEmulator (state) {
  state.commands = []
  state.spawns = 0
  let held = ''
  const spawner = function spawnProcess (_exePath, argv) {
    const scriptPath = argValue(argv, '--runscript=')
    const workDir = path.dirname(scriptPath)
    const token = path.basename(scriptPath).replace(/^offline-worker-/, '').replace(/\.py$/, '')
    state.spawns += 1
    const commandPath = path.join(workDir, `offline-command-${token}.json`)
    const readyPath = path.join(workDir, `offline-ready-${token}.json`)
    const child = new EventEmitter()
    child.pid = 8100 + state.spawns
    child.exitCode = null
    child.killed = false
    child.kill = () => { child.killed = true; child.exitCode = 1; child.emit('exit', 1, null) }
    let seen = 0
    const timer = setInterval(() => {
      if (child.exitCode !== null) { clearInterval(timer); return }
      let command = null
      try { command = JSON.parse(fs.readFileSync(commandPath, 'utf8')) } catch { return }
      if (!command || Number(command.seq) <= seen) return
      seen = Number(command.seq)
      const seq = Number(command.seq)
      const request = command.request || {}
      const action = String(request.action || '')
      state.commands.push({ action, seq, request, heldBefore: held })
      const payload = {
        ok: true,
        action,
        safetyMode: 'isolated-offline-project-only',
        projectPath: request.projectPath || '',
        workerSeq: seq,
        phaseMs: { openMs: 0, applyMs: 0, saveMs: 0, buildMs: 120, treeMs: 0 },
      }
      if (action === 'release-project') {
        held = ''
        payload.released = true
        payload.stillOpen = false
      } else if (request.projectPath) {
        held = request.projectPath
        payload.heldProjectPath = request.projectPath
        payload.openReused = 1
      }
      if (BUILD_ACTIONS.has(action)) {
        payload.messages = Array.isArray(state.persistentMessages) ? state.persistentMessages : []
        payload.phaseMs.buildMs = 120
      }
      // 可选：把同一份编译"也"打到控制台日志上 —— 真实机器上两条通道经常同时有内容，
      // 契约②要证明那种情况下**不会**把每一行显示两遍。
      if (state.consoleLines && BUILD_ACTIONS.has(action)) {
        try { fs.appendFileSync(path.join(workDir, 'offline-worker.stdout.log'), `${state.consoleLines.join('\n')}\n`, 'utf8') } catch { /* dir cleaned */ }
      }
      try {
        fs.mkdirSync(path.dirname(command.resultPath), { recursive: true })
        fs.writeFileSync(command.resultPath, JSON.stringify(payload), 'utf8')
      } catch { /* dir cleaned */ }
    }, 4)
    child.on('exit', () => clearInterval(timer))
    setTimeout(() => { try { fs.writeFileSync(readyPath, JSON.stringify({ ok: true, pid: child.pid }), 'utf8') } catch { /* dir cleaned */ } }, 4)
    return child
  }
  spawner.state = state
  return spawner
}

// ── 冷进程（单发）仿真器：模拟"管道里能抓到编译汇总行"的那条真机路径 ────────────────────
function makeColdRunner (state) {
  return async function runProcess (_exePath, argv) {
    const scriptPath = argValue(argv, '--runscript=')
    const runDir = path.dirname(scriptPath)
    state.coldRuns += 1
    state.coldRunDirs.push(runDir)
    assert(fs.existsSync(scriptPath), 'the cold run must write its one-process script first')
    try {
      // 真实脚本会自己把 result.json 写出来；这里照做，否则收尾会按"进程失败"处理。
      fs.writeFileSync(path.join(runDir, 'result.json'), JSON.stringify({
        ok: true,
        action: state.coldAction || 'rebuild',
        safetyMode: 'isolated-offline-project-only',
        projectPath: state.projectPath || '',
        messages: [],
        phaseMs: { openMs: 9000, applyMs: 0, saveMs: 0, buildMs: 5000, treeMs: 0 },
      }), 'utf8')
    } catch { /* best effort */ }
    return { stdout: '', stderr: state.coldConsole || '' }
  }
}

function makeEngine (root, state) {
  const engine = new CodesysScriptEngine(root, {
    persistentScriptEngine: true,
    offlineSpawnProcess: makeWorkerEmulator(state),
    runProcess: makeColdRunner(state),
    offlineWorkerLog: () => {},
  })
  // 真实存在的可执行文件（本契约不会真的 spawn 它：冷路径走注入的 runProcess）。
  engine.doctor = () => ({ ready: true, exePath: process.execPath, version: 'contract', profile: 'CODESYS V3.5 SP20 Patch 4' })
  return engine
}

function makeJob (root) {
  const jobDir = path.join(root, 'workspaces', 'codesys-scriptengine', 'jobs', 'contract-job')
  fs.mkdirSync(jobDir, { recursive: true })
  const project = path.join(jobDir, 'working.project')
  fs.writeFileSync(project, Buffer.alloc(64 * 1024, 0x42))
  return { jobDir, project, request: { action: 'rebuild', projectPath: project } }
}

// 现场真机的编译消息（中文形态；对象通道的 text 不带 '编译: Text: C0:' 前缀）。
const REAL_MESSAGES = [
  { severity: 'Info', text: '------ 开始构建应用程序 Device.Application -------' },
  { severity: 'Info', text: '代码典型化...' },
  { severity: 'Info', text: '其他代码检查...' },
  { severity: 'Info', text: '其他代码检查完成-0 个错误' },
  { severity: 'Info', text: '编译完成 -- 0错误,0警告' },
]

// ── ① 生成的 Python 用真实签名取消息，损坏的调用形状一个都不许回来 ─────────────────────
function verifyGeneratedPython (report) {
  const dir = createTempDir('taskhive-compile-sources-py-')
  roots.push(dir)
  const single = engineModule.buildOfflineActionScript(path.join(dir, 'request.json'), path.join(dir, 'result.json'))
  const worker = engineModule.buildPersistentOfflineWorkerScript(path.join(dir, 'work'), { runToken: '-deadbeef' })
  fs.writeFileSync(path.join(dir, 'single.py'), single, 'utf8')
  fs.writeFileSync(path.join(dir, 'worker.py'), worker, 'utf8')
  for (const [name, text] of [['single.py', single], ['worker.py', worker]]) {
    assert(text.includes('def collect_build_messages():'), `${name}: the message collector must exist`)
    assert(text.includes('system.get_message_categories()'), `${name}: categories must be enumerated (the only real way to get a category GUID)`)
    assert(text.includes('MESSAGE_SEVERITY_LEVELS'), `${name}: the severity mapping must be data, not a guess`)
    assert(text.includes('system.get_message_objects('), `${name}: message objects must be requested`)
    assert(text.includes('system.get_messages('), `${name}: the string form must remain as a fallback`)
    assert(!text.includes("get_message_objects('Compiler'"), `${name}: a string category makes CODESYS throw "GUID 应包含带 4 个短划线的 32 位数" — it must never come back`)
    assert(!text.includes('Severity.All') && !text.includes('Severity.Any'), `${name}: Severity has no All/Any member in SP20`)
    assert(!text.includes('get_message_objects(None'), `${name}: there is no overload without a category`)
    assert(text.includes("result['messageApi']"), `${name}: what the message API returned must travel with the result (no silent empty list)`)
  }
  const python = findPython()
  if (python) {
    for (const name of ['single.py', 'worker.py']) {
      const compile = spawnSync(python[0], [...python.slice(1), '-m', 'py_compile', path.join(dir, name)], { stdio: 'inherit' })
      assert.strictEqual(compile.status, 0, `${name} must compile`)
    }
  }
  report.python = { compiled: Boolean(python) }
}

// ── ② 结构化消息单独就够：控制台 0 字节时也必须判出真实结果 ────────────────────────────
async function caseMessagesAloneAreEnough (report) {
  const root = makeRoot()
  const state = { persistentMessages: REAL_MESSAGES, coldRuns: 0, coldRunDirs: [] }
  const engine = makeEngine(root, state)
  const job = makeJob(root)
  const evidence = await engine.invokeOfflineScript('rebuild', job.jobDir, job.request, 30000, undefined, null)
  const payload = evidence.payload || {}
  assert(evidence.compile, 'a compile family action must always come back structured')
  assert.strictEqual(evidence.compile.succeeded, true,
    `a real summary inside the structured messages must decide the result even with no console output (got ${JSON.stringify({ succeeded: evidence.compile.succeeded, messages: evidence.compile.summary })})`)
  assert.strictEqual(evidence.compile.errorCount, 0, 'the compiler said 0 errors')
  assert.strictEqual(evidence.compile.warningCount, 0, 'the compiler said 0 warnings')
  assert.strictEqual(evidence.compile.errorCountSource, 'codesys-summary', 'the count must come from the compiler summary line')
  assert.strictEqual(payload.consoleCapture.source, 'persistent-log', 'this run went through the persistent worker')
  assert.strictEqual(payload.consoleCapture.stderrChars, 0, 'the worker console log is empty on purpose (the field disk symptom)')
  assert.strictEqual(payload.consoleCapture.detailSource, 'structured-messages', 'the detail list came from the structured messages')
  assert.strictEqual(state.coldRuns, 0, 'when the structured messages decide it, no cold retry may be paid')
  assert(engine.workerRoot.includes(`pid-${process.pid}`),
    `the worker exchange directory must be isolated per engine process (got ${engine.workerRoot})`)
  await engine.stopOfflineWorker('contract')
  report.messagesAlone = { succeeded: evidence.compile.succeeded, coldRuns: state.coldRuns, workerRoot: path.basename(engine.workerRoot) }
}

// ── ②b 两条通道**同时**都有这次编译 ⇒ 只能显示一份（同一行不许在明细里出现两遍）──────────
async function caseBothChannelsNeverDouble (report) {
  const root = makeRoot()
  const state = {
    persistentMessages: REAL_MESSAGES,
    consoleLines: [
      '编译: Text: C0: ------ 开始构建应用程序 Device.Application -------',
      '编译: Text: C0: 代码典型化...',
      '附加代码检查: Text: SA0: 其他代码检查...',
      '附加代码检查: Text: SA0: 其他代码检查完成-0 个错误',
      '编译: Text: C0: 编译完成 -- 0错误,0警告',
    ],
    coldRuns: 0,
    coldRunDirs: [],
  }
  const engine = makeEngine(root, state)
  const job = makeJob(root)
  const evidence = await engine.invokeOfflineScript('rebuild', job.jobDir, job.request, 30000, undefined, null)
  const payload = evidence.payload || {}
  const texts = (payload.messages || []).map((item) => String(item.text || ''))
  assert.strictEqual(payload.consoleCapture.detailSource, 'structured-messages',
    'when both channels carry the same build, exactly one channel is used')
  assert.strictEqual(texts.length, REAL_MESSAGES.length,
    `the same build must not be listed twice (both channels carry it) — got ${texts.length} detail lines, expected ${REAL_MESSAGES.length}`)
  assert.strictEqual(texts.filter((text) => text.includes('编译完成 -- 0错误,0警告')).length, 1,
    'the summary line must appear exactly once in the detail list')
  assert.strictEqual(texts.filter((text) => text.startsWith('编译: Text: C0: 编译完成')).length, 0,
    'the console-prefixed twin of the same lines must not be appended on top')
  assert.strictEqual(evidence.compile.succeeded, true, 'the result stays determinate')
  assert.strictEqual(state.coldRuns, 0, 'no retry is needed')
  await engine.stopOfflineWorker('contract')
  report.noDouble = { lines: texts.length, detailSource: payload.consoleCapture.detailSource }
}

// ── ③ 两条通道都空 ⇒ 冷进程重编兜底；④ 兜底也拿不到 ⇒ 仍然 unknown ─────────────────────
async function caseColdRetryRescues (report) {
  const root = makeRoot()
  const state = {
    persistentMessages: [],
    coldConsole: '编译: Text: C0: 编译完成 -- 0错误,2警告\n',
    coldRuns: 0,
    coldRunDirs: [],
  }
  const engine = makeEngine(root, state)
  const job = makeJob(root)
  const startedAt = Date.now()
  const evidence = await engine.invokeOfflineScript('rebuild', job.jobDir, job.request, 30000, undefined, null)
  const payload = evidence.payload || {}
  assert.strictEqual(evidence.coldRetry, true, 'the cold single-process retry is the fallback and must be reported on the evidence')
  assert.strictEqual(evidence.compile.succeeded, true, 'the retry produced the real summary, so the result is determinate')
  assert.strictEqual(evidence.compile.warningCount, 2, `the retry summary says 2 warnings (got ${evidence.compile.warningCount})`)
  assert.strictEqual(evidence.compile.errorCountSource, 'codesys-summary', 'the retry count must come from the compiler summary line')
  assert.strictEqual(state.coldRuns, 1, 'exactly one cold retry is paid')
  assert.strictEqual(payload.consoleCapture.source, 'cold-pipe', 'the evidence must say the body came from the cold pipe')
  assert(payload.consoleCapture.stderrChars > 0, 'the cold pipe really carried the console text')
  // 兜底之前必须让常驻 worker 放开工程文件，否则冷进程在 Windows 上打不开同一个工程。
  const releaseIndex = state.commands.findIndex((item) => item.action === 'release-project')
  assert(releaseIndex >= 0,
    `the held project must be released before the cold retry (served: ${state.commands.map((item) => item.action).join(', ')})`)
  makeJob(root) // 不新增 job，这里只是确认 job 目录仍可用
  // 兜底成功之后，本会话后续编译直接走冷进程：不再先白花一次常驻尝试。
  const persistentBefore = state.commands.length
  const second = await engine.invokeOfflineScript('rebuild', job.jobDir, job.request, 30000, undefined, null)
  assert.strictEqual(second.compile.succeeded, true, 'the second compile is determinate too')
  assert.strictEqual(second.coldRetry, undefined, 'the second compile must not need a retry (it starts cold)')
  assert.strictEqual(state.commands.length, persistentBefore, 'after the fallback, compile actions must not touch the persistent worker')
  assert.strictEqual(state.coldRuns, 2, 'the second compile is a cold run as well')
  assert(engine.compileColdUntil > startedAt, 'the cold-compile circuit breaker must be armed')
  await engine.stopOfflineWorker('contract')
  report.coldRetry = { warnings: evidence.compile.warningCount, coldRuns: state.coldRuns, released: releaseIndex >= 0 }
}

async function caseBothChannelsEmptyStaysUnknown (report) {
  const root = makeRoot()
  const state = { persistentMessages: [], coldConsole: '', coldRuns: 0, coldRunDirs: [] }
  const engine = makeEngine(root, state)
  const job = makeJob(root)
  const evidence = await engine.invokeOfflineScript('rebuild', job.jobDir, job.request, 30000, undefined, null)
  assert.strictEqual(state.coldRuns, 1, 'the fallback is attempted once even when it cannot help')
  assert(evidence.coldRetry && evidence.coldRetry.attempted === true && evidence.coldRetry.ok === false,
    'a failed fallback must be recorded on the evidence instead of looking like it never happened')
  assert.strictEqual(evidence.compile.succeeded, null, 'both channels empty ⇒ unknown, never "passed"')
  assert.strictEqual(evidence.compile.errorCount, null, 'unknown must never be flattened to 0')
  assert.strictEqual(evidence.compile.errorCountSource, 'unknown', 'the source must stay honest')
  const texts = (evidence.payload.messages || []).map((item) => String(item.text || ''))
  assert(texts.some((text) => text.includes('无法判定编译结果')),
    'the guard note must still reach the workbench when both channels are empty')
  await engine.stopOfflineWorker('contract')
  report.bothEmpty = { coldRuns: state.coldRuns, succeeded: evidence.compile.succeeded }
}

// ── ⑤ apply-and-build **不**重跑：它已经把改动提交了，重跑会把改动再应用一遍 ──────────────
// （它靠 ② 那条结构化消息通道；真机验证里现场那份代码就是被那条通道救回来的。）
async function caseApplyAndBuildNeverReruns (report) {
  const root = makeRoot()
  const state = { persistentMessages: [], coldConsole: '编译: Text: C0: 编译完成 -- 0错误,0警告\n', coldRuns: 0, coldRunDirs: [] }
  const engine = makeEngine(root, state)
  const job = makeJob(root)
  const request = {
    action: 'apply-and-build',
    projectPath: job.project,
    includeTree: false,
    changes: [{ operation: 'update-text', objectName: 'PLC_PRG', implementation: 'x := 2;' }],
  }
  const evidence = await engine.invokeOfflineScript('apply-and-build', job.jobDir, request, 30000, undefined, null)
  assert.strictEqual(state.coldRuns, 0,
    'apply-and-build must never be re-run by the cold fallback — that would apply the already committed edits a second time')
  assert.strictEqual(evidence.compile.succeeded, null, 'without both channels it honestly stays unknown')
  await engine.stopOfflineWorker('contract')
  report.applyAndBuild = { coldRuns: state.coldRuns, succeeded: evidence.compile.succeeded }
}

async function main () {
  const report = {}
  verifyGeneratedPython(report)
  await caseMessagesAloneAreEnough(report)
  await caseBothChannelsNeverDouble(report)
  await caseColdRetryRescues(report)
  await caseBothChannelsEmptyStaysUnknown(report)
  await caseApplyAndBuildNeverReruns(report)
  process.stdout.write(
    'codesys compile result sources contract passed ' +
    `(structured messages alone decide a compile when the worker console is empty ` +
    `(cold retries=${report.messagesAlone.coldRuns}); ` +
    `both channels carrying the same build still list every line once (lines=${report.noDouble.lines}); ` +
    `both channels empty ⇒ one cold retry rescues it (warnings=${report.coldRetry.warnings}, release before retry=${report.coldRetry.released}) ` +
    `and a failed retry stays 未知; apply-and-build never re-runs (cold retries=${report.applyAndBuild.coldRuns}); ` +
    `worker exchange dir is per engine process (${report.messagesAlone.workerRoot}); ` +
    `generated python uses get_message_categories + real severity mapping, python compiled=${report.python.compiled})\n`,
  )
}

main()
  .then(() => { for (const root of roots) { try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* best effort */ } } process.exit(0) })
  .catch((error) => {
    for (const root of roots) { try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* best effort */ } }
    console.error(`codesys compile result sources contract failed: ${error.message}`)
    process.exit(1)
  })
