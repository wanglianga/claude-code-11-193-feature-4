import { useLayoutEffect, useRef, useState } from 'react';
import {
  SIGHTLINE_SPECS,
  sightlineSpecForKey,
  sightlineSpecForAsset,
  sightlineUrl,
  type SightlineSpec,
  type SightlineView,
} from '../model/sightline';
import {
  renderSightline,
  projectBarriers,
  SIGHTLINE_CANVAS_W,
  SIGHTLINE_CANVAS_H,
} from '../sightline/renderSightline';
import {
  resourceTransferSize,
  sightlineTelemetry,
  type SightlinePhase,
  type SightlineEvent,
} from '../sightline/sightlineTelemetry';

interface SightlinePreviewProps {
  /** 当前要预览的座位键（App 中与焦点/点选同步）；null 表示尚无目标。 */
  targetKey: string | null;
  onClose: () => void;
  /** 通过样本下拉/上一席/下一席选择某个样本座：由 App 驱动主座席图跳转到对应楼层排座。 */
  onPickSpec: (spec: SightlineSpec) => void;
}

const PHASE_TEXT: Record<SightlinePhase, string> = {
  closed: '预览已关。',
  loading: '正在加载视线图…',
  ready: '视线图已显示。',
  error: '预览不可用。',
  'no-data': '该座暂无样本视线图件。',
};

/**
 * 座席视线预览面板。
 *
 * 竞态纪律（对应题目“上一张图还没出齐就换座，旧图不能留到新座”）：
 *  - 每次目标变化都取得单调令牌并 Abort 上一个在途请求；
 *  - fetch 回来后、解析后、绘制前三次校验令牌仍是最新且面板仍打开，
 *    过期响应一律丢弃（只记 discarded 事件，绝不触碰画布/状态）；
 *  - 发起新请求的同一布局帧立即清空并隐藏旧画布，旧座画面不会在新座上残留一帧；
 *  - 图件损坏（如截断的 B-07-12）走 error 分支：清空画面、明示“预览不可用”，
 *    但不触碰 App 的座位选择/焦点（座位选择由 App 保留）。
 */
export function SightlinePreview({ targetKey, onClose, onPickSpec }: SightlinePreviewProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const tokenRef = useRef(0);
  const [phase, setPhase] = useState<SightlinePhase>('loading');
  const [errorDetail, setErrorDetail] = useState('');
  const [shownAsset, setShownAsset] = useState<string | null>(null);

  const spec = sightlineSpecForKey(targetKey);
  const currentIndex = spec
    ? SIGHTLINE_SPECS.findIndex((s) => s.assetId === spec.assetId)
    : -1;

  // 面板挂载即“打开”；卸载（关闭预览）时作废全部在途请求并复位遥测打开态。
  useLayoutEffect(() => {
    sightlineTelemetry.state.open = true;
    return () => {
      sightlineTelemetry.state.open = false;
      tokenRef.current += 1;
      sightlineTelemetry.state.phase = 'closed';
      sightlineTelemetry.state.shownAsset = null;
      sightlineTelemetry.state.finish = null;
    };
  }, []);

  // 目标座位变化：加载并绘制对应逐席图件。useLayoutEffect 保证浏览器绘制前清掉旧图。
  useLayoutEffect(() => {
    const activeSpec = sightlineSpecForKey(targetKey);
    const token = (tokenRef.current += 1);
    const controller = new AbortController();
    const canvas = canvasRef.current;

    const startedAt = performance.now();
    const baseState = sightlineTelemetry.state;
    baseState.key = targetKey;
    baseState.assetId = activeSpec?.assetId ?? null;
    baseState.seat = activeSpec?.assetId ?? targetKey;
    baseState.begin = startedAt;
    baseState.finish = null;
    baseState.lastError = null;
    baseState.shownAsset = null;
    setShownAsset(null);
    setErrorDetail('');

    // 立即清空旧画面并隐藏画布：换座后、新图到画前不允许旧座图像留在面板上。
    if (canvas) {
      const ctx = canvas.getContext('2d');
      ctx?.clearRect(0, 0, SIGHTLINE_CANVAS_W, SIGHTLINE_CANVAS_H);
      canvas.hidden = true;
    }

    const settle = (patch: Partial<SightlineEvent> & { outcome: SightlineEvent['outcome'] }) => {
      const settledAt = performance.now();
      const event: SightlineEvent = {
        seq: sightlineTelemetry.nextSeq(),
        key: targetKey,
        assetId: activeSpec?.assetId ?? null,
        requestedAt: startedAt,
        settledAt,
        drawMs: Math.round(settledAt - startedAt),
        bodyBytes: null,
        transferSize: null,
        ...patch,
      };
      sightlineTelemetry.pushEvent(event);
      return event;
    };

    if (!activeSpec) {
      setPhase('no-data');
      baseState.phase = 'no-data';
      settle({ outcome: 'no-data', drawMs: 0, bodyBytes: 0 });
      return () => controller.abort();
    }

    setPhase('loading');
    baseState.phase = 'loading';

    let cancelled = false;
    void (async () => {
      try {
        const url = sightlineUrl(activeSpec.assetId);
        const res = await fetch(url, { signal: controller.signal, cache: 'default' });
        // 先取字节再解析：既能记录实际实收量，也让截断 JSON 在解析阶段明确失败。
        const buffer = await res.arrayBuffer();
        const bodyBytes = buffer.byteLength;
        if (cancelled || token !== tokenRef.current) {
          settle({ outcome: 'discarded', bodyBytes, error: 'superseded before parse' });
          return;
        }
        const text = new TextDecoder().decode(buffer);
        let view: SightlineView;
        try {
          view = JSON.parse(text) as SightlineView;
        } catch (parseErr) {
          throw new Error(
            `图件 ${activeSpec.assetId}.json 已损坏（JSON 解析失败：${
              parseErr instanceof Error ? parseErr.message : String(parseErr)
            }）`,
          );
        }
        if (view.seat !== activeSpec.assetId) {
          throw new Error(`图件座号 ${view.seat} 与所选 ${activeSpec.assetId} 不一致，拒绝上画`);
        }
        if (cancelled || token !== tokenRef.current) {
          settle({ outcome: 'discarded', bodyBytes, error: 'superseded before draw' });
          return;
        }
        const targetCanvas = canvasRef.current;
        if (!targetCanvas) return;
        renderSightline(targetCanvas, view, activeSpec.assetId);
        targetCanvas.hidden = false;
        const projected = projectBarriers(view);
        sightlineTelemetry.setLastFrame(view, projected);

        const drawnAt = performance.now();
        setPhase('ready');
        setShownAsset(activeSpec.assetId);
        baseState.phase = 'ready';
        baseState.shownAsset = activeSpec.assetId;
        baseState.finish = drawnAt;
        settle({
          outcome: 'ready',
          settledAt: drawnAt,
          drawMs: Math.round(drawnAt - startedAt),
          bodyBytes,
          transferSize: resourceTransferSize(url),
        });
      } catch (err) {
        if (cancelled || controller.signal.aborted || token !== tokenRef.current) {
          settle({ outcome: 'discarded', error: 'superseded/aborted' });
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        setPhase('error');
        setErrorDetail(message);
        baseState.phase = 'error';
        baseState.lastError = message;
        baseState.shownAsset = null;
        if (canvas) canvas.hidden = true;
        settle({ outcome: 'error', error: message });
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [targetKey]);

  const handleSelectAsset = (assetId: string) => {
    const next = sightlineSpecForAsset(assetId);
    if (next) onPickSpec(next);
  };

  const stepSpec = (delta: number) => {
    const next = SIGHTLINE_SPECS[currentIndex + delta];
    if (next) onPickSpec(next);
  };

  const statusText =
    phase === 'ready' && spec
      ? `视线已显示：${spec.label}（${spec.assetId}）。深棕色块为前方挡板在该席视点下的实际遮挡。`
      : phase === 'error'
        ? `预览不可用：${spec?.assetId ?? '所选座'} 图件损坏或无法读取（${errorDetail}）。已保留当前座位选择，可改看邻座。`
        : phase === 'no-data'
          ? '该座暂无样本视线图件：样本几何仅覆盖第 7 排 B/G 一组逐席视点，请在图上改选所给样本座。'
          : `正在加载${spec ? ` ${spec.label}（${spec.assetId}）` : ' 所选座'} 的视线图…`;

  const placeholderText =
    phase === 'loading'
      ? `正在绘制 ${spec?.assetId ?? ''} 的逐席视线…`
      : phase === 'error'
        ? '预览不可用：图件损坏'
        : phase === 'no-data'
          ? '暂无视线图件'
          : '';

  return (
    <section
      id="sightline-panel"
      className="sightline-panel"
      data-testid="sightline-panel"
      data-state={phase}
      data-target-key={targetKey ?? ''}
      data-shown-seat={shownAsset ?? ''}
      aria-label="座位视线预览"
    >
      <header className="sightline-head">
        <h2>座位视线预览</h2>
        <button
          id="sightline-close"
          type="button"
          className="sightline-close-btn"
          data-testid="sightline-close"
          aria-label="关闭座位视线预览"
          onClick={onClose}
        >
          关闭预览
        </button>
      </header>

      <p id="sightline-caption" className="sightline-caption" data-testid="sightline-caption">
        {spec ? (
          <>
            <span className={`sightline-floor-tag ${spec.level === 1 ? 'tag-balcony' : 'tag-ground'}`}>
              {spec.floorName}
            </span>
            <span className="sightline-seat-name">
              第{spec.rowDisplay}排 第{spec.seatDisplay}号
            </span>
            <code className="sightline-asset-id">{spec.assetId}</code>
            {spec.broken && <span className="sightline-broken-flag">损坏样本</span>}
          </>
        ) : (
          <span className="sightline-seat-name">未选择样本座位{targetKey ? `（${targetKey}）` : ''}</span>
        )}
      </p>

      <div className="sightline-canvas-wrap" data-phase={phase}>
        <canvas
          id="sightline-canvas"
          ref={canvasRef}
          className="sightline-canvas"
          data-testid="sightline-canvas"
          width={SIGHTLINE_CANVAS_W}
          height={SIGHTLINE_CANVAS_H}
          hidden={phase !== 'ready'}
          data-shown-seat={shownAsset ?? ''}
          aria-label={spec ? `${spec.label}的视线图，含前方挡板遮挡` : '视线图画布'}
        />
        {phase !== 'ready' && (
          <div className={`sightline-placeholder is-${phase}`} aria-hidden="true">
            {phase === 'loading' && <span className="sightline-spinner" />}
            <span className="sightline-placeholder-text">{placeholderText}</span>
          </div>
        )}
      </div>

      <output
        id="sightline-status"
        className={`sightline-status is-${phase}`}
        data-testid="sightline-status"
        role="status"
        aria-live="polite"
      >
        {statusText}
      </output>

      <div className="sightline-controls">
        <button
          id="sightline-prev"
          type="button"
          className="sightline-step-btn"
          data-testid="sightline-prev"
          onClick={() => stepSpec(-1)}
          disabled={currentIndex <= 0}
          aria-label="上一个样本座位"
        >
          ‹ 上一席
        </button>
        <label className="sightline-select-wrap" htmlFor="sightline-seat">
          样本座
          <select
            id="sightline-seat"
            className="sightline-select"
            data-testid="sightline-seat"
            value={spec?.assetId ?? ''}
            onChange={(e) => handleSelectAsset(e.target.value)}
            aria-label="选择样本视线座位"
          >
            {SIGHTLINE_SPECS.map((s) => (
              <option key={s.assetId} value={s.assetId}>
                {s.label} · {s.assetId}
                {s.broken ? '（损坏）' : ''}
              </option>
            ))}
          </select>
        </label>
        <button
          id="sightline-next"
          type="button"
          className="sightline-step-btn"
          data-testid="sightline-next"
          onClick={() => stepSpec(1)}
          disabled={currentIndex < 0 || currentIndex >= SIGHTLINE_SPECS.length - 1}
          aria-label="下一个样本座位"
        >
          下一席 ›
        </button>
      </div>

      <p className="sightline-note">
        画面按样本看台几何与逐席视点实时绘制：暖色区为舞台，深棕块为前方挡板的透视投影；
        楼上/楼下同号座（如 B-07-05 与 G-07-05）视点不同，挡板位置与遮挡结果不同。
      </p>
    </section>
  );
}
