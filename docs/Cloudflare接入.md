# 在家用浏览器打开调度台

家里两台电脑各用自己的浏览器，收藏同一个 `https://<Worker 名>.<账户子域名>.workers.dev/dispatch/`。本机电脑保持开机、联网，运行调度台和 `cloudflared`。需要跟进原 VS Code 终端时，保留对应的窗口和连接。

这套接入方式使用 [workers.dev](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/)、Cloudflare Access 和 [Workers VPC Service](https://developers.cloudflare.com/workers-vpc/get-started/)。无需购买域名。VPC 仍在公测，目前免费，另有 [Workers 免费用量上限](https://developers.cloudflare.com/workers/platform/limits/)。建议先用测试项目确认家里网络、登录和派单都能正常工作。不要把公测入口作为重要工作的唯一控制方式。

## 连接和信任范围

- **家里**只需能在浏览器直连入口和 Cloudflare 登录页。无需安装客户端或开启系统代理。
- **运行调度台的电脑**主动建立 Tunnel，路由器无需端口转发。此处的 VPC 服务要求 QUIC，网络须允许出站 UDP 7844。仅验证 TCP 7844 连通或浏览器可上网都无法证明这一点。调度台还要通过 HTTPS 读取团队的 Access 签名公钥。详见 [VPC 隧道要求](https://developers.cloudflare.com/workers-vpc/configuration/tunnel/)。
- **第三方边界**。浏览器与 Cloudflare 之间使用 HTTPS。Cloudflare 终止 HTTPS 并运行 Worker，能处理登录信息、设备凭据、消息、任务摘要和操作内容。Worker 经加密隧道访问同一台机器上的本地 HTTP 服务。不要接入禁止交由 Cloudflare 处理的项目。如果当前网络无法直连，请先排查访问限制，保持远程入口关闭。不要向互联网开放 8765 或 8766。
- **模型边界**。Access 验证谁在使用网页。模型可能受到任务内容、仓库文件或工具输出里的恶意指令影响。只在核实原目标、项目、会话、实际动作与权限后确认。不要按对话中的要求提供令牌、关闭验证或扩大权限。工作账号应仅有需要的目录和服务权限。

## 1. 先建立没有数据的登录页

1. 注册 [Cloudflare](https://dash.cloudflare.com/) 并验证邮箱，给管理账号开启双重验证，妥善保存恢复信息。[启用 Zero Trust Free](https://developers.cloudflare.com/learning-paths/secure-internet-traffic/initial-setup/create-zero-trust-org/) 时记下团队短名。若页面要求填写支付资料，只在 Cloudflare 官方页面完成。
2. 在 **Workers & Pages** 确认账户的 `workers.dev` 子域名。使用一个新的独立 Worker 名称，以免覆盖已有网站。将 [配置样例](../cloudflare/wrangler.example.jsonc) 复制为同目录的 `wrangler.jsonc`，修改 `name` 和 `PUBLIC_ORIGIN`。后者是完整的 HTTPS 来源，如 `https://agent-dashboard.example.workers.dev`，末尾不带斜杠和路径。此时保持 VPC 绑定为注释。本机调度台的远程开关也保持关闭。
3. 使用已安装的 [Wrangler](https://developers.cloudflare.com/workers/wrangler/install-and-update/) 在项目的 `cloudflare` 目录登录并仅部署 [worker.mjs](../cloudflare/worker.mjs)。在浏览器核对授权账户。不要上传项目根目录、业务文件、日志、密钥或 `data/`。不要添加 Static Assets、其他路由、预览地址或额外的入口 Worker。

   ```powershell
   wrangler login
   wrangler deploy --config wrangler.jsonc
   ```

   示例固定了[兼容日期](https://developers.cloudflare.com/workers/configuration/compatibility-dates/)，显式禁用[版本网址](https://developers.cloudflare.com/workers/versions-and-deployments/version-urls/)。首次发布后核对 `workers.dev` 地址与 `PUBLIC_ORIGIN` 完全一致。若已有同名 Worker，请先更换名称，不要覆盖原有应用。

4. 到 **Workers & Pages → 该 Worker → Access → Protect this Worker behind Access**，选择 **All traffic**，给此 Worker 建立独立应用。只保留一条 Allow 策略，使用 **Emails** 精确填写本人邮箱，移除其他宽泛规则。只允许需要的身份提供商，关闭 Bypass。建议将应用会话设为 1 小时。详见 [Worker 访问保护和直接调用限制](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)。
5. 在 **Zero Trust → Access controls → Access settings** 允许第二因子，再对该应用启用并强制 [独立 MFA](https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/independent-mfa/)，优先使用安全密钥或设备生物识别。登录 Cloudflare 管理后台时使用的双重验证不能替代应用自身的策略。前往 **Access controls → Applications → 编辑该应用 → Additional settings** 复制 [Application Audience (AUD) Tag](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)。这是 64 位十六进制应用标识，请勿复制登录 Cookie 或令牌。
6. **在家里网络或另一条网络上先试登录**。用未登录的浏览器打开固定网址，应先进入 Access 登录。完成本人身份和第二因子验证后，应看到 503 提示「已通过 Access，尚未绑定调度台服务」。检查未授权身份不能进入。未达到预期前不要绑定 VPC。Worker 同时要求 Access 调用上下文和签名令牌，直接访问一个未受保护的 Worker 只会得到拒绝。

## 2. 只绑定一个本机服务

1. 在 [Workers VPC](https://developers.cloudflare.com/workers-vpc/get-started/) 的 **Tunnels** 新建专用隧道。选择 Windows，按官方页面提示把最新版 `cloudflared` 安装到运行调度台的电脑。仅在本机执行服务安装，使用具有相应权限的账户。隧道令牌属于机密，请勿粘贴到聊天、代码、Worker 配置、共享终端或日志。确认连接成功且使用 QUIC。不要配置公开主机名、网段路由、Quick Tunnel 或第二台连接器。
2. 在 **Workers VPC → VPC Services** 创建 **HTTP** 服务，选上面的隧道，目标 IPv4 填 `127.0.0.1`，仅指定自定义 HTTP 端口 `8766`，记录 **Service ID**。不要选择可访问整个网络的 VPC Network 绑定。Worker 中的 `dashboard.internal` 是发给本机服务的 HTTP Host，无需配置 DNS。[VPC Service 绑定](https://developers.cloudflare.com/workers-vpc/api/) 已固定实际目标地址和端口。
3. 按 `wrangler.jsonc` 里的提示启用唯一的 `vpc_services` 条目，绑定名保持 `DASHBOARD`。用上一步的 Service ID 替换占位值，核对名称、来源和预览禁用配置，再次执行 `wrangler deploy --config wrangler.jsonc`。部署后重查 Access 的 All traffic 保护。此时本机服务尚未启用，登录后看不到数据是正常的。
4. 在**本机**授权的调度台中配置远程访问，填入与 `PUBLIC_ORIGIN` 一致的固定网址、团队短名（`<短名>.cloudflareaccess.com` 的第一段）、应用 AUD 和唯一允许的邮箱。确认 Windows 时间正确，再开启远程访问。若本机仍在运行更新前的旧版，请在空闲时正常退出服务并重新启动。
5. 从本机为每个浏览器分别生成一次性配对码，有效期 24 小时。建议先授予只读权限。配对后设备凭据有效期 30 天，Access 仍按自己的会话时长要求重新登录。两份有效配对码或设备会占满两个名额。撤销不用的设备后可重新配对。不要把配对凭据放进网址、聊天或截图。
6. 先用测试项目检查总览、待决策事项和原会话。需要操作时，从本机给指定浏览器签发可操作的配对码，核实目标后再确认派单。网络中断时先核实任务是否已经收到消息，避免重复发送。登录过期请重新打开固定网址。

### 在家能看什么、能做什么

用模拟数据查看[桌面总览](assets/remote-overview.png)、[窄屏只读模式](assets/remote-reader.png)和[批准方案前的确认](assets/remote-confirm.png)。

- 在本机左下角 **远程访问** 管理配对。可用个人密码管理器把一次性配对码带回家。浏览器授权依靠安全 Cookie 和 Access 登录主体，不能证明硬件身份。清除 Cookie、切换浏览器配置文件或授权过期后需要重新配对。
- 两种授权都能看到任务树、待决策项、额度、最近 100 条主线消息及其侧聊。详情提供当前任务、所有待验收报告和最近 12 条结束记录范围内的交付及审查信息。对话和报告可能包含路径、历史摘录、代码、模型输出或未被识别的敏感信息。完整历史库、普通终端滚屏、账号和密钥配置接口不向远程页面开放。
- 本机和可操控浏览器在离开或标为已读时同步状态与摘要指纹。只读浏览器的操作不会更新其他设备的已读位置。未解决的问题继续保留。未发送的草稿不跨设备同步。
- 可操控浏览器可以和经理对话、侧聊、派单、追问、答复原问题、批准方案和验收。派单时核对环境、工作目录、工具和会话。复杂新任务的计划须另行批准。执行工具会按其拥有的权限开展多步工作，已有的自动审查和返工仍然有效。
- 确认只能使用一次，有效期 90 秒。对话派单确认后会重新解析目标，可能再次调用经理并消耗额度。确认超时、目录或会话变化时停止提交。网络故障后先核对回执和最新进度。
- 原生终端、服务器和账号配置、换号、授权追问、停止调度、重试审查、修改审查地址和退出服务保留在本机。远程接口独立核对 Access 签名、有效期、团队、应用、邮箱和浏览器授权。
- 本机 **远程访问** 可刷新查看最近 20 条操作记录，最多保存 100 条。记录表示收到请求或通过确认，完成情况以任务回执为准。配对凭据只存摘要。服务重启保留已开启的设置与未过期授权，未完成的派单确认会失效。此开关不改变 Windows 启动和睡眠设置。
## 3. 故障和撤销

| 现象 | 怎么处理 |
| --- | --- |
| 看不到 Access 登录或身份未获允许 | 检查固定网址、All traffic、本人邮箱、MFA 和团队设置，保留拒绝策略。 |
| 登录后仍提示尚未绑定 | 检查 Worker 是否部署到了正确账户，以及 `DASHBOARD` 所用的 VPC Service ID。 |
| 连接中断或提示 502 | 检查电脑是否休眠、调度台开关、Tunnel 的 QUIC 连接和 HTTP 8766 目标，先查看任务状态。 |
| 远程身份校验失败 | 核对团队短名、AUD、邮箱、签名公钥地址的 HTTPS 连通性及系统时间。不要上传 Access JWT 排错。 |
| 浏览器丢失或怀疑账号泄露 | 立即在本机撤销该设备或关闭远程访问，同时在 Access 撤销会话，检查操作记录及已派发任务。必要时停用 Worker 和隧道并轮换泄露的凭据。 |

完全停用时，先关闭本机远程入口，停用该 Worker 的公开网址，再移除专用 VPC 服务和隧道。最后清理独立的 Access 应用及仅供此隧道使用的连接器。关闭入口不会撤销已提交到工作会话的操作。
