/**
 * 天气台「公共摄像头」图层（同源 /api/cctv，服务端直连各公共摄像头上游）。
 *
 * 交互：
 *  - 开启时以当前地图中心为圆心、半径 radiusDeg（默认 3°）拉取目录，
 *    客户端按距离过滤/排序后只渲染最近 MAX_MARKERS 个点位并返回摘要；
 *  - 摘要.top 供天气台列表渲染，点击后调用 openCamera(cam) 在右下角弹出
 *    预览卡：同源代理图片可定时刷新，mp4 用 <video>，YouTube 用 <iframe>，
 *    其余给出外部页面链接（不伪造预览）。
 */
import * as Cesium from 'cesium';
import { haversineKm } from './hazardLayers.js';
import { createEntityHorizonCuller } from '../view/horizonCulling.js';

export const CCTV_URL = '/api/cctv';
export const CAMERA_KEYS = Object.freeze(['cameras']);
export const DEFAULT_RADIUS_DEG = 3;
export const MAX_CAMERA_MARKERS = 80;
export const MAX_CAMERA_SUMMARY = 6;
const FETCH_TIMEOUT_MS = 20_000;
const LABEL_MAX_RANGE_M = 800_000;

function validLonLat(lon, lat) {
  return (
    Number.isFinite(lon) &&
    Number.isFinite(lat) &&
    lon >= -180 &&
    lon <= 180 &&
    lat >= -90 &&
    lat <= 90
  );
}

function safeHttpUrl(url) {
  const s = String(url || '').trim();
  return /^https?:\/\//i.test(s) ? s : null;
}

/** 仅接受同源 /api/cctv/* 或「看起来像直链图片」的 https 地址（转同源代理）。 */
export function resolveFeedImage(url) {
  const s = String(url || '').trim();
  if (!s) return null;
  if (s.startsWith('/api/cctv/')) return s;
  if (!/^https:\/\//i.test(s)) return null;
  const looksImage =
    /\.(jpe?g|png|gif|webp)(\?|#|$)/i.test(s) ||
    /image\.cgi|axis-cgi\/jpg|camera\.ashx/i.test(s);
  if (!looksImage) return null;
  return `/api/cctv/proxy?url=${encodeURIComponent(s)}`;
}

export function isYouTubeEmbed(url) {
  return /^https:\/\/(www\.)?(youtube\.com|youtube-nocookie\.com)\/embed\//i.test(
    String(url || '').trim(),
  );
}

/** 规范化 /api/cctv 返回的 cameras（丢弃缺坐标/缺 id 的条目）。 */
export function sanitizeCameras(payload) {
  const raw = Array.isArray(payload?.cameras) ? payload.cameras : [];
  const out = [];
  for (const cam of raw) {
    if (!cam || typeof cam !== 'object') continue;
    const lat = Number(cam.lat);
    const lng = Number(cam.lng);
    const id = String(cam.id ?? '').trim();
    if (!id || !validLonLat(lng, lat)) continue;
    out.push({
      id,
      lat,
      lng,
      name: String(cam.name ?? '').trim() || id,
      city: String(cam.city ?? '').trim(),
      country: String(cam.country ?? '').trim(),
      feed_url: resolveFeedImage(cam.feed_url),
      stream_url: safeHttpUrl(cam.stream_url),
      stream_type: String(cam.stream_type ?? '')
        .trim()
        .toLowerCase(),
      external_url: safeHttpUrl(cam.external_url),
      source: String(cam.source ?? '').trim(),
    });
  }
  return out;
}

/** 以 center 为圆心计算距离并排序；只保留 maxKm 以内。 */
export function rankCameras(items, center, maxKm) {
  if (!center || !Number.isFinite(center.lat) || !Number.isFinite(center.lng)) {
    return [];
  }
  const ranked = [];
  for (const cam of Array.isArray(items) ? items : []) {
    const distanceKm = haversineKm(
      { lat: center.lat, lon: center.lng },
      { lat: cam.lat, lon: cam.lng },
    );
    if (Number.isFinite(maxKm) && distanceKm > maxKm) continue;
    ranked.push({ ...cam, distanceKm: Math.round(distanceKm * 10) / 10 });
  }
  ranked.sort((a, b) => a.distanceKm - b.distanceKm);
  return ranked;
}

/** 摘要里的摄像头条目（去掉不需要在列表/弹窗里暴露的字段）。 */
export function pickCameraSummary(cam) {
  return {
    id: cam.id,
    lat: cam.lat,
    lng: cam.lng,
    name: cam.name,
    city: cam.city,
    country: cam.country,
    feed_url: cam.feed_url,
    stream_url: cam.stream_url,
    stream_type: cam.stream_type,
    external_url: cam.external_url,
    source: cam.source,
    distanceKm: cam.distanceKm,
  };
}

function defaultGetCenter(viewer) {
  const carto = viewer?.camera?.positionCartographic;
  if (!carto) return null;
  const lat = Cesium.Math.toDegrees(carto.latitude);
  const lon = Cesium.Math.toDegrees(carto.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  return { lat, lng: lon };
}

export function createCameraLayer({
  viewer,
  fetchImpl = globalThis.fetch,
  doc = globalThis.document,
  host = null,
  getCenter = null,
  radiusDeg = DEFAULT_RADIUS_DEG,
  t = null,
} = {}) {
  const tr = (key, fallback) => {
    if (typeof t === 'function') return t(key);
    return fallback || key;
  };
  const state = { cameras: { active: false, summary: null } };
  const entities = [];
  const horizonCuller = createEntityHorizonCuller({ viewer });
  let popup = null;
  let mediaKey = null;
  let disposed = false;
  let seq = 0;

  const clearEntities = () => {
    for (const entity of entities) {
      horizonCuller.remove(entity);
      try {
        viewer.entities.remove(entity);
      } catch {
        // 实体可能已被外部销毁；继续清空引用。
      }
    }
    entities.length = 0;
  };

  const closePopup = () => {
    if (popup) popup.hidden = true;
    mediaKey = null;
  };

  const el = (tag, className, text) => {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  };

  const ensurePopup = () => {
    if (popup) return popup;
    // 弹窗挂到宿主容器（#cesiumContainer）而不是 document.body：既遵循页内
    // 浮层统一挂在宿主下的约定，也避免被外层的孤儿节点清理逻辑误判隐藏。
    const mount = host?.appendChild ? host : doc?.body;
    if (!doc || !mount) return null;
    popup = el('div', 'cam-preview');
    popup.id = 'cctv-popup';
    popup.hidden = true;
    popup.setAttribute('role', 'dialog');
    popup.setAttribute('aria-label', tr('Camera preview', 'Camera preview'));
    const head = el('div', 'cam-preview-head');
    const title = el('b', 'cam-preview-title', '');
    const close = el('button', 'cam-preview-close', '×');
    close.type = 'button';
    close.setAttribute('aria-label', tr('Close', 'Close'));
    close.addEventListener('click', closePopup);
    head.append(title, close);
    const media = el('div', 'cam-preview-media');
    const meta = el('div', 'cam-preview-meta', '');
    const actions = el('div', 'cam-preview-actions');
    popup.append(head, media, meta, actions);
    popup.addEventListener('click', (event) => event.stopPropagation());
    mount.appendChild(popup);
    return popup;
  };

  const openCamera = (cam) => {
    if (disposed || !cam) return;
    const node = ensurePopup();
    if (!node) return;
    const title = node.querySelector('.cam-preview-title');
    const media = node.querySelector('.cam-preview-media');
    const meta = node.querySelector('.cam-preview-meta');
    const actions = node.querySelector('.cam-preview-actions');
    if (title) title.textContent = cam.name || cam.id || 'Camera';
    if (meta) {
      const where = [cam.city, cam.country].filter(Boolean).join(', ');
      const dist = Number.isFinite(cam.distanceKm)
        ? `${cam.distanceKm} km`
        : '';
      meta.textContent = [where, cam.source, dist].filter(Boolean).join(' · ');
    }
    if (media) {
      media.replaceChildren();
      const key = `${cam.id}|${cam.feed_url || ''}|${cam.stream_url || ''}`;
      if (key !== mediaKey) {
        mediaKey = key;
        if (cam.feed_url) {
          const img = el('img', 'cam-preview-img');
          img.alt = cam.name || 'camera';
          img.loading = 'lazy';
          img.referrerPolicy = 'no-referrer';
          img.src = cam.feed_url;
          img.addEventListener('error', () => {
            img.dataset.failed = '1';
          });
          media.appendChild(img);
        } else if (
          cam.stream_url &&
          cam.stream_type === 'iframe' &&
          isYouTubeEmbed(cam.stream_url)
        ) {
          const frame = el('iframe', 'cam-preview-frame');
          frame.src = cam.stream_url;
          frame.title = cam.name || 'camera';
          frame.allow = 'autoplay; encrypted-media; picture-in-picture';
          frame.allowFullscreen = true;
          frame.loading = 'lazy';
          media.appendChild(frame);
        } else if (cam.stream_url && cam.stream_type === 'mp4') {
          const video = el('video', 'cam-preview-video');
          video.src = cam.stream_url;
          video.autoplay = true;
          video.muted = true;
          video.loop = true;
          video.playsInline = true;
          video.controls = true;
          media.appendChild(video);
        } else {
          media.appendChild(
            el(
              'p',
              'cam-preview-note',
              tr('No direct preview available', 'No direct preview available'),
            ),
          );
        }
      }
    }
    if (actions) {
      actions.replaceChildren();
      if (cam.feed_url) {
        const refresh = el(
          'button',
          'ws-btn cam-preview-refresh',
          tr('Refresh', 'Refresh'),
        );
        refresh.type = 'button';
        refresh.addEventListener('click', () => {
          const img = node.querySelector('.cam-preview-img');
          if (!img || !cam.feed_url) return;
          const sep = cam.feed_url.includes('?') ? '&' : '?';
          img.src = `${cam.feed_url}${sep}_t=${Date.now()}`;
        });
        actions.appendChild(refresh);
      }
      if (cam.stream_url && !cam.feed_url && cam.stream_type !== 'iframe') {
        const openStream = el(
          'a',
          'cam-preview-link',
          tr('Open video stream', 'Open video stream'),
        );
        openStream.href = cam.stream_url;
        openStream.target = '_blank';
        openStream.rel = 'noopener noreferrer';
        actions.appendChild(openStream);
      }
      if (cam.external_url) {
        const source = el(
          'a',
          'cam-preview-link',
          tr('Open source page', 'Open source page'),
        );
        source.href = cam.external_url;
        source.target = '_blank';
        source.rel = 'noopener noreferrer';
        actions.appendChild(source);
      }
    }
    node.hidden = false;
  };

  const onKeydown = (event) => {
    if (event.key === 'Escape' && popup && !popup.hidden) closePopup();
  };

  async function enable() {
    if (disposed) throw new Error('Camera layer disposed');
    if (!viewer?.entities?.add || typeof fetchImpl !== 'function') {
      throw new Error('Camera layer unavailable');
    }
    clearEntities();
    state.cameras = { active: false, summary: null };
    closePopup();
    const center =
      (typeof getCenter === 'function' ? getCenter() : null) ||
      defaultGetCenter(viewer);
    if (!center) throw new Error('Map center unavailable');
    const url = `${CCTV_URL}?lat=${center.lat.toFixed(3)}&lng=${center.lng.toFixed(3)}&radius=${radiusDeg}`;
    const res = await fetchImpl(url, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res?.ok) throw new Error(`HTTP ${res?.status ?? 0}`);
    const payload = await res.json();
    if (!payload || typeof payload !== 'object' || payload.ok === false) {
      throw new Error(String(payload?.error || 'Camera catalog unavailable'));
    }
    if (disposed) return null;
    const all = sanitizeCameras(payload);
    const maxKm = radiusDeg * 111;
    const within = rankCameras(all, center, maxKm);
    const markers = within.slice(0, MAX_CAMERA_MARKERS);
    for (let i = 0; i < markers.length; i += 1) {
      const cam = markers[i];
      const options = {
        id: `cctv-cam-${seq}-${i}`,
        name: cam.name,
        position: Cesium.Cartesian3.fromDegrees(cam.lng, cam.lat, 0),
        point: {
          pixelSize: i < 10 ? 9 : 7,
          color: Cesium.Color.fromCssColorString(
            i < 10 ? '#38bdf8' : '#7dd3fc',
          ),
          outlineColor: Cesium.Color.fromCssColorString('#061018'),
          outlineWidth: 1,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      };
      if (i < 10) {
        options.label = {
          text: cam.name.slice(0, 36),
          font: '11px "Segoe UI", sans-serif',
          fillColor: Cesium.Color.fromCssColorString('#e0f2fe'),
          outlineColor: Cesium.Color.fromCssColorString('#061018'),
          outlineWidth: 3,
          style: Cesium.LabelStyle.FILL_AND_OUTLINE,
          pixelOffset: new Cesium.Cartesian2(10, 0),
          horizontalOrigin: Cesium.HorizontalOrigin.LEFT,
          verticalOrigin: Cesium.VerticalOrigin.CENTER,
          distanceDisplayCondition: new Cesium.DistanceDisplayCondition(
            0,
            LABEL_MAX_RANGE_M,
          ),
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        };
      }
      const entity = viewer.entities.add(options);
      if (entity) {
        entities.push(entity);
        horizonCuller.add(entity, options.position);
      }
    }
    horizonCuller.refresh();
    seq += 1;
    state.cameras = {
      active: true,
      summary: {
        kind: 'cameras',
        source: 'CCTV public catalog',
        center,
        radiusKm: maxKm,
        fetchedAt: new Date().toISOString(),
        stale: false,
        degraded: false,
        error: null,
        total: all.length,
        inRange: within.length,
        rendered: markers.length,
        regions: Array.isArray(payload.regions) ? payload.regions : [],
        pendingRegions: Array.isArray(payload.pendingRegions)
          ? payload.pendingRegions
          : [],
        top: within.slice(0, MAX_CAMERA_SUMMARY).map(pickCameraSummary),
      },
    };
    return state.cameras.summary;
  }

  function disable() {
    clearEntities();
    closePopup();
    state.cameras = { active: false, summary: null };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearEntities();
    horizonCuller.destroy();
    if (popup) {
      popup.remove();
      popup = null;
    }
    doc?.removeEventListener?.('keydown', onKeydown);
    mediaKey = null;
    state.cameras = { active: false, summary: null };
  }

  if (doc?.addEventListener) {
    doc.addEventListener('keydown', onKeydown);
  }

  return {
    enable,
    disable,
    dispose,
    openCamera,
    closePopup,
    getState() {
      return {
        cameras: {
          active: state.cameras.active,
          summary: state.cameras.summary,
        },
      };
    },
    getActiveCount() {
      return state.cameras.active ? 1 : 0;
    },
    getEntityCounts() {
      return { cameras: entities.length };
    },
    isActive(key) {
      return key === 'cameras' && Boolean(state.cameras.active);
    },
  };
}
