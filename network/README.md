# ArcBlog Network

ArcBlog 内置的**公开内容发现 + 主题市场**。它现在是 ArcBlog 仓库里的 `network/` 子系统，不再是一个独立仓库或独立服务产品；主题作者工具仍由兄弟仓库 [ArcBlog-theme](https://github.com/arcblog/ArcBlog-theme) 提供。

- 以**访客 AFS RPC** 读取其它 ArcBlog 节点的公开文章，只展示标题、摘要和原文外链；
- 展示由 `ArcBlog-theme` 构建的主题包，提供预览、目录、价格、购买与 Ed25519 签名安装意图；
- 可选开启单商户 TBA 基础收单，服务端**只读**链上交易，不签名、不发送交易；
- UI 和 API 仍是本地 Node HTTP 服务，默认监听 `127.0.0.1:4310`，**不会默认把端口暴露到公网**。

> 自托管发布候选。主题、内容源和签名链路已有测试；付款是显式 opt-in 的原型，默认仍是 `DEMO_CREDIT` 演示。DID 登录、退款/撤销、多商户分账、独立 VC/NFT 许可都未实现。

## 启动

需要两个同级目录：`ArcBlog`（内含本目录）和 `ArcBlog-theme`。

```bash
cd arcblog-workspace
git clone https://github.com/arcblog/ArcBlog.git
git clone https://github.com/arcblog/ArcBlog-theme.git
cd ArcBlog-theme && node bin/arcblog-theme.mjs build && cd ../ArcBlog
npm install
npm run network
# http://127.0.0.1:4310
```

第一次启动会从 `../ArcBlog-theme/dist` 导入默认主题（先用 `npm run network:seed` 前也需确认主题包已构建）。主题仓库按同级 `../ArcBlog-theme` 目录布局读取，不使用 `ARCBLOG_THEME` 环境变量。

常用参数：

```bash
npm run network -- --port 4311 --data /path/to/state
ARCBLOG_URL=http://arcblog.localhost:4939/ npm run network
npm run network -- --arcblog-url http://arcblog.localhost:4939 --arcblog-blocklet arcblog
```

- 默认数据目录：`~/.arcblog/network`；可用 `ARCBLOG_NETWORK_DATA_DIR` 或 `--data` 改。
- `--arcblog-url` / `ARCBLOG_URL` 会自动登记一个 `local-arcblog` 来源；默认不会主动连接任何外部内容源。
- `ARCBLOG_SOURCES` 可传 JSON 数组登记多个来源。每个来源支持 `baseUrl`（AFS RPC 传输地址）和可选 `publicUrl`（文章外链的浏览器地址，缺省同 `baseUrl`）。
- 配置文件示例见 [`.env.example`](./.env.example)。服务本身不自动加载 `.env`。

## 在 UI 里能做什么

1. **内容发现**：每个来源先以 guest 验证公开 AFS 的 `posts` 能 `stat/list/read`，再展示已发布且公开的文章；不复制全文，卡片外链回来源站点的 `/posts/<slug>`。
2. **主题预览**：点击主题卡片的预览，打开作者提供的静态样例 iframe；主题不能执行 JavaScript。
3. **主题购买/获取**：演示模式输入 DID 生成 `demo-paid` 订单与签名安装意图；TBA 模式下先创建付款单，再用只读链上交易证据确认，之后生成 `license.kind: "purchase"` 的安装意图。
4. **上架主题**：上传 `ArcBlog-theme build` 生成的 `.tgz`、设置演示价格与卖家名；服务端重新验证 manifest、文件白名单、CSS 安全规则和归档格式。
5. **接入来源**：登记来源之前先验证引用读取；读取失败的来源不会保存。来源可移除。

默认 `DEMO_CREDIT` 只是 demo 单位，订单状态 `demo-paid`，不是真实付款。设置 `ARCBLOG_NETWORK_ADMIN_TOKEN` 后，上传与来源写入需要在 UI 里提交管理令牌（请求头 `x-arcblog-network-admin-token`）；`NODE_ENV=production` 下没有令牌会拒绝启动。迁移期仍接受旧 `ARCBLOGHUB_ADMIN_TOKEN` 和旧 `x-arcbloghub-admin-token` 作为兼容别名，但新部署请只用新名称。

## 基础 TBA 收单

`src/payment.mjs` 是**单商户、一次性 TBA 付款单**，不依赖 `@arcblock/payment-service` 或旧 PaymentKit：

1. `POST /api/payment-invoices` `{ themeId, version, buyerDid, payerAddress }`：创建 30 分钟有效的付款单（金额、代币 ID、网络、收款地址）。`buyerDid` 仍是自报的，`payerAddress` 是本次付款钱包地址。
2. 买家在对应网络发起 `TransferV2Tx`，向收款地址支付精确金额的指定代币。
3. `POST /api/payment-invoices/:id/confirm` `{ txHash }`：用官方 `@ocap/client` **只读** `getTx`，核对交易成功、类型、发送方、收款方、代币、精确金额、时间和链 ID。
4. 成功后才创建 `paid` 订单和带签名、带付款记录的 `license.kind: "purchase"` 安装意图；同一交易哈希只能支付一张付款单，重复确认幂等，过期付款单返回 410。

启用：

```bash
ARCBLOG_NETWORK_PAYMENT_MODE=tba \
ARCBLOG_NETWORK_PAYMENT_CHAIN_HOST=https://beta.abtnetwork.io/api/ \
ARCBLOG_NETWORK_PAYMENT_NETWORK=beta \
ARCBLOG_NETWORK_PAYMENT_TOKEN_ID=<TBA token id> \
ARCBLOG_NETWORK_PAYMENT_RECEIVER=<merchant address> \
npm run network
```

`ARCBLOG_NETWORK_PAYMENT_TOKEN_SYMBOL`（默认 `TBA`）、`ARCBLOG_NETWORK_PAYMENT_TOKEN_DECIMALS`（默认 18）和 `ARCBLOG_NETWORK_PAYMENT_TTL_MS`（默认 30 分钟）可选。**还没实现**：用 DID 登录证明 `buyerDid`、退款/撤销、法币汇率、多商户分账、对账；`license` 目前只是签名安装意图里的记录，不是独立 VC/NFT。未开启 TBA 时走 demo 模式。

## 内容源如何读取

Network 不抓 HTML、不模拟浏览器，也不持有来源 ArcBlog 的管理员 token。它调用来源节点的 `POST /api/afs/rpc`，在请求体放 `blocklet: "arcblog"`，读取 `/instance/app/arcblog/posts` 和每条公开记录：

```bash
curl -s -X POST http://arcblog.localhost:4939/api/afs/rpc \
  -H 'content-type: application/json' \
  -d '{"type":"list","blocklet":"arcblog","path":"/instance/app/arcblog/posts"}'
```

读取前先 `stat` 确认 guest 可读；随后 `list`，逐条 `read`，只取 `status === "published"` 且 `visibility === "public"` 的记录。每源最多 24 条、缓存 30 秒，只保存来源引用和摘要，不覆盖原文。`drafts/`、`config/`、`themes/` 不在 guest 面上。访问权来自来源 Blocklet 的 `networkRead` 声明，不是 Network 的身份或 token。Network 所在进程通过 HTTP AFS RPC 访问来源，不是共享文件系统挂载。

## 安装链路

购买返回 `installLink: arcblog://theme/install?market=...&intent=...` 和 `installPage: http://127.0.0.1:4310/install/<id>`。安装意图的 JSON 端点是 `GET /api/install-intents/<id>`，公钥端点是 `GET /api/signing-key`。

`arcblog://` 目前只是**意图 URI**，没有注册系统协议处理器；实际由 ArcBlog CLI 消费：

```bash
npm run themes:install -- --link 'arcblog://theme/install?...' --activate --instance <your-instance>
```

ArcBlog 的 CLI 再次拉取意图 JSON、验证 Ed25519 签名、下载包、核对摘要、验证 `theme-host@1` 兼容范围，然后写入已安装主题库和当前主题指针。`--market-key ed25519:<keyId>` 可以固定市场公钥。安装意图签名证明内容未被改动，**不等于已付款**，也不是 Blocklet Store 购买凭证。Network 不能直接写节点，也不持有节点管理员密钥。安装意图 24 小时过期；`request` 只记录一次安装请求。

## API 一览

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 服务状态 |
| GET | `/api/config` | ArcBlog 地址等演示配置 |
| GET | `/api/catalog` | 上架主题、价格、预览 URL、manifest/tokens |
| GET | `/api/content` | 聚合公开文章摘要与内容源状态（`?refresh=1` 绕过缓存） |
| GET | `/api/sources` | 已登记内容源 |
| POST | `/api/sources` | 校验并登记内容源（管理员写） |
| DELETE | `/api/sources/:id` | 移除内容源（管理员写） |
| GET | `/api/signing-key` | Network 签名公钥与 keyId |
| GET | `/api/themes/:id/:version` | 单个主题详情 |
| GET | `/themes/:id/:version/preview.html` | 静态预览 |
| GET | `/themes/:id/:version/theme.css` | 主题样式 |
| POST | `/api/uploads` | JSON `{ filename, contentBase64, priceAmount, sellerName }`（管理员写） |
| POST | `/api/purchases` | 仅 demo：`{ themeId, version, buyerDid }`；TBA 模式返回 402 |
| POST | `/api/payment-invoices` | 创建 TBA 付款单 |
| GET | `/api/payment-invoices/:id` | 付款单状态 |
| POST | `/api/payment-invoices/:id/confirm` | `{ txHash }` 只读验证并生成 paid intent |
| GET | `/api/install-intents/:id` | 安装意图 JSON |
| GET | `/api/install-intents/:id/package` | 下载 `.tgz` |
| GET | `/install/:id` | 人类可读的安装说明 |

## 代码结构与边界

```text
network/src/store.mjs    本地状态、上传/定价/订单/安装意图
network/src/payment.mjs  TBA 付款单、金额换算、getTx 证据验证
network/src/content.mjs  guest AFS RPC 内容源、字段归一、缓存、来源隔离
network/src/signing.mjs  Ed25519 市场签名键
network/src/server.mjs   HTTP、静态 UI、API、预览、包下载
network/public/          原生 HTML/CSS/JS 页面
network/scripts/seed.mjs 从 ArcBlog-theme/dist 导入主题
```

`store.mjs` 与 `server.mjs` 从相邻 `../../../ArcBlog-theme/src` 引入主题协议、校验与预览函数；`ArcBlog-theme` 仍按同级目录 checkout。Network 通过 `scripts/arcblog-network-*.test.mjs` 纳入 ArcBlog 的 fast tier；它用临时目录和本地 loopback 服务，不写 ARC 实例、不读真实链。

主题安全档仍是“管理员安装的 CSS-only 主题”：不会执行 JavaScript，但可以改变布局和视觉；结构校验不等于人工审核。安装 intent 在首次使用时仍是 TOFU，只有 `--market-key` 固定后才把信任钉在某个 key 上。TBA 模式也只到单商户付款验证，不构成完整商业支付或清结算。`network/LICENSE` 保留原 ArcBlogHub 的 MIT 许可；ArcBlog 主仓的其余代码仍为 Apache-2.0。

迁移前旧数据（`state.json`、订单、付款单、安装意图、主题包、签名键）可由运营者从原 `ArcBlogHub/data` 复制到 `~/.arcblog/network`。`state.schema` 的旧值 `arcbloghub.state.v1` 在读取时平滑转成 `arcblog.network.state.v1`，下一次保存写新值。旧数据目录不进 Git。迁移来源是 ArcBlogHub 提交 `8945570`；原独立仓库随后退役。
