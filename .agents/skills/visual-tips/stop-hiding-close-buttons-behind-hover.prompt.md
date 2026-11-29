---
title: Stop Hiding Close Buttons Behind Hover
description: "你正在实现 tab close、列表删除、卡片 dismiss 或其他 destructive action。"
keywords:
  - close button visibility
  - destructive action
  - hover reveal
  - accidental click
  - tab close
---
你正在实现 tab close、列表删除、卡片 dismiss 或其他 destructive action。不要把 destructive action 默认藏在 hover 后面——这不是视觉简洁与功能密度的权衡问题，而是一个可证明的误操作机制。

## 理论根基

hover reveal 的核心危害是一个时序陷阱：按钮出现在 pointer 当前位置附近；用户可能只是移动经过，却在按钮刚出现几百毫秒内点击，造成误删/误关闭。用运动控制的术语说，用户的点击决策基于的是按钮出现之前的视觉场景——Fitts's Law 式的瞄准已经完成，目标却在最后一刻被替换成了 destructive action。界面在瞄准完成后更换目标，等于在扣扳机后移动靶子。这类误操作的恶性之处在于不可撤销性与不可预期性叠加：用户没有任何机会建立"这里会出现什么"的预测模型，因为按钮的出现本身依赖他未察觉的 hover 状态。

空间恒定性是第二重依据（参见 spatial-constancy.prompt.md）：位置稳定的控件允许肌肉记忆，hover 闪现的控件则永远处于"可能存在也可能不存在"的量子态，用户每次操作前都必须先验证场景。

先做一个语义区分：不是所有"hover 才出现的按钮"都违反这条红线。违规的是 destructive action 的存在性依赖 hover；而"始终存在、hover 时增强对比"的渐进强调是合法的视觉层级手段。判断方法很简单：pointer 不在元素上时，用户能否指出这个操作在哪里？能，则合规；不能，则违规。

## 核心原则

1. destructive action 必须始终可见，或始终有稳定、可预期的位置。"稳定"的含义：位置不依赖 hover 状态，用户可以在不看的情况下凭记忆命中。
2. 给 label/主点击区域足够 `min-width`，让"选择对象"的命中区域明显大于"删除对象"的命中区域。主操作与 destructive 操作的命中面积比例是风险设计的一部分——高频低险操作占大面积，低频高险操作占小面积但仍在可达范围内。
3. 主操作和 destructive 操作必须有清晰分离的 hit target；不要用视觉间距替代实际 hit area。视觉上有空隙但 hit area 重叠或相邻零间隙，等于没有分离——padding 是 hit target 的一部分， gap 不是。
4. hover reveal 只适合不会直接造成破坏的入口，例如打开 menu；真正 Delete/Rename/Duplicate 应在 menu 内再次明确选择。menu 的价值不只是收纳，而是插入一次显式确认的认知步骤——hover 打开的 menu 没有破坏性，menu 内的选择是用户的明确意图。
5. hover 出现/消失不能改变相邻元素位置，除非布局变化本身是稳定且可预测的。按钮闪现挤压相邻内容，会把误操作风险扩散到相邻对象。
6. keyboard focus 下可见性规则必须与 hover 等价，不能只服务鼠标用户。键盘用户没有 hover，focus 触发的 reveal 若不存在，他们面前的操作根本不存在。

## 常见失败模式

- 路过误触：pointer 横穿列表去点击其他区域，途经行尾 reveal 出的删除按钮恰好落在后续点击路径上。后果：用户没看清删了什么，恢复成本高或不可恢复。
- 闪现挤压：hover 时按钮出现把 label 截断或把相邻行推位。后果：视觉噪声之外，第二次 hover 的布局与第一次不同，位置记忆无法建立。
- hit area 欺骗：图标按钮视觉 16px、hit area 也只有 16px，紧贴主区域。后果：点击主区域边缘落入删除区，选择变成删除。
- 键盘黑洞：键盘 focus 到行上时删除按钮不 reveal，Tab 序列里也找不到。后果：键盘用户无法完成 destructive 操作，或反过来——按钮只在 hover 存在，focus 直接跳进一个看不见的目标。

同样的时序陷阱也解释了一个常见的观察：hover reveal 在操作系统原生 UI 中很少用于 destructive action，而多见于 reveal 后不直接执行的操作（如打开 menu）。这不是巧合或保守，而是机制差异——menu 的出现改变的是选项的可见性，不直接改变对象的状态；用户仍需一次额外的、基于新场景的瞄准与决策，时序陷阱被这次显式决策吸收了。

还有一个常被忽视的维度：hover 是桌面鼠标独有的通道。触屏没有 hover（或只有第一次 tap 模拟的伪 hover），键盘没有 hover，屏幕放大工具的用户在缩放的视口里也难以利用"扫过即现"的信号。把 destructive action 的可见性绑定在 hover 上，等于把可达性绑定在单一输入通道上——其余通道的用户面对的是一个操作根本不存在的界面。

## 密度问题的正面回答

"始终可见"常被反驳为"太密太吵"。正确的解法不是藏，而是降级视觉权重而非删除可见性：低对比但常驻的图标按钮、缩短的 label 截断、或收纳进常驻的 overflow menu——三种手段都保持了位置的可预测性。视觉安静的目标与空间稳定的目标并不冲突；冲突的是"用存在性做视觉权重"这一错误手段：元素要么在要么不在，用户无法对时而存在的对象建立任何记忆。

- 追焦闪现：pointer 快速掠过列表，每行按钮逐个出现又消失。后果：整片区域成为视觉噪声源，用户对"何时何地会有按钮"完全无法预测；更隐蔽的代价是反复 layout/style 计算的性能开销。
- 等价性双标：鼠标用户可见、键盘/触屏用户无路径（或反过来，focus 时按钮出现挤动布局）。后果：同一产品对不同输入通道的用户呈现不同的功能集。

## 实现要点

- hit target 几何：action 按钮视觉 16–20px 时，hit area 至少 24–32px（由 padding 撑出），与主区域之间保留 4px 以上真实间隙；用 DevTools 的 hit area 检查而非目测。
- overflow menu 模式：常驻的 `···` 按钮比 hover reveal 的删除键更优——位置恒定、视觉权重低、且 menu 内天然具备二次确认结构。
- 若设计坚持 hover 增强（已可见按钮在 hover 时加深对比），这种"增强式 reveal"不改变存在性，是允许的——红线只针对存在性的闪现。

## 验证要求

- pointer 从相邻元素移动到目标元素并立即点击，不会误触 destructive action。
- 连续扫过多个项目时，不出现"按钮追着 cursor 出现"的不稳定区域。
- focus-visible、touch、小屏幕下都有等价可达路径。
- hit target 实测：用 DevTools 检查主操作与 destructive 操作的实际命中盒，确认零重叠且有实际间隙。
- 误触恢复成本走查：即便误触发生，是否至少存在 undo/recovery 路径；没有恢复路径的 destructive action 对可见性的要求再升一档。
- touch 设备无 hover：确认 destructive 路径不依赖 hover 存在（例如通过 menu 或始终可见）。
