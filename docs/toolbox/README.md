# 基础设施访问与采集

Toolbox 提供可被测试、诊断和业务适配复用的协议 Client、Transport 与有界采集能力。
调用方选择目标、授权、执行时机、预算和判定标准；工具箱保留访问结果、失败原因与覆盖范围。
中立生命周期契约归 common，具体协议和平台 I/O 归 toolbox，依赖方向为 toolbox → common → 标准库。

| 接入任务 | 对应机制 |
|---|---|
| 检查地址、切换连接路径或复用隧道 | [连接与通道](transport.md) |
| 查询资源、发现 Pod、读取 Secret 和计算资源用量 | [Kubernetes](kubernetes.md) |
| 连接 MySQL、Redis、OpenSearch 或读取 Trace | [数据库与键值存储](database.md) |
| 发送 HTTP 请求、访问对象存储 | [HTTP 与 S3](http.md) |
| 分析 SDK 访问耗时、采集目标日志与指标 | [可观测性](observability.md) |
| 限定一次读取的缓存范围或按组取文件 | [读取范围](#读取范围)、[文件数据源](#文件数据源) |

## 客户端与生命周期

[访问架构](../common/access.md) 定义目标身份、实例复用和生命周期。接入 Toolbox 时，先根据语言选择包，再根据访问目标选择协议。

| SDK | 共享契约 | 协议和平台实现 | Provider 成员 |
|---|---|---|---|
| TypeScript | [@compforge/harness-common](../../sdks/typescript/common/README.md) | [@compforge/harness-toolbox](../../sdks/typescript/toolbox/README.md) | `clientKey`、`createClient` |
| Python | [harness-common](../../sdks/python/common) | [harness-toolbox](../../sdks/python/toolbox) | `client_key`、`create_client` |

通过根执行的 `clients.get(provider)` 借用环境访问实例、数据库客户端或日志客户端。
TypeScript 协议 Client 接收已解析配置或异步配置函数，以及一个 Transport。
多个 Client 可以借用同一条路径，各自建立会话。路径接入示例见 [TypeScript 环境、通道与数据源](transport.md#typescript-环境通道与数据源)。

### DataSource 身份

具体数据源用 `id()` 表达目标与访问范围，用 Provider 的键表达运行时配置。
凭据只进入配置摘要，`description` 仅用于展示。详见[身份和复用范围](../common/access.md#身份和复用范围)。

### DataSource、能力家族与后端 kind

选择查询适配器时用 `kind` 区分后端。同一后端可以有多个独立的数据源和访问配置。

| 概念 | 表达内容 | 示例 |
|---|---|---|
| 能力家族 | 消费方可依赖的能力接口或模块；配置需要分派家族时用 `type` | `db`、`search`、`metricdb`、`tracedb` |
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
adapter 已实现；能力家族也不保证其下所有后端共享完整 API。Search 提供 OpenSearch 原生查询和健康检查。
MetricDB 统一访问 Prometheus 和 VictoriaMetrics。TypeScript 的 TraceDB 支持从 Jaeger 的 OpenSearch 索引
或 APMPlus 读取 Span，详见[数据访问](database.md#tracedb)。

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

访问环境与数据源的绑定见[运行目标](../common/runtime.md#environmentcontext)。Python 的 LLM HTTP 客户端位于
`harness_toolbox.llm`，通过 `harness-toolbox[llm]` 引入 httpx。

连接、排队、取消和资源释放由工具箱处理。授权、业务 SQL、Redis key、索引规则、采集时机和结果解释归消费方。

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

## 故障注入后端

Chaos Mesh、ChaosBlade、Toxiproxy、AgentChaos 等可以作为工具箱中的具体故障注入后端；它们负责执行
和撤销受控故障、返回后端证据，不拥有故障意图、恢复标准或评估结论。

LitmusChaos 已经包含 Workflow、Probe 和 Result 等平台模型。接入这类后端时，应把它们视为执行协议
和证据来源，避免与 quality-harness 的 Case、EvaluationRun 和 Verdict 重复建模。

只有至少两个真实消费方需要同一种能力时，才从具体 Driver 中收敛公共接口；单一 Harness 或单一
产品专用的操作继续留在消费方，避免把工具箱演变成无边界的公共包。

## References

- 跨 Harness 模型、主流程与职责：[开发约定](../../AGENTS.md)
- e2e Target Driver 边界：[E2E](../domains/e2e.md)
- Go Kubernetes 实现：[`../../sdks/go/toolbox/kube`](../../sdks/go/toolbox/kube)
- Python Kubernetes 实现：[`../../sdks/python/toolbox/harness_toolbox/kube`](../../sdks/python/toolbox/harness_toolbox/kube)
- Perf 跨语言契约：[`../../spec/perf-contract.md`](../../spec/perf-contract.md)
