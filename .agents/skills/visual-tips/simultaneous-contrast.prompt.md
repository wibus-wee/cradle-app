---
title: Simultaneous Contrast
description: "你正在实现颜色系统、selected state、badge、chart 或 syntax highlight。"
keywords:
  - color contrast
  - dark theme
  - selected state colors
  - alpha blending
  - simultaneous contrast
---
你正在实现颜色系统、selected state、badge、chart 或 syntax highlight。不要把同一个颜色值在所有背景上视为同一种视觉颜色。颜色不是像素的属性，而是知觉的事件——同一个 hex 值在不同底色上是被眼睛读作不同的颜色的。

## 理论根基

同时对比（simultaneous contrast）是色彩知觉的基本机制：视网膜神经节细胞的侧抑制（lateral inhibition）让一块颜色的知觉明度与色相被其邻域反向推移——灰块在深色底上显亮、在浅色底上显暗；彩色块在互补色底上饱和度被抬高，在同色底上被洗淡。这不是错觉轶事，而是色彩系统设计的日常约束：设计系统里"同一个" neutral-500 铺在白色卡片和深灰底栏上，知觉上是两种灰。

两条可操作的推论：

1. **颜色必须按背景成对定义**：不存在脱离背景的前景色；design token 中的颜色只有落在具体 surface 上才有视觉意义。
2. **相对性优先于绝对值**：用户感知的是元素与环境的差异（对比），不是色值本身。因此调色的对象是对比关系，hex 值只是表达手段。

跨文化/跨设备的另一条证据：屏幕类型、环境光、夜览模式都在漂移底色，按绝对值设计的颜色系统在真实环境中进一步漂移——唯一能控制的是对比关系的稳健性。

## 核心原则

1. 同一颜色在不同背景上会显得更亮/更暗、更饱和/更灰；必须按背景层级补偿：同一语义色（如 border-subtle）在每个 surface 层级上单独校准，而不是一个 token 打天下。
2. WCAG contrast 是底线，不是视觉和谐；满足 3:1 / 4.5:1 后仍可能显得生硬或浑浊。合规只是不违法，不是好设计；反过来，"好看但低于底线"同样不可接受——先守底线，再谈调谐。
3. 深色主题不是浅色主题简单反转；surface、border、shadow、accent 都需要重新调谐。反色后饱和度在深色底上被知觉放大（暗底上的彩色更艳），accent 色通常需要降饱和或降明度。
4. 彩色元素周围的 neutral surface 会改变它的感知强度；相邻颜色必须一起审查：同一 accent 放在暖灰与冷灰旁色相感知不同（色相向互补方向偏移），品牌色邻域的 neutral 选型是品牌工程的一部分。
5. alpha 叠色会继承背景影响；关键状态不能只靠透明叠加碰运气：`rgba(accent, 0.1)` 的 selected 底在白底与深灰底上混合出完全不同的颜色，状态色的可读性随背景漂移。
6. forced colors / high contrast mode 需要独立语义，不要把视觉调谐当成可访问性替代：系统强制配色时自定义调谐被剥离，语义边界（border 是否存在、状态是否可辨）必须在无调谐环境下依然成立。

## 实现配方

- 颜色 token 按 surface 分层定义：`--border-on-base`、`--border-on-elevated`、`--border-on-overlay`，而不是单一 `--border`。每对（前景, 背景）在真实表面色上校验对比度。
- alpha 叠色的替代：关键状态用不透明实体色（solid），或通过 color-mix 针对具体 surface 预先混合成不透明值，保留"混色逻辑"但消除背景漂移：

```css
.badge-selected {
  /* 相对确定性优于透明赌博：混合目标明确为 surface 色 */
  background: color-mix(in srgb, var(--accent) 12%, var(--surface));
}
```

- 图表与 syntax highlight：相邻色必须做两两可区分检查，尤其等明度彩色（same-luminance）在边缘处振动（visual vibration），可读性极差——色相差异之外必须保留明度差。
- 深色主题 accent 调谐起点：保持色相，降低饱和度 10–20% 并视情况提亮，实测对比与艳感后再定。数值是起点不是定律。

## 常见失败模式

- **一个 token 打天下**：`--gray-300` 同时用于白卡、灰栏、深色浮层的 border。后果：某些表面上隐形，某些表面上刺眼；层级边界随机消失。
- **反色深色模式**：invert 或机械映射。后果：accent 刺眼、阴影消失、surface 层级扁平化。
- **alpha 状态色**：selected/hover 用 `rgba` 叠加。后果：嵌套在不同 surface 上时同状态呈现不同颜色，用户无法建立稳定的状态语义。
- **合规即完成**：对比度过线就收工。后果：文本可辨但刺眼或浑浊，长时间阅读疲劳——对比过高的纯黑纯白正文是典型。
- **相邻色隔离审查**：逐元素单独调好色再拼起来。后果：同时对比只在并置时显形，拼页后 brand 色变脏、badge 变闷。

## 验证要求

- 浅色、深色、dimmed、elevated surface、品牌色背景、disabled、selected、high contrast 下层次仍清晰——逐 surface 截图审计。
- 同一语义 token 在所有使用表面上逐一比对：可辨识且视觉强度一致。
- 灰度测试：去色后状态与层级仍可区分（参见 visual-weight.prompt.md 的灰度测试）。
- forced colors 模式（Windows High Contrast）实测：border、焦点、selected 语义存在。
- 图表相邻色两两并置：边缘无振动感，明度差可辨。

参见 figure-ground.prompt.md：surface 层级与明度阶梯的结构；visual-weight.prompt.md：颜色对知觉重量的影响。
