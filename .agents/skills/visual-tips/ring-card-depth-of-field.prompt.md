---
title: Ring Card Depth Of Field
description: "你正在实现一个\"环形卡片\"（ring card）效果：多张卡片围绕一个虚拟圆环排布、可旋转切换，中央卡片清晰、两侧卡片退入景深，常伴随玻璃质感与色散边缘。"
keywords:
  - ring card
  - circular carousel
  - depth of field
  - 3d rotation
  - blur depth
  - card orbit
---
你正在实现一个"环形卡片"（ring card）效果：多张卡片围绕一个虚拟圆环排布、可旋转切换，中央卡片清晰、两侧卡片退入景深，常伴随玻璃质感与色散边缘。这不是通用的布局模式，而是一套摄影与材质语言的配方——它的可信度取决于你是否像一台相机和一块真实玻璃那样行事。

## 理论根基

这套效果借用两个物理系统的视觉签名：

1. **摄影景深（depth of field）**：镜头只有单一焦平面，焦外物体不是"变透明"，而是按光圈形状弥散（bokeh）。弥散量与物距成单调关系——离焦平面越远越模糊。人眼据此推断纵深；模糊梯度一旦非单调（例如随机模糊值），纵深错觉立刻崩塌。
2. **玻璃色散（chromatic dispersion）**：透明介质的折射率随波长变化，白光穿过厚边缘时被拆成光谱，在物体边缘出现红/青色分离的色边。这是"玻璃感"最便宜的信号，但它只应出现在高对比边缘和折射剧烈处（边缘、倒角），不应铺满整个面。

可操作的翻译：把圆环建模为一台架在原点的相机看到的圆柱排布；每张卡片由旋转角度 θ 决定深度 z，z 再驱动模糊半径、亮度衰减、色散强度三组参数，全部单调、全部可推导，不允许手调单张卡片的例外值。

## 核心原则

1. 焦平面有且只有一个：当前激活卡片（θ = 0）模糊量为 0，其余卡片的模糊量是其 |θ| 的单调递增函数。
2. 模糊必须连续插值，不得用 class 切换造成跳变；旋转过程中每一帧都要从 θ 重新计算。
3. 色散是边缘现象：用边缘高光层或偏移的 RGB 副本实现，面积控制在卡片边缘 2–6px 范围内。
4. 景深处卡片同时变暗或降低对比（模拟曝光与 attention），但不降低饱和度到发灰——摄影里焦外不变灰，变灰是廉价的退隐。
5. 非激活卡片不得响应 hover；指针命中测试应只落在焦平面附近，否则纵深语义被交互否定。
6. 性能边界：毛玻璃与模糊滤镜在低端 GPU 上昂贵，模糊的卡片数量多时优先用离屏预渲染或降低 `backdrop-filter` 半径，而不是丢帧。

## 实现配方

以 5–7 张卡片为例，环形排布用 3D 变换而非绝对定位手排：

```css
.carousel {
  perspective: 1200px;          /* 相机焦距；越小透视越夸张 */
  transform-style: preserve-3d;
}

.card {
  /* i 为索引，active 为当前激活索引，n 为总数 */
  --angle: calc((var(--i) - var(--active)) * (360deg / var(--n)));
  --z: calc((1 - cos(var(--angle))) / 2);  /* 0 在焦平面，1 在最远 */

  transform:
    rotateY(var(--angle))
    translateZ(var(--radius));   /* 环半径，建议 1.2–1.6 倍卡片宽度 */
}
```

深度驱动的三组参数（需 JS 每帧写入，因 CSS `cos()` 可直接算但 filter 插值在 transform 动画中不跟随）：

```
blur      = 6px  * z        /* 焦外弥散上限 4–8px，再大就成雾 */
darken    = 0.25 * z        /* 用 brightness(1 - 0.25z) 而非 opacity */
dispersion = 4px  * z        /* 色散偏移量 */
```

色散的廉价实现：三层结构——底图为卡片内容，其上叠两个 `mix-blend-mode: screen` 的半透明色相副本，分别向相反方向偏移 dispersion 量，并用 mask 限定在边缘：

```css
.dispersion {
  position: absolute; inset: 0;
  border-radius: inherit;
  /* 只保留边缘 4px 的环带 mask */
  mask: linear-gradient(#000, #000) content-box,
        linear-gradient(#000, #000);
  mask-composite: exclude;
  padding: 4px;
}
.dispersion::before { /* 青偏移 */ transform: translateX(calc(var(--disp) * -1)); background: cyan; opacity: .35; mix-blend-mode: screen; }
.dispersion::after  { /* 红偏移 */ transform: translateX(var(--disp)); background: red; opacity: .35; mix-blend-mode: screen; }
```

玻璃基底：激活卡片可用 `backdrop-filter: blur(12px) saturate(1.4)` 配合 8–12% 白色填充；两侧卡片已有自身模糊，不再叠加 backdrop-filter（昂贵的滤镜套滤镜）。

## 常见失败模式

- **模糊跳变**：用 class `.blurred { filter: blur(6px) }` 切换，旋转中途卡片突然清晰/突然模糊——焦平面出现"瞬移"，纵深错觉崩塌。
- **全员毛玻璃**：所有卡片都带 `backdrop-filter`，每张独立模糊的代价叠加后移动端掉到 15fps 以下。
- **色散铺满**：把 RGB 分离应用到整个卡片面积，看起来像坏掉的 3D 电视而非玻璃；色散必须被边缘 mask 约束。
- **焦外可交互**：退到景深处的卡片仍响应点击，用户点击一张"看起来很远"的卡片却立即生效，空间模型自相矛盾。要么点击后先旋转对焦，要么屏蔽命中。
- **透明度代替景深**：用 `opacity` 让远处卡片淡出，结果是卡片变成幽灵而不是退远——焦外是弥散不是消失。

## 验证要求

- 逐帧录制旋转过程：任一中间帧上，模糊量随 |θ| 单调分布，无跳变、无两张卡片同时清晰。
- 暂停在激活态：焦平面卡片 blur 为 0，色散仅存在于边缘 2–6px 环带内。
- 慢速拖动（如有 drag 交互）：松手后吸附到最近焦平面，吸附动画不小于 300ms，避免机械感。
- 低端设备或 DevTools 4x CPU 降速下：旋转帧率不掉到 30fps 以下；若掉帧，按配方中降级顺序（减模糊半径 → 减卡片数 → 去 backdrop-filter）处理。
- 指针测试：hover 焦外卡片无任何样式变化，点击要么对焦要么无效。
