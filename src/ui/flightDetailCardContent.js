/**
 * Static markup and copy for the flight detail card.
 *
 * Kept apart from the 2.2k-line DOM/state controller so labels and the card
 * skeleton can be reviewed without scrolling through fetch/gesture logic.
 */
export const DETAIL_CARD_HTML = `
    <header class="fd-head">
      <div class="fd-drag-handle" aria-hidden="true"></div>
      <button type="button" class="fd-photo-wrap fd-photo-open" aria-label="Open photo"><img class="fd-photo" alt="" /><span class="fd-photo-count fd-photo-count-mini" hidden></span></button>
      <div class="fd-titles">
        <strong class="fd-callsign"></strong>
        <span class="fd-airline"><img class="fd-logo" alt="" decoding="async" /><span class="fd-logo-badge" hidden></span><span class="fd-airline-name"></span></span>
        <div class="fd-badges">
          <span class="fd-badge fd-phase" hidden></span>
          <span class="fd-badge fd-emergency" hidden></span>
          <span class="fd-badge fd-stale-badge" hidden></span>
        </div>
        <span class="fd-paint-note" hidden></span>
      </div>
      <button type="button" class="fd-toggle" aria-expanded="false" aria-controls="fd-more"></button>
      <button type="button" class="fd-close"></button>
    </header>
    <div class="fd-fold">
      <div class="fd-fold-inner">
    <div class="fd-alert fd-alert-stale" hidden></div>
    <section class="fd-live">
      <span class="fd-cell"><i data-l="altitude"></i><b data-f="altitude"></b></span>
      <span class="fd-cell"><i data-l="speed"></i><b data-f="speed"></b></span>
      <span class="fd-cell"><i data-l="vrate"></i><b data-f="vrate"></b></span>
      <span class="fd-cell"><i data-l="heading"></i><b data-f="heading"></b></span>
      <span class="fd-coast" hidden></span>
    </section>
    <div class="fd-route-brief" hidden>
      <div class="fd-route-head">
        <button type="button" class="fd-route-end fd-route-from" title=""></button><span class="fd-route-arrow">→</span><button type="button" class="fd-route-end fd-route-to" title=""></button>
      </div>
      <div class="fd-route-track" aria-hidden="true"><span class="fd-route-fill"></span><span class="fd-route-plane">✈</span></div>
      <div class="fd-route-meta">
        <span class="fd-route-progress"></span>
        <span class="fd-route-remaining"></span>
        <span class="fd-route-eta"></span>
      </div>
      <div class="fd-route-note" data-l="routeNote"></div>
    </div>
    <div class="fd-route-state" hidden>
      <span class="fd-route-state-text"></span>
      <button type="button" class="fd-route-retry" hidden></button>
    </div>
    <div class="fd-actions">
      <button type="button" class="fd-action fd-action-focus" hidden></button>
      <button type="button" class="fd-action fd-action-replay" hidden></button>
      <button type="button" class="fd-action fd-action-favorite" hidden></button>
      <button type="button" class="fd-action fd-action-share"></button>
      <button type="button" class="fd-action fd-action-history" hidden></button>
      <span class="fd-action-status" role="status" aria-live="polite"></span>
    </div>
    <div class="fd-health" hidden>
      <span class="fd-health-feed"></span>
      <span class="fd-health-chip" data-health="position"></span>
      <span class="fd-health-chip" data-health="route"></span>
      <span class="fd-health-chip" data-health="weather"></span>
      <span class="fd-health-chip" data-health="photo"></span>
    </div>
    <div class="fd-history" hidden>
      <div class="fd-history-head"><b data-l="recent"></b><button type="button" class="fd-history-clear"></button></div>
      <div class="fd-history-favorites"></div>
      <div class="fd-history-shares"></div>
    </div>
    <section class="fd-more" id="fd-more" hidden>
      <details class="fd-block fd-block-model" data-block="model">
        <summary class="fd-block-title" data-l="model3d"></summary>
        <div class="fd-model">
          <div class="fd-model-stage" aria-hidden="true"></div>
          <span class="fd-model-status" role="status" aria-live="polite" hidden></span>
        </div>
      </details>
      <details class="fd-block fd-block-ident" data-block="ident">
        <summary class="fd-block-title" data-l="identity"></summary>
        <div class="fd-hero">
          <img class="fd-photo-large" alt="" role="button" tabindex="0" />
          <div class="fd-photo-tools" hidden>
            <button type="button" class="fd-photo-step fd-photo-prev" aria-label="Previous photo">‹</button>
            <span class="fd-photo-count fd-photo-count-hero" aria-live="polite"></span>
            <button type="button" class="fd-photo-step fd-photo-next" aria-label="Next photo">›</button>
          </div>
          <a class="fd-photo-credit" target="_blank" rel="noopener" hidden></a>
        </div>
        <div class="fd-raw" hidden>
          <b data-f="flightNo"></b><b data-f="altM"></b><b data-f="speedKmh"></b>
          <b data-f="origin"></b><b data-f="destination"></b>
        </div>
        <div class="fd-grid">
          <span class="fd-cell"><i data-l="type"></i><b data-f="type"></b></span>
          <span class="fd-cell"><i data-l="registration"></i><b data-f="registration"></b></span>
          <span class="fd-cell"><i data-l="age"></i><b data-f="age"></b></span>
          <span class="fd-cell"><i data-l="icao24"></i><b data-f="icao24"></b></span>
          <span class="fd-cell"><i data-l="squawk"></i><b data-f="squawk"></b></span>
        </div>
      </details>
      <details class="fd-block fd-block-flightlog" data-block="flightlog">
        <summary class="fd-block-title" data-l="flightLog"></summary>
        <div class="fd-flightlog">
          <div class="fd-flightlog-state"></div>
          <ul class="fd-flightlog-list"></ul>
        </div>
      </details>
      <details class="fd-block fd-block-variflight-ops" data-block="variflight-ops">
        <summary class="fd-block-title" data-l="rotationBlock"></summary>
        <div class="fd-flightlog">
          <div class="fd-flightlog-state"></div>
          <ul class="fd-flightlog-list"></ul>
        </div>
      </details>
      <details class="fd-block fd-block-variflight-cabin" data-block="variflight-cabin">
        <summary class="fd-block-title" data-l="cabinBlock"></summary>
        <div class="fd-flightlog-state"></div>
        <div class="fd-grid">
          <span class="fd-cell"><i data-l="type"></i><b data-f="cabinType"></b></span>
          <span class="fd-cell"><i data-l="age"></i><b data-f="cabinAge"></b></span>
          <span class="fd-cell"><i data-l="comfortScore"></i><b data-f="cabinComfort"></b></span>
          <span class="fd-cell"><i data-l="wifi"></i><b data-f="cabinWifi"></b></span>
          <span class="fd-cell"><i data-l="meal"></i><b data-f="cabinMeal"></b></span>
          <span class="fd-cell fd-wide"><i data-l="seatInfo"></i><b data-f="cabinSeats"></b></span>
        </div>
      </details>
      <details class="fd-block fd-block-ops" data-block="ops">
        <summary class="fd-block-title" data-l="position"></summary>
        <div class="fd-grid">
          <span class="fd-cell"><i data-l="lat"></i><b data-f="lat"></b></span>
          <span class="fd-cell"><i data-l="lon"></i><b data-f="lon"></b></span>
        </div>
      </details>
      <details class="fd-block fd-block-weather" data-block="weather">
        <summary class="fd-block-title" data-l="weatherBlock"></summary>
        <div class="fd-grid">
          <span class="fd-cell fd-wide"><i data-l="weather"></i><b data-f="weather"></b></span>
          <span class="fd-cell fd-wide"><i data-l="forecast"></i><b data-f="forecast"></b></span>
          <span class="fd-cell fd-wide"><i data-l="destWeather"></i><b data-f="destWeather"></b></span>
          <span class="fd-cell fd-wide"><i data-l="destForecast"></i><b data-f="destForecast"></b></span>
          <span class="fd-cell fd-wide"><i data-l="destTaf"></i><b data-f="destTafState"></b></span>
          <span class="fd-cell fd-wide"><i data-l="freq"></i><b data-f="freq"></b></span>
        </div>
        <details class="fd-taf" hidden>
          <summary class="fd-taf-summary"></summary>
          <pre class="fd-taf-raw"></pre>
        </details>
      </details>
      <details class="fd-block fd-block-diag" data-block="diag">
        <summary class="fd-block-title" data-l="diagnostics"></summary>
        <div class="fd-grid">
          <span class="fd-cell"><i data-l="updated"></i><b data-f="updated"></b></span>
          <span class="fd-cell"><i data-l="lastContact"></i><b data-f="lastContact"></b></span>
          <span class="fd-cell"><i data-l="freshness"></i><b data-f="freshness"></b></span>
          <span class="fd-cell fd-wide"><i data-l="source"></i><b data-f="source"></b></span>
        </div>
        <div class="fd-profile" hidden>
          <i data-l="profile"></i>
          <svg class="fd-spark" viewBox="0 0 120 40" preserveAspectRatio="none" aria-hidden="true">
            <polyline class="fd-spark-alt" points="" />
            <polyline class="fd-spark-spd" points="" />
          </svg>
          <div class="fd-spark-axis"><span class="fd-spark-start"></span><span class="fd-spark-end"></span></div>
          <div class="fd-spark-legend"><span class="fd-legend-alt"></span><span class="fd-legend-spd"></span></div>
          <span class="fd-profile-note"></span>
        </div>
      </details>
    </section>
      </div>
    </div>`;

export const LIGHTBOX_HTML = `
    <button type="button" class="fd-lightbox-close" aria-label="Close">×</button>
    <button type="button" class="fd-lightbox-nav fd-lightbox-prev" aria-label="Previous">‹</button>
    <figure class="fd-lightbox-figure">
      <img class="fd-lightbox-img" alt="" />
      <a class="fd-lightbox-credit" target="_blank" rel="noopener" hidden></a>
    </figure>
    <button type="button" class="fd-lightbox-nav fd-lightbox-next" aria-label="Next">›</button>
    <span class="fd-lightbox-count" aria-live="polite"></span>`;

export const ASYNC_FIELDS = [
  'type',
  'registration',
  'age',
  'origin',
  'destination',
  'weather',
  'forecast',
  'destWeather',
  'destForecast',
  'destTafState',
  'freq',
];

export const LABELS = {
  altitude: 'Altitude',
  speed: 'Speed',
  vrate: 'Vertical rate',
  heading: 'Heading',
  flightNo: 'Flight number',
  type: 'Aircraft type',
  registration: 'Registration',
  icao24: 'ICAO24',
  age: 'Aircraft age',
  squawk: 'Squawk',
  lat: 'Latitude',
  lon: 'Longitude',
  altM: 'Altitude (m)',
  speedKmh: 'Speed (km/h)',
  updated: 'Snapshot',
  lastContact: 'Last contact',
  source: 'Data source',
  freshness: 'Data age',
  origin: 'Departure',
  destination: 'Arrival',
  flightLog: 'Historical flights (yesterday)',
  weather: 'Departure airport weather (METAR)',
  forecast: 'Departure airport weather (Open-Meteo)',
  destWeather: 'Arrival airport weather (METAR)',
  destForecast: 'Arrival airport weather (Open-Meteo)',
  destTaf: 'Arrival airport TAF',
  freq: 'Airport frequencies (OurAirports)',
  profile: 'Altitude / speed profile',
  rotationBlock: 'Rotation & predecessor chain',
  cabinBlock: 'Cabin & service profile',
  impact: 'Predecessor impact',
  aircraftNumber: 'Aircraft number',
  comfortScore: 'Comfort score',
  wifi: 'Wi-Fi',
  meal: 'Meal',
  seatInfo: 'Seat information',
  identity: 'Aircraft identity',
  model3d: '3D model',
  position: 'Position',
  weatherBlock: 'Weather & airports',
  diagnostics: 'Data & diagnostics',
  recent: 'Recent',
  routeNote: 'Great-circle estimate · current ground speed',
};

export const PHASE_LABELS = {
  ground: 'Ground',
  climb: 'Climb',
  cruise: 'Cruise',
  descent: 'Descent',
  approach: 'Approach',
};
