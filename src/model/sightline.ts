/**
 * 座席视线预览的样本资产映射与数据类型。
 *
 * 数据来自题目复现附件（/task-input/fixture.zip）的 `public/sightline/`：
 * 合成场馆几何 + 逐席视点（viewpoint）+ 前方挡板轮廓（barriers）+ 舞台像素网格（mesh）。
 * 构建时整目录由 Vite 复制到 `dist/sightline/`，运行时按座位键按需 fetch 单个逐席图件
 * （不加载 450KB 的 B-07.json 聚合包，保证冷开单座实收量在 180KiB 预算内）。
 *
 * 资产 ID 前缀对应楼层（与样本选单的“同号跨楼”一对一致）：
 *   B = Balcony 楼上（app level=1）
 *   G = Ground  楼下（app level=0）
 * 中段 07 = 显示第 7 排（0 基 row=6），末两位 = 显示座号（从 1 开始，0 基 col=座号-1）。
 *
 * 样本实际提供的逐席视点（共 9 个健康/损坏图件）：
 *   楼上第 7 排第 5–11 号 → B-07-05 … B-07-11（连续七席；其中 B-07-05 即楼上轮椅位）
 *   楼上第 7 排第 12 号    → B-07-12（8 字节截断 JSON，专门的“破损图件”分支）
 *   楼下第 7 排第 5 号     → G-07-05（与 B-07-05 同排同号、跨楼对照，挡板投影不同）
 */
import type { Level } from './theatre';

/** 挡板：[x, y, z, width, height]，均为样本场馆坐标系下的数值。 */
export type SightlineBarrierTuple = [number, number, number, number, number];

/** mesh 单点：[画布 x, 画布 y, 色调 tone]，绘制色为 rgb(tone+96, tone+81, tone+66)。 */
export type SightlineMeshPoint = [number, number, number];
export type SightlineMeshStrip = SightlineMeshPoint[];

export interface SightlineView {
  /** 图件自报座号（资产 ID），加载后必须与请求资产一致，否则按错图处理。 */
  seat: string;
  /** 逐席视点 [eyeX, eyeY, eyeZ]。 */
  viewpoint: [number, number, number];
  barriers: SightlineBarrierTuple[];
  mesh: SightlineMeshStrip[];
}

export interface SightlineSpec {
  /** 资产 ID / 文件名（不含 .json），如 B-07-05。 */
  assetId: string;
  /** 应用楼层键：0=楼下，1=楼上。 */
  level: Level;
  /** 0 基排下标（第 7 排 → 6）。 */
  row: number;
  /** 0 基列下标（第 5 号 → 4）。 */
  col: number;
  floorName: '楼下' | '楼上';
  rowDisplay: number;
  seatDisplay: number;
  /** 损坏样本（B-07-12，JSON 被截断）。 */
  broken?: boolean;
  /** 面向售票员的中文标签：楼层 + 排号 + 座号。 */
  label: string;
}

const SAMPLE_ROW_DISPLAY = 7;
const SAMPLE_ROW_INDEX = SAMPLE_ROW_DISPLAY - 1;

function bSpec(seatDisplay: number, broken = false): SightlineSpec {
  const assetId = `B-07-${String(seatDisplay).padStart(2, '0')}`;
  return {
    assetId,
    level: 1,
    row: SAMPLE_ROW_INDEX,
    col: seatDisplay - 1,
    floorName: '楼上',
    rowDisplay: SAMPLE_ROW_DISPLAY,
    seatDisplay,
    broken,
    label: `楼上 第${SAMPLE_ROW_DISPLAY}排 第${seatDisplay}号`,
  };
}

function gSpec(): SightlineSpec {
  return {
    assetId: 'G-07-05',
    level: 0,
    row: SAMPLE_ROW_INDEX,
    col: 4,
    floorName: '楼下',
    rowDisplay: SAMPLE_ROW_DISPLAY,
    seatDisplay: 5,
    label: '楼下 第7排 第5号',
  };
}

/** 样本选单顺序：楼上连续席 5–12（12 为破损件），最后是同号跨楼的楼下 G-07-05。 */
export const SIGHTLINE_SPECS: SightlineSpec[] = [
  bSpec(5),
  bSpec(6),
  bSpec(7),
  bSpec(8),
  bSpec(9),
  bSpec(10),
  bSpec(11),
  bSpec(12, true),
  gSpec(),
];

const specByKey = new Map<string, SightlineSpec>(
  SIGHTLINE_SPECS.map((s) => [`${s.level}:${s.row}:${s.col}`, s]),
);
const specByAsset = new Map<string, SightlineSpec>(
  SIGHTLINE_SPECS.map((s) => [s.assetId, s]),
);

/** 应用座位键 `${level}:${row}:${col}` → 样本资产；样本未覆盖的座位返回 null。 */
export function sightlineSpecForKey(key: string | null | undefined): SightlineSpec | null {
  if (!key) return null;
  return specByKey.get(key) ?? null;
}

export function sightlineSpecForAsset(assetId: string | null | undefined): SightlineSpec | null {
  if (!assetId) return null;
  return specByAsset.get(assetId) ?? null;
}

/**
 * 逐席图件 URL。Vite `base: './'` 下 BASE_URL 为相对前缀，
 * 拼出 `./sightline/<id>.json`，由浏览器按当前文档目录解析，根路径/子路径/Docker 均可。
 */
export function sightlineUrl(assetId: string): string {
  const base = import.meta.env.BASE_URL || './';
  const prefix = base.endsWith('/') ? base : `${base}/`;
  return `${prefix}sightline/${encodeURIComponent(assetId)}.json`;
}
