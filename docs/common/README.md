# Common 公共模型与契约

Common 让不同工具使用一致的目标身份和证据语义。只分析仓库的工具可以从系统描述开始。
对已部署的服务执行检查时，需要再定位实例并选择访问方式。已有的观测记录可以直接进入评估。

| 主题 | 负责回答的问题 | 主要对象 |
|---|---|---|
| [System](system.md) | 观察哪个软件对象，它与其他对象是什么关系 | Repository、Component、Product、Service、Operation、Graph |
| [Runtime](runtime.md) | 软件运行在哪里，当时有哪些实例和资源 | Environment、Host、Workload、Resource |
| [Access](access.md) | 怎样访问目标，哪些资源可以共享 | DataSource、Endpoint、Client、Transport、ClientManager |
| [Execution](execution.md) | 怎样记录一次执行及其结果 | Experiment、Execution、OperationRun、Outcome |
| [Evaluation](evaluation.md) | 如何固定事实、复评并交付结果 | Observation、Dataset、EvaluationRun、Worksheet、Artifact、Verdict |

## Identity

`Identity` 通过 `id()`（Go 中为 `ID()`）返回字符串。每个模型定义自己的等价条件和唯一性范围。
描述性元数据不参与标识。跨环境或跨仓库关联证据时，调用方需要保留相应的作用域。

例如，同名服务可以部署在不同环境。定位目标时要保留组件与环境信息。读取数据时，还要单独判断访问配置是否允许共用客户端。
在 TypeScript 中，Provider 的 `clientKey` 用于[实例复用](access.md#身份和复用范围)。

## 实现边界

Common 定义可跨领域使用的对象、访问契约和资源生命周期。[Toolbox](../toolbox/README.md) 提供协议驱动和平台操作。
领域 SDK 决定执行顺序、评估粒度和判据。各语言保留惯用 API，具体用法见 [TypeScript](../../sdks/typescript/common/README.md) 和 [Python](../../sdks/python/common/README.md)。
