# 本地文件检查点

在要保护的**工作区根目录**运行 `dsh-time-snapshot`。源码示例用 `node bin/snapshots.mjs`；操作另一个工作区时，使用已安装的命令或指向可信脚本的绝对路径，不要先切到插件目录。需要 Node.js 24、Linux 和可用的 procfs；Git 工作树另需系统 Git。脚本仅使用 Node 内置模块，不提供 Web 文件接口。

**只选择自己核对过的非敏感文本。** 快照是明文副本，`diff` 会在终端输出实际内容。不要把差异、文件名或标签贴到公共日志里。检查点只包含明确选中的文件；没有提前保存，就不能从对话记录找回历史文件。

## 操作顺序

```sh
node bin/snapshots.mjs save --session demo_1 --turn 7 -- src/main.js notes.md
node bin/snapshots.mjs list
```

- `save` 可省略整组 `--session ID --turn N`。ID 限 1–128 个 ASCII 字母、数字、下划线或连字符，首位为字母或数字；N 为不带前导零的正安全整数。标签仅用于关联，不查询会话，也不证明文件曾在该回合存在。
- `list` 按创建时间倒序显示本工作区内的检查点和保护备份。记录 `save` 返回的 `id`。快照 ID 和预览校验值都是 64 位小写十六进制字符串，不是访问凭证。
- `diff ID` 查看全部已存文件；`diff ID -- PATH...` 只核对指定文件。方向是**现在 → 快照**，`-` 为将被替换的行，`+` 为将写入的行。每个文件最多显示一个差异块，距离较远的改动之间可能重复显示不变的行。缺失、不安全或未收入快照的文件会让本次选择整体失败。

```sh
# 按提示粘贴实际值；先查看总体，再为本次选择生成预览。
read -r ID
node bin/snapshots.mjs diff "$ID"
node bin/snapshots.mjs diff "$ID" -- src/main.js
# 检查路径、差异和 summary 后，输入上一条命令的 preview。
read -r PREVIEW
node bin/snapshots.mjs restore "$ID" --expect "$PREVIEW" -- src/main.js
```

`restore` 必须再次列出**相同的路径集合**，顺序不限。预览绑定工作区、快照 ID、当前 Git HEAD、目标字节、设备和 inode、权限及纳秒级修改和状态时间。若文件被替换、修改或选区变化，重新运行 `diff` 并人工核对。不要将预览和恢复串成自动确认命令。

恢复前另存选区当前字节，返回 `backup`。相同内容不会替换；只恢复现存文件，保留目标当前的普通权限位。临时文件若与目标属组不同，将在应用目标权限前拒绝替换，不会主动改变属组。不会补建缺失文件、删除新增文件、清理未选择的改动或还原目录、时间、ACL 和扩展属性。

**ACL 限制**：新文件可能继承父目录的默认 ACL。即使属组和普通权限位相同，应用目标权限也可能让继承的指定用户或组获得原本没有的读取权限。工具不检测、复制或清除这些 ACL；依赖扩展 ACL 或具有默认 ACL 的目录请勿使用此恢复功能。

## 失败和撤销

1. 先停止其他写入者。若报错，检查 `backup`、`restored` 和实际文件。每个文件通过同目录临时文件、同步和 `rename` 独立提交；**多个文件不是一个事务**。中途失败会停止，不会自动覆盖后续编辑来回滚。目录同步失败时，已替换路径仍会列入回执，断电持久性则不能保证。
2. 要撤销，使用 `backup` 作为新的 ID，先为希望撤销的路径生成新预览，再选择性恢复：

   ```sh
   read -r BACKUP
   node bin/snapshots.mjs diff "$BACKUP" -- src/main.js
   read -r UNDO_PREVIEW
   node bin/snapshots.mjs restore "$BACKUP" --expect "$UNDO_PREVIEW" -- src/main.js
   ```

3. 进程意外终止时可能没有回执。用 `list` 找最近的 `kind: "backup"` 并逐项核对。工作区对应的私有目录中若遗留 `.writing` 空目录，先确认没有运行中的写入进程并核对目录身份，再由本地操作者移除该空锁。不要批量清理；异常退出也可能留下 `.pending-…` 临时文件。没有自动过期机制，需自行管理存储容量。

## 输出契约

成功时标准输出为一个 JSON 对象；失败退出码为 1，标准错误为 `{error, backup?, restored?}`，不回显文件内容。`--help` 仅打印文本帮助。

- 公共字段：`id`、`createdAt`（UTC ISO 时间）、`head`（保存时的 Git 提交 ID 或 `null`）、`session`、`turn`（未绑定时均为 `null`）、`kind`（`save` 或 `backup`）。保护备份继承来源标签，不代表它是该回合的原始状态。
- `save`：公共字段及 `files: [{path, bytes, sha256}]`。`list`：`{snapshots: [...]}`，元素结构同 `save`。个别副本损坏、权限不安全或校验失败时，另列 `invalid`（问题 ID 字符串数组），其余副本仍可用；没有问题时省略该字段。不会自动修改问题副本。存储目录本身不安全时仍整体拒绝。
- `diff`：公共字段、`basis`、`preview`、`summary: {selected, changed, unchanged}`（文件数）、`files: [{path, changed, current, saved, diff}]`。`changed` 为布尔值，`current` 和 `saved` 各含 `bytes`、`sha256`，`diff` 为差异字符串。
- `restore`：来源快照的公共字段、`backup`（保护快照 ID）、`restored`（实际替换的相对路径数组）。

`basis` 是绑定当前本地状态的 SHA-256 摘要（包括当前 HEAD），不能作为 `--expect`。`preview` 还绑定下列可见字段；这里的 `head` 是快照保存时的值。使用输出文件顺序，对下面数组执行 `JSON.stringify`，再对 UTF-8 字节计算 SHA-256，取小写十六进制：

```js
[basis, id, session, turn, head, files.map(f => [
  f.path, f.changed, f.current.bytes, f.current.sha256, f.saved.bytes, f.saved.sha256, f.diff
])]
```

`summary` 是从文件明细派生的计数，不单独参加哈希。摘要不提供签名认证；恢复时 CLI 会从本地重新计算两层摘要，只接受匹配的 `preview`。旧版本的确认值不可用，请重新预览。

## 安全边界

- 存储固定为 `$HOME/.dsh-time-snapshot/<工作区摘要>/`，不得与工作区相互包含。HOME 必须指向已存在的真实绝对目录。摘要绑定工作区真实路径、设备和 inode；移动或重建工作区后不会自动沿用原清单。存储目录权限为 `0700`，每份独立 JSON 副本为 `0600`。内容按 UTF-8 无损往返，包含 BOM、换行风格和末尾换行状态。ID 是整份副本的 SHA-256，读取时重新校验；可检测已知 ID 对应副本的改动，不是签名，不能防止同账号伪造全新记录、删除存储或查看内容。
- 工作区、所经子目录、文件和 HOME 须归当前用户所有，组和其他人不可写。只处理单链接普通文件；逐层打开目录并固定描述符，拒绝符号链接、硬链接、特殊权限文件和设备。路径严格相对，最多 512 字符、32 段；每段 1–128 个 ASCII 字母、数字、下划线、点或连字符，首字符不能是点或连字符，不得含连续点或以点结尾。没有递归扫描、通配符解析或 shell 命令求值。
- 每次 1–32 个不同文件，单个不超过 256 KiB，合计不超过 4 MiB。支持扩展名 `txt md rst csv js mjs cjs jsx ts mts cts tsx css scss html vue svelte py rb go rs java c h cpp hpp sh sql`。拒绝隐藏路径、部分配置、凭据及依赖目录、非 UTF-8、异常控制字符和部分疑似敏感内容。规则可能误报或漏报，不能用作保密审查工具。
- Git 工作树只查询根目录和 HEAD；尚无提交或普通目录时 `head` 为 `null`。保存的是工作树字节，包括选中的未跟踪文件，不按忽略规则筛选。不会暂存、切换分支、改索引或重置提交。可在 HEAD 改变后重新预览，但不会自动合并。
- 同一存储中的写命令互斥；写入前复核快照、保护备份和目标。纯 Node 的最终检查与 `rename` 之间没有内核级比较交换，不能排除绕过锁的进程恰好在此时写入。只在可信、本地、无其他写入者的目录执行，不把它当作对抗同账号进程、恶意挂载或不可靠网络文件系统的隔离措施。

## 验证

```sh
node --test tests/snapshots.test.mjs
```

测试使用临时 HOME、合成文件和本地 Git 夹具，覆盖选区校验、字节往返、路径与链接限制、篡改、部分失败及备份恢复，不依赖会话、网络或 Web 服务。
