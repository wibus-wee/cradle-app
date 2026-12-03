---
title: Scrollable UI
description: "你正在实现横向滚动 tabs 或 chip list。"
keywords:
  - horizontal scroll
  - tabs overflow
  - chip list
  - edge fade
  - scroll buttons
  - scrollbar hiding
---
你正在实现横向滚动 tabs 或 chip list。不要简单地隐藏 scrollbar——隐藏 scrollbar 不等于隐藏 overflow，滚动容器在隐藏了唯一原生线索之后，必须用人造的视觉线索重新回答两个问题：哪里还有内容、当前是否到底。

## 理论根基

这是 affordance 理论的经典场景：可滚动性是一种可供性，它必须被感知到才存在。原生 scrollbar 同时承担两个角色——位置指示器（thumb 的位置与比例）与边界信号（到底时 thumb 贴边）。隐藏 scrollbar 时这两个角色被一并删除，如果不重建等价信号，用户面对的是一条"可能被截断也可能就是全部"的列表，探索成本全部转嫁给用户。第二条原理是信号的诚实性：affordance 的价值取决于它与状态的一致性——一个永远存在的 fade 等于没有 fade，因为信号不携带任何关于状态的信息（信息论意义上，恒定信号的带宽为零）。

## 核心原则

1. touch 设备可以没有持续可见 scrollbar，但必须用视觉线索表明两侧还有内容，例如 edge fade/mask。
2. edge fade 必须只在对应方向真的还有内容时出现；scroll 到底后必须消失。左右两个方向的 fade 独立计算：左端有未读内容才出左 fade，右端同理。这是信号诚实性的硬约束。
3. desktop 可以条件渲染 chevron/scroll button，但不能让它们突然出现导致误点底层内容。突然出现意味着用户的瞄准基于旧场景——目标在点击瞬间被替换，与 hover reveal 误触同构（参见 stop-hiding-close-buttons-behind-hover.prompt.md）。
4. chevron 到边后应保持 disabled/low-opacity 状态直到 pointer 离开，再移除；不要在用户点击瞬间消失。点击瞬间控件消失，同一位置的下一次点击会穿透到底层 tab——用户连击滚动时这是必然事故。
5. 键盘 focus 必须能进入被遮挡的 tab；使用 `scroll-padding` 保证 focus 不会被 chevron 或 fade 区域遮住。浏览器自动 scroll-into-view 不知道你的 chevron 占位多少，不用 scroll-padding 声明就是 focus 落在遮罩后面——焦点存在但看不见。
6. chevron 本身不应抢走正常的 tab 键盘导航顺序。chevron 是辅助通道，tab 序列的主体仍然是 tabs 本身；chevron 若可聚焦，其顺序不得打断 tab 列表的连续性。
7. mask/fade 是 affordance，不是装饰；它必须准确反映 scroll state。这条与第 2 条互为表里：视觉样式服务于信号功能，任何"为了好看常驻"的 fade 都在制造假情报。

## 常见失败模式

- 常驻地 fade：两侧 fade 无论位置都存在。后果：信号不再携带信息，用户很快学会无视它——比没有更糟，因为它消耗了视觉带宽还教会用户不信任界面信号。
- chevron 闪现：scroll 状态变化时 chevron 突兀出现/消失。后果：点击瞬间目标被替换，穿透点击误触底层 tab；或用户连击时第二击落空。
- focus 埋进遮罩：键盘 Tab 到最边缘的 tab，浏览器滚动到位但被 fade/chevron 盖住。后果：键盘用户失去焦点位置的视觉证据，盲操作。
- 双向联动错误：左右 fade 用同一个状态控制。后果：一端到底时另一端的信号也被误删或误留。
- RTL 遗忘：方向镜像后 fade/chevron 逻辑仍按 LTR。后果：信号与实际可滚动方向完全颠倒。

为什么 chevron 这个看似多余的控件在 desktop 上有存在价值：wheel/trackpad 用户的滚动是连续且免费的，但相当比例的 desktop 用户（尤其使用无滚轮设备或精确操作场景）依赖点击。chevron 同时承担滚动affordance 的冗余信号——它的存在本身就宣告"这里有更多内容"，与 fade 互为冗余编码。但这份冗余的前提是行为稳定：闪现的 chevron 把自己的信号价值和点击价值一并毁掉了。

边缘案例提前决策：内容总宽与容器宽度恰好相等附近抖动时（resize、字体加载、动态内容增删），fade/chevron 会闪烁存亡。这是信号系统对噪声敏感的位置，需要一点迟滞或取整容差——信号稳定性优先于信号即时性，闪烁的信号比迟到的信号更糟。

## 实现要点

- scroll state 用 scroll 事件 + scrollWidth/scrollLeft/clientWidth 实时计算，注意取整误差与 RTL 下 scrollLeft 的符号差异（不同浏览器对 RTL scrollLeft 模型不同，必须实测而非假设）。
- fade 用 mask-image 或叠层渐变实现；mask 方案不增加 hit 障碍，叠层方案必须 pointer-events:none，否则两端的内容被透明层拦截点击。
- chevron 的滚动步长：每次点击滚动一个"有意义的分页"（接近一个视口宽度减去一个 item 的宽度），让最后一个 item 成为下一个视口的第一个——滚动定位的可预测性本身就是线索。
- ResizeObserver 监听容器与内容尺寸：resize/zoom/字体变化后重新评估是否需要滚动，fade/chevron 的存亡随之更新。

- 遮挡点击：fade 用叠层实现但未设 pointer-events:none。后果：列表两端的内容看似可见却点不中——可见性与可操作性断裂是最令人困惑的交互故障之一。
- resize 失效：窗口变宽后内容不再需要滚动，fade/chevron 却残留。后果：假信号直接误导"后面还有内容"，用户尝试滚动一个不存在的区域。

- 取整漂移：scrollLeft 的小数/取整导致"到底"判定差 1px，fade 永远残留。后果：右端永远挂着一个假信号——判定要用容差（1–2px）而非严格相等。

- 键盘顺序污染：chevron 插入 Tab 序列中段。后果：Tab 遍历 tab 列表的节奏被辅助控件打断，焦点管理复杂度倍增——chevron 若需可聚焦，置于序列端点或用 tabindex 明确编排。

## 验证要求

- 鼠标 wheel、trackpad、touch、keyboard 四种输入下走查：用户都能理解"哪里还能滚动"以及"当前是否到底"。
- 窄宽度（所有 tab 总宽远超容器）与临界宽度（刚好不需要滚动）两档：fade/chevron 在不需要时完全不存在。
- 首端、末端、中间位置逐点检查：fade 的出现/消失与真实 scroll state 逐像素一致。
- RTL：全部方向信号镜像正确。
- 键盘全程：Tab 序列连贯，focus 落点不被遮挡，chevron 不打断主序列。
- 连击测试：连续点击 chevron 滚动到底，chevron 变 disabled 而不是消失，过程中无穿透点击。
