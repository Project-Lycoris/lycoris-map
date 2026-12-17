<div align="center">

<a href="https://lycoris-map.cn">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/lycoris-icon-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset=".github/assets/lycoris-icon.png" />
    <img src=".github/assets/lycoris-icon.png" width="96" height="96" alt="夏水仙地图标志" />
  </picture>
</a>

# 夏水仙地图

**一起跨越山与海，社区共建的无障碍设施地图**

简体中文 | [English](README.en.md) &nbsp;&nbsp; [**立即打开地图 → lycoris-map.cn**](https://lycoris-map.cn) &nbsp;&nbsp; [**App Store 下载 →**](https://apps.apple.com/cn/app/id6813043934)

<p>
  <a href="https://lycoris-map.cn">
    <img src="https://img.shields.io/badge/%E5%9C%A8%E7%BA%BF%E8%AE%BF%E9%97%AE-lycoris--map.cn-6A2FCB?style=for-the-badge" alt="在线访问 lycoris-map.cn" />
  </a>
  <a href="https://apps.apple.com/cn/app/id6813043934">
    <img src="https://img.shields.io/badge/App%20Store-%E7%AB%8B%E5%8D%B3%E4%B8%8B%E8%BD%BD-1D1D1F?style=for-the-badge&logo=apple&logoColor=white" alt="在 App Store 下载夏水仙（iOS）" />
  </a>
  <img src="https://img.shields.io/badge/%E6%97%A0%E9%9A%9C%E7%A2%8D%E6%A0%87%E5%87%86-WCAG%202.2%20AA-2E6F40?style=for-the-badge" alt="遵循 WCAG 2.2 AA 无障碍标准" />
  <img src="https://img.shields.io/badge/%E6%94%AF%E6%8C%81%E5%B9%B3%E5%8F%B0-%E7%BD%91%E9%A1%B5%E7%89%88%20%2F%20iOS%2018%2B%20%2F%20Android%208%2B-6B4E71?style=for-the-badge" alt="支持网页版、iOS 18+ 与 Android 8+" />
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/%E5%BC%80%E6%BA%90%E8%AE%B8%E5%8F%AF-MIT-8A6B82?style=for-the-badge" alt="MIT 开源许可" />
  </a>
</p>

<p>
  <a href="https://github.com/Project-Lycoris/lycoris-map/actions/workflows/frontend.yml">
    <img src="https://github.com/Project-Lycoris/lycoris-map/actions/workflows/frontend.yml/badge.svg" alt="前端构建状态" />
  </a>
  <a href="https://github.com/Project-Lycoris/lycoris-map/actions/workflows/backend.yml">
    <img src="https://github.com/Project-Lycoris/lycoris-map/actions/workflows/backend.yml/badge.svg" alt="后端构建状态" />
  </a>
  <a href="https://github.com/Project-Lycoris/lycoris-map/actions/workflows/android.yml">
    <img src="https://github.com/Project-Lycoris/lycoris-map/actions/workflows/android.yml/badge.svg" alt="安卓构建状态" />
  </a>
</p>

<br />

<a href="https://lycoris-map.cn">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/preview-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset=".github/assets/preview-light.webp" />
    <img src=".github/assets/preview-light.webp" width="920" alt="夏水仙地图界面预览：左侧展示无障碍卫生间实拍图、分类标签与更新时间，右侧展示带图标筛选条和地图点位" />
  </picture>
</a>

<sub>线上实时界面预览（随 GitHub 浅色 / 深色主题自动切换）</sub>

</div>

---

## 为什么做夏水仙地图

对轮椅使用者、行动不便者、带婴幼儿出行的家庭以及需要友好医疗支持的人来说，出门前最常遇到的不确定不是“去哪里”，而是“到了以后能不能顺利使用设施”。

**夏水仙地图**将社区贡献并审核过的**无障碍卫生间、母婴室与友好医疗机构**整理在一张开放、简洁、注重无障碍体验的地图中——提供实拍照片、场所标签、开放时间、临近关门提醒与多端导航，希望让每一次出门都少一些顾虑。

---

## 核心特性

| 方向 | 能力说明 |
| :--- | :--- |
| **🗺️ 找得到、看得清** | 地图实时按**无障碍卫生间 / 母婴室 / 友好医疗机构 / 正在营业**筛选；全缩放层级采用色弱友好带符号图钉；详情展示实拍相册灯箱、更新时间与临近关门提醒。 |
| **♿ WCAG 2.2 AA 无障碍** | 内置浅色、深色与高对比度主题、动态字号缩放、完整键盘焦点与跳转、VoiceOver / TalkBack 屏幕阅读器语义及无障碍地图中心选点。 |
| **📶 弱网与地下空间可用** | 原生 iOS 与 Android 内置离线点位与个人收藏缓存、CDN 图片变体缓存；草稿本机持久保存，支持断网分片断点续传。 |
| **🌍 三端一致与多底图** | 网页端、原生 iOS（18+）与 Android（8.0+）共享同一套 Rust / PostGIS 接口；支持中英切换、OSM / 腾讯地图 / 天地图 / Google 地图、主流导航应用直达与跨端链接分享。 |
| **🔒 隐私克制与社区共建** | 语音搜索纯端侧运行不上云，外部导航不泄露用户当前位置；支持提交新点位、纠错、上传照片与查看审核状态，审核通过后对所有人开放。 |

---

## 全端架构

| 模块 | 状态 | 技术栈 | 文档 |
| :--- | :--- | :--- | :--- |
| **网页端** | 已上线 | React / TypeScript / Vite / TanStack Query / Cloudflare Pages Worker | [frontend/README.md](frontend/README.md) |
| **iOS** | [App Store 已上线](https://apps.apple.com/cn/app/id6813043934) | Swift 6 / SwiftUI / MapKit / Universal Links（iOS 18+） | [apps/ios/README.md](apps/ios/README.md) |
| **Android** | [已发布 APK](https://github.com/Project-Lycoris/lycoris-map/releases/latest) | Kotlin / Jetpack Compose / Room / WorkManager（Android 8.0+） | [apps/android/README.md](apps/android/README.md) |
| **后端服务** | 已上线 | Rust / Axum / SQLx / PostgreSQL / PostGIS / Redis / Cloudflare R2 | [backend/README.md](backend/README.md) |

```mermaid
flowchart LR
    Clients["网页端 / iOS / Android"] --> Edge["Cloudflare 边缘代理与对象存储"]
    Edge --> API["Rust 后端服务（Axum / SQLx）"]
    API --> PG[("PostgreSQL / PostGIS 空间数据库")]
    API --> Redis[("Redis 会话与缓存")]
```

---

## 快速开始

```sh
git clone https://github.com/Project-Lycoris/lycoris-map.git
cd lycoris-map
```

1. 按 [后端开发指南](backend/README.md) 启动本地 PostgreSQL / PostGIS、Redis 与 Rust 后端服务。
2. 在另一个终端启动网页前端（`http://127.0.0.1:5173`）：

```sh
cd frontend
pnpm install --frozen-lockfile
pnpm dev
```

> Node、pnpm 与 Rust 工具链版本已由仓库配置固定。更多说明见 [项目架构](ARCHITECTURE.md)、[iOS 开发指南](apps/ios/README.md)、[Android 开发指南](apps/android/README.md)、[上海后端部署](backend/deploy/shanghai/README.md) 与 [Cloudflare Pages Worker](frontend/deploy/cloudflare/README.md)。

---

## 参与共建

无论你会不会写代码，都欢迎一起把这张地图做得更可靠：

- **📍 补充身边的设施**：直接在 [lycoris-map.cn](https://lycoris-map.cn) 或 [iOS 客户端（App Store）](https://apps.apple.com/cn/app/id6813043934) 标注你身边的无障碍卫生间、母婴室与友好医疗机构，上传清晰的入口或内部照片并完善开放时间。
- **♿ 反馈无障碍障碍**：如果你在使用屏幕阅读器、高对比度、大字号或键盘操作时遇到任何不便，请直接 [提交 Issue](https://github.com/Project-Lycoris/lycoris-map/issues)，无障碍缺陷享有最高修复优先级。
- **🛠️ 代码、设计与翻译**：欢迎浏览 Issue 或提交 Pull Request，参与网页端、iOS、Android、Rust 后端改进与多语言校对。

---

## 开源许可

本项目采用 [MIT 开源许可协议](LICENSE) 发布。地图数据、底图服务与第三方素材遵循其各自的许可协议，二次分发时请保留相应署名。

<div align="center">
  <br />
  <sub>一起跨越山与海</sub>
</div>
