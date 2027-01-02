/**
 * Boot-time UI assembly.
 *
 * These twelve panels are all mounted on every boot and their seams
 * (`__variflight`, #map-controls, #command-dock, #map-tools, ...) must exist
 * synchronously once boot finishes. Previously main.js imported each module
 * with its own serial `await import(...)`, which turned ~20 small files into a
 * request waterfall (each module waited for the previous one to download).
 *
 * Keeping the imports static here lets Rollup bundle the boot UI into one
 * lazily fetched chunk, while constructors still run in the original order and
 * every module keeps its own file for unit tests / direct imports.
 */
import { createMapControls } from './mapControls.js';
import { createGpuBadge } from './gpuBadge.js';
import { createLocationController } from './locationController.js';
import { createWeatherRadar } from './weatherLayer.js';
import { createCommandDock } from './commandDock.js';
import { createStatusFold } from './statusFold.js';
import { createMapTools } from './mapTools.js';
import { createCameraAltitude } from './cameraAltitude.js';
import { createWeatherSuite } from './weatherSuite.js';
import { createHazardLayers } from './hazardLayers.js';
import { createExtraHazardLayers } from './osirisLayers.js';
import { createHazardLayersComposite } from './hazardComposite.js';
import { createAirportDetail } from './airportDetail.js';
import { createAirportScene } from '../view/airportScene.js';
import { createAirportLayer } from './airportLayer.js';
import { createDockExtras } from './dockExtras.js';
import { createThreeLabPanel } from './threeLabPanel.js';
import { installDockTabMotion } from './dockTabMotion.js';
import { installDockPanelMorph } from './dockPanelMorph.js';

export function mountBootUi({
  viewer,
  flights,
  history,
  getMode,
  t,
  gpuLabel,
  doc = document,
}) {
  const host = doc.querySelector('#cesiumContainer');
  const getTrackedId = () => flights.getTrackedSubject?.()?.id || null;

  // 单一设备定位控制器：地图控件（唯一手动入口）与设置页自动定位共用。
  const location = createLocationController({ viewer });
  const mapControls = createMapControls({
    viewer,
    host,
    getTrackedId,
    flights,
    t,
    location,
  });
  const gpuBadge = createGpuBadge({
    host,
    t,
    gpuLabel,
    doc,
    win: doc.defaultView || globalThis,
  });

  // R12：天气雷达控制器。入口只保留底部“天气”面板，不再挂右上角按钮。
  const weatherRadar = createWeatherRadar({ viewer });

  // 状态卡折叠控制器：标题按钮 + 详情卡 / 命令坞两处附加触发面（点击 + 悬停）。
  // 先于命令坞创建，供窄屏下与搜索浮层互斥（搜索展开时折叠状态条）。
  const statusFold = createStatusFold();

  // UI 广度扩展：底部命令坞（搜索/组件/回放），全部复用既有 API，boot 零请求。
  const commandDock = createCommandDock({
    host,
    viewer,
    flights,
    history,
    getMode,
    getTrackedId,
    t,
    statusFold,
  });

  // R14：Variflight 对标功能套件（右侧工具 / 天气六层 / 机场详情 / 底部扩展），
  // 全部 additive、独立容器、默认关闭、boot 零请求；不碰 3 键/3 按钮门禁断言。
  let airportLayer = null;
  let threeLabPanel = null;
  const mapTools = createMapTools({
    viewer,
    host,
    t,
    onAirportToggle: () => airportLayer?.toggle() === true,
    onThreeLabToggle: () => threeLabPanel?.toggle('airport') === true,
  });
  threeLabPanel = createThreeLabPanel({
    doc,
    onOpenChange: (open) => mapTools.setThreeLabActive(open),
  });
  // 右下角镜头高度读数：独立小卡，放在详情卡右侧留白，默认常显。
  const cameraAltitude = createCameraAltitude({
    viewer,
    host: doc.body,
    t,
  });
  const hazardLayers = createHazardLayers({ viewer });
  const extraHazardLayers = createExtraHazardLayers({ viewer });
  const hazards = createHazardLayersComposite([
    hazardLayers,
    extraHazardLayers,
  ]);
  const weatherSuite = createWeatherSuite({
    viewer,
    host,
    t,
    flights,
    radar: weatherRadar,
    hazards,
  });
  const airportScene = createAirportScene({ viewer });
  const airportDetail = createAirportDetail({
    host,
    viewer,
    flights,
    t,
    onAirport: (airport) => airportScene.show(airport),
    onSceneClear: () => airportScene.clear(),
  });
  airportLayer = createAirportLayer({
    host,
    viewer,
    t,
    onSelect: (airport) => airportDetail.load(airport?.icao),
    onStateChange: (active) => mapTools.setAirportActive(active),
  });
  const dockExtras = createDockExtras({
    host,
    viewer,
    t,
    flights,
    tabsHost: commandDock.tabsHost,
    location,
  });
  // 底栏 5 个功能按钮：默认迷你图标，悬停 / 键盘聚焦单个展开为图标+文字。
  const dockTabMotion = installDockTabMotion(doc);
  // 底栏五个功能面板：底边锚在对应按钮顶边，从按钮里向上连续长成完整卡片。
  const dockPanelMorph = installDockPanelMorph(doc);

  return {
    mapControls,
    gpuBadge,
    location,
    weatherRadar,
    commandDock,
    statusFold,
    mapTools,
    cameraAltitude,
    weatherSuite,
    hazardLayers,
    airportDetail,
    airportScene,
    airportLayer,
    dockExtras,
    threeLabPanel,
    dockTabMotion,
    dockPanelMorph,
  };
}
