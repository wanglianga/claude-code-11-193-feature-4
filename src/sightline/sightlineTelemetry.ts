/**
 * 视线预览运行遥测与对外验收钩子。
 *
 * 与座席台既有的 `window.__SEAT_DESK__` 平行：验收脚本据此精确读取
 * 每次换座的请求/到画时间、实收字节、最终显示的资产，以及被令牌丢弃的过期请求；
 * 另提供与复现附件参考页同名的 `window.sightlineState()` 形状
 * （{ open, shown, finish, begin, seat }），便于对接同套验收探针。
 */
import type { SightlineView } from '../model/sightline';
import type { ProjectedBarrier } from './renderSightline';

export type SightlinePhase = 'closed' | 'loading' | 'ready' | 'error' | 'no-data';

export interface SightlineEvent {
  /** 自增序号（按发起顺序）。 */
  seq: number;
  /** 应用座位键。 */
  key: string | null;
  /** 样本资产 ID；无样本座位为 null。 */
  assetId: string | null;
  /** 该次请求最终结局。 */
  outcome: 'ready' | 'error' | 'no-data' | 'discarded';
  /** 发起时刻（performance.now()，与页面时钟同源）。 */
  requestedAt: number;
  /** 到画/结局时刻（performance.now()）。 */
  settledAt: number | null;
  /** 发起→到画毫秒。 */
  drawMs: number | null;
  /** 实际读取的响应体字节数（arrayBuffer.byteLength，解压后正文）。 */
  bodyBytes: number | null;
  /** ResourceTiming 记录的传输字节（若可取得）。 */
  transferSize: number | null;
  /** 失败/丢弃原因。 */
  error?: string;
}

export interface SightlineState {
  open: boolean;
  phase: SightlinePhase;
  /** 当前预览目标座位键。 */
  key: string | null;
  /** 当前目标资产 ID。 */
  assetId: string | null;
  /** 最近一次成功上画的资产 ID（旧请求被丢弃时不会更新）。 */
  shownAsset: string | null;
  /** 最近一次请求发起时刻（兼容参考页 begin）。 */
  begin: number | null;
  /** 最近一次成功到画时刻（兼容参考页 finish）。 */
  finish: number | null;
  /** 当前目标资产 ID（兼容参考页 seat）。 */
  seat: string | null;
  lastError: string | null;
}

export interface SightlineApi {
  readonly state: SightlineState;
  readonly events: SightlineEvent[];
  reset: () => void;
  /** 最近一次成功绘制的图件数据（验收可复算挡板投影/采样像素）。 */
  getLastView: () => SightlineView | null;
  getLastProjectedBarriers: () => ProjectedBarrier[] | null;
  /** 通过真实按钮开关预览（供控制台/外部脚本调用）。 */
  open: () => void;
  close: () => void;
}

class SightlineTelemetry implements SightlineApi {
  state: SightlineState = {
    open: false,
    phase: 'closed',
    key: null,
    assetId: null,
    shownAsset: null,
    begin: null,
    finish: null,
    seat: null,
    lastError: null,
  };

  events: SightlineEvent[] = [];

  private seq = 0;
  private lastView: SightlineView | null = null;
  private lastProjected: ProjectedBarrier[] | null = null;

  reset(): void {
    this.events = [];
    this.seq = 0;
    this.lastView = null;
    this.lastProjected = null;
    this.state = {
      open: false,
      phase: 'closed',
      key: null,
      assetId: null,
      shownAsset: null,
      begin: null,
      finish: null,
      seat: null,
      lastError: null,
    };
  }

  nextSeq(): number {
    this.seq += 1;
    return this.seq;
  }

  pushEvent(event: SightlineEvent): void {
    this.events.push(event);
    if (this.events.length > 200) this.events.shift();
  }

  setLastFrame(view: SightlineView, projected: ProjectedBarrier[]): void {
    this.lastView = view;
    this.lastProjected = projected;
  }

  getLastView(): SightlineView | null {
    return this.lastView;
  }

  getLastProjectedBarriers(): ProjectedBarrier[] | null {
    return this.lastProjected;
  }

  open(): void {
    document.querySelector<HTMLButtonElement>('#sightline-open')?.click();
  }

  close(): void {
    document.querySelector<HTMLButtonElement>('#sightline-close')?.click();
  }
}

export const sightlineTelemetry = new SightlineTelemetry();

declare global {
  interface Window {
    __SIGHTLINE__?: SightlineApi;
    sightlineState?: () => {
      open: boolean;
      shown: string | null;
      finish: number | null;
      begin: number | null;
      seat: string | null;
    };
  }
}

/** 在 App 挂载时安装一次全局钩子（幂等）。 */
export function installSightlineApi(): void {
  if (window.__SIGHTLINE__) return;
  window.__SIGHTLINE__ = sightlineTelemetry;
  window.sightlineState = () => {
    const s = sightlineTelemetry.state;
    return { open: s.open, shown: s.shownAsset, finish: s.finish, begin: s.begin, seat: s.seat };
  };
}

/** 读取某 URL 的 ResourceTiming 传输字节（跨源/无记录时返回 null）。 */
export function resourceTransferSize(url: string): number | null {
  try {
    const entries = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
    const hit = entries.filter((e) => e.name === url).pop();
    return hit && typeof hit.transferSize === 'number' ? hit.transferSize : null;
  } catch {
    return null;
  }
}
