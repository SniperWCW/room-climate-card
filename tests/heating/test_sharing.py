"""Gemeinsame Raumfelder: Zuordnung Lüftungsraum zu Heizungsraum und Übernahme."""

from __future__ import annotations

from heating_support import sharing_module as sh

VENT = [
    {"name": "Büro", "temperature": "sensor.buro_temp", "window": "binary_sensor.dach_buro", "climate": "climate.trv_buro"},
    {"name": "Küche", "temperature": "sensor.kueche_temp", "window": "", "climate": ""},
    {"name": "Schlafzimmer", "temperature": "sensor.schlaf_temp", "window": "binary_sensor.links", "climate": "climate.schlafzimmer_heizung"},
]


def _config():
    return {
        "rooms": {
            "buro": {"label": "Büro", "area_id": "buro", "sensor": "sensor.alt", "window_sensors": [], "thermostat": "climate.trv_buro"},
            "kuche": {"label": "Küche", "area_id": "kuche", "sensor": "sensor.kuche_alt", "window_sensors": ["binary_sensor.kuchenfenster"], "thermostat": "climate.trv_kuche"},
            "schlafzimmer": {"label": "Schlafzimmer", "area_id": "schlafzimmer", "sensor": "", "window_sensors": ["binary_sensor.rechts"], "thermostat": "climate.trv_schlaf"},
            "keller": {"label": "Keller", "area_id": "keller", "sensor": "sensor.keller", "window_sensors": [], "thermostat": "climate.trv_keller"},
        }
    }


def test_fold_name_ignores_umlauts_and_spelling():
    assert sh.fold_name("Büro") == sh.fold_name("buro") == sh.fold_name("Buero")
    assert sh.fold_name("Küche") == sh.fold_name("kueche")
    assert sh.fold_name("Gäste WC") == sh.fold_name("gaste_wc")


def test_rooms_are_matched_by_name_and_unlinked_rooms_stay_alone():
    matches = sh.match_rooms(_config()["rooms"], VENT)
    assert set(matches) == {"buro", "kuche", "schlafzimmer"}
    _, report = sh.apply_shared(_config(), VENT)
    assert report["keller"] == {"linked": None, "fields": {}}


def test_dialog_values_win_and_heating_values_fill_gaps():
    eff, report = sh.apply_shared(_config(), VENT)
    buro = eff["rooms"]["buro"]
    assert buro["sensor"] == "sensor.buro_temp"
    assert buro["window_sensors"] == ["binary_sensor.dach_buro"]
    # Küche: Dialog hat kein Fenster und keinen Thermostat, die Heizung behält ihre
    kuche = eff["rooms"]["kuche"]
    assert kuche["window_sensors"] == ["binary_sensor.kuchenfenster"]
    assert kuche["thermostat"] == "climate.trv_kuche"
    assert report["kuche"]["fields"]["window_sensors"]["source"] == "heating"
    assert report["buro"]["fields"]["sensor"]["conflict"] is True
    assert report["buro"]["fields"]["thermostat"]["conflict"] is False


def test_windows_only_known_to_heating_are_kept():
    eff, _ = sh.apply_shared(_config(), VENT)
    assert eff["rooms"]["schlafzimmer"]["window_sensors"] == ["binary_sensor.links", "binary_sensor.rechts"]


def test_own_heating_entity_is_never_used_as_thermostat():
    eff, report = sh.apply_shared(_config(), VENT, is_own_entity=lambda e: e.endswith("_heizung"))
    assert eff["rooms"]["schlafzimmer"]["thermostat"] == "climate.trv_schlaf"
    assert report["schlafzimmer"]["fields"]["thermostat"]["source"] == "heating"


def test_apply_does_not_modify_the_stored_config():
    cfg = _config()
    sh.apply_shared(cfg, VENT)
    assert cfg == _config()


def test_strip_shared_keeps_dialog_values_out_of_the_store():
    stored = _config()
    eff, report = sh.apply_shared(stored, VENT)
    cleaned = sh.strip_shared(eff, stored, report)
    assert cleaned["rooms"]["buro"]["sensor"] == "sensor.alt"
    assert cleaned["rooms"]["buro"]["window_sensors"] == []
    assert cleaned["rooms"]["schlafzimmer"]["window_sensors"] == ["binary_sensor.rechts"]
    assert cleaned["rooms"]["keller"] == stored["rooms"]["keller"]


def test_strip_shared_keeps_user_edits_of_heating_only_fields():
    stored = _config()
    eff, report = sh.apply_shared(stored, VENT)
    eff["rooms"]["kuche"]["window_sensors"].append("binary_sensor.zweites")
    eff["rooms"]["kuche"]["sensor"] = "sensor.kuche_neu"
    cleaned = sh.strip_shared(eff, stored, report)
    assert cleaned["rooms"]["kuche"]["window_sensors"] == ["binary_sensor.kuchenfenster", "binary_sensor.zweites"]


def test_changed_dialog_value_replaces_the_old_one_after_a_save():
    stored = _config()
    eff, report = sh.apply_shared(stored, VENT)
    stored = sh.strip_shared(eff, stored, report)
    changed = [dict(VENT[0], window="binary_sensor.neu"), *VENT[1:]]
    eff2, _ = sh.apply_shared(stored, changed)
    assert eff2["rooms"]["buro"]["window_sensors"] == ["binary_sensor.neu"]
