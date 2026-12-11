/**
 * 视线图画布渲染：逐行忠实移植复现附件 `public/sightline/app.js` 的 draw() 口径，
 * 不做风格化改动，使本台座位预览与样本参考页的画面、挡板像素位置完全一致，
 * 验收可直接用同一投影公式核验挡板位置与跨楼差异。
 */
import type { SightlineView } from '../model/sightline';

export const SIGHTLINE_CANVAS_W = 700;
export const SIGHTLINE_CANVAS_H = 315;

/** 舞台（银幕/台口）在画布上的裁剪矩形，与参考页一致。 */
export const STAGE_RECT = { x: 45, y: 82, w: 610, h: 166 } as const;

export interface ProjectedBarrier {
  index: number;
  /** 场馆内 z 向深度（z - eyeZ）；<=0 表示挡板在视点后方，不绘制。 */
  depth: number;
  /** 透视缩放 300 / depth。 */
  scale: number;
  /** 投影后、舞台裁剪前的屏幕矩形（画布坐标）。 */
  x: number;
  y: number;
  w: number;
  h: number;
  /** 与舞台矩形求交后的实际可见区域；null 表示完全在舞台外。 */
  visible: { x: number; y: number; w: number; h: number } | null;
}

/** 用参考页同一透视公式把挡板投影到 700×315 画布，并计算舞台裁剪后的可见矩形。 */
export function projectBarriers(view: SightlineView): ProjectedBarrier[] {
  const [eyeX, eyeY, eyeZ] = view.viewpoint;
  return view.barriers.map((barrier, index) => {
    const [x, y, z, width, height] = barrier;
    const depth = z - eyeZ;
    if (depth <= 0) {
      return { index, depth, scale: 0, x: 0, y: 0, w: 0, h: 0, visible: null };
    }
    const scale = 300 / depth;
    const x0 = 350 + (x - eyeX) * scale;
    const y0 = 140 + (y - eyeY) * scale;
    const w0 = width * scale;
    const h0 = height * scale;
    const cx = Math.max(x0, STAGE_RECT.x);
    const cy = Math.max(y0, STAGE_RECT.y);
    const cr = Math.min(x0 + w0, STAGE_RECT.x + STAGE_RECT.w);
    const cb = Math.min(y0 + h0, STAGE_RECT.y + STAGE_RECT.h);
    const visible = cr > cx && cb > cy ? { x: cx, y: cy, w: cr - cx, h: cb - cy } : null;
    return { index, depth, scale, x: x0, y: y0, w: w0, h: h0, visible };
  });
}

/**
 * 绘制一张视线图。调用前画布 backing store 会被设为 700×315。
 * @param label 画布左上角座号文本（默认用图件自报 seat，与参考页一致）。
 */
export function renderSightline(
  canvas: HTMLCanvasElement,
  view: SightlineView,
  label?: string,
): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('当前浏览器不支持 Canvas 2D');

  canvas.width = SIGHTLINE_CANVAS_W;
  canvas.height = SIGHTLINE_CANVAS_H;

  // 1) 画布底色与舞台暖色底。
  ctx.fillStyle = '#d6e1d4';
  ctx.fillRect(0, 0, SIGHTLINE_CANVAS_W, SIGHTLINE_CANVAS_H);
  ctx.fillStyle = '#e9ce8e';
  ctx.fillRect(STAGE_RECT.x, STAGE_RECT.y, STAGE_RECT.w, STAGE_RECT.h);

  // 2) 样本逐席舞台像素网格（1×2 小矩形，色调由数据给定）。
  for (const strip of view.mesh) {
    for (const [x, y, tone] of strip) {
      ctx.fillStyle = `rgb(${tone + 96},${tone + 81},${tone + 66})`;
      ctx.fillRect(x, y, 1, 2);
    }
  }

  // 3) 前方挡板：按逐席视点透视投影，裁剪到舞台矩形内，深棕实色覆盖。
  ctx.fillStyle = '#493520';
  ctx.save();
  ctx.beginPath();
  ctx.rect(STAGE_RECT.x, STAGE_RECT.y, STAGE_RECT.w, STAGE_RECT.h);
  ctx.clip();
  const [eyeX, eyeY, eyeZ] = view.viewpoint;
  for (const [x, y, z, width, height] of view.barriers) {
    const depth = z - eyeZ;
    if (depth <= 0) continue;
    const scale = 300 / depth;
    ctx.fillRect(
      350 + (x - eyeX) * scale,
      140 + (y - eyeY) * scale,
      width * scale,
      height * scale,
    );
  }
  ctx.restore();

  // 4) 左上角座号（样本参考页同款字体/颜色/位置）。楼层与中文排号由 DOM 题注标明。
  ctx.fillStyle = '#162620';
  ctx.font = '19px system-ui';
  ctx.fillText(label ?? view.seat, 15, 30);
}
