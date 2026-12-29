# Agent Dashboard · 后台转交 0.4.3

在 Windows 本机运行的 VS Code UI 扩展，适用于 VS Code 1.94 及以上。它通过本机调度台接入已打开的受信任 Remote SSH 或 Ubuntu WSL 工作区。无需安装到服务器。

## 使用

1. 从 VS Code 命令面板执行 **Extensions: Install from VSIX…**，选择随附的 `agent-dashboard.vsix`，用 `Start.cmd` 启动本机调度台。扩展 ID 仍为 `agent-deck-local.agent-deck-coordinator`，可直接升级。
2. 右下角 **Agent Dashboard** 后显示此窗口可转交的 AI 终端数。必要时执行 **Agent Dashboard: 重新同步后台终端**。请保留原窗口和终端。
3. 在调度台向经理指定要继续的原会话和任务。扩展在后台提交，不切换终端、不弹出确认框。经理会报告提交请求状态。调度台需在后续同步中匹配实际用户消息与紧随其后的 AI 回复，才会转回回复摘录。
4. 命令 **Agent Dashboard: 关联历史会话（只读）** 可用原始会话 ID 关联同目录历史，仅供查看。后台投递必须由进程清单在当前主机自动确认 Codex 或 AGY 的会话 ID。

## 保护措施与边界

- 不干预已有进程或改变焦点。若目标是前台 VS Code 窗口当前选中的终端，暂停转交。焦点切换、进程退出、身份冲突、会话变更、历史记录缺失或投递核验失败时也会中止。后台终端列表偶尔刷新失败，仍按本次投递的独立核验结果处理。
- 仅允许最多 2000 字的单行普通文本。合并换行和制表符，拒绝控制字符和命令符号。固定添加 `# 项目经理转交 ` 前缀。
- Dashboard 从原窗口派发的受管任务自动追加一次性完成标记，该后缀计入 2000 字限制。调度台只接受与本轮输入匹配、带正确收尾标记的最终答复，并根据实际代码差异发起独立审查。自动返工继续使用同一个窗口、终端、进程及历史会话，输入和提交前分别复核。手工敲入的工作不自动送审。
- 历史中需要脱敏的转交消息使用整条原文的摘要核对，历史页仍显示脱敏后的文字。返工意见超长时优先保留全部文件和行号及完整的问题描述，省略部分会在消息里提示。完整意见可在调度台的审查记录中查看。
- 写入前、提交前分别请求调度台重新扫描前台进程。两步间短暂停顿，避免 CLI 把提交键当作粘贴的换行。若第二次复核失败，终端中可能留有未提交文字。不会自动补发或重复提交。
- VS Code 稳定接口无法获知任意已有 CLI 的当前编辑行、审批提示或还未提交的字符，且不提供原子进程锁。只应向你知道停留在普通对话输入界面的 AI 终端转交。提交请求无法保证工具已收到，经理以会话同步结果为准。
- 不向普通 Shell、扩展伪终端、子代理、经理自身、断线终端、Windows 本机原生终端或身份不明的终端派发。现有 VS Code 终端完整滚屏不对扩展开放。历史来自调度台另行同步的工具会话文件。

## 数据和配对

使用 `window.terminals`、`Terminal.processId`、受信任的 Shell Integration 启停事件和 `Terminal.sendText`。只提取已知 CLI 可信启动命令或其启动信息中的会话 ID。扩展向本机调度台发送主机别名、路径、进程号、白名单终端简名、焦点与运行标记以及会话 ID。不会发送原始命令与滚屏。

调度台在 `%LOCALAPPDATA%/AgentDeckDispatch/vscode.key` 创建独立配对密钥。请求和响应均经 HMAC 验证，固定使用 `127.0.0.1:8765`。禁用扩展即可停止该窗口接入。禁用不会关闭终端。

[VS Code 扩展宿主](https://code.visualstudio.com/api/advanced-topics/extension-host) · [Shell Integration](https://code.visualstudio.com/docs/terminal/shell-integration) · [VS Code 终端写入实现](https://github.com/microsoft/vscode/blob/main/src/vs/workbench/contrib/terminal/browser/terminalInstance.ts) · [Codex 粘贴与提交处理](https://github.com/openai/codex/blob/main/codex-rs/tui/src/bottom_pane/paste_burst.rs)
