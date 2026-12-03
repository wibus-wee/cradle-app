---
title: Slot Frame
description: "你正在实现一个包含图标/avatar/dot 和多行文字的提示框、按钮或列表项。"
keywords:
  - icon text alignment
  - list item layout
  - avatar alignment
  - first line centering
  - flexbox alignment
---
你正在实现一个包含图标/avatar/dot 和多行文字的提示框、按钮或列表项。不要使用 `align-items: center` 作为默认答案——它把图标对齐到整个文本块的几何中心，而不是第一行文字；当文本折成两行以上，图标就沉到了第一行之下，视觉锚点随之丢失。SlotFrame 是一个通用 primitive：让 slot（图标、avatar、checkbox、radio、dot 等）、第一行文字以及容器边缘在任意尺寸下共享同一套视觉中心线。

## 理论根基

这是排版几何问题，不是 flexbox 技巧问题。文字行盒（line box）的高度 `1lh` 并不等于字形的视觉高度——字形实际占据的高度接近 cap height（`1cap`），行盒上下各多出一段 half-leading `(1lh − 1cap) / 2`。同理，图标/svg 的盒尺寸也不等于其视觉尺寸：图标内部常有留白。这意味着"垂直居中"这个直觉指令至少在四个地方被骗：slot 盒、文字行盒、half-leading、图标内留白。`align-items: center` 之所以错误，更根本的原因则是对齐基准错了：多行文本里用户阅读的锚点是第一行（信息层级由此开始），slot 是第一行的修饰/标记，它必须锚定第一行的中心线，而不是整个文本块的质心。这与排版中图标必须对齐 cap height/x-height 而非行盒边缘是同一纪律。胶囊按钮中图标与文字间距的 half-leading 补偿与此同源，参见 pill-button.prompt.md。

## 核心原则

1. flex 主轴交叉轴默认从顶部对齐：`align-items: start`，让 slot 跟随第一行，而不是跟随整个多行文本块。顶部对齐把对齐基准从"块的几何中心"（随行数漂移）换成"第一行"（恒定）。
2. slot 必须相对于第一行 line box 垂直居中：使用 `calc((1lh - var(--size)) / 2)` 作为 block 方向补偿。即把 slot 向下偏移行盒与 slot 尺寸差的一半，使其中心落在第一行中心线上。
3. 文字的实际视觉高度不是 `1lh`，而是接近 `1cap`；计算容器边缘和 slot 间距时，必须补偿 half-leading：`(1lh - 1cap) / 2`。容器 padding 若按行盒测量，视觉上的空白会比数值小——首行顶部与末行底部各"藏着"一段 half-leading， padding 的观感不对称正来源于此。
4. slot 与文字之间的视觉间距也要根据 slot 的实际视觉尺寸修正：`calc((1cap - var(--size)) / 2)`。slot 小于 cap height 时它与文字之间会多出一段隐含空隙，gap 的数值要减除这部分，否则视觉间距系统性偏大。
5. `--size` 必须是视觉尺寸，不是 SVG 文件盒尺寸；如果图标内部有留白，要先修正 viewBox/artboard。一套数学模型建立在错误的输入尺寸上，输出必然是错误的——先修 artboard，再谈公式。
6. 这个 primitive 不应只服务 icon；同一套 slot 几何必须能复用于 avatar、checkbox、radio、status dot。这是它作为 primitive 的资格证明：checkbox 的方盒、avatar 的圆、dot 的小圆点尺寸各不相同，但都必须落在同一条第一行中心线上；任何只对 icon 成立的"解法"都是特例，不是 primitive。

## 实现配方

```css
.slot-frame {
  display: flex;
  align-items: start;
  gap: calc(var(--gap) - (1cap - var(--size)) / 2);
}

.slot-frame > .slot {
  width: var(--size);
  height: var(--size);
  margin-block-start: calc((1lh - var(--size)) / 2);
}
```

要点：`--size` 逐 slot 声明（修正后的视觉尺寸）；`1lh`、`1cap` 取自第一行文字的排版上下文；slot 大于行高时（如大 avatar）公式自然产生负 margin，slot 向上溢出并以自身中心对齐第一行——这通常正是想要的，但要确认容器 overflow 策略。

测量纪律：这套公式里的每个输入都必须来自同一排版上下文——`1lh`、`1cap` 跟随第一行文字的 font/line-height，slot 的 `--size` 跟随修正后的视觉尺寸。混合来源（比如拿容器的 line-height 配文字的字号）会让补偿变成新的误差源。`cap` 单位在主流浏览器已可用，但对旧环境的 fallback 要明确：没有 `1cap` 时宁可放弃该项补偿，也不要用猜测系数硬编码——错误的精确比诚实的近似更具迷惑性。

## 常见失败模式

- `align-items: center` 惯性：两行文本场景图标下沉到行间。后果：图标与第一行的归属关系断裂，扫描列表时图标列不再对齐（每行文本行数不同，图标位置逐行漂移）。
- 盒尺寸冒充视觉尺寸：SVG 含内边距，24px 图标实际视觉只有 18px。后果：整套补偿计算偏移 3px，密集列表中偏差肉眼可辨且"找不到原因"。
- 忽略 half-leading：容器 padding 按数值对称设置。后果：首行上方视觉空间小于数值、整体观感"顶头"，或在 slot 与文字间产生系统性过大空隙。
- 只服务 icon 的特例实现：dot/avatar/checkbox 各自写一套对齐 hack。后果：混排时中心线各自漂移，primitive 的意义完全丧失。

## 验证矩阵

- 单行文本、两行文本、窄宽度换行。
- 多种 icon size、padding、font size、line-height。
- icon、avatar、dot 混排时，它们的第一行中心线一致。
- 容器边缘到 slot、slot 到文字、文字 baseline/cap height 的间距在视觉上都成立。
- slot 大于行高（大 avatar）场景：对齐仍有意义，无意外裁切。
- RTL：slot/文字的 inline 方向关系镜像正确。
