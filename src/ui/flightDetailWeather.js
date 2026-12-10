/**
 * 详情卡的机场天气请求（R-4）。
 *
 * 只负责发请求、按“当前选中的机场”丢弃过期响应、把结果交回调用方；
 * 不读 DOM、不持有卡片状态。缓存键由调用方提供 getter/setter，保证换机
 * 后旧响应不会覆盖新卡片。
 */
export function createWeatherFetchers({
  getWeatherKey,
  setWeather,
  getForecastKey,
  setForecastKey,
  setForecast,
  getDestWeatherKey,
  setDestWeather,
  setDestTaf,
  getDestForecastKey,
  setDestForecastKey,
  setDestForecast,
  isHidden,
  repaint,
}) {
  const requestJson = (url) =>
    fetch(url, { signal: AbortSignal.timeout(8000) })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);

  const fetchMetar = (icao) => {
    requestJson(`/api/metar?icao=${encodeURIComponent(icao)}`).then((j) => {
      if (getWeatherKey() !== icao) return;
      setWeather(j || { icao, metar: null, unavailable: true });
      if (!isHidden()) repaint();
    });
  };

  const fetchForecast = (icao, open) => {
    if (!icao || getForecastKey() === icao) return;
    if (!Number.isFinite(open?.lat) || !Number.isFinite(open?.lon)) return;
    setForecastKey(icao);
    const url = `/api/weather-current?lat=${encodeURIComponent(open.lat)}&lon=${encodeURIComponent(open.lon)}`;
    requestJson(url).then((j) => {
      if (getForecastKey() !== icao) return;
      setForecast(
        j ? { ...j, icao } : { icao, weather: null, unavailable: true },
      );
      if (!isHidden()) repaint();
    });
  };

  const fetchDestMetar = (icao) => {
    requestJson(`/api/metar?icao=${encodeURIComponent(icao)}`).then((j) => {
      if (getDestWeatherKey() !== icao) return;
      setDestWeather(j || { icao, metar: null, unavailable: true });
      if (!isHidden()) repaint();
    });
  };

  const fetchTaf = (icao) => {
    requestJson(`/api/taf?icao=${encodeURIComponent(icao)}`).then((j) => {
      if (getDestWeatherKey() !== icao) return;
      setDestTaf(j || { icao, taf: null, unavailable: true });
      if (!isHidden()) repaint();
    });
  };

  const fetchDestForecast = (icao, open) => {
    if (!icao || getDestForecastKey() === icao) return;
    if (!Number.isFinite(open?.lat) || !Number.isFinite(open?.lon)) return;
    setDestForecastKey(icao);
    const url = `/api/weather-current?lat=${encodeURIComponent(open.lat)}&lon=${encodeURIComponent(open.lon)}`;
    requestJson(url).then((j) => {
      if (getDestForecastKey() !== icao) return;
      setDestForecast(
        j ? { ...j, icao } : { icao, weather: null, unavailable: true },
      );
      if (!isHidden()) repaint();
    });
  };

  return {
    fetchMetar,
    fetchForecast,
    fetchDestMetar,
    fetchTaf,
    fetchDestForecast,
  };
}
