# 接入 Linux 开发服务器 · Remote setup

**只在 Windows 开一个调度台。** 浏览器显示页面，本机服务通过 Windows OpenSSH 分别调用各台机器的 Agent Deck。远端只要 Bash、tmux、Agent Deck 和项目用到的 CLI。服务器无需图形桌面、浏览器、端口转发或常驻的 `agent-deck web`。

> **English quick path.** Verify your Windows SSH alias and host key. Install tmux and Agent Deck v1.16.48 under the remote developer account. Sign in to the required agent CLIs there. Add a display name, SSH alias and absolute Linux project directory in **运行环境 → ＋**. Repeat for more projects or machines. Only the Windows coordinator needs to stay online for progress polling and new handoffs.

## 1　先确认 SSH 身份 · Check SSH

以下 `dev-a`、用户名和项目路径均为示例。已有 Windows SSH 别名可以直接复用。自定义端口、密钥或跳板机参数放在 Windows 的 `%USERPROFILE%\.ssh\config`，每台主机使用具体别名。示例配置如下。

```sshconfig
Host dev-a
    HostName dev-a.example.org
    User developer
    Port 22
    IdentityFile ~/.ssh/id_ed25519
```

在本机 PowerShell 运行第一条命令，首次连接时请向服务器管理员核实主机指纹。进入服务器后输入 `exit` 返回本机，再运行第二条。

```powershell
ssh.exe dev-a
ssh.exe -T -o BatchMode=yes -o StrictHostKeyChecking=yes dev-a 'uname -sm && id -un && command -v bash && tmux -V'
```

第二条应在无需输入密码的情况下显示系统、远端用户、Bash 路径和 tmux 版本。若密钥带口令，可以先在本机的 SSH 代理中解锁。调度台不保存 SSH 密码或私钥。别名列表只从 Windows 配置文件顶层的具体 `Host` 项获取。通过 `Include` 配置的别名可以手填，或直接填 `developer@dev-a.example.org`。

## 2　准备远端命令 · Check the remote tools

使用上一步的开发账号登录 Linux，在服务器终端运行。下面的 PATH 只作用于当前 shell，和调度台每次调用时添加的目录一致。

```bash
export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:$HOME/.opencode/bin:$HOME/.antigravity/bin:$PATH"
uname -sm
tmux -V
for cli in agent-deck codex agy opencode; do
  if command -v "$cli" >/dev/null; then
    command -v "$cli"
    "$cli" --version
  else
    printf '%s missing\n' "$cli"
  fi
done
```

- **Agent Deck** 建议使用与本机配套的 `1.16.48`。已有可用安装时跳过第 3 节。其他版本需确认 CLI 的 JSON 接口兼容。
- **tmux** 是必需项。Ubuntu 或 Debian 可由有权限的管理员执行 `sudo apt install tmux`。没有安装权限时请联系管理员。
- **Codex、agy、OpenCode** 按需安装。首次在远端交互终端启动选用的工具，完成登录和工作区信任确认。规划工具和执行工具都要在所选环境可用。检测到命令只能证明 PATH 中有该程序。
- 在真实项目目录运行 `pwd -P`，记下返回的绝对路径。多个任务并行改代码时建议用独立工作树。

## 3　仅复制附带的二进制 · Install without overwriting

仅当 `uname -sm` 返回 `Linux x86_64` 且目标账号还没有 Agent Deck 时使用。其他架构请下载[对应架构的官方构建](https://github.com/asheshgoplani/agent-deck/releases/tag/v1.16.48)。无需把整个项目或 Windows 配置传到服务器。

在 **Windows PowerShell** 中切到包含 `bin` 文件夹的应用根目录，修改第一行的别名后运行。命令仅上传 `bin/agent-deck`。先在远端私有临时目录校验 SHA-256，再用不带强制覆盖选项的 `ln -T` 创建最终文件。已有文件、目录或符号链接均会阻止安装。适用于提供 GNU coreutils 的 Linux 主机，要求 SSH 和 SCP 的默认目录都是该账号的家目录。

```powershell
$server = 'dev-a'
$bin = '.\bin\agent-deck'
$digest = (Get-FileHash -LiteralPath $bin -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant()
$platform = ssh.exe -T -o BatchMode=yes -o StrictHostKeyChecking=yes $server 'uname -sm'
if ($LASTEXITCODE -ne 0 -or $platform -isnot [string] -or $platform -ne 'Linux x86_64') {
    throw '请确认主机架构为 Linux x86_64，并检查 SSH 登录输出。'
}
$stage = ssh.exe -T -o BatchMode=yes -o StrictHostKeyChecking=yes $server 'umask 077 && mkdir -p .local/bin && test ! -e .local/bin/agent-deck && test ! -L .local/bin/agent-deck && mktemp -d .local/bin/.deck-XXXXXXXXXX'
if ($LASTEXITCODE -ne 0 -or $stage -isnot [string] -or $stage -cnotmatch '^\.local/bin/\.deck-[A-Za-z0-9]{10}$') {
    throw '已有安装或无法创建临时目录。没有上传文件。'
}
$stagedFile = "$stage/agent-deck"
scp.exe -B -o StrictHostKeyChecking=yes $bin "${server}:$stagedFile"
if ($LASTEXITCODE -ne 0) { throw "上传失败，请检查远端临时目录 $stage" }
ssh.exe -T -o BatchMode=yes -o StrictHostKeyChecking=yes $server "echo '$digest  $stagedFile' | sha256sum -c - && chmod 700 $stagedFile && ln -T -- $stagedFile .local/bin/agent-deck && unlink $stagedFile && rmdir $stage && .local/bin/agent-deck version --json"
if ($LASTEXITCODE -ne 0) { throw "请核对远端安装状态和临时目录 $stage，勿覆盖已有文件。" }
```

最后应显示版本 JSON。再次通过 SSH 登录，在服务器上运行以下检查。空列表 `[]` 表示可正常读取，但该账号的默认配置中还没有会话。

```bash
"$HOME/.local/bin/agent-deck" version --json
"$HOME/.local/bin/agent-deck" -p default list --no-archived --json
```

## 4　在一个页面管理多个环境 · Add environments

点击左侧 **运行环境 → ＋**，为每个目的地填写一行配置并点 **保存并检测**。同一 SSH 别名可以添加多个不同目录。

| 显示名称 | SSH 别名 | 项目目录 |
|---|---|---|
| 后端接口 | dev-a | /home/developer/api |
| 前端站点 | dev-a | /home/developer/web |
| 报表服务 | dev-b | /srv/reports |

执行环境决定新任务的启动目录。会话列表读取该 SSH 账号整个 `default` 配置，可能同时显示其他目录的会话。不要用不同别名重复指向同一工作目录，避免绕过目录排队。

首次可在 **调度设置** 中勾选 **新任务的规划方案需要我确认后才能执行**，再直接告诉经理工作目标和规划要求。

> 在 dev-a 的后端接口项目中，先用 Codex 规划，再交给 AGY 执行。请梳理这个项目的目录和测试入口，只读分析，不修改文件、不运行测试。请列出两条文件路径作为依据。

在 **任务记录** 中检查规划内容，确认后再点 **确认并派发**。执行阶段应有新的会话 ID。此示例会实际调用所选工具，可能消耗模型额度。规划阶段的只读要求通过指令传递，操作系统权限由远端账号和 CLI 配置决定。

## 5　接入已有会话 · Import existing tmux sessions

调度台会自动发现 Linux 上归当前用户所有的终端。需要可用的 Python 3 和可访问自身进程的 /proc。**只做汇总和查看快照时，无需导入**。已有 VS Code 或 SSH 终端可以查看前台程序、项目目录和进程状态，还能添加备注。仅 tmux 支持读取终端快照。AGY 与 Codex 的对话历史另行同步到调度台。使用 [本机 VS Code 扩展](../vscode/README.md) 时，匹配到唯一前台进程和历史的 AGY、Codex 可直接后台提交消息，不用切回原窗口。账号切换和恢复请看[调度台说明](../README.md)。若要把现有 tmux 会话进一步纳入 Agent Deck 的原生控制，可按下方流程操作。

本次接入使用独立程序路径 `~/.local/share/agent-deck-dispatch/bin/agent-deck`，不覆盖其他项目和原有命令。手工运行下方原生命令前可在当前 Shell 使用 `export PATH="$HOME/.local/share/agent-deck-dispatch/bin:$PATH"`。新服务器也可采用第 3 节的用户级安装方式。

在原会话所在服务器上，用拥有该 tmux 会话的账号执行。若 Agent Deck 未加入交互式 PATH，先使用第 2 节的 `export PATH`。

```bash
tmux list-sessions
agent-deck -p default discover --json
agent-deck -p default
```

第二条只读列出候选。第三条打开终端版 Agent Deck，按小写 `i`，逐个选择导入默认 tmux 套接字上的会话。核对路径、窗口和工具，旧的 agy 会话可能被标为普通 shell。回到本机 **会话列表**，刷新后查看快照，点击 **关联为只读任务**。默认只读。若希望继续通过项目经理发送消息，在任务详情点 **授权追问**。授权本身不会发送内容。下次明确追问时，调度台会复核工具、目录、会话身份和空闲状态，随后把该会话纳入执行任务。普通 Shell 和项目经理会话不可授权。

普通 SSH 窗口里已经运行的程序无法按此方式接管。可保留它直到当前任务结束，再通过项目经理派发新任务。登录、信任提示或权限审批仍需通过原终端或在远端 `agent-deck -p default` 中选中相应会话处理。

## 6　断线与排障 · Troubleshooting

| 现象 | 检查方法 |
|---|---|
| 本机能手动登录，调度台失败 | 重试第 1 节的非交互命令。调度台使用 Windows 的密钥、配置和 known_hosts，WSL 内能登录并不能保证 Windows 能登录。 |
| 检测不到已安装的工具 | 检查远端 `bash -lc` 的 PATH。只在交互式 shell 中定义的别名或 nvm 环境可能不可用。 |
| 看到旧快照或任务仍在等待 | 重连后刷新会话。遇到未确认投递，先核对远端实际状态，避免重复派单。 |
| 想停止任务 | **停止调度** 仅停止后续协调。已在服务器上运行的进程仍可能写入项目。请先到对应终端确认，再解除目录占用。 |

Windows 睡眠或本机服务退出时，自动查询和后续阶段派发会暂停。主机在线且 tmux 服务仍存活时，已开始的远端工作通常会继续。远端重启可能终止会话。无需为第二台服务器再开一个管理页面。

[Agent Deck 版本与命令参考](https://github.com/asheshgoplani/agent-deck/blob/v1.16.48/skills/agent-deck/references/cli-reference.md) · [导入快捷键](https://github.com/asheshgoplani/agent-deck/blob/v1.16.48/skills/agent-deck/references/tui-reference.md#global) · [支持的 CLI](https://github.com/asheshgoplani/agent-deck/blob/v1.16.48/docs/guide/tools.md)
