---
title: Easing Motion Tokens
description: "你正在为一个产品建立或整顿动效体系。"
keywords:
  - easing curves
  - motion tokens
  - animation duration
  - cubic bezier
  - design tokens for motion
---
你正在为一个产品建立或整顿动效体系。不要让每个开发临场挑一条 `ease` 或随手写 cubic-bezier；你的任务是把曲线和时长语义化为 motion tokens：每个 token 回答"这个运动在说什么"，而不是"这个运动看起来顺眼"。

## 理论根基

动画十二原则中，slow in and slow out（缓入缓出）源于对物理世界的观察：有质量的物体不会瞬时启停。界面元素没有质量，但用户的视觉系统按物理经验解读运动——加速感传达"离开"，减速感传达"到达"，匀速传达"机械/无生命"。这意味着曲线不是审美偏好，是语义载体：用错曲线等于说错话。Material Design 的 motion 体系（emphasized/standard/decelerate/accelerate 四族曲线）是目前最完整的工业化实践：它把"元素进入屏幕"和"元素离开屏幕"规定为不对称的两条曲线，因为进入是到达、退出是离开，方向相反语义相反。

## 核心原则：语义化四族

1. 进入/到达（entering）：减速曲线，先快后慢，cubic-bezier 近似 `(0.05, 0.7, 0.1, 1)`（Material decelerate 族）。语义："它来了，落定了"。用于新元素出现、面板展开、页面转入。
2. 退出/离开（exiting）：加速曲线，先慢后快或全程加速，cubic-bezier 近似 `(0.3, 0, 0.8, 0.15)`（Material accelerate 族）。语义："它走了，不回头"。用于关闭、移除、页面转出。退出曲线必须比进入更短或同等时长——用户对"离开"的耐心远低于"到来"。
3. 强调/在场内移动（movement within screen）：对称性强调曲线，cubic-bezier 近似 `(0.2, 0, 0, 1)`（Material emphasized / standard 族），首尾都缓但中段快。语义："同一个东西挪了位置"。用于 shared element、重排、拖拽落点吸附。
4. 反馈/瞬时确认（feedback）：极短的轻微减速或无缓动，100ms 上下。语义："收到你的操作了"。用于 press 态、toggle、ripple 起始。反馈动画的职责是快，任何拖尾都是噪声。
5. 禁止裸用 CSS 关键字 `ease` 作为正式 token：`ease`（`cubic-bezier(0.25, 0.1, 0.25, 1)`）缓出段太弱，到达时"飘停"，语义含糊。`linear` 只允许用于进度类、循环类、与物理量严格成比例的动画。

## 时长分档（作为 token 一并下发）

- micro（50–150ms）：press feedback、hover 状态、opacity 微变。
- small（150–250ms）：单组件内的状态切换（展开箭头、菜单弹出）。
- medium（250–400ms）：跨空间运动（shared element、面板滑入、模态进入）。
- large（400–600ms）：仅用于页面级转场或需要仪式感的首秀；日常交互禁止使用。
- 距离修正：同一位移动画，移动距离越大时长取档内大值；距离小于约 32px 的位移用下一档。

## 实现配方

```css
:root {
  /* 曲线族 */
  --ease-enter: cubic-bezier(0.05, 0.7, 0.1, 1);
  --ease-exit: cubic-bezier(0.3, 0, 0.8, 0.15);
  --ease-move: cubic-bezier(0.2, 0, 0, 1);
  --ease-feedback: cubic-bezier(0.2, 0, 0, 1);

  /* 时长档 */
  --dur-micro: 100ms;
  --dur-small: 200ms;
  --dur-medium: 300ms;
  --dur-large: 500ms;
}

.panel-enter {
  transition: transform var(--dur-medium) var(--ease-enter),
              opacity var(--dur-small) var(--ease-enter);
}
.panel-exit {
  transition: transform var(--dur-small) var(--ease-exit),
              opacity var(--dur-micro) var(--ease-exit);
}

@media (prefers-reduced-motion: reduce) {
  :root {
    --dur-micro: 0ms;
    --dur-small: 0ms;
    --dur-medium: 0ms;
    --dur-large: 0ms;
  }
  /* 时长归零不等于删除状态变化：用即时切换，必要时保留极短 fade 维持因果可读 */
}
```

- token 命名按语义（enter/exit/move/feedback），不按形状（ease-out-3）；开发者选择时应问"这个运动在说什么"，而不是"哪个好看"。
- 弹性/过冲（overshoot / spring）：只允许出现在强调"被释放、被吸附"的物理隐喻场景（拖拽松手吸附、下拉刷新回弹），不允许用于常规进入退出——过冲会让到达变得不笃定。spring 参数优于时长+bezier：用 stiffness/damping 描述，并设 rest displacement 上限避免长尾。

## 常见失败模式

- 全局一条 ease-in-out：所有运动语义相同。后果：进入像离开、离开像徘徊，用户潜意识感到界面"肉"、"犹豫"。
- 退出比进入慢：关闭动画拖长。后果：用户重复点击关闭按钮，引发重复提交或状态错乱。
- 用 ease-in（加速）做进入：元素到达时还在加速，末端被动画裁剪成"瞬停"。后果：视觉上像撞到墙，或者根本没看到到达过程。
- 时长不随距离调整：5px 的位移也播 300ms。后果：微小变化被过度演绎，界面显得神经质。
- overshoot 滥用：菜单、弹窗、提示全部弹一下。后果：仪式感通胀，所有运动都在喊"看我"，层级尽失。
- token 按形状命名并索引（easeOutQuart、duration2）：开发者开始按个人口味挑选。后果：体系形同虚设，产品内运动语言分裂。

## 验证要求

- 抽查任意进入/退出对：退出时长大于进入即判失败。
- DevTools 动画面板逐帧检查曲线：进入的末段速度趋近于 0；退出的初段速度为 0、末段最大。
- 同一对象 open/close 连续操作：两条曲线拼接处无速度跳变感。
- reduced motion：时长归零后状态变化仍即时、可读，无半透明残影滞留。
- 审查 token 消费：代码库中不允许出现绕开 token 的裸 cubic-bezier（极少数例外须注释说明物理理由）。
