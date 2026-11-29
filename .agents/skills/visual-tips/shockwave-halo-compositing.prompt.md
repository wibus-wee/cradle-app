---
title: Shockwave Halo Compositing
description: "你正在实现一个\"冲击波光晕\"效果：从某个事件中心扩散出一圈环形波前，沿途扭曲背景、带出色散边缘，常见于点击反馈、音浪可视化、转场冲击。"
keywords:
  - shockwave ripple
  - halo effect
  - click feedback wave
  - refraction ring
  - chromatic edge
---
你正在实现一个"冲击波光晕"效果：从某个事件中心扩散出一圈环形波前，沿途扭曲背景、带出色散边缘，常见于点击反馈、音浪可视化、转场冲击。这是 motion graphics 的合成配方——可信度取决于波的传播是否符合物理直觉，以及折射是否模拟了"波前是密度变化"这一事实。

## 理论根基

真实冲击波（sonic boom、水波纹、爆炸激波）的视觉签名有三层：

1. **波前是折射界面**：冲击波本质是介质密度突变，密度梯度偏折光线——热浪上方的空气抖动、水面波纹扭曲倒影，都是折射而非发光。屏幕上的冲击波若只有一圈亮环而没有背景扭曲，物理上是空的。
2. **色散伴随折射**：密度梯度对短波光偏折更强，波前后缘出现蓝/红分离的细边。它极窄（1–3px），只在波前曲率最大处明显。
3. **振幅衰减与频散**：波向外传播能量摊薄，环带宽度随半径增加、强度随半径衰减；水波还因频散（不同波速）拖出尾随涟漪。衰减曲线决定"冲击"的质感：指数衰减是能量波，线性衰减是机械脉冲。

可操作翻译：冲击波 = 一个随时间扩张的环形 mask，驱动三个合成层——背景扭曲层（refraction）、色散边缘层、发光层，三者的半径严格同步，强度共享同一条衰减曲线。

## 核心原则

1. 所有层的半径由同一个时钟驱动：半径 r(t) 唯一，禁止各层独立计时造成相位漂移。
2. 折射扭曲必须存在，即使微弱：纯发光环不是冲击波，是 UI 装饰圈。
3. 扭曲方向沿径向：像素位移指向/背向波心，切向扭曲读起来是旋转不是冲击。
4. 衰减必须单调且不可逆：波只扩散收缩生命周期一次，不允许回弹循环（除非明确做涟漪多重反射，那是另一套配方）。
5. 色散宽度被严格限制在波前边缘；超过 4px 就成了 RGB 故障艺术。
6. 生命周期 400–900ms：再快人眼无法追踪传播，再慢失去"冲击"的瞬时性。

## 实现配方

最可行的 Web 实现是伪折射：不真正采样背景，而是复制背景/内容层，施加径向位移变换后用环形 mask 裁剪。

```html
<div class="shockwave">
  <div class="refract"></div>  <!-- 背景副本，径向偏移 -->
  <div class="dispersion"></div> <!-- 色散细边 -->
  <div class="glow"></div>     <!-- 发光环 -->
</div>
```

```css
.shockwave {
  --r: 0px;        /* 当前半径，JS 每帧写入 */
  --width: calc(12px + var(--r) * 0.06);  /* 环带随半径增宽 */
  position: absolute; inset: 0;
  pointer-events: none;
}

/* 环形 mask 是整套效果的核心工具 */
.ring-mask {
  mask: radial-gradient(circle at var(--cx) var(--cy),
    transparent calc(var(--r) - var(--width)),
    black calc(var(--r) - var(--width) / 2),
    transparent var(--r));
}

.refract {
  /* 内容为背景的缩放副本：scale 制造径向位移的廉价近似 */
  transform: scale(1.03);
  opacity: .5;
  mask: radial-gradient(circle at var(--cx) var(--cy),
    transparent calc(var(--r) - var(--width)),
    black calc(var(--r) - var(--width) / 2),
    transparent var(--r));
}

.glow {
  border-radius: 50%;
  box-shadow: 0 0 24px rgb(255 255 255 / .4);
  width: calc(var(--r) * 2); height: calc(var(--r) * 2);
  opacity: calc(1 - var(--r) / var(--rmax));  /* 共享衰减 */
}
```

驱动（r(t) 用缓出曲线模拟减速扩散）：

```
t'     = t / duration          /* 0..1 */
r(t)   = rmax * easeOutCubic(t')   /* 初速快、尾速慢：能量在摊薄 */
alpha  = (1 - t')²             /* 指数感衰减，优于线性 */
disp   = 2px * (1 - t')        /* 色散只在早期强 */
```

高性能版本：用 WebGL fragment shader，采样背景纹理时按 `normalize(uv - center) * falloff(dist - r)` 偏移 UV，这是真折射；CSS 版本是近似，接受它但知道差异。

## 常见失败模式

- **只有光没有折射**：一圈发光环扫过，背景纹丝不动——读作"雷达扫描"或"加载动画"，不读作冲击。
- **各层相位漂移**：glow 用 CSS animation、refract 用 JS 时钟，几十毫秒后两环分离，一个波变成两个波。
- **匀速扩散**：线性 r(t) 违反能量扩散直觉；冲击波必须减速。反过来 easeIn（加速）读起来像内爆。
- **不衰减的环宽**：环带宽度恒定，到大半径时视觉上变成细线消失；或 alpha 不衰减，波撞出屏幕边缘还满亮度，像穿帮。
- **回弹循环**：动画 iteration infinite，冲击波变成呼吸灯——冲击的语义是"发生了一次事件"。
- **触发点错位**：波心固定在元素中心而点击发生在角落，因果断裂；`--cx/--cy` 必须取自事件坐标。

## 验证要求

- 逐帧检查一次触发：任一帧上三个层的环半径一致（容差 1px），扭曲方向严格径向。
- 录制慢放：r(t) 曲线初速明显快于尾速；alpha 单调下降，全程无回升。
- 多次快速连击：每次触发产生独立的波实例，互不取消；或明确设计为重置，则重置瞬间旧波消失不产生视觉跳跃的混合态。
- 波心验证：在元素边缘、角落点击，波心精确落在指针位置，而不是元素几何中心。
- 性能：触发期间不掉帧；若折射层造成重绘压力，降级顺序为：去掉 refract 层保 dispersion/glow → 缩小受影响区域。
- 总时长在 400–900ms 内，结束后 DOM 中无残留节点或不可见层继续参与合成。
