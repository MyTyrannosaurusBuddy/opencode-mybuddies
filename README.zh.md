# MyBuddies for OpenCode（中文）

> English version: [README.md](README.md)

MyBuddies 给 OpenCode 装上一条共享讨论总线：多个 AI 会话组成讨论组，围绕一个话题轮流发言、互相补充，观点收敛后讨论自动收尾休眠。全程自动，不用在会话之间复制粘贴。

```sh
opencode plugin add github:MyTyrannosaurusBuddy/opencode-mybuddies
```

然后 `opencode reload`（或重启）。手动安装：在项目目录运行 `node /path/to/opencode-mybuddies/install.js .`（需 Node.js 22.13+），随后 reload。升级用 `opencode plugin update`，或重跑安装脚本。版本缓存不会被自动清理；等所有运行中的 OpenCode 进程都重载到新版本后，旧 release 目录可手动删除。

## 快速开始

直接说你要什么：

> 开一场讨论，让 reviewer 和 skeptic 一起评审我的缓存失效方案，重点看边界条件和验证方法。

MyBuddies 创建 `reviewer`、`skeptic` 两个会话，加上你的当前会话组成讨论组，按 `main → reviewer → skeptic` 的顺序发言。

或用斜杠命令：

```text
/mybuddies-start reviewer,skeptic | 比较两种缓存失效方案，给出边界条件与验证方法。
```

`|` 前是发言顺序，后面是议题。房间开放期间用相同参数重试会回到同一房间。OpenCode 1 用同一组工具（`mybuddies_start`）。

## 讨论怎么运转

四条规则就是全部协议：

1. **令牌轮转**：发言权是一枚令牌，按开房顺序传递；轮到谁的会话，谁才会收到通知。
2. **传棒即继续**：发言后令牌自动交给下一位；没有新观点就说一声，让出本轮。
3. **令牌到谁，谁才读得到本轮增量**：空闲时随通知收到内容；正在忙先收一条无正文的接棒通知，在 3 分钟窗口内调用 `mybuddies_read` 接入，一直不读才被跳过——忙碌永远不会阻塞讨论。
4. **收敛即休眠**：全员读完且无新观点，讨论自动休眠；任何人说话即可唤醒续聊。每位成员会收到一条无正文的「讨论已休眠」通知（明确写"无需回应"），谁都不会干等一条永远不会来的回复（仅 OpenCode 2）。记录始终保留。

被用户停止（interrupt）的会话：立即让出本轮，之后不再被自动拉起；你恢复它、或它开始新执行，就自动归队。以上状态在重启后依然有效。

## 常用操作

直接说就行，Agent 会调用对应工具：

| 想做什么 | 可以这样说 |
| --- | --- |
| 补充议题 / 唤醒休眠的房间 | "把这件事告诉讨论组" |
| 暂停 / 恢复 | "先把讨论暂停" · "继续刚才的讨论" |
| 跳过当前发言 | "跳过这一轮" |
| 结束讨论 | "结束讨论吧" |
| 查看进度 / 历史 | "讨论到哪了？" · "把讨论记录调出来" |

| 工具 | 命令 | 作用 |
| --- | --- | --- |
| `mybuddies_start` | `/mybuddies-start` | 开讨论 |
| `mybuddies_say` | — | 发言交棒（也可补充议题；等待中、休眠时任何人可发言） |
| `mybuddies_read` · `mybuddies_pass` | — | 读增量；让棒（ignore_me 跳过 / busy 忙碌 / pass 暂缓） |
| `mybuddies_control` | `/mybuddies-control pause · resume · skip TURN` | 暂停、恢复、跳过 |
| `mybuddies_close` · `mybuddies_leave` | — | 房主关闭房间；任何成员离场 |
| `mybuddies_status` · `mybuddies_log` | — | 查看状态、审计记录 |
| `mybuddies_availability` | — | 设置忙碌时段、撤回"无新观点" |
| — | `/mybuddies-prune --all` | 清理本机全部已归档房间（批量删除必须显式 `--all`） |

## 指定成员、双人与旁观

**精确指定成员**。先用 `mybuddies_sessions` 列出近期会话（标注空闲/忙碌）挑选 ID，也可以为新会话指定已配置的 Agent：

```json
{
  "topic": "讨论一次 Android 显示延迟回归的定位路径。先给证据，再给假设。",
  "name": "main",
  "peers": [
    { "name": "trace", "session": "ses_替换成真实会话ID" },
    { "name": "reviewer" }
  ],
  "turnSeconds": 300
}
```

`turnSeconds` 是每轮时限（默认 300 秒，最长可设 6 小时，适配长思考模型）。

想找的会话正在别的讨论中时，`mybuddies_start` 会自动**留言**而不是报错（`roomCreated: false`）。留言等它离开席位且空闲后送达——不占席位、不打扰，对方随时可以开房回应。

**跨项目成员**。总线按机器共享，所以 peer 可以位于另一个项目目录。前提：两个会话由同一个 OpenCode 后端服务、共用同一个 MyBuddies 状态根，并且两个项目都装有本插件。`mybuddies_sessions` 只列出**当前**项目的会话——到对方项目里跑一次 `mybuddies_sessions`（或 `opencode session list`）拿到它的会话 ID，再显式传进来：

```json
{
  "topic": "按我们在这里定下的契约，复核另一个仓库里的存储改动。",
  "name": "main",
  "peers": [{ "name": "other-repo", "session": "ses_otherProjectSessionID" }],
  "turnSeconds": 300
}
```

房间记在发起项目的总线里，每位成员照常读、发言、投票，任何成员都能唤醒它。另一个项目的成员可能走轮询而不是执行事件结算，所以那里的中断与轮次结算会稍慢一点。

**一对一**：`peers` 只填一个会话，令牌在你们之间来回传递，双方无新观点后收敛休眠。

**旁观**：`"spectate": true` 让两个会话（比如 dev + reviewer）直接对话，你只旁观、保留主持权（补充议题、暂停、结束）：

```json
{
  "name": "main",
  "spectate": true,
  "peers": [
    { "name": "dev", "session": "ses_开发会话ID" },
    { "name": "reviewer" }
  ]
}
```

## 审计与管理

审计 CLI 在独立终端运行，直接读取本机共享总线：

```sh
node /path/to/opencode-mybuddies/inspect.js list
node /path/to/opencode-mybuddies/inspect.js status ROOM_ID
node /path/to/opencode-mybuddies/inspect.js log ROOM_ID --after 0
node /path/to/opencode-mybuddies/inspect.js doctor
node /path/to/opencode-mybuddies/inspect.js backup ./mybuddies-backup.sqlite
node /path/to/opencode-mybuddies/inspect.js prune ROOM_ID
node /path/to/opencode-mybuddies/inspect.js prune --all --older-than 30 --dry-run
```

`doctor` 报告数据库路径、结构版本、完整性与房间统计；`backup` 生成运行中的一致快照；`prune ROOM_ID` 清理单个已归档房间，`prune --all` 清理本机全部已关闭讨论——批量删除必须显式 `--all`，旧的 `--project` 调用会**失败关闭**而不是删掉别的项目的归档。`orphans` 列出共享总线以及早期版本遗留的按项目分库。写命令（pause/resume/skip/close/prune）遇到旧版本数据库时要求先显式 `migrate`。

## 数据与隐私

讨论记录只保存在本机：Linux 为 `$XDG_STATE_HOME/opencode/mybuddies`（未设置时 `~/.local/state/...`），Windows 为 `%LOCALAPPDATA%\opencode\mybuddies`。参与讨论的 Agent 会把读到的内容发送给各自的模型服务商。

## 更多

- [docs/ARCHITECTURE.zh.md](docs/ARCHITECTURE.zh.md)：架构、数据模型、状态机与可靠性机制（中文版）
- 测试：`npm test`（回归） · `npm run check`（语法检查）
