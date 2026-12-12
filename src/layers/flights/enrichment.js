import { classifyAircraft } from '../../domain/aircraftClass.js';
import { airlineLiveryCode } from '../../domain/airlineRegistry.js';
import { horizonOccluder } from '../../render/iconOrientation.js';
import * as Cesium from 'cesium';
import {
  ENRICH_MAX_INFLIGHT,
  ENRICH_DISPATCH_GAP_MS,
  ENRICH_AMBIENT_BUDGET_CEIL,
  ENRICH_AMBIENT_REFILL_TOKENS,
  ENRICH_AMBIENT_REFILL_WINDOW_MS,
  ENRICH_AMBIENT_PER_SWEEP,
} from './policy.js';

export function createEnrichment({
  flightState,
  services,
  parts,
  layer,
  resolveAsset,
}) {
  /** R6：补全完成时只通知当前被跟踪目标，详情卡才会从「加载中」重绘。 */
  function _emitDetailEnrichment(icao24) {
    if (!icao24) return;
    const win = typeof window !== 'undefined' ? window : null;
    const Ctor = win?.CustomEvent;
    if (typeof win?.dispatchEvent !== 'function' || typeof Ctor !== 'function')
      return;
    win.dispatchEvent(
      new Ctor('gev:detail-enrichment', { detail: { icao24 } }),
    );
  }

  /**
   * 已有 ambient 任务先占住 seen 时，priority 请求不能只早退：把该 key 从
   * 队列中段提到队首。否则用户刚点的飞机仍排在 150 个环境补全之后。
   */
  function _promoteEnrich(key) {
    flightState.enrichment.promote(key);
  }

  function _enqueueEnrich(
    key,
    query,
    onData,
    priority = false,
    icao24 = null,
    onSettled = null,
  ) {
    if (flightState.lifetime.signal.aborted) return false;
    if (flightState.enrichment.suspended) return false;
    // Demo sources deliberately have no enrichment backend. Mark the key done
    // rather than leaving a pending queue entry (which the detail card would
    // render as a permanent “Loading…”).
    if (flightState.store.feed?._source?.mode === 'demo') {
      flightState.enrichment.seen.add(key);
      flightState.enrichment.status.set(key, 'done');
      if (icao24 === flightState.tracking?.icao) _emitDetailEnrichment(icao24);
      return false;
    }
    if (flightState.enrichment.seen.has(key)) {
      if (priority) _promoteEnrich(key);
      return flightState.enrichment.status.get(key) === 'pending';
    }
    flightState.enrichment.seen.add(key);
    // R6：一入队就对外可见「还在等」，详情卡据此显示 Loading 而不是「源未提供」。
    flightState.enrichment.status.set(key, 'pending');
    const job = { key, query, onData, icao24, onSettled };
    // Priority (tracked / model-eligible) goes to the FRONT so a deep ambient
    // backlog can never delay the plane the user just clicked or zoomed into.
    if (priority) flightState.enrichment.queue.unshift(job);
    else flightState.enrichment.queue.push(job);
    _drainEnrich();
    return true;
  }

  function _drainEnrich() {
    if (flightState.lifetime.signal.aborted) return;
    if (flightState.enrichment.suspended) return;
    while (
      flightState.enrichment.active < ENRICH_MAX_INFLIGHT &&
      flightState.enrichment.queue.length
    ) {
      // Drip: at most one dispatch per ENRICH_DISPATCH_GAP_MS. When the gap
      // hasn't elapsed yet, park a single wake-up timer and stop — completions
      // and enqueues in the meantime re-enter here harmlessly.
      const wait =
        ENRICH_DISPATCH_GAP_MS -
        (Date.now() - flightState.enrichment.lastDispatchMs);
      if (wait > 0) {
        if (!flightState.enrichment.dripTimer) {
          flightState.enrichment.dripTimer = setTimeout(() => {
            flightState.enrichment.dripTimer = null;
            _drainEnrich();
          }, wait);
        }
        return;
      }
      flightState.enrichment.lastDispatchMs = Date.now();
      const job = flightState.enrichment.queue.shift();
      flightState.enrichment.active += 1;
      const lifetime = flightState.lifetime;
      // P2-11：dispatch 时快照 epoch；disable→enable 之间完成的旧回调不得写回。
      const epoch = flightState.enrichment.epoch;
      Promise.resolve()
        .then(() => {
          lifetime.signal.throwIfAborted();
          return flightState.store.feed._source.getEnrichment?.(job.query, {
            signal: lifetime.signal,
          });
        })
        .then((data) => {
          if (
            lifetime.signal.aborted ||
            flightState.enrichment.suspended ||
            epoch !== flightState.enrichment.epoch
          ) {
            job.onSettled?.();
            return;
          }
          // R6：查询有了答案（无论有没有内容）都算 done；有没有值是另一回事，
          // 由详情卡用字段值本身区分「Not provided」。
          flightState.enrichment.status.set(job.key, 'done');
          if (data && data.found) job.onData(data);
          else job.onSettled?.();
          if (job.icao24 === flightState.tracking?.icao)
            _emitDetailEnrichment(job.icao24);
        })
        .catch(() => {
          job.onSettled?.();
          // R6：异常是唯一能说「Unavailable」的依据；中止（切源/销毁）不算失败。
          if (
            !lifetime.signal.aborted &&
            !flightState.enrichment.suspended &&
            epoch === flightState.enrichment.epoch
          ) {
            flightState.enrichment.status.set(job.key, 'failed');
            if (job.icao24 === flightState.tracking?.icao)
              _emitDetailEnrichment(job.icao24);
          }
        })
        .finally(() => {
          if (lifetime.signal.aborted) return;
          if (epoch !== flightState.enrichment.epoch) return; // reset 已清零 active
          flightState.enrichment.active -= 1;
          _drainEnrich();
        });
    }
  }

  function _requestTypeEnrichment(icao24, priority = false) {
    if (!/^[0-9a-f]{6}$/i.test(icao24)) return;
    _enqueueEnrich(
      `t:${icao24}`,
      { kind: 'type', id: icao24.toLowerCase() },
      (data) => {
        const meta = flightState.store.records.data.get(icao24);
        if (!meta) return; // evicted while the lookup was in flight
        const prevType = meta.typeCode;
        const prevName = meta.typeName;
        meta.typeCode = data.typeCode || meta.typeCode;
        meta.typeName = data.typeName || meta.typeName;
        meta.registration = data.registration || meta.registration;
        const ageYears = Number(data.ageYears);
        if (Number.isFinite(ageYears) && ageYears >= 0)
          meta.ageYears = ageYears;
        if (meta.typeCode) {
          const klass = classifyAircraft({
            typeCode: meta.typeCode,
            category: meta.category,
          });
          if (klass !== meta.klass) {
            meta.klass = klass;
            const bb = flightState.fleetView.billboards.get(icao24);
            if (bb)
              parts.rendering._applyFleetBillboardPresentation(icao24, bb);
          }
        }
        // A type backfill can swap the GLB without changing klass (A333 within
        // widebody). Compare the full spec instead of klass alone.
        if (meta.typeCode !== prevType || meta.typeName !== prevName)
          parts.rendering.refreshModelSpec(icao24);
        if (icao24 === flightState.tracking.icao && flightState.tracking.entity)
          parts.tracking._updateTrackedLabelModel(icao24);
      },
      priority,
      icao24,
    );
  }

  const routeCache = new Map();
  const routeWaiters = new Map();
  const MAX_ROUTE_CACHE = 2000;
  flightState.lifetime.signal?.addEventListener?.(
    'abort',
    () => routeWaiters.clear(),
    { once: true },
  );

  function _applyRouteData(targetIcao, cs, data) {
    const meta = flightState.store.records.data.get(targetIcao);
    if (!meta || !data) return;
    meta.airline = data.airline || meta.airline;
    const prevAirline = meta.airlineIcao;
    meta.airlineIcao = meta.airlineIcao || airlineLiveryCode(cs) || null;
    if (meta.airlineIcao !== prevAirline)
      parts.rendering.refreshModelSpec(targetIcao);
    if (data.origin && data.destination)
      meta.route = { origin: data.origin, destination: data.destination };
    if (targetIcao === flightState.tracking.icao && flightState.tracking.entity)
      parts.tracking._updateTrackedLabelModel(targetIcao);
  }

  function _requestRouteEnrichment(icao24) {
    const cs = String(
      flightState.store.records.data.get(icao24)?.callsign || '',
    )
      .trim()
      .toUpperCase();
    if (!/^[A-Z]{3}\d/.test(cs)) return; // airline-style callsigns only (LLL + digit); GA tails won't resolve
    if (routeCache.has(cs)) {
      _applyRouteData(icao24, cs, routeCache.get(cs));
      return;
    }
    let waiters = routeWaiters.get(cs);
    if (!waiters) {
      waiters = new Set();
      routeWaiters.set(cs, waiters);
    }
    waiters.add(icao24);
    const queued = _enqueueEnrich(
      `r:${cs}`,
      { kind: 'route', id: cs },
      (data) => {
        if (routeCache.size >= MAX_ROUTE_CACHE) {
          const oldest = routeCache.keys().next().value;
          if (oldest !== undefined) routeCache.delete(oldest);
        }
        routeCache.set(cs, data);
        const targets = routeWaiters.get(cs);
        routeWaiters.delete(cs);
        if (!targets) return;
        for (const targetIcao of targets) _applyRouteData(targetIcao, cs, data);
      },
      true,
      icao24,
      () => routeWaiters.delete(cs),
    ); // route lookups only fire for the TRACKED plane — front of the queue
    if (!queued) {
      waiters.delete(icao24);
      if (waiters.size === 0) routeWaiters.delete(cs);
    }
  }

  /** QA seam: headless harnesses (scripts/qa-enrich-ambient.mjs) shrink the
   *  bucket knobs via window.__GEV_ENRICH_AMBIENT_QA = {ceil, refillTokens,
   *  windowMs} — they cannot wait out a real 5-minute window. Read lazily each
   *  refill so a pre-boot override (or a mid-run windowMs swap) applies.
   *  Production never sets this; the constants above are the defaults. */

  function _ambientBudgetKnobs() {
    const o =
      (typeof window !== 'undefined' && window.__GEV_ENRICH_AMBIENT_QA) || null;
    return {
      ceil:
        Number.isFinite(o?.ceil) && o.ceil > 0
          ? o.ceil
          : ENRICH_AMBIENT_BUDGET_CEIL,
      refillTokens:
        Number.isFinite(o?.refillTokens) && o.refillTokens > 0
          ? o.refillTokens
          : ENRICH_AMBIENT_REFILL_TOKENS,
      windowMs:
        Number.isFinite(o?.windowMs) && o.windowMs > 0
          ? o.windowMs
          : ENRICH_AMBIENT_REFILL_WINDOW_MS,
    };
  }

  /** Advance the token bucket: add refillTokens per FULLY elapsed window since
   *  the anchor, clamp at the ceiling, and move the anchor forward by the whole
   *  windows consumed (while the bucket sits full this still advances, so idle
   *  time never banks more than one bucket's worth of burst). */

  function _refillAmbientBudget(nowMs) {
    const { ceil, refillTokens, windowMs } = _ambientBudgetKnobs();
    if (!flightState.enrichment.ambientRefillAnchorMs) {
      flightState.enrichment.ambientRefillAnchorMs = nowMs;
      return;
    }
    const windows = Math.floor(
      (nowMs - flightState.enrichment.ambientRefillAnchorMs) / windowMs,
    );
    if (windows <= 0) return;
    flightState.enrichment.ambientBudget = Math.min(
      ceil,
      flightState.enrichment.ambientBudget + windows * refillTokens,
    );
    flightState.enrichment.ambientRefillAnchorMs += windows * windowMs;
  }

  /**
   * 环境补全闸门：这里只允许现有机型/航段类按需补全排队到队尾。
   * Variflight 的运行风险/前序链、机场大屏、舱内舒适度请求必须由当前跟踪目标、
   * 点击事件或面板打开事件单独触发；严禁挂入本扫描，也不得进入快照渲染链路。
   */
  function _sweepAmbientEnrichment() {
    _refillAmbientBudget(Date.now());
    if (
      flightState.enrichment.ambientBudget <= 0 ||
      !flightState._viewer ||
      !flightState.fleetView.billboardCollection ||
      !flightState.fleetView.billboardCollection.show
    )
      return;
    try {
      const camera = flightState._viewer.camera;
      const camPos = camera.positionWC;
      const occluder = horizonOccluder(camera);
      const cull = camera.frustum.computeCullingVolume(
        camPos,
        camera.directionWC,
        camera.upWC,
      );
      const cand = [];
      for (const [icao24, bb] of flightState.fleetView.billboards) {
        if (flightState.enrichment.seen.has(`t:${icao24}`)) continue; // answered / queued / negative this session
        if (!/^[0-9a-f]{6}$/i.test(icao24)) continue; // adsbdb keys are 6-char hex only
        if (flightState.store.records.data.get(icao24)?.onGround) continue; // ground traffic never spends ambient budget (click-to-enrich still works)
        if (!bb.position || !occluder.isPointVisible(bb.position)) continue; // beyond the limb
        Cesium.Cartesian3.clone(
          bb.position,
          flightState._scratchModelBS.center,
        );
        if (
          cull.computeVisibility(flightState._scratchModelBS) ===
          Cesium.Intersect.OUTSIDE
        )
          continue; // off-screen
        cand.push([
          icao24,
          Cesium.Cartesian3.distanceSquared(camPos, bb.position),
        ]);
      }
      cand.sort((a, b) => a[1] - b[1]); // nearest first — what the user is looking at resolves first
      const n = Math.min(
        cand.length,
        ENRICH_AMBIENT_PER_SWEEP,
        flightState.enrichment.ambientBudget,
      );
      for (let i = 0; i < n; i++) {
        flightState.enrichment.ambientBudget -= 1;
        _requestTypeEnrichment(cand[i][0]); // non-priority: fills the back of the queue
      }
    } catch {
      /* ambient enrichment is best-effort — never disturb the poll loop */
    }
  }
  /**
   * R6：详情卡「重试」——只对这台飞机清掉去重标记并重新排队。
   * 不清全局 seen，避免把其他飞机的已完成结果也重新拉一遍。
   */
  function _retryDetail(icao24) {
    if (!/^[0-9a-f]{6}$/i.test(icao24)) return;
    const cs = String(
      flightState.store.records.data.get(icao24)?.callsign || '',
    )
      .trim()
      .toUpperCase();
    const keys = [`t:${icao24}`];
    if (cs) keys.push(`r:${cs}`);
    for (const key of keys) {
      flightState.enrichment.seen.delete(key);
      flightState.enrichment.status.delete(key);
    }
    // Retry must bypass the cached route, otherwise the freshly enqueued job
    // returns the old answer without touching the network.
    if (cs) routeCache.delete(cs);
    _requestTypeEnrichment(icao24, true);
    if (cs) _requestRouteEnrichment(icao24);
  }

  return {
    _enqueueEnrich,
    _drainEnrich,
    _requestTypeEnrichment,
    _requestRouteEnrichment,
    _retryDetail,
    _ambientBudgetKnobs,
    _refillAmbientBudget,
    _sweepAmbientEnrichment,
  };
}
