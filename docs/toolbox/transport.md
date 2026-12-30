# 连接与通道

[访问架构](../common/access.md) 定义逻辑目标和通道的身份。这里说明协议客户端如何从候选地址建立连接、切换路径和保留失败原因。
访问耗时和尝试记录见[可观测性](observability.md#typescript-访问耗时)。

## 地址选择

Python 的 `ConnectionSource.addresses` 可声明 `AddressPolicy(environment, namespace, fallback_hosts)`；这是现有 Python 地址策略，
不要求与 TypeScript 的配置入参和 Transport API 同形。
IP 直接使用；Kubernetes 短名和指定 namespace 的两段 Service 名，以及 `name.namespace.svc[.<cluster-domain>]`
通过对应环境的 API 获取 ClusterIP（headless 使用 ready endpoints），不回退本机短名 DNS。
跨 namespace 使用带 `.svc` 的明确名称；其余域名按 DNS 返回顺序尝试 IP，候选去重。
未声明 AddressPolicy 时，名称解析仍由 Transport 所在的访问位置负责。

MySQL 以认证并选择 database 成功、OpenSearch 以初始化 HEAD 成功作为选中依据，保留客户端供后续请求使用。
地址初始化失败可以尝试下一个候选，鉴权或 database 错误不在同一地址上换通道重试。
SQL/搜索执行失败不重放。TLS 保留原始 servername 与 HTTP Host，不因 IP 或隧道映射关闭证书校验。
诊断分别提供配置 target、各次 endpoint/source/transport、失败原因与 selected_endpoint，不包含凭据。

## 连接建立与网络探测

TypeScript Transport uses the internal `connection/acquire` algorithm for ordered route attempts. The protocol adapter owns
handshake mechanics and classifies retryable connection failures; acquisition owns deadlines, cancellation,
route reporting and disposal of connections that arrive after their attempt ended. Queries, commands and
pipelines execute outside this flow and are never replayed by fallback.

- `connectTimeoutMs` covers one route's endpoint mapping and handshake/probe together.
- `acquireTimeoutMs` bounds the complete route sequence; omission uses the per-route budget times the route count.
- Expired acquisition budgets raise `TimeoutError extends ToolboxError`, exported from
  `@compforge/harness-toolbox/errors`, with `kind: "timeout"` and `code: "ETIMEDOUT"`.
  Protocol adapters preserve this error rather than relabeling it as a connection failure.
- OpenSearch defaults its per-route budget to `requestTimeoutMs` or 10 seconds; Redis defaults to `timeoutMs`.
  MySQL requires `connectTimeoutMs`. Query/command deadlines remain independent.
- Cancellation while resolving configuration or mapping a route stops waiting and preserves the caller's reason.
  A mapping that finishes later cannot start a handshake. Shared transports remain root-owned; stopping one
  acquisition does not dispose a transport borrowed by other clients.
- Native MySQL and Redis handshakes retain handles for cancellation; OpenSearch cancels its probe and closes
  its engine. Injected factories that ignore cancellation have late successful connections closed before publication.
- `onRoute` records only the selected route and the preceding safe failure category. Shared budget expiry uses
  `ETIMEDOUT`; authentication and protocol errors stop immediately. Credentials and protocol payloads are excluded.

Configuration resolution has root cancellation but no connection timeout: the acquisition budget starts after
resolution supplies the target. Non-cooperative injected work may finish later; its result is never exposed as ready.

Cancelable waits use `race-signal`; it preserves the abort reason and removes its listener after settling.
Stopping a wait does not stop I/O. Protocol adapters still abort requests or destroy connections, while Transport
retains shared channels and owns late-acquisition rollback. No separate async primitive is maintained in common or ts-stdx.

Protocol identity stays separate from the mapped dial address: forwarding never changes HTTP Host, S3 signing identity
or the original TLS DNS name. OpenSearch omits SNI for IP literals, keeps the successful probe's engine, and only
tries HTTP/HTTPS when the target has no explicit scheme. Authentication, TLS verification and cleanup failures are terminal.
The OpenSearch 3.6 adapter balances request accounting when request construction throws synchronously, so SDK close
does not poll forever. A Node child-process regression verifies natural exit after this failure without process.exit().

### TypeScript 环境、通道与数据源

通过 [KubernetesEnvironment](../common/runtime.md#environmentcontext) 借用 KubernetesAccess。
Pod 文件和日志使用环境的 exec、get、logs 等能力。MySQL、Redis、HTTP 等客户端通过以下 Provider 选择访问路径。

`ServicePortForwardTransport.provider(environment, namespace)` 复用环境按 namespace 持有的
ServicePortForwarder。关闭借用者时保留共享隧道。`PodRelayTransport.provider(environment, options)`
借用相同环境做 Pod 发现、exec 和指定 Pod 的端口转发。Relay 控制进程及其专用监听随 Relay 释放。
普通 exec 随操作取消。Relay 的长期 exec 和 Pod 转发只随所属 Transport 或 KubernetesAccess 释放，
让协议客户端在隧道仍可用时关闭会话。独立构造的 Transport 仍自行管理通道。

MySQL 握手成功后，Toolbox 持续监听连接错误。空闲连接丢失时移除对应缓存，下一次请求才重新建立会话。
`mysql.disconnect` 只记录错误类别。执行中的 SQL 发生断连时向调用方返回错误，禁止自动重放。

`clients.get(DirectTransport.provider(scope, cooldownMs))` 让同一根执行里的协议 Client 共享直连实例。
明确的 TCP 建连失败按目标地址冷却，默认 30 秒。身份验证失败和握手超时不会使其他账号跳过这条路径。

Pod relay 按逻辑 host 和 port 复用映射。单个目标准备失败时，本次调用返回错误，helper 按请求 ID
释放监听，再处理后续映射请求。下一次独立调用可以重试，已就绪的其他目标仍可用。
TypeScript 的并发调用共享建连过程，单个等待者取消只结束自己的等待。`pod-relay.map` span
按实际映射尝试记录耗时和状态，仅携带本次 relay 内的映射序号。控制通道失效会终止整个 relay。

TypeScript 在启动 helper 前共用一个候选发现和探测时限。单个容器的 exec 连接失败或目标消失时继续尝试下一个容器，
探测返回 HTTP 500 或缺少退出码时仍尝试备用解释器。可恢复的发现失败按 `discoveryCooldownMs` 冷却，默认 30 秒。认证、授权、取消和预算耗尽会停止探测。
`pod-relay.probe` 记录容器序号、解释器、是否可用、退出码或错误类别和安全错误码，省略命令、输出和原始错误。
已启动的 helper 与业务请求不会被重放。

### 在 Pod 内执行命令

TypeScript 的 `PodCommandTransport.run(argv, input, timeoutMs, signal?)` 调用宿主绑定的
`PodRunner`。宿主选择容器，校验退出状态并限制输出大小。命令必须已安装在目标容器内。
固定参数按 argv 传递，查询数据以 JSON 进入 stdin，调用方负责解析 stdout。
`PodPythonTransport` 使用同一执行逻辑，命令为解释器、`-c` 和脚本。

每次调用只执行一次。单次取消不影响其他调用，释放 Transport 会取消所有在途等待。
宿主应将信号传入 exec。远端命令也应限制执行时间，连接中断后无法确认远端进程已退出。
`pod-command.run` 只记录超时预算及执行状态，避免将参数、请求和响应写入追踪。

### 端口转发

TypeScript ServicePortForwardTransport 共享同一 namespace 的发现结果与转发；一个 borrower 取消不影响其它 borrower。
缓存检查子进程存活状态，已退出的隧道在下一次获取时重建；不重放已经失败的协议操作。
当前发现快照限于一次 Transport 生命周期，不承诺跟踪同名 Service 的 UID 替换。
dispose 等待晚到的转发并停止它，等待子进程退出；清理失败向根传播，不能用等待超时冒充释放成功。

### Endpoint 与连通性

TypeScript Common 的 `Endpoint` 以 scheme、host、port、secure 定义逻辑地址和 `id()`。
`Endpoint` 的可选字段 `name` 和 `description` 随探测结果保留。调用方通过 Executor 选择探测实例。
`DialEndpoint` 携带实际连接地址和可选的 TLS servername。
Endpoint 不携带执行适配器、凭据或完整资源 URL。Service、DataSource 与独立资源都可提供 Endpoint；关系归消费方。
Toolbox 的 `endpointFromUrl` 提取网络入口并剔除资源路径和签名，`validateEndpoint` 统一校验地址字段。

`secure` 表示加密传输要求，具体握手由协议决定；不表示可信下载策略允许访问或业务功能正常。
`probeConnectivity` 在调用方选择的执行环境观察 DNS、TCP、TLS 阶段及耗时，当前只支持
https/wss/tls 的直接 TLS。其它加密协议抛 `ProtocolError`（继承 `ToolboxError`，kind 为 `protocol`，code 为 `Unsupported`），不能降级为 TCP 成功。
协议客户端仍负责 MySQL 等协议内的 TLS 协商；网络失败证据与执行能力缺口分别保留。

`probeDns` 复用同一 Executor，单独解析 Endpoint 的主机名。默认从执行环境的 `/etc/resolv.conf` 读取首个
nameserver，按搜索域和 ndots 顺序发送 UDP A 查询。调用方可选 TCP 或 AAAA，也可指定解析器 IP 和端口
精确查询原域名。系统解析模式使用 `getaddrinfo`，结果可能来自本地缓存或 hosts 文件。
直接查询记录各候选域名的错误，区分发送失败（如 `EPERM`）、服务端应答（如 `REFUSED`）与超时。
解析器地址表示请求目的地，执行环境中的透明代理可能改变实际路径。
执行环境的 `/etc/resolv.conf` 可读时，`resolvConf` 保留其前 8 KiB 文本，超出时标记 `resolvConfTruncated`。
系统解析和显式指定解析器时，这份快照仅供对照，文件缺失或不可读也可继续探测。
