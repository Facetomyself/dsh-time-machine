# DSH Time Machine · 时光机

[DeepSeek Harness Web](https://github.com/deepseek-ai/deepseek-harness) 的时间线、版本树、跨会话书签、归档管理与本地文件检查点。**创建对话分支不修改原会话，不重发消息，不回滚工程文件。**

[下载 1.2.1](https://github.com/Facetomyself/dsh-time-machine/releases/tag/v1.2.1) · [文件快照](docs/files.md) · [会话备份与离线诊断](docs/audit.md) · [变更记录](CHANGELOG.md)

## 直接在对话中回溯

把鼠标移到消息旁，在复制按钮附近找到带逆时针时钟的「回溯到此处」。键盘可用 Tab 聚焦、Enter 打开、Esc 取消。点击只会打开预览，不需要进入管理页。

![消息操作栏](assets/inline.png)

- **你的消息 → 回溯并编辑**：保留到上一完整回合，新分支的空输入框带回这一条消息的文字和附件，不会自动发送。第一轮没有可继承的对话，使用同一工作区的新空白会话。已清空的历史队列与已清除的目标不带入，也不创建虚构的树节点。创建前仍检查当前活动、队列、目标和工作区；第一轮末尾的分支不适用此例外。
- **助手回复 → 回溯并继续**：保留到所选回答结束，在新分支接着聊。仅原会话保留后续内容。使用「返回原会话」切回。
- **确认前**：核对回合号、工作区与保留范围。两条路径均不修改原会话或磁盘文件。归属未核实不自动切换；收到不完整回执时先按 ID 核对，不能盲目重试。

![聊天内回溯确认](assets/rewind.png)

DSH 0.2.2-rc.1 的用户消息操作栏没有独立列表接口，插件从官方用户消息扩展位仅向同一气泡的操作栏挂载按钮。没有来源标识的老消息、共享访客、自动或插队输入不提供用户侧按钮；不按文字猜位置。单条输入可带文件和图片，也支持只有附件的消息。多条输入或未知内容不会回填。对已停止、出错、中断的普通提问，仍可在提问旁回到发送前；要保留部分进展，选择「从此轮末尾分支」。原始状态不改为成功，未处理的工作不会重跑。新输入框已有内容、附件或队列时不覆盖。首轮返回关联仅在当前页面生效。单独的「时光机」页仍可进行历史浏览和管理。

### 带附件回溯

![附件预览和选择](assets/attachments.png)

在原用户消息旁打开回溯，核对文件名和大小。默认选中「带回全部附件」。确认后，插件调用 DSH 同源会话导出接口，仅请求当前会话，不含子会话。完整导出包会传到当前浏览器内存。插件仅提取选中消息引用的成员，逐件核对字节数和 SHA-256，再创建目标会话。ZIP 附件按文件原样传递，不展开其中内容。图片使用宿主已保存的版本，可能与最初上传前的图片不同。

核验成功后，DSH 原生输入框会重新上传附件。等附件上传完成再发送。读取或校验失败时留在预览里，可重试。目标输入框已有内容时保留现有草稿。如果上传失败，在输入框内使用原生重试。回填期间请保持页面打开，附件草稿不保证刷新后仍在。旧版已发送的消息不会被追溯修改，需要从仍含附件的原始消息重新回溯。

只有你主动取消勾选后，才显示「仅回填文字」并跳过导出。纯附件消息不能取消勾选。限制为一次最多 32 个附件、合计 64 MiB、当前会话 ZIP32 导出包最多 128 MiB 和 10000 个成员。需要站点的导出和上传权限、浏览器安全上下文、Web Crypto 与原生 deflate-raw 解压支持。不会把附件内容写进插件本地索引。

交互参考了 [Orca 的回溯入口](https://github.com/stablyai/orca/blob/c5624c1773069208fbf74cf099fa181c92856a31/src/renderer/src/components/native-chat/messages/actions/NativeChatRewindAction.tsx) 和 [确认流程](https://github.com/stablyai/orca/blob/c5624c1773069208fbf74cf099fa181c92856a31/src/renderer/src/components/native-chat/messages/actions/NativeChatRewindDialog.tsx)。这里通过 DSH 原生分支实现，不丢弃原会话。


## 安装与升级

实测版本：**DSH Web 0.2.2-rc.1**、Node.js 24、Linux arm64。其他 DSH 版本未经验证；不要强制忽略版本要求。发行包预含编译好的浏览器插件和三个独立 CLI，无运行时 npm 依赖。使用 GitHub Releases，不依赖 npm 公共包名。

```sh
# 在干净目录下载，SHA256SUMS 与安装包须来自同一版本。
base=https://github.com/Facetomyself/dsh-time-machine/releases/download/v1.2.1
curl -fLO "$base/dsh-time-machine-1.2.1.tgz"
curl -fLO "$base/SHA256SUMS"
sha256sum -c SHA256SUMS && dsh plugin --profile web add "file:$PWD/dsh-time-machine-1.2.1.tgz"
```

安装前请备份配置档，并确认没有需要保护的运行任务。保留本地安装包路径；在维护窗口由服务管理者重新加载对应配置档，不要重复启动共享生产数据根的实例。升级旧版使用相同包名。卸载：`dsh plugin --profile web remove dsh-time-machine`。普通会话与原生分支不会随插件卸载而删除。需要回退插件版本时，重新安装先前核验的发行包，不要覆盖会话目录。

文件操作是**可选的本地功能**。要在终端使用短命令，在相同安装包目录运行 `npm install --prefix "$HOME/.local" --ignore-scripts --no-audit --no-fund ./dsh-time-machine-1.2.1.tgz`，使用 `$HOME/.local/node_modules/.bin/` 下的命令或将该目录加入 PATH。仅装 Web 插件不代表 CLI 在当前终端的 PATH 中。源码使用者也可直接通过 `node` 执行 `bin/` 下的相应脚本。

## 五个视图

### 时间线

![时间线和分支预览](assets/timeline.png)

搜索回合号或第一条用户输入的前 240 个 UTF-16 单元。查看分支点、之后的工具调用数、目标、未结工作。选择「从此处创建分支」会**包含**选中回合的结尾。分支创建后重新读取工作区成员、继承标记、原分支和新分支的事件前缀，再提供打开或单独确认归档原会话的操作。未收到可靠回执时，先核对已有分支 ID，不要重复提交。

「编辑为草稿」只复制普通回合中唯一一条纯文本用户输入，最多 65536 个 UTF-16 单元，排除多消息、附件和自动回合。修改只在弹窗临时保留；自行复制、选择目标并发送。不会原地改写助手回复、历史或工具结果。

### 版本树

![合成会话版本树](assets/versions.png)

从已核验关系导航，给分支重命名，按结束顺序比较同一工作区两个会话的轮次、用户摘要、结束方式和工具调用数。摘要相同不代表全部历史相同。树仅记录本插件在本浏览器同源下核验过的关系，不猜测既有分支的血缘；未记录的普通会话可手选对比。名称由 DSH 保存。

### 进度与书签

自动列出每十轮、目标阶段变化、异常结束、最近闭合回合；书签可带最多 120 个字符的简短备注。工作区用户在这里跨会话定位已保存的书签；若宿主切回对话页，重新打开「时光机」查看定位。仅定位，不代表任务已执行，不恢复后台进程。已归档的会话先在会话中心恢复。

### 文件检查点

![本地差异与文件选择](assets/files.png)

在目标工程根目录运行 `dsh-time-snapshot save` 或 `dsh-time-watch`，将单条保存或差异 JSON 回执导入网页，选择要恢复的文件。网页展示当前文件到快照的差异，**仅生成命令**；在终端再次确认并执行。更改选区需要重新预览。恢复会先保存选区保护副本，单文件原子替换，多文件不是整体事务。Git 项目记录 HEAD 和选中文件的工作树内容，不更改索引或分支。没有历史快照就不能重建过去的文件。

```sh
# 下面的 ID 和回合仅为示例。使用网页生成的参数可关联当前回合。
dsh-time-snapshot save --session demo_1 --turn 7 -- src/main.js notes.md
dsh-time-snapshot list
# 可选：前台轮询，每 30 秒一次，含初始副本最多 20 份，Ctrl+C 停止。
dsh-time-watch --interval 30 --max 20 --session demo_1 --turn 7 -- src/main.js notes.md
```

自动模式每次只对变更后的文件集生成一条 JSON 记录；不监控未选文件，空闲时持续等待，默认不安装常驻进程。间隔 1–3600 秒，最多 1–20 个快照。多条输出是 JSONL，网页一次接收一份 JSON。回合是标签，不表示文件一定来自该时刻。快照明文保存在本机私有目录，建议使用者定期手动核对容量。文件类型、大小、权限、回执摘要和撤销流程见[操作手册](docs/files.md)。

### 会话中心

![会话归档和诊断](assets/center.png)

检索标题、工作区、ID 和书签，按归档、书签或异常筛选；检查当前宿主可见的会话历史，导出不含消息正文的诊断 JSON。可单独归档或解归档，不永久删除。归档会取消置顶，不强停任务。未分组、路径不一致和格式待核对分别提示，不直接改登记文件。宿主未列出的损坏文件无法通过网页枚举。

使用 [dsh-time-audit](docs/audit.md) 对可信静止快照执行私有备份、独立帧校验、原生发现、冷读、目标回放和尾部检查。回执可导入同一会话的诊断视图，或交给维护者的恢复流程处理。回执是本地说明，不是签名证书。工具不自动覆盖线上记录。侧栏分组、物理日志健康和运行资格分别验证。

## 限制与隐私

- 浏览器仅在 DSH 自有服务的权限范围内操作。分支要求有明确的结束记录，允许完成、已停止、出错和中断。目标自动回合可在安全边界保留历史，不生成用户草稿。未知结束原因、分支合成收尾与阻塞回合只读。运行中、未结作业/团队任务/审批、排队输入、未分组、迁移、当前或切点目标进行中、阻塞或未知时限制回溯。原会话与切点的目标均为「已完成」或「无」时，可跨越后续目标变更。分支保留切点当时的目标，之后的变更只留在原会话。暂停状态只允许未跨越目标变更的切点。成员计数是历史信息，并非实时团队存活探测。
- 会话历史读取固定游标，最多 128 页、每页 48 条消息、累计 100000 个事件。超限时停止，不截断后宣称完整。无跨窗口原子锁，避免同时操作同一会话。文件回滚不撤销远端、数据库和其他外部副作用。
- 版本关联、书签备注和文件快照 ID 只放在本浏览器该站点的 localStorage。不要在备注中写敏感内容；同一浏览器来源内的其他使用者可能访问这些数据。清除网站数据会丢失本地索引，不删除宿主上的会话和终端快照。网页不保存聊天正文、工具参数或差异全文到该索引，不增设文件写入 HTTP 接口。

## 开发与维护

```sh
git clone https://github.com/Facetomyself/dsh-time-machine.git
cd dsh-time-machine
npm ci --ignore-scripts
npm test
npm run test:host
npm pack
CHROMIUM_BIN=/path/to/chromium TM_PACKAGE="$PWD/dsh-time-machine-1.2.1.tgz" npm run test:browser
TM_FIRST_FILE=1 CHROMIUM_BIN=/path/to/chromium TM_PACKAGE="$PWD/dsh-time-machine-1.2.1.tgz" npm run test:browser
TM_SECOND_FILE=1 CHROMIUM_BIN=/path/to/chromium TM_PACKAGE="$PWD/dsh-time-machine-1.2.1.tgz" npm run test:browser
TM_FIRST_FILE=1 TM_TEXT_ONLY=1 CHROMIUM_BIN=/path/to/chromium TM_PACKAGE="$PWD/dsh-time-machine-1.2.1.tgz" npm run test:browser
TM_STOPPED=auto CHROMIUM_BIN=/path/to/chromium TM_PACKAGE="$PWD/dsh-time-machine-1.2.1.tgz" npm run test:browser
TM_HISTORY=1 CHROMIUM_BIN=/path/to/chromium TM_PACKAGE="$PWD/dsh-time-machine-1.2.1.tgz" npm run test:browser
TM_INLINE=1 CHROMIUM_BIN=/path/to/chromium TM_PACKAGE="$PWD/dsh-time-machine-1.2.1.tgz" npm run test:browser
```

测试仅使用合成记录。附件集成测试用 Python 3 标准库生成示例 ZIP。宿主测试使用已安装的 DSH，或设置 `DSH_ROOT` 为安装包目录。Web 测试需要 `dsh` 命令和支持沙箱的 Chromium；临时 HOME、DSH_HOME、配置档和工作区彼此独立。测试实例只听回环随机端口，关闭后以同一测试根重启检查。设置 `TM_PACKAGE` 会从本地发行包离线安装而不是链接开发目录。安装范围变化前重新验收。提交问题请使用最小合成样本，不要附上真实日志或登录信息。

设计参考：[DSH](https://github.com/deepseek-ai/deepseek-harness)、[Message Edit](https://github.com/SpookySandwich/dsh-plugin-message-edit)、[Timeback](https://github.com/ppmchen/dsh-timeback)、[Turn Fork](https://github.com/ruby1304/dsh-turn-fork)。独立社区项目，MIT 许可。
