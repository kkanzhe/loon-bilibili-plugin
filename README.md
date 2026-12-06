# 哔哩哔哩净化与空降助手（Loon 插件）

面向 iOS / iPadOS 端 **Loon** 的哔哩哔哩净化与空降助手（SponsorBlock）插件，采用 TypeScript 净室（Clean-Room）编写，MIT 协议开源，不依赖任何第三方远程脚本或外部压缩包，不篡改账号信息。

## 功能一览

1. **移除开屏广告**：拦截 HTTP JSON（`/x/v2/splash/*`）与 gRPC（`Splash/List`）开屏请求，并将拉取间隔拉长至一年。
2. **移除青少年模式弹窗**：覆盖 gRPC（`Teenagers/ModeStatus`）与 HTTP JSON（`/x/v2/account/mode/status`、`/x/v2/account/teenagers/status`）。
3. **移除主页流与动态广告**：过滤首页推荐流（`/x/v2/feed/index`）、竖屏 Story（`/x/v2/feed/index/story`）、热门（`Popular/Index`）与动态（`DynAll` / `DynVideo`）中的商业广告与挂件，保留正常视频与番剧卡片。
4. **移除视频暂停与播放页广告**：清空暂停广告（`PlayPause`）、播完页广告（`ViewEndPage`）、免流推广（`TFInfo`），清理新版 `viewunite` / 旧版 `view.v1`（含 iPad）播放页及关联推荐中的商业模块与卡片、播放器提示条（`PlayViewUnite`）以及弹幕商业活动浮层（`DmView`）。
5. **移除评论区上方与置顶广告**：清理评论区上方横幅广告、混合商业卡片、商业置顶卡片（保留投票与 UP 主精选等正常卡片）以及商业带货/应用下载置顶评论（保留正常 UP 主置顶评论）。
6. **集成空降助手（SponsorBlock）**：默认对接社区公共节点 `https://bsb.mugendaimewtype.com`，通过 `ViewProgress` 在进度条标记赞助/推广等高能跳过片段（兼容已有 UP 主分段），并可选在 `DmSegMobile` 弹幕流中注入可点击直达的空降弹幕提示。

---

## Loon 前置配置（必看）

在导入并启用插件之前，请确保已在 Loon 中完成以下设置：

1. **安装并信任 Loon CA 证书**：
   - 在 Loon 中打开 **配置 -> MitM -> 生成/安装证书**；
   - 前往 iOS/iPadOS **设置 -> 通用 -> VPN 与设备管理** 安装描述文件；
   - 前往 **设置 -> 通用 -> 关于本机 -> 证书信任设置**，开启对 Loon CA 证书的**完全信任**。
2. **开启 MitM 与 HTTP/2（gRPC）解密**：
   - 打开 **MitM 总开关**；
   - **必须开启 `MitM over HTTP/2`（HTTP/2 解密 / gRPC 解密）**。B 站 iOS/iPadOS 客户端大量核心接口（青少年弹窗、暂停广告、播放页、评论区、空降助手进度条与弹幕）均走 `grpc.biliapi.net` 的 HTTP/2 gRPC 协议，未开启 HTTP/2 解密将导致 gRPC 去广告与空降助手不生效。
3. **无需解密空降助手域名**：
   - 插件 `[MitM]` 仅包含 `grpc.biliapi.net, app.bilibili.com, api.bilibili.com, api.vc.bilibili.com`，请**不要**将 `bsb.mugendaimewtype.com` 加入 MitM 主机名列表。

---

## 导入方式

构建产物同时提供现代 `.lpx` 与通用 `.plugin` 两种格式：

| 文件 | 适用版本 | 说明 |
| --- | --- | --- |
| `dist/bilibili-purify.lpx` | **Loon >= 3.5.1(992)** | 推荐。与同目录 `dist/bilibili.*.js` 配套，可直接将 `dist/` 整体拷贝至 Loon 本地目录导入 |
| `dist/bilibili-purify.plugin` | **通用 Loon 版本** | 兼容旧版 `.plugin` 参数语法，同样与 `dist/bilibili.*.js` 配套 |
| `plugin/bilibili-purify.lpx` / `.plugin` | 仓库根目录引用 | 默认指向相对路径 `dist/bilibili.*.js` |

### 远程托管构建（`--base-url`）

如需将脚本托管到你自己的 HTTPS 静态服务（如对象存储、个人域名等），可使用 `--base-url` 参数重新生成插件文件，脚本路径会自动改写为 `<base-url>/bilibili.*.js`：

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
| `bsbCategories` | 下拉选择 | `sponsor` | 跳过类别：可选 `sponsor`、`sponsor,selfpromo` 或 `sponsor,selfpromo,intro,outro,interaction,preview` |
| `bsbDanmakuHint` | 开关 | `true` | 在片段起始处注入可点击跳转的空降弹幕提示 |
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
