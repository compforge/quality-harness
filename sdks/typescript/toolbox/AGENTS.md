# TypeScript 平台工具箱

## 项目定位与边界

`@compforge/harness-toolbox` 提供与消费方无关的基础设施 Client、DataSource、Transport 和有界数据采集。
命令、Plugin 协议、Case、Verdict、环境配置约定与业务查询归消费方；本包不依赖领域 Harness。

## 代码地图与核心模块

```text
toolbox/
├── src/client*.ts       # harness-common 生命周期契约的兼容导出
├── src/datasource.ts    # common 导出与协议 Client 生命周期选项
├── src/concurrency.ts   # 可取消的共享容量
├── src/errors.ts        # 稳定错误 kind/code；原始 cause 只供调试
├── src/connection/     # 共享连接获取预算、取消、路由回退与晚到连接回收
├── src/network/         # Endpoint 地址投影、校验与指定执行环境的 DNS/TCP/TLS 探测
├── src/transport/       # TCP 可达性、直连、端口转发、Pod relay、Pod 命令与 Python 执行
├── src/kubernetes/compute* # 集群/实例 CPU、内存与独立采集覆盖
├── src/kubernetes/      # 资源 get/list、根 HTTP 连接池、exec/forward
├── src/kubernetes/pod/  # Pod 模型与选择；log/ 负责实例校验和 Pod 日志协议适配
├── src/log/             # 跨后端的日志预算、窗口、采集与有界回放
├── src/kubernetes/service/ # Kubernetes Service 识别、Pod 选择与端口转发
├── src/file/            # 本机及 Pod 文件来源、有界读取与取消
├── src/db/mysql/          # MySQL 原生与 Pod 协议执行
├── src/kv/redis/           # Redis 连接与拓扑
├── src/search/opensearch/ # 原生检索、集群健康和容量分析
├── src/tracedb/        # Jaeger 和 APMPlus 的 Span 检索及单条 Trace 快照
├── src/http/            # 有界 HTTP 请求、Host/TLS 身份与共享 HTTP handler
├── src/metricdb/      # 统一指标库访问；prometheus/、victoriametrics/ 封装后端差异
├── src/s3/              # S3-compatible 访问、分页与有界对象读写
├── src/process/         # Node-compatible 进程原语
├── scripts/build.ts     # 保留共享模块身份的多入口 ESM 构建
└── tests/               # 生命周期、访问契约及独立 Node 包验证
```

## 关键约定

- 根执行持有 ClientManager。工厂只借用 `get` 视图。Client 和 Transport 实现 Common 的 Lifecycle，按依赖逆序释放。调用方可以提前关闭 `create` 返回的实例，借用的依赖由根执行释放。
- 共享通道使用 `get(provider)`。Provider 的 `clientKey` 覆盖访问范围和资源策略。Endpoint 和 Transport 的 `id()` 分别标识逻辑目标和路径，临时转发端口只进入 DialEndpoint。
- 仅需地址映射的适配器实现 TcpPath。受管直连在同一 Transport 内按目标 host 和 port 共享 TCP 建连结果。认证错误、握手超时、取消和本机转发失败都不能触发远端地址冷却。
- 日志并发、字节预算和外部访问期限由调用方显式提供。不同数据源可共享根容量，不能按子调用重建池。
- Transport 通过内部 connection/acquire 统一连接获取，协议适配器负责握手、失败分类与部分连接清理。
  单路由预算覆盖映射和握手，根取消保留原始原因；只在连接建立失败时选择另一 Transport，不重放协议操作。
- Python/Go/TypeScript 对齐已有公共行为语义，各自可以有不同能力覆盖；不为目录对称补实现。
- 发布内容只有构建后的 ESM、类型声明和 README；测试运行于 Bun，独立包 smoke 必须在 Node 下验证。
- Kubernetes 资源使用 get/list 和结构化错误；namespace 视图借用根 HTTP transport，不解析命令 argv。
  认证按请求刷新，连接池由 transport 持有；期限覆盖排队，TLS 身份变化后旧池待在途请求结束再回收。
- Workload 解析复用 KubernetesAccess 生命周期，不过滤实例就绪状态；平台错误转换为 KubernetesError，
  不能把访问失败当作空实例列表。common 的本地开发 override 不替代发布依赖，先发布 common 再发布 toolbox。

公开 subpath 显式声明在 package.json；构建只以这些入口出包，内部 helper 不随文件布局成为 API。

## 开发与测试

按 README 准备本地 common 依赖后，`make lint`、`make test`（源码单元测试）和 `make build` 可独立运行。
`make test-package` 构建产物并运行 `tests/*.check.ts` 中的包与运行时集成用例。
包版本独立维护；同时按仓库要求提升根 VERSION。

## References

- [访问架构与复用边界](../../../docs/common/access.md)
- [平台工具箱契约](../../../docs/toolbox/README.md)
