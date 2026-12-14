# DSH Time Machine · 时光机

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) Web 增加「时光机」标签。在已经正常结束的用户回合查看影响，再创建独立对话分支。**原会话和后续内容保留，不重发消息，不改工作树。**

![合成会话中的时间线和分支预览](assets/timeline.png)

## 安装

当前适配 **DSH 0.2.2-rc.1 Web**，开发使用 Node.js 24、npm。其他版本尚未验证。使用隔离的测试配置档评估后再接入日常环境。首版没有发布 npm 公共包。

```sh
git clone https://github.com/Facetomyself/dsh-time-machine.git
cd dsh-time-machine
npm ci --ignore-scripts
npm test
npm pack
dsh plugin --profile web add "file:$PWD/dsh-time-machine-0.1.0.tgz"
```

在维护窗口重新加载对应的 Web 配置档。若已有 Web 服务，由服务管理者处理，不要重复启动共享同一数据根的实例。卸载：`dsh plugin --profile web remove dsh-time-machine`。由 DSH 创建的普通分支不依赖本插件继续存在。

## 使用

1. 打开工作区内一个已有会话，进入「时光机」。左侧按最近结束的回合排序，支持搜索轮次和首条用户输入的前 240 个 UTF-16 单元。
2. 选中回合，查看所在工作区、后续轮数、工具调用数、目标阶段和待处理工作。点击「从此处创建分支」并再次确认。分支**包含**这一轮结尾。
3. 返回回执后先确认分支 ID 和验证状态。通过后可手动打开分支，或另行确认归档原会话。归档会取消原会话的置顶，不强停任务。在同一页面的插件生命周期内可从已验证分支返回可用的原会话。跨刷新请从 DSH 侧栏切换。
4. 若挂接失败，保留返回的分支 ID，使用「重新核对」。请求结果不明时先检查侧栏，避免重复创建。分支成功但归档失败，不会删除分支或源记录。

## 安全边界

- 只有当前用户正常结束的普通用户回合可以作为切点。自动回合、出错回合、子代理、未分组、归档、迁移中、未结束或输入尚未处理的记录以查看为主。未结作业、团队任务、审批、目标处于进行中/阻塞或在切点后发生过目标变更时，保守地停止创建。
- 只通过 DSH 现有页面服务和远程接口读取历史、发起分叉及可选归档。没有额外 HTTP 路由、模型工具、外部分析服务或日志文件写入器。预览为日志中用户输入的摘要，不等于当前模型上下文；界面不展示助手内部信息或工具参数。
- 工作区校验基于宿主下发的成员表，且路径要求精确一致。即使磁盘登记存在，常驻服务的路径索引、访问限制和同步延迟仍可导致未分组。插件不会猜测归属、自动认领或直接修改注册表。
- 本版验证分支可读、工作区一致、继承标记及所有继承事件的线上序列化结果相同；不代表所有附件、子任务或服务副作用也被复制。成员数来自历史而非在线队友列表。分支不恢复文件、后台作业、模型配置或外部操作，不主动激活 Goal。自动化目标的持久阶段与运行权限不同。
- 快照固定游标，最多读取 128 页（每页最多 48 条消息）、100000 个事件。超限、缺页和过期状态均停止。提交前复查活动与游标；DSH 0.2.2-rc.1 的分叉和归档不是单个原子事务，请勿在多个窗口同时操作同一会话。

## 验证基线

Node 24.22.2 · Linux arm64 · DSH 0.2.2-rc.1 · JSONL/Zstd。仅使用合成会话。默认测试不需要模型或 DSH；宿主测试需要全局安装 DSH，或设置 `DSH_ROOT` 指向匹配的 `@deepseek-ai/dsh` 包目录。浏览器测试还需要 `dsh` 命令和支持沙箱的 Chromium 可执行文件。

```sh
npm test
npm run test:host
CHROMIUM_BIN=/path/to/chromium npm run test:browser
```

浏览器测试在临时目录设置独立 HOME、DSH_HOME、配置档及工作区，使用随机回环端口和离线占位模型。覆盖视图注册、检索、取消、窄屏、分叉、工作区、可选归档、重启与冷读。不要向测试环境提供真实账号。测试只清理自己创建的临时目录。

## 维护

- `src/history.js`：分页与回合摘要，识别未结事项；`src/actions.js`：分叉、回执核验、可选归档；`src/client.jsx`：Web 标签页。宿主入口为空操作，仅用于 Bundle 注册。
- 每次修改运行 `npm test` 和 `npm run build`。更新 DSH 版本范围前需要重跑宿主与浏览器验收。公开问题请使用合成例子，不上传会话、配置、附件或登录信息。
- 设计参考：[DSH](https://github.com/deepseek-ai/deepseek-harness)、[Message Edit](https://github.com/SpookySandwich/dsh-plugin-message-edit)、[Timeback](https://github.com/ppmchen/dsh-timeback)、[Turn Fork](https://github.com/ruby1304/dsh-turn-fork)。本项目是独立实现，不是上游官方插件。

MIT License.
