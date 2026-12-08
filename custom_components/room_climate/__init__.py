from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

from homeassistant.components.frontend import add_extra_js_url, remove_extra_js_url
from homeassistant.components.http import StaticPathConfig
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers import config_validation as cv, device_registry as dr, entity_registry as er

from .const import (
    CARD_FILENAME,
    CARD_URL_PATH,
    CONF_ROOMS,
    DOMAIN,
    PLATFORMS,
    THERMAL_COMFORT_KEYS,
    THERMAL_COMFORT_PLATFORM,
)
from .coordinator import RoomClimateConfigEntry, RoomClimateCoordinator
from .heating.runtime import async_prepare_heating, async_start_heating, async_stop_heating
from .heating.state import HEATING_KEY

_LOGGER = logging.getLogger(__name__)
# Configured through the UI only; required by hassfest because async_setup exists.
CONFIG_SCHEMA = cv.config_entry_only_config_schema(DOMAIN)
ROOM_ENTITY_SUFFIXES = (
    "_score",
    "_recommendation",
    "_ventilate_now",
    "_close_window",
    "_close_cover",
    "_mold_risk",
    "_reduce_heating",
)


def _card_resource_url(card_path: Path) -> str:
    # Use the file modification time as a lightweight cache buster so Home Assistant
    # loads the updated card bundle after integration upgrades.
    version_token = int(card_path.stat().st_mtime)
    return f"{CARD_URL_PATH}?v={version_token}"


def _configured_room_ids(entry: ConfigEntry) -> set[str]:
    config = {**entry.data, **entry.options}
    return {
        room["id"]
        for room in config.get(CONF_ROOMS, [])
        if isinstance(room, dict) and room.get("id")
    }


def _extract_room_id_from_unique_id(unique_id: str, entry_id: str) -> str | None:
    prefix = f"{entry_id}_"
    if not unique_id.startswith(prefix):
        return None

    remainder = unique_id[len(prefix):]
    for suffix in ROOM_ENTITY_SUFFIXES:
        if remainder.endswith(suffix):
            return remainder[: -len(suffix)]
    return None


def _extract_room_id_from_identifiers(identifiers: set[tuple[str, str]], entry_id: str) -> str | None:
    prefix = f"{entry_id}_"
    for domain, identifier in identifiers:
        if domain != DOMAIN or not identifier.startswith(prefix):
            continue
        return identifier[len(prefix):]
    return None


def _prune_removed_room_registry_entries(hass: HomeAssistant, entry: ConfigEntry) -> None:
    configured_room_ids = _configured_room_ids(entry)
    entity_registry = er.async_get(hass)
    device_registry = dr.async_get(hass)

    for entity_entry in er.async_entries_for_config_entry(entity_registry, entry.entry_id):
        room_id = _extract_room_id_from_unique_id(entity_entry.unique_id, entry.entry_id)
        if room_id and room_id not in configured_room_ids:
            entity_registry.async_remove(entity_entry.entity_id)

    for device_entry in dr.async_entries_for_config_entry(device_registry, entry.entry_id):
        room_id = _extract_room_id_from_identifiers(device_entry.identifiers, entry.entry_id)
        if room_id and room_id not in configured_room_ids:
            device_registry.async_remove_device(device_entry.id)


def _drop_thermal_comfort_sensors(hass: HomeAssistant, entry: ConfigEntry) -> None:
    """Forget configured Thermal Comfort sensors; the values are calculated now.

    The calculation gives the same categories from temperature and humidity.
    Sensors of other integrations stay configured as overrides.
    """
    registry = er.async_get(hass)
    for container_name in ("options", "data"):
        container = getattr(entry, container_name)
        rooms = container.get(CONF_ROOMS)
        if not isinstance(rooms, list):
            continue
        changed = False
        cleaned: list[Any] = []
        for room in rooms:
            if not isinstance(room, dict):
                cleaned.append(room)
                continue
            room = dict(room)
            for key in THERMAL_COMFORT_KEYS:
                entity_id = room.get(key)
                registry_entry = registry.async_get(entity_id) if entity_id else None
                if registry_entry is not None and registry_entry.platform == THERMAL_COMFORT_PLATFORM:
                    room[key] = ""
                    changed = True
            cleaned.append(room)
        if changed:
            new_container = {**container, CONF_ROOMS: cleaned}
            if container_name == "options":
                hass.config_entries.async_update_entry(entry, options=new_container)
            else:
                hass.config_entries.async_update_entry(entry, data=new_container)
            _LOGGER.info("Room Climate no longer uses Thermal Comfort sensors; values are calculated")


async def async_setup(hass: HomeAssistant, config: dict) -> bool:
    return True


async def async_setup_entry(hass: HomeAssistant, entry: RoomClimateConfigEntry) -> bool:
    _drop_thermal_comfort_sensors(hass, entry)
    coordinator = RoomClimateCoordinator(hass, entry)
    entry.runtime_data = coordinator
    # hass.data only keeps the shared card registration state.
    domain_data = hass.data.setdefault(DOMAIN, {})

    if not domain_data.get("card_registered"):
        card_path = Path(__file__).parent / "www" / CARD_FILENAME
        card_resource_url = _card_resource_url(card_path)
        try:
            await hass.http.async_register_static_paths(
                [StaticPathConfig(CARD_URL_PATH, str(card_path), cache_headers=False)]
            )
        except RuntimeError as err:
            if "method GET is already registered" not in str(err):
                raise
            _LOGGER.debug("Static path %s was already registered, reusing it", CARD_URL_PATH)
        add_extra_js_url(hass, card_resource_url)
        domain_data["card_registered"] = True
        domain_data["card_resource_url"] = card_resource_url

    await coordinator.async_config_entry_first_refresh()

    # Die Heizungssteuerung darf die Lüftungsempfehlungen nicht verhindern. Schlägt
    # ihre Vorbereitung fehl, läuft Room Climate ohne sie weiter.
    heating_ready = False
    try:
        heating_ready = await async_prepare_heating(hass, entry) is not None
    except Exception:
        _LOGGER.exception("Heizungssteuerung konnte nicht vorbereitet werden")
        domain_data.pop(HEATING_KEY, None)

    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)

    if heating_ready:
        try:
            await async_start_heating(hass, entry)
        except Exception:
            _LOGGER.exception("Heizungssteuerung konnte nicht gestartet werden")

    coordinator.start_window_tracking()
    _prune_removed_room_registry_entries(hass, entry)
    entry.async_on_unload(entry.add_update_listener(async_reload_entry))
    return True


async def async_unload_entry(hass: HomeAssistant, entry: RoomClimateConfigEntry) -> bool:
    unloaded = await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
    if unloaded:
        await async_stop_heating(hass)
        domain_data = hass.data.get(DOMAIN, {})
        # single_config_entry: unloading the entry removes the card resource.
        if domain_data.get("card_registered"):
            remove_extra_js_url(hass, domain_data.get("card_resource_url", CARD_URL_PATH))
            domain_data["card_registered"] = False
            domain_data.pop("card_resource_url", None)
    return unloaded


async def async_reload_entry(hass: HomeAssistant, entry: ConfigEntry) -> None:
    await hass.config_entries.async_reload(entry.entry_id)
