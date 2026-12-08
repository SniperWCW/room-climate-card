# Room Climate

![Room Climate banner](banner.png)

Custom Home Assistant integration with bundled Lovelace card.

Features:

- room climate scoring per room
- separate advice for dehumidifying and cooling
- fresh-air advice independent of humidity and cooling: optional CO₂ sensor per room (advice from about 1000 ppm, stronger from 1400 ppm) or, without a sensor, a reminder after several hours without ventilation during the day
- hourly ventilation window forecast from `weather.*`
- house-wide cross-ventilation and shock-ventilation recommendations
- immediate updates when a configured window contact changes
- restart-safe ventilation countdown with continued-benefit and close-window guidance
- forecast windows evaluated from temperature and absolute humidity
- absolute humidity calculated from temperature and relative humidity when no dedicated sensor is configured (inside and outside)
- cooling thresholds derived from each room profile (comfort maximum + 2 °C, at least 24 °C); no cooling advice below 12 °C outside (heating season); basements are never ventilated for cooling
- hysteresis while a window is open, so advice does not flip around a threshold
- house-wide daily briefing with weather-based day type and prioritised actions
- optional `sun.sun` and window orientation handling
- mould risk estimate: relative humidity at the coldest exterior wall (DIN 4108-2 temperature factor, configurable wall insulation); reported once it has lasted 60 minutes, so a shower does not raise an alarm
- optional thermostat per room (auto-detected from the room's area): heating-season detection and hints to turn the heating down while a window is open or the room is too warm
- optional heating control with schedules, window pause and outdoor cut-off (see below)
- binary sensors for:
  - ventilate now
  - close window
  - close cover / roller shade
  - mould risk
  - reduce heating
- optional push notifications via any `notify.*` service
- bundled `custom:room-climate-card` auto-loaded by the integration

## HACS

Add this repository as a custom integration repository in HACS and install it as an integration.

After restart:

1. Add the integration in Home Assistant.
2. Configure global entities and rooms via the integration options.
3. Use the Lovelace card type:

```yaml
type: custom:room-climate-card
# optional
title: Raumklima
mode: detailed   # detailed | compact | grouped (list)
columns: 2
sort: attention  # attention (rooms that need action first) | name
```

The card lists only actionable advice per room and shows "Kein Handlungsbedarf" otherwise. The old card-only configuration with a `rooms:` list still works but is deprecated and will be removed in a future version.

You do not need to add a separate Lovelace resource manually. The integration registers the card automatically.

After installing or updating the integration, restart Home Assistant and reload the browser once (Ctrl+F5). This lets the active frontend session load the bundled card module. If a reverse proxy or a kiosk browser blocks dynamic resources, add `/room-climate/room-climate-card.js` as a **JavaScript module** under Settings > Dashboards > Resources.

## Created Entities

For the whole installation, the integration creates:

- `sensor.room_climate_tageslage` (actual entity ID depends on your integration name)
- `sensor.room_climate_hausluftung` with the current house-wide recommendation
- `sensor.room_climate_nachstes_luftungsfenster` with the best forecast window

The day briefing classifies the next 24 hours as a cool, mild, summer, or hot day. Its attributes contain the forecast range, average room score, most affected room, and a ready-to-use action summary for dashboards and automations. The bundled card displays this briefing automatically.

**Seasonal humidity targets.** The humidity range of a room profile (e.g. 40–55 % for living rooms) is the target in mild weather. It follows the average outside temperature of the next 24 hours: below 15 °C the upper limit drops by 0.3 points per degree (at most 8, e.g. about 50 % at 0 °C), because warm moist air condenses on cold outer walls; in deep frost the lower limit is relaxed by up to 4 points, because cold air holds almost no moisture; from 20 °C the upper limit rises by 5 points (not in basements). The score, the "too dry/too humid" texts and the dehumidify advice use the adjusted range; the card shows it as "Winter-Ziel" or "Sommer-Ziel". The attributes `comfort_humidity_min/max` hold the current targets, `comfort_humidity_base_min/max` the profile values, and `humidity_target_season` and `effective_outside_temperature` the basis.

**Fresh air.** Besides drying and cooling, rooms need an air exchange to remove CO₂, odours and pollutants. If a room has a CO₂ sensor (optional; auto-detected by `device_class: carbon_dioxide` in the room's area), the card recommends short burst ventilation from 1000 ppm and a stronger advice from 1400 ppm; while the window is open the advice is kept until the value is clearly lower (about 800 ppm). Without a CO₂ sensor, rooms with a window contact get a reminder when the window has been closed for 5 hours or more, between 07:00 and 21:00 (not for bathrooms and basements); the time of the last airing is stored and survives Home Assistant restarts. An optional presence sensor per room (`binary_sensor` or `input_boolean`; occupancy/presence sensors are auto-detected) silences fresh-air advice for empty rooms with a closed window, and a time reminder only sends a push while the room is occupied; without a presence sensor it stays on the card and sensor only (CO₂ advice always pushes). The push text now contains only the reason that applies. Fresh-air advice is held back when the outside air is much more humid or warmer than the room, unless CO₂ is very high. The attributes `co2`, `co2_level`, `fresh_air_needed`, `fresh_air_source`, `fresh_air_advice`, `fresh_air_duration` and `hours_since_aired` are available on the score sensor.

**Push notifications.** Pushes are sent when a situation starts, not on every refresh. Optional global settings: a household presence entity (`person`, `group`, `binary_sensor` or `input_boolean`) holds back ventilation and cover pushes while nobody is home and sends them on return if still relevant; quiet hours (start/end time) hold back everything except the first mould warning, and held-back messages are sent afterwards if still relevant. The household sensor is also the fallback for rooms without their own presence sensor. "Close window" is not delayed by the cooldown of earlier pushes, a lasting mould risk is repeated once a day, and a push that could not be delivered is retried on the next refresh instead of starting the cooldown. With *Companion App: replace and clear pushes* enabled, each push carries a `tag`, replaces older pushes of the same kind and is removed from the phone when the situation has resolved (only for `notify.mobile_app_*`).

The house-wide ventilation sensor is derived from the per-room decisions, so it never recommends ventilation that the rooms would reject. It combines the configured room windows and their orientations. Opposing orientations are used for cross-ventilation guidance. When a window opens, its state updates immediately and a restart-safe countdown begins. Current room values are checked throughout the session, so the recommendation changes to `Lüften beenden` as soon as the outside-air advantage ends. If the advantage still exists after the calculated minimum time, it changes to `Weiterlüften`. A maximum of 10 minutes in cold weather (below 5 °C) and 20 minutes otherwise prevents an open-ended recommendation. When a session ends, the room's `close_window` binary sensor turns on and a push notification is sent. The sensor state only changes with the phase; the remaining minutes are available in the `session_detail` and `session_remaining_minutes` attributes. The forecast sensor calculates expected absolute humidity from hourly temperature and relative humidity and groups suitable hours into one recommended window. Both recommendations are also displayed as separate blocks in the bundled card.

For each configured room, the integration creates:

- `sensor.<room>_score`
- `sensor.<room>_recommendation`
- `binary_sensor.<room>_ventilate_now`
- `binary_sensor.<room>_close_window`
- `binary_sensor.<room>_close_cover`

## Heating control (formerly Smartdome Heat Control)

Room Climate includes the multi-room heating controller of the Smartdome Heat Control fork: day/night and weekly schedules per room, window pause with gas-saving statistics, outdoor cut-off, away and vacation modes, optional main thermostat and heating circuits. It is **off by default**; switch it on under *Settings > Devices & services > Room Climate > Configure > Global settings > Heating control*.

- Configuration (rooms, schedules, thermostats) lives in the **Room Climate Heizung** side panel (`/heating_control`).
- Per room the integration creates a climate entity, a status sensor, window-pause sensors, and switches and a select for enabling, climate use, away mode and heating mode. Global entities: heating on/off, vacation temperature, heating mode.
- The room card shows the heating status and setpoint of each room live and lets you change the setpoint with +/-. Rooms are matched by the thermostat entity, so no extra configuration is needed. The "reduce heating" hint is suppressed while the heating control pauses the thermostat for an open window.
- Heating settings are stored separately (`.storage/room_climate.heating`). Changing them in the panel never reloads the ventilation advice.
- Services: `room_climate.heating_update_config`, `heating_add_room`, `heating_remove_room`, `heating_reload` (detect rooms from areas).

### Shared room fields

Rooms of the heating control are matched by name (umlauts and spelling do not matter: Büro, Buero and buro are the same room) to the rooms in the Room Climate configuration. For matched rooms the **temperature sensor**, the **window contacts** and the **radiator valve** are maintained once, in *Configure*. The heating panel only shows where each value comes from; those fields are read-only there. Window contacts that only the heating knows are kept in addition. If a field is empty in the configuration, the value stored in the heating panel keeps being used. Rooms without a match (for example a basement that has no ventilation advice) are still configured completely in the panel. A heating entity of Room Climate itself is never accepted as a radiator valve.

The **humidity sensor** of a room is optional. Without one, only the temperature is evaluated: the room shows no humidity or mould values and gives no humidity-based ventilation advice, but heating, windows and the temperature score keep working.

### Switching from Smartdome Heat Control

1. Make a Home Assistant backup.
2. Install this version of Room Climate and **remove the `smartdome_heat_control` folder** from `custom_components`. Both must not run at the same time; while Smartdome is still installed, Room Climate keeps the heating control off and shows a notification.
3. Restart Home Assistant.

On that start Room Climate takes over the Smartdome configuration and moves its entities to Room Climate. Entity IDs, history and dashboard references stay the same, the window-pause history is kept, and the old Smartdome entry is removed afterwards. There is nothing to set up again. Going back requires restoring the backup, because the entities now belong to Room Climate.

## Notes

- Push notifications are sent only when the recommendation changes from inactive to active.
- A configurable cooldown prevents repeated notifications. "Close window" pushes wait until the window has been open for 3 minutes.
- The `Score` exposes `inputs_available` and `data_quality`. A score is only calculated when current room temperature and humidity readings are available; readings that have not been reported for more than 3 hours are marked `stale`. Missing or stale readings never trigger ventilation, close-window or cover actions.
- Comfort values (dew point, Humidex, Summer Simmer, Summer Scharlau) are calculated from temperature and humidity, so the Thermal Comfort integration is not needed any more; the results are identical to its sensors. The score uses these categories in every room. The room attribute `comfort_source` shows `calculated`, `sensor` or `mixed`. Sensors entered in the room settings still override the calculation (optional). Sensors of the Thermal Comfort integration that were configured earlier are removed from the room settings automatically on update.
- Weather values are converted to °C and km/h regardless of the units of the weather entity.
- Requires Home Assistant 2025.2 or newer.
- Regular calculations run every five minutes. Window changes trigger an immediate refresh, and an active ventilation session refreshes once per minute.
- The bundled Lovelace card is still useful for rich per-room display, while the integration handles backend logic and automation-friendly entities.

## Stable states for automations

Since 0.4 these sensors use stable keys as state (shown translated in the UI):

| Sensor | States |
| --- | --- |
| House ventilation | `keep_windows_closed`, `shock_ventilation_recommended`, `cross_ventilation_recommended`, `ventilation_active`, `cross_ventilation_active`, `ventilation_active_limited`, `ventilation_continue`, `close_windows`, `unknown` |
| Day briefing | `hot`, `summer`, `mild`, `cool` |
| Room recommendation | `excellent`, `good`, `medium`, `warning`, `bad`, `critical`, `unknown` |

The German display text is available in the `title` (house ventilation), `day_type` (day briefing) and `level` (recommendation) attributes.

## Development

```bash
pip install -r requirements_test.txt
pytest tests
```

`tests/integration` runs the integration in a real Home Assistant via `pytest-homeassistant-custom-component`.
