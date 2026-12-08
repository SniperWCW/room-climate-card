class RoomClimateCard extends HTMLElement {
  constructor() {
    super();
    this._renderScheduled = false;
    this._outsideForecast = [];
    this._outsideForecastEntityId = null;
    this._outsideForecastUnsubscribe = null;
    this._outsideForecastRequestId = 0;
    this._outsideForecastLastRequestAt = 0;
    // Heating buttons are re-rendered with the card, so one delegated listener
    // on the host element serves them all.
    this.addEventListener("click", (event) => this.onHeatingClick(event));
  }

  onHeatingClick(event) {
    const button = event.target?.closest?.("[data-rc-heat]");
    if (!button || !this._hass) return;
    event.preventDefault();
    event.stopPropagation();
    const entityId = button.dataset.rcEntity;
    const stateObj = this._hass.states?.[entityId];
    const current = this.num(stateObj?.attributes?.temperature);
    if (current === null) return;
    const step = this.num(button.dataset.rcStep) || 0.5;
    const direction = button.dataset.rcHeat === "up" ? 1 : -1;
    let next = Math.round(((current + direction * step) / step)) * step;
    const min = this.num(stateObj.attributes.min_temp);
    const max = this.num(stateObj.attributes.max_temp);
    if (min !== null) next = Math.max(min, next);
    if (max !== null) next = Math.min(max, next);
    next = Math.round(next * 100) / 100;
    Promise.resolve(
      this._hass.callService("climate", "set_temperature", { entity_id: entityId, temperature: next })
    ).catch((error) => {
      this.dispatchEvent(
        new CustomEvent("hass-notification", {
          detail: { message: error?.message || "Sollwert konnte nicht gesetzt werden." },
          bubbles: true,
          composed: true,
        })
      );
    });
  }

  static getConfigElement() {
    return document.createElement("room-climate-card-editor");
  }

  static getStubConfig(hass) {
    return {
      mode: "detailed",
      columns: 2,
      show_all_rooms: true,
      room_entities: [],
    };
  }

  setConfig(config) {
    this._forceRender = true;
    this.config = {
      mode: "detailed",
      columns: 2,
      outside_absolute_humidity: "",
      outside_weather: "",
      sun_entity: "",
      show_all_rooms: true,
      room_entities: [],
      rooms: [],
      ...config,
    };

    this.ensureOutsideForecast();
    if (this._hass) this.scheduleRender();
  }

  set hass(hass) {
    const previous = this._hass;
    this._hass = hass;
    this.ensureOutsideForecast();
    // Home Assistant pushes a new hass object for every state change in the
    // whole installation. Only re-render when one of our entities changed.
    if (
      previous &&
      !this._forceRender &&
      !this.isLegacyConfig() &&
      !this.hasRelevantChange(previous, hass)
    ) {
      return;
    }
    this._forceRender = false;
    this.getRelevantEntityIds(hass);
    this.scheduleRender();
  }

  getRelevantEntityIds(hass) {
    const states = hass?.states || {};
    const count = Object.keys(states).length;
    if (!this._relevantEntityIds || this._relevantStatesCount !== count) {
      this._relevantStatesCount = count;
      this._relevantEntityIds = Object.entries(states)
        .filter(([entityId, stateObj]) =>
          stateObj?.attributes?.managed_by === "room_climate" || this.isManagedScoreEntity(entityId, stateObj)
        )
        .map(([entityId]) => entityId);
      // Heating control entities of the rooms are shown live in the room chips.
      const heatingIds = new Set();
      for (const entityId of this._relevantEntityIds) {
        const control = states[entityId]?.attributes?.heating_control;
        if (control?.climate_entity) heatingIds.add(control.climate_entity);
        if (control?.status_entity) heatingIds.add(control.status_entity);
      }
      this._relevantEntityIds = [...new Set([...this._relevantEntityIds, ...heatingIds])];
    }
    return this._relevantEntityIds;
  }

  hasRelevantChange(previous, next) {
    if (previous.states === next.states) return false;
    const previousCount = this._relevantStatesCount;
    const ids = this.getRelevantEntityIds(next);
    if (previousCount !== this._relevantStatesCount) return true;
    return ids.some((entityId) => previous.states?.[entityId] !== next.states?.[entityId]);
  }

  escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  disconnectedCallback() {
    this.clearOutsideForecastSubscription();
  }

  scheduleRender() {
    if (this._renderScheduled) return;
    this._renderScheduled = true;
    requestAnimationFrame(() => {
      this._renderScheduled = false;
      this.render();
    });
  }

  isLegacyConfig() {
    return Array.isArray(this.config?.rooms) && this.config.rooms.length > 0;
  }

  isManagedScoreEntity(entityId, stateObj) {
    if (!entityId.startsWith("sensor.")) return false;
    const attrs = stateObj?.attributes || {};
    // Score sensors are recognised by their attributes, so renamed entity IDs
    // keep working. The recommendation sensor has no level_class attribute.
    if (attrs.managed_by === "room_climate") return "level_class" in attrs;
    if (!entityId.endsWith("_score")) return false;

    return Boolean(
      attrs.room_type ||
      attrs.room_id ||
      attrs.room_name ||
      attrs.description ||
      attrs.recommendation ||
      attrs.next_ventilation_window ||
      attrs.solar_exposure ||
      typeof attrs.window_open === "boolean"
    );
  }

  getManagedScoreEntities() {
    const states = Object.entries(this._hass?.states || {});
    const showAllRooms = this.config?.show_all_rooms !== false;
    const selectedEntities = Array.isArray(this.config?.room_entities) ? this.config.room_entities.filter(Boolean) : [];
    const selectedSet = new Set(selectedEntities);

    const entities = states
      .filter(([entityId, stateObj]) => this.isManagedScoreEntity(entityId, stateObj))
      .sort(([, a], [, b]) => {
        const nameA = String(a?.attributes?.friendly_name || a?.entity_id || "");
        const nameB = String(b?.attributes?.friendly_name || b?.entity_id || "");
        return nameA.localeCompare(nameB, "de");
      });

    if (showAllRooms || !selectedSet.size) {
      return entities;
    }

    return entities.filter(([entityId]) => selectedSet.has(entityId));
  }

  getManagedRoomName(entityId, stateObj) {
    const attrs = stateObj?.attributes || {};
    if (attrs.room_name) return String(attrs.room_name);
    const friendlyName = String(attrs.friendly_name || "").trim();
    if (friendlyName) {
      return friendlyName.replace(/^room climate\s+/i, "").replace(/\s+score$/i, "").trim();
    }

    const objectId = entityId.split(".")[1] || "";
    return objectId
      .replace(/^room_climate_/i, "")
      .replace(/_score$/i, "")
      .split("_")
      .filter(Boolean)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(" ");
  }

  get locale() {
    return this._hass?.locale?.language || this._hass?.language || "de";
  }

  fmt(value, digits = 1) {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return "–";
    return new Intl.NumberFormat(this.locale, {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }).format(Number(value));
  }

  num(value) {
    if (value === null || value === undefined || value === "") return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }

  getManagedRooms() {
    return this.getManagedScoreEntities().map(([entityId, stateObj]) => {
      const attrs = stateObj?.attributes || {};
      const rawScore = stateObj?.state;
      const score = rawScore === null || rawScore === undefined || rawScore === "" ? NaN : Number(rawScore);
      const esc = (value) => this.escapeHtml(value);
      const hasScore = Number.isFinite(score);
      const levelClass = attrs.level_class || "unknown";
      const roomName = this.getManagedRoomName(entityId, stateObj);
      // The integration starts descriptions with "<Raum>: "; the tile shows the name already.
      let description = String(attrs.description || "");
      if (description.startsWith(`${roomName}: `)) {
        description = description.slice(roomName.length + 2);
        description = description.charAt(0).toUpperCase() + description.slice(1);
      }

      return {
        entityId,
        name: esc(roomName),
        score: hasScore ? score : null,
        scoreText: hasScore ? String(Math.round(score)) : "–",
        level: {
          label: esc(attrs.level || "Unbekannt"),
          cls: `rc-level-${esc(levelClass)}`,
          rank: levelClass,
        },
        description: esc(description),
        temperature: this.num(attrs.temperature),
        humidity: this.num(attrs.humidity),
        absoluteHumidity: this.num(attrs.inside_absolute_humidity),
        dehumidifyAdvice: esc(attrs.dehumidify_advice || ""),
        dehumidifyLevel: attrs.dehumidify_level || null,
        coolingAdvice: esc(attrs.cooling_advice || ""),
        coolingLevel: attrs.cooling_level || null,
        freshAirAdvice: esc(attrs.fresh_air_advice || ""),
        freshAirLevel: attrs.fresh_air_level || null,
        co2: this.num(attrs.co2),
        hoursSinceAired: this.num(attrs.hours_since_aired),
        co2Level: attrs.co2_level || null,
        nextWindow: esc(attrs.next_ventilation_window || ""),
        windowKnown: typeof attrs.window_open === "boolean",
        windowOpen: attrs.window_open === true,
        orientationLabel: attrs.window_orientation ? esc(attrs.window_orientation) : null,
        solarExposure: esc(attrs.solar_exposure || ""),
        windEffect: esc(attrs.wind_effect || ""),
        closeWindow: attrs.close_window === true,
        closeWindowReason: esc(attrs.close_window_reason || ""),
        closeCover: attrs.close_cover === true,
        closeCoverReason: esc(attrs.close_cover_reason || ""),
        moldRisk: attrs.mold_risk || null,
        moldActive: attrs.mold_risk_active ?? attrs.mold_risk === "high",
        moldReason: esc(attrs.mold_risk_reason || ""),
        wallHumidity: this.num(attrs.wall_surface_humidity),
        heatingActive: attrs.heating_active === true,
        heatingTarget: this.num(attrs.heating_target_temperature),
        heatingControl: attrs.heating_control || null,
        reduceHeating: attrs.reduce_heating === true,
        reduceHeatingReason: esc(attrs.reduce_heating_reason || ""),
        dataQuality: attrs.data_quality || "good",
        comfort: {
          tempMin: this.num(attrs.comfort_temperature_min),
          tempMax: this.num(attrs.comfort_temperature_max),
          humidityMin: this.num(attrs.comfort_humidity_min),
          humidityMax: this.num(attrs.comfort_humidity_max),
          season: attrs.humidity_target_season || null,
        },
      };
    });
  }

  getManagedOverview() {
    const overview = Object.values(this._hass?.states || {}).find(
      (stateObj) => stateObj?.attributes?.managed_by === "room_climate" && stateObj?.attributes?.day_type
    );
    if (!overview) return null;

    const attrs = overview.attributes || {};
    const actions = Array.isArray(attrs.actions) ? attrs.actions : [];
    return {
      dayType: this.escapeHtml(attrs.day_type || overview.state),
      icon: this.escapeHtml(attrs.icon || "mdi:weather-partly-cloudy"),
      high: this.num(attrs.forecast_high),
      low: this.num(attrs.forecast_low),
      // Older versions do not expose has_actions; fall back to the counters.
      hasActions:
        attrs.has_actions === true ||
        (attrs.has_actions === undefined &&
          Boolean(attrs.ventilate_count || attrs.close_window_count || attrs.close_cover_count)),
      actions: actions.map((action) => this.escapeHtml(action)),
    };
  }

  getManagedHouseVentilation() {
    const states = Object.values(this._hass?.states || {});
    const current = states.find(
      (stateObj) => stateObj?.attributes?.managed_by === "room_climate" && stateObj?.attributes?.house_ventilation === true
    );
    const nextWindow = states.find(
      (stateObj) => stateObj?.attributes?.managed_by === "room_climate" && stateObj?.attributes?.ventilation_window === true
    );
    if (!current && !nextWindow) return null;

    const currentAttrs = current?.attributes || {};
    const windowAttrs = nextWindow?.attributes || {};
    const esc = (value) => this.escapeHtml(value);
    const toneByColor = { green: "ok", amber: "warn", orange: "warn", blue: "info", grey: "muted" };
    return {
      // Since 0.4 the state is a stable key; the display text is in "title".
      title: esc(currentAttrs.title || current?.state || "Lüftung wird bewertet"),
      icon: esc(currentAttrs.icon || "mdi:air-filter"),
      tone: toneByColor[currentAttrs.color] || "info",
      reason: esc(currentAttrs.reason || ""),
      insideHumidity: this.num(currentAttrs.inside_absolute_humidity),
      outsideHumidity: this.num(currentAttrs.outside_absolute_humidity),
      duration: this.num(currentAttrs.duration_minutes),
      sessionDetail: esc(currentAttrs.session_detail || ""),
      recommendedRooms: (currentAttrs.recommended_rooms || []).map(esc),
      windowAvailable: windowAttrs.available === true,
      windowTitle: esc(nextWindow?.state || "Kein Lüftungsfenster"),
      windowReason: esc(windowAttrs.reason || "Wetterdaten werden aktualisiert."),
      expectedHumidity: this.num(windowAttrs.expected_absolute_humidity),
      expectedTemperature: this.num(windowAttrs.expected_temperature),
    };
  }

  managedHeaderHtml() {
    const overview = this.getManagedOverview();
    const title = this.escapeHtml(this.config.title || "Raumklima");
    const range = overview && overview.high !== null
      ? `${this.fmt(overview.low, 0)}–${this.fmt(overview.high, 0)} °C`
      : "";
    return `
      <div class="rc-header">
        <div class="rc-title">${title}</div>
        ${overview ? `
          <div class="rc-day" title="Tageslage für die nächsten 24 Stunden">
            <ha-icon icon="${overview.icon}"></ha-icon>
            <span>${overview.dayType}${range ? ` · ${range}` : ""}</span>
          </div>` : ""}
      </div>
    `;
  }

  managedStatusHtml() {
    const ventilation = this.getManagedHouseVentilation();
    const overview = this.getManagedOverview();
    if (!ventilation && !overview) return "";

    let houseHtml = "";
    if (ventilation) {
      const meta = [
        ventilation.insideHumidity !== null && ventilation.outsideHumidity !== null
          ? `Feuchte innen ${this.fmt(ventilation.insideHumidity)} · außen ${this.fmt(ventilation.outsideHumidity)} g/m³`
          : "",
        ventilation.duration !== null ? `ca. ${this.fmt(ventilation.duration, 0)} Min.` : "",
        ventilation.recommendedRooms.length ? `Räume: ${ventilation.recommendedRooms.join(", ")}` : "",
      ].filter(Boolean).join(" · ");
      const windowMeta = [
        ventilation.expectedTemperature !== null ? `außen ca. ${this.fmt(ventilation.expectedTemperature)} °C` : "",
        ventilation.expectedHumidity !== null ? `${this.fmt(ventilation.expectedHumidity)} g/m³` : "",
      ].filter(Boolean).join(" · ");
      houseHtml = `
        <div class="rc-status rc-tone-${ventilation.tone}">
          <ha-icon icon="${ventilation.icon}"></ha-icon>
          <div class="rc-status-body">
            <div class="rc-status-title">${ventilation.title}</div>
            ${ventilation.reason ? `<div class="rc-status-text">${ventilation.reason}</div>` : ""}
            ${ventilation.sessionDetail ? `<div class="rc-status-text">${ventilation.sessionDetail}</div>` : ""}
            ${meta ? `<div class="rc-status-meta">${meta}</div>` : ""}
          </div>
        </div>
        <div class="rc-window ${ventilation.windowAvailable ? "rc-window--available" : ""}">
          <ha-icon icon="mdi:clock-check-outline"></ha-icon>
          <div class="rc-status-body">
            <div class="rc-window-label">Nächstes Lüftungsfenster</div>
            <div class="rc-window-value">${ventilation.windowTitle}</div>
            <div class="rc-status-meta">${ventilation.windowAvailable ? windowMeta : ventilation.windowReason}</div>
          </div>
        </div>
      `;
    }

    const actionsHtml = overview && overview.hasActions && overview.actions.length
      ? `
        <div class="rc-todo">
          <div class="rc-todo-title">Heute zu tun</div>
          <ul>${overview.actions.map((action) => `<li>${action}</li>`).join("")}</ul>
        </div>`
      : "";
    return `<div class="rc-status-grid">${houseHtml}</div>${actionsHtml}`;
  }

  getState(entity) {
    return entity && this._hass?.states?.[entity] ? this._hass.states[entity].state : null;
  }

  getAttributes(entity) {
    return entity && this._hass?.states?.[entity] ? this._hass.states[entity].attributes || {} : {};
  }

  getOutsideWeatherMetrics() {
    const entityId = this.config?.outside_weather;
    if (!entityId) {
      return {
        temperature: null,
        humidity: null,
        windSpeed: null,
        windBearing: null,
      };
    }

    const stateObj = this._hass?.states?.[entityId];
    const attrs = stateObj?.attributes || {};
    const temperature = Number(attrs.temperature);
    const humidity = Number(attrs.humidity);
    const windSpeed = Number(attrs.wind_speed);
    const windBearing = Number(attrs.wind_bearing);
    const cloudCoverage = Number(attrs.cloud_coverage);

    return {
      temperature: Number.isFinite(temperature) ? temperature : null,
      humidity: Number.isFinite(humidity) ? humidity : null,
      windSpeed: Number.isFinite(windSpeed) ? windSpeed : null,
      windBearing: Number.isFinite(windBearing) ? windBearing : null,
      cloudCoverage: Number.isFinite(cloudCoverage) ? cloudCoverage : null,
    };
  }

  getSunMetrics() {
    const entityId = this.config?.sun_entity;
    if (!entityId) {
      return {
        azimuth: null,
        elevation: null,
        aboveHorizon: false,
      };
    }

    const stateObj = this._hass?.states?.[entityId];
    const attrs = stateObj?.attributes || {};
    const azimuth = Number(attrs.azimuth);
    const elevation = Number(attrs.elevation);

    return {
      azimuth: Number.isFinite(azimuth) ? azimuth : null,
      elevation: Number.isFinite(elevation) ? elevation : null,
      aboveHorizon: stateObj?.state === "above_horizon",
    };
  }

  clearOutsideForecastSubscription() {
    if (typeof this._outsideForecastUnsubscribe === "function") {
      this._outsideForecastUnsubscribe();
    }

    this._outsideForecastUnsubscribe = null;
    this._outsideForecastRequestId += 1;
    this._outsideForecastLastRequestAt = 0;
  }

  normalizeForecastEntries(forecast) {
    if (!Array.isArray(forecast)) return [];

    return forecast
      .map((entry) => ({
        datetime: entry?.datetime || entry?.datetime_iso || entry?.time || null,
        temperature: Number(entry?.temperature),
        humidity: Number(entry?.humidity),
        windSpeed: Number(entry?.wind_speed),
      }))
      .filter((entry) => entry.datetime && Number.isFinite(entry.temperature));
  }

  extractForecastEntries(payload, entityId) {
    if (Array.isArray(payload)) {
      return this.normalizeForecastEntries(payload);
    }

    if (!payload || typeof payload !== "object") {
      return [];
    }

    if (Array.isArray(payload.forecast)) {
      return this.normalizeForecastEntries(payload.forecast);
    }

    if (entityId && Array.isArray(payload?.[entityId]?.forecast)) {
      return this.normalizeForecastEntries(payload[entityId].forecast);
    }

    return [];
  }

  setOutsideForecast(entityId, payload) {
    const forecast = this.extractForecastEntries(payload, entityId);
    this._outsideForecastEntityId = entityId;
    this._outsideForecast = forecast;
    this.scheduleRender();
  }

  async requestOutsideForecast(entityId, requestId) {
    const connection = this._hass?.connection;
    if (!connection?.subscribeMessage) {
      return false;
    }

    try {
      const unsubscribe = await connection.subscribeMessage(
        (message) => {
          if (requestId !== this._outsideForecastRequestId || this.config?.outside_weather !== entityId) return;
          this.setOutsideForecast(entityId, message);
        },
        {
          type: "weather/subscribe_forecast",
          forecast_type: "hourly",
          entity_id: entityId,
        }
      );

      if (requestId !== this._outsideForecastRequestId || this.config?.outside_weather !== entityId) {
        if (typeof unsubscribe === "function") {
          unsubscribe();
        }
        return false;
      }

      this._outsideForecastUnsubscribe = unsubscribe;
      return true;
    } catch (_error) {
      return false;
    }
  }

  ensureOutsideForecast() {
    const entityId = this.config?.outside_weather;
    if (!entityId) {
      this.clearOutsideForecastSubscription();
      this._outsideForecast = [];
      this._outsideForecastEntityId = null;
      return;
    }

    if (this._outsideForecastEntityId === entityId && (this._outsideForecast.length || this._outsideForecastUnsubscribe)) {
      return;
    }

    this.clearOutsideForecastSubscription();
    this._outsideForecast = [];
    this._outsideForecastEntityId = entityId;

    const stateForecast = this.extractForecastEntries(this.getAttributes(entityId), entityId);
    if (stateForecast.length) {
      this._outsideForecast = stateForecast;
    }

    if (Date.now() - this._outsideForecastLastRequestAt < 15000) {
      return;
    }

    this._outsideForecastLastRequestAt = Date.now();
    const requestId = this._outsideForecastRequestId;
    this.requestOutsideForecast(entityId, requestId);
  }

  getOutsideForecast() {
    const entityId = this.config?.outside_weather;
    if (!entityId) return [];

    if (this._outsideForecastEntityId === entityId && this._outsideForecast.length) {
      return this._outsideForecast;
    }

    return this.extractForecastEntries(this.getAttributes(entityId), entityId);
  }

  formatForecastTime(datetimeValue) {
    const date = new Date(datetimeValue);
    if (Number.isNaN(date.getTime())) return null;

    return date.toLocaleTimeString("de-DE", {
      hour: "2-digit",
      minute: "2-digit",
      timeZone: "Europe/Berlin",
    });
  }

  getRecommendedCoolTempThreshold(room) {
    const profile = this.getRoomProfile(room);
    const solarExposure = this.getSolarExposure(room);
    let threshold = Math.min(profile.tempMax + 4, 26);

    if (solarExposure.level === "direct") {
      threshold -= 1.5;
    } else if (solarExposure.level === "indirect") {
      threshold -= 0.5;
    }

    return Math.max(20, threshold);
  }

  getOrientationAzimuth(orientation) {
    const map = {
      n: 0,
      no: 45,
      ne: 45,
      o: 90,
      e: 90,
      so: 135,
      se: 135,
      s: 180,
      sw: 225,
      w: 270,
      nw: 315,
    };

    return map[String(orientation || "").toLowerCase()] ?? null;
  }

  getAngularDifference(a, b) {
    const diff = Math.abs(a - b) % 360;
    return diff > 180 ? 360 - diff : diff;
  }

  getSolarExposure(room) {
    const orientation = String(room.window_orientation || "").toLowerCase();
    const facadeAzimuth = this.getOrientationAzimuth(orientation);
    const sun = this.getSunMetrics();
    const outsideWeather = this.getOutsideWeatherMetrics();

    if (facadeAzimuth === null || !sun.aboveHorizon || sun.azimuth === null || sun.elevation === null || sun.elevation < 8) {
      return { level: "none", label: "kein relevanter Sonneneintrag" };
    }

    const angleDiff = this.getAngularDifference(sun.azimuth, facadeAzimuth);
    const cloudCoverage = outsideWeather.cloudCoverage;
    const heavyClouds = cloudCoverage !== null && cloudCoverage >= 85;
    const moderateClouds = cloudCoverage !== null && cloudCoverage >= 65;

    if (angleDiff <= 65 && sun.elevation >= 12 && !heavyClouds) {
      return {
        level: moderateClouds ? "indirect" : "direct",
        label: moderateClouds ? "leichter Sonneneintrag" : "direkter Sonneneintrag",
      };
    }

    if (angleDiff <= 95 && sun.elevation >= 10 && !heavyClouds) {
      return { level: "indirect", label: "leichter Sonneneintrag" };
    }

    return { level: "none", label: "kein relevanter Sonneneintrag" };
  }

  getNextCoolingWindow(room) {
    const threshold = this.getRecommendedCoolTempThreshold(room);
    const forecast = this.getOutsideForecast();
    const now = Date.now();
    const next = forecast.find((entry) => {
      if (!Number.isFinite(entry.temperature) || entry.temperature > threshold) {
        return false;
      }

      const entryTime = new Date(entry.datetime).getTime();
      return Number.isNaN(entryTime) || entryTime >= now;
    });

    if (!next) {
      return { threshold, timeText: null };
    }

    return {
      threshold,
      timeText: this.formatForecastTime(next.datetime),
    };
  }

  getNextVentilationWindowLine(room, coolingAdvice) {
    if (!room.window || !coolingAdvice || coolingAdvice.level === "cooling" || coolingAdvice.level === "open") {
      return null;
    }

    const coolingWindow = this.getNextCoolingWindow(room);
    if (!coolingWindow.timeText) {
      return `🕒 Nächstes Lüftungsfenster: sobald die Außentemperatur unter ${coolingWindow.threshold
        .toFixed(1)
        .replace(".", ",")} °C fällt.`;
    }

    return `🕒 Nächstes Lüftungsfenster: frühestens ab ${coolingWindow.timeText} Uhr, wenn die Außentemperatur unter ${coolingWindow.threshold
      .toFixed(1)
      .replace(".", ",")} °C fällt.`;
  }

  getNumber(entity) {
    const value = parseFloat(this.getState(entity));
    return Number.isFinite(value) ? value : null;
  }

  getRoomProfile(room) {
    const profiles = {
      living: {
        label: "Wohnraum",
        humidityMin: 40,
        humidityMax: 55,
        tempMin: 16,
        tempMax: 22,
        ventModerateDiff: 1.0,
        ventStrongDiff: 1.5,
      },
      bedroom: {
        label: "Schlafzimmer",
        humidityMin: 40,
        humidityMax: 55,
        tempMin: 16,
        tempMax: 20,
        ventModerateDiff: 0.8,
        ventStrongDiff: 1.2,
      },
      child: {
        label: "Kinderzimmer",
        humidityMin: 40,
        humidityMax: 55,
        tempMin: 16,
        tempMax: 22,
        ventModerateDiff: 1.0,
        ventStrongDiff: 1.4,
      },
      bathroom: {
        label: "Badezimmer",
        humidityMin: 50,
        humidityMax: 65,
        tempMin: 20,
        tempMax: 23,
        ventModerateDiff: 0.6,
        ventStrongDiff: 1.0,
      },
      kitchen: {
        label: "Küche",
        humidityMin: 45,
        humidityMax: 60,
        tempMin: 18,
        tempMax: 20,
        ventModerateDiff: 0.8,
        ventStrongDiff: 1.3,
      },
      basement: {
        label: "Keller",
        humidityMin: 50,
        humidityMax: 65,
        tempMin: 10,
        tempMax: 15,
        ventModerateDiff: 1.5,
        ventStrongDiff: 2.0,
      },
      office: {
        label: "Büro",
        humidityMin: 40,
        humidityMax: 55,
        tempMin: 18,
        tempMax: 22,
        ventModerateDiff: 1.0,
        ventStrongDiff: 1.5,
      },
      default: {
        label: "Standard",
        humidityMin: 40,
        humidityMax: 55,
        tempMin: 18,
        tempMax: 22,
        ventModerateDiff: 1.0,
        ventStrongDiff: 1.5,
      },
    };

    return profiles[room.room_type] || profiles.default;
  }

  formatOrientationLabel(orientation) {
    const map = {
      N: "Nord",
      NO: "Nordost",
      O: "Ost",
      SO: "Südost",
      S: "Süd",
      SW: "Südwest",
      W: "West",
      NW: "Nordwest",
    };

    return map[String(orientation || "").toUpperCase()] || null;
  }

  getVentilationContext(room) {
    const profile = this.getRoomProfile(room);
    const insideTemp = this.getNumber(room.temperature);
    const insideRel = this.getNumber(room.humidity);
    const insideAbs = this.getNumber(room.inside_absolute_humidity);
    const outsideAbs = this.getNumber(room.outside_absolute_humidity || this.config.outside_absolute_humidity);
    const outsideWeather = this.getOutsideWeatherMetrics();
    const outsideTemp = outsideWeather.temperature;
    const outsideWind = outsideWeather.windSpeed;
    const outsideWindBearing = outsideWeather.windBearing;
    const solarExposure = this.getSolarExposure(room);
    const windDurationAdjustment = this.getWindDurationAdjustment(room, outsideWind, outsideWindBearing);
    const windCoolingBonus = this.getWindCoolingBonus(room, outsideWind, outsideWindBearing);
    const hasWindowSensor = Boolean(room.window);
    const windowState = this.getState(room.window);
    const windowOpen = ["on", "open", "tilted"].includes(windowState);
    const humidityHigh = insideRel !== null && insideRel >= profile.humidityMax;
    const humidityVeryHigh = insideRel !== null && insideRel >= profile.humidityMax + 5;
    const humidityTooDry = insideRel !== null && insideRel < Math.max(profile.humidityMin - 5, 35);
    const moderateDiff = profile.ventModerateDiff ?? 1.0;
    const strongDiff = profile.ventStrongDiff ?? 1.5;
    const diff = insideAbs !== null && outsideAbs !== null ? insideAbs - outsideAbs : null;
    const coolingDelta = insideTemp !== null && outsideTemp !== null ? insideTemp - outsideTemp : null;
    const requiredCoolingDelta = Math.max(1, 2 + (solarExposure.level === "direct" ? 1 : solarExposure.level === "indirect" ? 0.5 : 0) - windCoolingBonus);
    const strongCoolingDelta = Math.max(requiredCoolingDelta + 1.5, 4 + (solarExposure.level === "direct" ? 1 : solarExposure.level === "indirect" ? 0.5 : 0) - windCoolingBonus);
    const canCool = coolingDelta !== null && insideTemp >= 27 && coolingDelta >= requiredCoolingDelta;
    const strongCooling = coolingDelta !== null && insideTemp >= 29 && coolingDelta >= strongCoolingDelta;

    return {
      profile,
      insideTemp,
      insideRel,
      insideAbs,
      outsideAbs,
      outsideTemp,
      outsideWind,
      outsideWindBearing,
      solarExposure,
      windDurationAdjustment,
      windCoolingBonus,
      hasWindowSensor,
      windowState,
      windowOpen,
      humidityHigh,
      humidityVeryHigh,
      humidityTooDry,
      moderateDiff,
      strongDiff,
      diff,
      coolingDelta,
      requiredCoolingDelta,
      canCool,
      strongCooling,
    };
  }

  calculateDehumidifyAdvice(room) {
    const ctx = this.getVentilationContext(room);

    if (!ctx.hasWindowSensor) {
      return null;
    }

    if (ctx.windowOpen) {
      return { icon: "🪟", level: "open", text: "Fenster ist bereits offen" };
    }

    if (ctx.insideRel === null) {
      return { icon: "❓", level: "unknown", text: "Luftfeuchtigkeit nicht verfügbar" };
    }

    if (ctx.humidityTooDry) {
      return {
        icon: "🏜️",
        level: "dry",
        text: `Luft zu trocken (${ctx.insideRel.toFixed(0)} %)`,
      };
    }

    if (ctx.insideAbs === null || ctx.outsideAbs === null) {
      if (ctx.humidityVeryHigh) {
        return {
          icon: "💧",
          level: "observe",
          text: "Raum ist feucht, aber ohne Innen-/Außenvergleich keine sichere Entfeuchtungsaussage",
        };
      }

      return { icon: "🌬️", level: "neutral", text: "Fenster geschlossen halten. Für Entfeuchtung fehlt aktuell ein belastbarer Außenvergleich." };
    }

    const duration = this.getVentilationDuration(
      room,
      ctx.diff,
      Number.isFinite(ctx.outsideWind) ? ctx.outsideWind : null,
      ctx.windDurationAdjustment,
    );

    if (ctx.humidityVeryHigh && ctx.diff >= ctx.strongDiff) {
      return {
        icon: "💨",
        level: "recommended",
        text: `Entfeuchten sinnvoll, ca. ${duration} Min.`,
      };
    }

    if (ctx.humidityHigh && ctx.diff >= ctx.moderateDiff) {
      return {
        icon: "💨",
        level: "short",
        text: `Leichtes Entfeuchten sinnvoll, ca. ${duration} Min.`,
      };
    }

    if (ctx.humidityHigh && ctx.diff <= 0.3) {
      return { icon: "⛔", level: "avoid", text: "Nicht sinnvoll - außen kaum trockener" };
    }

    if (ctx.humidityHigh) {
      return {
        icon: "ℹ️",
        level: "observe",
        text: "Feuchte erhöht, aber aktuell kein klarer Entfeuchtungsvorteil",
      };
    }

    return { icon: "🌬️", level: "neutral", text: "Fenster geschlossen halten. Eine Entfeuchtung durch Lüften ist aktuell nicht nötig." };
  }

  calculateCoolingAdvice(room) {
    const ctx = this.getVentilationContext(room);
    const coolingWindow = this.getNextCoolingWindow(room);

    if (!ctx.hasWindowSensor) {
      return null;
    }

    if (ctx.windowOpen) {
      return { icon: "🪟", level: "open", text: "Fenster ist bereits offen" };
    }

    if (ctx.insideTemp === null || ctx.outsideTemp === null || ctx.coolingDelta === null) {
      return { icon: "🌡️", level: "neutral", text: "Fenster geschlossen halten. Für Abkühlung fehlt aktuell ein belastbarer Außenvergleich." };
    }

    if (!ctx.canCool) {
      const sunText =
        ctx.solarExposure.level === "direct"
          ? " Zusätzlicher Sonneneintrag spricht aktuell ebenfalls gegen Lüften."
          : ctx.solarExposure.level === "indirect"
            ? " Leichter Sonneneintrag bremst die Abkühlung zusätzlich."
            : "";
      return {
        icon: "🌡️",
        level: "neutral",
        text: `Fenster geschlossen halten. Außenluft bringt derzeit keine nennenswerte Abkühlung.${sunText}`,
      };
    }

    const duration = this.getCoolingDuration(
      ctx.coolingDelta,
      Number.isFinite(ctx.outsideWind) ? ctx.outsideWind : null,
      ctx.windDurationAdjustment,
    );

    if (ctx.strongCooling && (ctx.diff === null || ctx.diff > -1.0)) {
      return { icon: "🧊", level: "cooling", text: `Fenster öffnen. Abkühlen ist jetzt sinnvoll, ca. ${duration} Min.` };
    }

    if (ctx.diff !== null && ctx.diff <= -1.5) {
      return { icon: "💧", level: "observe", text: `Fenster nur kurz öffnen. Abkühlung ist möglich, aber außen ist es deutlich feuchter (${duration} Min.).` };
    }

    return { icon: "🧊", level: "cooling", text: `Fenster kurz öffnen. Leichtes Abkühlen ist sinnvoll, ca. ${duration} Min.` };
  }

  calculateVentilation(room) {
    const dehumidify = this.calculateDehumidifyAdvice(room);
    const cooling = this.calculateCoolingAdvice(room);

    if (!dehumidify && !cooling) {
      return null;
    }

    if (dehumidify?.level === "recommended" || dehumidify?.level === "short") {
      return dehumidify;
    }

    if (cooling?.level === "cooling") {
      return cooling;
    }

    if (dehumidify?.level === "avoid" || dehumidify?.level === "dry") {
      return dehumidify;
    }

    return dehumidify || cooling;
  }

  getVentilationDuration(room, diff, windSpeed = null, windAdjustment = 0) {
    let duration;
    switch (room.room_type) {
      case "bathroom":
        if (diff >= 4) duration = 5;
        else if (diff >= 2.5) duration = 7;
        else if (diff >= 1.5) duration = 10;
        else duration = 12;
        break;
      case "kitchen":
        if (diff >= 3) duration = 5;
        else if (diff >= 2) duration = 7;
        else if (diff >= 1) duration = 10;
        else duration = 12;
        break;
      case "bedroom":
        if (diff >= 3) duration = 6;
        else if (diff >= 2) duration = 8;
        else if (diff >= 1) duration = 10;
        else duration = 12;
        break;
      case "basement":
        if (diff >= 4) duration = 7;
        else if (diff >= 3) duration = 10;
        else if (diff >= 2) duration = 12;
        else duration = 15;
        break;
      default:
        if (diff >= 4) duration = 5;
        else if (diff >= 3) duration = 7;
        else if (diff >= 2) duration = 10;
        else duration = 12;
        break;
    }

    if (windSpeed !== null) {
      if (windSpeed >= 20) duration -= 2;
      else if (windSpeed >= 12) duration -= 1;
      else if (windSpeed <= 5) duration += 1;
    }

    duration += windAdjustment;

    return Math.max(3, duration);
  }

  getCoolingDuration(coolingDelta, windSpeed = null, windAdjustment = 0) {
    let duration;
    if (coolingDelta >= 8) duration = 15;
    else if (coolingDelta >= 6) duration = 12;
    else if (coolingDelta >= 4) duration = 10;
    else duration = 8;

    if (windSpeed !== null) {
      if (windSpeed >= 20) duration -= 2;
      else if (windSpeed >= 12) duration -= 1;
      else if (windSpeed <= 5) duration += 1;
    }

    duration += windAdjustment;

    return Math.max(5, duration);
  }

  getWindAngle(room, windBearing) {
    const orientation = String(room.window_orientation || "").toUpperCase();
    const facadeAzimuth = {
      N: 0,
      NO: 45,
      O: 90,
      SO: 135,
      S: 180,
      SW: 225,
      W: 270,
      NW: 315,
    }[orientation];
    if (!Number.isFinite(facadeAzimuth) || !Number.isFinite(windBearing)) {
      return null;
    }

    return this.getAngularDifference(windBearing, facadeAzimuth);
  }

  getWindDurationAdjustment(room, windSpeed, windBearing) {
    const windAngle = this.getWindAngle(room, windBearing);
    if (windAngle === null || windSpeed === null || windSpeed < 3) {
      return 0;
    }

    if (windAngle <= 60) {
      return windSpeed >= 16 ? -2 : -1;
    }

    if (windAngle <= 110) {
      return windSpeed >= 12 ? -1 : 0;
    }

    if (windAngle >= 150 && windSpeed >= 12) {
      return 1;
    }

    return 0;
  }

  getWindCoolingBonus(room, windSpeed, windBearing) {
    const windAngle = this.getWindAngle(room, windBearing);
    if (windAngle === null || windSpeed === null || windSpeed < 5) {
      return 0;
    }

    if (windAngle <= 60) {
      return windSpeed >= 16 ? 0.8 : 0.4;
    }

    if (windAngle <= 110) {
      return windSpeed >= 12 ? 0.3 : 0;
    }

    if (windAngle >= 150 && windSpeed >= 16) {
      return -0.3;
    }

    return 0;
  }

  getWindEffectText(room, windSpeed, windBearing) {
    const windAngle = this.getWindAngle(room, windBearing);
    if (windAngle === null || windSpeed === null || windBearing === null || windSpeed < 3) {
      return null;
    }

    const directions = ["Nord", "Nordost", "Ost", "Suedost", "Sued", "Suedwest", "West", "Nordwest"];
    const directionLabel = directions[Math.floor((((windBearing % 360) + 22.5) / 45)) % directions.length];

    let effect;
    if (windAngle <= 60) {
      effect = "guenstig";
    } else if (windAngle <= 110) {
      effect = "seitlich guenstig";
    } else if (windAngle >= 150) {
      effect = "eher unguenstig";
    } else {
      effect = "neutral";
    }

    return `aus ${directionLabel}, ${effect} bei ${windSpeed.toFixed(0)} km/h`;
  }

  calculateScore(room) {
    const scharlau = this.getState(room.scharlau);
    const humidex = this.normalizeHumidexState(this.getState(room.humidex));
    const dewpoint = this.getState(room.dewpoint);
    const simmer = this.getState(room.simmer);
    const temp = this.getNumber(room.temperature);
    const relHumidity = this.getNumber(room.humidity);
    const humidexValue = this.getNumber(room.humidex_value);
    const profile = this.getRoomProfile(room);

    const scharlauScore = {
      comfortable: 100,
      slightly_uncomfortable: 75,
      moderately_uncomfortable: 55,
      highly_uncomfortable: 30,
      outside_calculable_range: 70,
    };

    const humidexScore = {
      comfortable: 100,
      noticeable_discomfort: 65,
      evident_discomfort: 45,
      great_discomfort: 25,
      dangerous_discomfort: 10,
      heat_stroke: 0,
    };

    const dewpointScore = {
      dry: 90,
      very_comfortable: 100,
      comfortable: 95,
      ok_but_humid: 80,
      somewhat_uncomfortable: 60,
      quite_uncomfortable: 35,
      extremely_uncomfortable: 15,
      severely_high: 0,
    };

    const simmerScore = {
      cool: 90,
      slightly_cool: 95,
      comfortable: 100,
      slightly_warm: 78,
      increasing_discomfort: 58,
      extremely_warm: 35,
      danger_of_heatstroke: 15,
      extreme_danger_of_heatstroke: 5,
      circulatory_collapse_imminent: 0,
    };

    let score = Math.round(
      (scharlauScore[scharlau] ?? 70) * 0.25 +
        (humidexScore[humidex] ?? 70) * 0.25 +
        (dewpointScore[dewpoint] ?? 70) * 0.2 +
        (simmerScore[simmer] ?? 70) * 0.3
    );

    if (temp !== null) {
      if (temp >= 32) score -= 40;
      else if (temp >= 30) score -= 28;
      else if (temp >= 28) score -= 18;
      else if (temp >= 26) score -= 10;
      else if (temp <= 15) score -= 20;
      else if (temp <= 17) score -= 10;
    }

    if (humidexValue !== null) {
      if (humidexValue >= 40) score -= 35;
      else if (humidexValue >= 35) score -= 25;
      else if (humidexValue >= 30) score -= 15;
      else if (humidexValue >= 27) score -= 8;
    }

    if (relHumidity !== null) {
      if (relHumidity < Math.max(profile.humidityMin - 5, 35)) score -= 10;
      else if (relHumidity > profile.humidityMax + 10) score -= 18;
      else if (relHumidity > profile.humidityMax + 5) score -= 10;
    }

    return Math.max(0, Math.min(100, score));
  }

  getLevel(score) {
    if (score >= 90) return { icon: "🟢", label: "Ideal", cls: "rc-excellent" };
    if (score >= 75) return { icon: "😊", label: "Angenehm", cls: "rc-good" };
    if (score >= 60) return { icon: "🟡", label: "Okay", cls: "rc-medium" };
    if (score >= 45) return { icon: "🟠", label: "Belastend", cls: "rc-warning" };
    if (score >= 30) return { icon: "🔴", label: "Schlecht", cls: "rc-bad" };
    return { icon: "🚨", label: "Kritisch", cls: "rc-critical" };
  }

  getDisplayLevel(room, score) {
    const baseLevel = this.getLevel(score);
    const simmerState = this.getState(room.simmer);
    const temp = this.getNumber(room.temperature);
    const humidexValue = this.getNumber(room.humidex_value);

    if (
      simmerState === "circulatory_collapse_imminent" ||
      simmerState === "extreme_danger_of_heatstroke" ||
      (temp !== null && temp >= 34) ||
      (humidexValue !== null && humidexValue >= 40)
    ) {
      return { icon: "🚨", label: "Hitzekritisch", cls: "rc-critical" };
    }

    if (
      simmerState === "danger_of_heatstroke" ||
      simmerState === "extremely_warm" ||
      (temp !== null && temp >= 30) ||
      (humidexValue !== null && humidexValue >= 35)
    ) {
      return { icon: "🔴", label: "Stark wärmebelastet", cls: "rc-bad" };
    }

    if (
      simmerState === "increasing_discomfort" ||
      simmerState === "slightly_warm" ||
      (temp !== null && temp >= 28) ||
      (humidexValue !== null && humidexValue >= 30)
    ) {
      if (baseLevel.cls === "rc-excellent" || baseLevel.cls === "rc-good") {
        return { icon: "🟠", label: "Wärmebelastet", cls: "rc-warning" };
      }
    }

    return baseLevel;
  }

  getTempText(temp) {
    if (temp === null) return "nicht bekannt";
    if (temp < 20) return "etwas kühl";
    if (temp < 24) return "angenehm temperiert";
    if (temp < 27) return "etwas warm";
    if (temp < 29) return "warm";
    if (temp < 31) return "sehr warm";
    return "heiß";
  }

  getDewText(value) {
    return (
      {
        dry: "trocken",
        very_comfortable: "sehr angenehm",
        comfortable: "angenehm",
        ok_but_humid: "leicht schwül",
        somewhat_uncomfortable: "schwül",
        quite_uncomfortable: "deutlich schwül",
        extremely_uncomfortable: "sehr schwül",
        severely_high: "extrem schwül",
      }[value] ?? "nicht eindeutig"
    );
  }

  normalizeHumidexState(value) {
    if (value === "noticable_discomfort") return "noticeable_discomfort";
    return value;
  }

  getHumidexText(value) {
    const normalizedValue = this.normalizeHumidexState(value);
    return (
      {
        comfortable: "angenehm",
        noticeable_discomfort: "spürbar unangenehm",
        evident_discomfort: "deutlich unangenehm",
        great_discomfort: "stark belastend",
        dangerous_discomfort: "kritisch belastend",
        heat_stroke: "gefährlich",
      }[normalizedValue] ?? "nicht eindeutig"
    );
  }

  getSimmerText(value) {
    return (
      {
        cool: "kühl",
        slightly_cool: "leicht kühl",
        comfortable: "angenehm",
        slightly_warm: "leicht warm",
        increasing_discomfort: "zunehmend belastend",
        extremely_warm: "sehr warm",
        danger_of_heatstroke: "hitzekritisch",
        extreme_danger_of_heatstroke: "akut hitzekritisch",
        circulatory_collapse_imminent: "kreislaufkritisch",
      }[value] ?? "nicht eindeutig"
    );
  }

  getDescription(room, score, temp, dewText, humidexText) {
    const tempText = this.getTempText(temp);
    const humidexValue = this.getNumber(room.humidex_value);
    const relHumidity = this.getNumber(room.humidity);
    const profile = this.getRoomProfile(room);
    const simmerState = this.getState(room.simmer);
    const simmerText = this.getSimmerText(simmerState);

    if (temp !== null && temp >= 32) {
      return `Im ${room.name} ist es mit ${temp.toFixed(1)} °C stark überhitzt. Auch wenn die Luft ${dewText} wirkt, ist das Raumklima deutlich belastend und fühlt sich ${simmerText} an.`;
    }

    if (temp !== null && temp >= 29) {
      return `Im ${room.name} ist es mit ${temp.toFixed(1)} °C sehr warm. Das Raumklima ist trotz ${dewText}er Luft spürbar belastend und wirkt ${simmerText}.`;
    }

    if (simmerState === "danger_of_heatstroke" || simmerState === "extreme_danger_of_heatstroke" || simmerState === "circulatory_collapse_imminent") {
      return `Im ${room.name} ist die Hitzebelastung kritisch. Der Sommer-Simmer wirkt ${simmerText} und der Humidex ist ${humidexText}.`;
    }

    if (humidexValue !== null && humidexValue >= 35) {
      return `Im ${room.name} ist die Wärmebelastung deutlich erhöht. Der Humidex liegt bei ${humidexValue.toFixed(1)} und fühlt sich ${humidexText} an.`;
    }

    if (
      simmerState === "increasing_discomfort" ||
      simmerState === "slightly_warm" ||
      (humidexValue !== null && humidexValue >= 30) ||
      (temp !== null && temp >= 27)
    ) {
      return `Im ${room.name} ist es aktuell ${tempText}. Das Raumklima wirkt bereits leicht wärmebelastet, auch wenn die Luft ${dewText} erscheint.`;
    }

    if (relHumidity !== null && relHumidity < Math.max(profile.humidityMin - 5, 35)) {
      return `Im ${room.name} ist die Luft aktuell zu trocken (${relHumidity.toFixed(0)} %). Die Temperatur kann dabei trotzdem ${tempText} sein.`;
    }

    if (score >= 90) {
      return `Im ${room.name} herrscht derzeit ein nahezu ideales Raumklima. Temperatur und Luftfeuchtigkeit liegen im Wohlfühlbereich.`;
    }

    if (score >= 75) {
      return `Im ${room.name} ist es aktuell ${tempText}. Die Luft wirkt ${dewText}, insgesamt ist das Raumklima noch recht angenehm.`;
    }

    if (score >= 60) {
      return `Im ${room.name} ist es aktuell ${tempText}. Zusammen mit der ${dewText}en Luft wirkt das Raumklima bereits leicht belastend.`;
    }

    if (score >= 45) {
      return `Im ${room.name} ist das Raumklima spürbar belastend. Es ist ${tempText}, die Luft wirkt ${dewText} und der Humidex ist ${humidexText}.`;
    }

    if (score >= 30) {
      return `Im ${room.name} herrscht eine deutliche Wärmebelastung. Lüften oder Kühlen sollte geprüft werden.`;
    }

    return `Im ${room.name} herrscht aktuell ein kritisches Raumklima. Eine Kühlung ist empfehlenswert.`;
  }

  roomHtml(room) {
    const profile = this.getRoomProfile(room);
    const dehumidifyAdvice = this.calculateDehumidifyAdvice(room);
    const coolingAdvice = this.calculateCoolingAdvice(room);
    const ventilation = this.calculateVentilation(room);
    const nextVentilationWindow = this.getNextVentilationWindowLine(room, coolingAdvice);
    const temp = this.getNumber(room.temperature);
    const hum = this.getNumber(room.humidity);
    const humidexValue = this.getNumber(room.humidex_value);
    const simmerText = this.getSimmerText(this.getState(room.simmer));
    const windowState = this.getState(room.window);
    const score = this.calculateScore(room);
    const level = this.getDisplayLevel(room, score);
    const dewText = this.getDewText(this.getState(room.dewpoint));
    const humidexText = this.getHumidexText(this.getState(room.humidex));
    const description = this.getDescription(room, score, temp, dewText, humidexText);
    const ventilationClass = ventilation ? `vent-${ventilation.level}` : "vent-none";
    const solarExposure = this.getSolarExposure(room);
    const outsideWeather = this.getOutsideWeatherMetrics();
    const windEffectText = this.getWindEffectText(room, outsideWeather.windSpeed, outsideWeather.windBearing);
    const orientationLabel = this.formatOrientationLabel(room.window_orientation);

    const windowText = room.window
      ? ["on", "open", "tilted"].includes(windowState)
        ? "offen"
        : "geschlossen"
      : "kein Sensor";

    if (this.config.mode === "compact") {
      return `
        <div class="room ${level.cls} ${ventilationClass}">
          <div class="top">
            <div>
              <div class="name">${level.icon} ${room.name}</div>
              <div class="sub">${level.label}</div>
            </div>
            <div class="score">${score}</div>
          </div>
          <div class="metrics">
            <span>🌡️ ${temp?.toFixed(1) ?? "-"} °C</span>
            <span>💧 ${hum?.toFixed(0) ?? "-"} %</span>
            ${dehumidifyAdvice ? `<span>💧 ${dehumidifyAdvice.text}</span>` : ""}
            ${coolingAdvice ? `<span>🧊 ${coolingAdvice.text}</span>` : ""}
          </div>
        </div>
      `;
    }

    return `
      <div class="room ${level.cls} ${ventilationClass}">
        <div class="top">
          <div>
            <div class="name">${level.icon} ${room.name}</div>
            <div class="sub">Raumklima: ${score}/100 · ${level.label}</div>
          </div>
          <div class="score">${score}</div>
        </div>

        <div class="text">${description}</div>

        ${(dehumidifyAdvice || coolingAdvice) ? `
          <div class="ventilation-box">
            ${dehumidifyAdvice ? `<div><b>💧 Entfeuchtung:</b> ${dehumidifyAdvice.text}</div>` : ""}
            ${coolingAdvice ? `<div><b>🧊 Abkühlung:</b> ${coolingAdvice.text}</div>` : ""}
            ${nextVentilationWindow ? `<div class="next-window"><b>${nextVentilationWindow}</b></div>` : ""}
          </div>
        ` : ""}

        <div class="details">
          <div><b>🌡️ Temperatur:</b> ${temp?.toFixed(1) ?? "-"} °C</div>
          <div><b>💧 Luftfeuchtigkeit:</b> ${hum?.toFixed(0) ?? "-"} %</div>
          <div><b>🎯 Zielbereich:</b> ${profile.humidityMin}–${profile.humidityMax} % · ${profile.tempMin}–${profile.tempMax} °C</div>
          <div><b>Humidex:</b> ${humidexValue?.toFixed(1) ?? "-"}</div>
          <div><b>Sommer Simmer:</b> ${simmerText}</div>
          ${orientationLabel ? `<div><b>☀️ Fensterlage:</b> ${orientationLabel} · ${solarExposure.label}</div>` : ""}
          ${windEffectText ? `<div><b>Wind:</b> ${windEffectText}</div>` : ""}
          <div><b>🪟 Fenster:</b> ${windowText}</div>
        </div>
      </div>
    `;
  }

  groupedHtml() {
    const groups = {};

    this.config.rooms
      .filter((room) => room.enabled !== false)
      .forEach((room) => {
        const score = this.calculateScore(room);
        const level = this.getDisplayLevel(room, score);
        const dehumidifyAdvice = this.calculateDehumidifyAdvice(room);
        const coolingAdvice = this.calculateCoolingAdvice(room);
        const key = `${level.icon} ${level.label}`;
        groups[key] ??= [];
        groups[key].push({ room, score, dehumidifyAdvice, coolingAdvice });
      });

    return `
      <ha-card>
        <div class="content">
          <div class="title">Raumklima Übersicht</div>
          ${this.legacyNoticeHtml()}
          ${Object.entries(groups)
            .map(
              ([label, rooms]) => `
                <div class="group">
                  <div class="group-title">${label}</div>
                  ${rooms
                    .map(
                      ({ room, score, dehumidifyAdvice, coolingAdvice }) => `
                        <div class="group-row">
                          <span>${room.name}</span>
                          <span>${
                            dehumidifyAdvice || coolingAdvice
                              ? [
                                  dehumidifyAdvice ? `💧 ${dehumidifyAdvice.text}` : "",
                                  coolingAdvice ? `🧊 ${coolingAdvice.text}` : "",
                                ].filter(Boolean).join(" · ")
                              : "Kein Fenstersensor"
                          }</span>
                          <b>${score}/100</b>
                        </div>
                      `
                    )
                    .join("")}
                </div>
              `
            )
            .join("")}
        </div>
        ${this.styles()}
      </ha-card>
    `;
  }

  roomActions(room) {
    // Only actionable advice is listed; neutral texts ("nicht nötig") are hidden.
    const actions = [];
    const add = (tone, icon, text) => text && actions.push({ tone, icon, text });
    if (room.dataQuality !== "good") {
      add("muted", "mdi:alert-circle-outline", "Aktuelle Raumwerte fehlen oder sind veraltet.");
      return actions;
    }
    if (room.closeWindow) add("warn", "mdi:window-closed-variant", room.closeWindowReason || "Fenster schließen.");
    if (room.reduceHeating) add("warn", "mdi:radiator-off", room.reduceHeatingReason);
    if (room.moldActive) add("error", "mdi:water-alert", room.moldReason);
    if (room.closeCover) add("info", "mdi:roller-shade-closed", room.closeCoverReason);
    if (["recommended", "short"].includes(room.freshAirLevel)) add("info", "mdi:air-filter", room.freshAirAdvice);
    if (room.freshAirLevel === "open" && room.windowOpen && !room.closeWindow) {
      add("ok", "mdi:window-open-variant", room.freshAirAdvice);
    }
    if (["recommended", "short"].includes(room.dehumidifyLevel)) add("info", "mdi:water-minus", room.dehumidifyAdvice);
    if (room.coolingLevel === "cooling") add("info", "mdi:snowflake-thermometer", room.coolingAdvice);
    if (room.dehumidifyLevel === "open" && room.windowOpen && !room.closeWindow) {
      add("ok", "mdi:window-open-variant", room.dehumidifyAdvice);
    }
    if (["observe", "avoid", "dry"].includes(room.dehumidifyLevel)) add("muted", "mdi:information-outline", room.dehumidifyAdvice);
    if (room.coolingLevel === "avoid") add("muted", "mdi:information-outline", room.coolingAdvice);
    return actions;
  }

  heatingControlInfo(room) {
    const control = room.heatingControl;
    if (!control) return null;
    const states = this._hass?.states || {};
    const climate = control.climate_entity ? states[control.climate_entity] : null;
    const status = control.status_entity ? states[control.status_entity] : null;
    const key = status?.state && status.state !== "unavailable" ? status.state : control.state || "idle";
    return {
      key,
      entityId: climate ? control.climate_entity : null,
      target: this.num(climate?.attributes?.temperature) ?? this.num(control.target),
      step: this.num(climate?.attributes?.target_temp_step) || 0.5,
      away: control.away_active === true,
    };
  }

  heatingControlChip(info) {
    const esc = (value) => this.escapeHtml(value);
    const labels = {
      heating: "Heizt",
      idle: "Heizung bereit",
      residual_hold: "Restwärme",
      window_pause: "Fensterpause",
      off: "Heizung aus",
    };
    const tone = info.key === "heating" ? " rc-chip--warm" : info.key === "window_pause" ? " rc-chip--info" : "";
    const label = esc(labels[info.key] || info.key);
    let target = "";
    if (info.target !== null && info.entityId && info.key !== "off") {
      const attrs = `data-rc-entity="${esc(info.entityId)}" data-rc-step="${esc(info.step)}"`;
      target = `<button type="button" class="rc-heat-btn" data-rc-heat="down" ${attrs} aria-label="Soll senken">−</button>
        <span>${this.fmt(info.target)} °C</span>
        <button type="button" class="rc-heat-btn" data-rc-heat="up" ${attrs} aria-label="Soll erhöhen">+</button>`;
    } else if (info.target !== null && info.key !== "off") {
      target = `<span>${this.fmt(info.target)} °C</span>`;
    }
    const away = info.away ? `<ha-icon icon="mdi:home-export-outline" title="Abwesenheit"></ha-icon>` : "";
    return `<span class="rc-chip rc-chip--heat${tone}" title="Heizungssteuerung"><ha-icon icon="mdi:radiator"></ha-icon>${label}${away}${target}</span>`;
  }

  roomChips(room) {
    const chips = [
      `<span class="rc-chip"><ha-icon icon="mdi:thermometer"></ha-icon>${this.fmt(room.temperature)} °C</span>`,
      `<span class="rc-chip"><ha-icon icon="mdi:water-percent"></ha-icon>${this.fmt(room.humidity, 0)} %</span>`,
    ];
    if (room.co2 !== null) {
      const tone = { elevated: "warn", high: "error" }[room.co2Level];
      chips.push(
        `<span class="rc-chip${tone ? ` rc-chip--${tone}` : ""}" title="CO₂-Gehalt der Raumluft"><ha-icon icon="mdi:molecule-co2"></ha-icon>${this.fmt(room.co2, 0)} ppm</span>`
      );
    }
    if (room.windowOpen) chips.push(`<span class="rc-chip rc-chip--info"><ha-icon icon="mdi:window-open-variant"></ha-icon>Fenster offen</span>`);
    const control = this.heatingControlInfo(room);
    if (control) {
      chips.push(this.heatingControlChip(control));
    } else if (room.heatingActive) {
      chips.push(
        `<span class="rc-chip rc-chip--warm"><ha-icon icon="mdi:radiator"></ha-icon>Heizt${room.heatingTarget !== null ? ` auf ${this.fmt(room.heatingTarget)} °C` : ""}</span>`
      );
    }
    if (room.moldRisk === "high" || room.moldRisk === "elevated") {
      chips.push(
        `<span class="rc-chip rc-chip--${room.moldRisk === "high" ? "error" : "warn"}" title="Geschätzte Luftfeuchte an der kältesten Außenwand">
          <ha-icon icon="mdi:wall"></ha-icon>Wandfeuchte ${this.fmt(room.wallHumidity, 0)} %</span>`
      );
    }
    return chips.join("");
  }

  managedRoomHtml(room) {
    const compact = this.config.mode === "compact";
    const actions = this.roomActions(room);
    const actionsHtml = actions.length
      ? `<ul class="rc-actions">${actions
          .map((action) => `<li class="rc-action rc-tone-${action.tone}"><ha-icon icon="${action.icon}"></ha-icon><span>${action.text}</span></li>`)
          .join("")}</ul>`
      : `<div class="rc-ok"><ha-icon icon="mdi:check-circle-outline"></ha-icon>Kein Handlungsbedarf</div>`;

    const comfort = room.comfort;
    const details = compact
      ? ""
      : [
          comfort.tempMin !== null
            ? `Zielbereich ${this.fmt(comfort.tempMin, 0)}–${this.fmt(comfort.tempMax, 0)} °C · ${this.fmt(comfort.humidityMin, 0)}–${this.fmt(comfort.humidityMax, 0)} %${{ winter: " (Winter-Ziel)", summer: " (Sommer-Ziel)" }[comfort.season] || ""}`
            : "",
          room.absoluteHumidity !== null ? `Absolute Feuchte ${this.fmt(room.absoluteHumidity)} g/m³` : "",
          room.orientationLabel ? `Fenster ${room.orientationLabel}${room.solarExposure ? ` · ${room.solarExposure}` : ""}` : "",
          room.windEffect ? `Wind ${room.windEffect}` : "",
          room.hoursSinceAired !== null && room.windowKnown && !room.windowOpen
            ? `Zuletzt gelüftet ${room.hoursSinceAired < 1 ? "vor weniger als 1 Std." : `vor ${Math.floor(room.hoursSinceAired)} Std.`}`
            : "",
          room.nextWindow,
        ].filter(Boolean);

    return `
      <div class="rc-room ${room.level.cls}">
        <div class="rc-room-head">
          <div class="rc-room-name">${room.name}</div>
          <div class="rc-score" title="Raumklima-Score">
            <span class="rc-score-value">${room.scoreText}</span>
            <span class="rc-score-label">${room.level.label}</span>
          </div>
        </div>
        <div class="rc-chips">${this.roomChips(room)}</div>
        ${!compact && room.description && room.score !== null && room.score < 90 ? `<div class="rc-room-text">${room.description}</div>` : ""}
        ${actionsHtml}
        ${details.length ? `<div class="rc-details">${details.map((line) => `<div>${line}</div>`).join("")}</div>` : ""}
      </div>
    `;
  }

  sortedManagedRooms() {
    const severity = ["critical", "bad", "warning", "unknown", "medium", "good", "excellent"];
    const rooms = this.getManagedRooms();
    if (this.config.sort === "name") return rooms;
    // Rooms that need attention first, then by score.
    return rooms.sort((a, b) => {
      const actionsA = this.roomActions(a).some((action) => action.tone !== "muted") ? 0 : 1;
      const actionsB = this.roomActions(b).some((action) => action.tone !== "muted") ? 0 : 1;
      return (
        actionsA - actionsB ||
        severity.indexOf(a.level.rank) - severity.indexOf(b.level.rank) ||
        (a.score ?? 0) - (b.score ?? 0)
      );
    });
  }

  managedGroupedHtml() {
    const rows = this.sortedManagedRooms().map((room) => {
      const action = this.roomActions(room).find((item) => item.tone !== "muted");
      return `
        <div class="rc-row ${room.level.cls}">
          <div class="rc-row-name">${room.name}</div>
          <div class="rc-row-text">${action
            ? `<ha-icon class="rc-tone-${action.tone}" icon="${action.icon}"></ha-icon>${action.text}`
            : `<span class="rc-muted">Kein Handlungsbedarf</span>`}</div>
          <div class="rc-row-score">${room.scoreText}<span>${room.level.label}</span></div>
        </div>
      `;
    });
    return `<div class="rc-rows">${rows.join("")}</div>`;
  }

  legacyNoticeHtml() {
    return `
      <div style="margin:0 0 12px;padding:10px 12px;border-radius:12px;background:color-mix(in srgb, var(--warning-color, #ffa600) 14%, transparent);line-height:1.4;font-size:13px;">
        <b>Veralteter Kartenmodus.</b> Diese Konfiguration mit eigener Raumliste wird in einer kommenden Version entfernt.
        Richte stattdessen die Integration „Room Climate“ ein – die Karte zeigt die Räume dann automatisch und mit allen neuen Funktionen.
      </div>
    `;
  }

  managedHtml() {
    const rooms = this.sortedManagedRooms();
    const columns = Math.max(1, Math.min(4, Number(this.config.columns) || 2));
    const body = this.config.mode === "grouped"
      ? this.managedGroupedHtml()
      : rooms.length
        ? `<div class="rc-grid" style="--rc-columns:${columns}">${rooms.map((room) => this.managedRoomHtml(room)).join("")}</div>`
        : `<div class="rc-empty">Noch keine Räume eingerichtet. Räume werden in der Integration „Room Climate“ unter Einstellungen → Geräte & Dienste hinzugefügt.</div>`;
    return `
      <ha-card>
        <div class="rc">
          ${this.managedHeaderHtml()}
          ${this.managedStatusHtml()}
          ${body}
        </div>
        ${this.managedStyles()}
      </ha-card>
    `;
  }

  managedStyles() {
    return `
      <style>
        .rc {
          --rc-ok: var(--success-color, #43a047);
          --rc-warn: var(--warning-color, #ffa600);
          --rc-error: var(--error-color, #db4437);
          --rc-info: var(--info-color, #039be5);
          --rc-muted: var(--secondary-text-color);
          --rc-surface: var(--secondary-background-color, rgba(127, 127, 127, 0.08));
          --rc-level: var(--rc-muted);
          padding: 16px;
          display: grid;
          gap: 12px;
        }
        .rc ha-icon { --mdc-icon-size: 18px; flex: none; }
        .rc-header { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
        .rc-title { font-size: 20px; font-weight: 600; }
        .rc-day {
          display: inline-flex; align-items: center; gap: 6px;
          padding: 4px 10px; border-radius: 999px;
          background: var(--rc-surface); color: var(--secondary-text-color); font-size: 13px;
        }
        .rc-status-grid { display: grid; gap: 8px; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); }
        .rc-status, .rc-window {
          display: flex; gap: 12px; align-items: flex-start;
          padding: 12px 14px; border-radius: 14px;
          background: var(--rc-surface);
        }
        .rc-status { --rc-tone: var(--rc-info); background: color-mix(in srgb, var(--rc-tone) 12%, transparent); }
        .rc-status > ha-icon, .rc-window > ha-icon { --mdc-icon-size: 26px; color: var(--rc-tone, var(--rc-muted)); margin-top: 1px; }
        .rc-window--available { --rc-tone: var(--rc-ok); }
        .rc-status-body { min-width: 0; display: grid; gap: 2px; }
        .rc-status-title, .rc-window-value { font-size: 16px; font-weight: 600; overflow-wrap: anywhere; }
        .rc-window-label { font-size: 12px; color: var(--secondary-text-color); text-transform: uppercase; letter-spacing: 0.04em; }
        .rc-status-text { line-height: 1.35; }
        .rc-status-meta { font-size: 12px; color: var(--secondary-text-color); line-height: 1.35; }
        .rc-todo { padding: 10px 14px; border-radius: 14px; border-left: 4px solid var(--rc-warn); background: color-mix(in srgb, var(--rc-warn) 10%, transparent); }
        .rc-todo-title { font-weight: 600; margin-bottom: 4px; }
        .rc-todo ul { margin: 0; padding-left: 18px; line-height: 1.45; }
        .rc-grid { display: grid; gap: 12px; grid-template-columns: repeat(var(--rc-columns, 2), minmax(0, 1fr)); }
        .rc-room {
          display: grid; gap: 10px; align-content: start;
          padding: 14px; border-radius: 16px;
          border: 1px solid var(--divider-color);
          border-left: 5px solid var(--rc-level);
          background: var(--ha-card-background, var(--card-background-color));
        }
        .rc-level-excellent { --rc-level: var(--rc-ok); }
        .rc-level-good { --rc-level: color-mix(in srgb, var(--rc-ok) 65%, var(--rc-warn)); }
        .rc-level-medium { --rc-level: var(--rc-warn); }
        .rc-level-warning { --rc-level: color-mix(in srgb, var(--rc-warn) 50%, var(--rc-error)); }
        .rc-level-bad, .rc-level-critical { --rc-level: var(--rc-error); }
        .rc-room-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; }
        .rc-room-name { font-size: 17px; font-weight: 600; overflow-wrap: anywhere; }
        .rc-score { display: grid; justify-items: end; line-height: 1; }
        .rc-score-value { font-size: 26px; font-weight: 700; color: var(--rc-level); }
        .rc-score-label { font-size: 12px; color: var(--secondary-text-color); margin-top: 3px; }
        .rc-chips { display: flex; flex-wrap: wrap; gap: 6px; }
        .rc-chip {
          display: inline-flex; align-items: center; gap: 4px;
          padding: 3px 9px; border-radius: 999px; font-size: 13px;
          background: var(--rc-surface);
        }
        .rc-chip ha-icon { --mdc-icon-size: 15px; color: var(--secondary-text-color); }
        .rc-chip--info { background: color-mix(in srgb, var(--rc-info) 14%, transparent); }
        .rc-chip--warm { background: color-mix(in srgb, var(--rc-warn) 16%, transparent); }
        .rc-chip--heat { gap: 6px; }
        .rc-heat-btn {
          width: 22px; height: 22px; padding: 0; border: 0; border-radius: 50%;
          font-size: 15px; line-height: 22px; cursor: pointer;
          color: var(--primary-text-color);
          background: color-mix(in srgb, var(--primary-text-color) 12%, transparent);
        }
        .rc-heat-btn:hover { background: color-mix(in srgb, var(--primary-text-color) 22%, transparent); }
        .rc-chip--warn { background: color-mix(in srgb, var(--rc-warn) 18%, transparent); }
        .rc-chip--error { background: color-mix(in srgb, var(--rc-error) 16%, transparent); }
        .rc-room-text { line-height: 1.4; color: var(--secondary-text-color); }
        .rc-actions { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
        .rc-action {
          display: flex; gap: 8px; align-items: flex-start;
          padding: 8px 10px; border-radius: 10px; line-height: 1.35;
          background: color-mix(in srgb, var(--rc-tone) 12%, transparent);
        }
        .rc-action ha-icon { color: var(--rc-tone); margin-top: 1px; }
        .rc-tone-ok { --rc-tone: var(--rc-ok); }
        .rc-tone-info { --rc-tone: var(--rc-info); }
        .rc-tone-warn { --rc-tone: var(--rc-warn); }
        .rc-tone-error { --rc-tone: var(--rc-error); }
        .rc-tone-muted { --rc-tone: var(--rc-muted); }
        .rc-action.rc-tone-muted { background: var(--rc-surface); color: var(--secondary-text-color); }
        .rc-ok { display: flex; align-items: center; gap: 6px; color: var(--secondary-text-color); font-size: 14px; }
        .rc-ok ha-icon { color: var(--rc-ok); }
        .rc-details { display: grid; gap: 3px; font-size: 12px; color: var(--secondary-text-color); border-top: 1px solid var(--divider-color); padding-top: 8px; }
        .rc-rows { display: grid; gap: 6px; }
        .rc-row {
          display: grid; grid-template-columns: minmax(90px, 1fr) 2fr auto; gap: 10px; align-items: center;
          padding: 8px 12px; border-radius: 12px; background: var(--rc-surface);
          border-left: 4px solid var(--rc-level);
        }
        .rc-row-name { font-weight: 600; }
        .rc-row-text ha-icon { color: var(--rc-tone); margin-top: 1px; }
        .rc-row-text { display: flex; gap: 6px; align-items: flex-start; font-size: 13px; line-height: 1.35; }
        .rc-row-score { font-weight: 700; color: var(--rc-level); text-align: right; display: grid; }
        .rc-row-score span { font-size: 11px; font-weight: 400; color: var(--secondary-text-color); }
        .rc-muted { color: var(--secondary-text-color); }
        .rc-empty { color: var(--secondary-text-color); line-height: 1.4; }
        @media (max-width: 600px) {
          .rc-grid { grid-template-columns: 1fr; }
          .rc-row { grid-template-columns: 1fr auto; }
          .rc-row-text { grid-column: 1 / -1; grid-row: 2; }
        }
      </style>
    `;
  }

  render() {
    if (!this._hass || !this.config) return;

    if (!this.isLegacyConfig()) {
      this.innerHTML = this.managedHtml();
      return;
    }

    if (!this._legacyWarned) {
      this._legacyWarned = true;
      console.warn(
        "room-climate-card: the card-only configuration with a 'rooms' list is deprecated and will be removed. " +
          "Set up the Room Climate integration instead; the card then shows its rooms automatically."
      );
    }

    if (this.config.mode === "grouped") {
      this.innerHTML = this.groupedHtml();
      return;
    }

    const rooms = (this.config.rooms || []).filter((room) => room.enabled !== false);

    this.innerHTML = `
      <ha-card>
        <div class="content">
          <div class="title">Raumklima</div>
          ${this.legacyNoticeHtml()}
          <div class="grid" style="grid-template-columns: repeat(${this.config.columns}, minmax(0, 1fr));">
            ${rooms.map((room) => this.roomHtml(room)).join("")}
          </div>
        </div>
        ${this.styles()}
      </ha-card>
    `;
  }

  styles() {
    return `
      <style>
        .content { padding: 16px; }
        .title { font-size: 20px; font-weight: 700; margin-bottom: 14px; }
        .house-ventilation {
          display: grid;
          gap: 10px;
          margin: -2px 0 14px;
        }
        .house-advice {
          display: grid;
          grid-template-columns: auto minmax(0, 1fr);
          gap: 12px;
          align-items: center;
          padding: 13px 14px;
          border-radius: 16px;
          border: 1px solid var(--divider-color);
          background: color-mix(in srgb, var(--primary-color) 8%, var(--ha-card-background, var(--card-background-color)));
        }
        .house-advice ha-icon { color: var(--primary-color); --mdc-icon-size: 30px; }
        .house-advice--green ha-icon { color: #43a047; }
        .house-advice--amber ha-icon,
        .house-advice--orange ha-icon { color: #fb8c00; }
        .house-advice--blue ha-icon,
        .house-advice--window ha-icon { color: #039be5; }
        .house-advice--available ha-icon { color: #43a047; }
        .house-advice-title { font-size: 16px; font-weight: 700; }
        .house-advice > div { min-width: 0; }
        .house-advice-title, .house-advice-detail { white-space: normal; overflow-wrap: anywhere; }
        .house-advice-detail { margin-top: 3px; color: var(--secondary-text-color); line-height: 1.35; }
        .house-advice-session { margin-top: 3px; color: var(--secondary-text-color); font-size: 12px; line-height: 1.35; white-space: normal; overflow-wrap: anywhere; }
        .overview {
          margin: -2px 0 14px;
          padding: 12px;
          border-radius: 14px;
          border-left: 5px solid var(--primary-color);
          background: color-mix(in srgb, var(--primary-color) 10%, transparent);
        }
        .overview-title { font-size: 15px; font-weight: 700; }
        .overview-summary { margin-top: 4px; line-height: 1.4; }
        .overview-meta { margin-top: 7px; font-size: 12px; color: var(--secondary-text-color); }
        .grid { display: grid; gap: 12px; }
        .room {
          border-radius: 18px;
          padding: 14px;
          border: 1px solid var(--divider-color);
          background: var(--ha-card-background, var(--card-background-color));
        }
        .top {
          display: flex;
          justify-content: space-between;
          gap: 12px;
          align-items: center;
        }
        .name { font-size: 17px; font-weight: 700; }
        .sub { color: var(--secondary-text-color); font-size: 13px; }
        .score { font-size: 28px; font-weight: 800; }
        .text { margin: 12px 0; line-height: 1.4; }
        .details { display: grid; gap: 5px; font-size: 14px; }
        .metrics {
          display: flex;
          flex-wrap: wrap;
          gap: 8px;
          font-size: 13px;
          color: var(--secondary-text-color);
          margin-top: 8px;
        }
        .ventilation-box {
          margin: 10px 0;
          padding: 10px;
          border-radius: 12px;
          background: rgba(127, 127, 127, 0.10);
        }
        .next-window {
          margin-top: 8px;
          padding-top: 8px;
          border-top: 1px solid rgba(255, 255, 255, 0.08);
          font-size: 13px;
        }
        .rc-excellent { border-left: 6px solid #2e7d32; }
        .rc-good { border-left: 6px solid #66bb6a; }
        .rc-medium { border-left: 6px solid #fbc02d; }
        .rc-warning { border-left: 6px solid #fb8c00; }
        .rc-bad { border-left: 6px solid #e53935; }
        .rc-critical { border-left: 6px solid #b71c1c; }
        .vent-recommended .ventilation-box,
        .vent-short .ventilation-box {
          background: rgba(33, 150, 243, 0.14);
        }
        .vent-dry .ventilation-box,
        .vent-avoid .ventilation-box {
          background: rgba(255, 152, 0, 0.14);
        }
        .vent-open .ventilation-box {
          background: rgba(76, 175, 80, 0.14);
        }
        .group { margin-bottom: 14px; }
        .group-title { font-weight: 700; margin-bottom: 6px; }
        .group-row {
          display: grid;
          grid-template-columns: 1fr 2fr auto;
          gap: 8px;
          align-items: center;
          padding: 8px 10px;
          border-radius: 12px;
          background: rgba(127, 127, 127, 0.08);
          margin-bottom: 5px;
        }
        @media (max-width: 700px) {
          .grid { grid-template-columns: 1fr !important; }
          .group-row { grid-template-columns: 1fr; }
        }
      </style>
    `;
  }

  getCardSize() {
    return 4;
  }
}

class RoomClimateCardEditor extends HTMLElement {
  constructor() {
    super();
    this._renderScheduled = false;
    this._editorInitialized = false;
    this._savedScrollTop = null;
    this._expandedRoomIndex = 0;
  }

  static createEmptyRoom() {
    return {
      enabled: true,
      name: "Neuer Raum",
      room_type: "default",
      temperature: "",
      humidity: "",
      inside_absolute_humidity: "",
      outside_absolute_humidity: "",
      humidex_value: "",
      scharlau: "",
      humidex: "",
      simmer: "",
      dewpoint: "",
      window: "",
      window_orientation: "",
    };
  }

  static createIntegrationConfig() {
    return {
      mode: "detailed",
      columns: 2,
      show_all_rooms: true,
      room_entities: [],
    };
  }

  static slugify(value) {
    return (value || "")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "");
  }

  static findGlobalOutsideHumidity(hass) {
    if (!hass) return "";
    const states = Object.keys(hass.states || {});
    return (
      states.find((e) => e.includes("aussen") && e.includes("absolute_luftfeuchtigkeit")) ||
      states.find((e) => e.includes("außen") && e.includes("absolute_luftfeuchtigkeit")) ||
      states.find((e) => e.includes("outside") && e.includes("absolute")) ||
      ""
    );
  }

  static findGlobalWeatherEntity(hass) {
    if (!hass) return "";
    return Object.keys(hass.states || {}).find((entityId) => entityId.startsWith("weather.")) || "";
  }

  static findGlobalSunEntity(hass) {
    if (!hass) return "";
    return Object.keys(hass.states || {}).find((entityId) => entityId === "sun.sun") ||
      Object.keys(hass.states || {}).find((entityId) => entityId.startsWith("sun.")) ||
      "";
  }

  static guessRoomType(name) {
    const n = RoomClimateCardEditor.slugify(name);

    if (n.includes("bad") || n.includes("badezimmer")) return "bathroom";
    if (n.includes("kuche") || n.includes("kueche")) return "kitchen";
    if (n.includes("keller")) return "basement";
    if (n.includes("kind")) return "child";
    if (n.includes("schlaf")) return "bedroom";
    if (n.includes("buro") || n.includes("buero")) return "office";
    if (n.includes("wohn") || n.includes("essen")) return "living";

    return "default";
  }

  static detectRooms(hass) {
    if (!hass) return [];

    const states = Object.keys(hass.states || {});
    const areas = hass.areas || {};
    const devices = hass.devices || {};
    const entities = hass.entities || {};

    const roomMap = new Map();

    const ensureRoom = (name) => {
      const key = RoomClimateCardEditor.slugify(name || "raum");
      if (!roomMap.has(key)) {
        roomMap.set(key, {
          ...RoomClimateCardEditor.createEmptyRoom(),
          enabled: false,
          name: name || "Raum",
          room_type: RoomClimateCardEditor.guessRoomType(name || "Raum"),
        });
      }
      return roomMap.get(key);
    };

    const isEntityInArea = (entityId, areaId) => {
      const entityReg = entities[entityId];
      const deviceId = entityReg?.device_id;
      const device = deviceId ? devices[deviceId] : null;
      return entityReg?.area_id === areaId || device?.area_id === areaId;
    };

    const findEntityForArea = (areaId, patterns, domains = ["sensor"]) => {
      return (
        states.find((entityId) => {
          if (!domains.includes(entityId.split(".")[0])) return false;
          if (!isEntityInArea(entityId, areaId)) return false;
          return patterns.every((pattern) => entityId.includes(pattern));
        }) || ""
      );
    };

    const areaRooms = Object.entries(areas)
      .map(([areaId, area]) => {
        const name = area.name;
        return {
          ...RoomClimateCardEditor.createEmptyRoom(),
          enabled: false,
          name,
          room_type: RoomClimateCardEditor.guessRoomType(name),
          temperature: findEntityForArea(areaId, ["temperatur"]) || findEntityForArea(areaId, ["temperature"]),
          humidity: findEntityForArea(areaId, ["luftfeuchtigkeit"]) || findEntityForArea(areaId, ["humidity"]),
          inside_absolute_humidity:
            findEntityForArea(areaId, ["absolute_luftfeuchtigkeit"]) ||
            findEntityForArea(areaId, ["absolute_humidity"]),
          humidex_value: findEntityForArea(areaId, ["thermal_comfort", "humidex"]),
          scharlau: findEntityForArea(areaId, ["thermal_comfort", "sommer_scharlau_gefuhlt"]),
          humidex: findEntityForArea(areaId, ["thermal_comfort", "humidex_gefuhlt"]),
          simmer: findEntityForArea(areaId, ["thermal_comfort", "sommer_simmer_gefuhlt"]),
          dewpoint: findEntityForArea(areaId, ["thermal_comfort", "taupunkt_gefuhlt"]),
          window: findEntityForArea(areaId, ["fenster"], ["binary_sensor"]) || findEntityForArea(areaId, ["window"], ["binary_sensor"]),
        };
      })
      .filter(
        (room) =>
          room.temperature ||
          room.humidity ||
          room.inside_absolute_humidity ||
          room.humidex_value ||
          room.scharlau ||
          room.humidex ||
          room.simmer ||
          room.dewpoint ||
          room.window
      );

    if (areaRooms.length) {
      return areaRooms;
    }

    states.forEach((entityId) => {
      const [domain, objectId] = entityId.split(".");
      if (!["sensor", "binary_sensor"].includes(domain) || !objectId) return;

      const slug = RoomClimateCardEditor.slugify(objectId);
      const parts = slug.split("_").filter(Boolean);
      if (!parts.length) return;

      const ignore = new Set([
        "sensor",
        "thermal",
        "comfort",
        "absolute",
        "luftfeuchtigkeit",
        "humidity",
        "temperatur",
        "temperature",
        "humidex",
        "simmer",
        "taupunkt",
        "gefuhlt",
        "sommer",
        "scharlau",
        "window",
        "fenster",
        "contact",
        "kontakt",
        "value",
      ]);

      const roomParts = parts.filter((part) => !ignore.has(part));
      if (!roomParts.length) return;

      const roomName = roomParts.map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(" ");
      const room = ensureRoom(roomName);

      if (domain === "binary_sensor" && /(fenster|window|kontakt|contact)/.test(slug)) {
        room.window ||= entityId;
      } else if (/(^|_)(temperatur|temperature)($|_)/.test(slug)) {
        room.temperature ||= entityId;
      } else if (/(^|_)(luftfeuchtigkeit|humidity)($|_)/.test(slug) && !/absolute/.test(slug)) {
        room.humidity ||= entityId;
      } else if (/absolute_(luftfeuchtigkeit|humidity)/.test(slug)) {
        room.inside_absolute_humidity ||= entityId;
      } else if (/humidex/.test(slug) && !/gefuhlt/.test(slug)) {
        room.humidex_value ||= entityId;
      } else if (/scharlau/.test(slug)) {
        room.scharlau ||= entityId;
      } else if (/simmer/.test(slug)) {
        room.simmer ||= entityId;
      } else if (/humidex.*gefuhlt|gefuhlt.*humidex/.test(slug)) {
        room.humidex ||= entityId;
      } else if (/taupunkt/.test(slug)) {
        room.dewpoint ||= entityId;
      }
    });

    return [...roomMap.values()].filter(
      (room) =>
        room.temperature ||
        room.humidity ||
        room.inside_absolute_humidity ||
        room.humidex_value ||
        room.scharlau ||
        room.humidex ||
        room.simmer ||
        room.dewpoint ||
        room.window
    );
  }

  setConfig(config) {
    const hadConfig = Boolean(this.config);

    this.config = {
      ...RoomClimateCardEditor.createIntegrationConfig(),
      ...config,
    };

    if (this.isLegacyConfig() && (!Array.isArray(this.config.rooms) || this.config.rooms.length === 0)) {
      this.config.rooms = [RoomClimateCardEditor.createEmptyRoom()];
    }

    if (this._hass && !hadConfig) {
      this.scheduleRender();
    }
  }

  set hass(hass) {
    this._hass = hass;

    if (!this._editorInitialized) {
      this._editorInitialized = true;
      if (this.config) {
        this.scheduleRender();
      }
      return;
    }

    if (!this.config) {
      this.scheduleRender();
    }
  }

  scheduleRender() {
    if (this._renderScheduled) return;
    this._renderScheduled = true;
    requestAnimationFrame(() => {
      this._renderScheduled = false;
      this.render();
    });
  }

  isLegacyConfig() {
    return Array.isArray(this.config?.rooms) && this.config.rooms.length > 0;
  }

  isManagedScoreEntity(entityId, stateObj) {
    if (!entityId.startsWith("sensor.")) return false;
    const attrs = stateObj?.attributes || {};
    // Score sensors are recognised by their attributes, so renamed entity IDs
    // keep working. The recommendation sensor has no level_class attribute.
    if (attrs.managed_by === "room_climate") return "level_class" in attrs;
    if (!entityId.endsWith("_score")) return false;

    return Boolean(
      attrs.room_type ||
      attrs.room_id ||
      attrs.room_name ||
      attrs.description ||
      attrs.recommendation ||
      attrs.next_ventilation_window ||
      attrs.solar_exposure ||
      typeof attrs.window_open === "boolean"
    );
  }

  getManagedScoreChoices() {
    return Object.entries(this._hass?.states || {})
      .filter(([entityId, stateObj]) => this.isManagedScoreEntity(entityId, stateObj))
      .sort(([, a], [, b]) => {
        const nameA = String(a?.attributes?.friendly_name || "");
        const nameB = String(b?.attributes?.friendly_name || "");
        return nameA.localeCompare(nameB, "de");
      })
      .map(([entityId, stateObj]) => ({
        entityId,
        label: String(
          stateObj?.attributes?.room_name ||
            String(stateObj?.attributes?.friendly_name || entityId)
              .replace(/^room climate\s+/i, "")
              .replace(/\s+score$/i, "")
        ).trim(),
      }));
  }

  toggleManagedRoom(entityId, enabled) {
    const currentSelection = Array.isArray(this.config.room_entities) ? this.config.room_entities : [];
    const selected = new Set(
      currentSelection.length ? currentSelection : this.getManagedScoreChoices().map((room) => room.entityId)
    );
    if (enabled) {
      selected.add(entityId);
    } else {
      selected.delete(entityId);
    }

    this.config = {
      ...this.config,
      show_all_rooms: false,
      room_entities: [...selected],
    };

    this.fireConfigChanged();
    this.render();
  }

  toggleShowAllRooms(enabled) {
    this.config = {
      ...this.config,
      show_all_rooms: enabled,
      room_entities: enabled ? [] : (Array.isArray(this.config.room_entities) ? this.config.room_entities : []),
    };

    this.fireConfigChanged();
    this.render();
  }

  captureScrollPosition() {
    const scrollParent = this.closest(".content") || this.parentElement || this;
    this._savedScrollTop = scrollParent?.scrollTop ?? null;
  }

  restoreScrollPosition() {
    if (this._savedScrollTop === null) return;
    const scrollTop = this._savedScrollTop;
    this._savedScrollTop = null;

    requestAnimationFrame(() => {
      const scrollParent = this.closest(".content") || this.parentElement || this;
      if (scrollParent) {
        scrollParent.scrollTop = scrollTop;
      }
    });
  }

  escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  entityPicker(index, key, label, value, domains = ["sensor"]) {
    return `
      <label>${label}</label>
      <ha-entity-picker
        data-domains="${this.escapeHtml(domains.join(","))}"
        data-i="${index}"
        data-key="${key}"
        value="${this.escapeHtml(value ?? "")}"
        allow-custom-entity
      ></ha-entity-picker>
    `;
  }

  fireConfigChanged() {
    this.dispatchEvent(
      new CustomEvent("config-changed", {
        detail: { config: this.config },
        bubbles: true,
        composed: true,
      })
    );
  }

  syncRoomHeader(index) {
    const room = this.config.rooms?.[index];
    if (!room) return;

    const roomEditor = this.querySelector(`.room-editor[data-room-index="${index}"]`);
    if (!roomEditor) return;

    const title = roomEditor.querySelector(".room-editor-title");
    const meta = roomEditor.querySelector(".room-editor-meta");

    if (title) {
      title.textContent = room.name || "Raum";
    }

    if (meta) {
      meta.textContent = room.enabled !== false ? "aktiv" : "deaktiviert";
    }
  }

  initializeEntityPickers() {
    this.querySelectorAll("ha-entity-picker").forEach((picker) => {
      picker.hass = this._hass;

      const domains = (picker.dataset.domains || "")
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean);

      if (domains.length) {
        picker.includeDomains = domains;
      }

      if ("allowCustomEntity" in picker) {
        picker.allowCustomEntity = true;
      }
    });
  }

  updateRoot(key, value) {
    this.config = {
      ...this.config,
      [key]: value,
    };

    this.captureScrollPosition();
    this.fireConfigChanged();
    this.restoreScrollPosition();
  }

  updateRoom(index, key, value) {
    const rooms = [...this.config.rooms];
    rooms[index] = {
      ...rooms[index],
      [key]: value,
    };

    this.config = {
      ...this.config,
      rooms,
    };

    this.captureScrollPosition();
    this.fireConfigChanged();
    this.syncRoomHeader(index);
    this.restoreScrollPosition();
  }

  addRoom() {
    this.config = {
      ...this.config,
      rooms: [...this.config.rooms, RoomClimateCardEditor.createEmptyRoom()],
    };
    this._expandedRoomIndex = this.config.rooms.length - 1;

    this.captureScrollPosition();
    this.fireConfigChanged();
    this.scheduleRender();
  }

  removeRoom(index) {
    const rooms = this.config.rooms.filter((_, i) => i !== index);
    this.config = {
      ...this.config,
      rooms: rooms.length ? rooms : [RoomClimateCardEditor.createEmptyRoom()],
    };
    this._expandedRoomIndex = Math.max(0, Math.min(this._expandedRoomIndex, this.config.rooms.length - 1));

    this.captureScrollPosition();
    this.fireConfigChanged();
    this.scheduleRender();
  }

  detectAndAddRooms() {
    const detectedRooms = RoomClimateCardEditor.detectRooms(this._hass);
    this.config = {
      ...this.config,
      outside_absolute_humidity:
        this.config.outside_absolute_humidity || RoomClimateCardEditor.findGlobalOutsideHumidity(this._hass),
      outside_weather: this.config.outside_weather || RoomClimateCardEditor.findGlobalWeatherEntity(this._hass),
      sun_entity: this.config.sun_entity || RoomClimateCardEditor.findGlobalSunEntity(this._hass),
      rooms: detectedRooms.length ? detectedRooms : [RoomClimateCardEditor.createEmptyRoom()],
    };
    this._expandedRoomIndex = 0;

    this.captureScrollPosition();
    this.fireConfigChanged();
    this.scheduleRender();
  }

  toggleRoomExpanded(index) {
    this.captureScrollPosition();
    this._expandedRoomIndex = this._expandedRoomIndex === index ? -1 : index;
    this.render();
    this.restoreScrollPosition();
  }

  render() {
    if (!this._hass || !this.config) return;

    if (!this.isLegacyConfig()) {
      const roomChoices = this.getManagedScoreChoices();
      const showAllRooms = this.config.show_all_rooms !== false;
      const selected = new Set(Array.isArray(this.config.room_entities) ? this.config.room_entities : []);

      this.innerHTML = `
        <div class="editor">
          <label>Titel</label>
          <input type="text" id="title" value="${this.escapeHtml(this.config.title ?? "Raumklima")}">

          <label>Darstellung</label>
          <select id="mode">
            <option value="detailed" ${this.config.mode === "detailed" ? "selected" : ""}>Detailliert</option>
            <option value="compact" ${this.config.mode === "compact" ? "selected" : ""}>Kompakt</option>
            <option value="grouped" ${this.config.mode === "grouped" ? "selected" : ""}>Liste</option>
          </select>

          <label>Sortierung</label>
          <select id="sort">
            <option value="attention" ${this.config.sort !== "name" ? "selected" : ""}>Handlungsbedarf zuerst</option>
            <option value="name" ${this.config.sort === "name" ? "selected" : ""}>Nach Name</option>
          </select>

          <label>Spalten</label>
          <select id="columns">
            <option value="1" ${this.config.columns == 1 ? "selected" : ""}>1</option>
            <option value="2" ${this.config.columns == 2 ? "selected" : ""}>2</option>
            <option value="3" ${this.config.columns == 3 ? "selected" : ""}>3</option>
          </select>

          <div class="entity-help integration-help">
            <div><b>Integration-Modus</b></div>
            <div>Die Karte verwendet automatisch die in der Room-Climate-Integration angelegten Räume und Entitäten.</div>
          </div>

          <h3>Räume</h3>
          <label class="managed-room-option managed-room-option--master">
            <input type="checkbox" id="show-all-rooms" ${showAllRooms ? "checked" : ""}>
            <span>Alle konfigurierten Räume anzeigen</span>
          </label>
          <div class="managed-room-list">
            ${roomChoices.length
              ? roomChoices
                  .map(
                    (room) => `
                      <label class="managed-room-option">
                        <input type="checkbox" data-room-entity="${this.escapeHtml(room.entityId)}" ${showAllRooms || selected.has(room.entityId) ? "checked" : ""} ${showAllRooms ? "disabled" : ""}>
                        <span>${this.escapeHtml(room.label)}</span>
                      </label>
                    `
                  )
                  .join("")
              : `<div class="entity-help integration-help">Noch keine Room-Climate-Score-Sensoren gefunden. Richte zuerst die Integration und mindestens einen Raum ein.</div>`}
          </div>
        </div>

        <style>
          .editor {
            display: grid;
            gap: 10px;
            padding: 8px 0;
          }

          label,
          h3 {
            font-weight: 600;
          }

          select,
          input {
            width: 100%;
            box-sizing: border-box;
            padding: 8px;
            border-radius: 8px;
            border: 1px solid var(--divider-color);
            background: var(--card-background-color);
            color: var(--primary-text-color);
          }

          .entity-help {
            border: 1px solid var(--divider-color);
            border-radius: 12px;
            padding: 10px 12px;
            background: rgba(127, 127, 127, 0.06);
            display: grid;
            gap: 6px;
          }

          .managed-room-list {
            display: grid;
            gap: 8px;
          }

          .managed-room-option {
            display: flex;
            align-items: center;
            gap: 10px;
            border: 1px solid var(--divider-color);
            border-radius: 12px;
            padding: 10px 12px;
            background: rgba(127, 127, 127, 0.04);
          }

          .managed-room-option input {
            width: auto;
            margin: 0;
          }

          .managed-room-option--master {
            background: rgba(127, 127, 127, 0.08);
          }
        </style>
      `;

      this.querySelector("#mode")?.addEventListener("change", (e) => {
        this.updateRoot("mode", e.target.value);
      });

      this.querySelector("#title")?.addEventListener("change", (e) => {
        this.updateRoot("title", e.target.value);
      });

      this.querySelector("#sort")?.addEventListener("change", (e) => {
        this.updateRoot("sort", e.target.value);
      });

      this.querySelector("#columns")?.addEventListener("change", (e) => {
        this.updateRoot("columns", Number(e.target.value));
      });

      this.querySelector("#show-all-rooms")?.addEventListener("change", (e) => {
        this.toggleShowAllRooms(e.target.checked);
      });

      this.querySelectorAll("input[data-room-entity]").forEach((input) => {
        input.addEventListener("change", (e) => {
          this.toggleManagedRoom(e.currentTarget.dataset.roomEntity, e.currentTarget.checked);
        });
      });

      return;
    }

    const rooms = this.config.rooms?.length ? this.config.rooms : [RoomClimateCardEditor.createEmptyRoom()];

    this.innerHTML = `
      <div class="editor">
        <label>Darstellung</label>
        <select id="mode">
          <option value="detailed" ${this.config.mode === "detailed" ? "selected" : ""}>Detailliert</option>
          <option value="compact" ${this.config.mode === "compact" ? "selected" : ""}>Kompakt</option>
          <option value="grouped" ${this.config.mode === "grouped" ? "selected" : ""}>Gruppiert</option>
        </select>

        <label>Spalten</label>
        <select id="columns">
          <option value="1" ${this.config.columns == 1 ? "selected" : ""}>1</option>
          <option value="2" ${this.config.columns == 2 ? "selected" : ""}>2</option>
          <option value="3" ${this.config.columns == 3 ? "selected" : ""}>3</option>
        </select>

        <label>Absolute Außenluftfeuchtigkeit (global, g/m³)</label>
        <ha-entity-picker
          id="outside_absolute_humidity"
          data-domains="sensor"
          value="${this.escapeHtml(this.config.outside_absolute_humidity ?? "")}"
          allow-custom-entity
        ></ha-entity-picker>

        <label>Wetter-Entity außen (optional für Wind)</label>
        <ha-entity-picker
          id="outside_weather"
          data-domains="weather"
          value="${this.escapeHtml(this.config.outside_weather ?? "")}"
          allow-custom-entity
        ></ha-entity-picker>

        <label>Sonnen-Entity (optional für Fensterausrichtung)</label>
        <ha-entity-picker
          id="sun_entity"
          data-domains="sun"
          value="${this.escapeHtml(this.config.sun_entity ?? "")}"
          allow-custom-entity
        ></ha-entity-picker>

        <div class="button-row">
          <button id="detect" type="button">Räume automatisch erkennen</button>
          <button id="add-room" type="button" class="secondary">Raum hinzufügen</button>
        </div>

        <details class="entity-help">
          <summary>Hinweis zur Auswahl</summary>
          <div class="entity-help-grid">
            <div>
              <b>Raumsensoren</b>
              <div>Relative Luftfeuchtigkeit und Temperatur kommen vom Basis-Sensor im Raum.</div>
            </div>
            <div>
              <b>Thermal Comfort</b>
              <div>Absolute Luftfeuchtigkeit, Humidex und Komfortwerte kommen aus thermal_comfort.</div>
            </div>
            <div>
              <b>Fensterausrichtung</b>
              <div>Optional mit sun.sun, damit Süd- und Westfenster bei aktuellem Sonneneintrag vorsichtiger bewertet werden.</div>
            </div>
          </div>
        </details>

        <h3>Räume</h3>

        ${rooms
          .map(
            (room, i) => {
              const isExpanded = this._expandedRoomIndex === i || (this._expandedRoomIndex === 0 && i === 0);
              return `
              <div class="room-editor ${isExpanded ? "expanded" : ""}" data-room-index="${i}">
                <button type="button" class="room-editor-header room-toggle" data-i="${i}">
                  <span class="room-editor-title">${this.escapeHtml(room.name || "Raum")}</span>
                  <span class="room-editor-meta">${room.enabled !== false ? "aktiv" : "deaktiviert"}</span>
                </button>
                ${isExpanded ? `
                <div class="room-editor-body">
                  <div class="inline-actions">
                    <label class="toggle">
                      <input type="checkbox" data-i="${i}" data-key="enabled" ${room.enabled !== false ? "checked" : ""}>
                      Raum aktiv
                    </label>
                    <button type="button" class="danger remove-room" data-i="${i}">Entfernen</button>
                  </div>

                  <label>Name</label>
                  <input type="text" data-i="${i}" data-key="name" value="${this.escapeHtml(room.name ?? "")}">

                  <label>Raumtyp</label>
                  <select data-i="${i}" data-key="room_type">
                    <option value="default" ${room.room_type === "default" ? "selected" : ""}>Standard</option>
                    <option value="living" ${room.room_type === "living" ? "selected" : ""}>Wohnraum</option>
                    <option value="bedroom" ${room.room_type === "bedroom" ? "selected" : ""}>Schlafzimmer</option>
                    <option value="child" ${room.room_type === "child" ? "selected" : ""}>Kinderzimmer</option>
                    <option value="bathroom" ${room.room_type === "bathroom" ? "selected" : ""}>Badezimmer</option>
                    <option value="kitchen" ${room.room_type === "kitchen" ? "selected" : ""}>Küche</option>
                    <option value="basement" ${room.room_type === "basement" ? "selected" : ""}>Keller</option>
                    <option value="office" ${room.room_type === "office" ? "selected" : ""}>Büro</option>
                  </select>

                  <label>Fensterausrichtung</label>
                  <select data-i="${i}" data-key="window_orientation">
                    <option value="" ${!room.window_orientation ? "selected" : ""}>Keine Angabe</option>
                    <option value="N" ${room.window_orientation === "N" ? "selected" : ""}>Nord</option>
                    <option value="NO" ${room.window_orientation === "NO" ? "selected" : ""}>Nordost</option>
                    <option value="O" ${room.window_orientation === "O" ? "selected" : ""}>Ost</option>
                    <option value="SO" ${room.window_orientation === "SO" ? "selected" : ""}>Südost</option>
                    <option value="S" ${room.window_orientation === "S" ? "selected" : ""}>Süd</option>
                    <option value="SW" ${room.window_orientation === "SW" ? "selected" : ""}>Südwest</option>
                    <option value="W" ${room.window_orientation === "W" ? "selected" : ""}>West</option>
                    <option value="NW" ${room.window_orientation === "NW" ? "selected" : ""}>Nordwest</option>
                  </select>

                  ${this.entityPicker(i, "temperature", "Temperatur im Raum (°C, Basis-Sensor)", room.temperature)}
                  ${this.entityPicker(i, "humidity", "Relative Luftfeuchtigkeit im Raum (%, Basis-Sensor)", room.humidity)}
                  ${this.entityPicker(i, "inside_absolute_humidity", "Absolute Innenluftfeuchtigkeit im Raum (g/m³, thermal_comfort)", room.inside_absolute_humidity)}
                  ${this.entityPicker(i, "window", "Fenstersensor", room.window, ["binary_sensor"])}
                  ${this.entityPicker(i, "humidex_value", "Humidex Wert (thermal_comfort)", room.humidex_value)}
                  ${this.entityPicker(i, "scharlau", "Sommer Scharlau gefühlt (thermal_comfort)", room.scharlau)}
                  ${this.entityPicker(i, "humidex", "Humidex gefühlt (thermal_comfort)", room.humidex)}
                  ${this.entityPicker(i, "simmer", "Sommer Simmer gefühlt (thermal_comfort)", room.simmer)}
                  ${this.entityPicker(i, "dewpoint", "Taupunkt gefühlt (thermal_comfort)", room.dewpoint)}
                </div>
                ` : ""}
              </div>
            `;
            }
          )
          .join("")}
      </div>

      <style>
        .editor {
          display: grid;
          gap: 10px;
          padding: 8px 0;
        }

        label,
        h3 {
          font-weight: 600;
        }

        select,
        input {
          width: 100%;
          box-sizing: border-box;
          padding: 8px;
          border-radius: 8px;
          border: 1px solid var(--divider-color);
          background: var(--card-background-color);
          color: var(--primary-text-color);
        }

        button {
          padding: 10px;
          border-radius: 10px;
          border: 1px solid var(--divider-color);
          background: var(--primary-color);
          color: white;
          font-weight: 700;
          cursor: pointer;
        }

        button.secondary {
          background: transparent;
          color: var(--primary-text-color);
        }

        button.danger {
          background: #b71c1c;
        }

        .button-row,
        .inline-actions {
          display: flex;
          gap: 8px;
          align-items: center;
          justify-content: space-between;
        }

        .entity-help {
          border: 1px solid var(--divider-color);
          border-radius: 12px;
          padding: 10px 12px;
          background: rgba(127, 127, 127, 0.06);
        }

        .entity-help summary {
          cursor: pointer;
          font-weight: 600;
        }

        .entity-help-grid {
          display: grid;
          grid-template-columns: repeat(2, minmax(0, 1fr));
          gap: 8px;
          margin-top: 8px;
          font-size: 13px;
          color: var(--secondary-text-color);
        }

        .room-editor {
          border: 1px solid var(--divider-color);
          border-radius: 14px;
          background: rgba(127, 127, 127, 0.04);
        }

        .room-editor-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          padding: 12px;
          cursor: pointer;
          width: 100%;
          background: transparent;
          color: inherit;
          border: 0;
        }

        .room-editor-title {
          font-weight: 700;
        }

        .room-editor-meta {
          font-size: 12px;
          color: var(--secondary-text-color);
          text-transform: uppercase;
          letter-spacing: 0.04em;
        }

        .room-editor-body {
          display: grid;
          gap: 8px;
          padding: 0 12px 12px;
        }

        .toggle {
          display: flex;
          align-items: center;
          gap: 8px;
          font-size: 16px;
        }

        .toggle input {
          width: auto;
        }

        @media (max-width: 700px) {
          .button-row,
          .inline-actions,
          .entity-help-grid {
            grid-template-columns: 1fr;
            display: grid;
          }
        }
      </style>
    `;

    this.querySelector("#mode")?.addEventListener("change", (e) => {
      this.updateRoot("mode", e.target.value);
    });

    this.querySelector("#columns")?.addEventListener("change", (e) => {
      this.updateRoot("columns", Number(e.target.value));
    });

    this.querySelector("#outside_absolute_humidity")?.addEventListener("change", (e) => {
      this.updateRoot("outside_absolute_humidity", e.target.value);
    });

    this.querySelector("#outside_absolute_humidity")?.addEventListener("value-changed", (e) => {
      this.updateRoot("outside_absolute_humidity", e.detail?.value ?? "");
    });

    this.querySelector("#outside_weather")?.addEventListener("value-changed", (e) => {
      this.updateRoot("outside_weather", e.detail?.value ?? "");
    });

    this.querySelector("#sun_entity")?.addEventListener("value-changed", (e) => {
      this.updateRoot("sun_entity", e.detail?.value ?? "");
    });

    this.querySelector("#detect")?.addEventListener("click", () => {
      this.detectAndAddRooms();
    });

    this.querySelector("#add-room")?.addEventListener("click", () => {
      this.addRoom();
    });

    this.querySelectorAll(".room-toggle").forEach((button) => {
      button.addEventListener("click", (e) => {
        this.toggleRoomExpanded(Number(e.currentTarget.dataset.i));
      });
    });

    this.querySelectorAll(".remove-room").forEach((button) => {
      button.addEventListener("click", (e) => {
        this.removeRoom(Number(e.currentTarget.dataset.i));
      });
    });

    this.querySelectorAll("input[type='text'][data-i]").forEach((input) => {
      input.addEventListener("change", (e) => {
        this.updateRoom(Number(e.target.dataset.i), e.target.dataset.key, e.target.value);
      });
    });

    this.querySelectorAll("input[type='checkbox'][data-i]").forEach((input) => {
      input.addEventListener("change", (e) => {
        this.updateRoom(Number(e.target.dataset.i), e.target.dataset.key, e.target.checked);
      });
    });

    this.querySelectorAll("select[data-i]").forEach((select) => {
      select.addEventListener("change", (e) => {
        this.updateRoom(Number(e.target.dataset.i), e.target.dataset.key, e.target.value);
      });
    });

    this.querySelectorAll("ha-entity-picker[data-i]").forEach((picker) => {
      picker.addEventListener("value-changed", (e) => {
        this.updateRoom(Number(e.currentTarget.dataset.i), e.currentTarget.dataset.key, e.detail?.value ?? "");
      });
    });

    this.initializeEntityPickers();
  }
}

// Home Assistant can reload extra frontend modules after an integration reload.
// Avoid aborting the bundle when the browser already has this card registered.
if (!customElements.get("room-climate-card")) {
  customElements.define("room-climate-card", RoomClimateCard);
}
if (!customElements.get("room-climate-card-editor")) {
  customElements.define("room-climate-card-editor", RoomClimateCardEditor);
}

window.customCards = window.customCards || [];
if (!window.customCards.some((card) => card.type === "room-climate-card")) {
  window.customCards.push({
    type: "room-climate-card",
    name: "Room Climate Card",
    description: "Raumklima Card mit Score, Zielwerten, Lüftungsempfehlung, Fenstersensoren und UI-Auswahl",
  });
}
