#!/usr/bin/env python3
"""
Generates a single permanent river-channel volume polygon (the narrow strip
around the river itself), with DEM-sampled bed elevation and per-vertex wall
heights — same treatment as the flood-level polygons, but representing the
baseline channel that is always visible and whose water surface height is
driven directly by the slider, instead of jumping in only at danger level.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

import geopandas as gpd
import numpy as np
import rasterio
from rasterio.features import rasterize
from rasterio.transform import rowcol
from rasterio.warp import transform_geom
from shapely.geometry import mapping
from shapely.ops import unary_union


def sample_dem_at_coords(dem, transform, coords):
    if len(coords) == 0:
        return []
    rows_cols = [rowcol(transform, x, y) for x, y in coords]
    rows = np.clip(np.array([rc[0] for rc in rows_cols]), 0, dem.shape[0] - 1)
    cols = np.clip(np.array([rc[1] for rc in rows_cols]), 0, dem.shape[1] - 1)
    values = dem[rows, cols]
    return [float(v) if np.isfinite(v) else float("nan") for v in values]


def main():
    parser = argparse.ArgumentParser(description="Generate a permanent river channel volume polygon.")
    parser.add_argument("--dem", required=True, type=Path)
    parser.add_argument("--river", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path, help="Output GeoJSON path, e.g. web/data/river_channel.geojson")
    parser.add_argument("--channel-width", type=float, default=20.0, help="Half-width buffer in DEM CRS units (meters). Default 20.")
    args = parser.parse_args()

    src = rasterio.open(args.dem)
    band = src.read(1, masked=True)
    dem = band.astype("float32").filled(np.nan)
    dem_crs = src.crs
    transform = src.transform

    river = gpd.read_file(args.river).to_crs(dem_crs)
    river = river[~river.geometry.is_empty & river.geometry.notna()]

    buffered = unary_union([geom.buffer(args.channel_width) for geom in river.geometry])
    polys = [buffered] if buffered.geom_type == "Polygon" else list(buffered.geoms)

    features = []
    for poly in polys:
        if poly.is_empty:
            continue

        poly_mask = rasterize(
            [(mapping(poly), 1)], out_shape=dem.shape, transform=transform,
            fill=0, dtype="uint8", all_touched=True,
        ).astype(bool)
        values = dem[poly_mask]
        values = values[np.isfinite(values)]
        bed_elevation = float(np.min(values)) if values.size else 0.0

        ring = list(poly.exterior.coords)
        wall_min_heights = sample_dem_at_coords(dem, transform, ring)
        wall_min_heights = [h if np.isfinite(h) else bed_elevation for h in wall_min_heights]

        geom_4326 = transform_geom(dem_crs, "EPSG:4326", mapping(poly), precision=7)
        features.append({
            "type": "Feature",
            "properties": {
                "bed_elevation_m": round(bed_elevation, 3),
                "wall_min_heights": [round(h, 3) for h in wall_min_heights],
            },
            "geometry": geom_4326,
        })

    collection = {"type": "FeatureCollection", "features": features}
    args.out.parent.mkdir(parents=True, exist_ok=True)
    with args.out.open("w", encoding="utf-8") as f:
        json.dump(collection, f, ensure_ascii=False, separators=(",", ":"))

    print(f"Wrote {len(features)} channel polygon(s) to {args.out}")
    src.close()


if __name__ == "__main__":
    main()