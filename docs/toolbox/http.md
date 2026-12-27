# HTTP 与 S3

HTTP 和 S3 可以借用同一条[网络路径](transport.md)。即使实际连接地址指向本机转发端口，客户端仍以逻辑目标确定 Host、TLS 校验名称和请求签名。

## HTTP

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

## S3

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
