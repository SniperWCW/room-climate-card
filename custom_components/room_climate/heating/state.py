"""Gemeinsamer Laufzeitzustand der Heizungssteuerung.

Die Heizungskonfiguration liegt in einem eigenen Store und nicht im Config-Entry
der Integration. Sonst würde jede Änderung (auch die gelernten Werte der
Regelung) den Entry aktualisieren und damit die ganze Integration neu laden.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from homeassistant.core import HomeAssistant

from homeassistant.helpers import entity_registry as er

from ..const import CONF_ROOMS as VENTILATION_ROOMS_KEY
from ..const import DOMAIN
from .config import normalize_config
from .sharing import apply_shared
from .const import (
    CONF_ROOMS,
    DATA_CONTROLLER,
    DATA_ENABLED,
    DEFAULT_ENABLED,
)

HEATING_KEY = "heating"
STORE_KEY = f"{DOMAIN}.heating"
STORE_VERSION = 1
SAVE_DELAY_SECONDS = 1


@dataclass(frozen=True)
class HeatingScope:
    """Kennung der Heizungs-Entitäten.

    ``entry_id`` ist der Präfix aller Unique-IDs. Nach der Übernahme der
    früheren Smartdome-Integration ist das deren alte Entry-ID, damit die
    bestehenden Entitäten (Entity-IDs, Verlauf, Dashboards) erhalten bleiben.
    Bei einer Neuinstallation ist es die Entry-ID von Room Climate.
    """

    entry_id: str


def get_heating_data(hass: HomeAssistant) -> dict[str, Any] | None:
    """Laufzeitdaten der Heizungssteuerung oder ``None``, wenn sie nicht aktiv ist."""
    return hass.data.get(DOMAIN, {}).get(HEATING_KEY)


def store_payload(data: dict[str, Any]) -> dict[str, Any]:
    """Inhalt, der im Store abgelegt wird."""
    payload: dict[str, Any] = {
        "uid_prefix": data["scope"].entry_id,
        "config": data["config"],
    }
    if data.get("migrated_from"):
        payload["migrated_from"] = data["migrated_from"]
    return payload


def persist_config(hass: HomeAssistant, data: dict[str, Any], cfg: dict[str, Any]) -> None:
    """Konfiguration übernehmen und verzögert speichern."""
    data["config"] = cfg
    data["store"].async_delay_save(lambda: store_payload(data), SAVE_DELAY_SECONDS)


def effective_config(
    hass: HomeAssistant, data: dict[str, Any], cfg: dict[str, Any]
) -> dict[str, Any]:
    """Konfiguration für die Regelung: eigene Werte plus Felder aus dem Dialog.

    Sensor, Fensterkontakte und Thermostat verknüpfter Räume stammen aus dem
    Konfigurationsdialog von Room Climate. Der Bericht über die Zuordnung landet
    in ``data["shared"]`` und wird dem Panel mitgegeben.
    """
    entry = data.get("entry")
    ventilation: list[Any] = []
    if entry is not None:
        merged = {**entry.data, **entry.options}
        rooms = merged.get(VENTILATION_ROOMS_KEY)
        ventilation = rooms if isinstance(rooms, list) else []

    registry = er.async_get(hass)

    def is_own_entity(entity_id: str) -> bool:
        entry_ = registry.async_get(entity_id)
        return entry_ is not None and entry_.platform == DOMAIN

    effective, report = apply_shared(cfg, ventilation, is_own_entity)
    data["shared"] = report
    return effective


def push_state(
    hass: HomeAssistant,
    cfg: dict[str, Any],
    room_states: dict[str, str] | None = None,
    room_status: dict[str, dict[str, Any]] | None = None,
) -> None:
    """Globalen UI-Zustand für das Panel aktualisieren."""
    data = get_heating_data(hass)
    if data is not None:
        # Das Panel zeigt die berechneten Werte samt Bericht über die Zuordnung
        state_cfg = normalize_config(effective_config(hass, data, cfg))
        state_cfg["shared"] = data.get("shared", {})
    else:
        state_cfg = normalize_config(cfg)
    if room_states is not None:
        state_cfg["room_states"] = room_states
    if room_status is not None:
        state_cfg["room_status"] = room_status

    hass.states.async_set(
        f"{DOMAIN}.config",
        "active" if state_cfg.get(DATA_ENABLED, DEFAULT_ENABLED) else "disabled",
        attributes=state_cfg,
    )


def apply_room_config_update(
    hass: HomeAssistant,
    room_id: str,
    updates: dict[str, Any],
) -> None:
    """Raumconfig-Felder setzen, speichern und die Regelung sofort auslösen.

    Gemeinsam genutzt von den raumbasierten Switch-, Select- und
    Climate-Entitäten, damit alle denselben Update- und Speicherablauf haben.
    """
    data = get_heating_data(hass)
    if data is None:
        return

    cfg = dict(data["config"])
    rooms = dict(cfg.get(CONF_ROOMS, {}))
    room = dict(rooms.get(room_id, {}))
    room.update(updates)
    rooms[room_id] = room
    cfg[CONF_ROOMS] = rooms

    persist_config(hass, data, cfg)

    controller = data.get(DATA_CONTROLLER)
    if controller is not None:
        controller.update_config(effective_config(hass, data, cfg))
        controller._evaluate()  # sofort reagieren

    push_state(hass, cfg)
