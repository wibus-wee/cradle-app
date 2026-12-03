---
title: Active Navigation Item
description: "你正在实现侧边栏或导航列表的 active state。"
keywords:
  - navigation active state
  - sidebar selection
  - indicator bar
  - current page highlight
---
你正在实现侧边栏或导航列表的 active state。不要只用低对比背景或只改变 font weight——active state 的使命是让用户在一瞥之间回答"我在哪"，这是导航系统的方位感核心，不是装饰层级。

## 理论根基

Gestalt 知觉组织原则与冗余编码（redundant coding）理论是这里的依据：单一弱信号在噪声环境下极易丢失，而多个独立维度的冗余编码能在任一维度被削弱时保持识别。导航 active state 的工作环境恰恰充满噪声：不同显示器对比度、环境光、视力差异、灰度模式、用户只用余光扫视。依赖单一维度——尤其依赖 font-weight 这种低带宽维度——等于把方位感寄托在最脆弱的通道上。同时，active 是空间记忆系统的一部分：状态变化引起任何几何位移，都在破坏用户依赖的位置恒定性（参见 spatial-constancy.prompt.md）。

indicator 的设计还有一个格式塔层面的微妙处：它必须同时满足"与 item 连通"和"与容器边界分离"两个条件——连通性（uniform connectedness）是知觉分组最强的线索，indicator 贴住 item 文本块时被读作 item 的一部分；而一旦贴住容器边缘，它又会被读作容器结构。这条双重约束决定了 indicator 的 inset 几何不是美学选择而是归属判断工程。

## 核心原则

1. active state 必须有冗余视觉编码：背景、字重/颜色、独立 indicator 至少组合使用，而不能只依赖一种弱信号。两个维度是下限，不是推荐值。
2. 对比度必须足以让低视力用户识别；不要依赖几乎不可察觉的 font-weight 变化。100→500 的字重跳变在多数字体渲染下形同无物；且字重变化若引起字形宽度变化，还会触发布局位移，同时违反几何稳定性。
3. 如果使用侧边 indicator bar，要考虑环境边界：
   - 放在外侧可能被屏幕/bezel 或容器边缘吞掉；
   - 放在内侧可能与 scrollbar、内容或分割线竞争。
4. indicator 两侧都需要 breathing room，让它被感知为"属于 item 的状态"，而不是容器边框或 scrollbar。贴边放置的 bar 在知觉上会被归并为容器结构的一部分，而不是 item 的状态——Gestalt 的邻近性与连通性原则决定了归属判断。
5. active item 的几何位置不能因为状态变化而移动文本或图标；状态变化不得破坏空间记忆。加字重导致换行、加 padding 导致图标移位，都是不允许的副作用。
6. hover、active、focus-visible、selected 必须是可区分但协调的状态，不要互相覆盖。用户在键盘 focus 移入 active item 时、hover 停在 active item 上时，都必须还能读出"这是当前位置"。状态的叠加关系要有明确的优先级设计，而不是 CSS 层叠的偶然结果。

为什么"半秒内可定位"是合理标准：导航的方位感服务于任务的间隙——用户在主内容区工作后余光扫过 sidebar，瞳孔尚未完成精细注视时就要回答"我在哪"。这个场景排除了所有需要精细对比分辨的编码（细字重差、低明度差），只留下形状、位置和强明度对比三个通道。冗余编码本质上是同时在三个通道上广播同一信息。

一个相关的判断：active 与 selected 是不是一回事。导航场景里 active 表示"当前位置"（你在这个页面），selected 表示"用户的选择状态"（常见于多选列表）；混用两套语义的用户无法预测点击后果。若同一列表两种语义并存，编码必须正交——不能共用同一个视觉维度。

## 实现要点

- 典型组合：行背景（低对比但明确的色块）+ 字色强化 + 2–4px 侧边 indicator，三者至少取二；字重变化可作加分项但不计入冗余编码的底数。
- indicator 几何：宽度 2–4px，长度跟随行高或略短，与容器边缘保留间距；圆角端头比直角端头更容易被读作独立元素而非边框。
- 状态叠加优先级：focus-visible 的 ring 必须独立于背景编码存在，active 背景不得吞掉 hover 反馈。
- 宽度不变的加粗技巧：若用字重作编码之一，须预防字形宽度变化引起位移——可为最宽状态预留空间或用等宽手段模拟；更稳妥的选择是干脆不把字重计入编码。

## 常见失败模式

- 弱字重单打独斗：active 只靠 font-weight 500 与 400 之差。后果：低对比环境、部分字重渲染差的字体下完全不可辨；且宽度变化引起同行图标抖动。
- indicator 贴边消失：bar 放在 sidebar 最外缘 zero inset。后果：窄窗口或 bezel 视觉裁切后 indicator 被吞，active 信号归零。
- indicator 归并错误：bar 紧贴容器边框或 scrollbar。后果：用户把它读成结构性装饰（"这里有个分割线"），而不是 item 状态——信号存在但语义丢失。
- 状态互相覆盖：hover 背景与 active 背景同色，focus ring 裁掉 indicator。后果：交互最频繁的时刻恰恰是状态最不可读的时刻。
- active 位移：active 项因加粗或加 padding 而移动文本。后果：用户在 sidebar 上建立的空间记忆每次导航都被微调，肌肉记忆失效。

- 截断破坏编码：长文本截断时 indicator 或背景被压缩裁切。后果：恰恰在信息密度最高、最需要方位感的场景里信号失效。
- 字重位移：active 加粗导致文本折行或图标右移。后果：导航列表本身的空间记忆被破坏——用户点击后列表重排，下一项的位置变了（连锁违反 spatial-constancy.prompt.md 的原则 5）。

- 灰度测试遗漏：仅在默认主题验证。后果：暗色主题或高对比模式下背景编码对比度反转或消失，active 不可辨——状态编码必须在每个主题变体下独立验证。

## 验证要求

- 灰度/低对比环境（或模拟低视力）：active item 仍可识别。
- 窄 sidebar、出现 scrollbar 时：indicator 不与 scrollbar 竞争、不被裁切。
- RTL：indicator 镜像到正确一侧，breathing room 关系不变。
- 键盘 focus：focus-visible 与 active 叠加时可读，且 focus 移动过程中 active 信号持续存在。
- 长文本截断时：active 编码不被省略号或截断布局破坏。
- 状态矩阵走查：hover、active、focus-visible、selected 两两叠加共六种组合，每一种都能读出"当前位置"。
- 一瞥测试：截屏缩小到 50% 或眯眼观看，active item 须在半秒内可定位——这是“方位感”的直接度量。
