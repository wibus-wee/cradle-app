---
title: Continuous Corner Geometry
description: "你正在实现产品界面中的圆角系统：卡片、按钮、图标底板、嵌套容器——尤其是当设计目标指向\"连续曲率\"的高级感（Apple 风格的 squircle、平滑圆角）。"
keywords:
  - squircle
  - continuous curvature
  - corner radius system
  - smooth corners
  - curvature continuity
---
你正在实现产品界面中的圆角系统：卡片、按钮、图标底板、嵌套容器——尤其是当设计目标指向"连续曲率"的高级感（Apple 风格的 squircle、平滑圆角）。不要把圆角当作一个无关紧要的 radius 数值；圆角是曲率语言，角与角、内与外、形状与边框之间的几何关系决定产品的工艺感。

## 理论根基

工业设计的核心概念之一是曲率连续性（curvature continuity）：G0 是位置相接（尖角），G1 是切线方向连续（普通圆角——直线与圆弧在接点处方向一致），G2 是曲率连续（接点处弯曲程度也一致）。普通 CSS `border-radius` 是 G1：圆弧曲率从直边的 0 瞬间跳到 1/r，这个曲率突变会在高光和边缘反射中显形——这就是 Apple 在硬件和图标上弃用圆弧、改用 superellipse（超椭圆，Lamé curve）的原因：superellipse 的曲率沿曲线渐变分布，没有突变点，视觉上"角不是被切掉再补圆的，而本来就是这样的形状"。界面设计借用了这套语言："平滑圆角"即是在软件层模拟 G2 观感。

第二条几何原则是同心性：嵌套形状的内外圆角必须共享圆心或以一致的偏移规律生成，否则曲线之间间距忽宽忽窄，工艺感崩塌。

## 浏览器支持现状（已查证，写作时点）

- CSS `corner-shape`（CSS Borders and Box Decorations Level 4）：Chrome/Edge 自 139（2025-08）支持，Opera 自 123 支持；Firefox 和 Safari 稳定版尚无支持。属实验性特性，不是 Baseline。
- 用法：`corner-shape: superellipse()` 或预设关键字（`squircle`、`scoop`、`notch` 等），与 `border-radius` 配合——corner-shape 在 radius 划定的区域内重塑形变，因此必须先声明 border-radius 作为尺寸基础与 fallback。
- 结论：可以渐进增强使用（Chromium 用户看到平滑角，其他浏览器退化为普通圆角）；不允许把它作为唯一实现，也不允许在产出物中断言"已广泛支持"。

## 核心原则

1. 先决定产品用哪种角语言：普通圆弧（G1）还是平滑角（superellipse 系）。混用是允许的，但必须有层级规则——例如容器级用平滑角、控件级用普通角；无规则混用等于没有语言。
2. 平滑角的收益在大 radius 才显形：radius 小于约 12–16px 时 G1 与 G2 的观感差异几乎不可辨，不要为小圆角付出实现成本。
3. superellipse 不是装饰：它改变的是边缘曲率的分布，视觉上更"鼓"、更完整。图标底板、大卡片、头像底板是合理场景；数据表格行、紧凑列表项不是。
4. 嵌套圆角永远检查同心性：innerRadius = max(0, outerRadius − inset)，每个角独立计算。细则与禁忌（何时不该套用）参见 concentric-border-radius.prompt.md——本篇不重复展开，本篇负责曲率语言选型与 superellipse 实现。
5. 平滑角与同心性复合时：内外形状应使用同一 superellipse 指数（corner-shape 值一致），只缩放 radius；指数不同的内外形状叠加会产生间距不均，比普通圆角的失配更难看。
6. 边框与描边：给平滑角元素加 border 时，border 跟随的是 corner-shape 塑形后的路径（Chromium 实现如此）；用 outline 或 box-shadow 模拟边框则不会跟随，会产生形状错位——描边场景必须实测。
7. 圆角半径应入 token 并按尺寸分级：控件小圆角、卡片中圆角、容器大圆角，各有档位；radius 随手写死是圆角系统崩坏的第一步。

## 实现配方

```css
.card {
  /* radius 是尺寸基础兼 fallback，必须先声明 */
  border-radius: 32px;
}

@supports (corner-shape: superellipse()) {
  .card {
    /* squircle 关键字等价于 superellipse(2)，接近 Apple 图标曲线 */
    corner-shape: squircle;
    /* 或用 superellipse(k) 自定指数：k=2 为 Lamé 经典 squircle，k 越大越接近圆角矩形 */
  }
}
```

- 不支持 corner-shape 且必须对齐观感的场景（如营销页 hero）：用 SVG path 或 mask 手工生成 superellipse 路径——Lamé 曲线参数方程 `|x/a|^n + |y/b|^n = 1`，n=4~5 接近 squircle 观感；但注意 mask 方案会裁掉 box-shadow，投影要画在 SVG 内或用 filter。
- 图标底板与内容的 inset 关系：superellipse 底板的内嵌图标/图片若也裁形，用同一指数同心缩放；裁成普通圆角矩形会露出曲率差异。
- 动效：radius 或形状插值动画中，corner-shape 与 border-radius 的中间态同步插值；跨浏览器行为差异大，复杂变形动画降级为普通圆角动画更稳。

## 常见失败模式

- 全局 superellipse 崇拜：所有元素包括 8px 小圆角都套平滑角。后果：小尺寸下无收益纯成本，mask/SVG fallback 还破坏投影与边框。
- 有 radius 无 corner-shape 的环境中断言平滑效果：只在 Chromium 验证过就交付。后果：Firefox/Safari 用户看到普通圆角，若设计稿把平滑角作为核心卖点则属验收事故——必须明确这是渐进增强。
- 内外指数不一致：外卡 squircle、内图普通圆角且 radius 接近。后果：角区间距肉眼可见地不均匀，比不同心更刺眼。
- outline/box-shadow 当边框用：不跟随 corner-shape。后果：描边与填充形状错位，出现双层轮廓。
- radius 不入 token：每个组件各写数值。后果：产品无曲率语言可言，后续改版无法收敛。

## 验证要求

- 在 Chromium 与非 Chromium（或禁用 corner-shape）分别截图对比：退化后布局、间距、边框无破版，差异仅限角的曲率质感。
- 放大至 200–400% 检查大圆角元素的接点：无曲率突变的"折感"（Chromium 下），且内外曲线间距均匀。
- border 场景：描边精确跟随塑形路径，角部无缺口无溢出。
- 嵌套三层容器：逐层核对同心或明确独立，改动任一 padding/radius 后关系仍成立。
- 暗色主题：曲率连续性在高光/边框对比下依然成立——暗色下边缘瑕疵更显眼。
- reduced motion 无关；但若形状参与动画，检查插值中间态无形状撕裂。

参见 concentric-border-radius.prompt.md：同心圆角的计算规则、禁忌场景与动画同步细则以该篇为准；本篇负责曲率连续性语言、superellipse 选型与 `corner-shape` 的实现现状。
