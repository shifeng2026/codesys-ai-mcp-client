# taskhive-plugins

TaskHive 的插件源码仓库，独立于主程序仓库 `taskhive`。

这个仓库必须放在主程序的固定位置才能被运行时发现：

```text
<TaskHive 根目录>\resources\app\plugins
```

## 与主程序仓库的关系

- `taskhive` 主程序仓库通过 `.gitignore` 排除 `resources/app/plugins/`
- 本仓库是**独立 Git 仓库**，不是 submodule
- 主程序运行时会读取这里的插件清单和 `installed/` 目录
- 单独更新本仓库即可更新插件，不需要更新主程序仓库
- 两边分别 commit、分别 push

## 目录结构

```text
plugins\
├─ catalog.json                     插件目录/索引
├─ catalog-shared.js                目录共用的清单解析
├─ manager.js                       插件安装/状态管理
├─ installed\
│  ├─ taskhive-surfaces\            TaskHive 主要 DSH 界面插件
│  │  ├─ package.json
│  │  ├─ cordis.patch.yml           DSH 插件补丁
│  │  └─ dsh\
│  │     ├─ index.js                主进程工具注册
│  │     ├─ client.js               构建产物：DSH 客户端 bundle
│  │     └─ src\                    客户端源码分片
│  ├─ codesys-monitor\              CODESYS 监视/脚本引擎
│  ├─ knowledge-base\               知识库插件声明
│  ├─ dsh-genui\                    DSH 生成式界面插件
│  └─ plugin-manager\               插件管理声明
├─ backups\                         本地备份（不跟踪）
├─ staging\                         安装暂存（不跟踪）
├─ codesys\                         本地 CODESYS 状态（不跟踪）
└─ runtimes\                        本地运行时（不跟踪）
```

## 安装/使用

把仓库 clone 到主程序的插件目录：

```powershell
$TaskHiveRoot = Join-Path $env:USERPROFILE 'TaskHive'
git clone git@github.com:PaysonZhao/taskhive-plugins.git `
  "$TaskHiveRoot\resources\app\plugins"
```

主程序启动时会读取 `catalog.json` 和 `installed/*`。更新插件后重启 TaskHive，或按插件支持的方式重新加载。

## 修改 DSH 插件界面

`taskhive-surfaces/dsh/src/` 是客户端源码分片。修改后必须在主程序的 `resources\app` 目录重新构建：

```powershell
cd "$TaskHiveRoot\resources\app"

# 生成 installed/taskhive-surfaces/dsh/client.js
node tools\build-client-bundle.js --write

# 校验 bundle 与 src 一致
node tools\build-client-bundle.js --check
```

`client.js` 是构建产物，但被仓库跟踪，因为 TaskHive 便携包直接加载它；提交插件源码时应同时提交更新后的 `client.js`。

## 测试

插件相关的契约测试在主程序仓库中：

```powershell
cd "$TaskHiveRoot\resources\app"
npm test
```

## 约束

- 不提交 `backups/`、`staging/`、`node_modules/`、日志和本地 CODESYS 状态
- 不提交用户数据、模型密钥或任何本机绝对路径
- 修改插件清单后确认 `catalog.json` 与 `installed/` 目录一致
- 插件代码更新后不要忘记重建客户端 bundle
