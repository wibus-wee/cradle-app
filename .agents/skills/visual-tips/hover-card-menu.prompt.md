---
title: Hover Card Menu
description: "你正在实现 hover card、hover menu、tooltip 或 flyout：指针从 trigger 移向浮动的二维 panel。"
keywords:
  - hover card
  - hover menu
  - tooltip
  - flyout
  - safe polygon
  - pointer intent
  - floating panel
---
你正在实现 hover card、hover menu、tooltip 或 flyout：指针从 trigger 移向浮动的二维 panel。不要使用 hide delay 掩盖 pointer 路径问题，也不要只实现静态 safe triangle——正确解是动态 safe pentagon / safe polygon。本篇只负责 trigger→panel 之间的二维几何构造；时间维度的意图判断（delay/hysteresis）参见 hover-intent-hysteresis.prompt.md，级联子菜单的路径几何参见 cascade-menu-geometry.prompt.md。

## 理论根基

Steering law（Accot & Zhai 1997）指出指针穿越受限通道的时间与通道宽度成反比：trigger 与 panel 之间隔着一段无 hover 区域，这段间隙是一条"断开的走廊"——指针一旦进入，hover 状态在 trigger 和 panel 上都不存在，任何 naive 的 mouseleave 实现都会立即关闭 panel。用户自然走直线（最短路径），而直线往往斜穿间隙，甚至掠过相邻 trigger。这个问题的本质是用空间证据判断意图：指针的位置与方向本身就是"用户正前往 panel"的证据，不需要等待时间来积累。静态 safe triangle（展开时算一次的固定三角）只解决了起点固定的问题，而真实场景中 pointer 在移动、panel 位置可能因碰撞检测而翻转，安全区域必须是随输入实时重建的活几何。

目标定义：用户从 trigger 移向 floating panel 时，即使斜向移动、穿过二者之间的空白，也不会意外关闭；但用户明确移向其他内容时，必须立即关闭。两个方向上的 correctness 同等重要——只防误关不防误开，menu 会"粘住"指针。

## 核心原则

1. 根据 trigger 边缘、floating panel 边缘、pointer 当前位置和移动方向动态构造安全区域。四个输入缺一不可：只用 trigger 和 panel 的静态几何无法覆盖 pointer 已经行进的路径。
2. 安全区域不是固定三角形；应至少形成能覆盖 trigger 有效出口边和 panel 入口边的 pentagon/polygon。三角形的对边只有一条，而 trigger→panel 的走廊有宽度——pentagon 的两条底边分别覆盖 trigger 的出口边（通常是 trigger 朝向 panel 的那条边）与 panel 的入口边（panel 朝向 trigger 的那条边），pointer 当前位置为顶点，构成五边形或更复杂的多边形。
3. pointer 在 polygon 内移动时保持打开；离开 polygon 才关闭。
4. polygon 随 pointer 移动和 panel 位置更新，不是一次计算后永久存在。panel 因碰撞翻转（flip）到 trigger 另一侧时，polygon 必须随之镜像重建；pointer 已深入 panel 后 polygon 可退役——意图已经确认。
5. 不得依赖 timeout 猜测用户意图；timeout 只能作为极端边界保护，不能是主要机制。timeout 是赌博：赌用户在 N 毫秒内到达目的地——手慢的被甩开，手快的被拖累，且路径问题一个也解决不了（详细论证参见 hover-intent-hysteresis.prompt.md 与 cascade-menu-geometry.prompt.md，本篇不重复展开）。
6. 键盘 focus 和 touch 行为独立于 hover polygon，不要把 pointer 逻辑误套到非 pointer 输入。focus 触发的展开由 focus/blur 语义控制，touch 由 tap 语义控制，两者都没有"路径"可言。
7. 如果 panel 可交互，用户必须能把 pointer 移入 panel；如果 panel 只是 tooltip，也要考虑屏幕放大工具会跟随 cursor——放大用户的视口跟随指针移动，tooltip 若因指针微移而关闭，放大用户永远无法读完内容。

实现的工程边界：这套几何需要持续的 pointermove 监听与命中测试，成本极低（几个点的含点测试），真正的复杂度在状态机——open/closing/closing-suppressed 的转换必须与 hover-intent-hysteresis.prompt.md 的计时逻辑正交组合：几何管"空间上算不算离开"，计时管"时间上多久算意图"。两者混在一个 timeout 里是这个模式万年修不好的根源。

## 实现配方

- 状态输入：trigger 矩形 T、panel 矩形 P、最近若干次 pointermove 位置流。
- 构造：取 T 朝向 P 的边作为出口边线段，取 P 朝向 T 的边作为入口边线段；以 pointer 当前位置为顶点，连接两线段的端点构成 polygon（典型情形为五边形；共线或重叠时退化为三角形/四边形，实现上按凸包处理更稳）。
- 每次 pointermove：重建 polygon，测试 pointer 是否在内——在内则 suppress close；在外则立即执行关闭逻辑。
- 方向感知：panel 在 trigger 上方/下方/左/右各有对应的出口/入口边；flip 发生时整条构造逻辑按新相对位置重新计算。
- 相邻 trigger 保护：polygon 可能几何覆盖相邻 trigger 的区域，但 suppress 只作用于"关闭当前 panel"，不得阻止相邻 trigger 自己的 hover/click 激活——点击与指向新目标是显式意图，永远优先于几何推断。

## 常见失败模式

- 纯 hide delay 方案：mouseleave 后 300ms 才关闭。后果：手慢用户到不了 panel（panel 已关），手快用户明确离开后还要忍受 300ms 的滞留——两头不讨好，且斜穿问题根本没解决。
- 静态三角终身有效：展开时算一次安全区，之后不更新。后果：用户进 panel 后反悔移向别处，hover 被 suppress，panel "粘住"；panel flip 后安全区指向错误方向，保护变陷阱。
- 只防误关不防误走：polygon 覆盖范围过大或永不失效。后果：用户明确移向其他内容时 panel 仍然挂开，遮挡目标内容，用户被迫先"甩开"panel 再操作。
- pointer 逻辑污染键盘/touch：focus 展开的 panel 套用 polygon 关闭逻辑。后果：键盘用户的 panel 莫名关闭，touch 用户的行为不可预测。
- polygon 拦截相邻交互：suppress 的范围超出了"关闭"语义，拦住了相邻 trigger 的激活。后果：菜单系统出现一大片"死区"，相邻项点不动。

- 顶点不更新：polygon 顶点固定在 polygon 首次构造时的 pointer 位置。后果：用户移动中安全区滞后于实际路径，保护范围系统性偏后——顶点必须是最近一次 pointermove 的位置。
- 忽略 pointer 方向：完全静态地看待多边形，用户从 panel 退回 trigger 方向时仍被 suppress 域覆盖。后果：反悔路径被堵——进入 panel 后或明确反向时 polygon 应失效或重建。

## 验证要求

- 斜线从 trigger 移到 panel 不关闭（最陡直线、第一/最后一项两个端点各测）。
- 横向/纵向绕过 panel 时立即关闭。
- 快速移动、慢速移动、跨过多行 inline trigger 时行为稳定。
- 相邻 trigger 不会被安全区域误遮挡或误激活。
- panel flip（屏幕边缘碰撞翻转）后重复斜线测试：几何行为随新方向正确重建。
- 键盘 focus 展开与 dismiss 全程无 pointer 逻辑介入；touch 有独立可用路径。
- polygon 几何自检：开发模式下可视化渲染安全区多边形，人工核对出口边/入口边选择正确——几何错误在行为测试中表现模糊，可视化是最快的审计手段。

参见 cascade-menu-geometry.prompt.md：级联子菜单（线性菜单、侧向展开）的安全三角构造与 steering law 推导以那篇为准；两者同源但几何不同——那篇管"斜穿相邻菜单项"，本篇管"穿越 trigger 与二维 panel 之间的空白"。时间维度的 delay/hysteresis/目标干扰归 hover-intent-hysteresis.prompt.md。
