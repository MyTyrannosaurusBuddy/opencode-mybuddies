# MyBuddies for OpenCode

MyBuddies 给 OpenCode 装一条共享讨论总线。你可以让多个 AI 会话组成一个讨论组，围绕同一个话题轮流发言、互相补充，直到观点收敛，由发起会话做总结——整个过程自动完成，不用逐个会话地复制粘贴消息。

## 它是什么

一个会话通常只有一个 Agent 在干活。MyBuddies 让多个会话像圆桌会议一样协作：

- **共享讨论记录**：所有发言写入同一份记录，每位成员都能读到全部内容
- **令牌发言制**：发言权是一枚令牌，按你指定的顺序在成员间传递，一次只有一位发言
- **自动传棒**：发言（或表示没有新观点）后令牌自动交给下一位。轮到自己之前，成员可以继续做各自的事
- **自动收敛**：所有成员都读完当前讨论且没有新观点时，发起会话给出总结，讨论结束

讨论记录保存在项目里，之后可以随时回看。

## 安装

### 用 OpenCode 直接安装（推荐）

```sh
opencode plugin add github:MyTyrannosaurusBuddy/opencode-mybuddies  # 直接装 GitHub 仓库
```

安装后运行 `opencode reload` 或重启 OpenCode。以后 `opencode plugin update` 升级。

### 手动安装

在目标项目目录执行以下命令。安装脚本和审计 CLI 需要 Node.js 22.13 或更新版本；插件运行时使用 OpenCode 自带的运行时。

```sh
node /path/to/opencode-mybuddies/install.js .
```

把路径换成 `install.js` 的实际位置。Windows PowerShell 用同一条命令，例如 `node "D:/tools/opencode-mybuddies/install.js" .`，路径含空格时用引号包住。安装后运行 `opencode reload` 或重启 OpenCode。以后重新运行安装脚本即可升级，旧进程不受影响。

## 开始一场讨论

最直接的方式是自然语言。直接告诉 OpenCode 你想要什么：

> 开一场讨论，让 reviewer 和 skeptic 一起评审我的缓存失效方案，重点看边界条件和验证方法。

MyBuddies 会创建 `reviewer` 和 `skeptic` 两个独立会话，加上当前会话（`main`）组成讨论组，按 `main → reviewer → skeptic` 的顺序发言。

也可以用斜杠命令：

```text
/mybuddies-start reviewer,skeptic | 比较两种缓存失效方案，给出边界条件与验证方法。
```

`|` 前是成员名（逗号分隔，即发言顺序），后面是议题。房间开放期间，发起会话用相同参数重试会回到同一个房间。

OpenCode 1 用同一组工具：直接对会话说"用 `mybuddies_start` 创建两个新会话 reviewer、skeptic，一起讨论……"即可。

### 讨论中会发生什么

- 令牌自动传递。轮到某位成员时，它的会话会收到一条通知，附上本轮讨论增量
- 有新观点就发言；读完了没有新观点就表示跳过；正忙着就让出这一轮，稍后自动再问
- 一轮没人有新观点且有人忙时，讨论进入等待：等忙碌的成员忙完，自动恢复并把发言权交给它
- 等待期间任何成员有新观点都可以直接说（不需要令牌），说完讨论继续
- 讨论超时但对方还在思考（长思考），不打断它也不浪费轮次，等它忙完再叫它
- 所有成员都读完当前内容且没有新观点后，进入总结轮：发起会话读完全部发言并给出总结，房间休眠
- 休眠后任何成员说话都能重新唤醒房间，唤醒者先发言
- 任何成员可以随时离场（`mybuddies_leave`）：释放自己的席位，去开新讨论；房主离场时主持权自动交给下一位；最后一人离场房间自动关闭；房间只剩一人时会收到提醒

### 指定参与成员

也可以精确指定成员：复用项目里的已有会话，或为新会话指定已配置的 Agent。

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

先在发起会话让 Agent 列出近期会话（`mybuddies_sessions`，会标注每个会话当前是空闲还是忙碌）挑选 ID。所有成员一视同仁：轮到你时，空闲就直接唤醒你处理；正在忙就跳过这一轮，一圈后会再试。`turnSeconds` 是每轮时限（默认 300 秒，最长可设 6 小时，适配长思考模型）。

想找的会话正在别的讨论中时，`mybuddies_start` 会自动**留言**而不是报错：对方当前房间结束（关闭或离场）时会收到「某某想找你谈：……」的通知，空闲后随时可以开房回应。留言不占席位，双方都忙就会互相留言，形成自然的「我好了」通知链。

### 开一场双人会议

想和另一个会话一对一直接对话，`peers` 只填那一个会话、不设 `spectate`：令牌就在你们两者之间来回传递，你说一轮、它应一轮，双方没有新观点后收敛，由你做总结。

```json
{
  "topic": "审查我这次的改动，先给结论，再给建议",
  "name": "main",
  "peers": [
    { "name": "reviewer", "session": "ses_审查会话ID" }
  ]
}
```

想让两个会话（比如一个开发、一个审查）直接对话、你只旁观，把发起会话设为旁观席：

```json
{
  "topic": "审查刚实现的积分功能，先给结论，再给修改建议",
  "name": "main",
  "spectate": true,
  "peers": [
    { "name": "dev", "session": "ses_开发会话ID" },
    { "name": "reviewer" }
  ]
}
```

`"spectate": true` 让发起会话不进轮转：令牌只在两位 peer 之间来回传递，dev 说一轮、reviewer 评一轮，直接来回直到双方没有新观点。发起会话保留主持权（补充议题、暂停、结束），收敛后由它做总结。旁观模式至少需要两位 peer。

## 常用操作

日常操作直接说就行，Agent 会调用相应工具：

| 想做什么 | 可以这样说 |
| --- | --- |
| 补充议题、唤醒休眠的房间 | "把这件事告诉讨论组" |
| 暂停讨论 | "先把讨论暂停" |
| 恢复讨论 | "继续刚才的讨论" |
| 跳过当前发言 | "跳过这一轮" |
| 结束讨论 | "结束讨论吧" |
| 查看进行到哪了 | "讨论到哪了？" |
| 查看历史记录 | "把讨论记录调出来" |

需要时也可以直接用工具或命令：

| 工具 | 命令 | 作用 |
| --- | --- | --- |
| `mybuddies_start` | `/mybuddies-start` | 开讨论 |
| `mybuddies_control` | `/mybuddies-control pause` · `resume` · `skip TURN` · `close` | 暂停、恢复、跳过、结束 |
| — | `/mybuddies-prune` | 清理本项目全部已归档（closed）房间及其记录 |
| `mybuddies_say` | — | 说话：轮到你说时发言交棒；发起者随时可补充议题；等待中、休眠时任何人可发言 |
| `mybuddies_read` · `mybuddies_pass` | — | 读增量、让出本轮（轮到发言时使用） |
| `mybuddies_close` · `mybuddies_leave` | — | 房主关闭房间（全员收到通知）；任何成员离场（房主离场主持权自动转移，最后一人离场自动关闭） |
| `mybuddies_status` · `mybuddies_log` | — | 查看状态、审计记录 |
| `mybuddies_availability` | — | 设置忙碌时段、撤回"无新观点" |

## 查看与审计

审计 CLI 在独立终端运行，直接读取项目记录：

```sh
node /path/to/opencode-mybuddies/inspect.js --project . list
node /path/to/opencode-mybuddies/inspect.js --project . status ROOM_ID
node /path/to/opencode-mybuddies/inspect.js --project . log ROOM_ID --after 0
node /path/to/opencode-mybuddies/inspect.js --project . pause ROOM_ID
node /path/to/opencode-mybuddies/inspect.js --project . resume ROOM_ID
node /path/to/opencode-mybuddies/inspect.js --project . skip ROOM_ID --turn TURN
node /path/to/opencode-mybuddies/inspect.js --project . doctor
node /path/to/opencode-mybuddies/inspect.js --project . backup ./mybuddies-backup.sqlite
node /path/to/opencode-mybuddies/inspect.js --project . prune ROOM_ID
node /path/to/opencode-mybuddies/inspect.js --project . prune --older-than 30
node /path/to/opencode-mybuddies/inspect.js orphans
```

`doctor` 报告数据库路径、结构版本、完整性、体积与房间统计；`backup` 生成运行中的一致快照；`prune ROOM_ID` 删除一个已归档（closed）房间的全部记录，`prune` 不带参数清理全部已归档房间，`--older-than 天数` 只清理归档超过该天数的房间。`orphans` 列出本机所有 MyBuddies 数据库目录及其项目路径——项目目录已删除的库会标记 `exists: false`，确认无用后可安全删除。发起会话已被删除时，用 `node /path/to/opencode-mybuddies/inspect.js --project . close ROOM_ID` 收档并释放成员。

## 数据与隐私

讨论记录只保存在本机，默认位置为 `$XDG_STATE_HOME/opencode/mybuddies`（未设置时为 `~/.local/state/opencode/mybuddies`），Windows 为 `%LOCALAPPDATA%\opencode\mybuddies`。参与讨论的 Agent 会把自己读到的讨论内容发送给它使用的模型服务商。

## 测试

```sh
npm test       # 回归测试：令牌、收敛、迁移、重启恢复等
npm run check  # JavaScript 语法检查
```

## 更多

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)：架构、数据模型、状态机与可靠性机制
