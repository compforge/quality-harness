# 数据库与键值存储

各协议独立完成认证和查询。共享的[连接与通道](transport.md)负责准备路径，调用方按需开启[读取范围](README.md#读取范围)来复用查询结果。

## MySQL

MySQL 只在初始化阶段切换地址，建连网络错误可以切换
Transport，认证错误或已开始执行的 SQL 错误不得触发重放。相互独立的语句可用 `queryBatch` 合并提交：
Pod Transport 下进程启动、exec 握手与认证只发生一次，语句按提交顺序执行，任一失败即整批失败（fail-fast）。

TypeScript MySQL 的有界查询 helper 为调用方提供的 SQL 追加经过整数校验的 LIMIT，并通过额外一行
判断截断；表结构、过滤条件和查询优先级仍由业务方拥有。`queryReadonly` 继续负责独立只读会话的
行数、字节与时间预算，两种能力不混用语义。

## Redis

TypeScript RedisClient 持有完整的 single / sentinel / cluster 配置。endpoints 在三种模式下分别表示
单机、Cluster 或 Sentinel 的种子地址，Sentinel 与数据节点的身份分别保存。所有节点使用同一组有序
TCP Transport；只在建连网络失败时切换，鉴权失败不切换，命令和 pipeline 不自动重放。connectTimeoutMs
约束单条路径的地址映射与握手，默认使用命令的 timeoutMs；acquireTimeoutMs 约束全部候选路径的总期限，
默认按单条路径预算乘候选数量。总预算耗尽不再启动下一条路径。根 signal 取消建连与在途命令；失效连接在下一次获取时重建，最终 dispose 后不可重开。
拓扑发现实现属于 toolbox，Client.topology() 按需刷新；诊断采样、业务 key 与结果缓存策略由消费方决定。

## DB 与 KV 后端目录

MySQL 位于 TypeScript `@compforge/harness-toolbox/db/mysql` 与 Python
`harness_toolbox.db.mysql`；Redis 位于 TypeScript `@compforge/harness-toolbox/kv/redis`。
Redis 属于 key-value database（键值数据库），也常称为 in-memory data store。
这些调整仅归组目录，保留原有客户端 API 和行为，不引入统一 DB/KV adapter 或旧路径别名。

## Search

Python 的 `harness_toolbox.search.opensearch` 和 TypeScript 的
`@compforge/harness-toolbox/search/opensearch` 提供原生 OpenSearch 访问。
索引、查询 DSL、连接和集群健康探测可独立使用。

## TraceDB

TypeScript 的 `TraceDataSource` 使用 Common 的 `DataSource<TraceDBClient>` 契约。
消费方解析 Trace 存储和访问配置，再通过 `ClientManager` 获取拥有 reader 的 Client。Client
负责初始化和释放所拥有的资源，借用的依赖由根执行管理。

`TraceDBReader` 面向两种查询。

- `listSpans` 在左闭右开的 Unix 秒窗口按标签筛选，返回 Trace ID、Span ID、开始时间和截断标志。
  同一个 Trace 可以命中多次，调用方按目标和 Trace ID 合并下载，保留各次命中的来源。
- `getTrace` 读取一个已知 Trace ID，返回带有后端类型、截断标志和 Span 列表的可序列化快照。
  标签查询的过滤范围只约束候选选择。详情读取必须在已授权的客户端范围内执行。

`JaegerReader` 借用 Search 客户端，按 Jaeger 映射构造查询并用 `search_after` 分页。
大批量导出可用 Jaeger 专有的 `countSpans` 和 `spanPages`。两者按同一个 Trace ID 和可选的
Span ID 在服务端过滤。调用方指定每页大小，逐页持久化原始记录，并在中断时保留已写入的证据。
计数与下载各自读取实时索引，条数不符表明覆盖有变化，条数相同也不能保证快照一致。

`APMPlusReader` 借用火山引擎 TLS 客户端，在同一个 Span Topic 内通过 `SearchLogs` 和 `Context` 分页。
发现阶段检索 `attributes.<key>`，为延迟上报向后多查一小时，再精确匹配标签和 Span 开始时间。
详情按 `trace_id` 查时间提示前后各一小时，省略提示时查最近 24 小时。
命中上限后还有匹配项或 TLS 返回部分结果时标记截断。单页命中数不能作为整条 Trace 的总数。
宿主负责地域、权限、连接池、并发和总预算。两个读取器都不关闭借用的客户端。
APMPlus 快照的 `Attributes` 只携带读取端明确选出的标量元数据，如服务、方法、Agent 名称和错误类型。
自定义读取器也应在写入快照前筛选字段，排除请求头、原始 URL、消息和工具内容。
`http.route` 和 `url.template` 只保留路径模板。响应 Content-Type 仅保留媒体类型，
去掉参数，不保存完整响应头。首部与首事件耗时仅透传采集端明确提供的毫秒值。
`apmplus.status` 保留原始结果标记。HTTP 状态优先取 `http.response.status_code`，仅对 HTTP Span 回退到 100 至 599 的状态码。
Trace Harness 从单次快照构建 `TraceDBSource`，按真实父子关系分析并报告覆盖缺口。
参见 [Toolbox 示例](../../sdks/typescript/toolbox/README.md#tracedb) 和
[离线分析](../../sdks/typescript/trace-harness/docs/loading.md#tracedb-snapshots)。
