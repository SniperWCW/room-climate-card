"""Normalisierung und Validierung der Heizungs-Konfiguration."""
from __future__ import annotations

from typing import Any

from .const import (
    CONF_AWAY_ENABLED,
    CONF_CIRCUITS,
    CONF_CIRCUIT_CONTROL_TYPE,
    CONF_CIRCUIT_ENABLED,
    CONF_CIRCUIT_IDLE_TEMPERATURE,
    CONF_CIRCUIT_LABEL,
    CONF_CIRCUIT_MAIN_SENSOR,
    CONF_CIRCUIT_MAIN_SWITCH,
    CONF_CIRCUIT_MAIN_THERMOSTAT,
    CONF_COOLING_AUTO,
    CONF_COOLING_ENABLED,
    CONF_COOLING_THRESHOLD,
    CONF_DESIGN_OUTDOOR_TEMP,
    CONF_ENERGY_RESIDUAL_HEAT_HOLD,
    CONF_FALLBACK_POWER_KW,
    CONF_GAS_KWH_PER_M3,
    CONF_GLOBAL_AWAY_TEMPERATURE,
    CONF_GLOBAL_TARGET_DAY,
    CONF_GLOBAL_TARGET_NIGHT,
    CONF_HEATING_MODE,
    CONF_HEAT_LOAD_W_M2,
    CONF_MAIN_CONTROL_TYPE,
    CONF_MAIN_IDLE_TEMPERATURE,
    CONF_MAIN_SWITCH,
    CONF_ROOMS,
    CONF_ROOM_AWAY_ENABLED,
    CONF_ROOM_CALLING_FOR_HEAT,
    CONF_ROOM_CIRCUIT_ID,
    CONF_ROOM_CLIMATE_ENTITY,
    CONF_ROOM_CLIMATE_FAN_MODE,
    CONF_ROOM_CLIMATE_HEAT_BOOST,
    CONF_ROOM_CLIMATE_HVAC_MODE,
    CONF_ROOM_CLIMATE_PRESET,
    CONF_ROOM_COMFORT_OVERRIDE_ENABLED,
    CONF_ROOM_COOL_TARGET_DAY,
    CONF_ROOM_COOL_TARGET_NIGHT,
    CONF_ROOM_CYCLE_PEAK_TEMP,
    CONF_ROOM_CYCLE_START_TS,
    CONF_ROOM_CYCLE_TARGET_TEMP,
    CONF_ROOM_EXTRA_THERMOSTATS,
    CONF_ROOM_FLOOR_AREA,
    CONF_ROOM_HEATING_CYCLE_ACTIVE,
    CONF_ROOM_HEATING_MODE,
    CONF_ROOM_HYSTERESIS,
    CONF_ROOM_LEARNED_OVERSHOOT,
    CONF_ROOM_LEARNED_OVERSHOOT_LONG,
    CONF_ROOM_LEARNED_OVERSHOOT_MEDIUM,
    CONF_ROOM_LEARNED_OVERSHOOT_SHORT,
    CONF_ROOM_NIGHT_SETBACK_ENABLED,
    CONF_ROOM_ORDER,
    CONF_ROOM_SWITCH_ACTUATORS,
    CONF_ROOM_SWITCH_MIN_OFF,
    CONF_ROOM_SWITCH_MIN_ON,
    CONF_ROOM_TARGET_RECONCILE_ENABLED,
    CONF_ROOM_THERMOSTAT_OFFSET,
    CONF_ROOM_USE_CLIMATE,
    CONF_ROOM_WEEKLY_SCHEDULE,
    CONF_ROOM_WINDOW_SENSORS,
    CONF_VACATION_ENABLED,
    CONF_VACATION_TEMPERATURE,
    CONF_WINDOW_LOCK_ENABLED,
    CONF_WINDOW_LOCK_END,
    CONF_WINDOW_LOCK_START,
    CONF_WINDOW_REMINDER_ENABLED,
    CONF_WINDOW_REMINDER_MINUTES,
    CONF_WINDOW_REMINDER_SERVICES,
    CONF_WINDOW_REMINDER_TEXT,
    CONF_WINDOW_REMINDER_TITLE,
    CONTROL_TYPE_THERMOSTAT,
    DATA_ENABLED,
    DEFAULT_ADAPTIVE_OVERSHOOT,
    DEFAULT_ADAPTIVE_OVERSHOOT_LONG,
    DEFAULT_ADAPTIVE_OVERSHOOT_MEDIUM,
    DEFAULT_ADAPTIVE_OVERSHOOT_SHORT,
    DEFAULT_AWAY_ENABLED,
    DEFAULT_COOLING_AUTO,
    DEFAULT_COOLING_ENABLED,
    DEFAULT_COOLING_THRESHOLD,
    DEFAULT_DESIGN_OUTDOOR_TEMP,
    DEFAULT_ENABLED,
    DEFAULT_ENERGY_RESIDUAL_HEAT_HOLD,
    DEFAULT_FALLBACK_POWER_KW,
    DEFAULT_GAS_KWH_PER_M3,
    DEFAULT_GLOBAL_AWAY_TEMPERATURE,
    DEFAULT_GLOBAL_TARGET_DAY,
    DEFAULT_GLOBAL_TARGET_NIGHT,
    DEFAULT_HEATING_MODE,
    DEFAULT_HEAT_LOAD_W_M2,
    DEFAULT_MAIN_CONTROL_TYPE,
    DEFAULT_ROOM_AWAY_ENABLED,
    DEFAULT_ROOM_AWAY_TEMPERATURE,
    DEFAULT_ROOM_CLIMATE_FAN_MODE,
    DEFAULT_ROOM_CLIMATE_HEAT_BOOST,
    DEFAULT_ROOM_CLIMATE_HVAC_MODE,
    DEFAULT_ROOM_CLIMATE_PRESET,
    DEFAULT_ROOM_COMFORT_OVERRIDE_ENABLED,
    DEFAULT_ROOM_CONTROL_PROFILE,
    DEFAULT_ROOM_COOL_TARGET_DAY,
    DEFAULT_ROOM_COOL_TARGET_NIGHT,
    DEFAULT_ROOM_EXTRA_THERMOSTATS,
    DEFAULT_ROOM_SWITCH_MIN_OFF,
    DEFAULT_ROOM_SWITCH_MIN_ON,
    DEFAULT_ROOM_TARGET_RECONCILE_ENABLED,
    DEFAULT_ROOM_THERMOSTAT_OFFSET,
    DEFAULT_ROOM_WEEKLY_SCHEDULE,
    DEFAULT_VACATION_ENABLED,
    DEFAULT_VACATION_TEMPERATURE,
    DEFAULT_WINDOW_LOCK_ENABLED,
    DEFAULT_WINDOW_LOCK_END,
    DEFAULT_WINDOW_LOCK_START,
    DEFAULT_WINDOW_REMINDER_ENABLED,
    DEFAULT_WINDOW_REMINDER_MINUTES,
    DEFAULT_WINDOW_REMINDER_TEXT,
    DEFAULT_WINDOW_REMINDER_TITLE,
    SWITCH_ACTUATOR_DOMAINS,
)
from .helpers import normalize_window_sensors


def _normalize_extra_thermostats(room: dict[str, Any]) -> list[str]:
    """Zusätzliche Heizkörperventile normalisieren."""
    thermostats = room.get(CONF_ROOM_EXTRA_THERMOSTATS)
    if isinstance(thermostats, list):
        return [t for t in thermostats if isinstance(t, str) and t]
    return list(DEFAULT_ROOM_EXTRA_THERMOSTATS)


def _normalize_switch_actuators(room: dict[str, Any]) -> list[str]:
    """Schalter-Aktoren normalisieren (nur switch.* / input_boolean.*)."""
    actuators = room.get(CONF_ROOM_SWITCH_ACTUATORS)
    if not isinstance(actuators, list):
        return []
    return [
        a for a in actuators
        if isinstance(a, str) and a.split(".", 1)[0] in SWITCH_ACTUATOR_DOMAINS
    ]


def _normalize_optional_float(value: Any) -> float | None:
    """Leere/ungültige Werte → None (z.B. „globale Toleranz verwenden“)."""
    try:
        result = float(value)
    except (TypeError, ValueError):
        return None
    return result if result > 0 else None


def _normalize_minutes(value: Any, default: int) -> float:
    try:
        return max(0.0, float(value))
    except (TypeError, ValueError):
        return float(default)


def _normalize_rooms(rooms: Any) -> dict[str, dict[str, Any]]:
    """Räume normalisieren."""
    if not isinstance(rooms, dict):
        return {}

    normalized: dict[str, dict[str, Any]] = {}

    for room_id, room in rooms.items():
        if not isinstance(room, dict):
            continue

        normalized[room_id] = {
            "label": room.get("label", room_id),
            "area_id": room.get("area_id", ""),
            "thermostat": room.get("thermostat", ""),
            CONF_ROOM_EXTRA_THERMOSTATS: _normalize_extra_thermostats(room),
            CONF_ROOM_SWITCH_ACTUATORS: _normalize_switch_actuators(room),
            CONF_ROOM_HYSTERESIS: _normalize_optional_float(
                room.get(CONF_ROOM_HYSTERESIS)
            ),
            CONF_ROOM_SWITCH_MIN_ON: _normalize_minutes(
                room.get(CONF_ROOM_SWITCH_MIN_ON), DEFAULT_ROOM_SWITCH_MIN_ON
            ),
            CONF_ROOM_SWITCH_MIN_OFF: _normalize_minutes(
                room.get(CONF_ROOM_SWITCH_MIN_OFF), DEFAULT_ROOM_SWITCH_MIN_OFF
            ),
            "sensor": room.get("sensor", ""),
            # Altes Einzelfeld wird in window_sensors migriert und geleert.
            "window_sensor": "",
            CONF_ROOM_WINDOW_SENSORS: normalize_window_sensors(room),
            "target_day": room.get("target_day", 21.0),
            "target_night": room.get("target_night", 18.0),
            "away_temperature": room.get(
                "away_temperature",
                DEFAULT_ROOM_AWAY_TEMPERATURE,
            ),
            CONF_ROOM_AWAY_ENABLED: bool(
                room.get(CONF_ROOM_AWAY_ENABLED, DEFAULT_ROOM_AWAY_ENABLED)
            ),
            CONF_ROOM_TARGET_RECONCILE_ENABLED: bool(
                room.get(
                    CONF_ROOM_TARGET_RECONCILE_ENABLED,
                    DEFAULT_ROOM_TARGET_RECONCILE_ENABLED,
                )
            ),
            CONF_ROOM_COMFORT_OVERRIDE_ENABLED: bool(
                room.get(
                    CONF_ROOM_COMFORT_OVERRIDE_ENABLED,
                    DEFAULT_ROOM_COMFORT_OVERRIDE_ENABLED,
                )
            ),
            "day_start": room.get("day_start", ""),
            "night_start": room.get("night_start", ""),
            "enabled": room.get("enabled", True),
            CONF_ROOM_NIGHT_SETBACK_ENABLED: bool(room.get(CONF_ROOM_NIGHT_SETBACK_ENABLED, True)),
            CONF_ROOM_CALLING_FOR_HEAT: room.get(CONF_ROOM_CALLING_FOR_HEAT, False),
            CONF_ROOM_LEARNED_OVERSHOOT: room.get(
                CONF_ROOM_LEARNED_OVERSHOOT,
                DEFAULT_ADAPTIVE_OVERSHOOT,
            ),
            CONF_ROOM_LEARNED_OVERSHOOT_SHORT: room.get(
                CONF_ROOM_LEARNED_OVERSHOOT_SHORT,
                DEFAULT_ADAPTIVE_OVERSHOOT_SHORT,
            ),
            CONF_ROOM_LEARNED_OVERSHOOT_MEDIUM: room.get(
                CONF_ROOM_LEARNED_OVERSHOOT_MEDIUM,
                DEFAULT_ADAPTIVE_OVERSHOOT_MEDIUM,
            ),
            CONF_ROOM_LEARNED_OVERSHOOT_LONG: room.get(
                CONF_ROOM_LEARNED_OVERSHOOT_LONG,
                DEFAULT_ADAPTIVE_OVERSHOOT_LONG,
            ),
            CONF_ROOM_HEATING_CYCLE_ACTIVE: room.get(
                CONF_ROOM_HEATING_CYCLE_ACTIVE,
                False,
            ),
            CONF_ROOM_WEEKLY_SCHEDULE: room.get(
                CONF_ROOM_WEEKLY_SCHEDULE,
                DEFAULT_ROOM_WEEKLY_SCHEDULE,
            ),
            CONF_ROOM_CYCLE_TARGET_TEMP: room.get(CONF_ROOM_CYCLE_TARGET_TEMP),
            CONF_ROOM_CYCLE_PEAK_TEMP: room.get(CONF_ROOM_CYCLE_PEAK_TEMP),
            CONF_ROOM_CYCLE_START_TS: None,
            CONF_ROOM_CIRCUIT_ID: room.get(CONF_ROOM_CIRCUIT_ID, ""),
            "control_profile": room.get(
            "control_profile",
            DEFAULT_ROOM_CONTROL_PROFILE,
            ),
            CONF_ROOM_THERMOSTAT_OFFSET: float(
                room.get(CONF_ROOM_THERMOSTAT_OFFSET, DEFAULT_ROOM_THERMOSTAT_OFFSET)
            ),
            CONF_ROOM_ORDER: int(room.get(CONF_ROOM_ORDER, 0)),
            CONF_ROOM_FLOOR_AREA: _non_negative_float(room.get(CONF_ROOM_FLOOR_AREA)),
            CONF_ROOM_HEATING_MODE: room.get(CONF_ROOM_HEATING_MODE, ""),
            CONF_ROOM_CLIMATE_ENTITY: str(room.get(CONF_ROOM_CLIMATE_ENTITY, "")),
            CONF_ROOM_USE_CLIMATE: bool(room.get(CONF_ROOM_USE_CLIMATE, False)),
            CONF_ROOM_COOL_TARGET_DAY: float(room.get(CONF_ROOM_COOL_TARGET_DAY, DEFAULT_ROOM_COOL_TARGET_DAY)),
            CONF_ROOM_COOL_TARGET_NIGHT: float(room.get(CONF_ROOM_COOL_TARGET_NIGHT, DEFAULT_ROOM_COOL_TARGET_NIGHT)),
            CONF_ROOM_CLIMATE_FAN_MODE: str(room.get(CONF_ROOM_CLIMATE_FAN_MODE, DEFAULT_ROOM_CLIMATE_FAN_MODE)),
            CONF_ROOM_CLIMATE_PRESET: str(room.get(CONF_ROOM_CLIMATE_PRESET, DEFAULT_ROOM_CLIMATE_PRESET)),
            CONF_ROOM_CLIMATE_HVAC_MODE: str(room.get(CONF_ROOM_CLIMATE_HVAC_MODE, DEFAULT_ROOM_CLIMATE_HVAC_MODE)),
            CONF_ROOM_CLIMATE_HEAT_BOOST: bool(room.get(CONF_ROOM_CLIMATE_HEAT_BOOST, DEFAULT_ROOM_CLIMATE_HEAT_BOOST)),
        }

    return normalized


def _optional_temperature(value: Any) -> float | None:
    """Optionale Temperatur: leer/ungültig → None (= automatisch)."""
    if value is None or value == "" or isinstance(value, bool):
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _non_negative_float(value: Any) -> float:
    """Zahl >= 0, bei ungültigen Werten 0."""
    try:
        return max(0.0, float(value))
    except (TypeError, ValueError):
        return 0.0


def _normalize_circuits(circuits: Any) -> dict[str, dict[str, Any]]:
    """Heizkreise normalisieren."""
    if not isinstance(circuits, dict):
        return {}

    normalized: dict[str, dict[str, Any]] = {}
    for circuit_id, circuit in circuits.items():
        if not isinstance(circuit, dict):
            continue
        normalized[circuit_id] = {
            CONF_CIRCUIT_LABEL: circuit.get(CONF_CIRCUIT_LABEL, circuit_id),
            CONF_CIRCUIT_CONTROL_TYPE: circuit.get(CONF_CIRCUIT_CONTROL_TYPE, CONTROL_TYPE_THERMOSTAT),
            CONF_CIRCUIT_MAIN_THERMOSTAT: circuit.get(CONF_CIRCUIT_MAIN_THERMOSTAT, ""),
            CONF_CIRCUIT_MAIN_SWITCH: circuit.get(CONF_CIRCUIT_MAIN_SWITCH, ""),
            CONF_CIRCUIT_MAIN_SENSOR: circuit.get(CONF_CIRCUIT_MAIN_SENSOR, ""),
            CONF_CIRCUIT_IDLE_TEMPERATURE: _optional_temperature(
                circuit.get(CONF_CIRCUIT_IDLE_TEMPERATURE)
            ),
            CONF_CIRCUIT_ENABLED: bool(circuit.get(CONF_CIRCUIT_ENABLED, True)),
        }
    return normalized


def normalize_config(cfg: dict[str, Any]) -> dict[str, Any]:
    """Gesamte Config normalisieren."""
    normalized = dict(cfg)
    # Live-Status gehört nicht in die gespeicherte Konfiguration.
    normalized.pop("room_states", None)
    normalized.pop("room_status", None)
    normalized.setdefault(DATA_ENABLED, DEFAULT_ENABLED)
    normalized.setdefault(CONF_MAIN_CONTROL_TYPE, DEFAULT_MAIN_CONTROL_TYPE)
    normalized.setdefault(CONF_MAIN_SWITCH, "")
    normalized[CONF_MAIN_IDLE_TEMPERATURE] = _optional_temperature(
        normalized.get(CONF_MAIN_IDLE_TEMPERATURE)
    )
    normalized.setdefault(CONF_VACATION_ENABLED, DEFAULT_VACATION_ENABLED)
    normalized.setdefault(CONF_VACATION_TEMPERATURE, DEFAULT_VACATION_TEMPERATURE)
    normalized.setdefault(CONF_AWAY_ENABLED, DEFAULT_AWAY_ENABLED)
    normalized.setdefault(CONF_HEATING_MODE, DEFAULT_HEATING_MODE)
    normalized[CONF_ROOMS] = _normalize_rooms(normalized.get(CONF_ROOMS, {}))
    normalized[CONF_CIRCUITS] = _normalize_circuits(normalized.get(CONF_CIRCUITS, {}))
    normalized.setdefault(CONF_ENERGY_RESIDUAL_HEAT_HOLD, DEFAULT_ENERGY_RESIDUAL_HEAT_HOLD)
    normalized.setdefault(CONF_GLOBAL_TARGET_DAY, DEFAULT_GLOBAL_TARGET_DAY)
    normalized.setdefault(CONF_GLOBAL_TARGET_NIGHT, DEFAULT_GLOBAL_TARGET_NIGHT)
    normalized.setdefault(CONF_GLOBAL_AWAY_TEMPERATURE, DEFAULT_GLOBAL_AWAY_TEMPERATURE)
    normalized.setdefault(CONF_COOLING_ENABLED, DEFAULT_COOLING_ENABLED)
    normalized.setdefault(CONF_COOLING_AUTO, DEFAULT_COOLING_AUTO)
    normalized.setdefault(CONF_COOLING_THRESHOLD, DEFAULT_COOLING_THRESHOLD)
    normalized.setdefault(CONF_WINDOW_LOCK_ENABLED, DEFAULT_WINDOW_LOCK_ENABLED)
    normalized.setdefault(CONF_WINDOW_LOCK_START, DEFAULT_WINDOW_LOCK_START)
    normalized.setdefault(CONF_WINDOW_LOCK_END, DEFAULT_WINDOW_LOCK_END)
    normalized.setdefault(CONF_WINDOW_REMINDER_ENABLED, DEFAULT_WINDOW_REMINDER_ENABLED)
    normalized.setdefault(CONF_WINDOW_REMINDER_MINUTES, DEFAULT_WINDOW_REMINDER_MINUTES)
    normalized.setdefault(CONF_WINDOW_REMINDER_SERVICES, [])
    normalized.setdefault(CONF_WINDOW_REMINDER_TITLE, DEFAULT_WINDOW_REMINDER_TITLE)
    normalized.setdefault(CONF_WINDOW_REMINDER_TEXT, DEFAULT_WINDOW_REMINDER_TEXT)
    normalized.setdefault(CONF_GAS_KWH_PER_M3, DEFAULT_GAS_KWH_PER_M3)
    normalized.setdefault(CONF_HEAT_LOAD_W_M2, DEFAULT_HEAT_LOAD_W_M2)
    normalized.setdefault(CONF_DESIGN_OUTDOOR_TEMP, DEFAULT_DESIGN_OUTDOOR_TEMP)
    normalized.setdefault(CONF_FALLBACK_POWER_KW, DEFAULT_FALLBACK_POWER_KW)
    return normalized


