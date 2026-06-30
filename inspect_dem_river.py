#!/usr/bin/env python3
"""Small sanity-check script for DEM + river overlap before generating flood polygons."""

from __future__ import annotations

import argparse
from pathlib import Path

import geopandas as gpd
import numpy as np
import rasterio
from shapely.geometry import box


def main() -> None:
    parser = argparse.ArgumentParser(description="Inspect DEM/rive CRS and overlap.")
    parser.add_argument("--dem", required=True, type=Path)
    parser.add_argument("--river", required=True, type=Path)
    args = parser.parse_args()

    with rasterio.open(args.dem) as src:
        dem_bounds_geom = box(*src.bounds)
        print("DEM")
        print("---")
        print(f"Path: {args.dem}")
        print(f"CRS: {src.crs}")
        print(f"Size: {src.width} x {src.height}")
        print(f"Bounds: {src.bounds}")
        band = src.read(1, masked=True)
        print(f"Elevation min/max: {float(band.min()):.2f} / {float(band.max()):.2f}")

        river = gpd.read_file(args.river)
        print("\nRiver")
        print("-----")
        print(f"Path: {args.river}")
        print(f"CRS: {river.crs}")
        print(f"Features: {len(river)}")

        if river.crs is None:
            print("ERROR: river CRS is missing.")
            return

        river_dem = river.to_crs(src.crs)
        river_bounds = river_dem.total_bounds
        print(f"River bounds in DEM CRS: {river_bounds}")
        river_union = river_dem.geometry.unary_union
        print(f"River intersects DEM bounds: {river_union.intersects(dem_bounds_geom)}")


if __name__ == "__main__":
    main()
