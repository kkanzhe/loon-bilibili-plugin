# 哔哩哔哩净化与空降助手（Loon 插件）

面向 iOS / iPadOS 端 **Loon** 的哔哩哔哩净化与空降助手（SponsorBlock）插件，采用 TypeScript 净室（Clean-Room）编写，MIT 协议开源，不依赖任何第三方远程脚本或外部压缩包，不篡改账号信息。

## 功能一览

1. **移除开屏广告**：拦截 HTTP JSON（`/x/v2/splash/*`）与 gRPC（`Splash/List`）开屏请求，并将拉取间隔拉长至一年。
2. **移除青少年模式弹窗**：覆盖 gRPC（`Teenagers/ModeStatus`）与 HTTP JSON（`/x/v2/account/mode/status`、`/x/v2/account/teenagers/status`）。
3. **移除主页流、动态与番剧/影视频道推广广告**：过滤首页推荐流（`/x/v2/feed/index`）、竖屏 Story（`/x/v2/feed/index/story`）、热门（`Popular/Index`）、动态（`DynAll` / `DynVideo`）、番剧/影视频道页付费提示横幅与活动推广 Banner（`/pgc/page/channel`、iPad `/ogv/page/v2/bangumi` & `/ogv/page/v2/cinema`、`TIP`/`TIP_V2`）、PGC 活动弹窗与 VIP 广告素材，保留正常视频与番剧卡片。
4. **移除视频暂停与播放页广告**：清空暂停广告（`PlayPause`）、播完页广告（`ViewEndPage`）、免流推广（`TFInfo`），清理新版 `viewunite`（含 `AIRelateAsync` `AsyncModule` 与 `UGC_HEADLINE` 推广标签）/ 旧版 `view.v1`（含 iPad）播放页及关联推荐中的商业模块与卡片、番剧详情页纯会员促销文案（`/pgc/view/v2/app/season` `data.payment` 内促销字段，保留正常购片与用券引导）、播放器提示条（`PlayViewUnite`）以及弹幕商业活动浮层（`DmView`）。
5. **移除评论区上方与置顶广告**：清理评论区上方横幅广告、混合商业卡片、商业置顶卡片（保留投票与 UP 主精选等正常卡片）以及商业带货/应用下载置顶评论（保留正常 UP 主置顶评论）。
6. **集成空降助手（SponsorBlock）**：默认对接社区公共节点 `https://bsb.mugendaimewtype.com`，通过 `x-bili-trace-id` 单请求精确关联（独立分键存储并带冲突保护，不修改发往 B 站的请求头，兼容响应阶段无二进制 `$request.body` 场景），在 `ViewProgress` 注入连续进度条章节分段（兼容已有 UP 主分段并完整保留正常互动/引导数据；无 UP 分段时自动补齐从 `00:00` 开始的正片区间），在 `DmSegMobile` 采用零分配流式线缆扫描与原位拼接注入可点击直达的滚动降落伞空降弹幕（兼容 6 分钟分段与跳转区间拉取 `pull_mode=1`，完整保留原始弹幕、未知字段与响应头一致性），并支持可选系统通知提醒（`bsbNotify`）。
7. **B 站 CDN 自动测速优选**：拦截 `PlayViewUnite`、`PlayView`（UGC/PGC gRPC）及 JSON `playurl` 播放流接口，自动对已实测无 302 跳转的主流官方 `upos` 镜像 CDN（阿里/腾讯/华为 `mirrorhwb`·`08c`·`08h`/百度等）执行并发低开销探测并缓存最优节点至本地 `$persistentStore`（支持自定义缓存时长与手动偏好覆盖，自动过滤 HTTP 3xx/P2P 跳转节点），自动降权 `*.szbdyd.com`、`*.mcdn.bilivideo.*`、`*.yirujs.com`、`*.nexusedgeio.com`、`*.ahdohpiechei.com`、`*.mountaintoys.cn`、`*.bvmlt.top`、`upos-sz-mirror14b`、`302*` 子域及已知 302 跳 P2P 的 `mirrorhw`/`mirrorhwo1` 节点，严格校验 `/upgcxcode/` 签名兼容性并规避 Akamai（`*.akamaized.net`）跨签名替换 403，保留原始/官方节点在 `backup_url` 兜底回退。
8. **反绕过规则内置**：插件 `[Rule]` 仅针对 B 站专属域名与路径内置 QUIC（UDP 443）、HTTPDNS（`httpdns.bilivideo.com`、`/x/resource/ip`）及 `chat.bilibili.com` 域内 P2P/STUN/Tracker 拦截规则（不包含可能误伤其他 App 的全局端口或共享 IP 段规则），在流量经过 Loon 规则引擎时协助客户端回退至可解密的域名级 TCP HTTP/2。

---

## Loon 前置配置（必看）

在导入并启用插件之前，请确保已在 Loon 中完成以下设置：

1. **安装并信任 Loon CA 证书**：
   - 在 Loon 中打开 **配置 -> MitM -> 生成/安装证书**；
   - 前往 iOS/iPadOS **设置 -> 通用 -> VPN 与设备管理** 安装描述文件；
   - 前往 **设置 -> 通用 -> 关于本机 -> 证书信任设置**，开启对 Loon CA 证书的**完全信任**。
2. **开启 MitM 与 HTTP/2（gRPC）解密（关键！）**：
   - 打开 **配置 -> MitM -> MitM 总开关**；
   - **必须在 MitM 页面手动开启 `HTTP/2`（MitM over HTTP/2）**。Loon 插件语法本身不能替代 App 内的 HTTP/2 MitM 开关；B 站 iOS/iPadOS 客户端核心接口均走 HTTP/2 gRPC 协议，未开启 HTTP/2 解密将导致 gRPC 去广告与空降助手完全不生效。
3. **无需解密空降助手域名**：
   - 插件 `[MitM]` 仅包含与脚本规则 1:1 对应的 B 站官方域名（`grpc.biliapi.net`、`grpc.bilibili.com`、`app.bilibili.com`、`app.biliapi.net`、`app.biliapi.com`、`api.bilibili.com`、`api.biliapi.net`），请**不要**将 `bsb.mugendaimewtype.com` 加入 MitM 主机名列表。
4. **启用后请彻底重启 B 站 App**：
   - 导入插件或开启 HTTP/2 MitM 后，请从 iOS 后台上滑划掉 B 站 App 并重新打开，确保旧的 QUIC / HTTPDNS 缓存连接失效。

---

## 空降助手在 B 站播放页的使用方式与自检

Loon 属于网络层代理插件（非越狱 Tweak / 非 LSPosed Hook），**不会**在 B 站播放页绘制独立的悬浮“空降助手按钮”，**也无法绕过 iOS 官方 B 站客户端硬编码实现 UGC 普通视频无感自动跳过或给原生进度条轨道分段染色**。空降助手复用 B 站原生协议载体，默认同时识别 **`sponsor`（赞助广告）、`selfpromo`（自我推广）、`intro`（片头）、`outro`（片尾）、`interaction`（三连提醒）、`preview`（预告回顾）** 等多类别片段，具体表现为以下 3 种提示方式：

1. **进度条章节分段与色点标签（`ViewProgress`）**：
   - 打开含社区标注片段的视频后，在支持章节分段的客户端版本中，**拖动进度条**或点开进度条上的**章节/看点列表**，可看到按类别区分的色点标签（如 `🟢 赞助广告`、`🟡 自我推广`、`🩵 片头`、`🔵 片尾`、`🟣 三连提醒`、`🔷 预告回顾`，以及自动补齐的 `正片` 分段），且不同类别相邻/边界取整重叠时不会互相吞并。
2. **大号高亮彩色可点击空降弹幕（`DmSegMobile`，需开启弹幕）**：
   - 保持播放页**弹幕开关为开启状态**；针对低不透明度、小字号弹幕场景专门优化为 **B 站大号字号（`fontsize = 36`）+ 高亮度高对比 24 位 RGB 分类配色 + 醒目括弧框**（如 `【🪂空降 ▸ 🟢赞助广告】点此跳至 00:46 ⏩`），在片段起始处及较长片段内每隔 6 秒最多注入 3 条带降落伞跳转动作（`airborne:<ms>`）的滚动弹幕，点击即可触发客户端原生空降跳转。
   - **分类视觉配色一览**：
     - `sponsor`（赞助广告）：`🟢` / `#00FF66`（荧光绿）
     - `selfpromo`（自我推广）：`🟡` / `#FFEE00`（高亮明黄）
     - `intro`（片头）：`🩵` / `#00F0FF`（荧光青）
     - `outro`（片尾）：`🔵` / `#60A5FA`（高亮天蓝）
     - `interaction`（三连提醒）：`🟣` / `#FF66FF`（高亮粉紫）
     - `preview`（预告回顾）：`🔷` / `#38BDF8`（高亮浅蓝）
     - `filler`（填充闲聊）：`🟪` / `#C084FC`（亮紫）
     - `music_offtopic`（非音乐部分）：`🟠` / `#FFAA00`（亮橙）
     - `exclusive_access`（专属合作）：`🟩` / `#34D399`（翡翠绿）
     - `poi_highlight`（精彩看点）：`⭐` / `#FFD700`（亮金）
   - **可选结束点手动回跳（`bsbReturnJump`，默认关闭）**：开启后（需同时开启 `bsbDanmakuHint`），会在每个片段结束点对应 6 分钟弹幕窗口内额外注入 1 条指向起点的回看弹幕（如 `【↩回看 ▸ 🟢赞助广告起点】点此回到 00:30`）。该功能仅用于**防误跳后的手动点击回看，不是自动跳过**。
3. **系统通知提醒（`bsbNotify`，默认开启）**：
   - 当脚本成功将空降数据注入响应体时，Loon 会弹出一条带分类色点的简洁系统通知（如 `已标记 🟢 赞助广告 00:30→00:46 · 🩵 片头 00:00→00:15`，同一视频 2 分钟内仅提醒一次）；该通知仅代表脚本已完成响应注入，不代表播放器已自动完成跳转，如不需要可在插件参数中关闭 `bsbNotify`。

### 测试视频参考与验证范围说明

以下视频在公开 BSB 节点（`bsb.mugendaimewtype.com`）中已查询到赞助片段记录（默认 `bsbCategories` 即可命中），可用于安装并重启 B 站 App 后的本地验证：

- **`BV1Yo3sz6EbG`**：赞助片段约 **`00:30 – 00:46`**
- **`BV14741127BN`**：赞助片段约 **`05:00 – 10:00`**

> **验证范围说明**：本仓库自动化验证覆盖 TypeScript 类型检查、单元与模拟 Loon 运行时（含无 `$request.body` 响应）端到端测试、Loon 官方插件语法校验以及公开 BSB 服务连通性查询；iOS 真机端具体的进度条分段渲染与点击弹幕跳转表现，仍取决于 B 站 iOS 客户端版本以及本地 Loon CA 证书信任与 HTTP/2 MitM 配置。若仅希望标记商业赞助或赞助+推广片段，可在 Loon 插件参数页将 `bsbCategories` 切回 `sponsor` 或 `sponsor,selfpromo`。

---

## 导入方式

### GitHub 公开订阅与 Loon 一键安装（推荐）

本仓库已在 GitHub 公开托管完整构建产物（`dist/` 下的 `.lpx`、`.plugin` 与 3 份 `.js` 脚本，均引用本仓库自有路径，无任何第三方外链）：

- **现代 `.lpx` 插件（推荐，Loon >= 3.5.1(992)）**
  - **订阅链接**：`https://raw.githubusercontent.com/kkanzhe/loon-bilibili-plugin/loon-bilibili-mvp/dist/bilibili-purify.lpx`
  - **Loon 一键安装**：[点击在 Loon 中安装 `.lpx`](loon://import?plugin=https%3A%2F%2Fraw.githubusercontent.com%2Fkkanzhe%2Floon-bilibili-plugin%2Floon-bilibili-mvp%2Fdist%2Fbilibili-purify.lpx)
    ```text
    loon://import?plugin=https%3A%2F%2Fraw.githubusercontent.com%2Fkkanzhe%2Floon-bilibili-plugin%2Floon-bilibili-mvp%2Fdist%2Fbilibili-purify.lpx
    ```
- **通用 `.plugin` 插件（兼容旧版 Loon）**
  - **订阅链接**：`https://raw.githubusercontent.com/kkanzhe/loon-bilibili-plugin/loon-bilibili-mvp/dist/bilibili-purify.plugin`
  - **Loon 一键安装**：[点击在 Loon 中安装 `.plugin`](loon://import?plugin=https%3A%2F%2Fraw.githubusercontent.com%2Fkkanzhe%2Floon-bilibili-plugin%2Floon-bilibili-mvp%2Fdist%2Fbilibili-purify.plugin)
    ```text
    loon://import?plugin=https%3A%2F%2Fraw.githubusercontent.com%2Fkkanzhe%2Floon-bilibili-plugin%2Floon-bilibili-mvp%2Fdist%2Fbilibili-purify.plugin
    ```

### 产物说明与自托管构建

| 文件 | 适用版本 | 说明 |
| --- | --- | --- |
| `dist/bilibili-purify.lpx` | **Loon >= 3.5.1(992)** | 推荐。默认指向本仓库公开托管脚本 `https://raw.githubusercontent.com/kkanzhe/loon-bilibili-plugin/loon-bilibili-mvp/dist/bilibili.*.js` |
| `dist/bilibili-purify.plugin` | **通用 Loon 版本** | 兼容旧版 `.plugin` 参数语法，默认同样指向本仓库公开托管脚本 |
| `plugin/bilibili-purify.lpx` / `.plugin` | 仓库根目录镜像 | 与 `dist/` 同步生成，便于直接从 `plugin/` 路径订阅 |

- **本地离线目录导入（`--local`）**：如需将 `dist/` 整体拷贝至 Loon 本地目录离线导入，可运行：
  ```bash
  node scripts/build.mjs --local
  ```
- **自定义远程托管构建（`--base-url`）**：如需将脚本托管到你自己的 HTTPS 静态服务（如对象存储、个人域名等），可使用 `--base-url` 参数改写脚本路径为 `<base-url>/bilibili.*.js`：
  ```bash
  node scripts/build.mjs --base-url https://your-domain.example/loon-bilibili
  ```
  随后将 `dist/` 中的三个 `.js` 脚本与 `.lpx`（或 `.plugin`）上传至对应目录，即可在 Loon 中通过远程 URL 直接安装插件。

---

## 插件参数说明（`[Argument]`）

导入插件后，可在 Loon 插件详情页按需开关或自定义以下参数：

| 参数名 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `removeSplashAd` | 开关 | `true` | 移除开屏广告（HTTP JSON 与 gRPC） |
| `removeTeenagerPopup` | 开关 | `true` | 移除青少年模式弹窗（gRPC 与 HTTP JSON） |
| `removeFeedAd` | 开关 | `true` | 移除主页推荐流、Story、热门与动态广告 |
| `removePauseAd` | 开关 | `true` | 移除视频暂停广告、播完页广告、播放页与弹幕商业浮层 |
| `removeCommentAd` | 开关 | `true` | 移除评论区上方横幅、商业置顶卡片与商业置顶评论 |
| `enableSponsorBlock` | 开关 | `true` | 启用空降助手（进度条高能片段标记） |
| `bsbServer` | 输入框 | `https://bsb.mugendaimewtype.com` | 空降助手服务端地址（自动清理多余尾斜杠并校验协议） |
| `bsbCategories` | 下拉选择 | `sponsor,selfpromo,intro,outro,interaction,preview` | 跳过类别：默认全量 6 类，也可按需切回 `sponsor,selfpromo` 或 `sponsor` |
| `bsbDanmakuHint` | 开关 | `true` | 在片段起始处（长片段每 6 秒最多 3 条）注入大号（`36`）高亮彩色可点击滚动空降弹幕 |
| `bsbReturnJump` | 开关 | `false` | 片段结束点添加手动回看弹幕（默认关闭；防误跳手动回看，非自动跳过，需同时开启弹幕提示） |
| `bsbNotify` | 开关 | `true` | 检测到空降片段时发送带分类色点的系统通知提示（同一视频 2 分钟内仅提示一次） |
| `enableCdnOptimize` | 开关 | `true` | 启用 B 站 CDN 自动测速优选，优先使用低延迟官方 UPOS 镜像并保留原节点兜底 |
| `cdnPreference` | 下拉选择 | `auto` | `auto` 自动并发测速优选；也可手动指定 `ali` / `cos` / `hw` / `bos` / `aliov` / `cosov` |
| `cdnCacheTtl` | 下拉选择 | `30` | 自动测速结果本地缓存时长（分钟：`30` / `15` / `60` / `180`），失败时自动 2 分钟冷却降级 |
| `logLevel` | 下拉选择 | `warn` | 日志输出级别（`warn` / `info` / `debug` / `error` / `off`） |

---

## 本地开发与自检

需要 Node.js >= 20：

```bash
npm install
npx tsc --noEmit      # TypeScript 严格类型检查
npm run build         # 通过 esbuild 打包 dist/*.js 并生成 .lpx / .plugin
npm run lint:plugin   # 校验插件语法、参数引用、正则、MitM 主机与违禁链接
npm test              # 运行 Vitest 单元测试、模拟 Loon VM 端到端测试与实时空降接口冒烟测试
```

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
