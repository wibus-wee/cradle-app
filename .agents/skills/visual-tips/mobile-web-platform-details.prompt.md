---
title: Mobile Web Platform Details
description: "你正在实现或审查一个必须在移动浏览器（尤其是 iOS Safari / PWA）上正常工作的页面。"
keywords:
  - mobile safari
  - ios pwa
  - viewport height
  - safe area
  - scroll bounce
  - input zoom
  - 100vh
---
你正在实现或审查一个必须在移动浏览器（尤其是 iOS Safari / PWA）上正常工作的页面。不要以桌面浏览器的行约为默认假设；移动端有一批**平台级行为**——视口高度、安全区、自动缩放、滚动回弹——它们不是 bug 而是平台刻意设计，绕不过去，只能顺应。以下是必须逐条核对的行为清单。

## 理论根基

移动浏览器的设计哲学是**平台优先于页面**：地址栏的伸缩、橡皮筋滚动、双击缩放，都是平台为“任意网页”设计的兜底行为。网页若假装这些不存在，就会产生一类特有的缺陷——不是显示错误，而是**行为错位**：布局在滚动中跳动、输入框聚焦时页面突然放大、底部按钮被 home 指示条盖住。这些问题在桌面模拟器里完全不可见，必须在真机或按平台真实行为推导。

## 核心原则与配方

### 1. 视口高度：`100vh` 是陷阱

iOS Safari 的 `100vh` 按**工具栏收起后**的最大视口计算，工具栏可见时 `height: 100vh` 的元素会溢出可视区，产生莫名滚动。配方：

```css
.screen {
  height: 100vh;  /* fallback */
  height: 100dvh; /* Safari 15.4+ */
}
```

- `svh`：工具栏可见时的小视口，永不溢出但底部可能留空；
- `lvh`：等价于旧的 `vh`；
- `dvh`：随工具栏伸缩实时变化——副作用是**滚动过程中布局重排**，长页面滚动时 dvh 尺寸的元素会跳动。全屏外壳用 `dvh`，内部长列表慎用；求稳用 `svh` + `min-height` 策略。早期 Safari 有 svh/dvh 不区分的 bug（WebKit 261185，已修复），但旧系统存量仍在，关键布局必须有 fallback。

### 2. 安全区：inset 为零往往是你自己的错

```css
.footer {
  padding-bottom: env(safe-area-inset-bottom);
}
```

前提：meta viewport 必须声明 `viewport-fit=cover`，否则所有 `env(safe-area-inset-*)` 恒为 0。这是最常见的“设了没用”的原因。底部固定操作栏、fab、toast 都必须消费 bottom inset；横屏时还要处理左右 inset（刘海侧）。

### 3. 输入框自动缩放：16px 是硬阈值

iOS Safari 聚焦 font-size **小于 16px** 的 input/select/textarea 时会自动放大页面，且键盘收起后**不会缩回去**——用户被迫手动捏合恢复，布局全程错位。iOS 10 起 `user-scalable=no` 和 `maximum-scale=1` 被忽略，挡不住。唯一可靠的做法：

```css
input, select, textarea { font-size: 16px; }
/* 或让控件继承自 ≥16px 的基数; 视觉上需要小字时,
   放大控件后用 transform: scale() 缩回 */
```

### 4. Tap highlight 与点击延迟

- 点击链接/按钮时的灰色闪烁由 `-webkit-tap-highlight-color` 控制。自定义了 pressed 态的组件应设为 `transparent`，但**必须**同时提供自己的 active 反馈——透明化却不给替代反馈等于删除触摸确认。
- 现代浏览器对 `width=device-width` 的页面已取消 300ms 点击延迟；若你的页面仍有延迟感，检查是否有第三方库在拦截 touch 事件。

### 5. 滚动回弹与滚动链

iOS 的橡皮筋回弹是系统行为。`overscroll-behavior: none`（Safari 16+）可抑制，但用于**模态内的滚动容器**而非全局——全局禁用回弹会让页面感觉“死了”。模态打开时背景还在跟着滚（scroll chaining）是经典事故：正确做法是给模态容器 `overscroll-behavior: contain`，必要时配合 body scroll lock。body scroll lock 自己又是坑：简单 `overflow: hidden` 会导致滚动条消失布局位移，且 iOS 上需要额外处理 `position: fixed` 补偿，选用经过验证的实现而非手写两行。

### 6. PWA / 添加到主屏幕

- `apple-mobile-web-app-capable` 已弃用，现代写法是 `mobile-web-app-capable`；standalone 模式下没有浏览器工具栏，`100vh` 与 inset 行为又不同，需单独验证。
- standalone 模式没有后退按钮，应用内导航必须自给自足。

## 常见失败模式

1. 底部固定 CTA 被 home 指示条压住——`viewport-fit` 缺失或 inset 没消费。
2. 聚焦搜索框后整页放大且永不恢复——输入框字号 14px 的桌面习惯直接搬过来。
3. 全屏 hero 在真机上底部被裁、出现双滚动条——`100vh` 直用。
4. 滚动时页面高度抖动——长列表内对 `dvh` 元素做布局依赖。
5. 模态里滚到底，背景页面跟着滚——缺 `overscroll-behavior: contain`。
6. 全局 `* { -webkit-tap-highlight-color: transparent }` 之后没有任何 pressed 反馈——触摸确认被整体删除。

## 验证要求

- 真机验证：iOS Safari 竖屏 + 横屏，地址栏展开/收起两种状态下滚动、聚焦输入框、打开模态。桌面模拟器对以上多数行为不可信。
- 聚焦页面上每一个 input/select/textarea，确认无自动缩放或缩放后能自动恢复。
- 拇指区检查：底部所有可点元素在 home 指示条之上，最小命中区 44×44pt。
- 模态测试：模态内滚动到顶/到底继续滑，背景不动。
- 横屏测试：刘海侧内容不侵入安全区。
- PWA 测试：添加到主屏幕后以 standalone 启动，导航可自足、视口无异常。
