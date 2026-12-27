# 可观测性

排查采集工具本身的耗时，从访问 span 找到排队、连接和重试阶段。排查被观察的系统时，按目标与时间窗口采集日志、指标和[计算资源证据](kubernetes.md#compute-evidence)。两类证据分别记录来源和覆盖范围。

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

## 日志采集

TypeScript Common 的 [LogDataSource](../../sdks/typescript/common/src/access/log.ts) 提供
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

[TypeScript 示例](../../sdks/typescript/toolbox/README.md#log-sources) 给出了完整调用方式。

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
