"""Heating control inside Room Climate: opt-in setup and takeover of Smartdome."""

from __future__ import annotations

from homeassistant.config_entries import ConfigEntryState
from homeassistant.helpers import entity_registry as er
from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.room_climate.const import DOMAIN
from custom_components.room_climate.heating.const import LEGACY_DOMAIN
from custom_components.room_climate.heating.state import get_heating_data

from .conftest import set_room_states, set_weather

STORE_KEY = f"{DOMAIN}.heating"

HEATING_ROOM = {
    "label": "Wohnzimmer",
    "thermostat": "climate.wohnzimmer",
    "sensor": "sensor.wohnzimmer_temperatur",
    "window_sensors": ["binary_sensor.wohnzimmer_fenster"],
    "target_day": 21.0,
    "target_night": 18.0,
    "enabled": True,
}


def _heating_config() -> dict:
    return {"enabled": True, "rooms": {"wohnzimmer": dict(HEATING_ROOM)}}


def _legacy_entry(hass) -> MockConfigEntry:
    entry = MockConfigEntry(
        domain=LEGACY_DOMAIN,
        title="Smartdome Heat Control",
        entry_id="legacyentry",
        data=_heating_config(),
    )
    entry.add_to_hass(hass)
    return entry


async def _setup(hass, entry) -> None:
    set_room_states(hass)
    set_weather(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    assert entry.state is ConfigEntryState.LOADED


async def test_heating_is_off_by_default(hass, web_stack, config_entry):
    await _setup(hass, config_entry)

    assert get_heating_data(hass) is None
    assert hass.states.get(f"{DOMAIN}.config") is None
    registry = er.async_get(hass)
    assert not [
        entity
        for entity in er.async_entries_for_config_entry(registry, config_entry.entry_id)
        if entity.domain in {"climate", "switch", "number", "select"}
    ]

    assert await hass.config_entries.async_unload(config_entry.entry_id)
    await hass.async_block_till_done()


async def test_heating_enabled_creates_room_entities(hass, hass_storage, web_stack, config_entry):
    hass.config_entries.async_update_entry(config_entry, options={"heating_enabled": True})
    hass_storage[STORE_KEY] = {
        "version": 1,
        "key": STORE_KEY,
        "data": {"uid_prefix": "fixedprefix", "config": _heating_config()},
    }

    await _setup(hass, config_entry)

    assert get_heating_data(hass) is not None
    registry = er.async_get(hass)
    for platform, suffix in (
        ("climate", "room_wohnzimmer_climate"),
        ("sensor", "room_wohnzimmer_status"),
        ("switch", "room_wohnzimmer_enabled"),
        ("select", "room_wohnzimmer_heating_mode"),
        ("number", "vacation_temperature"),
    ):
        assert registry.async_get_entity_id(platform, DOMAIN, f"fixedprefix_{suffix}"), suffix
    assert hass.states.get(f"{DOMAIN}.config") is not None

    assert await hass.config_entries.async_unload(config_entry.entry_id)
    await hass.async_block_till_done()
    assert get_heating_data(hass) is None
    assert hass.states.get(f"{DOMAIN}.config") is None


async def test_shared_fields_come_from_the_configuration_dialog(hass, hass_storage, web_stack, config_entry):
    hass.config_entries.async_update_entry(config_entry, options={"heating_enabled": True})
    own = _heating_config()
    own["rooms"]["wohnzimmer"].update(
        {
            "sensor": "sensor.alt",
            "thermostat": "climate.alt",
            "window_sensors": ["binary_sensor.nur_heizung"],
        }
    )
    hass_storage[STORE_KEY] = {
        "version": 1,
        "key": STORE_KEY,
        "data": {"uid_prefix": "fixedprefix", "config": own},
    }

    await _setup(hass, config_entry)

    data = get_heating_data(hass)
    room = data["controller"].config["rooms"]["wohnzimmer"]
    assert room["sensor"] == "sensor.wohnzimmer_temperatur"
    assert room["thermostat"] == "climate.wohnzimmer"
    assert room["window_sensors"] == ["binary_sensor.wohnzimmer_fenster", "binary_sensor.nur_heizung"]
    # Der Store behält die eigenen Werte der Heizung
    stored = data["config"]["rooms"]["wohnzimmer"]
    assert stored["sensor"] == "sensor.alt"
    assert stored["thermostat"] == "climate.alt"
    # Das Panel bekommt Zuordnung und berechnete Werte
    attrs = hass.states.get(f"{DOMAIN}.config").attributes
    assert attrs["shared"]["wohnzimmer"]["linked"] == "Wohnzimmer"
    assert attrs["shared"]["wohnzimmer"]["fields"]["thermostat"]["conflict"] is True
    assert attrs["rooms"]["wohnzimmer"]["sensor"] == "sensor.wohnzimmer_temperatur"

    assert await hass.config_entries.async_unload(config_entry.entry_id)
    await hass.async_block_till_done()


async def test_takeover_keeps_entity_ids_and_config(hass, hass_storage, web_stack, config_entry):
    legacy = _legacy_entry(hass)
    registry = er.async_get(hass)
    legacy_climate = registry.async_get_or_create(
        "climate",
        LEGACY_DOMAIN,
        "legacyentry_room_wohnzimmer_climate",
        config_entry=legacy,
        suggested_object_id="wohnzimmer_heizung",
    )

    await _setup(hass, config_entry)

    moved = registry.async_get(legacy_climate.entity_id)
    assert moved is not None
    assert moved.entity_id == legacy_climate.entity_id
    assert moved.platform == DOMAIN
    assert moved.config_entry_id == config_entry.entry_id
    # Same unique id, so Home Assistant keeps history and dashboards.
    assert moved.unique_id == "legacyentry_room_wohnzimmer_climate"
    assert hass.states.get(legacy_climate.entity_id) is not None

    assert hass.config_entries.async_get_entry("legacyentry") is None
    data = get_heating_data(hass)
    assert data["scope"].entry_id == "legacyentry"
    assert data["config"]["rooms"]["wohnzimmer"]["label"] == "Wohnzimmer"
    assert config_entry.options.get("heating_enabled") is True

    assert await hass.config_entries.async_unload(config_entry.entry_id)
    await hass.async_block_till_done()


async def test_heating_stays_off_while_smartdome_is_installed(hass, hass_storage, web_stack, config_entry):
    _legacy_entry(hass)
    hass.config.components.add(LEGACY_DOMAIN)

    await _setup(hass, config_entry)

    assert get_heating_data(hass) is None
    assert hass.config_entries.async_get_entry("legacyentry") is not None
    assert STORE_KEY not in hass_storage

    assert await hass.config_entries.async_unload(config_entry.entry_id)
    await hass.async_block_till_done()
