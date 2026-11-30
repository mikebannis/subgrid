"""Write site/public/data/regions.json - the list the HUD's region switcher
reads at startup. Run after copying a region's generated data into
site/public/data/<region id>/, passing every region id that actually has
data there (not just ones configured in region.py).
"""

import json
import sys
from pathlib import Path

from region import REGIONS

SITE_DATA_DIR = Path(__file__).parent.parent / "site" / "public" / "data"

# every file loadRegionData() fetches in main.js - all must exist or the region
# fails to load at runtime (see main.js's switchRegion error handling)
REQUIRED_FILES = ["dem.json", "hrrr.json", "pins.json", "highways.json", "imagery.jpg"]


def main() -> None:
    ids = sys.argv[1:]
    if not ids:
        raise SystemExit(
            "usage: uv run python write_site_manifest.py <region-id> [<region-id> ...]"
        )

    manifest = []
    for region_id in ids:
        missing = [f for f in REQUIRED_FILES if not (SITE_DATA_DIR / region_id / f).exists()]
        if missing:
            raise SystemExit(
                f"site/public/data/{region_id}/ is missing {missing} - copy them there first"
            )
        manifest.append({"id": region_id, "label": REGIONS[region_id]["label"]})

    (SITE_DATA_DIR / "regions.json").write_text(json.dumps(manifest, indent=2))
    print(f"wrote regions.json: {[m['label'] for m in manifest]}")


if __name__ == "__main__":
    main()
