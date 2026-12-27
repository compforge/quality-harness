# TypeScript 共享内核

## 项目定位与边界

`@compforge/harness-common` 按三个职责提供中立契约：描述被观察对象、获取事实、执行与解释证据。
Repository、Component、Service 的身份、运行拓扑和离线知识属于对象描述。Client 与 Transport 通过 Lifecycle 接入 ClientManager。
ExperimentRun / Execution / OperationRun / Outcome 属于执行事实。
仓库工具可以只用 `system` 里的模型。新增访问能力时，将跨协议的 Endpoint、DialEndpoint、Transport 等契约放在 `access`，把 URL 解析、驱动、通道实现和平台适配放在 Toolbox。业务查询与诊断策略归消费方。
Python 对应实现位于 `../../python/common`，各语言独立发布，保持已有公共行为语义一致。

## 代码地图与核心模块

```text
src/
├── system/       # 产品/代码身份、运行对象、资源与离线知识
│   ├── product.ts / component.ts / repository.ts / forge.ts / pull-request.ts
│   ├── service.ts / environment.ts / host.ts
│   └── workload.ts / resource.ts / knowledge.ts / graph.ts
├── access/       # 获取事实所需的访问契约和客户端生命周期
│   ├── client.ts / client-key.ts / client-provider.ts / client-manager.ts
│   └── datasource.ts / endpoint.ts / transport.ts / file.ts / log.ts / context.ts
├── execution.ts  # 执行事实骨架，领域拥有调度与判据
├── identity.ts   # 由具体模型定义范围的身份契约
└── index.ts      # 唯一包级公共入口，目录调整不改变导出
```

## 关键约定

- common 仅依赖标准库，不能反向依赖 toolbox、Doctor 或领域 Harness。
- Service 关联不改变 DataSource 身份。Identity 标识领域对象，ClientKey 标识可复用的运行时配置，详见[访问架构](../../../docs/common/access.md)。
- 消费方扩展 Service 和 Environment，不复制其身份模型；静态声明不执行发现，也不证明目标存在。
- 保持 Node ESM 发布产物可用；使用 `make lint`、`make test` 验证，版本独立维护。

概念关系与主流程见 [全仓开发约定](../../../AGENTS.md#核心模型与主流程)；分组不改变现有导出路径。

`value.ts`、`summary.ts`、`json.ts` 提供纯数据的编码、恢复、阅读提示和不可变 JSON 契约；领域 Codec、Observation 和渲染归消费方。

`SSEOperation` 是 `HttpOperation` 的子类，`response_mode` 为 `sse`（普通 HTTP 为 `unary`）。
类型不改变 Operation identity，也不规定领域业务成功、流结束或首个有效输出的判据。
