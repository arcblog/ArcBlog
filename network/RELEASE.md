# ArcBlog Network release checklist

状态：**self-hosted release candidate**。这是一份可以公开评审、在可信网络中试运行的自托管版本；
它不是已完成真实收款的商业 GA 版本。

设计背景与状态边界见组织的 [ArcBlog design notes](https://github.com/arcblog/.github/blob/main/RESEARCH.md)。本功能已从独立 ArcBlogHub 仓库迁入 ArcBlog 的 `network/` 目录；迁移来源提交是 `8945570`。

## 本版已具备

- Node HTTP 服务与原生响应式 UI；TBA 链读取验证使用 `@ocap/client`（其余默认链路不依赖框架）。
- 主题包上传校验、目录、iframe 预览、离线下载、SHA-256、主题版本不可变。
- 已接入 `ArcBlog-theme` 的 manifest/tokens/CSS/预览契约和确定性打包。
- 购买生成 24 小时 install intent；Ed25519 签名，`GET /api/signing-key` 公钥；
  ArcBlog CLI 验证签名并可用 `--market-key` pin。
- 内容源注册、guest AFS RPC 读取公开 ArcBlog posts、来源归属、原站外链、30 秒缓存、
  单来源失败隔离。
- 安装/激活/回滚由 ArcBlog 自己执行；Network 不持有节点管理员密钥。
- 可选管理员令牌限制上传和内容源写操作；`NODE_ENV=production` 未设令牌拒绝启动。
- 错误响应、请求体上限、预览 iframe CSP、路径白名单、归档路径穿越测试。
- 迁移前本地实测：两个独立 ARC 实例的公开文章被同一服务聚合；完整安装 link 可验签。
- **显式开启的基础 TBA 收单**：付款单 → 买家转账 → `getTx` 只读校验（发送方、收款方、
  代币、金额、时间、链 ID）→ paid order / `license.kind: "purchase"` signed intent。
  不调用 `@arcblock/payment-service`；同一 txHash 只能用于一张付款单。

## 上线前仍然必须完成

1. **把基础 TBA 收单做成完整商业支付。** 现在的可选项是单商户 TBA 付款单：
   `buyerDid` 仍是自报，付款只绑定 `payerAddress`；还缺 DID 登录、退款/撤销、独立 VC/NFT
   许可、法币/汇率、税务、多商户分账、超时与对账。旧 PaymentKit 文档是 legacy，当前 ARC
   `2.0.0-beta.104` 的 embedded payment 未启用（501）；不要接旧 `@blocklet/payment-js`，也
   不要直接接 `@arcblock/payment-service`（尚未启用/未有正式合同）。
   组织 [design notes](https://github.com/arcblog/.github/blob/main/RESEARCH.md) 记录了新的
   embedded 候选、宿主槽位和当前未启用的边界；基础 TBA 实现走的是自己的 `src/payment.mjs`。
2. **身份与作者后台。** 当前 Network 用单一管理令牌保护写操作；需要 DID Connect / 角色模型、
   审核流、作者/运营者的权限分离。
3. **HTTPS 与反向代理。** 需要可信 TLS、`ARCBLOG_NETWORK_PUBLIC_URL`、访问日志、速率限制；
   不能把本地开发端口暴露公网。
4. **内容源可信配置与滥用防护。** 内容源注册等同于让 Network 向该 URL 发请求；生产只允许管理员
   配置，并考虑出站 allowlist/denylist、内容审核和缓存失效策略。
5. **主题安全审查。** `capabilities: ["css"]` 不是 CSS 沙箱；需要审核策略和主题安全政策。
6. **完整浏览器验收与部署测试。** 做所有路由、窄屏、暗色、键盘、无障碍的自动化截图；本版只
   完成桌面首页、移动首页和 API 测试。

## 运行

```bash
cd ../ArcBlog-theme && node bin/arcblog-theme.mjs build   # sibling repo first
cd ../ArcBlog && npm test
NODE_ENV=production ARCBLOG_NETWORK_ADMIN_TOKEN='<random>' npm run network
```

审计与问题上报入口是 ArcBlog 仓库 issue；不要把真实密钥、订单凭证或用户
隐私贴进日志。
