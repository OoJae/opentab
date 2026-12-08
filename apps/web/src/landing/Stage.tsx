/**
 * The landing's stage: the hero copy beside a tab that prints as you scroll, then tears off and
 * takes the SETTLED stamp. The figures are Scout's latest live run when this deployment offers one
 * (labelled with its date), or a labelled example.
 *
 * The 3D strip (scene.ts, three.js) loads in its own chunk where WebGL works and motion is welcome.
 * Everywhere else the same tab is drawn in HTML: it prints with the scroll, or, with reduced
 * motion, it is shown whole and stamped. Counters and captions are updated without re-rendering.
 */
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useServices } from '../services.js';
import { ccd, EXAMPLE_RECEIPT, MAX_LINES, receiptFromLatest, shortRequest, type TabReceipt } from './receipt.js';
import type { TabScene } from './scene.js';

const BEATS: readonly (readonly [number, string])[] = [
  [0, '01 · The owner opened the line once'],
  [0.08, '02 · Each call paid with a signed voucher'],
  [0.86, '03 · One settlement for the cycle'],
];

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function webglAvailable(): boolean {
  if (typeof window.WebGLRenderingContext === 'undefined') return false;
  try {
    const c = document.createElement('canvas');
    return (c.getContext('webgl2') ?? c.getContext('webgl')) !== null;
  } catch {
    return false;
  }
}

const clamp = (v: number): number => Math.min(1, Math.max(0, v));

/** The HTML tab: the poster before the 3D strip is ready, and the whole show where it never is. */
function PaperTab({ receipt, printed, settled }: { readonly receipt: TabReceipt; readonly printed: number; readonly settled: boolean }) {
  const lines = Math.min(receipt.calls, MAX_LINES);
  const req = shortRequest(receipt.request);
  return (
    <div className="paper-tab" data-settled={settled ? 'true' : 'false'}>
      <div className="paper-tab-head">
        <span>OPENTAB · TAB {receipt.tabId}</span>
        <span>CCD</span>
        <span>SELLER {receipt.seller.toUpperCase()}</span>
        <span>{receipt.runDate ?? 'EXAMPLE'}</span>
      </div>
      <ol className="paper-tab-lines">
        {Array.from({ length: lines }, (_, i) => (
          <li key={i} className={i < printed ? 'is-printed' : undefined}>
            <span>
              {String(i === lines - 1 && receipt.calls > MAX_LINES ? receipt.calls : i + 1).padStart(2, '0')} {req}
            </span>
            <span>✓ {ccd(receipt.priceMicroCcd)}</span>
          </li>
        ))}
      </ol>
      <div className={`paper-tab-foot${settled || printed >= lines ? ' is-printed' : ''}`}>
        <span>{receipt.calls} CALLS</span>
        <span>{ccd(receipt.priceMicroCcd * BigInt(receipt.calls))}</span>
        <span>ON CHAIN PER CALL</span>
        <span>0</span>
      </div>
      <div className="paper-tab-stamp">SETTLED · 1 TX</div>
    </div>
  );
}

export function Stage({ children }: { readonly children: ReactNode }) {
  const services = useServices();
  const stageRef = useRef<HTMLElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const callsRef = useRef<HTMLSpanElement>(null);
  const owedRef = useRef<HTMLSpanElement>(null);
  const txRef = useRef<HTMLSpanElement>(null);
  const beatRef = useRef<HTMLParagraphElement>(null);
  const sceneRef = useRef<TabScene | null>(null);
  const [receipt, setReceipt] = useState<TabReceipt>(EXAMPLE_RECEIPT);
  const [mode] = useState<'scene' | 'paper' | 'still'>(() => (prefersReducedMotion() ? 'still' : webglAvailable() ? 'scene' : 'paper'));
  const [sceneReady, setSceneReady] = useState(false);
  const [paper, setPaper] = useState({ printed: mode === 'still' ? MAX_LINES : 0, settled: mode === 'still' });

  // The figures: Scout's latest live run, if this deployment has one.
  useEffect(() => {
    const client = services.liveRun;
    if (client === null) return;
    let live = true;
    client
      .latest()
      .then((latest) => {
        if (live) setReceipt(receiptFromLatest(latest));
      })
      .catch(() => {
        // The example stays, labelled as one.
      });
    return () => {
      live = false;
    };
  }, [services]);

  // The newest figures, for a scene that finishes loading after they arrive.
  const receiptRef = useRef(receipt);
  receiptRef.current = receipt;
  useEffect(() => {
    sceneRef.current?.setReceipt(receipt);
  }, [receipt]);

  // The 3D strip, where it can run.
  useEffect(() => {
    if (mode !== 'scene' || canvasRef.current === null) return;
    let disposed = false;
    const canvas = canvasRef.current;
    void (async () => {
      try {
        await document.fonts?.load('22px "Departure Mono"');
        const { createTabScene } = await import('./scene.js');
        if (disposed) return;
        const scene = createTabScene(canvas, receiptRef.current);
        sceneRef.current = scene;
        setSceneReady(true);
      } catch {
        // No 3D: the paper tab carries on.
      }
    })();
    const onResize = (): void => sceneRef.current?.resize();
    window.addEventListener('resize', onResize);
    return () => {
      disposed = true;
      window.removeEventListener('resize', onResize);
      sceneRef.current?.dispose();
      sceneRef.current = null;
    };
    // The receipt at load is a starting point; later figures arrive through setReceipt.
  }, [mode]);

  // Smooth scrolling (Lenis) on this page only, unless motion is reduced.
  useEffect(() => {
    if (mode === 'still') return;
    let lenis: { raf(t: number): void; destroy(): void } | null = null;
    let raf = 0;
    let stopped = false;
    void import('lenis')
      .then(({ default: Lenis }) => {
        if (stopped) return;
        lenis = new Lenis({ lerp: 0.1, smoothWheel: true });
        const tick = (t: number): void => {
          lenis?.raf(t);
          raf = requestAnimationFrame(tick);
        };
        raf = requestAnimationFrame(tick);
      })
      .catch(() => {});
    return () => {
      stopped = true;
      cancelAnimationFrame(raf);
      lenis?.destroy();
    };
  }, [mode]);

  // Scroll progress drives the scene, the paper tab, the counters and the captions.
  useEffect(() => {
    if (mode === 'still') return;
    const stage = stageRef.current;
    if (stage === null) return;
    let raf = 0;
    let last = -1;
    let lastPrinted = -1;
    let lastSettled = false;
    let onScreen = true;
    const lines = Math.min(receipt.calls, MAX_LINES);
    const root = document.documentElement;
    const update = (): void => {
      raf = 0;
      const rect = stage.getBoundingClientRect();
      // The header wears the night colours only while it sits over the stage.
      const past = rect.bottom <= (document.querySelector<HTMLElement>('.site-header')?.offsetHeight ?? 0) + 1;
      if ((root.dataset['stage'] === 'past') !== past) root.dataset['stage'] = past ? 'past' : 'over';
      const run = rect.height - window.innerHeight;
      const p = run > 0 ? clamp(-rect.top / run) : 0;
      if (Math.abs(p - last) < 0.0005) return;
      last = p;
      // On phones the copy steps aside once the tab starts printing (styles/landing.css).
      const away = p > 0.04 && p < 0.995;
      if ((stage.dataset['copy'] === 'away') !== away) stage.dataset['copy'] = away ? 'away' : 'here';
      sceneRef.current?.setProgress(p);
      const printed = Math.round(clamp((p - 0.08) / 0.72) * lines);
      const settled = p >= 0.9;
      if (callsRef.current) callsRef.current.textContent = `${String(printed).padStart(2, '0')}/${lines}`;
      if (owedRef.current) owedRef.current.textContent = `${ccd(receipt.priceMicroCcd * BigInt(printed))} CCD`;
      if (txRef.current) txRef.current.textContent = settled ? '1 · settleTab' : '0';
      if (beatRef.current) {
        let beat = BEATS[0]![1];
        for (const [at, text] of BEATS) if (p >= at) beat = text;
        if (beatRef.current.textContent !== beat) beatRef.current.textContent = beat;
      }
      if (printed !== lastPrinted || settled !== lastSettled) {
        lastPrinted = printed;
        lastSettled = settled;
        setPaper({ printed, settled });
      }
    };
    const request = (): void => {
      if (raf === 0) raf = requestAnimationFrame(update);
    };
    const io =
      typeof IntersectionObserver === 'function'
        ? new IntersectionObserver(([entry]) => {
            onScreen = entry?.isIntersecting ?? true;
            sceneRef.current?.setActive(onScreen && document.visibilityState === 'visible');
          })
        : null;
    io?.observe(stage);
    const onVisibility = (): void => sceneRef.current?.setActive(onScreen && document.visibilityState === 'visible');
    window.addEventListener('scroll', request, { passive: true });
    window.addEventListener('resize', request);
    document.addEventListener('visibilitychange', onVisibility);
    request();
    return () => {
      delete root.dataset['stage'];
      cancelAnimationFrame(raf);
      io?.disconnect();
      window.removeEventListener('scroll', request);
      window.removeEventListener('resize', request);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [mode, receipt, sceneReady]);

  useEffect(() => {
    if (sceneReady) sceneRef.current?.setActive(true);
  }, [sceneReady]);

  // The stage runs under the site header, so the tab and the meter use the whole window.
  useEffect(() => {
    const stage = stageRef.current;
    const header = document.querySelector<HTMLElement>('.site-header');
    if (stage === null || header === null) return;
    const set = (): void => stage.style.setProperty('--header-h', `${header.offsetHeight}px`);
    set();
    if (typeof ResizeObserver !== 'function') return;
    const ro = new ResizeObserver(set);
    ro.observe(header);
    return () => ro.disconnect();
  }, []);

  // The load sequence: the title's lines rise out of their masks once the page has painted.
  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      for (const el of stageRef.current?.querySelectorAll('.line-mask') ?? []) el.classList.add('is-in');
    });
    return () => cancelAnimationFrame(raf);
  }, []);

  const source =
    receipt.source === 'live' ? `Figures from Scout’s live run of ${receipt.runDate ?? ''} on tab ${receipt.tabId}` : 'Example figures, in the shape of a live run';

  return (
    <section ref={stageRef} className={`hero stage full-bleed stage-${mode}`} aria-labelledby="hero-title">
      <div className="stage-sticky">
        <div className="stage-light" aria-hidden="true" />
        <div className="stage-art" aria-hidden="true">
          {mode === 'scene' ? <canvas ref={canvasRef} className={`stage-canvas${sceneReady ? ' is-ready' : ''}`} /> : null}
          {sceneReady ? null : <PaperTab receipt={receipt} printed={paper.printed} settled={paper.settled} />}
        </div>
        <div className="stage-copy">{children}</div>
        <div className="stage-meter" aria-hidden="true">
          <p className="stage-beat utility" ref={beatRef}>
            {mode === 'still' ? BEATS[2]![1] : BEATS[0]![1]}
          </p>
          <dl className="stage-counters utility">
            <div>
              <dt>Calls</dt>
              <dd>
                <span ref={callsRef}>{mode === 'still' ? `${Math.min(receipt.calls, MAX_LINES)}/${Math.min(receipt.calls, MAX_LINES)}` : `00/${Math.min(receipt.calls, MAX_LINES)}`}</span>
              </dd>
            </div>
            <div>
              <dt>Owed</dt>
              <dd>
                <span ref={owedRef}>{mode === 'still' ? `${ccd(receipt.priceMicroCcd * BigInt(receipt.calls))} CCD` : '0.000 CCD'}</span>
              </dd>
            </div>
            <div>
              <dt>Chain transactions</dt>
              <dd>
                <span ref={txRef}>{mode === 'still' ? '1 · settleTab' : '0'}</span>
              </dd>
            </div>
          </dl>
          <p className="stage-source utility">{source}</p>
        </div>
        {mode === 'still' ? null : (
          <p className="stage-cue utility" aria-hidden="true">
            Scroll to run the tab
          </p>
        )}
      </div>
      <p className="visually-hidden">
        An illustration of a tab: {receipt.calls} paid calls at {ccd(receipt.priceMicroCcd)} CCD each, with no chain transaction per call,
        settled in one transaction at the end of the cycle. {source}.
      </p>
    </section>
  );
}
