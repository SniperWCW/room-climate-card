"""Start, Stop und Übernahme der Heizungssteuerung (ehemals Smartdome Heat Control)."""
from __future__ import annotations

import json
import logging
import os
import uuid
from typing import Any

import voluptuous as vol
from homeassistant.components import frontend, persistent_notification, websocket_api
from homeassistant.components.http import StaticPathConfig
from homeassistant.config_entries import ConfigEntry, ConfigEntryState
from homeassistant.const import EVENT_HOMEASSISTANT_STARTED
from homeassistant.core import HomeAssistant, ServiceCall, callback
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers.storage import Store
from homeassistant.loader import async_get_custom_components

from ..const import CONF_HEATING_ENABLED, DOMAIN
from .config import normalize_config
from .const import (
    CONF_CIRCUITS,
    CONF_ROOM_LEARNED_OVERSHOOT,
    CONF_ROOM_LEARNED_OVERSHOOT_LONG,
    CONF_ROOM_LEARNED_OVERSHOOT_MEDIUM,
    CONF_ROOM_LEARNED_OVERSHOOT_SHORT,
    CONF_ROOM_CALLING_FOR_HEAT,
    CONF_ROOM_CYCLE_PEAK_TEMP,
    CONF_ROOM_CYCLE_PEAKED,
    CONF_ROOM_CYCLE_START_TS,
    CONF_ROOM_CYCLE_TARGET_TEMP,
    CONF_ROOM_HEATING_CYCLE_ACTIVE,
    CONF_ROOM_WINDOW_SENSORS,
    CONF_ROOMS,
    DATA_CONTROLLER,
    DATA_ENABLED,
    DEFAULT_ENABLED,
    DEFAULT_ROOM_AWAY_TEMPERATURE,
    LEGACY_DOMAIN,
    SERVICE_ADD_ROOM,
    SERVICE_REMOVE_ROOM,
    SERVICE_RELOAD,
    SERVICE_UPDATE_CONFIG,
)
from .helpers import async_discover_rooms, deep_merge, normalize_window_sensors
from .sharing import strip_shared
from .state import (
    HEATING_KEY,
    STORE_KEY,
    STORE_VERSION,
    HeatingScope,
    effective_config,
    get_heating_data,
    persist_config,
    push_state,
    store_payload,
)

_LOGGER = logging.getLogger(__name__)

PANEL_URL_PATH = "heating_control"
STATIC_URL_PATH = "/room_climate_heating"
UI_DIRECTORY = os.path.join(os.path.dirname(os.path.dirname(__file__)), "heating_ui")

# Nur diese Felder pro Raum werden durch den Lernprozess aktualisiert.
# Alle anderen Felder (Nutzer-Config) werden dabei nicht angefasst.
_LEARNED_ROOM_KEYS = (
    CONF_ROOM_LEARNED_OVERSHOOT,
    CONF_ROOM_LEARNED_OVERSHOOT_SHORT,
    CONF_ROOM_LEARNED_OVERSHOOT_MEDIUM,
    CONF_ROOM_LEARNED_OVERSHOOT_LONG,
    CONF_ROOM_HEATING_CYCLE_ACTIVE,
    CONF_ROOM_CYCLE_TARGET_TEMP,
    CONF_ROOM_CYCLE_PEAK_TEMP,
    CONF_ROOM_CYCLE_START_TS,
    CONF_ROOM_CYCLE_PEAKED,
    CONF_ROOM_CALLING_FOR_HEAT,
)

NOTIFICATION_ID = f"{DOMAIN}_heating_legacy_conflict"


def heating_requested(entry: ConfigEntry) -> bool:
    """Ob die Heizungssteuerung in den Einstellungen eingeschaltet ist."""
    return bool({**entry.data, **entry.options}.get(CONF_HEATING_ENABLED, False))


def _legacy_entries(hass: HomeAssistant) -> list[ConfigEntry]:
    return hass.config_entries.async_entries(LEGACY_DOMAIN)


async def _legacy_is_running(hass: HomeAssistant, legacy_entries: list[ConfigEntry]) -> bool:
    """Ob die frühere Integration noch vorhanden ist und selbst regeln würde.

    Auch ein noch nicht geladener Ordner zählt, damit beim Start die Reihenfolge
    der Integrationen keine Rolle spielt.
    """
    if LEGACY_DOMAIN in hass.config.components:
        return True
    if any(legacy.state is ConfigEntryState.LOADED for legacy in legacy_entries):
        return True
    custom_components = await async_get_custom_components(hass)
    return LEGACY_DOMAIN in custom_components


async def _get_integration_version(hass: HomeAssistant) -> str:
    """Version aus manifest.json lesen (async-safe)."""
    manifest_path = os.path.join(os.path.dirname(os.path.dirname(__file__)), "manifest.json")

    def _read_manifest() -> str:
        try:
            with open(manifest_path, encoding="utf-8") as f:
                manifest = json.load(f)
            return str(manifest.get("version", "dev"))
        except Exception:
            _LOGGER.exception("Version aus manifest.json konnte nicht gelesen werden")
            return "dev"

    return await hass.async_add_executor_job(_read_manifest)


def _move_legacy_entities(
    hass: HomeAssistant, legacy: ConfigEntry, entry: ConfigEntry
) -> tuple[int, int]:
    """Entitäten der früheren Integration auf Room Climate umhängen.

    Entity-ID, Name, Verlauf und Dashboard-Verweise bleiben erhalten, weil sich
    nur Plattform und Config-Entry ändern, nicht die Unique-ID.
    """
    registry = er.async_get(hass)
    moved = 0
    failed = 0
    for entity in er.async_entries_for_config_entry(registry, legacy.entry_id):
        if entity.platform != LEGACY_DOMAIN:
            continue
        try:
            registry.async_update_entity_platform(
                entity.entity_id,
                DOMAIN,
                new_config_entry_id=entry.entry_id,
            )
            moved += 1
        except Exception:
            failed += 1
            _LOGGER.exception(
                "Entität %s konnte nicht auf Room Climate umgehängt werden",
                entity.entity_id,
            )
    return moved, failed


async def _async_take_over_legacy(
    hass: HomeAssistant,
    entry: ConfigEntry,
    store: Store,
    legacy: ConfigEntry,
) -> dict[str, Any] | None:
    """Konfiguration und Entitäten der früheren Smartdome-Integration übernehmen."""
    cfg = normalize_config(dict(legacy.data))
    scope = HeatingScope(entry_id=legacy.entry_id)
    data: dict[str, Any] = {
        "scope": scope,
        "config": cfg,
        "store": store,
        "migrated_from": legacy.entry_id,
    }
    # Zuerst sichern: Kommt es danach zu einem Fehler, steht die Konfiguration
    # trotzdem im Store und der nächste Start übernimmt nicht noch einmal.
    await store.async_save(store_payload(data))

    moved, failed = _move_legacy_entities(hass, legacy, entry)
    _LOGGER.info(
        "Smartdome-Übernahme: %s Entitäten umgehängt, %s Fehler", moved, failed
    )
    if failed:
        # Der alte Eintrag bleibt bestehen, damit nichts verloren geht.
        persistent_notification.async_create(
            hass,
            (
                f"Bei der Übernahme von Smartdome Heat Control konnten {failed} "
                "Entitäten nicht umgehängt werden. Der alte Eintrag wurde nicht "
                "gelöscht. Details stehen im Protokoll."
            ),
            title="Room Climate: Heizungs-Übernahme unvollständig",
            notification_id=f"{NOTIFICATION_ID}_partial",
        )
        return data

    try:
        await hass.config_entries.async_remove(legacy.entry_id)
    except Exception:
        _LOGGER.exception(
            "Alter Smartdome-Eintrag konnte nicht entfernt werden; "
            "er kann in den Integrationen manuell gelöscht werden"
        )
    return data


async def async_prepare_heating(
    hass: HomeAssistant, entry: ConfigEntry
) -> dict[str, Any] | None:
    """Heizungssteuerung vorbereiten (vor dem Anlegen der Plattformen).

    Gibt die Laufzeitdaten zurück oder ``None``, wenn die Heizung nicht aktiv ist.
    """
    legacy_entries = _legacy_entries(hass)
    if not heating_requested(entry) and not legacy_entries:
        return None

    if legacy_entries and await _legacy_is_running(hass, legacy_entries):
        persistent_notification.async_create(
            hass,
            (
                "Die Heizungssteuerung ist jetzt Teil von Room Climate. "
                "Smartdome Heat Control ist aber noch installiert und würde "
                "dieselben Thermostate regeln. Bitte den Ordner "
                "smartdome_heat_control aus custom_components entfernen und "
                "Home Assistant neu starten. Die Einstellungen werden dann "
                "automatisch übernommen."
            ),
            title="Room Climate: Smartdome Heat Control noch aktiv",
            notification_id=NOTIFICATION_ID,
        )
        _LOGGER.warning(
            "Heizungssteuerung von Room Climate bleibt aus, solange "
            "Smartdome Heat Control noch installiert ist"
        )
        return None

    store: Store = Store(hass, STORE_VERSION, STORE_KEY)
    stored = await store.async_load()

    data: dict[str, Any] | None = None
    if isinstance(stored, dict) and isinstance(stored.get("config"), dict):
        data = {
            "scope": HeatingScope(entry_id=str(stored.get("uid_prefix") or entry.entry_id)),
            "config": normalize_config(dict(stored["config"])),
            "store": store,
            "migrated_from": stored.get("migrated_from"),
        }
    elif legacy_entries:
        data = await _async_take_over_legacy(hass, entry, store, legacy_entries[0])
    else:
        data = {
            "scope": HeatingScope(entry_id=entry.entry_id),
            "config": normalize_config({}),
            "store": store,
            "migrated_from": None,
        }

    if data is None:
        return None

    persistent_notification.async_dismiss(hass, NOTIFICATION_ID)

    # Nach der Übernahme gilt die Heizung als eingeschaltet. Das geschieht vor dem
    # Registrieren des Update-Listeners und löst deshalb kein Neuladen aus.
    if not heating_requested(entry):
        hass.config_entries.async_update_entry(
            entry, options={**entry.options, CONF_HEATING_ENABLED: True}
        )

    from .controller import SmartHeatingController

    hass.data.setdefault(DOMAIN, {})
    hass.data[DOMAIN]["_heating_version"] = await _get_integration_version(hass)

    data["entry"] = entry
    controller = SmartHeatingController(hass, effective_config(hass, data, data["config"]))
    controller._enabled = bool(data["config"].get(DATA_ENABLED, DEFAULT_ENABLED))
    data[DATA_CONTROLLER] = controller
    hass.data[DOMAIN][HEATING_KEY] = data

    async def _persist_learned(learned: dict[str, Any]) -> None:
        # Aktuellen Stand aus den Laufzeitdaten holen (nicht den übergebenen
        # Snapshot verwenden). Das verhindert die Race-Condition, bei der ein
        # veralteter Snapshot die kurz zuvor gespeicherte Nutzer-Config überschreibt.
        current = dict(data["config"])
        current_rooms = current.get(CONF_ROOMS, {})
        learned_rooms = learned.get(CONF_ROOMS, {})

        changed = False
        for room_id, learned_room in learned_rooms.items():
            if room_id not in current_rooms:
                continue
            for key in _LEARNED_ROOM_KEYS:
                new_val = learned_room.get(key)
                if current_rooms[room_id].get(key) != new_val:
                    current_rooms[room_id][key] = new_val
                    changed = True

        if not changed:
            return

        _LOGGER.debug(
            "Gelernte Werte übernommen. Geänderte Räume: %s",
            [rid for rid in learned_rooms if rid in current_rooms],
        )
        persist_config(hass, data, current)

    controller.set_persist_callback(_persist_learned)

    def _on_room_states_updated(room_states: dict[str, str]) -> None:
        push_state(
            hass,
            data["config"],
            room_states=room_states,
            room_status=controller.get_panel_room_status(),
        )

    controller.set_state_callback(_on_room_states_updated)
    return data


async def async_start_heating(hass: HomeAssistant, entry: ConfigEntry) -> None:
    """Panel, Schnittstellen und Regelung starten (nach dem Anlegen der Plattformen)."""
    data = get_heating_data(hass)
    if data is None:
        return
    controller = data[DATA_CONTROLLER]

    await _async_register_frontend(hass)
    _async_register_ws(hass)
    _async_register_services(hass)
    push_state(hass, data["config"])

    if hass.is_running:
        await controller.async_start()
        return

    start_listener = None

    @callback
    def _start_when_ready(event) -> None:
        nonlocal start_listener
        start_listener = None
        hass.async_create_task(controller.async_start())

    start_listener = hass.bus.async_listen_once(
        EVENT_HOMEASSISTANT_STARTED, _start_when_ready
    )

    def _cleanup_start_listener() -> None:
        nonlocal start_listener
        if start_listener is not None:
            start_listener()
            start_listener = None

    entry.async_on_unload(_cleanup_start_listener)


async def async_stop_heating(hass: HomeAssistant) -> None:
    """Regelung anhalten und Panel entfernen."""
    domain_data = hass.data.get(DOMAIN, {})
    data = domain_data.pop(HEATING_KEY, None)
    if data is None:
        return

    controller = data.get(DATA_CONTROLLER)
    if controller is not None:
        await controller.async_stop()

    # Ausstehende verzögerte Speicherungen sofort schreiben, sonst lädt ein
    # Neustart der Integration den älteren Stand.
    await data["store"].async_save(store_payload(data))

    try:
        hass.states.async_remove(f"{DOMAIN}.config")
    except Exception:
        _LOGGER.debug("State %s.config konnte nicht entfernt werden", DOMAIN)

    if domain_data.get("_heating_panel_registered"):
        try:
            frontend.async_remove_panel(hass, PANEL_URL_PATH)
        except Exception:
            _LOGGER.debug("Panel %s konnte nicht entfernt werden", PANEL_URL_PATH)
        domain_data["_heating_panel_registered"] = False


async def _async_register_frontend(hass: HomeAssistant) -> None:
    """Statisches Frontend und Sidebar-Panel registrieren."""
    domain_data = hass.data[DOMAIN]
    version = domain_data.get("_heating_version", "dev")

    if not domain_data.get("_heating_static_registered"):
        if not os.path.exists(UI_DIRECTORY):
            _LOGGER.error("Frontend-Ordner 'heating_ui' nicht gefunden in %s", UI_DIRECTORY)
            return
        await hass.http.async_register_static_paths(
            [StaticPathConfig(STATIC_URL_PATH, UI_DIRECTORY, False)]
        )
        domain_data["_heating_static_registered"] = True

    if domain_data.get("_heating_panel_registered"):
        return

    frontend.async_register_built_in_panel(
        hass,
        component_name="iframe",
        sidebar_title="Room Climate Heizung",
        sidebar_icon="mdi:radiator",
        frontend_url_path=PANEL_URL_PATH,
        config={"url": f"{STATIC_URL_PATH}/index.html?v={version}"},
        require_admin=False,
    )
    domain_data["_heating_panel_registered"] = True


def _async_register_ws(hass: HomeAssistant) -> None:
    """WebSocket-Befehle für das Panel registrieren."""
    domain_data = hass.data[DOMAIN]
    if domain_data.get("_heating_ws_registered"):
        return

    @websocket_api.websocket_command(
        {
            vol.Required("type"): f"{DOMAIN}/save_config",
            vol.Required("config"): dict,
        }
    )
    @websocket_api.async_response
    async def ws_save_config(
        hass: HomeAssistant,
        connection: websocket_api.ActiveConnection,
        msg: dict[str, Any],
    ) -> None:
        data = get_heating_data(hass)
        if data is None:
            connection.send_error(msg["id"], "not_found", "Heizungssteuerung ist nicht aktiv")
            return

        new_cfg = strip_shared(
            normalize_config(dict(msg["config"])), data["config"], data.get("shared")
        )
        persist_config(hass, data, new_cfg)

        controller = data[DATA_CONTROLLER]
        controller.update_config(effective_config(hass, data, new_cfg))
        controller.set_enabled(bool(new_cfg.get(DATA_ENABLED, DEFAULT_ENABLED)))

        push_state(hass, new_cfg)
        connection.send_result(msg["id"], {"success": True})

    @websocket_api.websocket_command(
        {vol.Required("type"): f"{DOMAIN}/get_window_stats"}
    )
    @websocket_api.async_response
    async def ws_get_window_stats(
        hass: HomeAssistant,
        connection: websocket_api.ActiveConnection,
        msg: dict[str, Any],
    ) -> None:
        data = get_heating_data(hass)
        if data is None:
            connection.send_error(msg["id"], "not_found", "Heizungssteuerung ist nicht aktiv")
            return
        controller = data[DATA_CONTROLLER]
        rooms = data["config"].get(CONF_ROOMS, {})
        connection.send_result(
            msg["id"],
            {
                room_id: {
                    "label": room.get("label", room_id),
                    **controller.get_window_summary(room_id),
                }
                for room_id, room in rooms.items()
            },
        )

    websocket_api.async_register_command(hass, ws_save_config)
    websocket_api.async_register_command(hass, ws_get_window_stats)
    domain_data["_heating_ws_registered"] = True


def _apply_config(hass: HomeAssistant, data: dict[str, Any], cfg: dict[str, Any], *, set_enabled: bool = False) -> None:
    """Neue Konfiguration speichern, an die Regelung geben und das Panel informieren."""
    persist_config(hass, data, cfg)
    controller = data[DATA_CONTROLLER]
    controller.update_config(effective_config(hass, data, cfg))
    if set_enabled:
        controller.set_enabled(bool(cfg.get(DATA_ENABLED, DEFAULT_ENABLED)))
    push_state(hass, cfg)


def _async_register_services(hass: HomeAssistant) -> None:
    """Services für Panel und Automationen registrieren."""
    domain_data = hass.data[DOMAIN]
    if domain_data.get("_heating_services_registered"):
        return

    def _data_or_warn(service: str) -> dict[str, Any] | None:
        data = get_heating_data(hass)
        if data is None:
            _LOGGER.warning("Heizungssteuerung ist nicht aktiv, %s wird ignoriert", service)
        return data

    async def handle_update_config(call: ServiceCall) -> None:
        data = _data_or_warn(SERVICE_UPDATE_CONFIG)
        if data is None:
            return

        current_cfg = dict(data["config"])
        patch = dict(call.data.get("config", {}))

        # Räume und Heizkreise werden komplett ersetzt statt gemischt, damit
        # gelöschte Einträge wirklich verschwinden und nicht wieder auftauchen.
        if CONF_ROOMS in patch:
            current_cfg[CONF_ROOMS] = patch.pop(CONF_ROOMS)
        if CONF_CIRCUITS in patch:
            current_cfg[CONF_CIRCUITS] = patch.pop(CONF_CIRCUITS)

        deep_merge(current_cfg, patch)
        _apply_config(hass, data, normalize_config(current_cfg), set_enabled=True)

    async def handle_add_room(call: ServiceCall) -> None:
        data = _data_or_warn(SERVICE_ADD_ROOM)
        if data is None:
            return

        cfg = dict(data["config"])
        room_id = call.data.get("room_id") or f"room_{uuid.uuid4().hex[:8]}"
        room_label = call.data.get("label", "Neuer Raum")

        rooms = cfg.setdefault(CONF_ROOMS, {})
        if room_id not in rooms:
            rooms[room_id] = {
                "label": room_label,
                "area_id": call.data.get("area_id", ""),
                "thermostat": call.data.get("thermostat", ""),
                "sensor": call.data.get("sensor", ""),
                CONF_ROOM_WINDOW_SENSORS: normalize_window_sensors(
                    {
                        CONF_ROOM_WINDOW_SENSORS: call.data.get("window_sensors", []),
                        "window_sensor": call.data.get("window_sensor", ""),
                    }
                ),
                "target_day": call.data.get("target_day", 21.0),
                "target_night": call.data.get("target_night", 18.0),
                "away_temperature": call.data.get(
                    "away_temperature", DEFAULT_ROOM_AWAY_TEMPERATURE
                ),
                "day_start": call.data.get("day_start", ""),
                "night_start": call.data.get("night_start", ""),
                "enabled": call.data.get("enabled", True),
            }

        _apply_config(hass, data, normalize_config(cfg))

    async def handle_remove_room(call: ServiceCall) -> None:
        data = _data_or_warn(SERVICE_REMOVE_ROOM)
        if data is None:
            return

        cfg = dict(data["config"])
        room_id = call.data.get("room_id")
        if room_id and room_id in cfg.get(CONF_ROOMS, {}):
            del cfg[CONF_ROOMS][room_id]
            _apply_config(hass, data, normalize_config(cfg))

    async def handle_reload(call: ServiceCall) -> None:
        data = _data_or_warn(SERVICE_RELOAD)
        if data is None:
            return

        cfg = dict(data["config"])
        discovered_rooms = await async_discover_rooms(hass)
        existing_rooms = cfg.setdefault(CONF_ROOMS, {})

        for room_id, discovered_room in discovered_rooms.items():
            if room_id not in existing_rooms:
                existing_rooms[room_id] = {
                    **discovered_room,
                    "away_temperature": discovered_room.get(
                        "away_temperature", DEFAULT_ROOM_AWAY_TEMPERATURE
                    ),
                }
                continue

            existing = existing_rooms[room_id]
            existing_rooms[room_id] = {
                "label": existing.get("label", discovered_room.get("label", room_id)),
                "area_id": existing.get("area_id", discovered_room.get("area_id", "")),
                "thermostat": existing.get(
                    "thermostat", discovered_room.get("thermostat", "")
                ),
                "sensor": existing.get("sensor", discovered_room.get("sensor", "")),
                "window_sensor": "",
                CONF_ROOM_WINDOW_SENSORS: (
                    normalize_window_sensors(existing)
                    if CONF_ROOM_WINDOW_SENSORS in existing
                    or existing.get("window_sensor")
                    else normalize_window_sensors(discovered_room)
                ),
                "target_day": existing.get(
                    "target_day", discovered_room.get("target_day", 21.0)
                ),
                "target_night": existing.get(
                    "target_night", discovered_room.get("target_night", 18.0)
                ),
                "away_temperature": existing.get(
                    "away_temperature",
                    discovered_room.get(
                        "away_temperature", DEFAULT_ROOM_AWAY_TEMPERATURE
                    ),
                ),
                "day_start": existing.get("day_start", ""),
                "night_start": existing.get("night_start", ""),
                "enabled": existing.get("enabled", True),
            }

        _apply_config(hass, data, normalize_config(cfg))

    hass.services.async_register(
        DOMAIN,
        SERVICE_UPDATE_CONFIG,
        handle_update_config,
        schema=vol.Schema({vol.Required("config"): dict}),
    )
    hass.services.async_register(DOMAIN, SERVICE_ADD_ROOM, handle_add_room)
    hass.services.async_register(
        DOMAIN,
        SERVICE_REMOVE_ROOM,
        handle_remove_room,
        schema=vol.Schema({vol.Required("room_id"): str}),
    )
    hass.services.async_register(DOMAIN, SERVICE_RELOAD, handle_reload)
    domain_data["_heating_services_registered"] = True
