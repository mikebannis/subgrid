import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { CSS2DRenderer, CSS2DObject } from "three/examples/jsm/renderers/CSS2DRenderer.js";

const EXAGGERATION_DEFAULT = 1.5;
const DEFAULT_REGION = "golden";

async function loadGrid(url) {
  const res = await fetch(url);
  return res.json();
}

function loadTexture(url) {
  return new THREE.TextureLoader().loadAsync(url).then((tex) => {
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  });
}

async function loadRegionData(regionId) {
  const [hrrr, dem, imageryTexture, pins, highways, wind] = await Promise.all([
    loadGrid(`/data/${regionId}/hrrr.json`),
    loadGrid(`/data/${regionId}/dem.json`),
    loadTexture(`/data/${regionId}/imagery.jpg`),
    loadGrid(`/data/${regionId}/pins.json`),
    loadGrid(`/data/${regionId}/highways.json`),
    // wind.json is optional - not every region has forecast data yet
    loadGrid(`/data/${regionId}/wind.json`).catch(() => null),
  ]);
  return { hrrr, dem, imageryTexture, pins, highways, wind };
}

// grid.x/grid.y are 1D axes (flat-earth local-meters approx), grid.elev is [row][col],
// grid.u/grid.v are 1D texture-coord axes into imagery.jpg (same approx)
function buildDemMesh(grid, exaggeration, opacity, texture) {
  const { width, height, x, y, elev, u, v } = grid;
  const geometry = new THREE.BufferGeometry();
  const positions = new Float32Array(width * height * 3);
  const uvs = new Float32Array(width * height * 2);

  for (let r = 0; r < height; r++) {
    for (let c = 0; c < width; c++) {
      const i = (r * width + c) * 3;
      positions[i] = x[c];
      positions[i + 1] = elev[r][c] * exaggeration;
      positions[i + 2] = -y[r];

      const j = (r * width + c) * 2;
      uvs[j] = u[c];
      uvs[j + 1] = v[r];
    }
  }

  const indices = [];
  for (let r = 0; r < height - 1; r++) {
    for (let c = 0; c < width - 1; c++) {
      const a = r * width + c;
      const b = a + 1;
      const d = a + width;
      const e = d + 1;
      indices.push(a, d, b, b, d, e);
    }
  }

  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();

  const material = new THREE.MeshStandardMaterial({
    color: texture ? 0xffffff : 0x8fb8d8,
    map: texture ?? null,
    transparent: true,
    opacity,
    side: THREE.DoubleSide,
    roughness: 0.8,
  });

  const mesh = new THREE.Mesh(geometry, material);
  // draw first (depthWrite stays on) so HRRR - drawn after - can still depth-test
  // and blend against it; renderOrder alone is what makes the draw order deterministic
  mesh.renderOrder = 0;
  return mesh;
}

// one box per model grid cell - the native blocky resolution of HRRR/RRFS terrain
function buildHrrrMesh(grid, exaggeration, opacity) {
  const { width, height, x, y, elev, cellSizeX, cellSizeY } = grid;
  const geometry = new THREE.BoxGeometry(cellSizeX, 1, cellSizeY); // flush, no gaps
  const material = new THREE.MeshStandardMaterial({
    color: 0xd98a3d,
    roughness: 0.9,
    transparent: true,
    opacity,
  });
  const mesh = new THREE.InstancedMesh(geometry, material, width * height);
  mesh.renderOrder = 1; // draw after the DEM so lowering opacity reveals it, not the void

  const m = new THREE.Matrix4();
  let i = 0;
  for (let r = 0; r < height; r++) {
    for (let c = 0; c < width; c++) {
      const h = Math.max(elev[r][c] * exaggeration, 1);
      m.makeScale(1, h, 1);
      m.setPosition(x[c], h / 2, -y[r]);
      mesh.setMatrixAt(i, m);
      i++;
    }
  }
  mesh.instanceMatrix.needsUpdate = true;
  return mesh;
}

// thin black outline around the top face of every HRRR cell, since the blocks
// sit flush with no gaps and would otherwise blend into one solid slab
function buildHrrrEdges(grid, exaggeration, opacity) {
  const { width, height, x, y, elev, cellSizeX, cellSizeY } = grid;
  const hw = cellSizeX / 2;
  const hd = cellSizeY / 2;
  const positions = [];

  for (let r = 0; r < height; r++) {
    for (let c = 0; c < width; c++) {
      const top = Math.max(elev[r][c] * exaggeration, 1) + 1; // +1m to avoid z-fighting
      const cx = x[c];
      const cz = -y[r];
      const corners = [
        [cx - hw, top, cz - hd],
        [cx + hw, top, cz - hd],
        [cx + hw, top, cz + hd],
        [cx - hw, top, cz + hd],
      ];
      for (let i = 0; i < 4; i++) {
        positions.push(...corners[i], ...corners[(i + 1) % 4]);
      }
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  const material = new THREE.LineBasicMaterial({ color: 0x000000, transparent: true, opacity });
  const lines = new THREE.LineSegments(geometry, material);
  lines.renderOrder = 2; // on top of the HRRR blocks themselves
  return lines;
}

const FEET_PER_METER = 3.28084;

// one CSS2D label per HRRR cell showing its elevation in feet
function buildHrrrLabels(grid, exaggeration) {
  const { width, height, x, y, elev } = grid;
  const labels = [];
  for (let r = 0; r < height; r++) {
    for (let c = 0; c < width; c++) {
      const el = document.createElement("div");
      el.className = "elev-label";
      el.textContent = `${Math.round((elev[r][c] * FEET_PER_METER) / 100) * 100}'`;
      const obj = new CSS2DObject(el);
      const top = Math.max(elev[r][c] * exaggeration, 1);
      obj.position.set(x[c], top + 1, -y[r]);
      labels.push(obj);
    }
  }
  return labels;
}

// highways.ways is a list of {label, x, y, elev} polylines (draped on terrain,
// raised slightly to avoid z-fighting); highways.labels is one point per
// distinct route ref, already picked at its longest segment's midpoint
function buildHighways(highways, exaggeration) {
  const group = new THREE.Group();
  const material = new THREE.LineBasicMaterial({ color: 0xffd400 });
  for (const way of highways.ways) {
    const positions = new Float32Array(way.x.length * 3);
    for (let i = 0; i < way.x.length; i++) {
      positions[i * 3] = way.x[i];
      positions[i * 3 + 1] = way.elev[i] * exaggeration + 2;
      positions[i * 3 + 2] = -way.y[i];
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    const line = new THREE.Line(geometry, material);
    line.renderOrder = 2;
    group.add(line);
  }

  const labels = highways.labels.map((l) => {
    const el = document.createElement("div");
    el.className = "hwy-label";
    el.textContent = l.label;
    const obj = new CSS2DObject(el);
    obj.position.set(l.x, l.elev * exaggeration + 2, -l.y);
    return obj;
  });

  return { group, labels };
}

const WIND_SPEED_MAX_MS = 25; // m/s - speeds at/above this clamp to the hottest color/longest arrow

function windColor(speedMs) {
  const t = THREE.MathUtils.clamp(speedMs / WIND_SPEED_MAX_MS, 0, 1);
  return new THREE.Color().setHSL(THREE.MathUtils.lerp(0.33, 0, t), 0.9, 0.5); // green -> red
}

// wind.altStepsFt is fixed MSL altitudes (like XCSkies' winds-aloft layers, not
// AGL); wind.u/v are [hour][altStep][row][col] (null where that step fell
// outside the data's MSL coverage for that cell/hour - see align.py's
// wind_grid_to_json)
function buildWindVanes(wind, exaggeration, hourIndex, activeLevels) {
  const { width, height, x, y, altStepsFt } = wind;
  const u = wind.u[hourIndex];
  const v = wind.v[hourIndex];
  const altMeters = altStepsFt.map((ft) => ft / FEET_PER_METER);

  const entries = [];
  for (const s of activeLevels) {
    for (let r = 0; r < height; r++) {
      for (let c = 0; c < width; c++) {
        const uu = u[s][r][c];
        const vv = v[s][r][c];
        // exactly-calm cells have no direction to point in - a zero-length vector
        // would make dir.normalize() below produce a NaN quaternion for this instance
        if (uu === null || vv === null || (uu === 0 && vv === 0)) continue;
        const sceneY = altMeters[s] * exaggeration;
        entries.push({ x: x[c], y: sceneY, z: -y[r], u: uu, v: vv });
      }
    }
  }

  const geometry = new THREE.ConeGeometry(1, 1, 8); // unit cone, apex along +Y by default
  const material = new THREE.MeshStandardMaterial({ roughness: 0.6 });
  const mesh = new THREE.InstancedMesh(geometry, material, Math.max(entries.length, 1));
  mesh.count = entries.length;
  mesh.renderOrder = 3;

  const up = new THREE.Vector3(0, 1, 0);
  const dir = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  const m = new THREE.Matrix4();
  entries.forEach((e, i) => {
    const speed = Math.hypot(e.u, e.v);
    // scene Z is -local_y (north), so "wind blows toward" in scene space is (u, 0, -v)
    dir.set(e.u, 0, -e.v).normalize();
    quat.setFromUnitVectors(up, dir);
    const length = THREE.MathUtils.clamp(150 + speed * 40, 150, 900);
    m.compose(new THREE.Vector3(e.x, e.y, e.z), quat, new THREE.Vector3(length * 0.18, length, length * 0.18));
    mesh.setMatrixAt(i, m);
    mesh.setColorAt(i, windColor(speed));
  });
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  return mesh;
}

function buildPins(pins, exaggeration) {
  return pins.map((pin) => {
    const el = document.createElement("div");
    el.className = "pin";
    el.innerHTML = `<div class="pin-dot"></div><div class="pin-text">${pin.name}</div>`;
    const obj = new CSS2DObject(el);
    obj.position.set(pin.x, pin.elev * exaggeration, -pin.y);
    return obj;
  });
}

async function main() {
  const manifest = await loadGrid("/data/regions.json");

  const app = document.getElementById("app");
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x0a0e14);

  const camera = new THREE.PerspectiveCamera(
    55,
    window.innerWidth / window.innerHeight,
    1,
    100000,
  );
  camera.position.set(16000, 13000, 20000);

  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setSize(window.innerWidth, window.innerHeight);
  app.appendChild(renderer.domElement);

  const labelRenderer = new CSS2DRenderer();
  labelRenderer.setSize(window.innerWidth, window.innerHeight);
  labelRenderer.domElement.style.position = "absolute";
  labelRenderer.domElement.style.top = "0";
  labelRenderer.domElement.style.left = "0";
  labelRenderer.domElement.style.pointerEvents = "none";
  // CSS2DRenderer assigns each label its own z-index for depth sorting; without
  // a z-index here (even just "0"), this container has no stacking context of
  // its own, so those per-label values can escape and paint over #hud (z-index 10)
  labelRenderer.domElement.style.zIndex = "1";
  document.body.appendChild(labelRenderer.domElement);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.set(0, 2200, 0);
  controls.update();

  scene.add(new THREE.AmbientLight(0xffffff, 0.6));
  const sun = new THREE.DirectionalLight(0xffffff, 1.2);
  sun.position.set(-5000, 8000, 4000);
  scene.add(sun);

  const hrrrToggle = document.getElementById("toggle-hrrr");
  const hrrrOpacitySlider = document.getElementById("opacity-hrrr");
  const imageryToggle = document.getElementById("toggle-imagery");
  const highwaysToggle = document.getElementById("toggle-highways");
  const elevationsToggle = document.getElementById("toggle-elevations");
  const exaggerationSlider = document.getElementById("exaggeration");
  const exaggerationValue = document.getElementById("exaggeration-value");
  const regionTitle = document.getElementById("region-title");
  const windLevelsRow = document.getElementById("wind-levels-row");
  const windLevelsContainer = document.getElementById("wind-levels");
  const forecastHourSlider = document.getElementById("forecast-hour");
  const forecastHourValue = document.getElementById("forecast-hour-value");
  const forecastHourRow = document.getElementById("forecast-hour-row");

  // current region's raw data + live scene objects - reassigned on region switch
  // and on exaggeration change (disposeContent/buildContent below)
  let hrrr, dem, imageryTexture, pins, highways, wind;
  let demMesh, hrrrMesh, hrrrEdges, hrrrLabels, hwyGroup, hwyLabels, pinObjects, windMesh;
  let currentRegionId = null;
  let loadToken = 0; // guards against two overlapping switchRegion calls racing each other
  let activeWindLevels = new Set(); // indices into wind.altStepsFt the user has toggled on

  function disposeWind() {
    if (!windMesh) return;
    scene.remove(windMesh);
    windMesh.geometry.dispose();
    windMesh.material.dispose();
    windMesh = null;
  }

  // wind gets its own dispose/build pair (rather than folding into buildContent)
  // so the forecast-hour slider can swap just this layer without a full scene rebuild
  function buildWind(exaggeration, hourIndex) {
    disposeWind();
    if (!wind) return;
    windMesh = buildWindVanes(wind, exaggeration, hourIndex, activeWindLevels);
    scene.add(windMesh);
  }

  function disposeContent() {
    if (!demMesh) return;
    scene.remove(demMesh, hrrrMesh, hrrrEdges, hwyGroup, ...hrrrLabels, ...hwyLabels, ...pinObjects);
    demMesh.geometry.dispose();
    demMesh.material.dispose();
    hrrrMesh.geometry.dispose();
    hrrrMesh.material.dispose();
    hrrrEdges.geometry.dispose();
    hrrrEdges.material.dispose();
    for (const line of hwyGroup.children) line.geometry.dispose();
    hwyGroup.children[0]?.material.dispose(); // every highway line shares one material
    // CSS2DObjects don't get their DOM element removed by scene.remove() - do it ourselves
    for (const label of [...hrrrLabels, ...hwyLabels, ...pinObjects]) label.element.remove();
    disposeWind();
  }

  function buildContent(exaggeration) {
    demMesh = buildDemMesh(dem, exaggeration, 1, imageryToggle.checked ? imageryTexture : null);
    hrrrMesh = buildHrrrMesh(hrrr, exaggeration, parseFloat(hrrrOpacitySlider.value));
    hrrrEdges = buildHrrrEdges(hrrr, exaggeration, parseFloat(hrrrOpacitySlider.value));
    hrrrLabels = buildHrrrLabels(hrrr, exaggeration);
    ({ group: hwyGroup, labels: hwyLabels } = buildHighways(highways, exaggeration));
    pinObjects = buildPins(pins, exaggeration);

    hrrrMesh.visible = hrrrToggle.checked;
    hrrrEdges.visible = hrrrToggle.checked;
    for (const label of hrrrLabels) label.visible = elevationsToggle.checked;
    hwyGroup.visible = highwaysToggle.checked;
    for (const label of hwyLabels) label.visible = highwaysToggle.checked;

    scene.add(demMesh, hrrrMesh, hrrrEdges, hwyGroup, ...hrrrLabels, ...hwyLabels, ...pinObjects);
    buildWind(exaggeration, parseInt(forecastHourSlider.value, 10));
  }

  // reflects activeWindLevels onto the button list's highlighting - called after
  // every toggle instead of rebuilding the buttons themselves
  function refreshWindLevelButtons() {
    for (const btn of windLevelsContainer.querySelectorAll("[data-level-index]")) {
      btn.classList.toggle("active", activeWindLevels.has(parseInt(btn.dataset.levelIndex, 10)));
    }
  }

  // shows/hides the wind HUD controls for regions without forecast data, rebuilds
  // the per-altitude toggle list for the newly-loaded region's altStepsFt (all on
  // by default), and resets the forecast-hour slider's range to its hours
  function updateWindControls() {
    const hasWind = wind !== null;
    windLevelsRow.style.display = hasWind ? "" : "none";
    forecastHourRow.style.display = hasWind ? "" : "none";
    windLevelsContainer.innerHTML = "";
    if (!hasWind) return;

    forecastHourSlider.max = String(wind.hours.length - 1);
    forecastHourSlider.value = "0";
    forecastHourValue.textContent = `+${wind.hours[0]}h`;

    activeWindLevels = new Set(wind.altStepsFt.map((_, i) => i));

    const noneBtn = document.createElement("button");
    noneBtn.className = "wind-level-btn";
    noneBtn.textContent = "None";
    noneBtn.addEventListener("click", () => {
      activeWindLevels.clear();
      refreshWindLevelButtons();
      buildWind(parseFloat(exaggerationSlider.value), parseInt(forecastHourSlider.value, 10));
    });
    windLevelsContainer.appendChild(noneBtn);

    for (let i = 0; i < wind.altStepsFt.length; i++) {
      const btn = document.createElement("button");
      btn.className = "wind-level-btn active";
      btn.textContent = `${wind.altStepsFt[i]} ft`;
      btn.dataset.levelIndex = String(i);
      btn.addEventListener("click", () => {
        if (activeWindLevels.has(i)) activeWindLevels.delete(i);
        else activeWindLevels.add(i);
        refreshWindLevelButtons();
        buildWind(parseFloat(exaggerationSlider.value), parseInt(forecastHourSlider.value, 10));
      });
      windLevelsContainer.appendChild(btn);
    }
  }

  async function switchRegion(regionId) {
    if (regionId === currentRegionId) return;
    const myToken = ++loadToken;

    let data;
    try {
      data = await loadRegionData(regionId);
    } catch (err) {
      console.error(`Failed to load region "${regionId}":`, err);
      return; // current region's scene is untouched - nothing was disposed yet
    }
    // a newer switchRegion call started while this one was fetching - let it win instead
    if (myToken !== loadToken) return;

    disposeContent();
    const oldTexture = imageryTexture;
    ({ hrrr, dem, imageryTexture, pins, highways, wind } = data);
    oldTexture?.dispose();
    currentRegionId = regionId;
    updateWindControls();
    buildContent(parseFloat(exaggerationSlider.value));

    const label = manifest.find((r) => r.id === regionId)?.label ?? regionId;
    regionTitle.textContent = `${label} - HRRR terrain vs DEM`;
    for (const btn of document.querySelectorAll(".region-btn")) {
      btn.classList.toggle("active", btn.dataset.regionId === regionId);
    }
  }

  const buttonsContainer = document.getElementById("region-buttons");
  for (const region of manifest) {
    const btn = document.createElement("button");
    btn.className = "region-btn";
    btn.textContent = region.label;
    btn.dataset.regionId = region.id;
    btn.addEventListener("click", () => switchRegion(region.id));
    buttonsContainer.appendChild(btn);
  }

  hrrrToggle.addEventListener("change", (e) => {
    hrrrMesh.visible = e.target.checked;
    hrrrEdges.visible = e.target.checked;
  });
  hrrrOpacitySlider.addEventListener("input", (e) => {
    const opacity = parseFloat(e.target.value);
    hrrrMesh.material.opacity = opacity;
    hrrrEdges.material.opacity = opacity;
  });
  elevationsToggle.addEventListener("change", (e) => {
    for (const label of hrrrLabels) label.visible = e.target.checked;
  });
  highwaysToggle.addEventListener("change", (e) => {
    hwyGroup.visible = e.target.checked;
    for (const label of hwyLabels) label.visible = e.target.checked;
  });
  imageryToggle.addEventListener("change", (e) => {
    demMesh.material.map = e.target.checked ? imageryTexture : null;
    demMesh.material.color.set(e.target.checked ? 0xffffff : 0x8fb8d8);
    demMesh.material.needsUpdate = true;
  });
  exaggerationSlider.addEventListener("input", (e) => {
    const exaggeration = parseFloat(e.target.value);
    exaggerationValue.textContent = `${exaggeration}x`;
    disposeContent();
    buildContent(exaggeration);
  });
  forecastHourSlider.addEventListener("input", (e) => {
    const hourIndex = parseInt(e.target.value, 10);
    forecastHourValue.textContent = `+${wind.hours[hourIndex]}h`;
    buildWind(parseFloat(exaggerationSlider.value), hourIndex);
  });

  window.addEventListener("resize", () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
    labelRenderer.setSize(window.innerWidth, window.innerHeight);
  });

  const compass = document.getElementById("compass");
  renderer.setAnimationLoop(() => {
    controls.update();
    // north is -Z in our local frame (see buildDemMesh/buildHrrrMesh); the compass
    // tracks the camera's azimuth around the orbit target so it always points true north
    const azimuthDeg = THREE.MathUtils.radToDeg(
      Math.atan2(camera.position.x - controls.target.x, camera.position.z - controls.target.z),
    );
    compass.style.transform = `rotate(${azimuthDeg}deg)`;
    renderer.render(scene, camera);
    labelRenderer.render(scene, camera);
  });

  if (manifest.length === 0) {
    throw new Error("regions.json is empty - no regions to display");
  }
  const startRegion = manifest.some((r) => r.id === DEFAULT_REGION) ? DEFAULT_REGION : manifest[0].id;
  await switchRegion(startRegion);
}

main();
