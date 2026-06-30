#!/usr/bin/env python3
"""
Optional helper: reproject a DEM GeoTIFF to EPSG:32644, suitable for Uttarakhand/Chamoli.
Run this before flood-fill if your CartoDEM is still EPSG:4326.
"""

from __future__ import annotations

import argparse
from pathlib import Path

import rasterio
from rasterio.enums import Resampling
from rasterio.warp import calculate_default_transform, reproject


def main() -> None:
    parser = argparse.ArgumentParser(description="Reproject DEM to EPSG:32644 / UTM Zone 44N.")
    parser.add_argument("--in-dem", required=True, type=Path, help="Input DEM GeoTIFF")
    parser.add_argument("--out-dem", required=True, type=Path, help="Output projected DEM GeoTIFF")
    parser.add_argument("--dst-crs", default="EPSG:32644", help="Destination CRS. Default: EPSG:32644")
    args = parser.parse_args()

    with rasterio.open(args.in_dem) as src:
        transform, width, height = calculate_default_transform(
            src.crs,
            args.dst_crs,
            src.width,
            src.height,
            *src.bounds,
        )
        profile = src.profile.copy()
        profile.update(
            {
                "crs": args.dst_crs,
                "transform": transform,
                "width": width,
                "height": height,
                "compress": "deflate",
                "tiled": True,
                "BIGTIFF": "IF_SAFER",
            }
        )

        args.out_dem.parent.mkdir(parents=True, exist_ok=True)
        with rasterio.open(args.out_dem, "w", **profile) as dst:
            for band_idx in range(1, src.count + 1):
                reproject(
                    source=rasterio.band(src, band_idx),
                    destination=rasterio.band(dst, band_idx),
                    src_transform=src.transform,
                    src_crs=src.crs,
                    dst_transform=transform,
                    dst_crs=args.dst_crs,
                    resampling=Resampling.bilinear,
                )

    print(f"Wrote projected DEM: {args.out_dem}")


if __name__ == "__main__":
    main()
