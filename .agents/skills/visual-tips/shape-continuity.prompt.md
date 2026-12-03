---
title: Shape Continuity
description: "你正在实现 tab 与 panel、popover 与 anchor、菜单与 trigger 相连的形状。"
keywords:
  - tab panel connection
  - popover anchor
  - seamless corners
  - merged outline
  - shape continuity
---
你正在实现 tab 与 panel、popover 与 anchor、菜单与 trigger 相连的形状。不要让两个圆角矩形只是"靠近"；它们应该在接缝处形成连续轮廓——知觉上应被读作一个形状的生长，而非两个形状的相邻。

本篇与圆角系统无关：曲率语言选型（G1/G2、superellipse）参见 continuous-corner-geometry.prompt.md，嵌套同心圆角计算参见 concentric-border-radius.prompt.md。本篇只负责一件事——**跨元素接缝处的轮廓连续性**。

## 理论根基

格式塔的连续律（good continuation）：视觉系统倾向于把在接点处方向、曲率平滑衔接的轮廓知觉为单一形体；轮廓在接点处出现方向突变或缝隙时，被知觉为两个独立对象。这是 tab/panel 这类复合控件的知觉基础：active tab 与 panel 必须在接缝处合并为单一连续轮廓，用户才会把 tab 读作 panel 的"标签页"（同一物体的一部分），而非一排并列按钮中恰好高亮的一个。文件实体文件夹的隐喻之所以有效，正是因为标签与袋身是一整块纸板裁出来的——界面在模仿的不是外观，而是这种形体的统一性。

逆向原则同样重要：非 active tab 必须保持可读的独立轮廓。全部连接等于没有 tab 概念；全部独立等于没有 active 概念。连接状态本身就是状态语义。

## 核心原则

1. 如果 active tab 与 panel 相连，接缝处的 bottom radius 应归零或过渡为 0，使轮廓合并：tab 的下边缘不再是一条完整闭合边，而是开口汇入 panel。
2. 非 active tab 可以保持独立圆角，但 active 状态必须有明确的几何连接——仅靠颜色高亮而无几何连接的"tab"，在知觉上是 segmented control，不是 tab。
3. radius transition 不能与位置 transition 脱节；动画中间态不能露出缝隙、重叠或断裂。半径与位置共用同一时长同一 easing，或一者瞬时一者过渡——各跑各的必然在中间帧产生轮廓撕裂。
4. border、background、shadow 必须在接缝处统一处理，不能出现双线或阴影泄漏：tab 底边的 border 在 active 态必须消失（或被 panel 背景覆盖），panel 顶边在接缝区间不能有第二条线。
5. popover/menu 如果视觉上从 anchor 生长，radius、offset、anchor pointing element（箭头/尖嘴）也必须遵循同一中心线：箭头的尖点、anchor 中心、浮层开口三者共轴，偏轴的"生长"被读作对不准的装配瑕疵。

## 实现配方

经典 active tab 接缝的三种实现，按可靠性排序：

1. **遮盖法**：active tab 用与 panel 相同的背景，底边 border 保留，但 tab 向下延伸 1–2px（负 margin 或增加高度）盖住 panel 的顶边 border。优点：无伪元素几何计算；缺点：依赖背景不透明。
2. **伪元素补角法**：tab 底部两角用 `::before`/`::after` 绘制反向圆角（inverted corner），接缝两侧轮廓平滑汇入 panel 顶边。优点：轮廓最精致；缺点：像素级几何，border width、radius 变化时需同步。
3. **开口法**：active tab 底边 border 直接移除，panel 顶边 border 在 tab 覆盖区间断开（用渐变或分段 border 模拟）。最脆，仅在 border 可分段控制时用。

- 阴影处理：panel 的 box-shadow 会在接缝处泄漏到 tab 上——接缝区间需用 clip-path 裁掉或让 tab 以更高 z-index 遮住阴影带。
- 动画同步：`transition: border-radius X, transform X` 中半径与位移必须同参；涉及伪元素的几何动画性能差，tab 切换快于约 200ms 时优先遮盖法。
- popover 箭头：箭头旋转 45° 的正方形必须与浮层共用 background/border，其两条边与浮层边缘的交点需要重叠 0.5–1px 防止抗锯齿缝隙；描边场景箭头边线要接续浮层 border 而非双线。

接缝设计的一个前置判断：不是所有相邻元素都应该连接。连接是强语义——它声明"这两个区域是同一物体"。tab 与 panel 连接因为 tab 语义上是 panel 的页签；popover 与 trigger 通过箭头连接因为它语义上是 trigger 的注解。反过来，并列关系的元素（两张卡片、两个按钮）如果轮廓相连，语义反而被污染。动手做接缝之前先确认语义关系确实是从属而非并列。

## 常见失败模式

- **只改色不改形**：active tab 换背景色但四角保持圆角。后果：知觉上是高亮按钮，tab-panel 的从属关系不成立，用户难以推理"点其他 tab 会换这个面板的内容"。
- **1px 缝隙**：遮盖法中 tab 与 panel 之间存在亚像素间隙，特定缩放比例（125%、150%）或设备像素比下露出背景色细线。后果：高分屏上接缝闪烁，工艺感崩塌——必须在非整数缩放比下实测。
- **双线接缝**：tab 底边 border 与 panel 顶边 border 并存。后果：接缝处一条加粗的线，轮廓在该处变"钝"，连接感被切断。
- **动画撕裂**：radius 用 150ms、位移用 300ms，或位移走 spring 半径走 linear。后果：中间帧 tab 悬在 panel 上方露出缝隙，比不做动画更糟。
- **箭头偏轴**：popover 尖嘴与 trigger 中心错位（尤其 trigger 靠近视口边缘浮层移位后箭头未跟随）。后果：指向关系断裂，用户不确定浮层属于谁。

## 验证要求

- active tab 切换动画逐帧检查（减慢动画至 1000ms 以上或逐帧截图）：任意中间态无缝隙、无重叠、无断裂。
- 不同 border width（1px/2px）、radius token、浏览器缩放比例（100%/125%/150%）、RTL 下：接缝无 1px 缝隙、无双重边缘。
- 深色主题：接缝遮盖依赖背景色的部分在暗色下仍然成立，无阴影泄漏到 tab 表面。
- popover 边界翻转测试：trigger 贴近视口各边缘时箭头仍指向 trigger 中心。
- 非 active tab 仍保持可辨识的独立轮廓：眯眼能数出 tab 个数。
- 语义审查：每一处轮廓连接都能回答"为什么这两个元素是同一物体"；答不上来的连接拆除。
- 高 DPI 与普通 DPI 各截一次接缝：遮盖法依赖的像素重叠在两种密度下都无露底。
