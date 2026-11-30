"""Single source of truth for which area(s) the pipeline fetches/aligns.

To (re)generate one region: set SUBGRID_REGION (or change ACTIVE below), then
rerun fetch_hrrr_terrain.py / fetch_dem.py / fetch_imagery.py / fetch_highways.py
/ align.py and copy data-prep/output/*.json + imagery.jpg into
site/public/data/<region id>/. Then run write_site_manifest.py so the site's
region switcher knows that region exists.

The site can host many regions at once (each in its own site/public/data/<id>/
folder) and switch between them at runtime - this module only controls what
a single data-prep run targets.
"""

import os
from typing import Any, NamedTuple, TypedDict


class RegionConfig(TypedDict):
    label: str
    bbox: dict[str, float]
    pins: list[dict[str, Any]]


REGIONS: dict[str, RegionConfig] = {
    "golden": {
        "label": "Golden, CO",
        "bbox": {"lat_min": 39.64, "lat_max": 39.87, "lon_min": -105.37, "lon_max": -105.07},
        "pins": [
            {"name": "LO LZ", "lat": 39.74992603665513, "lon": -105.2306209586858},
            {"name": "North Launch", "lat": 39.7458888889, "lon": -105.2408055556},
        ],
    },
    "copper_frisco": {
        "label": "Copper Mountain / Frisco, CO",
        # Copper Mountain + Frisco + the Tenmile Range between them, Lake Dillon to the east
        "bbox": {"lat_min": 39.47, "lat_max": 39.62, "lon_min": -106.20, "lon_max": -106.02},
        "pins": [],
    },
    "pikes_peak_s16": {
        "label": "Pikes Peak / Section 16, CO",
        # Pikes Peak summit (14,115ft) to the Section 16 paragliding launch above Colorado
        # Springs - ~2400m of relief, the most dramatic of any region here
        "bbox": {"lat_min": 38.73, "lat_max": 38.95, "lon_min": -105.175, "lon_max": -104.83},
        "pins": [
            {"name": "Section 16", "lat": 38.8244, "lon": -104.897},
        ],
    },
}

ACTIVE = "golden"  # default if SUBGRID_REGION isn't set

# Wind forecast config - shared across all regions (not per-region, since they
# describe the model/pipeline, not the area), used by fetch_hrrr_wind.py/align.py.
PRESSURE_LEVELS_HPA = [
    1000,
    925,
    850,
    800,
    750,
    700,
    650,
    600,
    550,
    500,
]  # isobaric levels to fetch
WIND_ALT_STEPS_FT = [
    6000,
    8000,
    10000,
    12000,
    14000,
    16000,
]  # fixed MSL steps (like XCSkies), not AGL
FORECAST_HOURS = range(0, 19)  # hourly f00-f18 from one model run


class Region(NamedTuple):
    name: str
    bbox: dict[str, float]
    origin_lat: float
    origin_lon: float
    pins: list[dict[str, Any]]


def get_region(name: str | None = None) -> Region:
    """:param name: region key from REGIONS, or None to use SUBGRID_REGION / ACTIVE
    :return: the resolved region, as a Region(name, bbox, origin_lat, origin_lon, pins)
    """
    name = name or os.environ.get("SUBGRID_REGION", ACTIVE)
    cfg = REGIONS[name]
    bbox = cfg["bbox"]
    origin_lat = (bbox["lat_min"] + bbox["lat_max"]) / 2
    origin_lon = (bbox["lon_min"] + bbox["lon_max"]) / 2
    return Region(name, bbox, origin_lat, origin_lon, cfg["pins"])


def list_regions() -> list[dict]:
    """:return: [{"id": ..., "label": ...}, ...] for every configured region, for
    the site's region-switcher manifest.
    """
    return [{"id": name, "label": cfg["label"]} for name, cfg in REGIONS.items()]
