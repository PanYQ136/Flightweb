/**
 * 设置菜单的“画质设置”二级页。分组来自 quality/schema，值来自
 * viewer.__quality（单个 controller 同步写入 Cesium），控件即时提交。
 * 这里不使用 innerHTML 拼接用户数据；全部节点由 textContent 填入。
 */
import { getLocale } from '../i18n/index.js';
import {
  QUALITY_SECTIONS,
  dependencyLabel,
  formatDefault,
  formatRange,
  formatValue,
  qualitySummary,
  rowEnabled,
} from '../quality/schema.js';

const UI_TEXT = {
  zh: {
    summary: '实时预览',
    reset: '恢复默认',
    reload: '刷新以应用',
    restart: '部分设置需刷新后生效',
    default: '默认',
    range: '范围',
    depends: '依赖',
    unavailable: '当前设备/上下文不支持',
    waterAvailable: '地形已提供水遮罩',
    waterMissing: '当前地形无防水遮罩',
    noCompression: '未检测到压缩纹理扩展',
    noTiles: '当前场景无 3D Tiles；设置会记住并应用到之后加载的实例。',
    webgl: '上下文',
    valueAria: '当前值',
    previous: '上一档',
    next: '下一档',
    resetDone: '已恢复默认',
    live: '实时生效',
  },
  en: {
    summary: 'Live preview',
    reset: 'Reset defaults',
    reload: 'Reload to apply',
    restart: 'Some changes need a reload',
    default: 'Default',
    range: 'Range',
    depends: 'Depends on',
    unavailable: 'Unsupported on this device/context',
    waterAvailable: 'Terrain provides a water mask',
    waterMissing: 'No water mask on this terrain',
    noCompression: 'No compressed-texture extension detected',
    noTiles: 'No 3D Tiles in this scene; values are kept for future tilesets.',
    webgl: 'Context',
    valueAria: 'Current value',
    previous: 'Previous',
    next: 'Next',
    resetDone: 'Defaults restored',
    live: 'Live',
  },
};

function uiLocale() {
  const locale = getLocale();
  return locale === 'zh-CN' ? 'zh' : 'en';
}

function ensureButton(doc, className, text, ariaLabel) {
  const button = doc.createElement('button');
  button.type = 'button';
  button.className = className;
  button.textContent = text;
  if (ariaLabel) button.setAttribute('aria-label', ariaLabel);
  return button;
}

export function createQualitySettingsPage({
  host,
  viewer,
  doc = globalThis.document,
  onRestart,
  onPreview,
} = {}) {
  if (!host?.appendChild || !doc?.createElement) {
    return { element: null, refresh() {}, dispose() {} };
  }
  const controller = viewer?.__quality;
  const root = doc.createElement('div');
  root.className = 'q-root';
  host.appendChild(root);

  let locale = uiLocale();
  let labels = UI_TEXT[locale];
  let openGroups = new Set(['basic']);
  let unsubscribe = null;
  let groupsEl = null;
  let summaryEl = null;
  let restartEl = null;
  let restartBtn = null;
  let rowControls = [];
  let pulseTimer = 0;
  let pending = new Map();
  let rafId = 0;
  let disposed = false;

  const groupStatus = (section) => {
    if (section.id !== 'tiles') return '';
    return controller?.capabilities?.tilesetCount ? '' : labels.noTiles;
  };

  const capabilityOk = (row) => {
    if (!row.capability) return true;
    if (row.capability === 'msaa') return true;
    if (row.capability === 'waterMask') {
      return Boolean(controller?.capabilities?.waterMask);
    }
    return Boolean(controller?.capabilities?.[row.capability]);
  };

  const rowIsEnabled = (row, state) => {
    if (!controller) return false;
    if (row.readOnly) return false;
    if (!capabilityOk(row)) return false;
    if (row.key === 'waterEffect' && !controller.capabilities.waterMask) {
      return false;
    }
    return rowEnabled(row, state);
  };

  const infoText = (row) => {
    const capabilities = controller?.capabilities;
    if (!capabilities) return labels.unavailable;
    if (row.capability === 'compressedTextures') {
      const formats = capabilities.compressedTextures || [];
      return formats.length
        ? formats.join(' · ').toUpperCase()
        : labels.noCompression;
    }
    if (row.capability === 'waterMask') {
      return capabilities.waterMask
        ? labels.waterAvailable
        : labels.waterMissing;
    }
    if (row.capability === 'webgl') {
      const webgl = capabilities.webgl || {};
      const attrs = webgl.attributes || {};
      return [
        webgl.version,
        `${labels.webgl} AA ${attrs.antialias ? 'On' : 'Off'}`,
        `Alpha ${attrs.alpha ? 'On' : 'Off'}`,
        `Premult ${attrs.premultipliedAlpha ? 'On' : 'Off'}`,
        attrs.powerPreference || '',
      ]
        .filter(Boolean)
        .join(' · ');
    }
    return labels.unavailable;
  };

  const displayValue = (row, state) => {
    if (row.readOnly && row.capability === 'waterMask') {
      return capabilityOk(row) ? labels.waterAvailable : labels.waterMissing;
    }
    if (row.type === 'info') return infoText(row);
    return formatValue(row, state[row.key], locale);
  };

  const pulse = () => {
    if (!summaryEl) return;
    summaryEl.classList.remove('is-pulse');
    void summaryEl.offsetWidth;
    summaryEl.classList.add('is-pulse');
    if (pulseTimer) clearTimeout(pulseTimer);
    pulseTimer = setTimeout(() => {
      summaryEl?.classList.remove('is-pulse');
    }, 700);
  };

  const sync = (changedKey) => {
    if (disposed || !controller) return;
    const state = controller.state;
    if (restartEl) {
      restartEl.hidden = !controller.restartRequired;
      restartEl.textContent = controller.restartRequired ? labels.restart : '';
    }
    if (restartBtn) restartBtn.hidden = !controller.restartRequired;
    if (summaryEl) {
      summaryEl.textContent = `${labels.summary} · ${qualitySummary(
        state,
        controller.profile,
        locale,
      )}`;
    }
    for (const control of rowControls) {
      const { row, element, valueEl, controlEl, dependenciesEl } = control;
      const enabled = rowIsEnabled(row, state);
      element.classList.toggle('is-disabled', !enabled && !row.readOnly);
      if (controlEl) {
        if (controlEl.type === 'range') {
          controlEl.disabled = !enabled;
          if (doc.activeElement !== controlEl) {
            controlEl.value = String(state[row.key]);
          }
          controlEl.setAttribute(
            'aria-valuetext',
            formatValue(row, state[row.key], locale),
          );
        } else if (controlEl.type === 'button') {
          controlEl.disabled = !enabled;
        } else if (controlEl.classList.contains('q-wheel')) {
          controlEl.classList.toggle('is-disabled', !enabled);
          controlEl.setAttribute('aria-disabled', String(!enabled));
          controlEl.tabIndex = enabled ? 0 : -1;
          for (const stepButton of controlEl.querySelectorAll(
            '.q-wheel-step',
          )) {
            stepButton.disabled = !enabled;
          }
        } else if (controlEl.classList.contains('q-chip')) {
          controlEl.textContent = displayValue(row, state);
        }
        if (controlEl.getAttribute('role') === 'switch') {
          controlEl.setAttribute(
            'aria-checked',
            String(Boolean(state[row.key])),
          );
        } else if (controlEl.getAttribute('role') === 'spinbutton') {
          const options = row.options || [];
          const index = options.findIndex(
            (candidate) => String(candidate.value) === String(state[row.key]),
          );
          controlEl.setAttribute('aria-valuenow', String(Math.max(0, index)));
          controlEl.setAttribute(
            'aria-valuetext',
            formatValue(row, state[row.key], locale),
          );
          const face = controlEl.querySelector('.q-wheel-value');
          if (face) face.textContent = formatValue(row, state[row.key], locale);
          const dots = controlEl.querySelectorAll('.q-wheel-dot');
          for (let i = 0; i < dots.length; i += 1) {
            dots[i].classList.toggle('is-active', i === index);
          }
        }
      }
      if (valueEl) valueEl.textContent = displayValue(row, state);
      if (dependenciesEl) {
        const label = dependencyLabel(row, locale);
        dependenciesEl.textContent = row.readOnly
          ? ''
          : label
            ? `${labels.depends} ${label}`
            : '';
        dependenciesEl.hidden = row.readOnly || !label;
        if (!row.readOnly && row.capability && !capabilityOk(row)) {
          dependenciesEl.hidden = false;
          dependenciesEl.textContent = labels.unavailable;
        }
        if (
          !row.readOnly &&
          row.key === 'waterEffect' &&
          !controller.capabilities.waterMask
        ) {
          dependenciesEl.hidden = false;
          dependenciesEl.textContent = labels.waterMissing;
        }
      }
    }
    if (changedKey) pulse();
  };

  const commit = (row, value) => {
    if (!controller) return;
    controller.set(row.key, value);
    onPreview?.(row.key, value);
  };

  const queueCommit = (row, value) => {
    pending.set(row.key, { row, value });
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      const items = [...pending.values()];
      pending = new Map();
      for (const item of items) commit(item.row, item.value);
    });
  };

  const makeSwitch = (row, valueEl, mounted) => {
    const control = doc.createElement('button');
    control.type = 'button';
    control.className = 'q-switch';
    control.setAttribute('role', 'switch');
    control.setAttribute('aria-label', `${row.zh} / ${row.en}`);
    control.setAttribute(
      'aria-checked',
      String(Boolean(controller?.state[row.key])),
    );
    const knob = doc.createElement('span');
    knob.className = 'q-knob';
    control.appendChild(knob);
    control.addEventListener('click', () => {
      if (control.disabled) return;
      commit(row, !Boolean(controller.state[row.key]));
    });
    mounted.appendChild(control);
    return control;
  };

  const makeSlider = (row, valueEl, mounted) => {
    const wrap = doc.createElement('div');
    wrap.className = 'q-slider-wrap';
    const input = doc.createElement('input');
    input.type = 'range';
    input.className = 'q-slider';
    input.min = String(row.min);
    input.max = String(row.max);
    input.step = String(row.step);
    input.value = String(controller?.state[row.key] ?? row.default);
    input.setAttribute(
      'aria-label',
      `${row.zh} / ${row.en} · ${labels.range} ${row.min}–${row.max}`,
    );
    input.addEventListener('input', () => {
      queueCommit(row, Number(input.value));
    });
    input.addEventListener('change', () => {
      commit(row, Number(input.value));
    });
    wrap.appendChild(input);
    mounted.appendChild(wrap);
    return input;
  };

  const makeWheel = (row, valueEl, mounted) => {
    const options = row.options || [];
    const control = doc.createElement('div');
    control.className = 'q-wheel';
    control.setAttribute('role', 'spinbutton');
    control.setAttribute('tabindex', '0');
    control.setAttribute('aria-valuemin', '0');
    control.setAttribute(
      'aria-valuemax',
      String(Math.max(0, options.length - 1)),
    );
    control.setAttribute(
      'aria-label',
      `${row.zh} / ${row.en} · ${labels.valueAria}`,
    );
    const previous = ensureButton(
      doc,
      'q-wheel-step q-wheel-prev',
      '‹',
      labels.previous,
    );
    const next = ensureButton(
      doc,
      'q-wheel-step q-wheel-next',
      '›',
      labels.next,
    );
    const face = doc.createElement('span');
    face.className = 'q-wheel-face';
    const value = doc.createElement('span');
    value.className = 'q-wheel-value';
    const dots = doc.createElement('span');
    dots.className = 'q-wheel-dots';
    for (let i = 0; i < options.length; i += 1) {
      const dot = doc.createElement('span');
      dot.className = 'q-wheel-dot';
      dots.appendChild(dot);
    }
    face.append(value, dots);
    control.append(previous, face, next);

    const step = (direction) => {
      if (control.classList.contains('is-disabled')) return;
      const current = options.findIndex(
        (candidate) =>
          String(candidate.value) === String(controller.state[row.key]),
      );
      const index =
        (Math.max(0, current) + direction + options.length) % options.length;
      commit(row, options[index].value);
    };
    previous.addEventListener('click', () => step(-1));
    next.addEventListener('click', () => step(1));
    control.addEventListener('keydown', (event) => {
      if (
        !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)
      )
        return;
      event.preventDefault();
      step(event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1);
    });
    mounted.appendChild(control);
    return control;
  };

  const makeInfo = (row, valueEl, mounted) => {
    const chip = doc.createElement('span');
    chip.className = 'q-chip';
    chip.textContent = displayValue(row, controller?.state || {});
    mounted.appendChild(chip);
    return chip;
  };

  const buildRow = (row, section) => {
    const element = doc.createElement('div');
    element.className = 'q-row';
    element.dataset.rowId = row.id;
    element.dataset.setting = row.key;

    const head = doc.createElement('div');
    head.className = 'q-row-head';
    const labelWrap = doc.createElement('div');
    labelWrap.className = 'q-row-label';
    const label = doc.createElement('span');
    label.className = 'q-label';
    label.textContent = locale === 'zh' ? row.zh : row.en;
    const sub = doc.createElement('small');
    sub.className = 'q-label-en';
    sub.textContent = locale === 'zh' ? row.en : row.zh;
    labelWrap.append(label, sub);
    const valueEl = doc.createElement('output');
    valueEl.className = 'q-value';
    valueEl.setAttribute('aria-live', 'polite');
    head.append(labelWrap, valueEl);

    const mount = doc.createElement('div');
    mount.className = 'q-control';
    const controlEl =
      row.type === 'info'
        ? makeInfo(row, valueEl, mount)
        : row.readOnly
          ? makeInfo(row, valueEl, mount)
          : row.type === 'switch'
            ? makeSwitch(row, valueEl, mount)
            : row.type === 'slider'
              ? makeSlider(row, valueEl, mount)
              : makeWheel(row, valueEl, mount);

    const meta = doc.createElement('div');
    meta.className = 'q-meta';
    if (row.type !== 'info' && !row.readOnly) {
      const defaultText = doc.createElement('span');
      defaultText.textContent = `${labels.default} ${formatDefault(
        row,
        controller?.profile,
        locale,
      )}`;
      const rangeText = doc.createElement('span');
      rangeText.textContent = `${labels.range} ${formatRange(row, locale)}`;
      meta.append(defaultText, rangeText);
    }
    const dependenciesEl = doc.createElement('span');
    dependenciesEl.className = 'q-dep';
    meta.appendChild(dependenciesEl);

    const hint = doc.createElement('p');
    hint.className = 'q-hint';
    hint.textContent = locale === 'zh' ? row.hintZh : row.hintEn;

    element.append(head, mount, meta, hint);
    rowControls.push({
      row,
      section,
      element,
      valueEl,
      controlEl,
      dependenciesEl,
    });
    return element;
  };

  const build = () => {
    if (disposed) return;
    root.textContent = '';
    labels = UI_TEXT[locale];
    rowControls = [];

    const summary = doc.createElement('div');
    summary.className = 'q-summary';
    summary.setAttribute('role', 'status');
    summary.setAttribute('aria-live', 'polite');
    summary.textContent = controller
      ? `${labels.summary} · ${qualitySummary(
          controller.state,
          controller.profile,
          locale,
        )}`
      : labels.unavailable;
    root.appendChild(summary);
    summaryEl = summary;

    const groups = doc.createElement('div');
    groups.className = 'q-groups';
    root.appendChild(groups);
    groupsEl = groups;

    for (const [index, section] of QUALITY_SECTIONS.entries()) {
      const details = doc.createElement('details');
      details.className = 'q-group';
      details.dataset.group = section.id;
      details.open =
        openGroups.has(section.id) || (index === 0 && !openGroups.size);
      details.addEventListener('toggle', () => {
        if (details.open) openGroups.add(section.id);
        else openGroups.delete(section.id);
      });
      const summaryEl = doc.createElement('summary');
      summaryEl.className = 'q-group-head';
      const title = doc.createElement('span');
      title.className = 'q-group-title';
      title.textContent = locale === 'zh' ? section.zh : section.en;
      const sub = doc.createElement('small');
      sub.className = 'q-group-sub';
      sub.textContent = locale === 'zh' ? section.en : section.zh;
      const count = doc.createElement('span');
      count.className = 'q-group-count';
      count.textContent = String(section.rows.length);
      summaryEl.append(title, sub, count);
      details.appendChild(summaryEl);

      const body = doc.createElement('div');
      body.className = 'q-group-body';
      if (groupStatus(section)) {
        const status = doc.createElement('p');
        status.className = 'q-group-status';
        status.textContent = groupStatus(section);
        body.appendChild(status);
      }
      for (const row of section.rows) body.appendChild(buildRow(row, section));
      details.appendChild(body);
      groups.appendChild(details);
    }

    const footer = doc.createElement('footer');
    footer.className = 'q-footer';
    restartEl = doc.createElement('div');
    restartEl.className = 'q-restart';
    restartEl.hidden = true;
    restartEl.setAttribute('role', 'status');
    restartEl.setAttribute('aria-live', 'polite');
    restartBtn = ensureButton(doc, 'q-reload', labels.reload, labels.reload);
    restartBtn.hidden = true;
    restartBtn.addEventListener('click', () => {
      if (onRestart) onRestart();
      else globalThis.location?.reload?.();
    });
    const reset = ensureButton(doc, 'q-reset', labels.reset, labels.reset);
    reset.addEventListener('click', () => {
      controller?.reset();
      pulse();
    });
    footer.append(restartEl, restartBtn, reset);
    root.appendChild(footer);

    sync();
  };

  root.addEventListener('input', (event) => {
    const target = event.target;
    if (!target?.classList?.contains('q-slider')) return;
    const rowEl = target.closest?.('.q-row');
    if (!rowEl) return;
    const entry = rowControls.find(
      (candidate) => candidate.row.id === rowEl.dataset.rowId,
    );
    if (!entry) return;
    queueCommit(entry.row, Number(target.value));
  });

  if (controller) {
    unsubscribe = controller.subscribe(({ key }) => sync(key));
  }
  build();

  return {
    element: root,
    refresh() {
      if (disposed) return;
      const nextLocale = uiLocale();
      if (nextLocale === locale) {
        sync();
        return;
      }
      if (groupsEl) {
        openGroups = new Set(
          [...groupsEl.querySelectorAll('details[open]')].map(
            (details) => details.dataset.group,
          ),
        );
      }
      locale = nextLocale;
      build();
    },
    reset() {
      controller?.reset();
      sync();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (rafId) cancelAnimationFrame(rafId);
      if (pulseTimer) clearTimeout(pulseTimer);
      unsubscribe?.();
      root.remove();
      rowControls = [];
    },
  };
}
