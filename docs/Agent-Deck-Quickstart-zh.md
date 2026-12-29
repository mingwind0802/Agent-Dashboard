# 用一个 Codex 会话管理多台开发服务器

> 此文保留早期单服务器方案。当前使用[Agent Dashboard](../README.md)，双击 [Agent Dashboard.cmd](../Agent%20Dashboard.cmd) 即可启动。无需为服务器单独配置经理。

配套文件为 `PM-zh.md`。下文按 Agent Deck v1.16.48 的官方文档和源码编写，尚未在你的服务器上运行。该项目仍标注为研究预览版。先用一个无敏感数据的测试目录和两个新会话验证，现有工作可以照常运行。

| 位置 | 运行内容 |
|---|---|
| 个人电脑 | 浏览器和 SSH 隧道，打开主机 A 上的项目经理会话 |
| 主机 A，现有 Linux 开发服务器 | Agent Deck、tmux、Codex 项目经理、本机的工作会话及 Web 服务 |
| 主机 B，以后可添加 | 独立安装的 Agent Deck、tmux、项目文件和所需 CLI，由 A 通过 SSH 管理 |

主机 A 需要一直在线。关掉浏览器或断开个人电脑的 SSH 后，服务器上的 tmux 会话通常继续运行。服务器重启、进程退出或主机清理登录会话会影响保活。手机、聊天机器人和第三方中继都可先省略。

## 1　先用一台服务器

在 A 的普通开发账号下，按[官方安装说明](https://github.com/asheshgoplani/agent-deck/blob/v1.16.48/docs/guide/install.md)安装 Agent Deck 和 tmux。确认 Codex CLI 可以正常对话，按需配置 agy 和 OpenCode。下文使用 `default` 配置和新名称 `pm`。先运行 `agent-deck conductor list` 检查有无同名经理。若已有同名经理，勿直接重跑配置，避免重设其指令。

在电脑上打开 PowerShell，切到这两个文件的下载目录。把下文的 `user@dev-a` 替换成你的 SSH 登录目标。若远端已有同名文件，先换一个文件名并同步修改下面的路径。

```powershell
scp .\PM-zh.md user@dev-a:PM-zh.md
ssh user@dev-a
```

进入 A 后运行以下命令。安装程序若询问聊天渠道，可跳过。这里用 `--instructions-md` 指定自定义指令，程序会从经理工作目录创建指向它的符号链接，请保留原文件。设置过程会尝试将该经理目录加入 Codex 信任配置，并安装事件通知进程。示例关闭额外的心跳与定时指令，先试按需汇报和事件通知。

```bash
agent-deck -p default conductor setup pm --agent codex \
  --description '开发项目经理' --instructions-md "$HOME/PM-zh.md" \
  --no-heartbeat --no-orders
agent-deck -p default session start conductor-pm
agent-deck -p default conductor status pm
tmux new-session -s ad-web 'agent-deck -p default web --no-tui'
```

记下最后一条命令打印的带令牌链接。按 Ctrl+B，松开后按 D，让 Web 服务留在 tmux 里运行。以后可用 `tmux attach -t ad-web` 查看原窗口。若已有 Agent Deck Web 服务，可复用，避免重复占用端口。

在个人电脑另开一个 PowerShell，运行并保留隧道窗口。

```powershell
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:8420:127.0.0.1:8420 user@dev-a
```

在个人电脑浏览器里打开之前打印的完整链接，地址应以 `http://127.0.0.1:8420/?token=` 开头。保护好链接，它授予终端操作权限。保持默认回环监听，不要把端口直接开放到公网。

在会话列表中打开 **conductor-pm → Terminal**，在这个 Codex 终端对话就可以。也可以在 **Command Center** 中明确选择 **conductor-pm** 发指令。独立的 Chat 页默认只读。项目经理通过服务器上的 CLI 操作其他机器，不依赖浏览器直接向远程终端输入。

## 2　做一次小规模验收

把下面三段话依次发给项目经理。第二段中的路径必须替换为 A 上真实存在、允许读取的测试项目绝对路径。缺少某个 CLI 时先只试已安装的工具。

> 只盘点当前已登记的会话，告诉我每个任务的目标、最近证据和是否需要我处理。已有会话只看不动。先告诉我你理解的操作范围。

> 在主机 A 的 /srv/demo 下新建两个只做分析的任务。T01 用 Codex 找测试入口，T02 用 agy 梳理启动步骤。都只读文件，不运行项目、不安装依赖、不改代码。各给一条文件路径作为证据。把会话 ID 记下来，先告诉我派单结果。

> 只汇报 T01 和 T02 的新进展，区分已核验和执行者自报。若 T02 已在等待输入且漏报路径，替我追问一次。

检查任务是否开在正确目录，重新连接后经理是否仍认得 T01 和 T02，以及它能否区分“已派单”“已返回结果”和“已验收”。如果出现登录、工作区信任或命令审批弹窗，可能仍需到对应终端处理。指令文件约束模型行为，访问控制仍靠操作系统账号和 CLI 自身的权限设置。

## 3　迁移已有会话

- **已在 tmux 内。** 在会话所属的机器与账号下运行 `agent-deck discover --json` 先做只读检查。再运行 `agent-deck`，按小写 `i` 选择导入。先核对会话 ID、工具、目录和窗口。这个版本按名称推断类型，已有 agy 可能显示为 shell。类型不明时只查看，不向其中派发自然语言。
- **普通 SSH 窗口。** 保留正在运行的工作。发现历史记录不等于接管原进程。等当前任务到达安全停点，再按工具支持的恢复机制接续，或从项目经理启动新的工作会话。
- **个人电脑上的 CLI。** 仅在电脑也运行 Agent Deck、主机 A 能通过受信任的 SSH 路径访问它时，才能按下节方式加入。电脑休眠后状态可能过期。单独运行的桌面应用窗口不会自动加入。
- **新任务。** 可由经理直接创建，工具名为 `codex`、`antigravity` 或 `opencode`。每台有 Codex 的机器可先运行 `agent-deck codex-hooks status`。缺少通知钩子且希望更准确地识别状态时，才在对应 Codex 环境执行 `agent-deck codex-hooks install`。agy 主要依赖终端状态判断。

## 4　增加第二台机器

先确认 A 使用自己的开发账号可以通过 SSH 登录 B，核对主机指纹，确保非交互登录可用。在 B 上准备 tmux 和所需 CLI 并登录。建议两台安装同版 Agent Deck。注册时若 B 缺少 Agent Deck，工具会尝试自动安装它，后续也可能自动更新。将示例别名 `dev2` 和地址换成你的实际设置。

在 A 上执行以下命令。先检查会话列表是否确实来自 B。

```bash
agent-deck -p default remote add dev2 user@dev-b
agent-deck -p default remote sessions dev2 --with-errors
```

回到项目经理的对话，告诉它“dev2 是主机 B，允许盘点。请先列出该机已有任务，不发消息。”之后可对 B 重复第二节的试验，指定 B 上实际存在的路径。SSH 失败时应报告未连接，不能在 A 上重新执行同一任务。

### 可选的自动回传

仅查进度时，经理可以随问随查。希望经理在有紧急事件时收到通知，再配置回传。

1. 在 A 和 B 上分别运行 `agent-deck inbox writer-status`，确认事件记录进程正在工作。若 B 上没有进程，可以在 B 单独运行 `tmux new-session -s ad-notify 'agent-deck notify-daemon'`，按 Ctrl+B 后按 D。已有服务时不要重复启动。
2. 在 A 的 `~/.config/agent-deck/config.toml` 或相应 XDG 配置内，找到注册时已有的 `[remotes.dev2]`，在该段增加或更新 `talkback_interval_secs = 30`。保留原 host、profile 和路径等字段，勿重复创建配置段。
3. 在 A 的经理对话中说“为 dev2 登记回传，请从你自己的会话执行 `agent-deck -p default remote drain dev2 --json`，核对是否成功，告诉我是否有远端记录进程。”首次成功拉取为这个经理登记回传。随后让 B 上的测试任务结束，再问经理是否收到新事件。

默认关闭定时拉取。30 秒指检查间隔。紧急记录可唤醒空闲的经理，普通进展通常在下一轮处理。跨机器父子关系不会自动建立，B 上已有其他本地父会话的任务也可能不在回传中，必要时仍需直接查询。断线期间无法保证实时通知。

## 参考

[Conductor 与工作目录](https://github.com/asheshgoplani/agent-deck/blob/v1.16.48/docs/conductor/README.md) · [自定义指令和设置参数](https://github.com/asheshgoplani/agent-deck/blob/v1.16.48/cmd/agent-deck/conductor_cmd.go#L210-L276) · [Web 和远端设置](https://github.com/asheshgoplani/agent-deck/blob/v1.16.48/docs/guide/remote-and-web.md) · [支持的 CLI](https://github.com/asheshgoplani/agent-deck/blob/v1.16.48/docs/guide/tools.md) · [跨机命令](https://github.com/asheshgoplani/agent-deck/blob/v1.16.48/docs/REMOTE-COMMANDS.md) · [事件回传](https://github.com/asheshgoplani/agent-deck/blob/v1.16.48/skills/agent-deck/references/cli-reference.md#remote-drain) · [定时拉取](https://github.com/asheshgoplani/agent-deck/blob/v1.16.48/skills/agent-deck/references/config-reference.md#L1550-L1564)
