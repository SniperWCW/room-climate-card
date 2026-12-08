"""Gemeinsame Raumfelder von Lüftung und Heizung.

Temperatursensor, Fensterkontakte und Thermostat eines Raums werden im
Konfigurationsdialog von Room Climate gepflegt. Die Heizungsräume werden über den
Raumnamen den dortigen Räumen zugeordnet und übernehmen diese Felder. Die
Heizungskonfiguration selbst wird dabei nicht verändert: Die Regelung bekommt eine
berechnete Konfiguration, im Store bleiben die eigenen Werte der Heizung stehen.
Fehlt ein Wert im Dialog, gilt weiter der Wert der Heizung.
"""
from __future__ import annotations

import copy
import re
import unicodedata
from collections.abc import Callable
from typing import Any

from ..const import CONF_CLIMATE, CONF_ROOM_NAME, CONF_TEMPERATURE, CONF_WINDOW
from .const import (
    CONF_ROOM_AREA_ID,
    CONF_ROOM_LABEL,
    CONF_ROOM_SENSOR,
    CONF_ROOM_THERMOSTAT,
    CONF_ROOM_WINDOW_SENSORS,
    CONF_ROOMS,
)

# Felder der Heizungsräume, die aus dem Dialog stammen können
FIELD_SENSOR = CONF_ROOM_SENSOR
FIELD_WINDOWS = CONF_ROOM_WINDOW_SENSORS
FIELD_THERMOSTAT = CONF_ROOM_THERMOSTAT
SHARED_FIELDS = (FIELD_SENSOR, FIELD_WINDOWS, FIELD_THERMOSTAT)

SOURCE_DIALOG = "dialog"
SOURCE_HEATING = "heating"

_UMLAUT = str.maketrans({"ä": "a", "ö": "o", "ü": "u", "ß": "ss"})


def fold_name(value: Any) -> str:
    """Raumnamen vergleichbar machen: Büro, Buero und buro sind derselbe Raum."""
    text = str(value or "").strip().casefold().translate(_UMLAUT)
    text = unicodedata.normalize("NFKD", text)
    text = "".join(ch for ch in text if not unicodedata.combining(ch))
    text = re.sub(r"[^a-z0-9]+", "", text)
    return re.sub(r"(ae|oe|ue)", lambda m: m.group(1)[0], text)


def _entity_list(value: Any) -> list[str]:
    """Entity-IDs aus einem String oder einer Liste, ohne Leere und Doppelte."""
    items = value if isinstance(value, list) else [value]
    result: list[str] = []
    for item in items:
        if isinstance(item, str) and item.strip() and item.strip() not in result:
            result.append(item.strip())
    return result


def match_rooms(
    heating_rooms: dict[str, Any], ventilation_rooms: list[Any]
) -> dict[str, dict[str, Any]]:
    """Zuordnung Heizungsraum-ID -> Lüftungsraum (über Namen, dann über den Bereich)."""
    by_name: dict[str, dict[str, Any]] = {}
    for room in ventilation_rooms or []:
        if isinstance(room, dict):
            key = fold_name(room.get(CONF_ROOM_NAME))
            if key and key not in by_name:
                by_name[key] = room

    result: dict[str, dict[str, Any]] = {}
    used: set[int] = set()
    for room_id, room in (heating_rooms or {}).items():
        if not isinstance(room, dict):
            continue
        candidates = (
            fold_name(room.get(CONF_ROOM_LABEL)),
            fold_name(room.get(CONF_ROOM_AREA_ID)),
            fold_name(room_id),
        )
        for key in candidates:
            match = by_name.get(key) if key else None
            if match is not None and id(match) not in used:
                result[room_id] = match
                used.add(id(match))
                break
    return result


def apply_shared(
    config: dict[str, Any],
    ventilation_rooms: list[Any],
    is_own_entity: Callable[[str], bool] | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Berechnete Heizungskonfiguration und Bericht über die Zuordnung.

    Rückgabe: (Konfiguration für die Regelung, Bericht je Heizungsraum). Die
    übergebene Konfiguration wird nicht verändert.
    """
    effective = copy.deepcopy(config)
    heating_rooms = effective.get(CONF_ROOMS, {})
    matches = match_rooms(heating_rooms, ventilation_rooms)
    report: dict[str, Any] = {}

    for room_id, room in heating_rooms.items():
        if not isinstance(room, dict):
            continue
        vent = matches.get(room_id)
        if vent is None:
            report[room_id] = {"linked": None, "fields": {}}
            continue

        own_sensor = str(room.get(FIELD_SENSOR) or "")
        own_windows = _entity_list(room.get(FIELD_WINDOWS))
        own_thermostat = str(room.get(FIELD_THERMOSTAT) or "")
        fields: dict[str, Any] = {}

        # Temperatursensor
        dialog_sensor = next(iter(_entity_list(vent.get(CONF_TEMPERATURE))), "")
        if dialog_sensor:
            room[FIELD_SENSOR] = dialog_sensor
        fields[FIELD_SENSOR] = {
            "source": SOURCE_DIALOG if dialog_sensor else SOURCE_HEATING,
            "dialog": dialog_sensor,
            "heating": own_sensor,
            "conflict": bool(dialog_sensor and own_sensor and dialog_sensor != own_sensor),
        }

        # Fenster: Kontakte aus dem Dialog plus weitere, die nur die Heizung kennt
        dialog_windows = _entity_list(vent.get(CONF_WINDOW))
        if dialog_windows:
            merged = list(dialog_windows)
            merged.extend(w for w in own_windows if w not in merged)
            room[FIELD_WINDOWS] = merged
        fields[FIELD_WINDOWS] = {
            "source": SOURCE_DIALOG if dialog_windows else SOURCE_HEATING,
            "dialog": dialog_windows,
            "heating": own_windows,
            "conflict": False,
        }

        # Thermostat: die eigenen Heizungs-Entitäten sind nie ein Thermostat
        dialog_thermostat = str(vent.get(CONF_CLIMATE) or "")
        if dialog_thermostat and is_own_entity is not None and is_own_entity(dialog_thermostat):
            dialog_thermostat = ""
        if dialog_thermostat:
            room[FIELD_THERMOSTAT] = dialog_thermostat
        fields[FIELD_THERMOSTAT] = {
            "source": SOURCE_DIALOG if dialog_thermostat else SOURCE_HEATING,
            "dialog": dialog_thermostat,
            "heating": own_thermostat,
            "conflict": bool(
                dialog_thermostat and own_thermostat and dialog_thermostat != own_thermostat
            ),
        }

        report[room_id] = {
            "linked": str(vent.get(CONF_ROOM_NAME) or ""),
            "fields": fields,
        }

    return effective, report


def strip_shared(
    new_config: dict[str, Any],
    stored_config: dict[str, Any],
    report: dict[str, Any] | None,
) -> dict[str, Any]:
    """Aus dem Panel gespeicherte Konfiguration von Dialogwerten befreien.

    Das Panel zeigt die berechneten Werte. Gespeichert werden darf nur, was die
    Heizung selbst besitzt, sonst würden Dialogwerte im Store einfrieren.
    """
    cleaned = copy.deepcopy(new_config)
    rooms = cleaned.get(CONF_ROOMS, {})
    stored_rooms = (stored_config or {}).get(CONF_ROOMS, {})

    for room_id, room in rooms.items():
        info = (report or {}).get(room_id)
        if not isinstance(room, dict) or not info or not info.get("linked"):
            continue
        stored = stored_rooms.get(room_id, {}) if isinstance(stored_rooms, dict) else {}
        fields = info.get("fields", {})

        sensor = fields.get(FIELD_SENSOR, {})
        if sensor.get("source") == SOURCE_DIALOG:
            room[FIELD_SENSOR] = stored.get(FIELD_SENSOR, "")

        thermostat = fields.get(FIELD_THERMOSTAT, {})
        if thermostat.get("source") == SOURCE_DIALOG:
            room[FIELD_THERMOSTAT] = stored.get(FIELD_THERMOSTAT, "")

        windows = fields.get(FIELD_WINDOWS, {})
        dialog_windows = windows.get("dialog") or []
        if dialog_windows:
            room[FIELD_WINDOWS] = [
                w for w in _entity_list(room.get(FIELD_WINDOWS)) if w not in dialog_windows
            ]
            # Das alte Einzelfeld darf die Dialogwerte nicht wieder einschleusen
            if room.get("window_sensor") in dialog_windows:
                room["window_sensor"] = ""
    return cleaned
