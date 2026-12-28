# 基础设施访问架构设计

本文以 TypeScript SDK 为例。协议用法见 [Toolbox](../toolbox/README.md)，路径选择与探测见[连接与通道](../toolbox/transport.md)。

一次执行要分别读取订单库和库存库。两个库共用一个 MySQL 地址，账号和连接池各自独立。
如果执行机无法直连该地址，两个客户端都可以经同一个中继访问。第一个客户端已经等到直连超时，
第二个客户端能否直接尝试中继？如果订单库拒绝了账号，库存库还能否继续？

这两个问题决定了共享的边界。网络路径的可达性可以在同一访问环境中复用。认证结果只对相应的
协议会话有效。每个调用方仍须取得访问许可，独立执行查询并保留结果。

## 对象关系与职责

```mermaid
flowchart LR
    S[DataSource] -->|声明| E[Endpoint]
    S -->|提供| C[Client]
    C -->|借用| T[Transport]
    T -->|准备连接路径| E
    T -->|按需借用| A[环境访问实例]
    Env[Environment] -->|提供| A
    M[ClientManager] -. 管理 .-> C
    M -. 管理 .-> T
    M -. 管理 .-> A
```

| 对象 | 负责的决策 | 例子 |
|---|---|---|
| Environment | 从哪个环境访问，如何取得环境访问能力 | 本机、指定集群与上下文 |
| Endpoint | 要到达哪个逻辑网络入口 | `mysql://db.example.test:3306` |
| DataSource | 要访问哪些数据，以什么范围访问 | 订单库、库存库、某一日志源 |
| Client | 如何建立协议会话、鉴权和执行操作 | MySQL 握手、连接池和 SQL 查询 |
| Transport | 如何到达目标，如何准备、复用和释放通道 | 直连、Service 端口转发、Pod relay |
| ClientManager | 同一次执行内哪些运行时实例可以共享，何时释放 | 并发初始化、失败回滚、逆序释放 |

Transport 通过 `Lifecycle` 接入 ClientManager 的生命周期管理。Client 独立实现同一契约，
通过组合使用 Transport。一个 Client 可以按策略尝试多条路径，多种 Client 也可以借用同一个 Transport。

环境描述与运行时访问分开管理。例如 `KubernetesEnvironment` 提供 `KubernetesAccess`，
后者可供多个 Transport 借用。Pod 日志可以直接使用环境的日志 API，本地文件也无需声明网络入口。

## Common 与 Toolbox 的边界

Common 统一描述仓库、组件等软件对象和基础设施访问契约。仓库管理、代码图谱、代码评审工具可以单独使用
`Repository` 和 `Identity`。需要访问实际系统时，领域代码再组合 Toolbox 的协议和平台实现。
Common 只依赖标准库。以下签名省略了具体协议操作。

```ts
interface NetworkAddress {
  readonly host: string
  readonly port: number
}

interface Endpoint extends NetworkAddress, Identity {
  readonly scheme: string
  readonly secure: boolean
  readonly name?: string
  readonly description?: string
}

interface DialEndpoint extends NetworkAddress {
  readonly servername?: string
}

interface Lifecycle {
  initialize(): Promise<void>
  dispose(): Promise<void>
}

interface Client extends Lifecycle {}

interface ClientKey {
  readonly clientKey: string
}

interface ClientFactory<C extends Lifecycle> {
  createClient(clients: Pick<ClientManager, "get">, signal: AbortSignal): C
}

interface ClientProvider<C extends Lifecycle> extends ClientKey, ClientFactory<C> {}

interface Transport extends Identity, Lifecycle {
  readonly state: TransportState
}
```

Toolbox 的 TCP 通道在此基础上提供按目标查询可达性和准备连接的能力。

```ts
interface TcpPath {
  readonly kind: "tcp"
  readonly name: string
  connect(endpoint: DialEndpoint, attempt?: ConnectionAttempt): Promise<DialEndpoint>
}

interface TcpTransport extends Transport, TcpPath {
  reachability(endpoint: NetworkAddress): Reachability
}
```

Toolbox 提供协议入口的构造与校验、协议 Client、具体 Transport 和连接尝试算法。
MySQL、Redis 和 HTTP 可以用工厂构造符合相同契约的 Endpoint，按协议补齐默认端口和加密要求。
只有协议需要额外行为时才引入专用类型。凭据、数据库名、Redis 库号和 HTTP 请求路径留给数据源或协议操作。

调用方选择环境、许可、候选路径和时间预算，决定证据不足时是否继续。Common 不依赖 Toolbox，
Toolbox 不解释业务数据。一次执行的资源边界见 [执行生命周期](execution.md)。

## 身份和复用范围

[Identity](../../sdks/typescript/common/src/identity.ts) 约定由模型定义相等条件。
以 DataSource 为例，目标视角的 `id()` 回答“访问的是哪份数据”。访问方视角的
[ClientKey](../../sdks/typescript/common/src/access/client-key.ts) 回答“能否借用同一个运行时实例”。
同一用户也可能需要不同的连接策略。Manager 在创建实例前就要判断能否复用，所以由 Provider 提供键。
`get(provider)` 合并相同键的初始化。`create(factory)` 每次新建，只需要构造能力，
调用方可以提前释放该实例，根执行仍会幂等清理。两种方式通过 `get` 借用的依赖都由根执行管理。

Service 归属和描述信息不改变数据源身份。两种等价条件一致时，数据源的 `id()` 可以返回 `clientKey`。
共用实例只复用访问资源。每次操作仍须独立授权，结果缓存由调用方限定操作、参数和有效期。

| 判断 | 等价条件 | 使用位置 |
|---|---|---|
| `Endpoint.id()` | 规范化的 scheme、host、有效端口及加密要求相同 | 识别同一逻辑网络入口 |
| `DataSource.id()` | 后端、已解析资源及访问范围相同 | 识别同一数据来源 |
| `Transport.id()` | 访问环境、路径类型及决定路径的配置相同 | 区分直连、不同集群或 namespace 的转发和中继 |
| Provider 的 `clientKey` | 实现、访问权限、凭据、依赖和资源策略允许互换实例 | ClientManager 在构造前合并初始化、复用实例 |

例如，访问同一订单库的两个任务使用相同账号和访问范围，连接池上限分别为 5 和 20。
DataSource 可以有相同的 `id()`，但两个 Provider 必须给出不同的 `clientKey`，否则后一个任务会沿用先前的池上限。
两边仍能通过 `clients.get(DirectTransport.provider("local"))` 借用同一个直连实例。
若两边分别要求 1 秒和 30 秒的失败冷却时间，直连路径的 `id()` 相同，Transport Provider 的键不同。

中继的身份包含环境访问范围、namespace 和中继配置，
目标数据库地址由中继内部的映射表区分。任何身份都不应泄露凭据，复用键不进入诊断输出。

### 逻辑地址与实际连接地址

Common 统一计算 Endpoint 身份。构造时规范化协议名、DNS 名和默认端口，避免同一入口因写法不同被拆分。
解析 DNS 和创建端口转发都发生在访问阶段。Toolbox 用 Common 的 `DialEndpoint` 表示映射后的实际连接地址。
即使 `https://api.example.test` 被映射到本机临时端口，HTTP Host、TLS 校验和请求签名仍使用原始目标。

同一共享 Transport 内，TCP 可达性按原始目标的 host 和 port 记录。Endpoint 身份还包含 scheme 和加密要求。
两个协议指向同一 TCP 地址时，可以共享已确认的 TCP 失败，分别判断协议握手和证书校验结果。
底层路径发生切换时，按实际路径记录。例如端口转发候选最终返回原地址，直连超时只影响直连路径。

## 一次访问的生命周期

TypeScript 调用方通过 `ClientManager.get` 借用共享实例，或通过 `create` 申请独立实例。
需要取消整个执行时，触发构造 Manager 时传入的 `AbortSignal`。单次操作使用自己的取消信号。
根执行在 `finally` 中等待 `manager.dispose()`。共享依赖的关闭顺序由 Manager 维护。

正常收尾时，Manager 立即拒绝新申请并通知未完成的初始化回滚。已就绪实例的工厂信号在轮到该实例
释放时才取消，让依赖在消费方清理期间保持可用。外部取消则立即传递给所有实例，仍需执行收尾。

1. 根执行创建 ClientManager。各阶段通过受限视图借用访问能力，调用前分别校验各自的权限。
2. Provider 提供复用键并构造实例。构造阶段不访问网络。Client 初始化时按需获取 Transport，
   Transport 再按需获取环境访问实例。并发调用共享同一键的初始化，依赖必须无环。
3. Toolbox 在总预算内选择候选路径。Transport 解析目标并准备通道，Client 使用实际连接地址完成协议握手。
   路径准备和握手共用一次尝试的预算。驱动负责建连时，由 Client 把失败阶段和安全错误类别反馈给 Transport。
4. 连接成功后 Client 执行请求。切换路径只发生在连接建立阶段，已发送的 SQL、命令和请求不得自动重放。
5. 借用方取消只结束本次等待。根执行收尾时拒绝新借用，等待在途初始化和回滚，按依赖逆序释放
   Client、Transport 和环境访问实例。单项清理失败仍需完成其余清理并报告错误。

初始化失败时，Manager 先释放已部分创建的实例。回滚成功后允许同一键重试。
回滚失败时保留失败记录，阻止同一键再次创建，根执行释放时汇报清理错误。
协议 Client 负责自己的会话、连接池与在途请求，借用的通道由 Transport 管理。

### 两层状态与失败恢复

Transport 自身记录 `idle → initializing → ready`，启动失败或控制通道失效时进入 `unavailable`。
`disposed` 是终态。可用的 Transport 对每个 TCP 目标分别记录
`unknown → connecting → reachable / unreachable`。通道已就绪只能说明可以尝试访问目标。

| 观察到的结果 | 影响范围 | 后续动作 |
|---|---|---|
| 直连某地址的 TCP 建连明确超时 | 该直连路径和目标地址 | 冷却期间跳过这条路径，有其他获准路径时继续尝试 |
| 单个候选容器不可执行探测命令 | 当前候选 | 在发现预算内换解释器或候选，保留原因 |
| 中继启动失败或控制通道中断 | 当前中继实例 | 通知等待者，释放失效资源，独立路径仍可用 |
| 中继的单个目标映射失败 | 该目标的映射 | 释放对应监听和容量，保留其他映射 |
| 认证被拒、TLS 校验失败、协议不匹配 | 当前协议连接 | 返回具体错误，禁止通过更换路径绕过校验 |
| 调用方取消、排队超时或失败阶段未知 | 当前调用 | 记录阶段与缺口，保持已有可达性判断 |

直连失败记录保存在共享 Transport 实例中，默认冷却 30 秒。冷却到期后只允许一个调用探测恢复，
其他调用在各自预算内等待结果。探测成功清除失败状态。释放 Transport 会清空记录。
中继在 helper 启动前遇到可恢复的发现错误时，允许下一次独立访问在冷却后重新发现。控制通道中断后不重启已启动的 helper。

只有明确属于网络层的结果才能更新共享可达性。仅凭覆盖映射和握手的总超时无法判断 TCP 是否不可达。
同理，单个 HTTP 500 无法区分候选容器故障与平台故障。需要保留失败阶段和可用的结构化原因，
按已识别的范围恢复。授权失败、根取消及预算耗尽均停止对应尝试。

## 观测与验证

`connection.attempt` 区分候选路径和实际路径，记录已到达的阶段。受管直连使用实例内的匿名目标序号。
因冷却跳过时记录 `skipped`、`remainingMs` 和原失败码。各次尝试分别保留，调用方可以汇总各路径的原因。
记录中省略凭据、原始错误正文和请求内容。

以下场景用于验证实现的边界。

- 两个库共用一个地址。首次直连超时后，中继访问成功。冷却期内第二个 Client 复用中继，分别完成鉴权。
- 两个账号访问同一地址。其中一个被拒绝时，另一个仍可建立连接，目标不会被标记为不可达。
- 同一中继访问两个地址。一个目标映射失败后，另一个目标仍可用，失败目标的容量可重新申请。
- 冷却到期后两个调用同时到达。只发起一次恢复探测，取消一个等待者不打断另一方，下一次根执行重新判断。

## TypeScript 接入

- [Endpoint](../../sdks/typescript/common/src/access/endpoint.ts) 的 `id()` 表示逻辑入口。
  消费方可用 `name` 和 `description` 描述入口的用途。这两个字段不参与身份计算，Workload 关联由消费方维护。
- [ClientManager](../../sdks/typescript/common/src/access/client-manager.ts) 管理实现 `Lifecycle` 的资源。
  同一根执行中，各 Provider 在初始化时通过 `clients.get` 借用同一配置的 Transport，根执行结束后统一释放。
- [TCP 连接](../../sdks/typescript/toolbox/src/transport/tcp.ts) 允许用 `TcpPath` 接入轻量映射函数。
  MySQL、Redis 和 OpenSearch 通过 Toolbox 受管路径建立连接，只有实际直连时才共享 TCP 可达性。
  本机转发端口的状态无法证明远端目标可达。独立创建的 Transport 各自维护状态。
