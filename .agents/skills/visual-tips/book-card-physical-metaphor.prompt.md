---
title: Book Card Physical Metaphor
description: "你正在实现一个\"书本卡片\"（book card）效果：卡片在 hover 或激活时像一本实体书被拿起、倾斜、翻开，书脊、书页侧面、封面光泽随之显现。"
keywords:
  - book card
  - 3d hover
  - spine
  - page edges
  - cover gloss
  - physical metaphor
  - transform perspective
---
你正在实现一个"书本卡片"（book card）效果：卡片在 hover 或激活时像一本实体书被拿起、倾斜、翻开，书脊、书页侧面、封面光泽随之显现。这是一套物理隐喻配方——用户之所以"读懂"它，是因为层结构、光影和运动都服从实体书的几何约束，任何一层违反，隐喻立刻退化成普通 hover 放大。

## 理论根基

实体书有三个人人熟知却很少被正确建模的形式特征：

1. **书是有厚度的层叠体**：封面（cover）、书脊（spine）、书页侧边的纸页块（page block）是三个不同材质、不同受光面的几何体。书脊窄而圆或方，纸页块有细密的层理纹理（数百张纸的边缘叠成的条纹），封面是平面印刷。厚度通常在书宽的 3–8%。
2. **光源一致性**：一本书只有一个受光逻辑。封面亮起时，书脊和页块按各自法线方向接收同一光源的不同分量——翻起时封面变亮（转向光源），页块作为侧面应同时显现且偏暗。多层各自随机打光是廉价的贴纸感来源。
3. **铰接运动**：书只绕书脊一条轴翻起。绕中心旋转的是相框，绕任意轴乱翻的是纸板；书脊是约束，约束产生可信度。

## 核心原则

1. 层结构至少三层：封面、书脊、页块侧面，各自独立的材质表现，不得用一张阴影图糊弄。
2. 旋转轴固定在书脊一侧（通常左侧，RTL 书籍右侧），`transform-origin` 不得居中。
3. 所有面的明暗由同一个虚拟光源推导：封面法线转向光源时变亮，页块（法线朝向翻起方向的侧面）同时从阴影中显现。
4. 厚度要真实：3–8% 书宽。过厚像砖，过薄像纸片的隐喻破产。
5. hover 只是"拿起"，不是"翻开"：倾角 10–25deg 是拿起来端详；要做翻开需额外的封面独立旋转层，两者不可混为一谈。
6. 隐喻服务于内容层级：封面承载标题与视觉，书脊可承载极简标题（实体书书脊印字是真实惯例），页块不承载任何信息。

## 实现配方

层结构（3D 空间内的组装）：

```html
<div class="book">
  <div class="pages"></div>   <!-- 页块侧面：右侧面 -->
  <div class="spine"></div>   <!-- 书脊：左侧面 -->
  <div class="cover">…</div>  <!-- 封面：正面，含内容 -->
</div>
```

```css
.book {
  --w: 200px;
  --thickness: calc(var(--w) * 0.05);  /* 5% 厚度 */
  transform-style: preserve-3d;
  transition: transform .45s cubic-bezier(.2, .8, .3, 1);
}

.book:hover {
  /* 绕书脊方向的轴拿起：主体是 rotateY，辅以轻微 rotateX 模拟视线俯视 */
  transform: rotateY(-18deg) rotateX(4deg);
}

.cover {
  position: absolute; inset: 0;
  transform: translateZ(var(--thickness));
}

.pages {
  /* 右侧页块：宽 = 厚度，旋转 90° 立在侧面 */
  position: absolute;
  width: var(--thickness);
  inset-block: 2px;      /* 实体书页块比封面略小，这是真实细节 */
  right: 0;
  transform: rotateY(90deg) translateZ(calc(var(--w) - var(--thickness) / 2));
  transform-origin: center;
  background: repeating-linear-gradient(
    to right,
    #f5f2ea 0 1px,     /* 纸页层理：细密条纹是页块的唯一可信纹理 */
    #e8e4d8 1px 2px
  );
}

.spine {
  position: absolute;
  width: calc(var(--thickness) * 2);
  inset-block: 0;
  left: 0;
  transform: rotateY(-90deg) translateZ(calc(var(--thickness)));
  background: linear-gradient(/* 书脊通常是封面色的深色延续 */);
}
```

光照一致性：用一个 `--light` 变量集中控制，hover 时封面变亮、页块保持暗部、投影加深并偏移：

```css
.cover { filter: brightness(calc(1 + var(--lift, 0) * .15)); }
.pages { filter: brightness(calc(.85 + var(--lift, 0) * .1)); }
.book:hover { --lift: 1; }
/* 投影：拿起后阴影与书分离、变大变软——接触影变硬变近，离地影变软变远 */
.book::after {
  content: "";
  position: absolute; inset: 0;
  transform: translateZ(-1px);
  box-shadow: 0 calc(8px + var(--lift, 0) * 20px) calc(16px + var(--lift, 0) * 24px) rgb(0 0 0 / .3);
}
```

## 常见失败模式

- **纸卡片穿帮**：只做 `rotateY` 没有任何厚度层，旋转中途侧面看是一条线——3D 空间里一张零厚度平面的穿帮比不做 3D 更糟。
- **轴心居中**：`transform-origin` 默认 50%，书绕中心转，书脊位置左右漂移——这不是书，是旋转木马上的画。
- **页块纯色**：侧面用一个纯色块，丢失纸页层理后读作塑料砖；`repeating-linear-gradient` 的细密条纹是页块唯一的身份签名。
- **光影分裂**：封面变亮但投影不变，或书脊方向和封面受光矛盾——多层各自打光，模型感崩塌。
- **翻开与拿起混同**：hover 时封面自己翻开 90°，但手指并没有"插入封面下"的动作逻辑，且封底一片空白没有内容——翻开是值得单独设计的交互，不是 hover 的免费赠品。

## 验证要求

- hover 过程逐帧检查：任何中间角度下书脊、页块、封面三层的关系几何正确，无层间穿插、无零厚度穿帮帧。
- 光源一致性：hover 态封面亮度上升、页块仍暗于封面、投影变远变软，三者同步发生。
- RTL 或竖排书语境：书脊侧翻转后所有几何镜像正确。
- 缩小到实际渲染尺寸（常见缩略图 120–200px 宽）：页块条纹仍可读为"纸页"而非噪点；若尺寸太小纹理糊掉，应降低条纹频率而非取消。
- 非 hover 恢复：鼠标移出后回落动画无抖动、无中途反向；连续快速进出不产生 transform 跳变。
