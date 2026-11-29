---
title: CJK Latin Typography
description: "你正在排版或审查中西文混排文本：CJK（中日韩）字符与拉丁字母、数字、标点共处的段落。"
keywords:
  - cjk typography
  - mixed script
  - latin chinese spacing
  - punctuation compression
  - line breaking
---
你正在排版或审查中西文混排文本：CJK（中日韩）字符与拉丁字母、数字、标点共处的段落。中西文混排不是"两种字体各排各的"——它是一套关于字间空隙、标点挤压、行高与断行规则的字体排印（typography）纪律，错误不会在单个字符上暴露，而在段落肌理（texture）上累积成阅读疲劳。

## 理论根基

1. **字身框差异**：CJK 字形按 em 框满幅设计（全宽、字面率大），拉丁字形按 x-height 与 baseline 体系设计，宽度不一且视觉尺寸偏小。同字号并排时拉丁字母显得小一圈、基线虽对齐但视觉重心不齐——这是混排一切问题的源头。
2. **字间空隙惯例**：排版传统（源于中文铅排与桌面出版时代的手工处理，后被各厂商规范固化）在 CJK 与拉丁/数字之间加入约四分之一至二分之一的空隙，否则两种密度不同的肌理直接相撞。注意：这是排版惯例而非文字学规则，CSS 规范对此的实现尚在早期（见下文支持度）。
3. **标点挤压**：CJK 标点占满全宽字身框，但视觉墨迹集中在一侧，连续标点或行首行尾出现标点时应挤压空白（half-width 化），否则段落出现空洞。这是日文排版规范 JLREQ（Requirements for Japanese Text Layout）的核心议题，中文同理。
4. **断行规则**：CJK 可在任意字符间断行，但标点不得出现在行首（避头尾，kinsoku）；拉丁按词断行、需连字符。混排段落中两套规则同时生效。

## 核心原则

1. 字号联动而非相同：拉丁字形视觉偏小，混排时常见处理是拉丁部分放大 2–5% 或选择 x-height 较大的拉丁字体；用同一字号不作补偿前，先在真实文本密度下验证。
2. CJK/拉丁之间的空隙交由排版系统处理，禁止手敲空格——手动空格不可断行控制、不可全局调整、复制文本时被带走，是文本污染。
3. 行高由 CJK 决定：CJK 字面满幅，相同 line-height 下中文段落比英文拥挤；中文正文行高通常需要 1.6–2.0，低于 1.5 的密集只适用于标题。
4. 标点挤压开启后必须验证行首行尾：挤压改变的不只是字间还有避头尾的行为。
5. 拉丁长 token（URL、代码标识符）是混排断行的头号破坏者，必须有显式策略，不得交给默认行为。
6. 字体栈顺序即文化判断：`font-family` 中拉丁字体必须放在 CJK 字体之前——拉丁字形先匹配拉丁字符，CJK 字体的西文区字形质量通常较差。

## 实现配方

现代 CSS 提供了原生机制，但支持度必须按现状处理：

```css
body {
  /* 拉丁字体在前，CJK 字体在后 */
  font-family: "Inter", "Helvetica Neue", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  line-height: 1.75;         /* CJK 正文基线 */
}
```

**`text-autospace`**（CJK/拉丁间自动空隙）——CSS Text Level 4 定义。截至 2025 年末：Chrome/Edge 140+、Firefox 145+ 已支持，MDN 标记为 2025 年 11 月起 Baseline "Newly available"；Safari 支持时点各方资料说法不一，须实测。另有实现分歧：规范初始值为 `normal`，浏览器实际实现为 `no-autospace`（csswg-drafts #12386）。结论：可以渐进增强使用，但不可依赖：

```css
.prose {
  text-autospace: normal;  /* 支持的浏览器自动加空隙；不支持的无害降级 */
}
```

**`text-spacing-trim`**（标点挤压）——同为 CSS Text Level 4，支持度更差：MDN 标记为 experimental/非 Baseline，仅有 `normal`、`space-all`、`space-first`、`trim-start` 在部分浏览器实现，规范值 `trim-both`、`trim-all`、`auto` 无任何浏览器实现。结论：写入样式表作为面向未来的声明，但当前必须通过测试验证效果，不能用假设代替验证。

```css
.prose {
  text-spacing-trim: space-first;  /* 仅在支持处生效；勿依赖 trim-both/auto */
  hanging-punctuation: first allow-end;  /* 行首尾标点悬挂，支持度同样有限，渐进增强 */
}
```

断行与长 token 策略：

```css
.prose {
  line-break: strict;        /* 严格避头尾；loose 允许更激进的标点处理 */
  word-break: normal;        /* 不要用 break-all——它会让英文单词中间断裂 */
  overflow-wrap: anywhere;   /* 长 URL/标识符无处可断时才强制断行 */
}
```

`overflow-wrap: anywhere` 与 `word-break: break-all` 的区别必须清楚：前者只在无处可行时断，后者见缝就断——`break-all` 用于中文排版是常见误用，它把英文单词切碎。

## 常见失败模式

- **手敲空格**：作者在 Markdown/文案里手动加空格，翻译系统、全文搜索、复制粘贴全部受害；且空格宽度固定不随字号缩放（全角空格更糟）。
- **line-height 照搬英文系统**：英文 1.4 的设计系统直接用于中文，段落拥挤成密实的灰墙。
- **`word-break: break-all` 泛滥**：为解决 URL 溢出全局开启，英文单词从中间断裂，可读性崩溃。
- **字体栈倒挂**：CJK 字体在前，拉丁字符落到 CJK 字体的劣质西文字形上，数字间距诡异。
- **标点悬挂缺失**：中文引号、句号占行首，或行尾标点撑出半个空位——在支持的浏览器上没有启用 `hanging-punctuation` 或 `text-spacing-trim`，在不支持的浏览器上没有接受其存在并调整行长预期。
- **竖排/混排特殊性忽略**：`writing-mode: vertical-rl` 下拉丁数字的方向（`text-orientation`、`text-combine-upright`）未处理，数字躺倒。

## 验证要求

- 混排测试段（含 CJK+英文单词+数字+URL+连续标点+引号包裹的西文）在目标浏览器逐一渲染：检查 CJK/拉丁间空隙是否存在且一致，不得一处有一处无。
- 渐进增强验证：在不支持 `text-autospace` 的浏览器上文本不得出现手动空格与自动空隙叠加造成的双倍间距。
- 窄栏测试（200–320px）：长 URL 断开且不溢出容器；英文单词不被从中间切碎。
- 行首尾标点审计：挤压测试段落在边界宽度逐像素缩放容器，观察行首不得出现句号、逗号、闭引号、闭括号。
- 行高检查：中文正文连续三行，字与字行间无笔画粘连感；缩放至 200% 行距成比例。
- 数字与单位组合（如「重量 500 g」「2024 年」）：空隙处理一致，无手工空格残留——grep 文案源码中的 `\u0020` 与 `\u3000` 作为审计手段。
