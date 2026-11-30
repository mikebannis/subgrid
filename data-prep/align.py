"""Project the HRRR terrain subset and DEM subset into one shared local coordinate
frame (meters, origin at the bbox center) so the Three.js viewer can place both
directly without doing any geo math itself.

Uses Web Mercator (EPSG:3857) as an intermediate, scaled by cos(origin_lat) to
correct its latitude-dependent distance inflation back to true ground meters.
This is a flat-earth approximation that's accurate to a few meters over a
~25km region - fine for this prototype, not for anything bigger.
"""

import json
import math
from pathlib import Path

import numpy as np
from pyproj import Transformer

from region import WIND_ALT_STEPS_FT, get_region

OUT_DIR = Path(__file__).parent / "output"

_region = get_region()
REGION_NAME, BBOX, ORIGIN_LAT, ORIGIN_LON, PINS = (
    _region.name,
    _region.bbox,
    _region.origin_lat,
    _region.origin_lon,
    _region.pins,
)
SCALE = math.cos(math.radians(ORIGIN_LAT))  # Web Mercator -> true ground meters

DEM_TARGET_SIZE = 400  # decimate DEM to roughly this many points per side
FEET_TO_METERS = 0.3048

to_webmerc = Transformer.from_crs("EPSG:4326", "EPSG:3857", always_xy=True)


def lonlat_to_local(lon: np.ndarray, lat: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    x, y = to_webmerc.transform(lon, lat)
    ox, oy = to_webmerc.transform(ORIGIN_LON, ORIGIN_LAT)
    return (np.asarray(x) - ox) * SCALE, (np.asarray(y) - oy) * SCALE


def grid_to_json(local_x: np.ndarray, local_y: np.ndarray, elev: np.ndarray) -> dict:
    """local_x/local_y are 2D but only vary along one axis each (flat-earth
    approx of a geographic grid) - collapse to 1D axes for a smaller payload.
    """
    return {
        "width": elev.shape[1],
        "height": elev.shape[0],
        "x": local_x[0, :].tolist(),
        "y": local_y[:, 0].tolist(),
        "elev": elev.tolist(),
    }


def wind_grid_to_json(
    local_x: np.ndarray, local_y: np.ndarray, wind: dict, terrain_elev: np.ndarray
) -> dict:
    """Interpolate isobaric wind onto fixed MSL altitude steps (WIND_ALT_STEPS_FT,
    like XCSkies' winds-aloft layers - absolute height, not AGL), per cell/hour,
    then project to local meters like grid_to_json.

    :param local_x: 1D local-meter x axis (same convention as grid_to_json)
    :param local_y: 1D local-meter y axis
    :param wind: hrrr_wind_subset.npz contents - hours (H,), levels (L, mb, unused
        here), height (H,L,row,col) MSL meters, u/v (H,L,row,col) earth-relative m/s
    :param terrain_elev: (row,col) HRRR model terrain height in meters (hrrr.json's
        own elev) - used only to drop below-ground levels (common at low pressure
        levels over high terrain, which carry extrapolated/unphysical data), not
        to offset the altitude steps themselves
    :return: {width, height, x, y, altStepsFt, hours, u, v} - u/v are
        [hour][altStep][row][col], with null where that step falls outside the
        data's covered MSL range for that cell/hour (not extrapolated)
    """
    hours, height, u, v = wind["hours"], wind["height"], wind["u"], wind["v"]
    n_hours, n_levels, n_rows, n_cols = u.shape
    alt_steps_m = [ft * FEET_TO_METERS for ft in WIND_ALT_STEPS_FT]

    u_out = np.full((n_hours, len(alt_steps_m), n_rows, n_cols), np.nan, dtype=np.float32)
    v_out = np.full_like(u_out, np.nan)

    for h in range(n_hours):
        for r in range(n_rows):
            for c in range(n_cols):
                h_col = height[h, :, r, c]
                order = np.argsort(h_col)
                h_sorted = h_col[order]
                valid = h_sorted > terrain_elev[r, c]  # below-ground levels carry
                # extrapolated/unphysical data over high terrain - drop them
                if valid.sum() < 2:
                    continue
                h_valid = h_sorted[valid]
                u_valid = u[h][order, r, c][valid]
                v_valid = v[h][order, r, c][valid]
                lo, hi = h_valid[0], h_valid[-1]
                for s, target in enumerate(alt_steps_m):
                    if lo <= target <= hi:
                        u_out[h, s, r, c] = np.interp(target, h_valid, u_valid)
                        v_out[h, s, r, c] = np.interp(target, h_valid, v_valid)

    def to_nested(arr: np.ndarray) -> list:
        return [
            [[None if np.isnan(x) else float(x) for x in row] for row in level] for level in arr
        ]

    return {
        "width": n_cols,
        "height": n_rows,
        "x": local_x.tolist(),
        "y": local_y.tolist(),
        "altStepsFt": WIND_ALT_STEPS_FT,
        "hours": hours.tolist(),
        "u": [to_nested(u_out[h]) for h in range(n_hours)],
        "v": [to_nested(v_out[h]) for h in range(n_hours)],
    }


def main() -> None:
    print(f"region: {REGION_NAME} {BBOX}")
    hrrr = np.load(OUT_DIR / "hrrr_terrain_subset.npz")
    hx, hy = lonlat_to_local(hrrr["lon"], hrrr["lat"])
    hrrr_out = grid_to_json(hx, hy, hrrr["elev"].astype(np.float32))
    # actual HRRR cell spacing in our local frame (not assumed to be exactly 3000m)
    hrrr_out["cellSizeX"] = float(np.median(np.diff(hrrr_out["x"])))
    hrrr_out["cellSizeY"] = float(np.median(np.abs(np.diff(hrrr_out["y"]))))
    (OUT_DIR / "hrrr.json").write_text(json.dumps(hrrr_out))
    print(
        f"hrrr.json: {hrrr_out['width']}x{hrrr_out['height']} cells, "
        f"cell size ~{hrrr_out['cellSizeX']:.0f}x{hrrr_out['cellSizeY']:.0f}m"
    )

    wind_path = OUT_DIR / "hrrr_wind_subset.npz"
    if wind_path.exists():
        wind = np.load(wind_path)
        # same native HRRR grid/mask as the terrain subset above, so hx/hy apply directly
        wind_out = wind_grid_to_json(hx[0, :], hy[:, 0], wind, hrrr["elev"].astype(np.float32))
        (OUT_DIR / "wind.json").write_text(json.dumps(wind_out))
        print(
            f"wind.json: {len(wind_out['hours'])} hours x {len(wind_out['altStepsFt'])} alt steps"
        )
    else:
        print("no hrrr_wind_subset.npz found, skipping (run fetch_hrrr_wind.py first)")

    dem = np.load(OUT_DIR / "dem_subset.npz")
    step_r = max(1, dem["elev"].shape[0] // DEM_TARGET_SIZE)
    step_c = max(1, dem["elev"].shape[1] // DEM_TARGET_SIZE)
    dem_lat = dem["lat"][::step_r, ::step_c]
    dem_lon = dem["lon"][::step_r, ::step_c]
    dem_elev = dem["elev"][::step_r, ::step_c]
    dx, dy = lonlat_to_local(dem_lon, dem_lat)
    dem_out = grid_to_json(dx, dy, dem_elev.astype(np.float32))
    # UV coords into imagery.jpg, which fetch_imagery.py crops to exactly BBOX
    dem_out["u"] = (
        (dem_lon[0, :] - BBOX["lon_min"]) / (BBOX["lon_max"] - BBOX["lon_min"])
    ).tolist()
    dem_out["v"] = (
        (dem_lat[:, 0] - BBOX["lat_min"]) / (BBOX["lat_max"] - BBOX["lat_min"])
    ).tolist()
    (OUT_DIR / "dem.json").write_text(json.dumps(dem_out))
    print(
        f"dem.json: {dem_out['width']}x{dem_out['height']} points "
        f"(decimated from {dem['elev'].shape})"
    )

    dem_lon_1d, dem_lat_1d = dem_lon[0, :], dem_lat[:, 0]

    def sample_elev(lat: float, lon: float) -> float:
        c = int(np.argmin(np.abs(dem_lon_1d - lon)))
        r = int(np.argmin(np.abs(dem_lat_1d - lat)))
        return float(dem_elev[r, c])

    pins_out = []
    for pin in PINS:
        px, py = lonlat_to_local(np.array([pin["lon"]]), np.array([pin["lat"]]))
        pins_out.append(
            {
                "name": pin["name"],
                "x": float(px[0]),
                "y": float(py[0]),
                "elev": sample_elev(pin["lat"], pin["lon"]),
            }
        )
    (OUT_DIR / "pins.json").write_text(json.dumps(pins_out))
    print(f"pins.json: {[p['name'] for p in pins_out]}")

    highways_raw_path = OUT_DIR / "highways_raw.json"
    if highways_raw_path.exists():
        raw_ways = json.loads(highways_raw_path.read_text())
        ways_out = []
        by_label: dict[str, list[dict]] = {}
        for way in raw_ways:
            lats = np.array([p[0] for p in way["points"]])
            lons = np.array([p[1] for p in way["points"]])
            wx, wy = lonlat_to_local(lons, lats)
            way_entry = {
                "label": way["label"],
                "x": wx.tolist(),
                "y": wy.tolist(),
                "elev": [sample_elev(lat, lon) for lat, lon in zip(lats, lons, strict=True)],
            }
            ways_out.append(way_entry)
            by_label.setdefault(way["label"], []).append(way_entry)

        # one label per distinct ref, placed at the midpoint of its longest segment
        labels_out = []
        for label, segs in by_label.items():
            longest = max(segs, key=lambda s: len(s["x"]))
            mid = len(longest["x"]) // 2
            labels_out.append(
                {
                    "label": label,
                    "x": longest["x"][mid],
                    "y": longest["y"][mid],
                    "elev": longest["elev"][mid],
                }
            )

        (OUT_DIR / "highways.json").write_text(json.dumps({"ways": ways_out, "labels": labels_out}))
        print(f"highways.json: {len(ways_out)} segments, {len(labels_out)} labels")
    else:
        print("no highways_raw.json found, skipping (run fetch_highways.py first)")


if __name__ == "__main__":
    main()
