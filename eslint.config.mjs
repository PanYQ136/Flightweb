/**
 * P2-8：ESLint 9 flat config（零第三方规则集，先建可执行基线）。
 *
 * 目标不是一次性清空历史告警，而是把"语法/未定义/重复声明"这类真错误
 * 卡成 error；风格与未使用变量先以 warn 暴露，便于逐步收敛（避免历史
 * 代码量直接把门禁冲垮）。规则集刻意不引入 eslint-config-* 依赖。
 */
const browserGlobals = {
  window: 'readonly',
  document: 'readonly',
  navigator: 'readonly',
  location: 'readonly',
  localStorage: 'readonly',
  sessionStorage: 'readonly',
  fetch: 'readonly',
  console: 'readonly',
  performance: 'readonly',
  devicePixelRatio: 'readonly',
  requestAnimationFrame: 'readonly',
  cancelAnimationFrame: 'readonly',
  setTimeout: 'readonly',
  clearTimeout: 'readonly',
  setInterval: 'readonly',
  clearInterval: 'readonly',
  URL: 'readonly',
  URLSearchParams: 'readonly',
  AbortController: 'readonly',
  AbortSignal: 'readonly',
  DOMException: 'readonly',
  TextEncoder: 'readonly',
  TextDecoder: 'readonly',
  MutationObserver: 'readonly',
  ResizeObserver: 'readonly',
  XMLHttpRequest: 'readonly',
  getComputedStyle: 'readonly',
  innerWidth: 'readonly',
  innerHeight: 'readonly',
  btoa: 'readonly',
  atob: 'readonly',
  taskSpace: 'readonly',
  Cesium: 'readonly',
  Event: 'readonly',
  CustomEvent: 'readonly',
  HTMLElement: 'readonly',
  Image: 'readonly',
  Worker: 'readonly',
  self: 'readonly',
};

const nodeGlobals = {
  process: 'readonly',
  Buffer: 'readonly',
  __dirname: 'readonly',
  __filename: 'readonly',
  module: 'readonly',
  require: 'readonly',
  setImmediate: 'readonly',
  clearImmediate: 'readonly',
};

export default [
  {
    ignores: [
      'node_modules/**',
      'dist/**',
      '_logs/**',
      'data/**',
      'models/**',
      'public/**',
      'src/vendor/**',
      'vendor/**',
      'server/providers/cctv/generated/**',
    ],
  },
  {
    files: ['**/*.js', '**/*.mjs'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...browserGlobals, ...nodeGlobals, globalThis: 'readonly' },
    },
    linterOptions: {
      reportUnusedDisableDirectives: 'warn',
    },
    rules: {
      'no-undef': 'error',
      'no-redeclare': 'error',
      'no-dupe-keys': 'error',
      'no-dupe-args': 'error',
      'no-unreachable': 'error',
      'no-constant-condition': ['error', { checkLoops: false }],
      'no-func-assign': 'error',
      'no-import-assign': 'error',
      'no-unsafe-negation': 'error',
      'no-unused-vars': [
        'warn',
        { args: 'none', caughtErrors: 'none', ignoreRestSiblings: true },
      ],
    },
  },
  {
    files: [
      'src/layers/flights/aircraftPoseBuiltin.js',
      'src/layers/flights/aircraftPoseRebase.js',
      'src/layers/flights/aircraftPoseSpinners.js',
      'src/layers/flights/aircraftPoseDiagnostics.js',
      'src/layers/flights/aircraftPoseCore.js',
      'src/layers/flights/trackingCockpit.js',
      'src/layers/flights/trackingLabels.js',
      'src/layers/flights/trackingTrail.js',
      'src/state/layerStateOptionSpecs.js',
      'src/state/layerStateTokenLedger.js',
    ],
    rules: {
      'no-restricted-globals': ['error', 'document', 'window'],
      'no-restricted-imports': [
        'error',
        {
          paths: ['./aircraftPose.js', './tracking.js', './layerState.js'],
        },
      ],
    },
  },
];
