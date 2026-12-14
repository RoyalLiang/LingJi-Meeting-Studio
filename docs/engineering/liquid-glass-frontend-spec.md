# 聆记前端 Liquid Glass 代码与页面渲染规范（v5.4）

> **文档状态**：当前约定与设计基线并记。文中标为**【当前已实现】**的规则已在生产源码 `apps/web/src/` 与 `tests/records-liquid-glass.test.mjs` 落实；标为**【本轮重构目标 / 已对齐】**或**【原型参考目标】**的条目分别对应本轮 v5.4 升级与原型长期参照，不混淆为线上实测证据。
> **参照原型**：Stitch v5.4 桌面原型 `.agent-runtime/design/20261201-liquid-glass-studio/stitch/designs/desktop-minutes-v54-upgraded.{png,html}`、v5.3 全端工作台截图 `.agent-runtime/design/20261201-liquid-glass-studio/verify-shots-v5/` 与配套规范 `.agent-runtime/design/20261201-liquid-glass-studio/CODING-STANDARD.md`。
> **不动边界**：严禁改动原生迷你录音胶囊 `:root.recording-capsule-mode`（Light/Dark）调色板；不引入 Tailwind 或第三方 UI 库；不将模型密钥或凭证写入 `VITE_*`；不篡改 `.minutes-branch::before` 为 `display: none`。

---

## 1. 分层架构与设计令牌规范（Design Tokens & Material Tiers）

### 1.1 五层样式组织与源码映射【当前已实现】
| 层级 | 生产源码文件（`apps/web/src/`） | 核心职责 |
| :--- | :--- | :--- |
| 1. 语义令牌层 | [tokens.css](../../apps/web/src/tokens.css)（作用域 `:root:not(.recording-capsule-mode):has(.app-shell)`） | Light/Dark 画布、表面阶梯、六阶圆角、单一品牌色、阴影与运动曲线 |
| 2. 光学玻璃材质层 | [studio-material.css](../../apps/web/src/studio-material.css) | Tier A–C `.liquid-material` 分级定义、WebView2 回退与 5 级无障碍门禁 |
| 3. 空间布局壳层 | [layout.css](../../apps/web/src/layout.css)、[workbench.css](../../apps/web/src/workbench.css)、[studio.css](../../apps/web/src/studio.css)、[AccountNavigation.css](../../apps/web/src/components/AccountNavigation.css) | `100dvh` 1+1 / 1+1+1 空间壳层、macOS overlay/fullscreen 顶栏、`scrollbar-gutter: stable` 零跳动 |
| 4. 控件与浮层微组件 | [controls.css](../../apps/web/src/controls.css)、[Select.css](../../apps/web/src/components/Select.css)、[Toast.css](../../apps/web/src/components/Toast.css)、[CapabilitySwitch.css](../../apps/web/src/components/CapabilitySwitch.css) | 零原生 `<select>`、Top-Layer `[popover]` 下拉与 Toast、统一按钮禁用对比度 |
| 5. 业务视图层 | [Minutes.css](../../apps/web/src/components/Minutes.css)、[minutes-tree.css](../../apps/web/src/components/minutes-tree.css)、[AudioPlayer.css](../../apps/web/src/components/AudioPlayer.css)、[WorkspaceHome.css](../../apps/web/src/components/WorkspaceHome.css)、[TokenActivity.css](../../apps/web/src/components/TokenActivity.css)、[VoiceprintDialog.css](../../apps/web/src/components/VoiceprintDialog.css)、[PrivateSyncSettings.css](../../apps/web/src/components/PrivateSyncSettings.css)、[AccountStorage.css](../../apps/web/src/components/AccountStorage.css)、[SettingsPage.css](../../apps/web/src/components/SettingsPage.css)、[MeetingAgentCenter.css](../../apps/web/src/components/MeetingAgentCenter.css) | 各路由独立面板、议题树主干、60fps 回放坞、53w 热力图、双栏声纹库与 iCloud 个人中心 |

### 1.2 Light（Sage Mist）与 Dark（Obsidian）语义令牌合约【当前已实现】
- **Light 模式默认**：主画布 `--bg-canvas: #edf1ee`（`--bg: #ffffff` / `--sidebar-bg: #eef2ef`），一级表面 `--bg-surface-1: rgba(255, 255, 255, 0.94)`，二级表面 `--bg-surface-2: #f4f7f5`，抬升纯面与输入面 `--bg-elev: #ffffff` / `--bg-input: #ffffff`，品牌主色 `--brand: #1c6648` / `--brand-bright: #237c58`。
- **Dark 模式伴生**：主画布 `--bg-canvas: #0f1211`（`--bg: #111413` / `--sidebar-bg: #171a1c`），一级表面 `--bg-surface-1: rgba(27, 31, 33, 0.92)`，二级表面 `--bg-surface-2: #222629`，抬升输入面 `--bg-input: #22262a`（禁止暗色输入框下陷），品牌主色 `--brand: #5fd09d` / `--brand-bright: #7ee0b4`。
- **绝对禁色**：全站样式与组件源码禁止 `#000000`、`#000` 及 `rgba(0, 0, 0, ...)`（遮罩 `mask-image` 定义透明度通道除外）；所有暗色阴影统一使用深黑曜石 `rgba(5, 6, 9, ...)` / `rgba(4, 6, 8, ...)`。
- **字体与数字**：仅使用 `--sans`（SF Pro Text / Hiragino Sans GB / PingFang SC / Microsoft YaHei UI / system-ui）与 `--mono`；禁止 `Inter` 与任何衬线字体。所有时长、时间戳、计数、版本号与 KPI 数值必须启用 `font-variant-numeric: tabular-nums`。

### 1.3 六阶同心圆角阶梯【当前已实现】
| Token | 数值 | 适用容器与规则 |
| :--- | :--- | :--- |
| `--r-shell` | `20px` | `.liquid-rail`、`.workbench-context`（macOS overlay/fullscreen 圆角收敛为 `18px` / `20px`） |
| `--r-sheet` | `20px` | `.meeting-controls` 录制舱、`client-version-modal`、`.account-overview-banner`（`24px` 回退） |
| `--r-card` | `20px` | 内容卡片、KPI 瓦片、设置表单卡、`AccountMetrics` 独立瓦片、浮层菜单 |
| `--r-item` | `10px` | 树节点、侧栏导航项、列表行、内嵌卡片（部分卡片内行回退 `13px`） |
| `--r-control` | `10px` | 表单输入框、`Select` 触发器与菜单选项、工具栏图标钮（菜单选项内 `12px` 回退） |
| `--r-micro` | `8px` | 微型图标槽、KPI 角标、复选框（`6px`） |
| `--r-pill` | `999px` | 状态胶囊、分段导航、AudioPlayer 悬浮胶囊、主按钮、Toast 胶囊 |

### 1.4 四层光学玻璃与五级无障碍降级门禁【当前已实现】
1. **Tier A（磨砂骨架）**：`.liquid-rail`、`.workbench-context.liquid-sheet`、`.modal.liquid-sheet`（`blur(28px) saturate(195%–215%)`，Zero Border + `--lg-edge` / `--lg-sidebar-shadow`）。
2. **Tier B（清透液态控制）**：`.studio-page-tools.liquid-material`、`GlassNavigation`、`meeting-glass-actions`（`blur(22px–24px)`；内嵌导航槽 `.account-navigation:not(.meeting-navigation)`、`.surface-tabs`、`.context-tabs`、`.studio-section-tabs` 禁止阴影外溢与重复模糊）。
3. **Tier C（深化悬浮浮层与音频坞）**：`.liquid-material[popover]`、`.select-menu.liquid-material`、`.meeting-playback-dock`、`.toast.feedback-toast`（`blur(36px) saturate(215%/200%) brightness(1.03/1.06)` + `--lg-menu-edge`）。所有盖在正文之上的提示条（`.toast.feedback-toast` / `.minutes-failure-toast`）必须保持 **>= 93% 高不透明度混色**（如 `color-mix(in srgb, var(--warn) 10%/14%, color-mix(in srgb, var(--bg-elev) 94%, transparent))`），杜绝正文透字。
4. **Tier D（实色静谧阅读画布）**：`.workspace-scroll`、`.minutes-branch`、`.branch-node`、`.notes-workbench`、`.provider-module-fields` **严禁使用 `backdrop-filter`**。
5. **五级无障碍门禁**：`prefers-reduced-motion: reduce`、@supports 特性探测、`prefers-reduced-transparency: reduce` + `:root[data-studio-opaque]`、`prefers-contrast: more`（Light/Dark 双向校准）与 `forced-colors: active` 必须覆盖全部玻璃材质文件（包括 [studio-material.css](../../apps/web/src/studio-material.css)、[Toast.css](../../apps/web/src/components/Toast.css)、[Minutes.css](../../apps/web/src/components/Minutes.css)、[AudioPlayer.css](../../apps/web/src/components/AudioPlayer.css)、[MeetingAgentCenter.css](../../apps/web/src/components/MeetingAgentCenter.css)、[Select.css](../../apps/web/src/components/Select.css)）。

---

## 2. 各页面与路由规范（Page Layouts & States）

| 页面 / 路由 | 布局结构与关键约束 | 响应式与状态规则 |
| :--- | :--- | :--- |
| **1. 会议详情 · 纪要** | 悬浮 `meeting-glass-topbar`（左归属、中 `纪要/转录/手记`、右工具胶囊 + 速览；`>= 1440px` 收拢至 `calc(var(--studio-reading-w, 800px) + 260px)` 居中框架）＋ `MeetingControls`（居中锁定 `--studio-reading-w`，不扩至 1680px）＋ 悬浮可拖动 `重点速览`（`.meeting-highlights-slot` 直接挂载于不滚动的 `.workspace-reading-row` 首子位、`position: absolute` 脱离滚动流；支持通过 `<header>` Pointer Capture + `translate3d(var(--highlights-x), var(--highlights-y), 0)` 60fps 自由拖动，边界自动钳制于 `.workspace-reading-row` 与顶栏/`.meeting-controls`/底栏之间，支持 `Alt+方向键` 键盘微调、双击 `<header>` 或 `Alt+0` 复位，重开保持阅读滚动位置；右缘 `.meeting-focus-trigger` 同步挂载于 `.workspace-reading-row`）＋ 议题树、底部浮动回放坞（宽屏 `640px` / `720px`）与 `MinutesUsage`。 | 宽屏阅读列宽阶梯：`800px` → `940px`（`>= 1440px` 且右抽屉关闭）→ `1080px` / 折叠侧栏 `1180px`（`>= 1680px`；右抽屉开启 `920px`）→ `1220px` / 折叠侧栏 `1320px`（`>= 2040px`；右抽屉开启 `1060px`）。`data-playback-dock="true"` 时 `.record-reading` 保底 `padding-bottom: 156px; scroll-padding-bottom: 140px;`，Toast 底边距抬升至 `124px`（带跟进操作时 `176px`）。 |
| **2. 会议详情 · 转录** | 阅读列居中排布，顶部词表纠错卡（`.correction-review`）→ 搜索栏 → 说话人芯片与时间戳逐字段落（`.segment-row`）。 | 说话人标签与时间戳保持单行紧凑对齐；与正在播放时间轴同步高亮。 |
| **3. 会议详情 · 手记** | `.notes-workbench` 使用左向平滑排布工具栏（`.notes-toolbar`）：左侧 `.studio-note-formats`（`H2 / 列表 / 待办 / B / 引用 / + 时间`）靠左，`margin-inline-end: auto`；右侧 `.notes-mode`（`margin-left: auto`）与 `.notes-save`（`margin-left: 0`）紧密并排靠右，切换 Markdown 源码模式时右组位置不动。 | 正文 Milkdown 与 `<textarea class="notes-source-editor">` 禁用手动 `resize: vertical/both`。 |
| **4. 会议详情 · 录制 / 阻塞** | Light 模式录制舱（`.meeting-controls`）使用高透液态绿意白卡 + 琥珀/翠绿徽标；Dark 模式使用深黑曜石渐变底（禁 `rgba(0,0,0,...)`）配 **Luminous Mint (`var(--brand)`) 品牌主按钮**，保证主 CTA 在明暗主题下身份统一。 | macOS 非全屏时 `data-inline-header="true"` 下保持 `padding-top: 10px` 紧凑衔接，全屏规则不得覆盖此值。 |
| **5. 右侧上下文速览 / 翻译** | `>= 1240px` 开启时占第三栏并对称收缩主舞台（`--studio-pad-r`）；`< 1240px` 切换为带背景遮罩的悬浮抽屉（`aria-modal="true"`）。 | 在 `1240px–1489px` 收起 `速览` 文字仅留图标，防止顶栏中右碰撞。 |
| **6. 项目概览** | `.workspace-scroll:not(.record-reading)` 内展示 4 列左对齐编辑态 KPI 卡 → 7 日 Apple Screen Time 胶囊柱图（零分钟日空轨纯洁）→ 单行流体 53 周 `TokenActivity` 热力图 → 目录知识/洞察。 | 空的 `.meeting-highlights-slot:empty` 必须 `display: none`，确保 `studio-page-heading h1` 与右上角 `.studio-page-tools` 垂直中心误差 `<= 2px`；无多余横向滚动条。 |
| **7. 会议记录 & 工作空间目录** | `会议记录` 采用无外框圆角悬停表行与工作空间标签；`所有工作空间` 采用自适应 `minmax(230px, 1fr)` 无框阶梯卡片。 | 无多余页头辅助文案；`< 560px` 自动隐藏工作空间与创建时间列，保持单屏零横溢。 |
| **8. 扩展与助手** | `.ma-heading` 与多段式 `.ma-navigation`（Skills / 插件 / 运行任务 / 自动化 / 会议助手）；自动化子页统一使用 `CapabilitySwitch` 与 `148px minmax(0,1fr)` 飞书/Git 双栏卡片。 | 后台或切页隐藏时暂停自动化任务轮询。 |
| **9. 设置与诊断** | 持久化 `surface-heading`（`设置` + 仅脏态显示的 `有未保存的更改` + `保存设置`）＋ 4 页签 `SectionNavigation`（模型与转录 / 音频与原音 / 词表与翻译 / 更新与诊断）＋ 独立滚动 `.settings-pages`。 | 进入设置隐藏主工作台顶栏、`速览` 按钮与阅读区；四页签切换页头与 TabBar 位移严格 `0.00px`；跨页签共享同一保存链路且切换引擎不清空草稿。 |
| **10. 个人中心 / 本地空间与弹窗** | 雕塑感渐变 `account-overview-banner` ＋ `SectionNavigation` ＋ 无外框嵌套的 3 列 `account-metrics` KPI 瓦片（通过 `.account-panel.is-plain` 消除卡片套卡片）＋ 分段存储条与 `account-switch` 开关。声纹库弹窗锁定视口 `min(82dvh, 640px)` 双栏独立滚动并带上下柔化遮罩。 | 声纹库卡片/行内试听计数兜底 `?? 0`；跨会议识别、自动深化、原音备份与加密分享均为独立授权边界。 |

---

## 3. 核心组件与渲染规范（Components & Rendering Hygiene）

1. **macOS Window Chrome 与唯一侧栏开关【当前已实现】**：
   - 非全屏 `html[data-macos-overlay="true"]` 固定预留顶部拖拽带（`.macos-traffic-rail`）、sidebar `top: 32px` 与 `.macos-sidebar-toggle`（`top: 4px; left: 76px; height: 24px;` 与原生 Tahoe 红绿灯水平居中 `16pt` 对齐），隐藏侧栏内折叠钮。
   - 全屏 `html[data-macos-overlay="true"][data-macos-fullscreen="true"]` 由 [App.tsx](../../apps/web/src/App.tsx) 监听窗口 `win.onResized` 与 `window.resize` 状态驱动，并在 [main.rs](../../apps/desktop/src-tauri/src/main.rs) `local-capture` 能力集中显式授予 `core:window:allow-is-fullscreen` 权限，收起顶部 32px/38px/43px overlay 预留，并**无条件隐藏 `.macos-sidebar-toggle`**（展开用侧栏内 `.sidebar-collapse-toggle`，收起用顶栏 `.meeting-sidebar-toggle` / `.topbar-start`），确保任何时刻严格只可见 **1 个** 侧栏切换按钮。
2. **零原生控件（Zero Native `<select>` & Clean Inputs）【当前已实现】**：
   - 全站禁止 `<select>` 元素；全部使用 [Select.tsx](../../apps/web/src/components/Select.tsx)（`createPortal` + `popover="manual"` + 透明轨道 5px 滚动条 + 仅单柔环 `[aria-expanded=true]`）。
3. **分段导航与 60fps 动效规范【当前已实现】**：
   - `AccountNavigation` / `SectionNavigation` / `GlassNavigation` 不使用 SVG `feDisplacementMap`，且禁止在 `onPointerMove` 中读取 `getBoundingClientRect` 等强制同步布局属性；标签字重恒定，仅切换颜色与液滴位姿。
   - `RecordingWidget` 音量条仅使用合成层 `transform: scaleY(...)`；禁止 `transition: height` 或侧栏 `transition: padding-left`；长列表与长议题树使用 `contain: style` / `content-visibility: auto`。
4. **缩放与极端视口弹性（125%–150% Zoom & 390px Mobile）【当前已实现】**：
   - `.workspace-reading-row > .workspace-scroll` 必须使用 `flex: 1 1 0%; height: auto;` 配合外部 flex 列排 `.minutes-usage`，禁止 `height: 100%` 把底栏挤出 `960×600`（~150% 缩放）视口。
   - 移动端 `<= 560px` 阅读区采用对称 `padding-inline: 16px`，紧凑播放条使用 `38px minmax(64px,108px) minmax(84px,1fr) 48px 34px` 五列网格，`.player-wave-status` 单行省略截断，杜绝文字折行溢出压住 `.minutes-usage`。
   - 会议树 `.branch-point` 与 `.branch-summary` 统一 `> p { flex: 1 0 100% }`、`citations` 居左、`minute-speakers` 居右整齐排布。
5. **跨浏览器安全标识生成【本轮补全】**：
   - 通过公共工具 [`randomId()`](../../apps/web/src/random-id.ts)（优先 `crypto.randomUUID()`，缺失时退回 `crypto.getRandomValues` RFC 4122 v4 生成）替代非安全 HTTP 上下文下可能抛错的裸 `crypto.randomUUID()` 调用。
6. **禁止微文案堆砌与 Emoji【当前已实现】**：
   - 不在标题、按钮、开关下方添加无意义描述性微文案；全站统一单色 `@phosphor-icons/react` 线性/双态图标，禁止 Emoji。

---

## 4. 原型对照冒烟验收矩阵与必跑命令

### 4.1 必跑自动化门禁（前端/样式改动后按序执行）
```bash
npm run typecheck && npm run build:web && npm run lint
node --test tests/records-liquid-glass.test.mjs tests/records-meeting-highlights.test.mjs tests/records-minutes-layout.test.mjs tests/records-minutes-completeness.test.mjs tests/records-workbench-ux.test.mjs
npm run verify:feature
```

### 4.2 原型对照自动化冒烟（无头 Chrome CDP，`.agent-runtime/verify-ui-smoke.mjs`）
覆盖全部 **10 大页面/路由 + 4 种视口密度（1440×900 Light/Dark、1920×1080 Fullscreen 展开/收起、2560×1440 宽屏、1152×720 125% 缩放、960×600 150% 缩放、390×844 Mobile）+ `data-studio-opaque` 降透态**，强制校验：
1. 全站 `document.querySelectorAll('select').length === 0` 且水平溢出 `scrollWidth <= innerWidth + 1`；
2. 概览 / 会议记录 / 扩展页 `h1` 与右上 `.studio-page-tools` 垂直中心误差 `<= 2px`；
3. 设置页 4 页签切换 `h1` 与 `TabBar` 位移 `<= 0.5px`，个人中心/本地空间 `.account-panel.is-plain` 无嵌套卡片包裹且头栏无重叠；
4. 会议页顶栏/录制卡/`重点速览`/议题树/播放坞/Toast 零碰撞、`重点速览` 随页面滚动保持悬浮不动且支持标题栏限域拖动/越界钳制/双击复位、`960×600` 下 `.minutes-usage` 完全位于视口内、Dark 录制主按钮非纯白且无纯黑阴影；
5. 手记工具栏右侧双键对齐、`390×844` 移动端 `.player-wave-status` 单行截断不压底栏、`data-studio-opaque` 下全玻璃元素 `backdropFilter === 'none'`。
