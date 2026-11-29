---
title: HOLO Card Material
description: "你正在实现一张\"全息闪卡\"（holo card）：卡面随指针移动呈现彩虹般的虹彩流动与镜面高光，语言来自实体收藏卡（宝可梦闪卡、球星卡）与游戏 UI。"
keywords:
  - holo card
  - iridescent foil
  - rainbow gradient
  - pointer tracking
  - specular highlight
  - holographic
---
你正在实现一张"全息闪卡"（holo card）：卡面随指针移动呈现彩虹般的虹彩流动与镜面高光，语言来自实体收藏卡（宝可梦闪卡、球星卡）与游戏 UI。这不是装饰渐变，而是一套材质渲染配方——可信度取决于你是否遵守真实箔面（foil）的光学行为。

## 理论根基

实体闪卡的虹彩来自**薄膜干涉与衍射光栅**：箔面微结构让反射光的颜色随观察角变化——角度决定色相，而不是位置决定色相。第二个签名是**镜面高光（specular highlight）**：一束随视角游走的带状亮区，位置服从反射定律——视线与光源的角平分线落在表面法线方向上时最亮。翻译到屏幕上：指针位置就是"观察角"，卡片的 rotateX/rotateY 是"表面法线"，虹彩相位与高光位置都必须是这两个量的函数，三者同步运动。任何不同步（虹彩乱闪但高光不动，或反之）都会让材质退化成贴图。

第三个常被忽视的签名：实体闪卡的图案层在 foil **之上**仍有印刷，彩虹只从未被油墨覆盖的窗口区透出，因此虹彩从不均匀覆盖整卡。

## 核心原则

1. 一个输入源：指针坐标（或设备陀螺仪）是唯一的驱动变量，rotate、高光位置、虹彩相位全部由它推导，禁止任何独立动画。
2. 虹彩色相是角度的函数：同一帧上全卡虹彩相位连续变化，不得随机抖动。
3. 高光是窄带而非全屏泛白：实体卡的 glare 是一条随角度游走的亮带，宽度通常不超过卡面短边的 15%。
4. 虹彩层永远以 `mix-blend-mode` 叠加在图案层之上，且透明度受控——foil 是反射不是发光，过亮就成 LED 屏。
5. 无指针输入时（触摸设备、键盘用户）卡片静止于中性角度，不自动循环播放虹彩动画；自动播放把收藏品变成广告牌。
6. 尊重 `prefers-reduced-motion`：关闭视差旋转，保留静态材质。

## 实现配方

层结构（自下而上）：

```
L1 卡面图案层      —— 插画/文字，正常渲染
L2 虹彩层（rainbow foil） —— 锥形渐变，blend 叠加
L3 高光层（glare） —— 径向渐变亮斑/亮带
L4 交互层          —— 透明，捕获 pointermove
```

JS 每帧从 pointer 位置推导（px、py 为卡片内归一化坐标 -1..1）：

```
rotateY = px * 12deg      /* 倾斜上限 10–15deg，再大像翻书 */
rotateX = -py * 12deg
glareX  = 50% + px * 50%
glareY  = 50% + py * 50%
hueShift = (px + py) * 180deg   /* 观察角驱动色相 */
```

```css
.card {
  transform: perspective(800px) rotateX(var(--rx)) rotateY(var(--ry));
  transition: transform .1s linear; /* 短平滑，不能长——长了像果冻 */
}

.foil {
  position: absolute; inset: 0;
  background: conic-gradient(
    from calc(var(--angle) + var(--hue)),
    #ff8, #8ff, #f8f, #ff8
  );
  mix-blend-mode: color-dodge;  /* 或 overlay；dodge 更接近箔面反射 */
  opacity: .35;                  /* 0.25–0.45 区间，超出即发光 */
  filter: brightness(.8);
  pointer-events: none;
}

.glare {
  position: absolute; inset: 0;
  background: radial-gradient(
    circle at var(--gx) var(--gy),
    rgb(255 255 255 / .55),
    transparent 35%
  );
  mix-blend-mode: overlay;
  pointer-events: none;
}
```

进阶（更接近实卡）：虹彩层不覆盖整卡，用图案层的 alpha 做 mask，让彩虹只从"未印刷窗口"透出：

```css
.foil {
  mask-image: var(--artwork-alpha); /* 与插画共享 alpha 通道 */
  mask-mode: luminance;
}
```

## 常见失败模式

- **虹彩自动循环**：`@keyframes` 让色相自顾自旋转，指针移动反而只是微弱的干扰——材质变成视频壁纸，收藏价值感消失。
- **高光与倾斜脱节**：卡片转了但亮斑不动，等效于光源跟着眼睛走，物理上不成立；人眼立刻读出"贴图"。
- **color-dodge 糊字**：虹彩层叠在文字上方且无 mask，小字号文字可读性崩溃。文字层要么在 foil 之上，要么 foil 避开文字区。
- **transform 无 perspective**：rotateX/rotateY 在没有透视的环境下变成斜切压缩，像纸被挤压而非翻转。
- **过度透明**：foil opacity 上 0.7，卡面图案被彩虹淹没——实体闪卡先是一张卡，然后才是闪的。

## 验证要求

- pointer 匀速从左到右划过：高光带同步平移且方向符合反射直觉（指针到右，高光偏右）；色相连续滚动，无跳变、无倒放。
- pointer 静止：所有效果静止——没有任何层在自转或呼吸。
- pointer 快速移出卡片：旋转在 200–400ms 内回弹到中性位，回弹曲线无 overshoot 震荡超过一次。
- 触摸设备无 pointermove 时：卡片呈现中性角度的静态材质，不出现冻结在极端倾斜角的状态。
- `prefers-reduced-motion: reduce` 下：rotate 归零，虹彩与高光可为静态或移除。
- 文字可读性：foil 最强相位下，卡面 12px 以上文字仍清晰可辨。
