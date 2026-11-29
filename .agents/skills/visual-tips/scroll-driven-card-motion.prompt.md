---
title: Scroll Driven Card Motion
description: "你正在实现滚动驱动的卡片动效：列表项随滚动进入/离开视口时位移、缩放或显现，卡片在滚动中与视口产生空间映射关系（sticky 堆叠、视差、进度联动）。"
keywords:
  - scroll driven animation
  - parallax
  - sticky stacking
  - scroll progress
  - intersection observer
---
你正在实现滚动驱动的卡片动效：列表项随滚动进入/离开视口时位移、缩放或显现，卡片在滚动中与视口产生空间映射关系（sticky 堆叠、视差、进度联动）。不要用 IntersectionObserver + class 切换做"一次性播放入场动画"了事；滚动驱动的本质是让元素运动与滚动位置构成连续函数关系，而不是"到了就播一段固定动画"。

## 理论根基

滚动是用户用身体（手指/滚轮）直接驱动的导航动作，属于 direct manipulation 的延伸：滚动位置是输入，元素运动是输出。当输出是输入的连续函数时，用户感知到的是空间关系——卡片"因为"滚动而动，界面是一个有纵深的物理空间；当输出是触发的离散动画时，用户感知到的是表演——动效只是碰巧发生在滚动途中。这就是 object continuity 在滚动轴上的形态：元素进入视口的过程就是它"从下方空间升上来"的过程，入场运动的方向和速度必须与滚动方向一致，否则空间映射破裂。

## 浏览器支持现状（已查证，写作时点）

- `animation-timeline: scroll()` / `view()` 等 CSS scroll-driven animations：Chrome/Edge 自 115（2023-07）支持；Safari 自 26（2025-09）支持；Firefox 稳定版尚未默认启用（需 `layout.css.scroll-driven-animations.enabled` flag）。
- 结论：可以作为渐进增强使用，必须用 `@supports` 兜底；需要兼容 Firefox 稳定版时保留 JS fallback（IntersectionObserver 或 scroll listener + rAF）。

## 核心原则

1. 入场运动方向与滚动方向一致：向下滚动时卡片从下方进入并向上归位；反向滚动时应逆向执行，不是只播一次就定格。scroll-driven 的 t 由滚动位置决定，来回滚动即来回播放——这正是空间映射的证据。
2. 运动幅度克制：入场位移 20–60px、透明度 0→1、scale 不低于 0.95 起步。大幅运动在快速滚动时会变成一片模糊的噪声。
3. 时间轴挂 view() 而非一次性 trigger：`animation-timeline: view()` 让动画进度跟随元素在视口中的位置，用户滚到一半停下，动画就停在一半——连续性由此而来。
4. 动画区间用 `animation-range` 精确控制，让元素在"进入视口"到"到达自然位置"之间完成运动，不要让它在视口中央还在变形。
5. 多卡片列表做 stagger 时，stagger 应来自各元素自身位置的相位差（每个元素各自的 view() 时间轴天然错峰），而不是人为 delay——delay 在反向滚动时会穿帮。
6. 视差（不同层不同速率）只允许用于装饰层，不允许用于承载信息的层：内容以异于滚动的速度移动会破坏"滚动即导航"的 1:1 心智。
7. 性能底线：只动画 transform 和 opacity；scroll 驱动的每一帧都在主线程预算内，任何 layout/paint 动画都会在滚动中直接表现为掉帧。
8. 已过场元素保持终态：滚过的卡片定格在自然状态，不应反复播放（`fill` 模式与时间轴区间要配合正确）。

## 实现配方

```css
@media (prefers-reduced-motion: no-preference) {
  @supports (animation-timeline: view()) {
    .card {
      animation: card-enter linear both;
      animation-timeline: view();
      /* 从进入视口 0% 到占据视口 25% 处完成入场 */
      animation-range: entry 0% entry 40%;
    }

    @keyframes card-enter {
      from {
        opacity: 0;
        transform: translateY(40px);
      }
      to {
        opacity: 1;
        transform: translateY(0);
      }
    }
  }
}
```

- `both` fill mode 保证进入前保持 from 态（避免闪烁已渲染的最终态）。
- 视口上方的元素一开始就在"完成态"还是"待入场"取决于时间轴与 range 的配合；首屏已可见的卡片不应播入场——必要时用 `entry`/`exit` 区间组合或首屏豁免。
- Sticky 堆叠卡片（卡片逐张覆盖）：用 `animation-timeline: view()` 或 `scroll()` 驱动每张卡片的 scale/阴影衰减，让被覆盖的卡片同步"退后"（scale 0.95 + 亮度降低），堆叠才有纵深叙事。
- JS fallback：IntersectionObserver 触发一次性入场是降级方案——接受"不连续"的损失，但仍要求方向一致、幅度相同、reduced motion 豁免。

## 常见失败模式

- 一次性入场动画：滚过即定格，回滚不再变化。后果：空间映射只有单程，用户反向滚动时界面"死了"，连续性破裂（CSS 方案天然避免，JS class 方案高发）。
- 大幅视差用于内容层：文字块以 0.8 倍速移动。后果：阅读位置与滚动位置脱钩，用户必须不断重新定位视线；部分用户产生前庭不适（vestibular disorder）。
- 所有卡片同一时刻入场：没有相位差的整列齐动。后果：像整页在跳，而不是卡片逐一到来。
- 运动区间贯穿整个视口：卡片滚到屏幕中央还在放大。后果：阅读中的内容不稳定，用户无法在任何滚动位置获得静止画面。
- 动画 width/box-shadow 等 paint 属性：滚动全程掉帧，掉帧把"空间感"变成"卡顿感"，比不动更糟。

## 验证要求

- 缓慢来回滚动：同一卡片的入场运动随滚动位置正向、逆向连续变化，停在任意滚动位置时动画停在对应进度。
- 快速甩滚：无掉帧（performance trace 确认 transform/opacity only），卡片运动糊成一片但不跳变。
- 首屏加载：视口内卡片处于正确状态，不重复播入场。
- Firefox 稳定版：fallback 生效或静态度降级，无破版。
- reduced motion：scroll-driven 动画整体豁免，卡片静态呈现——注意这不能用时长归零搪塞，滚动联动本身即是前庭刺激源。
- 键盘/分页键滚动：动画行为与滚轮一致。

参见 object-continuity-transition.prompt.md：点击卡片进入详情时，滚动入场建立的空间位置记忆正是 shared element 过渡要利用的前提。
