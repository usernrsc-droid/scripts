# #!/usr/bin/env python3
# """
# Terrain-connected flood-fill polygon generator for CesiumJS.

# What this script does
# ---------------------
# 1. Reads a DEM GeoTIFF.
# 2. Reads a river line layer, reprojects it to the DEM CRS, and rasterizes it as seed cells.
# 3. For each absolute water level H, finds all DEM cells where elevation <= H.
# 4. Keeps only cells connected to the river seed cells, so water does not jump through hills
#    or appear in isolated depressions away from the river.
# 5. Polygonizes the connected flooded raster cells.
# 6. Writes one EPSG:4326 GeoJSON file per water level, plus a flood_index.json file for Cesium.

# This is a connected-cell "bathtub" reservoir model. It is useful for visual water-level
# visualization, but it is not a full hydraulic model. It does not solve velocity, roughness,
# travel time, discharge routing, bridges, culverts, or levee breach dynamics.
# """

# from __future__ import annotations

# import argparse
# import json
# import math
# import os
# import re
# from dataclasses import dataclass
# from pathlib import Path
# from typing import Iterable, List, Sequence, Tuple

# import geopandas as gpd
# import numpy as np
# import rasterio
# from rasterio.features import rasterize, shapes
# from rasterio.warp import transform_geom
# from scipy import ndimage
# from shapely.geometry import shape, mapping
# from shapely.ops import unary_union
# from tqdm import tqdm


# @dataclass(frozen=True)
# class LevelResult:
#     level: float
#     filename: str
#     flooded_cells: int
#     polygon_count: int
#     area_dem_units: float


# def parse_levels(text: str) -> List[float]:
#     """Parse either comma levels or start:stop:step.

#     Examples:
#         1320,1325,1330
#         1320:1400:5    # inclusive-ish, includes 1400 when exactly hit
#     """
#     text = text.strip()
#     if not text:
#         raise ValueError("--levels cannot be empty")

#     if ":" in text:
#         parts = [float(p) for p in text.split(":")]
#         if len(parts) != 3:
#             raise ValueError("Range syntax must be start:stop:step, for example 1320:1400:5")
#         start, stop, step = parts
#         if step <= 0:
#             raise ValueError("Level step must be positive")
#         if stop < start:
#             raise ValueError("Level stop must be >= start")
#         values = []
#         value = start
#         # Small epsilon avoids missing the last value due to floating point drift.
#         while value <= stop + step * 1e-9:
#             values.append(round(value, 6))
#             value += step
#         return values

#     values = [float(p.strip()) for p in text.split(",") if p.strip()]
#     if not values:
#         raise ValueError("No valid levels found")
#     return sorted(set(round(v, 6) for v in values))


# def level_to_filename(level: float) -> str:
#     """Create stable file names such as level_1320p00.geojson."""
#     sign = "m" if level < 0 else ""
#     safe = f"{abs(level):.2f}".replace(".", "p")
#     return f"level_{sign}{safe}.geojson"


# def read_dem(dem_path: Path):
#     src = rasterio.open(dem_path)
#     band = src.read(1, masked=True)

#     if src.crs is None:
#         src.close()
#         raise ValueError("DEM has no CRS. Define/reproject the DEM before running this script.")

#     # Convert masked/nodata cells to nan for simple comparisons.
#     dem = band.astype("float32").filled(np.nan)
#     valid = np.isfinite(dem)

#     return src, dem, valid


# def load_river_as_dem_crs(river_path: Path, dem_crs) -> gpd.GeoDataFrame:
#     river = gpd.read_file(river_path)
#     if river.empty:
#         raise ValueError(f"River layer is empty: {river_path}")
#     if river.crs is None:
#         raise ValueError("River layer has no CRS. Define the CRS before running this script.")

#     river = river[~river.geometry.is_empty & river.geometry.notna()].copy()
#     if river.empty:
#         raise ValueError("River layer contains no valid geometries.")

#     river = river.to_crs(dem_crs)
#     return river


# def rasterize_river_seeds(
#     river: gpd.GeoDataFrame,
#     out_shape: Tuple[int, int],
#     transform,
#     buffer_distance: float,
# ) -> np.ndarray:
#     """Rasterize the river as seed cells.

#     buffer_distance is in DEM CRS units. Use meters if the DEM is projected, for example EPSG:32644.
#     For a 30 m DEM, a buffer of 30-60 m usually works well.
#     """
#     if buffer_distance > 0:
#         geoms = [geom.buffer(buffer_distance) for geom in river.geometry if geom is not None and not geom.is_empty]
#     else:
#         geoms = [geom for geom in river.geometry if geom is not None and not geom.is_empty]

#     seeds = rasterize(
#         [(geom, 1) for geom in geoms],
#         out_shape=out_shape,
#         transform=transform,
#         fill=0,
#         dtype="uint8",
#         all_touched=True,
#     ).astype(bool)

#     if not seeds.any():
#         raise ValueError(
#             "River rasterization produced zero seed cells. Check overlap between DEM and river, CRS, "
#             "or increase --river-buffer."
#         )
#     return seeds


# def connected_flood_mask(
#     dem: np.ndarray,
#     valid: np.ndarray,
#     seeds: np.ndarray,
#     level: float,
#     connectivity: int,
# ) -> np.ndarray:
#     """Return cells with elevation <= level that are connected to river seed cells."""
#     below_level = valid & (dem <= level)
#     seed_inside = seeds & below_level

#     if not seed_inside.any():
#         return np.zeros(dem.shape, dtype=bool)

#     if connectivity == 4:
#         structure = ndimage.generate_binary_structure(2, 1)
#     elif connectivity == 8:
#         structure = ndimage.generate_binary_structure(2, 2)
#     else:
#         raise ValueError("connectivity must be 4 or 8")

#     # binary_propagation grows from the seed cells but is constrained by mask=below_level.
#     return ndimage.binary_propagation(seed_inside, structure=structure, mask=below_level).astype(bool)


# def polygonize_mask(
#     mask: np.ndarray,
#     transform,
#     dem_crs,
#     simplify_tolerance: float,
#     min_area: float,
# ) -> Tuple[List[dict], int, float]:
#     """Polygonize a binary flood mask and return EPSG:4326 GeoJSON features.

#     min_area and simplify_tolerance are in DEM CRS units. Use meters when the DEM is projected.
#     """
#     if not mask.any():
#         return [], 0, 0.0

#     polygons = []
#     for geom, value in shapes(mask.astype("uint8"), mask=mask, transform=transform):
#         if int(value) != 1:
#             continue
#         poly = shape(geom)
#         if poly.is_empty:
#             continue
#         if min_area > 0 and poly.area < min_area:
#             continue
#         polygons.append(poly)

#     if not polygons:
#         return [], 0, 0.0

#     dissolved = unary_union(polygons)
#     if simplify_tolerance > 0:
#         dissolved = dissolved.simplify(simplify_tolerance, preserve_topology=True)

#     if dissolved.geom_type == "Polygon":
#         out_polys = [dissolved]
#     elif dissolved.geom_type == "MultiPolygon":
#         out_polys = list(dissolved.geoms)
#     else:
#         out_polys = []

#     features = []
#     total_area = 0.0
#     for poly in out_polys:
#         if poly.is_empty:
#             continue
#         if min_area > 0 and poly.area < min_area:
#             continue
#         total_area += poly.area
#         geom_4326 = transform_geom(dem_crs, "EPSG:4326", mapping(poly), precision=7)
#         features.append(
#             {
#                 "type": "Feature",
#                 "properties": {},
#                 "geometry": geom_4326,
#             }
#         )

#     return features, len(features), float(total_area)


# def write_geojson(path: Path, features: List[dict], level: float, flooded_cells: int, area_dem_units: float) -> None:
#     collection = {
#         "type": "FeatureCollection",
#         "name": f"flood_level_{level:.2f}m",
#         "properties": {
#             "water_level_m": level,
#             "flooded_cells": flooded_cells,
#             "area_in_dem_crs_units_squared": area_dem_units,
#         },
#         "features": [],
#     }

#     for idx, feature in enumerate(features, start=1):
#         feature = dict(feature)
#         feature["properties"] = dict(feature.get("properties", {}))
#         feature["properties"].update(
#             {
#                 "id": idx,
#                 "water_level_m": level,
#                 "flooded_cells": flooded_cells,
#                 "area_in_dem_crs_units_squared": area_dem_units,
#             }
#         )
#         collection["features"].append(feature)

#     with path.open("w", encoding="utf-8") as f:
#         json.dump(collection, f, ensure_ascii=False, separators=(",", ":"))


# def write_index(
#     index_path: Path,
#     results: Sequence[LevelResult],
#     dem_path: Path,
#     river_path: Path,
#     dem_crs_text: str,
#     river_buffer: float,
#     connectivity: int,
# ) -> None:
#     levels = [r.level for r in results]
#     index = {
#         "model": "connected-cell terrain bathtub flood fill",
#         "description": "Only cells below each absolute water level and connected to the river seed are included.",
#         "dem_source": str(dem_path),
#         "river_source": str(river_path),
#         "dem_crs": dem_crs_text,
#         "river_buffer_dem_crs_units": river_buffer,
#         "connectivity": connectivity,
#         "level_unit": "meters above DEM vertical datum",
#         "levels": [
#             {
#                 "level": r.level,
#                 "file": f"flood_levels/{r.filename}",
#                 "flooded_cells": r.flooded_cells,
#                 "polygon_count": r.polygon_count,
#                 "area_in_dem_crs_units_squared": r.area_dem_units,
#             }
#             for r in results
#         ],
#         "min_level": min(levels) if levels else None,
#         "max_level": max(levels) if levels else None,
#     }
#     index_path.parent.mkdir(parents=True, exist_ok=True)
#     with index_path.open("w", encoding="utf-8") as f:
#         json.dump(index, f, ensure_ascii=False, indent=2)


# def main() -> None:
#     parser = argparse.ArgumentParser(
#         description="Generate connected terrain flood-fill GeoJSON polygons from DEM + river."
#     )
#     parser.add_argument("--dem", required=True, type=Path, help="Input DEM GeoTIFF path")
#     parser.add_argument("--river", required=True, type=Path, help="Input river line path: GeoJSON, SHP, or GPKG")
#     parser.add_argument("--out", required=True, type=Path, help="Output folder for per-level GeoJSON files")
#     parser.add_argument(
#         "--levels",
#         required=True,
#         help="Water levels in meters. Use comma list '1320,1325' or range '1320:1400:5'.",
#     )
#     parser.add_argument(
#         "--write-index",
#         required=True,
#         type=Path,
#         help="Path for flood_index.json used by the Cesium app, for example ../web/data/flood_index.json",
#     )
#     parser.add_argument(
#         "--river-buffer",
#         type=float,
#         default=45.0,
#         help="Buffer around river before rasterizing seeds, in DEM CRS units. For UTM DEM, meters. Default: 45",
#     )
#     parser.add_argument(
#         "--connectivity",
#         type=int,
#         choices=[4, 8],
#         default=8,
#         help="Cell connectivity. 8 is smoother; 4 is stricter. Default: 8",
#     )
#     parser.add_argument(
#         "--simplify",
#         type=float,
#         default=10.0,
#         help="Polygon simplification tolerance in DEM CRS units. Use 0 to disable. Default: 10",
#     )
#     parser.add_argument(
#         "--min-area",
#         type=float,
#         default=0.0,
#         help="Remove tiny polygons below this area in DEM CRS square units. Use 0 to disable. Default: 0",
#     )
#     args = parser.parse_args()

#     levels = parse_levels(args.levels)
#     args.out.mkdir(parents=True, exist_ok=True)

#     src, dem, valid = read_dem(args.dem)
#     try:
#         dem_crs = src.crs
#         transform = src.transform
#         out_shape = (src.height, src.width)

#         if dem_crs.is_geographic:
#             print(
#                 "WARNING: DEM CRS is geographic. Buffer, simplify, and area values are in degrees, not meters. "
#                 "For better results, reproject DEM and river to UTM Zone 44N for Uttarakhand, for example EPSG:32644."
#             )

#         print(f"DEM: {args.dem}")
#         print(f"DEM CRS: {dem_crs}")
#         print(f"DEM size: {src.width} x {src.height}")
#         print(f"Valid elevation range: {np.nanmin(dem):.2f} to {np.nanmax(dem):.2f} m")

#         river = load_river_as_dem_crs(args.river, dem_crs)
#         seeds = rasterize_river_seeds(river, out_shape, transform, args.river_buffer)
#         print(f"River seed cells: {int(seeds.sum())}")
#         print(f"Generating {len(levels)} water levels...")

#         results: List[LevelResult] = []
#         for level in tqdm(levels):
#             mask = connected_flood_mask(dem, valid, seeds, level, args.connectivity)
#             flooded_cells = int(mask.sum())
#             filename = level_to_filename(level)
#             out_file = args.out / filename

#             features, polygon_count, area = polygonize_mask(
#                 mask=mask,
#                 transform=transform,
#                 dem_crs=dem_crs,
#                 simplify_tolerance=args.simplify,
#                 min_area=args.min_area,
#             )
#             write_geojson(out_file, features, level, flooded_cells, area)
#             results.append(
#                 LevelResult(
#                     level=level,
#                     filename=filename,
#                     flooded_cells=flooded_cells,
#                     polygon_count=polygon_count,
#                     area_dem_units=area,
#                 )
#             )

#         write_index(
#             args.write_index,
#             results=results,
#             dem_path=args.dem,
#             river_path=args.river,
#             dem_crs_text=str(dem_crs),
#             river_buffer=args.river_buffer,
#             connectivity=args.connectivity,
#         )
#         print(f"Done. GeoJSON levels written to: {args.out}")
#         print(f"Cesium index written to: {args.write_index}")
#     finally:
#         src.close()


# if __name__ == "__main__":
#     main()

#!/usr/bin/env python3
"""
Terrain-connected flood-fill polygon generator for CesiumJS.

What this script does
---------------------
1. Reads a DEM GeoTIFF.
2. Reads a river line layer, reprojects it to the DEM CRS, and rasterizes it as seed cells.
3. For each absolute water level H, finds all DEM cells where elevation <= H.
4. Keeps only cells connected to the river seed cells, so water does not jump through hills
   or appear in isolated depressions away from the river.
5. Polygonizes the connected flooded raster cells.
6. NEW: For each output polygon, samples the DEM to get:
     - a real bed elevation (minimum terrain height under that flooded area)
     - per-vertex terrain heights along the polygon boundary ring
   These are written into the GeoJSON properties so Cesium can build a true 3D water
   volume (flat top + walls that hug the real terrain) instead of a floating flat sheet.
7. Writes one EPSG:4326 GeoJSON file per water level, plus a flood_index.json file for Cesium.

This is a connected-cell "bathtub" reservoir model. It is useful for visual water-level
visualization, but it is not a full hydraulic model. It does not solve velocity, roughness,
travel time, discharge routing, bridges, culverts, or levee breach dynamics.

No new Python packages are required beyond what the original script used:
  pip install geopandas numpy rasterio scipy shapely tqdm
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Iterable, List, Sequence, Tuple

import geopandas as gpd
import numpy as np
import rasterio
from rasterio.features import rasterize, shapes
from rasterio.transform import rowcol
from rasterio.warp import transform_geom
from scipy import ndimage
from shapely.geometry import shape, mapping
from shapely.ops import unary_union
from tqdm import tqdm


@dataclass(frozen=True)
class LevelResult:
    level: float
    filename: str
    flooded_cells: int
    polygon_count: int
    area_dem_units: float


def parse_levels(text: str) -> List[float]:
    """Parse either comma levels or start:stop:step.

    Examples:
        1320,1325,1330
        1320:1400:5    # inclusive-ish, includes 1400 when exactly hit
    """
    text = text.strip()
    if not text:
        raise ValueError("--levels cannot be empty")

    if ":" in text:
        parts = [float(p) for p in text.split(":")]
        if len(parts) != 3:
            raise ValueError("Range syntax must be start:stop:step, for example 1320:1400:5")
        start, stop, step = parts
        if step <= 0:
            raise ValueError("Level step must be positive")
        if stop < start:
            raise ValueError("Level stop must be >= start")
        values = []
        value = start
        while value <= stop + step * 1e-9:
            values.append(round(value, 6))
            value += step
        return values

    values = [float(p.strip()) for p in text.split(",") if p.strip()]
    if not values:
        raise ValueError("No valid levels found")
    return sorted(set(round(v, 6) for v in values))


def level_to_filename(level: float) -> str:
    sign = "m" if level < 0 else ""
    safe = f"{abs(level):.2f}".replace(".", "p")
    return f"level_{sign}{safe}.geojson"


def read_dem(dem_path: Path):
    src = rasterio.open(dem_path)
    band = src.read(1, masked=True)

    if src.crs is None:
        src.close()
        raise ValueError("DEM has no CRS. Define/reproject the DEM before running this script.")

    dem = band.astype("float32").filled(np.nan)
    valid = np.isfinite(dem)

    return src, dem, valid


def load_river_as_dem_crs(river_path: Path, dem_crs) -> gpd.GeoDataFrame:
    river = gpd.read_file(river_path)
    if river.empty:
        raise ValueError(f"River layer is empty: {river_path}")
    if river.crs is None:
        raise ValueError("River layer has no CRS. Define the CRS before running this script.")

    river = river[~river.geometry.is_empty & river.geometry.notna()].copy()
    if river.empty:
        raise ValueError("River layer contains no valid geometries.")

    river = river.to_crs(dem_crs)
    return river


def rasterize_river_seeds(
    river: gpd.GeoDataFrame,
    out_shape: Tuple[int, int],
    transform,
    buffer_distance: float,
) -> np.ndarray:
    if buffer_distance > 0:
        geoms = [geom.buffer(buffer_distance) for geom in river.geometry if geom is not None and not geom.is_empty]
    else:
        geoms = [geom for geom in river.geometry if geom is not None and not geom.is_empty]

    seeds = rasterize(
        [(geom, 1) for geom in geoms],
        out_shape=out_shape,
        transform=transform,
        fill=0,
        dtype="uint8",
        all_touched=True,
    ).astype(bool)

    if not seeds.any():
        raise ValueError(
            "River rasterization produced zero seed cells. Check overlap between DEM and river, CRS, "
            "or increase --river-buffer."
        )
    return seeds


def connected_flood_mask(
    dem: np.ndarray,
    valid: np.ndarray,
    seeds: np.ndarray,
    level: float,
    connectivity: int,
    corridor_mask: np.ndarray | None = None,
) -> np.ndarray:
    """Return cells with elevation <= level that are connected to river seed
    cells, optionally restricted to a corridor around the river so flood
    cannot leak into unrelated basins through distant saddle points."""
    below_level = valid & (dem <= level)

    if corridor_mask is not None:
        below_level = below_level & corridor_mask

    seed_inside = seeds & below_level

    if not seed_inside.any():
        return np.zeros(dem.shape, dtype=bool)

    if connectivity == 4:
        structure = ndimage.generate_binary_structure(2, 1)
    elif connectivity == 8:
        structure = ndimage.generate_binary_structure(2, 2)
    else:
        raise ValueError("connectivity must be 4 or 8")

    return ndimage.binary_propagation(seed_inside, structure=structure, mask=below_level).astype(bool)

# ---------------------------------------------------------------------------
# NEW: DEM sampling helpers for real volume (bed elevation + boundary heights)
# ---------------------------------------------------------------------------

def sample_dem_at_coords(
    dem: np.ndarray,
    transform,
    coords: Sequence[Tuple[float, float]],
) -> List[float]:
    """Sample DEM elevation (nearest-cell) at a list of (x, y) points in DEM CRS units."""
    if len(coords) == 0:
        return []

    rows_cols = [rowcol(transform, x, y) for x, y in coords]
    rows = np.clip(np.array([rc[0] for rc in rows_cols]), 0, dem.shape[0] - 1)
    cols = np.clip(np.array([rc[1] for rc in rows_cols]), 0, dem.shape[1] - 1)

    values = dem[rows, cols]
    return [float(v) if np.isfinite(v) else float("nan") for v in values]


def polygon_bed_elevation(
    dem: np.ndarray,
    flood_mask: np.ndarray,
    transform,
    polygon,
    out_shape: Tuple[int, int],
    fallback_level: float,
) -> float:
    """Real bed elevation for one polygon: min DEM value under this polygon's
    flooded cells. This becomes the bottom of the 3D water volume."""
    poly_mask = rasterize(
        [(mapping(polygon), 1)],
        out_shape=out_shape,
        transform=transform,
        fill=0,
        dtype="uint8",
        all_touched=True,
    ).astype(bool)

    combined = poly_mask & flood_mask
    values = dem[combined]
    values = values[np.isfinite(values)]

    if values.size == 0:
        # Fall back to a small offset below the water level so the volume
        # still has visible depth even if sampling failed for this polygon.
        return float(fallback_level - 2.0)

    return float(np.min(values))


def polygonize_mask(
    dem: np.ndarray,
    mask: np.ndarray,
    transform,
    dem_crs,
    simplify_tolerance: float,
    min_area: float,
    fallback_level: float,
) -> Tuple[List[dict], int, float]:
    """Polygonize a binary flood mask and return EPSG:4326 GeoJSON features.

    Each feature now also carries:
      - bed_elevation_m: real DEM-sampled minimum height under that polygon
      - wall_min_heights: per-vertex DEM-sampled heights along the exterior
        ring, in the SAME order/closure as geometry.coordinates[0]. Used by
        Cesium to build terrain-hugging WallGeometry around the water edge.
    """
    if not mask.any():
        return [], 0, 0.0

    out_shape = mask.shape

    polygons = []
    for geom, value in shapes(mask.astype("uint8"), mask=mask, transform=transform):
        if int(value) != 1:
            continue
        poly = shape(geom)
        if poly.is_empty:
            continue
        if min_area > 0 and poly.area < min_area:
            continue
        polygons.append(poly)

    if not polygons:
        return [], 0, 0.0

    dissolved = unary_union(polygons)
    if simplify_tolerance > 0:
        dissolved = dissolved.simplify(simplify_tolerance, preserve_topology=True)

    if dissolved.geom_type == "Polygon":
        out_polys = [dissolved]
    elif dissolved.geom_type == "MultiPolygon":
        out_polys = list(dissolved.geoms)
    else:
        out_polys = []

    features = []
    total_area = 0.0

    for poly in out_polys:
        if poly.is_empty:
            continue
        if min_area > 0 and poly.area < min_area:
            continue

        total_area += poly.area

        # Real bed elevation for this specific polygon (DEM CRS units, same
        # vertical units as the DEM, typically meters).
        bed_elevation = polygon_bed_elevation(
            dem=dem,
            flood_mask=mask,
            transform=transform,
            polygon=poly,
            out_shape=out_shape,
            fallback_level=fallback_level,
        )

        # Boundary ring in DEM CRS (before reprojecting), exterior only.
        # Holes are ignored for the wall geometry — acceptable simplification
        # for river/flood visualization, since interior holes are rare and
        # not visually important from outside the water.
        exterior_coords_dem_crs = list(poly.exterior.coords)
        wall_min_heights = sample_dem_at_coords(dem, transform, exterior_coords_dem_crs)

        # Replace any NaN samples (e.g. nodata gaps) with the polygon bed
        # elevation so the wall never has a broken/undefined vertex.
        wall_min_heights = [
            h if np.isfinite(h) else bed_elevation for h in wall_min_heights
        ]

        geom_4326 = transform_geom(dem_crs, "EPSG:4326", mapping(poly), precision=7)

        features.append(
            {
                "type": "Feature",
                "properties": {
                    "bed_elevation_m": round(bed_elevation, 3),
                    "wall_min_heights": [round(h, 3) for h in wall_min_heights],
                },
                "geometry": geom_4326,
            }
        )

    return features, len(features), float(total_area)


def write_geojson(path: Path, features: List[dict], level: float, flooded_cells: int, area_dem_units: float) -> None:
    collection = {
        "type": "FeatureCollection",
        "name": f"flood_level_{level:.2f}m",
        "properties": {
            "water_level_m": level,
            "flooded_cells": flooded_cells,
            "area_in_dem_crs_units_squared": area_dem_units,
        },
        "features": [],
    }

    for idx, feature in enumerate(features, start=1):
        feature = dict(feature)
        feature["properties"] = dict(feature.get("properties", {}))
        feature["properties"].update(
            {
                "id": idx,
                "water_level_m": level,
                "flooded_cells": flooded_cells,
                "area_in_dem_crs_units_squared": area_dem_units,
            }
        )
        collection["features"].append(feature)

    with path.open("w", encoding="utf-8") as f:
        json.dump(collection, f, ensure_ascii=False, separators=(",", ":"))


def write_index(
    index_path: Path,
    results: Sequence[LevelResult],
    dem_path: Path,
    river_path: Path,
    dem_crs_text: str,
    river_buffer: float,
    connectivity: int,
) -> None:
    levels = [r.level for r in results]
    index = {
        "model": "connected-cell terrain bathtub flood fill",
        "description": (
            "Only cells below each absolute water level and connected to the river seed "
            "are included. Each polygon also carries a DEM-sampled bed_elevation_m and "
            "per-vertex wall_min_heights for true 3D volume rendering."
        ),
        "dem_source": str(dem_path),
        "river_source": str(river_path),
        "dem_crs": dem_crs_text,
        "river_buffer_dem_crs_units": river_buffer,
        "connectivity": connectivity,
        "level_unit": "meters above DEM vertical datum",
        "levels": [
            {
                "level": r.level,
                "file": f"flood_levels/{r.filename}",
                "flooded_cells": r.flooded_cells,
                "polygon_count": r.polygon_count,
                "area_in_dem_crs_units_squared": r.area_dem_units,
            }
            for r in results
        ],
        "min_level": min(levels) if levels else None,
        "max_level": max(levels) if levels else None,
    }
    index_path.parent.mkdir(parents=True, exist_ok=True)
    with index_path.open("w", encoding="utf-8") as f:
        json.dump(index, f, ensure_ascii=False, indent=2)


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Generate connected terrain flood-fill GeoJSON polygons (with 3D volume data) from DEM + river."
    )
    parser.add_argument("--dem", required=True, type=Path, help="Input DEM GeoTIFF path")
    parser.add_argument("--river", required=True, type=Path, help="Input river line path: GeoJSON, SHP, or GPKG")
    parser.add_argument("--out", required=True, type=Path, help="Output folder for per-level GeoJSON files")
    parser.add_argument(
        "--levels",
        required=True,
        help="Water levels in meters. Use comma list '1320,1325' or range '1320:1400:5'.",
    )
    parser.add_argument(
        "--write-index",
        required=True,
        type=Path,
        help="Path for flood_index.json used by the Cesium app, for example ../web/data/flood_index.json",
    )
    parser.add_argument(
        "--river-buffer",
        type=float,
        default=45.0,
        help="Buffer around river before rasterizing seeds, in DEM CRS units. For UTM DEM, meters. Default: 45",
    )
    parser.add_argument(
        "--connectivity",
        type=int,
        choices=[4, 8],
        default=8,
        help="Cell connectivity. 8 is smoother; 4 is stricter. Default: 8",
    )
    parser.add_argument(
        "--simplify",
        type=float,
        default=10.0,
        help="Polygon simplification tolerance in DEM CRS units. Use 0 to disable. Default: 10",
    )
    parser.add_argument(
        "--min-area",
        type=float,
        default=0.0,
        help="Remove tiny polygons below this area in DEM CRS square units. Use 0 to disable. Default: 0",
    )
    
    parser.add_argument(
    "--max-corridor-distance",
    type=float,
    default=0.0,
    help=(
        "Maximum distance from the river (in DEM CRS units, e.g. meters) that "
        "flood water is allowed to spread, even if connected by elevation. "
        "Prevents flood leaking into separate basins/valleys through saddle "
        "points. Use 0 to disable (old unconstrained behavior)."
    ),
    )

    args = parser.parse_args()

    levels = parse_levels(args.levels)
    args.out.mkdir(parents=True, exist_ok=True)

    src, dem, valid = read_dem(args.dem)
    try:
        dem_crs = src.crs
        transform = src.transform
        out_shape = (src.height, src.width)

        if dem_crs.is_geographic:
            print(
                "WARNING: DEM CRS is geographic. Buffer, simplify, area, and bed/wall elevation "
                "sampling assume DEM CRS units are meters in spirit; for accurate results, "
                "reproject DEM and river to a projected CRS, e.g. EPSG:32644 for Uttarakhand."
            )

        print(f"DEM: {args.dem}")
        print(f"DEM CRS: {dem_crs}")
        print(f"DEM size: {src.width} x {src.height}")
        print(f"Valid elevation range: {np.nanmin(dem):.2f} to {np.nanmax(dem):.2f} m")

        river = load_river_as_dem_crs(args.river, dem_crs)
        seeds = rasterize_river_seeds(river, out_shape, transform, args.river_buffer)

        corridor_mask = None
        if args.max_corridor_distance > 0:
            print(f"Building {args.max_corridor_distance} m river corridor mask...")
            corridor_geoms = [
                geom.buffer(args.max_corridor_distance)
                for geom in river.geometry
                if geom is not None and not geom.is_empty
            ]
            corridor_mask = rasterize(
                [(geom, 1) for geom in corridor_geoms],
                out_shape=out_shape,
                transform=transform,
                fill=0,
                dtype="uint8",
                all_touched=True,
            ).astype(bool)
            print(f"Corridor cells: {int(corridor_mask.sum())}")

        print(f"River seed cells: {int(seeds.sum())}")
        print(f"Generating {len(levels)} water levels...")

        results: List[LevelResult] = []
        for level in tqdm(levels):
            mask = connected_flood_mask(dem, valid, seeds, level, args.connectivity, corridor_mask)
            flooded_cells = int(mask.sum())
            filename = level_to_filename(level)
            out_file = args.out / filename

            features, polygon_count, area = polygonize_mask(
                dem=dem,
                mask=mask,
                transform=transform,
                dem_crs=dem_crs,
                simplify_tolerance=args.simplify,
                min_area=args.min_area,
                fallback_level=level,
            )
            write_geojson(out_file, features, level, flooded_cells, area)
            results.append(
                LevelResult(
                    level=level,
                    filename=filename,
                    flooded_cells=flooded_cells,
                    polygon_count=polygon_count,
                    area_dem_units=area,
                )
            )

        write_index(
            args.write_index,
            results=results,
            dem_path=args.dem,
            river_path=args.river,
            dem_crs_text=str(dem_crs),
            river_buffer=args.river_buffer,
            connectivity=args.connectivity,
        )
        print(f"Done. GeoJSON levels written to: {args.out}")
        print(f"Cesium index written to: {args.write_index}")
    finally:
        src.close()


if __name__ == "__main__":
    main()
