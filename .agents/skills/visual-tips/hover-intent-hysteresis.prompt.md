---
title: Hover Intent Hysteresis
description: "你正在实现或审查 hover 触发的展开行为——tooltip、mega menu、悬停卡片、悬浮操作列。"
keywords:
  - hover intent
  - hover delay
  - hysteresis
  - tooltip timing
  - passing through vs dwelling
---
你正在实现或审查 hover 触发的展开行为——tooltip、mega menu、悬停卡片、悬浮操作列。不要只看“鼠标进入就显示”是否正确；目标是在**时间维度**上区分用户意图：路过（passing through）与停留（dwelling）。指针的几何路径（斜穿 safe triangle）不在本篇范围，参见 hover-card-menu.prompt.md；本篇讲 delay、hysteresis 与目标干扰。

## 理论根基

Hover 是一个**无承诺的输入通道**：指针位置只反映手的位置，不反映意图。Fitts's Law 告诉我们指向目标需要时间，而指向路径上往往横亘着其他 hover 触发器——指针从一个触发器上方“借道”穿过，并不等于用户想看它的内容。这构成一个经典的信号检测问题：把每个 mouseenter 当作意图（低阈值）会产生大量误报（界面闪烁、布局抖动、网络预取浪费）；把阈值抬高又产生漏报（用户觉得界面迟钝）。Hysteresis（迟滞）是这个问题的标准控制论解法：**进入和退出使用不同的阈值**，系统一旦进入某个状态就对外界噪声更有抵抗力。这与施密特触发器抑制抖动的原理同构。

## 核心原则

1. Hover 激活必须有意图确认时间。Nielsen Norman Group 的建议是：指针停留约 500ms 才展开内容，展开后应在 100ms 内完成渲染（100ms 是“即时感”的心理阈值）。实践中设计系统的取值集中在 300–500ms：PatternFly tooltip 默认 300ms，Visa 设计系统约 500ms。dense 的导航菜单取下限，孤立的 tooltip 取上限。
2. 退出必须有迟滞：指针离开后不要立刻关闭，保留约 300–500ms 的宽限。Nielsen 的原始建议是展开内容在指针离开后持续约 500ms。这让用户有机会把指针移进展开的内容里，也吸收手部的微小抖动。
3. 进入延迟与退出延迟不对称是刻意的：宁可错过一次路过，不可错关一次使用。但退出延迟不要无限拉长，否则触发器密集时多个面板会“挂账”。
4. 延迟期间必须有可取消性：进入延迟倒计时中，指针离开触发器必须取消展开，而不是“延迟到了照样弹出”。
5. 触发器密集排列时（导航条、工具栏），一旦某一项已展开，兄弟项的进入延迟应缩短或归零——此时用户已经在“浏览模式”，横向扫视是连续探索而非路过。这就是 macOS 菜单的行为：首个菜单需要点击或停留，之后的横向移动即时切换。
6. Click 与 hover 通道必须共存且互不破坏：键盘 focus 应触发与 hover 相同的展开（WCAG 要求 hover 内容必须也能由 focus 到达）；触屏设备没有 hover，触发器必须退化为 click/tap 语义，不允许“第一次 tap 模拟 hover、第二次 tap 才是点击”这种双重语义——除非该元素本身不是链接。

## 实现配方

```js
// 一个最小但语义正确的 hover intent 状态机
const ENTER_DELAY = 300;  // ms, tooltip 类单元素取 400–500
const EXIT_DELAY  = 350;  // ms, 迟滞宽限
let enterTimer, exitTimer;

trigger.addEventListener('pointerenter', (e) => {
  if (e.pointerType !== 'mouse') return; // 触屏交给 click 语义
  clearTimeout(exitTimer);
  enterTimer = setTimeout(open, alreadyOpen ? 0 : ENTER_DELAY);
  // alreadyOpen: 兄弟项已展开时的浏览模式, 见原则 5
});
trigger.addEventListener('pointerleave', () => {
  clearTimeout(enterTimer);
  exitTimer = setTimeout(close, EXIT_DELAY);
});
// 展开内容自身的 enter/leave 也要 clear/set 同一组 timer,
// 否则用户把指针移进内容就会触发关闭。
```

约束边界：

- 只对 `pointerType === 'mouse'` 应用延迟逻辑；pen 有 hover 但精度差，可同样处理或适当放宽。
- 延迟计时期间不要发网络预取以外的副作用；展开动画本身控制在 100–150ms 内，用 transform/opacity。
- 不要用 `transition-delay` 实现意图延迟——它只延迟视觉，状态和事件已经改变，屏幕阅读器与焦点时序会错位。延迟必须在逻辑层。

## 常见失败模式

1. **零延迟展开**：指针斜穿导航条去点击右上角按钮，途经的每个菜单都闪开闪关。后果不只是视觉噪声——每次展开若触发布局测量或预取，整个页面在中低配设备上掉帧。
2. **只迟滞展开、不迟滞关闭**：用户把指针从触发器移向刚展开的面板，尚未到达面板就关闭了。这是最常见的半吊子实现。
3. **用 CSS `:hover` + `transition-delay` 实现**：键盘 focus 完全走不到同一逻辑，且 pointerleave 立即撤掉 hover 态导致 delay 永远等不到——要么永远不开，要么开发者被迫再加一层 JS 补丁，两套逻辑互相打架。
4. **进入延迟期间重复计时**：指针在触发器边缘抖动（enter/leave 交替）时不断重置 enterTimer，用户明明“在目标上”很久却打不开。计时起点应该是“最后一次连续停留的开始”，不是每次 enter。
5. **触屏上 hover 卡死**：iOS Safari 对 `:hover` 元素有 tap 兼容行为，第一次 tap 只触发 hover 样式。若展开逻辑依赖 hover，触屏用户会被困在“看得见点不动”的状态。

## 验证要求

- 快速划过测试：指针以正常速度横穿一排触发器，不应有任何展开。
- 斜穿测试：指针从触发器斜向移动到相邻区域的目标按钮，途中不应触发误展开。
- 迟滞测试：展开后把指针缓慢移向面板内容，在 EXIT_DELAY 内到达，面板不关闭；在宽限内来回小幅抖动也不关闭。
- 浏览模式测试：第一项展开后横向扫过兄弟项，切换应是即时的或接近即时。
- 键盘测试：Tab 聚焦触发器必须能展开同一内容，Esc 必须能关闭并把焦点还给触发器。
- 触屏测试：tap 触发器应直接执行主操作或明确展开（二者选一，语义固定），不存在 hover 中间态。
- reduced motion 测试：`prefers-reduced-motion` 下展开动画可以取消，但意图延迟逻辑必须保留——延迟是语义不是装饰。
