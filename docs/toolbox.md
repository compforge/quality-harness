# 基础设施访问与采集

Toolbox 提供可被测试、诊断和业务适配复用的协议 Client、Transport 与有界采集能力。
调用方选择目标、授权、执行时机、预算和判定标准；工具箱保留访问结果、失败原因与覆盖范围。
中立生命周期契约归 common，具体协议和平台 I/O 归 toolbox，依赖方向为 toolbox → common → 标准库。

关于 Endpoint 身份、Client 与 Transport 的职责划分及失败恢复，见[基础设施访问架构](access.md)。

## 客户端与生命周期

TypeScript 平台工具箱位于 `sdks/typescript/toolbox`，独立发布为 `@compforge/harness-toolbox`；
Python 位于 `sdks/python/toolbox`，独立分发为 `harness-toolbox`。
它可供诊断宿主、业务适配与测试执行方复用，不要求调用方创建 Case 或依赖某个 Harness。

- **Client**：拥有协议资源和操作，负责初始化与幂等销毁，包括初始化失败后的部分资源清理。
- **ClientProvider**：通过 client_key / clientKey 标识客户端配置，以 create_client / createClient 构造 Client；构造阶段不执行外部访问。
- **DataSource**：具有数据来源语义的 ClientProvider，例如数据库、日志和指标，不代表所有环境操作。
  Python Protocol / TypeScript interface 声明契约，具体实现提供后端与访问配置；
  `kind` 与身份的分工见下文 [DataSource、能力家族与后端 kind](#datasource能力家族与后端-kind)。
  可选 `description` 用于说明来源用途与数据范围，供能力发现和报告展示；不得包含凭据，也不参与客户端复用身份。
- **ClientManager**：在一次根执行中按 `clientKey` / `client_key` 复用初始化中的异步任务和成功的 Client。
  初始化失败完成清理后允许重试；结束时取消并等待进行中的初始化，再按依赖顺序逆序销毁。
  `get(provider)` 借用共享实例；`create(factory)` 每次创建可由 caller 提前销毁的实例，根结束时仍兜底回收。
- **Transport**：选择和准备直连、端口转发、Pod relay 等有限的访问路径，拥有通道的创建、失效和关闭。
  TypeScript Transport 实现 common 的生命周期契约，可以与协议 Client 使用同一个 Manager，无需 TransportManager。

TypeScript 的 `ClientProvider` 由 `ClientKey` 和 `ClientFactory` 组成。
`get` 在构造前按键复用，`create` 只需要工厂。Client 和 Transport 都通过 `Lifecycle` 接入管理。

TypeScript 协议 Client 接收已解析配置（或异步配置函数）和一个 Transport。
配置语义归 provider，协议与握手归 Client，路径选择与准备归 Transport；`connection/acquire` 是内部算法。
同一个 Transport 可供 OpenSearch、MySQL、Redis、S3 Client 复用。Client 只销毁自己的会话、池与在途请求，
Transport 按需创建，直到根 Manager 结束才销毁。根取消先停止借用方等待，资源关闭仍按 Client → Transport 排序。

调用方创建根 ClientManager，将 get/create 的受限视图传给嵌套或并发工作，并在根执行结束时统一 dispose。
工厂依赖视图只提供 get；共享 Client 的借用者不能提前关闭它，需要独立寿命时使用 create。
客户端复用键必须覆盖影响复用的协议、目标、Transport、配置与凭据。用 `client_key` / `clientKey` 生成摘要，
避免凭据出现在可观察 key 中。
共享容量和策略在一个根执行中保持一致，不能用同一个 key 请求相互冲突的策略。

ClientProvider 是“可提供 Client 的对象”的共同契约；可访问的具体 Environment 和 DataSource 都实现它。
ClientManager 接收它们：clients.get(environment) / clients.get(datasource)，并负责复用和释放。
通用 Environment 只表达身份，不强迫没有访问实现的环境提供空客户端。构造时接收只含 get 的借用视图，初始化期间通过它取得
依赖客户端；依赖图须无环，消费者不释放借用对象。TS 额外接收根 AbortSignal。
初始化失败且清理成功后允许重试；清理失败则保留失败身份、禁止重建，并在根释放时报告错误。

Client 是执行期稳定的协议操作入口；Transport 内部的 worker、隧道可以失效和替换。
数据库认证、事务与 HTTP 连接池等协议会话仍归 Client / 原生库。这里没有跨协议的公共 Session。
通道中断使本次请求失败并淘汰该通道，下一个独立请求才可以重连；已发送的业务操作不自动重放。
最终 dispose / scope exit 后不允许重开，借用者不关闭共享通道。

### DataSource 身份

`Identity.id()` 标识已解析的数据源及其访问范围。具体 source 定义等价条件，Service 归属和
`description` 不参与判断，id 中禁止包含明文凭据。
`ClientManager.get` 只读取 `ClientProvider.clientKey`（Python 为 `client_key`）。在同一个 Manager 中，
相同的键表示调用方可以共用同一个运行时实例。每个 Transport 也按自己的配置生成复用键。

两种等价条件一致时，`id()` 可以直接返回客户端复用键。若某个 source 的身份只取决于目标和访问范围，
连接池上限从 4 改到 16 时可以保留同一 id，但必须生成不同的客户端复用键。两组客户端仍可借用同一个
配置相同的 Pod relay。
消费方只在明确的一次执行范围内、对相同操作及参数复用结果；身份相同不自动缓存读取或授权另一项操作。

### DataSource、能力家族与后端 kind

DataSource 表达一个具体、可访问的数据源实例，绑定实际目标、认证、访问范围与容量配置。
`id()` 标识 source 的访问等价范围，`clientKey` / `client_key` 决定客户端复用；`kind` 只标识
具体后端实现。同 kind 不代表同实例、同身份、同访问权限或可复用检查结果。

| 概念 | 表达内容 | 示例 |
|---|---|---|
| 能力家族 | 消费方可依赖的能力接口或模块；配置需要分派家族时用 `type` | `db`、`vectordb`、`metricdb` |
| `DataSource.kind` | 具体后端实现的稳定、非空标识 | `mysql`、`postgresql`、`opensearch`、`elasticsearch`、`milvus`、`prometheus`、`victoriametrics` |
| source 身份 | 具体目标及访问上下文的等价范围 | 同为 MySQL 的两个数据库可以有不同 id |
| `description` | 供人阅读的用途与数据范围 | 测试环境聊天服务数据库 |

`kind` 使用稳定的小写后端名称，不使用实例名、别名或 Service 名称；也不表达查询语言、API
兼容程度或版本。MySQL 与 PostgreSQL 都支持 SQL，仍分别使用 `mysql` 与 `postgresql`；
OpenSearch、Elasticsearch 与 Milvus 分别使用 `opensearch`、`elasticsearch` 与 `milvus`；
Prometheus 与 VictoriaMetrics 即使共享查询 API，也分别使用 `prometheus` 与 `victoriametrics`。
消费方按 kind 选择查询策略，toolbox 按 kind 选择已实现的 adapter；URL、指标是否存在和
Service 归属不能代替 kind。后端版本、访问参数与能力限制由各自配置和契约表达。

common 的 `DataSource.kind` 是开放字符串，不维护跨能力家族的封闭枚举。具体客户端可以将
它收窄为当前支持的 kind 集合，遇到未支持的值显式失败。表中示例约定命名，不表示相应
adapter 已实现；能力家族也不保证其下所有后端共享完整 API。当前 VectorDB 仅归组
OpenSearch 原生实现，MetricDB 提供统一查询入口及 Prometheus / VictoriaMetrics adapter。

例如 `type: metricdb, kind: victoriametrics` 分别表达能力家族与具体后端；两个 VM source
可有相同 kind，却因租户、目标、凭据或访问路径不同而具有不同身份。`Operation.observes` 的
`kind` 匹配这个后端标识；probe 自身的 `type` 表达探测能力类别，例如 `metricdb`。

## 运行目标与访问绑定

Environment 与 Service 描述逻辑运行目标；Service 通过 `workloads` 声明零个或多个运行载体。
Workload 是部署引用，不是实时实例列表，不保证目标此刻存在。部署配置负责提供和更新映射，
映射变化不改变逻辑 Service 身份。多个 Service 也可以引用同一个 Workload。

Python common 提供 `Workload` 与 `KubernetesWorkload`。后者以 namespace/kind/name 精确定位
Deployment、StatefulSet、DaemonSet 或 Pod；container 是可选操作配置。Kubernetes Service 是网络
入口，不属于 Workload。执行方根据声明查询 Pod 快照，再选择采样或聚合策略。

Toolbox 的范围是通用基础设施访问与操作，包括数据库、OpenSearch、Transport、进程与 Kubernetes，
不以 Workload 为中心。Workload 操作只是其中一组能力；直接访问数据库无需构造 Service 或 Workload。
`harness_toolbox.environment` 适配逻辑环境的访问配置，`ServiceDataSource` 可关联 Service 与独立 DataSource；
数据库执行入口是 DataSource/Client，逻辑服务解析不进入协议客户端。

ClientManager 属于根执行，按实际访问配置、凭据与容量复用客户端并集中释放。环境名、服务名或
Workload 名不能代替连接身份。EnvironmentContext 绑定本次环境、借用入口与预算，不自行创建或销毁连接。
Python 的 Environment、EnvironmentContext、Service、Client、ClientProvider、DataSource、
ClientManager、ServiceDataSource 与配置 key 归独立的 harness-common；具体协议客户端、Transport、
地址解析、具体 KubernetesEnvironment 及其配置解析归 harness-toolbox。依赖方向为 toolbox → common → 标准库；LLM HTTP 客户端位于
`harness_toolbox.llm`，通过 `harness-toolbox[llm]` 引入 httpx。toolbox 转导出中立生命周期符号。

共享层按语言独立组织：Python 位于 `sdks/python/common`，TypeScript 位于
`sdks/typescript/common`，分别发布 `harness-common` 与 `@compforge/harness-common`。
TypeScript common 承载 Client、ClientProvider、DataSource、ClientManager、EnvironmentContext、ServiceDataSource
与配置 key；Service 关联保留消费方的 Service 类型，不引入 Doctor 或平台专用定义。
两种语言不要求功能覆盖完全相同；TypeScript toolbox 同样只转导出中立生命周期符号。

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

## TypeScript 访问耗时

在一次执行的入口用 `@compforge/harness-common` 的 `withAccessTracer(tracer, work)` 包住工作和
`ClientManager.dispose()`。消费方实现同步的 `AccessTracer.startSpan` 和 `endSpan`，负责生成 ID、
关联调用方的父 span 和保存结果。common 通过异步上下文传递父 ID，并行调用各自继承调用点的父 span。
未安装 tracer 时直接执行工作。消费方和 toolbox 需使用同一份 common 实例。

| Span | 如何解释耗时 |
| --- | --- |
| `client.initialize` | 包括构造、解析配置、获取依赖及初始化。失败时包含回滚耗时 |
| `client.reuse` | `ready=false` 表示调用时尚未就绪，多个调用方可等待同一份初始化。用 manager 内的 `clientId` 关联 |
| `client.dispose` | manager 发起的清理，`rollback=true` 表示初始化失败后的回收 |
| `concurrency.wait` | 仅在没有空闲槽位时记录，`ahead` 为排在本次请求前面的等待数 |
| `transport.acquire` | 一次获取连接或路由的总耗时，包含全部尝试和最终发布 |
| `connection.attempt` | `route` 是候选路由。MySQL、Redis 和 OpenSearch 映射完成后记录 `mappingMs` 和 `transport`，可判断握手或探测是否开始。HTTP、S3 只在此处准备路由 |

`traceAccess` 以调用方等待的 Promise 为边界，返回原 Promise。超时计为 `failed`，错误码为
`ETIMEDOUT`，调用方取消且原样抛出取消原因时计为 `cancelled`。迟到的连接由 transport 回收。
每次尝试单独结束，因此一次获取成功仍可包含失败的尝试。父子 span 和并发等待的耗时会重叠。

自定义操作名、路由名和属性只使用可公开的标签与计数。内置 span 省略连接地址、凭据、客户端键、
请求内容和错误正文。错误码仅接受整数或大写标识符。tracer 回调应快速返回，同步异常不会触发重试。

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

`KubernetesEnvironment` 描述环境并提供 `KubernetesAccess`。`KubernetesAccess`、Transport 和协议 Client
都通过 `initialize()` 和 `dispose()` 接入根 ClientManager 的生命周期管理。Manager 按依赖顺序初始化并逆序释放。
Pod 文件和日志直接借用环境的 exec、get、logs 等能力。MySQL、Redis、HTTP 等协议客户端借用 Transport，负责建立协议会话。

`ServicePortForwardTransport.provider(environment, namespace)` 复用环境按 namespace 持有的
ServicePortForwarder。关闭借用者时保留共享隧道。`PodRelayTransport.provider(environment, options)`
借用相同环境做 Pod 发现、exec 和指定 Pod 的端口转发。Relay 控制进程及其专用监听随 Relay 释放。
独立构造的 Transport 仍自行管理通道。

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

### 端口转发

TypeScript ServicePortForwardTransport 共享同一 namespace 的发现结果与转发；一个 borrower 取消不影响其它 borrower。
缓存检查子进程存活状态，已退出的隧道在下一次获取时重建；不重放已经失败的协议操作。
当前发现快照限于一次 Transport 生命周期，不承诺跟踪同名 Service 的 UID 替换。
dispose 等待晚到的转发并停止它，等待子进程退出；清理失败向根传播，不能用等待超时冒充释放成功。

### Endpoint 与连通性

TypeScript Common 的 `Endpoint` 以 scheme、host、port、secure 定义逻辑地址和 `id()`。
`EndpointDeclaration` 将地址与消费方的 name、description 和 workload 关联，供调用方定位访问与探测实例。
`DialEndpoint` 携带实际连接地址和可选的 TLS servername。
Endpoint 不携带执行适配器、凭据或完整资源 URL。Service、DataSource 与独立资源都可提供 Endpoint；关系归消费方。
Toolbox 的 `endpointFromUrl` 提取网络入口并剔除资源路径和签名，`validateEndpoint` 统一校验地址字段。

`secure` 表示加密传输要求，具体握手由协议决定；不表示可信下载策略允许访问或业务功能正常。
`probeConnectivity` 在调用方选择的执行环境观察 DNS、TCP、TLS 阶段及耗时，当前只支持
https/wss/tls 的直接 TLS。其它加密协议抛 `ProtocolError`（继承 `ToolboxError`，kind 为 `protocol`，code 为 `Unsupported`），不能降级为 TCP 成功。
协议客户端仍负责 MySQL 等协议内的 TLS 协商；网络失败证据与执行能力缺口分别保留。

## 读取范围

`ClientManager` 共享连接与客户端状态；`DataLoader` 共享一轮读取的结果、错误和在途任务。
调用方显式创建读取范围，适配器用 DataSource 配置和完整查询参数决定共享键。
单个等待者取消不影响其它等待者；范围退出会取消并等待未完成读取，再释放结果。
范围应嵌套在 ClientManager 内；消费方不能修改共享结果。DataLoader 只做单轮缓存和去重，
不自动 batch，也不保证 Kubernetes 与 Prometheus 等不同来源处于同一原子快照。
`ResourceListClient.list(..., scope=scope)` 和 `MetricClient.read(..., scope=scope)`
都支持这个可选参数，不传时每次重新访问。
TypeScript DataLoader 显式声明条目数与序列化结果字节预算；超出容量的读取正常执行但不保留。
关闭时向 operation 发出 AbortSignal 并等待退出；operation 必须响应信号才能及时取消。

TypeScript 数据库适配器 `withReadScope` 将读取接入同一个 DataLoader，按完整数据库身份、SQL
与参数类型隔离。适配器借用 scope 和数据库，关闭权归调用方；底层查询的取消与超时仍归 Client。
相同读取共享结果和失败，不能视作数据库一致性快照。批量操作复用命中项，将缺失项有序交给数据库。

## 协议客户端

MySQL、Redis、OpenSearch、S3 和 Kubernetes 客户端实现这些原语。连接、排队、取消、资源释放属于工具箱；
授权、业务 SQL、Redis key、索引规则、采集时机和结果解释仍属于消费方。

### HTTP

`HttpClient` accepts a logical HTTP(S) endpoint, a borrowed `Transport`, and explicit concurrency,
connect/request deadlines and response-byte limits. It shares HTTP handler mechanics with S3,
including original Host and certificate identity through a mapped route. It exposes bounded
`request(path, options)` responses: status, headers and fully consumed bytes. Oversized bodies fail;
cancellation destroys the body before releasing capacity. No response stream escapes its lifecycle.

A request can only address the configured origin. Redirects and non-success statuses are returned,
not followed or retried. Caller cancellation only stops that request; disposing the client aborts
its operations and destroys its pools, while the root retains ownership of the borrowed Transport.
Route preparation may select another candidate; an HTTP operation is never replayed on another route.
Protocol adapters retain credential, signing and response interpretation rules. HTTP is a Client,
not a new Transport variant.

### MySQL

MySQL 只在初始化阶段切换地址，建连网络错误可以切换
Transport，认证错误或已开始执行的 SQL 错误不得触发重放。相互独立的语句可用 `queryBatch` 合并提交：
Pod Transport 下进程启动、exec 握手与认证只发生一次，语句按提交顺序执行，任一失败即整批失败（fail-fast）。

TypeScript MySQL 的有界查询 helper 为调用方提供的 SQL 追加经过整数校验的 LIMIT，并通过额外一行
判断截断；表结构、过滤条件和查询优先级仍由业务方拥有。`queryReadonly` 继续负责独立只读会话的
行数、字节与时间预算，两种能力不混用语义。

### Redis

TypeScript RedisClient 持有完整的 single / sentinel / cluster 配置。endpoints 在三种模式下分别表示
单机、Cluster 或 Sentinel 的种子地址，Sentinel 与数据节点的身份分别保存。所有节点使用同一组有序
TCP Transport；只在建连网络失败时切换，鉴权失败不切换，命令和 pipeline 不自动重放。connectTimeoutMs
约束单条路径的地址映射与握手，默认使用命令的 timeoutMs；acquireTimeoutMs 约束全部候选路径的总期限，
默认按单条路径预算乘候选数量。总预算耗尽不再启动下一条路径。根 signal 取消建连与在途命令；失效连接在下一次获取时重建，最终 dispose 后不可重开。
拓扑发现实现属于 toolbox，Client.topology() 按需刷新；诊断采样、业务 key 与结果缓存策略由消费方决定。

### S3

TypeScript 的 S3DataSource 把调用方已解析的连接配置、凭据、访问路径身份和容量策略绑定为复用身份。
S3Client 基于官方 SDK 提供只读 metadata、单页列表和有界对象读取；业务 bucket/key 规则、扫描总预算、
授权与证据解释归消费方。MinIO 等平台管理指标不是 S3 数据面接口，不进入此 client。

并发槽覆盖完整请求及响应流消费，截止时间覆盖排队；取消或销毁会终止读流并释放连接池。列表不自动
遍历后续页，正文达到预算时关闭读流并标记截断。SDK 错误保留状态，HEAD 权限拒绝不能伪装成对象不存在。

Transport 只映射连接地址，不改变签名 Host 或 TLS 身份；映射通道使用 path-style，并保持证书校验。
调用方提供私有 CA 时只改变信任来源，不关闭验证。client 初始化仅准备协议资源和访问路径，不用
ListBuckets 预检强加账号级权限，也不自动重放失败请求。

S3 失败的 `S3Error.toJSON()` 附带 `request` 诊断：最后观察到的阶段、相对操作开始的时间点、
逻辑 Host 与实际拨号地址、socket 复用、配置的连接/请求预算及原始错误链中的安全 code。
`timeoutSource` 区分整个操作到期与 HTTP handler 超时；服务端返回的 408/504 仍由 HTTP 状态表达，
不标记为本地超时。SDK 提供时保留 `attempts` 和 RequestId。

这些事实直接观察同一次 Node HTTP 请求，不额外拨号或重发。时间点是观察偏移，不是服务端耗时；
`request_sent` 只说明本地请求流写完，不证明服务端已接收或提交对象。运行时未提供原生事件时，
`nativeRequestObserved` 为 false，只保留 handler 已观察到的阶段，不补造 DNS/TCP/TLS 结论。
同一路径的 `HttpClient` 下载失败经 `S3Error.from(error)` 转换后也保留诊断。请求结束移除监听器，
取消原因与借用 Transport 的销毁权保持不变。诊断不记录 URL path/query、header、正文、凭据或原始错误消息。

## Kubernetes

TypeScript 的根 `KubernetesAccess` 直接提供 `get(ref)` / `list(query)`，返回资源对象和结构化
`KubernetesError`。查询声明 API version 与 resource 的 REST 复数名，适用于内置资源与 CRD；
不解析 kubectl argv，不把 API 结果转换成 stdout/stderr。列表保留分页 metadata，调用方显式选择
后续页。根客户端使用配置的 namespace，查询可覆盖；`inNamespace()` 返回固定 namespace 的借用视图。

根客户端拥有一个长期存活的 HTTP transport，跨 namespace 与资源类型复用连接；Workload 解析走
相同 get/list 入口。直接 get/list 每次请求重新应用 kubeconfig 认证并读取远端。认证配置与连接生命周期
分别由 KubeConfig 和 transport 持有；SDK 的 Agent 创建细节只存在于 transport 的认证适配处。
TLS/代理身份变化时旧池待在途读取结束后回收。期限覆盖排队、认证与响应读取，根客户端关闭时取消
在途任务并销毁池。借用视图没有关闭权，外部注入的资源读取器由其创建方管理。

创建 TypeScript 客户端时可传 `new KubernetesAccess({ kubeconfig, namespace, useCache: true })`。
`useCache` 默认为 false，适合一次性查询。启用后，首次完整 list 按 API 资源、namespace 和 selectors
启动分页 LIST/WATCH。同一范围的并发首读共享首轮完整 LIST，各自取得独立副本。LIST 完成后、WATCH 建连中的新查询等待本次建连结果。普通断线从最后处理的 resourceVersion
续接，版本过期时重新 LIST。缓存就绪后 list 返回独立副本；同步失败或连接中断时自动直读远端。等待与兜底共用调用方的期限，取消单次读取不影响后台同步；
直读失败沿用原有错误语义。空集合也是有效缓存。显式分页的 list 与单对象 get 始终直读。
各集合独立推进，快照最终一致。WATCH 使用独立连接，根 client dispose 释放所有同步任务。需要观测时可订阅 Node diagnostics channel
`harness-toolbox.kubernetes.cache`，查看资源路径、连接就绪或重试状态及错误类别。

资源读取使用 kubeconfig 中的显式 `proxy-url`，不依据 shell 代理环境变量切换执行方式。失败直接
返回，不通过另一条路径重放。`exec` 与 `forward` 是独立流式操作；根客户端不提供 `run(argv)`。
TypeScript exec 按输入在执行前选择通道：无 stdin 直接连接 Pod exec WebSocket，不预读 Pod；
显式提供 stdin（包括空输入）时使用 kubectl exec -i，兼容旧集群的输入 EOF。失败不重放命令。
每次 exec 使用独立流式会话，根持有配置和容量，认证随请求刷新；取消根会终止在途和排队会话。
exec 使用独立槽位池，容量和字节预算取根 ResourceLimits；单次 timeout 可覆盖默认期限，
期限覆盖排队、认证、握手和执行。stdout/stderr 分流，原生路径按远端 status、kubectl 路径按进程退出码判定结果；
保留输出与单帧有字节上限，关闭 collectStdout 后由流式消费方控制总量。
无 stdin 时支持 v4/v5；有 stdin 时由 kubectl 处理 SPDY/v5 输入半关闭，避免 v4 命令等不到 EOF。
stdin exec 与 forward 均要求 Host 安装兼容集群版本的 kubectl；exec 共用根容量、输出预算和取消，
结果 command 记录实际执行通道，kubectl 原始 stderr 保留访问失败原因，不解析为结构化 HTTP 状态。
Bun 不暴露握手拒绝的 HTTP 状态，保持 unknown connection failure。Bun 代理 WebSocket 的
销毁和 TLS 名称覆盖存在限制，因此 kubeconfig proxy 下原生 exec 明确拒绝，需使用 Node Host
或调用方显式提供 Executor；不绕过代理、不关闭证书验证、不在命令可能执行后重放。
连接复用不改变采集调度并发度。

Kubernetes Driver 是面向 e2e、perf 等多个 Harness 的中立工具，不是独立的 Kube Harness。Go
实现位于 `sdks/go/toolbox/kube`，Python async 实现位于 `sdks/python/toolbox/harness_toolbox/kube`；两端使用语言惯用
API，共享以下控制与观测语义：

- 从显式 kubeconfig 或 Pod 内身份创建 client，并显式配置 request timeout 与语言对应的 client 容量
  （Go QPS / burst，Python connection pool）；
- 按 label selector 获取确定顺序的 Pod 快照；Python 也可从 Kubernetes Service 或 workload controller 的完整 selector 查询，缺失资源、无 selector 与权限错误分别处理；
- 以 Pod name + UID 锁定物理实例，避免延迟动作误操作同名替代 Pod；
- 按正常终止流程或零宽限强制删除指定 Pod，等待替代实例、Ready 或 Unschedulable 状态；
- 按 Pod UID 采集 Kubernetes Event，作为报告或失败分析证据。

Python 使用者通过 `harness-toolbox[kube]` 安装可选的 `kubernetes-asyncio` 依赖。两种实现都要求调用方
显式提供 namespace、请求超时和客户端容量参数；Go 使用 context 控制等待期限，Python 使用 async
方法的 `timeout_s` 控制等待期限。

Driver 只返回平台事实和执行结果。消费方仍负责提供 namespace、selector、动作时机和超时，并由所属
Harness 或被测项目判断这些事实表示恢复成功、容量不足还是其它结果。例如，恢复 e2e 可以组合删除
Pod、等待 replacement 和业务请求验证；perf 可以在发压期间采集 Pod 状态与 Event，但二者不因此
共享故障 Case、负载模型或 Verdict 规则。

环境、凭据、目标 revision、操作窗口和授权由部署领域持有。工具箱提供 API 或 Job 可调用的原语，
不意味着调用方可以绕过这些约束。

Python 同时提供 Pod 创建、exec、port-forward、日志采集及上述控制和等待能力；
TypeScript 提供 exec、port-forward、Pod/Service 投影与日志采集；Go 提供上述控制和等待能力。各语言的能力覆盖可以不同，共有的 namespace、实例身份、取消及资源容量语义应保持
一致。原始执行通道不替代宿主授权，不自动将低层 kubectl 命令升级为具有 UID 保护的语义操作。

### 原始资源与权限实验

Python KubernetesClient.resources 使用 `kubernetes-asyncio` 的动态 API，复用同一
连接池与请求预算，支持原始 manifest 的创建、读取、列举和带 UID 条件的删除。
Pod、ConfigMap 等命名空间资源限制在 client 的 namespace；Node、Namespace、admission
配置等集群资源仍受 API 权限约束。原始 manifest 保留 admission 后的字段，便于比较提交
配置与实际配置，不在 toolbox 复制各种产品的 Pod schema。

Pod 完成等待返回成功或失败的终态，日志通过原生 API 有界读取；二者均核验 Pod UID。
创建哪些资源、何时清理、如何保存证据与解释准入拒绝由消费方拥有。
### 本地与 Environment Host 上的统一资源访问

`KubernetesEnvironment` 自身提供 client_key / create_client，Options 是其访问配置的一部分。
`clients.get(environment)` 在本机借用
原生 Kubernetes 连接池，在 SSH Host 上通过持续存活的 `python3 -m harness_toolbox.kube.worker`
执行相同的原生资源操作。支持 manifest create / get / list / UID delete、删除等待、Pod 完成
等待及有界日志读取。namespace 校验、UID 保护和 API 错误状态在两端保持一致。
Host 上须安装相同版本的 `harness-toolbox[kube]`；只传配置路径与操作参数，凭据留在 Host。

`ResourceListDataSource` 提供只读列举视图，借用同一资源后端。读视图不拥有 worker，也不能
关闭共享后端；API 权限由 Host 身份和 Kubernetes RBAC 限定。资源创建与清理由消费方明确调用。

请求继承 Options 的 namespace、请求时间和连接池预算；远端消息受 `max_exec_bytes` 限制，
stderr 有界收集。取消、超时或协议断流会退役当前 worker，后续请求新建通道，避免读到残留响应。
正常 API 错误保留状态并返回给调用方，不销毁健康通道、不重放请求。Host 命令入口仍用于 Helm
等程序；Kubernetes 资源操作在 Host 上调用原生 API，不转换为逐项 kubectl 子进程。

### 日志采集

TypeScript Common 的 [LogDataSource](../sdks/typescript/common/src/access/log.ts) 提供
`LogClient<Target>`。数据源确定访问身份，Target 定位后端的物理实例。客户端通过
`capture(target, options)` 顺序交付记录并返回覆盖状态。读取期间的记录需结合最终状态解释。
`unavailable` 表示无法作为该实例的证据，`partial` 表示覆盖不完整，完整读取也可能没有命中。
已确认没有适用目标时用 `skipped`，缺少身份或权限仍为 `unavailable`。

Toolbox 的 `LogCaptureSession` 在一个数据源内按实例、绝对起止时间、tail、字节和超时限制共享快照。
RFC3339 窗口包含两端，比较精度为纳秒。缺少边界、缺少稳定实例身份或有独立取消信号时单独读取。
同一次根执行的各来源共享并发池和字节预算，只有实际读取占用额度。回放保留原始顺序和覆盖状态，
每个消费者独立处理记录。单次 `timeoutMs` 在获得槽位和字节预算后开始计时，全程受父级 signal 约束。
`queueMs`、`budgetWaitMs`、`readMs` 记录各阶段耗时，超时由 `timeoutStage` 标识。
Pod 客户端通过 `readStarted` 标识是否已调用日志接口，复用结果沿用原始耗时。没有可靠时间的记录原样保留，查询指定窗口时标记覆盖不完整。

`PodLogDataSource` 借用环境访问对象，使用相同的集群认证配置读取 Pod 状态和日志流。
读取前后核验 Pod UID 及当前或上次退出的容器 ID。两次观测可发现替换，无法保证原子快照。

[TypeScript 示例](../sdks/typescript/toolbox/README.md#log-sources) 给出了完整调用方式。

### Secret DataSource

`KubernetesSecretDataSource` 接收根 ClientProvider、明确的 namespace/name 和非空 key 列表。
它只执行命名 Secret 的 get；来源发现、访问权限和配置含义归消费方，不枚举其它 Secret。
Client 返回所选 UTF-8 值、missingKeys、resourceVersion 和 observedAt，未选择的值不进入结果；
403/404 等 API 失败保留 KubernetesError，不能解释成 key 缺失。Secret 的当前值不证明进程已加载。

资源访问借用根客户端的并发、响应大小和默认超时预算，`read({ timeoutMs, signal })` 可传入请求预算。
释放 Secret Client 会取消并等待自身读取结束，不关闭借用的 Kubernetes Client。
宿主也可通过 `KubernetesSecretClient` 的 acquire 回调注入经过权限校验的资源访问视图；
初始化时才执行目标发现，不由 Toolbox 解释业务配置。

### Compute evidence

TypeScript `kubernetes/compute` exposes two read-only collectors over the existing ResourceAccess.
They do not construct clients or close borrowed transports. `KubernetesAccess.clusterResources()`
provides an explicit root view, while existing get/list and namespace views keep their default scope.

```ts
import { collectClusterCompute, collectWorkloadCompute } from "@compforge/harness-toolbox/kubernetes/compute";

const options = { environment: "test-cluster", timeoutMs: 30_000,
  maxNodes: 1_000, maxPods: 10_000, pageSize: 500, signal };
const cluster = await collectClusterCompute(client.clusterResources(), options);
// instances are WorkloadInstances already discovered by the caller.
const workload = await collectWorkloadCompute(client, instances, options);
```

Cluster reads Nodes, all-namespace Pods and NodeMetrics independently. Workload reads exactly the
supplied Pod incarnations, retaining Workload provenance and deduplicating environment/namespace/name/UID
across aliases or container defaults. It accounts for whole Pods, including sidecars; it does not
claim the supplied instances exhaust a Service. Callers must retain their discovery coverage.

- CPU is cores and memory is bytes. Capacity and allocatable come from Nodes; requests and configured
  limits come from Pod specs. Requests use application sums, ordered native sidecar/init peaks,
  Pod-level overrides and overhead. Finished Pods remain in the inventory but not active totals.
  Pending unscheduled requests remain separate from scheduled requests. Configured limits are not
  an actual cap for containers with omitted limits; their counts are retained separately.
- The accounting basis is the declared spec. It does not read live cgroup limits or infer in-place
  resize allocation from status. Allocatable minus spec requests is not guaranteed scheduler headroom:
  placement, quotas, taints and actual resize state still matter.
- Metrics API CPU is an average over its supplied window; memory is working set. Keep timestamp/window
  per sample. Missing, forbidden or malformed metrics never become a successful zero usage value.
  Pod metrics are checked against current Pod identity, creation time and container coverage.
- Lists page under one deadline and explicit item budgets. Truncation and later-page errors preserve
  earlier evidence as partial. Each totals block covers only acquired evidence; coverage is mandatory
  when presenting it as a cluster or Service total. This is not an atomic multi-resource snapshot.
- RBAC denial is an expected `permission_denied` acquisition result, not a cluster health finding.
  A forbidden cluster view never falls back to namespace data under a cluster label. Independent
  namespace collection can still succeed. Metrics absence and resource-read failure are separate.
- Reads are sequential under the root transport's connection limits and response-byte bounds.
  Caller cancellation propagates its original reason; an expired budget records timeout coverage.
  Results carry safe source/category/code diagnostics, never raw transport errors or credentials.

The current scope is CPU and memory on Kubernetes. No GPU, disk, scheduler simulation or business
resource discovery is inferred. Common's Resource model remains platform-neutral.

Accounting references: [Kubernetes Pod resources](https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/),
[sidecar lifecycle and resource accounting](https://kubernetes.io/docs/concepts/workloads/pods/sidecar-containers/),
and [Metrics API semantics](https://kubernetes.io/docs/tasks/debug/debug-cluster/resource-metrics-pipeline/).

## 文件数据源

Common 的 `FileDataSource.paths` 声明一组可以共同获取的文件；一个来源就是一个获取单元。
`FileClient.read` 每次获取整组，按声明顺序逐路径返回成功字节或独立错误。Toolbox 的
`LocalFileDataSource` 与 `PodFileDataSource` 分别完成本机和同一 Pod/Container 的读取。
来源身份覆盖完整路径组、访问目标和容量策略，构造时冻结声明，声明来源不做 I/O。

调用方完成 Workload/Container 选择后创建来源；文件客户端借用根 Kubernetes Client，根按依赖顺序销毁。
Pod 文件组只发起一次 exec，要求 sh、head -c、base64、tr，以索引和编码记录传输原始字节及每文件状态；
路径通过 argv 传入，不插入 shell 源码，不写容器临时文件，也不在失败后改成逐文件重放。
本机来源只读常规文件（可经过 symlink），不因 FIFO 等非常规路径阻塞初始化。

每文件 maxBytes 独立计算，错误文件不交付部分字节，不丢弃成功的其它文件。maxTotalBytes 限制整个读取
保留的字节（包含在途文件）；整次 timeoutMs 包含排队、访问和完整传输。取消、总量超限、整次超时与
传输/协议失败拒绝整次操作。每次 read 重新读取路径，不缓存内容；共同获取不承诺原子文件系统快照。
路径和 Pod target 为来源元数据，配置解析、覆盖规则和证据持久化由消费方负责。

## 指标访问

### 本地指标窗口

Python `harness-toolbox[prometheus]` 提供 `MetricDataSource`，描述 `/metrics` 地址、
显式请求头、HTTP 连接池、总抓取超时、响应体及历史容量。客户端通过独立 HTTP 池抓取，
用内嵌 Prombed 保存短期样本并执行 PromQL；它不是远端 Prometheus HTTP 查询 API 的客户端。
相同配置在 ClientManager 内复用抓取客户端和历史；同一 DataLoader 内只抓取一次，
各消费方分别执行查询，返回原始 Prometheus 类型与 labels。

读取频率与范围边界由调用方决定；toolbox 不运行采样循环，也不声明业务指标或 SLO。
消费方持有 ClientManager、按读取范围创建 DataLoader；不同客户端的内嵌 Prombed 历史彼此独立。
Perf 使用下述远端 Prometheus 查询能力，不调用此直接抓取路径。

直接抓取声明显式 targets，或通过 environment + workloads + port 复用 Workload 解析。
MetricDataSource 的 transport 选择 direct 或 port-forward；后者复用根执行拥有的 Toolbox 通道。
准备预算与整轮 HTTP 采集预算分开；diagnostics 保留每个实例的传输方式、阶段、字节数和耗时。
失败实例不会被视为零；健康实例样本保留，但覆盖不完整时窗口查询拒绝产生全服务结果。
实例 UID 进入 Prometheus instance 标签，替代 Pod 不与旧计数器拼接；消失实例记录 stale。
抓取并发、超时与响应预算归同一个客户端，任一实例失败不能表现为成功的服务级聚合。
`query_window` 只查询已保留的本地历史，历史缺失或采集不完整时显式失败；采集调度和业务 PromQL
仍归消费方。direct 要求 Pod 地址从执行机可达；port-forward 显式复用 Kubernetes 通道，Host 配置不隐式切换 HTTP 路径。

### MetricDB

远端指标库使用 Python `MetricDBDataSource`（`kind` 默认 `prometheus`，VictoriaMetrics 声明
`kind="victoriametrics"`；不支持的 kind 显式失败），通过现有 HTTPClientProvider
借用独立连接池，复用相同 ClientManager 生命周期。`read(expressions, timestamp=..., scope=...)`
调用 `/api/v1/query`；`read_range(expressions, start=..., end=..., step=..., scope=...)`
调用 `/api/v1/query_range` 并保留矩阵结果。单轮 DataLoader 共享求值时间与相同表达式的结果或错误。端点、显式认证、
kind 参与客户端复用身份；Toolbox 不猜测后端、不改写调用方查询或转换统计口径。
超时、响应字节数与序列上限属于 DataSource；超限失败，不请求服务端截断结果。
原始 labels、warnings 和 infos 保留在返回值中，perf Probe 将 warnings 视为观测失败。

远端历史归 Prometheus 管理，查询窗口可以包含压测开始前的数据。环境、租户、实例与时间窗口
由调用方的 PromQL 显式选择；toolbox 不推断业务归属。网络地址必须从执行机可达，
Service 名称只是 perf 报告的归属标签，不隐式添加查询条件或进行集群路由。


`toolbox/metricdb` 是远端指标库的统一访问入口。TypeScript 提供 `MetricDBReader` 与
`MetricDBClient`，Python 提供 `MetricDBDataSource`、`MetricDBClient` 与 `MetricDBResult`。
`client` 复用已有 HTTP transport、认证、容量与生命周期；`model` 定义查询结果；
`prometheus/` 和 `victoriametrics/` 分别拥有后端查询行为。调用方不拼接后端修正参数。
TypeScript `connect` 通过常量表达式识别查询能力；Python DataSource 显式声明 kind。
身份识别失败不能降级为另一个后端，指标是否存在也不能作为后端识别依据。

在采集器地址上创建 MetricDBClient 后，可调用 `getScrapeConfig()` 和
`listScrapeTargets({state: "active"})`。Python 对应 `get_scrape_config()` 和
`list_scrape_targets(state="active")`，解析抓取配置使用 `harness-toolbox[prometheus]`。
两个读取接口用 `ToolboxError.kind` 区分传输失败、超时、HTTP 拒绝、响应格式错误和无效筛选参数。调用方主动取消时保留原始取消原因。
前者读取 `GET /api/v1/status/config`，从返回的 YAML 投影每个 job 的 common `ScrapeConfig`；
间隔和超时优先取 job，再取配置内的 global，两处均缺失时保留未知。后者读取
`GET /api/v1/targets`，返回 common `ScrapeTarget`；默认含 active 和 dropped。
`scrapePool` 可关联到 job 名称。两个模型分别在 common 的 `scrape.ts`、`scrape.py` 定义，并从包根导出。
采集器与时序查询地址分离时，给采集器单独创建带自身地址、认证和 HTTP 访问路径的客户端；
TypeScript 的构造函数可直接用于 vmagent。采集器读取不触发查询方言探测。
配置投影覆盖响应 YAML 内列出的 job；外部配置文件由采集器管理。目标实际抓取周期可用时保留在 target 上。
空列表表示对应响应内有零条记录，访问失败和响应格式错误通过异常报告。

请求时间保留小数秒，表达式原样传递；MetricDB 不自动把 MetricsQL 翻译为 PromQL。
VM adapter 使用 `nocache=1` 与 `latency_offset=1ms`，避免近期 instant 求值偏移与 range
网格对齐，并最小化尾部值替换。这个策略不保证样本已经到库：等待、补采和 RED 解释由 perf 拥有。
两种语言均保留原始 samples、warnings、infos 和可选 partial 标记；标记缺席表示未知，
不等同于 false。partial=true 同时产生 warning，防止现有投影将不完整证据解释为成功。
查询没有结果、访问失败、没有 histogram observations 是不同事实，不能统一补零。

Service、Operation 或 Workload 的 `observes` 可声明 `type: metricdb`。TypeScript 的 `bindMetricDBObservations` 按后端选择声明、绑定标签参数；`workloadResourceObservation` 从 K8s Workload 生成 CPU、内存和覆盖数观测。声明中，`kind` 匹配实际后端（`prometheus` 或
`victoriametrics`）。省略 kind 表示通用表达式；多个匹配声明不能贡献同一个指标，查询失败也不切换后端。
perf 继续保存既有查询 evidence 格式，历史报告不依赖在线访问。
新的客户端 import 使用 `metricdb`，不提供旧 Prometheus 访问入口别名。

## DB 与 KV 后端目录

MySQL 位于 TypeScript `@compforge/harness-toolbox/db/mysql` 与 Python
`harness_toolbox.db.mysql`；Redis 位于 TypeScript `@compforge/harness-toolbox/kv/redis`。
Redis 属于 key-value database（键值数据库），也常称为 in-memory data store。
这些调整仅归组目录，保留原有客户端 API 和行为，不引入统一 DB/KV adapter 或旧路径别名。

## VectorDB 后端目录

OpenSearch 实现位于 Python `harness_toolbox.vectordb.opensearch` 与 TypeScript
`@compforge/harness-toolbox/vectordb/opensearch`。这是目录归组，保留现有原生查询、health、
snapshot 和 analysis 行为；尚未定义跨后端 VectorDB 契约，也不改变 OpenSearch 的日志检索用途。

## 故障注入后端

Chaos Mesh、ChaosBlade、Toxiproxy、AgentChaos 等可以作为工具箱中的具体故障注入后端；它们负责执行
和撤销受控故障、返回后端证据，不拥有故障意图、恢复标准或评估结论。

LitmusChaos 已经包含 Workflow、Probe 和 Result 等平台模型。接入这类后端时，应把它们视为执行协议
和证据来源，避免与 quality-harness 的 Case、EvaluationRun 和 Verdict 重复建模。

只有至少两个真实消费方需要同一种能力时，才从具体 Driver 中收敛公共接口；单一 Harness 或单一
产品专用的操作继续留在消费方，避免把工具箱演变成无边界的公共包。

## References

- 跨 Harness 模型、主流程与职责：[开发约定](../AGENTS.md)
- e2e Target Driver 边界：[E2E](e2e.md)
- Go Kubernetes 实现：[`../sdks/go/toolbox/kube`](../sdks/go/toolbox/kube)
- Python Kubernetes 实现：[`../sdks/python/toolbox/harness_toolbox/kube`](../sdks/python/toolbox/harness_toolbox/kube)
- Perf 跨语言契约：[`../spec/perf-contract.md`](../spec/perf-contract.md)
