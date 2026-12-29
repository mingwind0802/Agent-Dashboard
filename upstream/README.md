# Agent Deck Web 调度台补丁

适配 [Agent Deck v1.16.48](https://github.com/asheshgoplani/agent-deck/tree/v1.16.48)，对应提交 `ed34091133de12106c781897a90c0c4bc375032a`。保留官方 Web 的 Fleet、Terminal 等页面，在桌面版的 Preact 页面注册表中添加“调度台”页签。补丁同时让官方 Service Worker 跳过调度台请求，避免缓存本地任务或私有主机信息。

## 默认运行

正常启动本机工作台即可，无需另编译 Go。登录后访问本机 [Agent Deck 调度页](http://127.0.0.1:8765/#dispatch) 或 [独立全宽页面](http://127.0.0.1:8765/dispatch/)。第一次打开原版界面时，代理会按需在 Ubuntu WSL 启动随附的官方二进制，仅监听随机回环端口。此进程使用默认配置文件和默认会话列表。Windows SSH 别名与跨机调度由调度台管理。端口 8765 的认证由本机程序处理。原版 Web 进程的随机凭证只通过标准输入和 WSL 的私有临时文件传递，浏览器收不到该令牌。

`lib/native.mjs` 以 `AGENTDECK_WEB_BUNDLE=0` 启动上游，加载 `apply.mjs`，在响应时应用同一份 `agent-deck-web.patch`。终端 WebSocket、事件流和 API 仍由原版 Agent Deck 提供。关闭程序会结束此 Web 子进程，不会主动停止已派出的 tmux 任务。

## 直接修改源码

如需将改动编进已有的 v1.16.48 本地源码树，在本目录运行。请把示例路径换成源码根目录。先检查，再写入。

```powershell
node .\apply.mjs "D:\src\agent-deck" --check
node .\apply.mjs "D:\src\agent-deck" --apply
node .\check.mjs "D:\src\agent-deck"
```

也可以使用 Git 的 `git apply` 命令应用同一补丁。恢复改动用 `node .\apply.mjs "D:\src\agent-deck" --reverse`。补丁仅修改 `internal/web/static/app/paneRegistry.js` 与 `internal/web/static/sw.js`。编译遵循该版本 [贡献说明](https://github.com/asheshgoplani/agent-deck/blob/v1.16.48/AGENTS.md)。若源码树中已有打包产物，应重新构建前端资源或保持开发模式，避免旧打包文件遮盖改动。

集成后，本机 8420 端口的原生页面也会显示调度台，加载本机 8765 的服务。需要同时运行调度程序并在相同浏览器登录，推荐直接从 8765 进入。其他主机名和公网访问不会显示该页签。不要将带管理权限的本机代理开放给外网。

## 隔离检查

`check.mjs` 使用指定的可信上游源码验证补丁、路由和 Service Worker，无需启动服务器。另有真实 Web 集成测试，需要 Windows、WSL Ubuntu、Python 3、tmux 和随附的 Linux 二进制。在调度程序根目录执行下列命令。测试使用临时 HOME、XDG 目录和独立 tmux 套接字，检查网页、API、SSE、WebSocket、来源校验和调度页签，未连接任何远程主机。

```powershell
$env:AD_NATIVE_TEST = '1'
node --test .\tests\native.test.mjs
```
