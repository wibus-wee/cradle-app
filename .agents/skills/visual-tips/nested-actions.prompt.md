---
title: Nested Actions
description: "你正在实现一个整行/整卡可点击、同时内部还有 secondary action 的组件。"
keywords:
  - nested interactive elements
  - clickable card
  - secondary action
  - hit target
  - nested buttons
---
你正在实现一个整行/整卡可点击、同时内部还有 secondary action 的组件。不要用视觉层级假装解决嵌套交互问题——这是 hit target 几何、focus 模型与语义正确性三层叠加的硬问题，视觉分层一层也替代不了。

## 理论根基

嵌套交互的困难在于一个界面区域承载了两层意图，而输入系统每次只能解析出一个。用户在行上点击时，"打开这行"与"对这行的某个操作"的边界必须由几何而非猜测来划定：hit target 是意图的物理边界。第二条依据是可预测性原则：pointer、keyboard、touch 三种输入通道对同一组件必须给出一致的答案——"按下去会触发哪一层"。任何通道间的分歧都意味着至少一类用户活在错误的 mental model 里。第三条是 HTML/ARIA 语义层的硬约束：交互元素嵌套交互元素在规范上不被支持，浏览器与 assistive technology 的行为不可依赖——语义层的"看起来能用"是最危险的能用。

## 核心原则

1. 主 hit area 与嵌套 action hit area 必须在几何上明确分离；嵌套 action 的 padding 要扩大自身命中区域，而不是只靠小图标。视觉上的图标尺寸与命中区域是两件事——16px 的图标必须用 padding 撑出可命中的目标，且扩大的 hit area 不能侵入主区域的语义核心。
2. pointer/keyboard/touch 的 focus model 必须一致：用户能预测 Enter/Space/click 会触发哪一层。三个通道逐一推演：鼠标点击落点、键盘 Tab 序列与激活键、触屏 tap——三者对"哪一层被触发"的答案必须相同。
3. 文本截断不能挤压或覆盖嵌套 action；需要为 action 保留稳定空间。长标题把 action 挤出可视区或压扁其 hit area，等于在内容压力下牺牲了操作可达性——action 的空间是布局的刚性约束，不是弹性余量。
4. hover 主区域时，嵌套 action 的 hover/focus 状态仍要能独立表达。整行 hover 高亮时，action 自身的高亮必须在其之上可辨识——否则用户无法确认指针已经进入了 action 的命中区，点击变成赌博。
5. 如果语义上确实需要 nested buttons，必须确认可访问性模型；否则拆成复合 widget 或使用更合适的 ARIA pattern。常见解法：主区域用带 `role`/`aria` 的复合结构（如 grid row + 内部 button），或用绝对定位拉伸的伪层覆盖实现"整行可点"而保持 DOM 中按钮平级——DOM 平级、视觉嵌套是大多数场景的正确答案。

## 常见失败模式

- 视觉分离、命中重叠：图标旁看着有空隙，实际 hit area 紧贴或重叠。后果：用户瞄准行主体却触发 action，或反过来——误触的比例随内容密度上升。
- 真嵌套 button：`<button>` 里放 `<button>`（或 a 里放 button）。后果：HTML 解析器会拆解嵌套结构，实际 DOM 与源码不符，事件冒泡、focus 行为跨浏览器分裂，screen reader 报出混乱的角色树。
- 截断吞噬 action：长文本把 action 挤没或压住。后果：窄屏/长内容场景下 secondary action 实际不可用，且用户不知道它存在。
- hover 层级吞没：整行高亮后 action 的 hover 态不可辨识。后果：用户无法区分指针在"打开"还是"操作"区域，两种意图的边界在最关键的决策时刻消失。
- 键盘通道断裂：行本身不可聚焦但 action 可以（或反过来），Tab 序列与视觉结构矛盾。后果：键盘用户无法到达部分功能，或 focus 顺序与视觉顺序分裂（同时违反 spatial-constancy.prompt.md 的顺序一致性）。

在动手实现前先质疑前提：嵌套 action 是否必须存在？相当一部分"行内 action"可以用行级 menu（常驻 overflow）收纳——menu 把多个 action 的 hit target 问题坍缩成一个，且 menu 内的选择天然带一次显式确认。只有当某个 action 频率高到值得常驻（如 star/pin）时，嵌套命中区的成本才是必要成本。这个判断与 stop-hiding-close-buttons-behind-hover.prompt.md 的尺度一致：破坏性、低频的操作进 menu；高频、无害的操作才竞争行内空间。

触屏的特殊性：触屏没有 hover 预览，用户只能在点击中"试错"，因此 hit area 分离与间隙要求在触屏上进一步收紧——桌面可以靠 hover 反馈提前纠正瞄准，触屏的第一次接触就是决策。行高紧张的紧凑列表在触屏上往往需要整体放宽密度，否则嵌套 action 在物理上不可能安全命中。



## 实现要点

- DOM 平级、视觉嵌套的标准手法：主操作用块级链接/按钮，action 作为其后的兄弟节点绝对定位或 flex 排布；"整行可点"通过拉伸主操作的伪元素覆盖行内除 action 以外的区域实现，而不是把 action 包进主操作里。
- action 区的 hit target 用 padding 扩大，命中盒之间保留 4px 以上的真实间隙——间隙是命中盒的间隙，不是视觉盒的间隙。
- 截断策略：文本 flex:1 + min-width:0 + truncate，action flex:none，action 的空间在行布局中是第一优先级刚性约束。
- hover 层级：行 hover 背景应用于行容器，action hover 用更强的背景/前景对比覆盖其上，两者的边界在几何上与 hit area 边界一致——视觉边界若大于命中边界，用户会在"看着在按钮上"的位置点击落空。

- focus 顺序分裂：视觉上行是一个整体，Tab 序列却把 action 排在远离行的位置（或行内 action 根本不可聚焦）。后果：键盘用户的 mental model 与视觉结构矛盾，操作路径不可预测。
- 伪元素覆盖误伤：用拉伸伪元素实现整行可点时覆盖了 action。后果：action 看得见点不中，或点击穿透触发主操作——与嵌套 button 殊途同归的失败。
- 事件委托误判：行级 click handler 未排除 action 区域的事件。后果：点 action 同时触发主操作（跳转+删除同时发生），两个意图一次事故。

- screen reader 名称污染：整行可点的实现把 action 的内容包进主操作的 accessible name（或反之）。后果：读屏用户听到的是混杂两个操作的名称，无法预测激活后果——用 aria-label/aria-labelledby 显式划定名称来源，并在两种技术下实测。

- 双通道分歧答案：鼠标点击 action 生效，但 Enter 键在 action 聚焦时触发了行级行为（事件委托未区分）。后果：同一对象两种输入给出相反结果——这是 focus model 一致性被破坏的最直接证据，必须逐通道实测。

## 验证要求

- 长文本、窄宽度两种压力场景：action 空间稳定、hit area 不被挤压，截断只发生在文本区。
- touch target 在 44px 附近检查：嵌套 action 实际命中盒达标且与主区域无重叠。
- 键盘操作全流程：Tab 顺序符合视觉结构，Enter/Space 激活的层级可预测且与点击一致。
- screen reader semantics：角色、名称、层级正确，无嵌套交互元素警告。
- 事件流实测：点击 action 不触发主操作（stopPropagation 或 DOM 平级结构），点击主区域不误触 action。
