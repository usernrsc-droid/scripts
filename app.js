// /*
//   Cesium river-rise + connected inundation viewer.

//   Behaviour:
//   - Slider is shown as relative river water level: -15 m, 0 m, +25 m, +45 m, etc.
//   - Before danger level, only the river water surface rises vertically.
//   - At/after danger level, the DEM-based connected flood-fill polygon appears and expands laterally.
// */

// const CESIUM_ION_TOKEN =
//   "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJqdGkiOiI1ZTM1MTE2MC0xZjE4LTRhZjktYjMyNi00YWMzNjk4ZjJlNzYiLCJpZCI6NDQ1NTM4LCJpc3MiOiJodHRwczovL2FwaS5jZXNpdW0uY29tIiwiYXVkIjoidW5kZWZpbmVkX2RlZmF1bHQiLCJpYXQiOjE3ODE2NzUwMTB9.2RG0wJB-96X1rYXZ96wuCVZ7Vbz1howIZTsZgsFht30";
// const TERRAIN_ASSET_ID = 5005274; // Replace with your CartoDEM Cesium ion terrain asset ID.

// // Web data files
// const RIVER_GEOJSON_URL = "data/river.geojson";
// const FLOOD_INDEX_URL = "data/flood_index.json";

// // Your camera area around Joshimath / Alaknanda
// const CAMERA_VIEW = {
//   longitude: 79.566,
//   latitude: 30.5506,
//   height: 25000,
//   pitchDegrees: -55,
// };

// // Important simulation mapping:
// // Absolute DEM H = RIVER_REFERENCE_ELEVATION_M + relative slider value
// const RIVER_REFERENCE_ELEVATION_M = 1275;

// // Flood danger starts here.
// // Below this, only river water rises.
// // At/above this, flood polygon becomes visible.
// const DANGER_LEVEL_RELATIVE_M = 45;

// // First slider value after regenerating --levels 1260:1350:5
// const NORMAL_LOW_RELATIVE_M = -15;

// // Visual water settings
// const WATER_HEIGHT_OFFSET_METERS = 1.5;
// const WATER_ALPHA = 0.58;

// // River-ribbon settings before inundation
// const CHANNEL_BASE_WIDTH_PIXELS = 3;
// const CHANNEL_BANKFULL_WIDTH_PIXELS = 10;

// // Internal state
// let viewer;
// let riverDataSource = null;
// let activeWaterDataSource = null;
// let floodIndex = null;
// let currentLevelIndex = 0;

// let showLevelRequestId = 0;

// let riverWaterEntities = [];
// let currentAbsoluteWaterHeightM =
//   RIVER_REFERENCE_ELEVATION_M + NORMAL_LOW_RELATIVE_M;
// let currentRiverSurfaceWidthM = CHANNEL_BASE_WIDTH_PIXELS;

// const waterCache = new Map();

// const ui = {
//   slider: document.getElementById("levelSlider"),
//   levelLabel: document.getElementById("levelLabel"),
//   floodStats: document.getElementById("floodStats"),
//   waterToggle: document.getElementById("waterToggle"),
//   riverToggle: document.getElementById("riverToggle"),
//   prevButton: document.getElementById("prevButton"),
//   nextButton: document.getElementById("nextButton"),
// };

// function formatNumber(value, digits = 2) {
//   if (!Number.isFinite(value)) return "—";
//   return value.toLocaleString(undefined, {
//     maximumFractionDigits: digits,
//     minimumFractionDigits: digits,
//   });
// }

// function formatSigned(value, digits = 0) {
//   if (!Number.isFinite(value)) return "—";

//   const rounded = Number(value.toFixed(digits));
//   if (rounded > 0) return `+${rounded}`;
//   return `${rounded}`;
// }

// function setUiEnabled(enabled) {
//   ui.slider.disabled = !enabled;
//   ui.prevButton.disabled = !enabled;
//   ui.nextButton.disabled = !enabled;
// }

// function relativeLevelFromEntry(levelEntry) {
//   return levelEntry.level - RIVER_REFERENCE_ELEVATION_M;
// }

// function computeRiverSurfaceWidth(relativeLevelM) {
//   /*
//     This controls visual thickness of the clamped river-water line.
//     It gives the impression of rising river level before inundation begins.
//   */

//   const clamped = Math.max(
//     NORMAL_LOW_RELATIVE_M,
//     Math.min(relativeLevelM, DANGER_LEVEL_RELATIVE_M),
//   );

//   const t =
//     (clamped - NORMAL_LOW_RELATIVE_M) /
//     (DANGER_LEVEL_RELATIVE_M - NORMAL_LOW_RELATIVE_M);

//   return (
//     CHANNEL_BASE_WIDTH_PIXELS +
//     t * (CHANNEL_BANKFULL_WIDTH_PIXELS - CHANNEL_BASE_WIDTH_PIXELS)
//   );
// }

// async function setupViewer() {
//   Cesium.Ion.defaultAccessToken = CESIUM_ION_TOKEN;

//   const terrainProvider =
//     await Cesium.CesiumTerrainProvider.fromIonAssetId(TERRAIN_ASSET_ID);

//   viewer = new Cesium.Viewer("cesiumContainer", {
//     terrainProvider,
//     animation: false,
//     timeline: false,
//     baseLayerPicker: false,
//     geocoder: false,
//     homeButton: true,
//     sceneModePicker: false,
//     navigationHelpButton: false,
//     fullscreenButton: true,
//     infoBox: false,
//     selectionIndicator: false,
//   });

//   // Terrain should visually block geometry hidden behind ridges.
//   viewer.scene.globe.depthTestAgainstTerrain = true;

//   viewer.camera.setView({
//     destination: Cesium.Cartesian3.fromDegrees(
//       CAMERA_VIEW.longitude,
//       CAMERA_VIEW.latitude,
//       CAMERA_VIEW.height,
//     ),
//     orientation: {
//       heading: Cesium.Math.toRadians(0),
//       pitch: Cesium.Math.toRadians(CAMERA_VIEW.pitchDegrees),
//       roll: 0,
//     },
//   });
// }

// async function tryLoadRiverLine() {
//   try {
//     riverDataSource = await Cesium.GeoJsonDataSource.load(RIVER_GEOJSON_URL, {
//       clampToGround: true,
//     });

//     viewer.dataSources.add(riverDataSource);

//     for (const entity of riverDataSource.entities.values) {
//       if (entity.polyline) {
//         entity.polyline.width = 4;
//         entity.polyline.clampToGround = true;
//         entity.polyline.material = Cesium.Color.CYAN.withAlpha(0.95);
//       }
//     }
//   } catch (error) {
//     console.warn("River line GeoJSON could not be loaded.", error);
//   }
// }

// function extractLineStringsFromGeometry(geometry) {
//   if (!geometry) return [];

//   if (geometry.type === "LineString") {
//     return [geometry.coordinates];
//   }

//   if (geometry.type === "MultiLineString") {
//     return geometry.coordinates;
//   }

//   if (geometry.type === "GeometryCollection") {
//     return geometry.geometries.flatMap(extractLineStringsFromGeometry);
//   }

//   return [];
// }

// async function createClampedRiverWaterLine() {
//   /*
//     Terrain-clamped visual river-water layer.
//     This does not float in the air.
//     Width changes with slider value to suggest river-level rise.
//   */

//   try {
//     const waterLineSource = await Cesium.GeoJsonDataSource.load(
//       RIVER_GEOJSON_URL,
//       {
//         clampToGround: true,
//       },
//     );

//     viewer.dataSources.add(waterLineSource);

//     for (const entity of waterLineSource.entities.values) {
//       if (!entity.polyline) continue;

//       entity.name = "Clamped rising river water";
//       entity.polyline.clampToGround = true;

//       entity.polyline.width = new Cesium.CallbackProperty(() => {
//         return currentRiverSurfaceWidthM;
//       }, false);

//       // Solid blue line. No glow, no white center.
//       entity.polyline.material = new Cesium.ColorMaterialProperty(
//         Cesium.Color.DEEPSKYBLUE.withAlpha(0.95),
//       );

//       entity.allowPicking = false;
//       riverWaterEntities.push(entity);
//     }
//   } catch (error) {
//     console.warn("Clamped river water line could not be created.", error);
//   }
// }

// function setRiverWaterSurfaceVisible(visible) {
//   for (const entity of riverWaterEntities) {
//     entity.show = visible;
//   }
// }

// async function loadFloodIndex() {
//   const response = await fetch(FLOOD_INDEX_URL);

//   if (!response.ok) {
//     throw new Error(
//       `Could not load ${FLOOD_INDEX_URL}. Did you run the Python generator?`,
//     );
//   }

//   floodIndex = await response.json();

//   if (!Array.isArray(floodIndex.levels) || floodIndex.levels.length === 0) {
//     throw new Error("flood_index.json has no levels.");
//   }

//   ui.slider.min = "0";
//   ui.slider.max = String(floodIndex.levels.length - 1);
//   ui.slider.step = "1";
//   ui.slider.value = "0";

//   setUiEnabled(true);
// }
// function styleWaterEntities(dataSource, levelMeters) {
//   const waterSurfaceHeight = levelMeters + WATER_HEIGHT_OFFSET_METERS;

//   const waterMaterial = new Cesium.ColorMaterialProperty(
//     Cesium.Color.DEEPSKYBLUE.withAlpha(0.55),
//   );

//   for (const entity of dataSource.entities.values) {
//     if (!entity.polygon) continue;

//     entity.name = "3D connected water surface";

//     entity.polygon.material = waterMaterial;
//     entity.polygon.outline = false;

//     // This is the key part:
//     // draw water as a flat 3D surface at absolute DEM height H
//     entity.polygon.height = waterSurfaceHeight;
//     entity.polygon.perPositionHeight = false;

//     // Optional small thickness
//     entity.polygon.extrudedHeight = waterSurfaceHeight - 1.5;

//     entity.allowPicking = false;
//   }
// }

// async function getWaterDataSource(levelEntry) {
//   const url = `data/${levelEntry.file}`;

//   // Cache the loading Promise itself.
//   // This prevents duplicate async loads for the same level.
//   if (waterCache.has(url)) {
//     return await waterCache.get(url);
//   }

//   const loadPromise = Cesium.GeoJsonDataSource.load(url, {
//     clampToGround: false,
//   }).then((dataSource) => {
//     styleWaterEntities(dataSource, levelEntry.level);
//     dataSource.show = false;

//     viewer.dataSources.add(dataSource);
//     viewer.dataSources.raiseToTop(dataSource);

//     return dataSource;
//   });

//   waterCache.set(url, loadPromise);

//   return await loadPromise;
// }

// function updateReadout(levelEntry) {
//   const index = currentLevelIndex + 1;
//   const total = floodIndex.levels.length;

//   const relativeLevel = relativeLevelFromEntry(levelEntry);

//   // This tells the user how much the river level changed
//   // compared to the starting value of -15 m.
//   const changeFromStart = relativeLevel - NORMAL_LOW_RELATIVE_M;

//   let stageText = "Normal river-rise stage";

//   if (relativeLevel >= DANGER_LEVEL_RELATIVE_M) {
//     stageText = "Danger level reached: connected inundation active";
//   }

//   ui.levelLabel.textContent = `River water level = ${formatSigned(relativeLevel)} m  (${index}/${total})`;

//   const areaText = levelEntry.area_in_dem_crs_units_squared
//     ? `${formatNumber(levelEntry.area_in_dem_crs_units_squared, 0)} m² approx.`
//     : "0";

//   ui.floodStats.textContent =
//     `Change from starting level (${formatSigned(NORMAL_LOW_RELATIVE_M)} m): ` +
//     `${formatSigned(changeFromStart)} m | ` +
//     `${stageText} | ` +
//     `Absolute DEM H: ${formatNumber(levelEntry.level)} m | ` +
//     `Flooded cells: ${formatNumber(levelEntry.flooded_cells, 0)} | ` +
//     `Polygons: ${formatNumber(levelEntry.polygon_count, 0)} | ` +
//     `Area: ${areaText}`;
// }

// async function showLevel(index) {
//   if (!floodIndex) return;

//   // Unique ID for this slider request.
//   // If another slider request starts later, this one becomes outdated.
//   const requestId = ++showLevelRequestId;

//   currentLevelIndex = Math.max(
//     0,
//     Math.min(index, floodIndex.levels.length - 1),
//   );
//   ui.slider.value = String(currentLevelIndex);

//   const levelEntry = floodIndex.levels[currentLevelIndex];
//   const relativeLevel = relativeLevelFromEntry(levelEntry);

//   // Update clamped river-rise line.
//   currentAbsoluteWaterHeightM = levelEntry.level;
//   currentRiverSurfaceWidthM = computeRiverSurfaceWidth(relativeLevel);
//   setRiverWaterSurfaceVisible(ui.waterToggle.checked);

//   updateReadout(levelEntry);

//   const shouldShowInundationPolygon =
//     ui.waterToggle.checked &&
//     relativeLevel >= DANGER_LEVEL_RELATIVE_M &&
//     Number(levelEntry.polygon_count) > 0;

//   // Hide all cached water polygon layers first.
//   // This prevents old polygons from remaining visible.

//   let stageText = "River water rising inside channel";

//   if (relativeLevel >= DANGER_LEVEL_RELATIVE_M) {
//     stageText = "Danger level reached: flood spreading across nearby terrain";
//   }

//   for (const cached of waterCache.values()) {
//     const dataSource = await cached;
//     dataSource.show = false;
//   }

//   // If this slider request is no longer the latest one, stop here.
//   if (requestId !== showLevelRequestId) {
//     return;
//   }

//   // Below danger level, do not show inundation polygon.
//   if (!shouldShowInundationPolygon) {
//     activeWaterDataSource = null;
//     viewer.scene.requestRender();
//     return;
//   }

//   // Load selected flood-fill polygon.
//   const waterDataSource = await getWaterDataSource(levelEntry);

//   // Again check whether this request is still the latest.
//   if (requestId !== showLevelRequestId) {
//     waterDataSource.show = false;
//     return;
//   }

//   activeWaterDataSource = waterDataSource;
//   waterDataSource.show = true;
//   viewer.dataSources.raiseToTop(waterDataSource);

//   viewer.scene.requestRender();
// }

// function bindUi() {
//   ui.slider.addEventListener("input", () => {
//     showLevel(Number(ui.slider.value));
//   });

//   ui.waterToggle.addEventListener("change", () => {
//     setRiverWaterSurfaceVisible(ui.waterToggle.checked);
//     showLevel(currentLevelIndex);
//   });

//   ui.riverToggle.addEventListener("change", () => {
//     if (riverDataSource) {
//       riverDataSource.show = ui.riverToggle.checked;
//     }
//   });

//   ui.prevButton.addEventListener("click", () => {
//     showLevel(currentLevelIndex - 1);
//   });

//   ui.nextButton.addEventListener("click", () => {
//     showLevel(currentLevelIndex + 1);
//   });
// }

// async function main() {
//   try {
//     setUiEnabled(false);
//     bindUi();

//     await setupViewer();

//     await Promise.all([
//       tryLoadRiverLine(),
//       createClampedRiverWaterLine(),
//       loadFloodIndex(),
//     ]);

//     await showLevel(0);
//   } catch (error) {
//     console.error(error);
//     ui.levelLabel.textContent = "Error";
//     ui.floodStats.textContent = error.message;
//   }
// }

// main();

/*
  Cesium river-rise + connected inundation viewer.

  Behaviour:
  - Slider is shown as relative river water level: -15 m, 0 m, +25 m, +45 m, etc.
  - Before danger level, only the river water surface rises vertically.
  - At/after danger level, the DEM-based connected flood-fill 3D volume appears
    and expands laterally. The volume now has a real bed (extrudedHeight from
    bed_elevation_m) and terrain-hugging walls (WallGeometry using
    wall_min_heights), so it no longer looks like a floating flat sheet.
*/

/*
  Cesium river-channel volume + danger-level flood-volume viewer.

  Behaviour:
  - Slider is displayed as relative river water level: -15 m, 0 m, +25 m, +45 m, etc.
  - A permanent 3D river-channel volume is loaded from data/river_channel.geojson.
  - From -15 m to +45 m, the channel water surface rises vertically as a real volume.
  - At/after +45 m, DEM-connected flood polygons are shown as 3D flood volumes.
  - The old clamped rising river polyline has been removed.
*/

/*
  Cesium river surface + DEM-connected flood overlay viewer.

  IMPORTANT VISUAL MODEL
  ----------------------
  - Before danger level (+45 m):
      Show a real area-based river water surface using river_channel.geojson.
      This is NOT a line and NOT a wall.
      It is a polygon ribbon along the river.
      Its surface rises with the slider.

  - At/after danger level (+45 m):
      Show DEM-connected flood polygons as terrain-clamped inundation overlays.
      This avoids the "flat ceiling over mountains" problem.

  Why this version removes the wall problem:
  - No Cesium Wall entities are created.
  - No polygon.extrudedHeight is used for the river channel.
  - wall_min_heights from Python are used only as per-vertex base heights
    to make the river surface follow the valley slope.
*/

/*
  Simple CesiumJS water-effect viewer.

  What this file does:
  - Loads your CartoDEM terrain from Cesium ion.
  - Loads the reference river line from data/river.geojson.
  - Loads river_channel.geojson as an animated Water material primitive.
  - Uses the slider to raise/lower the water primitive height.
  - Optionally shows flood polygons after +45 m as terrain-clamped overlays.

  Important:
  This is a visual water-effect implementation.
  It does NOT create hydraulic volume or true terrain-constrained flow.
*/

/*
  Fixed-footprint flood volume viewer for CesiumJS.

  What this version does:
  - Loads Cesium terrain.
  - Loads river line as a reference layer.
  - Loads flood_index.json.
  - Finds the flood polygon closest to +45 m relative level.
  - Loads that ONE polygon once as the fixed footprint.
  - Slider changes only the polygon's vertical water depth/height.
  - Next and Previous buttons update the same slider path.
  - No changing flood width.
  - No river-channel wall system.
  - No dynamic loading of different flood polygons per slider value.

  Expected visual behaviour:
  - At -15 m: same fixed +45 m footprint, shallow water depth.
  - At +10 m: same footprint, more height/depth.
  - At +25 m: same footprint, higher/deeper.
  - At +45 m: same footprint reaches danger-level depth.
  - Above +45 m: same footprint continues increasing in height/depth.
*/

const CESIUM_ION_TOKEN =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJqdGkiOiI1ZTM1MTE2MC0xZjE4LTRhZjktYjMyNi00YWMzNjk4ZjJlNzYiLCJpZCI6NDQ1NTM4LCJpc3MiOiJodHRwczovL2FwaS5jZXNpdW0uY29tIiwiYXVkIjoidW5kZWZpbmVkX2RlZmF1bHQiLCJpYXQiOjE3ODE2NzUwMTB9.2RG0wJB-96X1rYXZ96wuCVZ7Vbz1howIZTsZgsFht30";
const TERRAIN_ASSET_ID = 5005274;

// Data files
const RIVER_GEOJSON_URL = "data/river.geojson";
const FLOOD_INDEX_URL = "data/flood_index.json";

// Camera area around Joshimath / Alaknanda
const CAMERA_VIEW = {
  longitude: 79.566,
  latitude: 30.5506,
  height: 25000,
  pitchDegrees: -55,
};

// Level mapping
const RIVER_REFERENCE_ELEVATION_M = 1275;
const NORMAL_LOW_RELATIVE_M = -15;
const DANGER_LEVEL_RELATIVE_M = 45;

// Fixed footprint settings
const FIXED_FLOOD_FOOTPRINT_RELATIVE_M = 45;

// Visual depth settings
const MIN_WATER_DEPTH_M = 0.8;
const DANGER_WATER_DEPTH_M = 10.0;
const EXTRA_DEPTH_PER_M_ABOVE_DANGER = 0.2;
const MAX_WATER_DEPTH_M = 22.0;

// Vertical placement settings
// The fixed footprint is taken from +45 m, so its base is also anchored near the +45 m water level.
// This avoids the polygon disappearing underground at low slider values.
const WATER_HEIGHT_OFFSET_METERS = 1.5;

// Visual style
const WATER_ALPHA = 0.62;
const WATER_OUTLINE_ALPHA = 0.85;

// Animation
const TRANSITION_DURATION_MS = 550;

// Internal state
let viewer;
let riverDataSource = null;
let floodIndex = null;

let fixedFloodEntry = null;
let fixedFloodDataSource = null;
let riverRibbonDataSource = null;
let activeFloodLevelFile = null;

let currentLevelIndex = 0;
let cancelHeightAnimation = null;

const ui = {
  slider: document.getElementById("levelSlider"),
  levelLabel: document.getElementById("levelLabel"),
  floodStats: document.getElementById("floodStats"),
  waterToggle: document.getElementById("waterToggle"),
  riverToggle: document.getElementById("riverToggle"),
  prevButton: document.getElementById("prevButton"),
  nextButton: document.getElementById("nextButton"),
};

function easeInOutCubic(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function animateValue({
  from,
  to,
  durationMs,
  onUpdate,
  onComplete,
  easing = easeInOutCubic,
}) {
  const startTime = performance.now();
  let cancelled = false;

  function frame(now) {
    if (cancelled) return;

    const elapsed = now - startTime;
    const t = Math.min(1, elapsed / durationMs);
    const eased = easing(t);
    const value = from + (to - from) * eased;

    onUpdate(value);

    if (t < 1) {
      requestAnimationFrame(frame);
    } else if (onComplete) {
      onComplete();
    }
  }

  requestAnimationFrame(frame);

  return () => {
    cancelled = true;
  };
}

function formatNumber(value, digits = 2) {
  if (!Number.isFinite(value)) return "—";

  return value.toLocaleString(undefined, {
    maximumFractionDigits: digits,
    minimumFractionDigits: digits,
  });
}

function formatSigned(value, digits = 0) {
  if (!Number.isFinite(value)) return "—";

  const rounded = Number(value.toFixed(digits));
  return rounded > 0 ? `+${rounded}` : `${rounded}`;
}

function setUiEnabled(enabled) {
  if (ui.slider) ui.slider.disabled = !enabled;
  if (ui.prevButton) ui.prevButton.disabled = !enabled;
  if (ui.nextButton) ui.nextButton.disabled = !enabled;
}

function updateButtonState() {
  if (!floodIndex || !Array.isArray(floodIndex.levels)) return;

  const minIndex = 0;
  const maxIndex = floodIndex.levels.length - 1;

  if (ui.prevButton) {
    ui.prevButton.disabled = currentLevelIndex <= minIndex;
  }

  if (ui.nextButton) {
    ui.nextButton.disabled = currentLevelIndex >= maxIndex;
  }
}

function relativeLevelFromEntry(levelEntry) {
  return Number(levelEntry.level) - RIVER_REFERENCE_ELEVATION_M;
}

function findClosestLevelEntryByRelative(relativeTargetM) {
  if (!floodIndex || !Array.isArray(floodIndex.levels)) return null;

  let bestEntry = null;
  let bestIndex = -1;
  let bestDifference = Infinity;

  for (let i = 0; i < floodIndex.levels.length; i++) {
    const entry = floodIndex.levels[i];
    const relative = relativeLevelFromEntry(entry);
    const difference = Math.abs(relative - relativeTargetM);

    if (difference < bestDifference) {
      bestDifference = difference;
      bestEntry = entry;
      bestIndex = i;
    }
  }

  if (bestEntry) {
    bestEntry._index = bestIndex;
  }

  return bestEntry;
}

function computeWaterDepth(relativeLevelM) {
  const clampedRelative = Math.max(
    NORMAL_LOW_RELATIVE_M,
    Math.min(relativeLevelM, DANGER_LEVEL_RELATIVE_M),
  );

  const t =
    (clampedRelative - NORMAL_LOW_RELATIVE_M) /
    (DANGER_LEVEL_RELATIVE_M - NORMAL_LOW_RELATIVE_M);

  let depth =
    MIN_WATER_DEPTH_M + t * (DANGER_WATER_DEPTH_M - MIN_WATER_DEPTH_M);

  if (relativeLevelM > DANGER_LEVEL_RELATIVE_M) {
    depth +=
      (relativeLevelM - DANGER_LEVEL_RELATIVE_M) *
      EXTRA_DEPTH_PER_M_ABOVE_DANGER;
  }

  return Math.min(depth, MAX_WATER_DEPTH_M);
}

function getPropertyNumber(entity, propertyName, fallbackValue) {
  const prop = entity.properties?.[propertyName];

  if (!prop) return fallbackValue;

  let value;

  if (typeof prop.getValue === "function") {
    value = prop.getValue(Cesium.JulianDate.now());
  } else {
    value = prop;
  }

  const numberValue = Number(value);
  return Number.isFinite(numberValue) ? numberValue : fallbackValue;
}

async function setupViewer() {
  Cesium.Ion.defaultAccessToken = CESIUM_ION_TOKEN;

  const terrainProvider =
    await Cesium.CesiumTerrainProvider.fromIonAssetId(TERRAIN_ASSET_ID);

  viewer = new Cesium.Viewer("cesiumContainer", {
    terrainProvider,
    animation: false,
    timeline: false,
    baseLayerPicker: false,
    geocoder: false,
    homeButton: true,
    sceneModePicker: false,
    navigationHelpButton: false,
    fullscreenButton: true,
    infoBox: false,
    selectionIndicator: false,
  });

  viewer.scene.globe.depthTestAgainstTerrain = true;

  viewer.camera.setView({
    destination: Cesium.Cartesian3.fromDegrees(
      CAMERA_VIEW.longitude,
      CAMERA_VIEW.latitude,
      CAMERA_VIEW.height,
    ),
    orientation: {
      heading: Cesium.Math.toRadians(0),
      pitch: Cesium.Math.toRadians(CAMERA_VIEW.pitchDegrees),
      roll: 0,
    },
  });
}

async function loadReferenceRiverLine() {
  try {
    riverDataSource = await Cesium.GeoJsonDataSource.load(RIVER_GEOJSON_URL, {
      clampToGround: true,
    });

    viewer.dataSources.add(riverDataSource);

    for (const entity of riverDataSource.entities.values) {
      if (!entity.polyline) continue;

      entity.name = "Reference river line";
      entity.polyline.width = 3;
      entity.polyline.clampToGround = true;
      entity.polyline.material = new Cesium.ColorMaterialProperty(
        Cesium.Color.YELLOW.withAlpha(0.9),
      );
      entity.allowPicking = false;
    }

    riverDataSource.show = ui.riverToggle ? ui.riverToggle.checked : true;
  } catch (error) {
    console.warn("Reference river line could not be loaded.", error);
  }
}

async function loadFloodIndex() {
  const response = await fetch(FLOOD_INDEX_URL);

  if (!response.ok) {
    throw new Error(
      `Could not load ${FLOOD_INDEX_URL}. Did you run the Python generator?`,
    );
  }

  floodIndex = await response.json();

  if (!Array.isArray(floodIndex.levels) || floodIndex.levels.length === 0) {
    throw new Error("flood_index.json has no levels.");
  }

  ui.slider.min = "0";
  ui.slider.max = String(floodIndex.levels.length - 1);
  ui.slider.step = "1";
  ui.slider.value = "0";

  setUiEnabled(true);
  updateButtonState();
}

async function loadFloodLevelFootprint(levelEntry) {
  if (!levelEntry?.file) return;

  const levelFile = levelEntry.file;

  if (fixedFloodDataSource && activeFloodLevelFile === levelFile) {
    fixedFloodDataSource.show = ui.waterToggle ? ui.waterToggle.checked : true;
    return;
  }

  if (fixedFloodDataSource) {
    viewer.dataSources.remove(fixedFloodDataSource, true);
    fixedFloodDataSource = null;
  }

  const url = `data/${levelFile}`;

  fixedFloodDataSource = await Cesium.GeoJsonDataSource.load(url, {
    clampToGround: true,
  });

  viewer.dataSources.add(fixedFloodDataSource);
  viewer.dataSources.raiseToTop(fixedFloodDataSource);

  for (const entity of fixedFloodDataSource.entities.values) {
    if (!entity.polygon) continue;

    entity.name = `Flood footprint for ${levelEntry.level} m`;
    entity.show = false;

    entity.polygon.material = new Cesium.ColorMaterialProperty(
      Cesium.Color.DEEPSKYBLUE.withAlpha(0.2),
    );

    entity.polygon.outline = false;
    entity.polygon.classificationType = Cesium.ClassificationType.TERRAIN;
    entity.polygon.heightReference = Cesium.HeightReference.CLAMP_TO_GROUND;
    entity.polygon.zIndex = 100;

    entity.polygon.height = undefined;
    entity.polygon.extrudedHeight = undefined;
    entity.polygon.perPositionHeight = false;

    entity.allowPicking = false;
    entity._currentAlpha = 0.2;
  }

  activeFloodLevelFile = levelFile;
  fixedFloodEntry = levelEntry;
  fixedFloodDataSource.show = ui.waterToggle ? ui.waterToggle.checked : true;
}

function setFixedFloodVisible(visible) {
  if (!fixedFloodDataSource) return;

  fixedFloodDataSource.show = visible;

  for (const entity of fixedFloodDataSource.entities.values) {
    entity.show = visible;
  }
}

function setRiverRibbonVisible(visible) {
  if (!riverRibbonDataSource) return;

  riverRibbonDataSource.show = visible;

  for (const entity of riverRibbonDataSource.entities.values) {
    entity.show = visible;
  }
}

function buildRiverRibbonPositions(widthM) {
  if (!riverDataSource) return [];

  const polylineEntities = riverDataSource.entities.values.filter(
    (entity) => entity.polyline,
  );

  const sampledPoints = [];

  for (const entity of polylineEntities) {
    const positions = entity.polyline.positions?.getValue(
      Cesium.JulianDate.now(),
    );

    if (!positions || positions.length < 2) continue;

    for (const position of positions) {
      if (!position) continue;
      const cartographic = Cesium.Cartographic.fromCartesian(position);
      if (!cartographic) continue;
      sampledPoints.push({
        lon: Cesium.Math.toDegrees(cartographic.longitude),
        lat: Cesium.Math.toDegrees(cartographic.latitude),
      });
    }
  }

  if (sampledPoints.length < 2) return [];

  const widthDegrees = widthM / 111320;
  const ribbonPoints = [];
  const normalPoints = [];

  for (let i = 0; i < sampledPoints.length; i++) {
    const current = sampledPoints[i];
    const prev = sampledPoints[Math.max(0, i - 1)];
    const next = sampledPoints[Math.min(sampledPoints.length - 1, i + 1)];
    const dx = next.lon - prev.lon;
    const dy = next.lat - prev.lat;
    const length = Math.hypot(dx, dy);

    const safeLength = length > 0 ? length : 1e-6;
    const nx = -dy / safeLength;
    const ny = dx / safeLength;
    const latScale = Math.max(
      0.2,
      Math.cos(Cesium.Math.toRadians(current.lat)),
    );

    normalPoints.push({
      offsetLon: (nx * widthDegrees) / latScale,
      offsetLat: ny * widthDegrees,
    });
  }

  const appendPoint = (point) => {
    const next = ribbonPoints[ribbonPoints.length - 1];
    if (
      !next ||
      Math.abs(next.x - point.x) > 1e-8 ||
      Math.abs(next.y - point.y) > 1e-8 ||
      Math.abs(next.z - point.z) > 1e-8
    ) {
      ribbonPoints.push(point);
    }
  };

  for (let i = 0; i < sampledPoints.length; i++) {
    const point = sampledPoints[i];
    const normal = normalPoints[i];
    appendPoint(
      Cesium.Cartesian3.fromDegrees(
        point.lon + normal.offsetLon,
        point.lat + normal.offsetLat,
        0,
      ),
    );
  }

  for (let i = sampledPoints.length - 1; i >= 0; i--) {
    const point = sampledPoints[i];
    const normal = normalPoints[i];
    appendPoint(
      Cesium.Cartesian3.fromDegrees(
        point.lon - normal.offsetLon,
        point.lat - normal.offsetLat,
        0,
      ),
    );
  }

  if (ribbonPoints.length < 4) return [];

  return ribbonPoints;
}

async function updateRiverRibbon(levelEntry, animate = true) {
  if (!riverDataSource) return;

  const relativeLevel = relativeLevelFromEntry(levelEntry);
  const t = Math.max(
    0,
    Math.min(1, (relativeLevel - NORMAL_LOW_RELATIVE_M) / (DANGER_LEVEL_RELATIVE_M - NORMAL_LOW_RELATIVE_M)),
  );
  const ribbonWidthM = 35 + t * 95;
  const alpha = 0.16 + t * 0.42;

  const ribbonPositions = buildRiverRibbonPositions(ribbonWidthM);

  if (!isRibbonGeometryValid(ribbonPositions)) {
    console.warn("Skipping ribbon update: degenerate geometry produced.");
    return;
  }

  // Create the data source + entity ONCE, then just update its hierarchy
  // and material on subsequent calls instead of remove+recreate.
  if (!riverRibbonDataSource) {
    riverRibbonDataSource = new Cesium.CustomDataSource("river-ribbon");
    viewer.dataSources.add(riverRibbonDataSource);
    viewer.dataSources.raiseToTop(riverRibbonDataSource);

    riverRibbonDataSource.entities.add({
      id: "river-ribbon-entity",
      polygon: {
        hierarchy: new Cesium.PolygonHierarchy(ribbonPositions),
        material: new Cesium.ColorMaterialProperty(
          Cesium.Color.DEEPSKYBLUE.withAlpha(alpha),
        ),
        outline: false,
        heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
        classificationType: Cesium.ClassificationType.TERRAIN,
        perPositionHeight: false,
        zIndex: 90,
      },
      show: true,
      name: "River corridor flood ribbon",
      allowPicking: false,
    });
  } else {
    const ribbonEntity = riverRibbonDataSource.entities.getById("river-ribbon-entity");
    if (ribbonEntity && ribbonEntity.polygon) {
      ribbonEntity.polygon.hierarchy = new Cesium.PolygonHierarchy(ribbonPositions);
      ribbonEntity.polygon.material = new Cesium.ColorMaterialProperty(
        Cesium.Color.DEEPSKYBLUE.withAlpha(alpha),
      );
    }
  }

  riverRibbonDataSource.show = ui.waterToggle ? ui.waterToggle.checked : true;
  viewer.scene.requestRender();
}

function isRibbonGeometryValid(positions) {
  if (!positions || positions.length < 4) return false;

  // Reject if any two consecutive positions are virtually identical —
  // this is the main cause of degenerate ground-clamped polygons.
  for (let i = 0; i < positions.length; i++) {
    const a = positions[i];
    const b = positions[(i + 1) % positions.length];
    const dist = Cesium.Cartesian3.distance(a, b);
    if (!Number.isFinite(dist) || dist < 0.01) {
      return false;
    }
  }

  return true;
}

function updateFixedFloodVolume(levelEntry, animate = true) {
  if (!fixedFloodDataSource) return;

  const relativeLevel = relativeLevelFromEntry(levelEntry);

  const clampedRelative = Math.max(
    NORMAL_LOW_RELATIVE_M,
    Math.min(relativeLevel, DANGER_LEVEL_RELATIVE_M),
  );

  const t =
    (clampedRelative - NORMAL_LOW_RELATIVE_M) /
    (DANGER_LEVEL_RELATIVE_M - NORMAL_LOW_RELATIVE_M);

  let targetAlpha = 0.16 + t * 0.58;

  if (relativeLevel > DANGER_LEVEL_RELATIVE_M) {
    targetAlpha = Math.min(0.86, targetAlpha + 0.12);
  }

  const verticalOffset = Math.max(
    0.4,
    Math.min(8.5, (relativeLevel - NORMAL_LOW_RELATIVE_M) * 0.16),
  );

  const polygonEntities = fixedFloodDataSource.entities.values.filter(
    (entity) => entity.polygon,
  );

  const startAlphas = polygonEntities.map((entity) => {
    return Number.isFinite(entity._currentAlpha) ? entity._currentAlpha : 0.18;
  });

  if (cancelHeightAnimation) {
    cancelHeightAnimation();
    cancelHeightAnimation = null;
  }

  const applyAlpha = (fraction) => {
    for (let i = 0; i < polygonEntities.length; i++) {
      const entity = polygonEntities[i];

      const startAlpha = startAlphas[i];
      const newAlpha = startAlpha + (targetAlpha - startAlpha) * fraction;

      entity.polygon.material = new Cesium.ColorMaterialProperty(
        Cesium.Color.DEEPSKYBLUE.withAlpha(newAlpha),
      );

      entity.polygon.heightReference = Cesium.HeightReference.CLAMP_TO_GROUND;
      entity.polygon.height = undefined;
      entity.polygon.extrudedHeight = undefined;
      entity.polygon.perPositionHeight = false;

      entity._currentAlpha = newAlpha;
    }

    viewer.scene.requestRender();
  };

  if (!animate) {
    applyAlpha(1);
    return;
  }

  cancelHeightAnimation = animateValue({
    from: 0,
    to: 1,
    durationMs: TRANSITION_DURATION_MS,
    onUpdate: applyAlpha,
    onComplete: () => {
      applyAlpha(1);
      cancelHeightAnimation = null;
    },
  });
}

function updateReadout(levelEntry) {
  const index = currentLevelIndex + 1;
  const total = floodIndex.levels.length;

  const relativeLevel = relativeLevelFromEntry(levelEntry);
  const changeFromStart = relativeLevel - NORMAL_LOW_RELATIVE_M;
  const waterDepth = computeWaterDepth(relativeLevel);

  const footprintRelative = fixedFloodEntry
    ? relativeLevelFromEntry(fixedFloodEntry)
    : FIXED_FLOOD_FOOTPRINT_RELATIVE_M;

  const footprintArea = fixedFloodEntry?.area_in_dem_crs_units_squared
    ? `${formatNumber(fixedFloodEntry.area_in_dem_crs_units_squared, 0)} m² approx.`
    : "—";

  ui.levelLabel.textContent = `River water level = ${formatSigned(relativeLevel)} m  (${index}/${total})`;

  ui.floodStats.textContent =
    `Change from starting level (${formatSigned(NORMAL_LOW_RELATIVE_M)} m): ` +
    `${formatSigned(changeFromStart)} m | ` +
    `Fixed footprint: ${formatSigned(footprintRelative)} m polygon | ` +
    `Visual water intensity: ${formatNumber(waterDepth, 1)} m equivalent | ` +
    `Current DEM H: ${formatNumber(levelEntry.level)} m | ` +
    `Footprint area: ${footprintArea}`;
}

async function showLevel(index, animate = true) {
  if (!floodIndex || !Array.isArray(floodIndex.levels)) return;

  const minIndex = 0;
  const maxIndex = floodIndex.levels.length - 1;
  const requestedIndex = Number.parseInt(index, 10);
  const safeIndex = Number.isFinite(requestedIndex)
    ? requestedIndex
    : currentLevelIndex;

  currentLevelIndex = Math.max(minIndex, Math.min(safeIndex, maxIndex));
  if (ui.slider) {
    ui.slider.value = String(currentLevelIndex);
  }

  const levelEntry = floodIndex.levels[currentLevelIndex];
  const relativeLevel = relativeLevelFromEntry(levelEntry);

  fixedFloodEntry = levelEntry;
  updateReadout(levelEntry);
  updateButtonState();

  const waterVisible = ui.waterToggle ? ui.waterToggle.checked : true;
  const shouldUseRiverRibbon =
    waterVisible && relativeLevel < DANGER_LEVEL_RELATIVE_M;
  const shouldShowFlood = waterVisible && Boolean(levelEntry?.file);

  setFixedFloodVisible(!shouldUseRiverRibbon && shouldShowFlood);
  setRiverRibbonVisible(shouldUseRiverRibbon);

  if (shouldUseRiverRibbon) {
    await updateRiverRibbon(levelEntry, animate);
  } else if (shouldShowFlood) {
    await loadFloodLevelFootprint(levelEntry);
    updateFixedFloodVolume(levelEntry, animate);
  }

  viewer.scene.requestRender();
}

function goToPreviousLevel() {
  showLevel(currentLevelIndex - 1, true);
}

function goToNextLevel() {
  showLevel(currentLevelIndex + 1, true);
}

function bindUi() {
  ui.slider.addEventListener("input", () => {
    showLevel(Number(ui.slider.value), true);
  });

  ui.slider.addEventListener("change", () => {
    showLevel(Number(ui.slider.value), true);
  });

  ui.waterToggle.addEventListener("change", () => {
    showLevel(currentLevelIndex, true);
  });

  ui.riverToggle.addEventListener("change", () => {
    if (riverDataSource) {
      riverDataSource.show = ui.riverToggle.checked;
      viewer.scene.requestRender();
    }
  });

  ui.prevButton.addEventListener("click", () => {
    goToPreviousLevel();
  });

  ui.nextButton.addEventListener("click", () => {
    goToNextLevel();
  });
}

async function main() {
  try {
    setUiEnabled(false);
    bindUi();

    await setupViewer();

    await Promise.all([loadReferenceRiverLine(), loadFloodIndex()]);

    await showLevel(0, false);

    console.log("Fixed-footprint flood viewer loaded.");
    console.log(
      `Using fixed footprint from absolute H = ${fixedFloodEntry.level} m, relative = ${formatSigned(relativeLevelFromEntry(fixedFloodEntry))} m.`,
    );
  } catch (error) {
    console.error(error);

    if (ui.levelLabel) {
      ui.levelLabel.textContent = "Error";
    }

    if (ui.floodStats) {
      ui.floodStats.textContent = error.message;
    }
  }
}

main();
