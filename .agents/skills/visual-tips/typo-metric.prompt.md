---
title: Typo Metric
description: "你正在处理文字与图标、按钮、输入框或卡片边缘的对齐。"
keywords:
  - font metrics
  - cap height
  - x height
  - half leading
  - text alignment
  - line box
  - glyph bounds
---
你正在处理文字与图标、按钮、输入框或卡片边缘的对齐。不要把 font-size、line-height、content box 当成字形本身的视觉边界。字体排印的一切对齐事故，根源都是把"排版坐标系"误当成了"知觉坐标系"——本篇提供两套坐标系之间的换算体系。

本篇管拉丁字形度量；CJK 字身框与中西文混排问题参见 cjk-latin-typography.prompt.md。

## 理论根基

字体是设计在抽象度量空间里的产物，每个字符占据一个由 side bearing 夹出的字身框，而字形的视觉墨迹几乎从不充满它。必须严格区分：

- **em**：字体设计尺度，字体的所有内部度量以此为单位。`font-size` 设置的就是 em 的渲染尺寸——注意 em 不是任何可见字形的高度。
- **lh**：line box 高度，排版引擎为每行分配的垂直空间，由 line-height 决定。
- **cap height**：大写字母（H、X）的视觉高度，从 baseline 起算。
- **x-height**：小写字母主体（x、n）的视觉高度。x-height 与 em 的比值是字体个性的核心参数：同为 16px，大 x-height 字体显得"大"。
- **ascender / descender**：小写字母超出 x-height 的上升部（b、d）与低于 baseline 的下降部（g、p、y）。
- **glyph bounding box**：具体字形的实际墨迹边界，几乎总是小于字身框，且随字符不同而不同。
- **half-leading**：`line-height` 减去字体固有行高后的额外空白，均分在字形的上下。它是垂直间距的隐形贡献者——一行文字上下的空白有一半来自行盒而非 margin（密度含义参见 optical-density.prompt.md）。

知觉要点：眼睛对齐的是墨迹的边缘与中心，不是字身框。垂直居中若按行盒数学中心计算，字形视觉中心（大致在 x-height 一半高度附近，视大小写构成而变）会偏离——大写文本的视觉中心高于几何中心，小写更低，带 descender 的文本再下移。

## 核心原则

1. 垂直居中文字时，不要默认数学中心就是视觉中心；按字体的 cap/x-height 和 half-leading 修正。
2. 与图标对齐时，优先对齐第一行文字的视觉中心，而不是整个文本块中心：多行文本的整体中心随行数漂移，用户期待的是图标锚定在首行。
3. 全大写、小写、数字混排可能需要不同补偿；不要把一种修正套用到所有文字样式。大写文本以 cap height 为视觉域，数字通常等高且接近 cap height，小写文本以 x-height 为主体且带 ascender/descender 噪声。
4. 如果字体本身度量质量差（internal leading 怪异、垂直度量表错误），优先修正字体选择/度量输入，而不是到处写魔法 translateY——劣质度量是污染源，下游补丁永远无法收敛。
5. 所有修正必须使用 lh、cap、ex、em 等相对单位表达：`cap` 对应 cap height、`ex` 对应 x-height（浏览器从字体度量表读取；字体缺表时浏览器按 0.5em 等启发式 fallback，必须在目标字体实测）。写死 px 的修正随字号变化立即失效。

## 实现配方

- 首行对齐图标：容器 `align-items: baseline` 不行时（图标无基线），用 `align-items: center` 作用于"图标 + 首行"的局部组合，或将图标高度设为 `1lh` 后按行盒中心对齐再修正 half-leading 差值。完整的胶囊按钮推导（含 `(1lh - 1cap) / 2` 的 gap 修正）参见 pill-button.prompt.md。
- 文本垂直居中的常用修正：对单行大写/数字内容，将行盒中心与 cap height 中心的差的一半作为偏移；用 `calc()` 表达为 em/cap 组合而非数值。

```css
.button-label {
  /*
   * 单行大写/数字标签的垂直居中修正。
   * 推导逻辑：cap-height 字形墨迹位于 baseline 上方 [0, 1cap] 区间，
   * 而行盒在 baseline 下方还为 descender 预留空间，因此墨迹的视觉中心
   * 高于行盒几何中心，偏移量 ≈ descender 预留量的一半。
   * 该预留量随字体度量与 line-height 而变，不存在通用公式——
   * 用 cap/ex/em/lh 表达实测结果并注释推导：
   */
  transform: translateY(calc((1lh - 1cap) * 0.1));  /* 示例系数：必须按目标字体实测校准 */
}
```

- 审计字体度量：用 opentype.js 或字体工具检查 hhea/typo/win 度量表是否一致；度量表自相矛盾的字体在跨平台渲染中行高不一致，这是"在我们机器上是对的"类 bug 的常见根源。

## 常见失败模式

- **行盒中心即视觉中心**：`align-items: center` 后宣布完成。后果：按钮内文字视觉偏下（拉丁字形墨迹集中在 baseline 上方），大写标签尤甚。
- **多行整体居中**：两行文本的块中心对齐图标。后果：首行漂移，且行数变化时对齐跳动。
- **魔法 translateY**：`translateY(1px)` 无注释散布。后果：换字体换字号全失效，无人知道当初为何是 1px。
- **修补劣质字体**：字体度量错误却下游打补丁。后果：每个使用点都要修，跨平台还不一致。
- **混排一刀切**：用 cap height 修正套小写文本。后果：小写视觉中心偏低，修正过量反而更偏。

## 验证要求

- 不同字体、字号、字重、语言、大小写、数字混排、line-height 下，视觉中心仍稳定——每类组合至少抽查一例。
- 修正项全部以相对单位表达且可随字号缩放；grep 无裸像素偏移。
- 图标 + 多行文本：图标锚定首行视觉中心，增删行不跳动。
- 目标字体度量表审计：记录 cap/ex 的实际来源（字体表 or fallback），fallback 字体单独验证。

参见 pill-button.prompt.md：完整的对齐数学模型实例；cjk-latin-typography.prompt.md：CJK 字身框与基线体系差异。
