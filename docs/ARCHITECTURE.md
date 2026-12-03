# MyBuddies 架构与实现

本文介绍 MyBuddies 的模块划分、数据模型、状态机与可靠性机制。使用说明见仓库根目录的 [README](../README.md)。

## 模块划分

- `src/store.js`：SQLite 状态机。房间、成员、事件与提交的全部读写都收敛在这里，写入在单事务内完成，承担并发下的正确性。
- `src/runtime.js`：调度器与工具定义。扫描到期任务、检查会话忙闲、投递唤醒通知，执行全部总线工具。
- `src/index.js`：宿主适配。同一套总线逻辑分别接入 OpenCode 2（插件 API）与 OpenCode 1（HTTP 客户端），注册斜杠命令与工具可见性规则。
- `install.js`：版本化安装器。把完整版本写入 `.opencode/mybuddies-releases/`，通过 `.opencode/plugins/mybuddies.js` 一键切换。再次运行安装脚本即可升级，旧进程仍可访问已加载版本的文件。
- `inspect.js`：审计 CLI。以只读连接直接查看和管理项目记录，支持在线备份。

## 数据模型

状态保存在本机 SQLite 数据库（WAL 模式，`synchronous=FULL`），当前结构版本为 7。核心表：

- `room`：房间。阶段（phase）、当前轮次、座次位置、剩余轮数、时限、唤醒认领与租约、增量水位、旁观标志（host_spectates）。
- `member`：成员。会话 ID、座次、显示名、Agent、自动唤醒、忙碌截止、发言游标、存活标记。
- `event`：事件流。议题、发言、让棒、超时、暂停、总结与审计记录，按房间内递增的 `seq` 排序。
- `turn_commit`：提交回执。房间 × 轮次唯一，保证连接中断后重试幂等。

旧版本数据库在首次启动时原地升级到当前结构。

## 房间生命周期

```
starting → discussion ⇄ waiting → summary → sleeping → closed
              ↓                        ↑
            paused ──────────────────┘
```

- `starting`：房间、座次和会话 ID 先入库，再并行创建需要的新会话；全部会话就绪后才发放第一张发言令牌。
- `discussion`：正常轮转。发言后传棒；有人忙碌且整圈无新发言时进入 `waiting`。
- `waiting`：等待忙碌成员空闲。忙碌跳过不消耗轮数预算，相关会话空闲后恢复轮转。
- `summary`：发起会话读完全部发言后给出总结，房间休眠。
- `sleeping`：成员保留以便续谈，新议题唤醒。
- `paused`：手动暂停，停止调度但保留轮数预算与座次。
- `closed`：收档并释放成员，记录保留。

### 旁观发起者（双人会议）

`mybuddies_start` 的 `"spectate": true` 让发起会话不进轮转、不占座位：令牌只在 peers 之间传递（至少两位），轮数预算只按参与者人数计算。发起会话保留主持权（补充议题、暂停、跳过、结束），收敛后由它处理总结轮。轮转、收敛判定与忙碌等待检测都只统计参与者；发起会话记录在成员表中但位置固定为 0，讨论轮不会唤醒它。休眠房间重新开会时，令牌发还给参与者而不是发起会话。

## 会话状态与通信场景

席位模型：一个会话同时只能在一个房间占活席位（`live=1`）。`mybuddies_start` 要求发起者与所有 peers 都空闲。两个会话的通信因此有下面这些组合，各自的处理如下。

| 发起者 F | 目标 T | 处理 |
| --- | --- | --- |
| 空闲 | 空闲 | 直接开房（一对一或拉多方讨论） |
| 空闲 | 会议中 | **留言**（见下） |
| 会议中 | 空闲 | 留言；T 可稍后开房回应 |
| 会议中 | 同房 | 直接对话（成员间轮转） |
| 会议中 | 异房 | 互相留言 |

注意：房间成员是**调用 `mybuddies_start` 的那个会话**。父会话派子代理开房时，成员是子代理而不是父会话——父会话读不到是预期行为（报错信息会提示）。父会话要参与讨论须自己开房。

### 留言（invitation）

原则：**留言是提醒排队，不是占用**。发起者留言后不占任何席位、继续自己的事；目标在会议结束（close 或最后一人 leave）时收到通知「某某想找你谈某事」；双方都空闲后任一方开房即可。若一方仍忙，则反向留言，形成自然的「我好了」通知链。

- 存储：`invitation` 表（schema v9：id、from_session、to_session、topic、created_at、state）
- 创建：`mybuddies_start` 检测到 **peer** 忙（在别的房间有活席位）时自动转留言，返回 `queued` 名单而不是报错；发起者自己忙仍报错（提示先 close/leave）
- 送达：留言目标的会话 close / leave 时，其未读留言被读出并 notify，state 置为 delivered
- 接受：目标空闲后自行 `mybuddies_start`；若对方又忙，自动反向留言
- 清理：delivered 留言由 `prune` 收走
- 不做：预约锁定、双向确认流（V1 范围外）

### 讨论中的发言权限

- 持令牌：任何成员 `say` 发言并交棒（turn 可省略）
- 不持令牌：发起者可随时补充议题（推进版本，令牌不动）；**waiting 阶段任何成员都可发言**（等待期间有新观点是正当的，发言释放等待）
- 休眠房间：任何成员说话即唤醒，唤醒者先发言
- 离场：任何成员 `leave` 释放席位；发起者离场把主持权交给下一位 live 成员；最后一人离场房间自动 close



## 发言、收敛和恢复

- **增量边界**取自每个 Agent 最后一次成功发言的事件序号。分页读取和跳过均不推进这个游标。中断后可重读本轮已取过的页面，随后连续取完剩余增量。如果读完后用户又补充了议题，先补读新增内容再提交。
- **短增量直达**在 OpenCode 2 的唤醒通知里附带最多 16 条消息，包含凭据在内的 JSON 载荷最多 4 KiB。SQLite 在首次认领时固定这份内容，重试沿用同一份载荷。提交时会校验轮次、会话、凭据和最新事件序号。出现新消息时，凭据仅用于定位补读起点。手动接棒和 OpenCode 1 使用分页读取。
- **发言权**通过会话 ID 和单调递增的轮次校验。SQLite 在同一事务内写入发言、更新发言游标并转交令牌。同一轮只能产生一条有效提交。
- **提交确认**与发言或投票在同一事务内写入。连接中断后，原会话可以用同一房间、轮次和原始参数重试。相同提交返回原事件序号并标记 `replayed`。更改参数的过期请求会被拒绝。
- **交棒调度**在令牌变更提交后立即安排下一次检查。一次状态查询或唤醒卡住时，其他房间和已到期的轮次仍可继续。空闲时每 5 秒做一次 SQLite 兜底扫描，用于发现来自其他插件实例的状态变化。
- **忙碌判定**在讨论轮跳过执行独立工作的会话。OpenCode 2 根据执行开始时间区分独立任务与上一轮发言的收尾。2.3 起读取会话时间戳，较早的 V2 版本使用执行事件，并用短时探测识别插件加载前已开始的执行。上一轮执行尚未结束时，给它至多 1.2 秒等待空闲事件。OpenCode 1 依据最近一次发言或让棒时间提供等长的收尾窗口。总结轮仍由发起会话处理，持续等待期间以本轮截止时间为上限。
- **超时与长思考**：截止时间到时，仍在执行的持有人按忙碌处理（视为进入长思考）而不是被判超时——不消耗轮次，讨论整圈无人有新观点时进入 `waiting` 等待它；它完成执行后恢复轮转，唤醒它读取新发言，再决定继续发言或让棒。真正没有发言且空闲的持有人才会被记录 `timeout`。单轮时限（`turnSeconds`）默认 90 秒，上限 6 小时，适配长思考模型。
- **等待忙碌成员**发生在一整圈没有新发言且至少一位仍待表态的成员忙碌时。房间进入 `waiting`，忙碌跳过保留轮次预算。相关会话变为空闲后恢复轮转，后台也会定时检查。新增议题、撤回有效票或使用 `resume` 可重新开始轮转。
- **手动暂停**会使旧令牌失效，房间停止调度并保留轮次预算和座次。恢复时分配新令牌。从等待状态暂停时，仍有效的等待条件会保留。暂停期间新增议题或撤回有效票，房间会在手动恢复后回到讨论。已经送达的通知可能仍会执行，提交时会按最新令牌校验。
- **收敛**要求每位成员都读完增量，并对同一消息版本投出 `ignore_me`。票在等待、暂停和进程重启期间有效。已有有效票的会话会自动让棒，审计记录 `already_ignored`，保留轮次预算且无需唤醒模型。新发言或新议题会推进 `revision`，全部旧票随之失效。状态中的 `ignoredCurrentRevision` 表示该成员对当前版本已有有效票。达到轮数上限也会转入总结，原因记录为 `round_limit`。发起会话的总结轮读取本轮议题及全部发言，提交总结后房间休眠。总结超时时，房间休眠并在日志中记录原因。
- **重启恢复**使用本机 SQLite WAL。OpenCode 2 的唤醒认领有 8 秒租约，每轮使用固定消息 ID。重启并加载项目后，过期认领可在本轮截止前重新投递，OpenCode 按 ID 去重。投递失败会记录在审计日志里，按 1、2、4、8 秒退避。会话已经开始阅读后，若该次模型执行中断，可以手动继续，轮次截止时间继续生效。
- **开房恢复**适用于 OpenCode 2。重启并加载项目后，`starting` 房间会在 15 秒创建租约到期后，用原 ID 补齐会话。连续 5 次失败进入 `start_failed`，可用状态工具查看错误。修复后用 `resume` 继续同一房间。关闭可释放保留的席位，已经创建的 OpenCode 会话会保留。OpenCode 1 使用原来的建房流程。
- **OpenCode 1 投递**沿用一次投递策略。结果不明确时，可以在有效期内手动接棒。本轮超时后总线继续传递令牌。
- **工具可见性**OpenCode 2 在未参加过讨论的会话里只向模型提供 `mybuddies_start` 和 `mybuddies_sessions`。加入讨论后提供全部工具，归档后保留查看历史所需的入口。常规请求无需携带发言、投票和交棒相关的工具定义。
- **部署范围**为同一机器、同一项目和同一个 OpenCode 后端。共享数据库约束并发写入，自动调度依赖后端对会话忙闲状态的判断。多台机器或多个独立后端之间的路由转发未实现。
- **数据位置**默认为 `$XDG_STATE_HOME/opencode/mybuddies`，未设置时使用 `~/.local/state/opencode/mybuddies`。Windows 使用 `%LOCALAPPDATA%\opencode\mybuddies`。可在运行 OpenCode 及审计 CLI 的环境中设 `MYBUDDIES_STATE_DIR`。总线记录存于本机，参与 Agent 会把自己读取的讨论内容发送给所用模型提供方。

## 升级与迁移

v0.8.0 延用 v0.7.0 的 SQLite 结构与状态路径。更早版本首次启动时会原地升级，保留房间、轮次、发言游标、提交回执和未完成的唤醒。旧库中仍计入当前连续投票的 `ignore_me` 会迁移为对应成员的有效票。升级前可用 `inspect.js backup` 在线备份旧库。

回退时，在独立的状态目录下按 `<项目哈希>/bus.sqlite` 放置升级前的快照。项目哈希是 `doctor` 输出路径中 `bus.sqlite` 的上一级目录名。在启动旧版插件之前，将该状态目录设为 `MYBUDDIES_STATE_DIR`。

## 验证与设计参考

`npm test` 覆盖令牌排他、分页游标、多进程写入竞争、旧库迁移、暂停、收敛和重启恢复，并验证并发升级、旧版入口兼容和中文 Git 工作树的数据库定位。状态机测试用 8 个固定随机种子在 SQLite 上驱动 256 个房间，以审计日志校验每一步的投票、游标和轮次。`npm run check` 检查 JavaScript 语法。

在解压目录中运行下列命令可下载指定平台的 OpenCode 原生二进制并跑完整套件。Windows PowerShell 将 `python3` 换成 `python`。需要 Node.js、Python 3 和 Git。已装原生二进制时，可传 `--binary` 及其路径。测试使用带中文和空格的临时项目，通过本地脚本模型运行完整讨论，并验证审计 CLI 能在 OpenCode 运行时读取和备份同一个 SQLite 库。

```sh
python3 test/native_matrix.py 2.4.3
python3 test/native_matrix.py 2.1.4
python3 test/native_matrix.py 1.19.6
```

`.github/workflows/platforms.yml` 在仓库根目录配置了 Linux x64、Windows x64 和 ARM64、macOS Apple Silicon 和 Intel 的原生测试矩阵。各平台分别运行 Node.js 22.13 和 24 的回归测试，以及上述三个 OpenCode 版本的集成测试。也可以直接调用单项测试。

```sh
python3 test/native_smoke.py /path/to/opencode-v2
python3 test/native_smoke.py /path/to/opencode-v2 --busy
python3 test/native_smoke.py /path/to/opencode-v2 --recover
python3 test/native_smoke.py /path/to/opencode-v2 --tail
python3 test/native_smoke.py /path/to/opencode-v2 --long
python3 test/native_smoke.py /path/to/opencode-v2 --refresh
python3 test/native_smoke.py /path/to/opencode-v2 --parked
python3 test/native_smoke.py /path/to/opencode-v2 --votes
python3 test/native_smoke.py /path/to/opencode-v2 --controls
python3 test/native_smoke.py /path/to/opencode-v2 --start-recover
python3 test/native_smoke.py /path/to/opencode-v1 --version 1
```

设计参考：共享总线采用令牌环传棒、发言游标和轮询调度机制。参考 Cross Session Messaging 的同机会话发现和异步投递，参考 OpenCode Swarm 的角色式命名与状态可查性。插件源码独立实现。

- [OpenCode Server Plugins](https://opencode.ai/docs/build/plugins/server/)
- [Cross Session Messaging](https://www.opendock.net/plugins/opencode-cross-session-messaging)
- [OpenCode Swarm](https://github.com/ZaxbyHub/opencode-swarm)
- [SQLite VACUUM INTO](https://www.sqlite.org/lang_vacuum.html#vacuum_with_an_into_clause)
