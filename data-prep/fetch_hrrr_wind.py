"""Pull HRRR isobaric wind (UGRD/VGRD) and geopotential height (HGT) for the
active region's bbox, across a range of forecast hours from one model run.
Uses Herbie to handle the GRIB2 inventory/byte-range fetching instead of the
manual .idx parsing in fetch_hrrr_terrain.py - wind needs 3 fields x ~8
levels x ~19 forecast hours, and Herbie already knows HRRR's (and RRFS's,
for later) S3 layout and caches downloads locally.

HRRR's isobaric UGRD/VGRD are relative to the Lambert Conformal grid's own
x/y axes, not true north/east (GRIB_uvRelativeToGrid=1), so they're rotated
to earth-relative components here before anything downstream treats them as
compass directions.
"""

import math
import sys
from pathlib import Path

import numpy as np
from herbie import Herbie

from region import FORECAST_HOURS, PRESSURE_LEVELS_HPA, get_region

OUT_DIR = Path(__file__).parent / "output"
OUT_DIR.mkdir(exist_ok=True)

_region = get_region()
REGION_NAME, BBOX = _region.name, _region.bbox

SEARCH_PATTERN = r":(UGRD|VGRD|HGT):(" + "|".join(str(p) for p in PRESSURE_LEVELS_HPA) + r") mb:"


def rotate_grid_to_earth(
    u_grid: np.ndarray, v_grid: np.ndarray, lon: np.ndarray, attrs: dict
) -> tuple[np.ndarray, np.ndarray]:
    """:param u_grid: grid-relative u component, any shape broadcastable with lon
    :param v_grid: grid-relative v component, same shape as u_grid
    :param lon: longitude (degrees east) at each point, broadcastable with u_grid/v_grid
    :param attrs: a wind DataArray's .attrs from cfgrib (carries the grid's own
        Lambert Conformal parameters, so this also works unchanged for RRFS if
        its grid differs)
    :return: (u_earth, v_earth) - true east/north wind components
    """
    lat1 = attrs["GRIB_Latin1InDegrees"]
    lat2 = attrs["GRIB_Latin2InDegrees"]
    lov = attrs["GRIB_LoVInDegrees"]
    if abs(lat1 - lat2) < 1e-6:
        cone = math.sin(math.radians(lat1))  # tangent case - HRRR/RRFS CONUS grids are this
    else:
        cone = math.log(math.cos(math.radians(lat1)) / math.cos(math.radians(lat2))) / math.log(
            math.tan(math.radians(45 + lat2 / 2)) / math.tan(math.radians(45 + lat1 / 2))
        )

    diff = lon - lov
    diff = np.where(diff > 180, diff - 360, diff)
    diff = np.where(diff < -180, diff + 360, diff)
    alpha = np.radians(diff) * cone

    u_earth = v_grid * np.sin(alpha) + u_grid * np.cos(alpha)
    v_earth = v_grid * np.cos(alpha) - u_grid * np.sin(alpha)
    return u_earth, v_earth


def main() -> None:
    print(f"region: {REGION_NAME} {BBOX}")
    date, hour = (sys.argv[1], sys.argv[2]) if len(sys.argv) > 2 else ("2026-11-29", "00")
    run = f"{date} {hour}:00"

    mask = None
    r0 = r1 = c0 = c1 = None
    all_u, all_v, all_height = [], [], []
    hours_fetched = []

    for fxx in FORECAST_HOURS:
        print(f"fetching hour f{fxx:02d}...")
        H = Herbie(run, model="hrrr", product="prs", fxx=fxx)
        ds = H.xarray(SEARCH_PATTERN)
        # same native grid every forecast hour - compute the bbox mask/slice once
        if mask is None:
            lat = ds.latitude.values
            lon = ds.longitude.values - 360  # cfgrib gives 0-360 longitudes
            mask = (
                (lat >= BBOX["lat_min"])
                & (lat <= BBOX["lat_max"])
                & (lon >= BBOX["lon_min"])
                & (lon <= BBOX["lon_max"])
            )
            rows, cols = mask.nonzero()
            r0, r1 = rows.min(), rows.max() + 1
            c0, c1 = cols.min(), cols.max() + 1
            sub_lat = lat[r0:r1, c0:c1]
            sub_lon = lon[r0:r1, c0:c1]
            # levels sorted high-to-low pressure as fetched; keep that order,
            # align.py sorts by height instead
            levels = ds.isobaricInhPa.values.copy()

        u_grid = ds.u.values[:, r0:r1, c0:c1]
        v_grid = ds.v.values[:, r0:r1, c0:c1]
        height = ds.gh.values[:, r0:r1, c0:c1]
        u_earth, v_earth = rotate_grid_to_earth(
            u_grid, v_grid, sub_lon[np.newaxis, :, :], ds.u.attrs
        )

        all_u.append(u_earth.astype(np.float32))
        all_v.append(v_earth.astype(np.float32))
        all_height.append(height.astype(np.float32))
        hours_fetched.append(fxx)

    np.savez(
        OUT_DIR / "hrrr_wind_subset.npz",
        lat=sub_lat,
        lon=sub_lon,
        hours=np.array(hours_fetched, dtype=np.int32),
        levels=levels.astype(np.float32),
        u=np.stack(all_u),  # (hour, level, row, col)
        v=np.stack(all_v),
        height=np.stack(all_height),
    )
    print(
        f"wrote {OUT_DIR / 'hrrr_wind_subset.npz'}: {len(hours_fetched)} hours "
        f"x {len(levels)} levels x {sub_lat.shape}"
    )


if __name__ == "__main__":
    main()
