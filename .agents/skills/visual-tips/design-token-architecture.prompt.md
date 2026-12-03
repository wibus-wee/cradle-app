---
title: Design Token Architecture
description: "你正在设计或整顿产品的 design token 体系：色彩、间距、字号、阴影、动效的命名与分层。"
keywords:
  - design tokens
  - semantic tokens
  - primitive tokens
  - token layers
  - theming
  - white label
  - token naming
---
你正在设计或整顿产品的 design token 体系：色彩、间距、字号、阴影、动效的命名与分层。token 系统的难点不是起名，而是分层契约——什么该被语义层吸收、什么该留在原始层，决定了日后换肤、暗色模式、品牌白标的成本是改一个文件还是改整个代码库。

## 理论根基

token 分层的本质是**间接层（indirection）的工程权衡**：每多一层别名，就多一次"换肤时改这里"的能力，也多一次"这个值到底从哪来"的追查成本。设计系统领域的成熟实践（Salesforce Lightning、Material、Radix/Themes 一类）收敛到三层结构：

1. **primitive（原始层）**：回答"我们有哪些值"——色板、字号标尺、spacing 标尺。它是词汇表，不含用途判断。`blue-500`、`space-4`、`font-size-300`。
2. **semantic（语义层）**：回答"这个值用来表达什么"——`color-text-primary`、`color-surface-raised`、`color-border-subtle`。它是设计意图的编码：同一个 `blue-500` 可以同时是 `color-accent` 和 `color-focus-ring`，二者今天同值、明天可能分道扬镳——语义层存在的全部理由就是保留这个分叉的可能性。
3. **component（组件层）**：回答"这个组件的哪个部位用什么"——`button-primary-bg`、`card-padding`、`input-border-color`。它是组件契约的一部分，让组件内部结构可以被主题重新接线而不动组件代码。

引用方向严格单向：component → semantic → primitive。反向引用或跨层跳跃（component 直接引 primitive）都是债务——它跳过语义层，也就放弃了语义层承诺的分叉能力。

## 核心原则

1. 层由"问题"定义，不由"颜色/尺寸"的类型定义：一个值进哪一层，取决于它回答哪个问题，不取决于它是不是色值。
2. 禁止跨层反向引用，禁止 primitive 出现在组件代码中。`blue-500` 满天飞意味着换肤时每个出现点都是一次人工决策。
3. 组件绕过语义层（逃生舱）是允许的，但必须有纪律：仅当该值确实是组件私有结构、无任何跨组件语义时（如某图表内部的装饰刻度色），且必须留在 component 层命名为组件 token，不得裸写 primitive。逃生舱滥用 = 分层作废。
4. 别名链深度取舍：链越深，换肤能力越强、调试追查越难。三层是工业实践的收敛点；第四层（semantic 再引 semantic 成链）只在确有主题分叉证据时引入，不预防性引入——假想的分叉是过度设计，真实的分叉是需求。
5. 语义层的命名必须能通过"换肤演练"：暗色主题、品牌白标的全部差异应能通过只换 token 值完成。凡是需要打开组件代码才能完成的主题适配，都是分层泄漏的证据。
6. 非色彩 token 分层需求不同：spacing 与 typography 的语义化收益低于色彩（它们很少因主题而变），通常 primitive + 少量 semantic（如 `space-gutter`、`text-body`）即可；motion 的语义化收益高（曲线表达语义），其分族原则参见 easing-motion-tokens.prompt.md，本篇不展开。
7. 语义色必须按 surface 层级分对（`border-on-base` / `border-on-raised`）——同一语义在不同底上是不同颜色，机制见 simultaneous-contrast.prompt.md；本篇只规定这是语义层的职责，不是组件的职责。

## 实现配方

先建立三层的职责契约，再谈命名。一句话版本：

| 层 | 回答的问题 | 典型名字 | 谁引用它 |
| --- | --- | --- | --- |
| primitive | 我们有哪些值 | `blue-500`、`space-4` | 只被 semantic 引用 |
| semantic | 这个值表达什么意图 | `color-accent`、`surface-raised` | semantic 与 component |
| component | 这个组件的哪个部位 | `button-primary-bg` | 只被对应组件引用 |

示例：

```css
/* primitive：词汇表，无用途判断 */
:root {
  --blue-500: #3b82f6;
  --gray-900: #111827;
  --space-4: 1rem;
}

/* semantic：用途语义，吸收主题分叉点 */
:root {
  --color-accent: var(--blue-500);
  --color-text-primary: var(--gray-900);
  --color-surface-base: white;
  --color-border-subtle: var(--gray-200);
}

/* component：组件契约，引用 semantic */
:root {
  --button-primary-bg: var(--color-accent);
  --card-padding: var(--space-4);
}
```

- 命名决策树（判断一个值进哪层）：
  1. 它表达跨组件的设计意图吗（accent、danger、surface）？→ semantic。
  2. 它只是"这个色板上有这个色"吗？→ primitive，且组件不得直接引用。
  3. 它是组件内部结构的一部分吗？→ component token，引用 semantic。
  4. 拿不准时进 semantic——错误的语义化可以在分叉出现时拆分，缺失的语义化要在几十个组件里考古。
- primitive 色板的生成本身是一门工程（色阶的均匀性、accessibility 分布），但它与设计意图无关——色板换一套，semantic 层不应该需要任何结构性改动。如果你的 semantic 层依赖色板的具体档数（"accent 必须是 500 那档"的硬编码注释），说明分层已经泄漏。
- 主题工程纪律：多主题/白标项目中，凡是"主题之间可能不同"的值必须语义化。硬编码 primitive 的腐蚀路径是渐进的：第一个绕过的组件没有即时代价，第十个时换肤成本已经超过重构成本——lint 规则（禁止组件 CSS 中出现 primitive token 名与裸色值）是唯一能挡住腐蚀的机制，靠 code review 挡不住。
- 暗色模式的 surface 阶梯本身就是 semantic 层的典型分叉场景，具体推导见 dark-mode-system-engineering.prompt.md。

## 常见失败模式

- **色值即语义**：`blue-500` 直接当 accent 用遍全站。后果：品牌换色变成全局文本替换加人工甄别，"这个 blue-500 是 accent 还是凑巧用了蓝色"无法回答。
- **语义层沦为重命名**：`color-primary: var(--blue-500)` 一对一镜像整套色板。后果：层是有了，分叉能力为零——语义层只承诺"它永远是 blue-500"，换肤仍需动每个引用点。检验方法：随机抽一个语义 token，问"它明天可能变成什么别的值"，答不上来就是假语义。
- **组件 token 爆炸**：每个组件每个部位都建 token，上千个 component token 无人维护。后果：token 表比组件代码还难读；token 数量失控的标志是新增组件时创建 token 变成机械动作而非设计决策。收敛手段：component 层只为主题确实需要重接线的部位建 token。
- **预防性第四层**：`--color-accent → --color-brand → --blue-500` 无实际需求支撑。后果：调试一个颜色要跳三次定义，分叉从未发生。
- **裸值逃生舱**：组件内直接写 `box-shadow: 0 2px 8px rgb(0 0 0 / 0.15)`。后果：阴影系统（参见 elevation-shadow-system.prompt.md）无法全局收敛，每个裸值都是系统语言的一个方言。

## 验证要求

- **换肤演练**：选一个真实的备选主题（暗色或假想客户白标），只准修改 token 值文件，不准打开任何组件源码，完成主题切换。任何被迫打开组件的时刻，记录为一次分层泄漏并修复。这是整个架构的终极验收，不可省略。
- **命名可猜性测试**：找一位不熟悉该系统的工程师，给十个 semantic token 名，让其猜用途；猜对率低于八成说明命名在编码实现而非意图。
- **引用方向 lint**：静态检查证明 primitive token 不出现在组件样式中、引用图无环、无反向。
- **分叉审计**：随机抽五个 semantic token，逐一回答"它在什么场景下会与其他同值 token 分叉"；答不上来的标记为假语义，降级或合并。
- **腐蚀率统计**：统计组件代码中裸色值与裸像素字面量的数量，目标为零；非零时每个都应有明确的组件私有理据。
