<div align="center">

<a href="https://lycoris-map.com">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/lycoris-icon-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset=".github/assets/lycoris-icon.png" />
    <img src=".github/assets/lycoris-icon.png" width="96" height="96" alt="Lycoris Maps logo" />
  </picture>
</a>

# Lycoris Maps

**Across mountains and seas, together — a community-built accessibility map.**

English | [简体中文](README.md) &nbsp;&nbsp; [**Open the map → lycoris-map.com**](https://lycoris-map.com) &nbsp;&nbsp; [**Download on the App Store →**](https://apps.apple.com/app/id6813043934)

<p>
  <a href="https://lycoris-map.com">
    <img src="https://img.shields.io/badge/Web-lycoris--map.com-6A2FCB?style=for-the-badge" alt="Open live web app at lycoris-map.com" />
  </a>
  <a href="https://apps.apple.com/app/id6813043934">
    <img src="https://img.shields.io/badge/App%20Store-Download-1D1D1F?style=for-the-badge&logo=apple&logoColor=white" alt="Download Lycoris Maps on the App Store" />
  </a>
  <img src="https://img.shields.io/badge/Accessibility-WCAG%202.2%20AA-2E6F40?style=for-the-badge" alt="WCAG 2.2 AA accessibility target" />
  <img src="https://img.shields.io/badge/Platforms-Web%20%2F%20iOS%2018%2B%20%2F%20Android%208%2B-6B4E71?style=for-the-badge" alt="Supports Web, iOS 18+, and Android 8+" />
  <a href="LICENSE">
    <img src="https://img.shields.io/github/license/Project-Lycoris/lycoris-map?style=for-the-badge&color=8A6B82" alt="MIT License" />
  </a>
</p>

<p>
  <a href="https://github.com/Project-Lycoris/lycoris-map/actions/workflows/frontend.yml">
    <img src="https://github.com/Project-Lycoris/lycoris-map/actions/workflows/frontend.yml/badge.svg" alt="Frontend CI status" />
  </a>
  <a href="https://github.com/Project-Lycoris/lycoris-map/actions/workflows/backend.yml">
    <img src="https://github.com/Project-Lycoris/lycoris-map/actions/workflows/backend.yml/badge.svg" alt="Backend CI status" />
  </a>
  <a href="https://github.com/Project-Lycoris/lycoris-map/actions/workflows/android.yml">
    <img src="https://github.com/Project-Lycoris/lycoris-map/actions/workflows/android.yml/badge.svg" alt="Android CI status" />
  </a>
</p>

<br />

<a href="https://lycoris-map.com">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/preview-en-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset=".github/assets/preview-en-light.webp" />
    <img src=".github/assets/preview-en-light.webp" width="920" alt="Lycoris Maps preview showing accessible restroom photos, category tags, last-updated date, category filter chips, and accessible map pins" />
  </picture>
</a>

<sub>Live Web preview (adapts automatically to GitHub Light and Dark themes)</sub>

</div>

---

## Why Lycoris Maps

For wheelchair users, people with reduced mobility, caregivers traveling with infants, and anyone seeking inclusive healthcare, the hardest part of heading out is often not *where* to go, but knowing whether an accessible facility will actually be open and usable when you arrive.

**Lycoris Maps** brings community-contributed, moderated **accessible toilets, nursing rooms, and friendly medical institutions** together on one calm, open map—with real photos, venue labels, opening hours, closing-soon reminders, and turn-by-turn handoff to your preferred navigation app.

---

## Highlights

| Area | What it offers |
| :--- | :--- |
| **🗺️ Find reliable places fast** | Live map filters for **Accessible Toilets, Nursing Rooms, Medical Institutions, and Open Now**; colorblind-friendly symbol pins across all zoom levels, fullscreen photo lightbox, last-updated dates, and closing-soon badges. |
| **♿ Built for WCAG 2.2 AA** | Light, Dark, and High-Contrast themes, fluid dynamic type scaling, full keyboard navigation and skip links, VoiceOver / TalkBack semantics, and accessible map-center location picking. |
| **📶 Works underground and offline** | Native iOS and Android read-only disk caches for recent places and bookmarks, CDN image variants with local caching, and durable offline drafts with resumable chunked photo uploads. |
| **🌍 Three clients, one API** | Web, native iOS (18+), and native Android (8.0+) backed by one Rust / PostGIS service; English and Chinese UI, OSM / Tencent Maps / Tianditu / Google Maps, multi-app navigation, and Universal Links / App Links. |
| **🔒 Privacy-respecting and community-moderated** | On-device voice search (never uploaded), external navigation links that never expose your live GPS coordinates, and moderated submissions with transparent review statuses. |

---

## Platforms and Architecture

| Component | Status | Stack | Guide |
| :--- | :--- | :--- | :--- |
| **Web** | Live | React / TypeScript / Vite / TanStack Query / Cloudflare Pages Worker | [frontend/README.md](frontend/README.md) |
| **iOS** | [Live on App Store](https://apps.apple.com/app/id6813043934) | Swift 6 / SwiftUI / MapKit / Universal Links (iOS 18+) | [apps/ios/README.md](apps/ios/README.md) |
| **Android** | [APK Releases](https://github.com/Project-Lycoris/lycoris-map/releases/latest) | Kotlin / Jetpack Compose / Room / WorkManager (Android 8.0+) | [apps/android/README.md](apps/android/README.md) |
| **Backend** | Live | Rust / Axum / SQLx / PostgreSQL / PostGIS / Redis / Cloudflare R2 | [backend/README.md](backend/README.md) |

```mermaid
flowchart LR
    Clients["Web / iOS / Android"] --> Edge["Cloudflare Pages Worker & R2"]
    Edge --> API["Rust API (Axum / SQLx)"]
    API --> PG[("PostgreSQL / PostGIS")]
    API --> Redis[("Redis Sessions & Cache")]
```

---

## Quick Start

```sh
git clone https://github.com/Project-Lycoris/lycoris-map.git
cd lycoris-map
```

1. Start local PostgreSQL / PostGIS, Redis, and the Rust API following the [backend guide](backend/README.md).
2. Run the Web app in another terminal (`http://127.0.0.1:5173`):

```sh
cd frontend
pnpm install --frozen-lockfile
pnpm dev
```

> Node, pnpm, and Rust versions are pinned in the repository. See [Architecture](ARCHITECTURE.md), [iOS development](apps/ios/README.md), [Android development](apps/android/README.md), [Shanghai deployment](backend/deploy/shanghai/README.md), and the [Cloudflare Pages Worker](frontend/deploy/cloudflare/README.md) for details.

---

## Get Involved

You don't need to write code to help make outings easier for everyone:

- **📍 Map your neighborhood**: Add or update accessible toilets, nursing rooms, and friendly clinics directly on [lycoris-map.com](https://lycoris-map.com) or the [iOS app on the App Store](https://apps.apple.com/app/id6813043934) with clear photos and opening hours.
- **♿ Report accessibility barriers**: If something gets in the way of screen readers, keyboard control, high contrast, or large text, please [open an issue](https://github.com/Project-Lycoris/lycoris-map/issues)—accessibility regressions are top priority.
- **🛠️ Code, design, and localization**: Pull requests across Web, iOS, Android, Rust backend, UI/UX, and translations are warmly welcome.

---

## License

Released under the [MIT License](LICENSE). Map data, basemap services, and third-party assets retain their own licenses and attribution requirements.

<div align="center">
  <br />
  <sub>Across mountains and seas, together.</sub>
</div>
