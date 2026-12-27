# Kubernetes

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

## 原始资源与权限实验

Python KubernetesClient.resources 使用 `kubernetes-asyncio` 的动态 API，复用同一
连接池与请求预算，支持原始 manifest 的创建、读取、列举和带 UID 条件的删除。
Pod、ConfigMap 等命名空间资源限制在 client 的 namespace；Node、Namespace、admission
配置等集群资源仍受 API 权限约束。原始 manifest 保留 admission 后的字段，便于比较提交
配置与实际配置，不在 toolbox 复制各种产品的 Pod schema。

Pod 完成等待返回成功或失败的终态，日志通过原生 API 有界读取；二者均核验 Pod UID。
创建哪些资源、何时清理、如何保存证据与解释准入拒绝由消费方拥有。
## 本地与 Environment Host 上的统一资源访问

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

## Secret DataSource

`KubernetesSecretDataSource` 接收根 ClientProvider、明确的 namespace/name 和非空 key 列表。
它只执行命名 Secret 的 get；来源发现、访问权限和配置含义归消费方，不枚举其它 Secret。
Client 返回所选 UTF-8 值、missingKeys、resourceVersion 和 observedAt，未选择的值不进入结果；
403/404 等 API 失败保留 KubernetesError，不能解释成 key 缺失。Secret 的当前值不证明进程已加载。

资源访问借用根客户端的并发、响应大小和默认超时预算，`read({ timeoutMs, signal })` 可传入请求预算。
释放 Secret Client 会取消并等待自身读取结束，不关闭借用的 Kubernetes Client。
宿主也可通过 `KubernetesSecretClient` 的 acquire 回调注入经过权限校验的资源访问视图；
初始化时才执行目标发现，不由 Toolbox 解释业务配置。

## Compute evidence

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

Pod 的日志协议与覆盖状态见[日志采集](observability.md#日志采集)，容器内文件读取见[文件数据源](README.md#文件数据源)。
