import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { OrderBookSnapshot, PriceLevel } from '../types/orderbook';

export interface MarketDepthSceneOptions {
  /** Number of price levels rendered per side (bids / asks). */
  levelsPerSide?: number;
  /** Number of historical snapshots stacked along the depth axis. */
  historyDepth?: number;
  /** Side length of the largest bar base (full volume). Bases scale 0.5–1.0x. */
  barWidth?: number;
  /** Spacing between adjacent price levels. */
  columnGap?: number;
  /** Spacing between historical rows. */
  rowGap?: number;
  /** Maximum rendered height of the cumulative depth curve. */
  maxHeight?: number;
  /** Bottom of the per-bar volume gradient (low end of the ramp). */
  gradientBottomColor?: THREE.ColorRepresentation;
  /** Top of the per-bar volume gradient (high end of the ramp). */
  gradientTopColor?: THREE.ColorRepresentation;
  /** Slowly orbit the camera automatically. */
  autoRotate?: boolean;
  /** Scene fog / atmosphere colour. */
  fogColor?: THREE.ColorRepresentation;
}

type ResolvedOptions = Required<
  Omit<MarketDepthSceneOptions, 'gradientBottomColor' | 'gradientTopColor'>
> & {
  gradientBottomColor: THREE.Color;
  gradientTopColor: THREE.Color;
};

const DEFAULTS: ResolvedOptions = {
  levelsPerSide: 18,
  historyDepth: 16,
  barWidth: 1,
  columnGap: 0.18,
  rowGap: 1.45,
  maxHeight: 13,
  autoRotate: false,
  fogColor: 0x070b18,
  gradientBottomColor: new THREE.Color(0x1cd760),
  gradientTopColor: new THREE.Color(0xff2b1f),
};

const SCALE_FRACTIONS = [0, 0.25, 0.5, 0.75, 1];

interface ScaleLabel {
  fraction: number;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  texture: THREE.CanvasTexture;
  sprite: THREE.Sprite;
  text: string;
}

/**
 * Framework-agnostic Three.js renderer for a 3D L2 market-depth landscape.
 *
 * Layout:
 *  - X axis = price rank (bids left of the spread, asks to the right)
 *  - Y axis = cumulative depth at that price
 *  - Z axis = history, older snapshots drift into the distance
 *
 * The class owns its scene, camera, renderer and controls and only needs a DOM
 * container. It has no React dependency, so it can be embedded anywhere.
 */
export class MarketDepthScene {
  private readonly container: HTMLElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly controls: OrbitControls;
  private readonly resizeObserver: ResizeObserver;

  private readonly bidMesh: THREE.InstancedMesh;
  private readonly askMesh: THREE.InstancedMesh;
  private readonly grid: THREE.GridHelper;
  private readonly scaleGroup: THREE.Group;
  private readonly scaleLabels: ScaleLabel[] = [];
  private readonly capacity: number;

  private readonly opts: ResolvedOptions;
  private readonly history: OrderBookSnapshot[] = [];
  private readonly dummy = new THREE.Object3D();
  private readonly color = new THREE.Color();

  private peakDepth = 0;
  private smoothHeatMax = 1;
  private hasFramed = false;
  private animationFrame = 0;
  private disposed = false;

  constructor(container: HTMLElement, options: MarketDepthSceneOptions = {}) {
    this.container = container;
    this.opts = {
      ...DEFAULTS,
      ...options,
      gradientBottomColor: new THREE.Color(
        options.gradientBottomColor ?? DEFAULTS.gradientBottomColor,
      ),
      gradientTopColor: new THREE.Color(options.gradientTopColor ?? DEFAULTS.gradientTopColor),
    };
    this.capacity = this.opts.levelsPerSide * this.opts.historyDepth;

    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.15;
    this.renderer.domElement.style.display = 'block';
    this.renderer.domElement.style.width = '100%';
    this.renderer.domElement.style.height = '100%';
    container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.Fog(this.opts.fogColor, 70, 190);

    this.camera = new THREE.PerspectiveCamera(45, 1, 0.1, 600);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.autoRotate = this.opts.autoRotate;
    this.controls.autoRotateSpeed = 0.35;
    this.controls.minDistance = 12;
    this.controls.maxDistance = 160;
    this.controls.maxPolarAngle = Math.PI * 0.495;
    this.controls.enablePan = true;

    this.addLights();
    this.grid = this.addGrid();

    const bidMaterial = this.createBarMaterial();
    const askMaterial = this.createBarMaterial();

    this.bidMesh = new THREE.InstancedMesh(
      this.createBarGeometry(),
      bidMaterial,
      this.capacity,
    );
    this.askMesh = new THREE.InstancedMesh(
      this.createBarGeometry(),
      askMaterial,
      this.capacity,
    );
    for (const mesh of [this.bidMesh, this.askMesh]) {
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.frustumCulled = false;
      mesh.count = 0;
      this.scene.add(mesh);
    }
    // Allocate per-instance colour buffers up front (used for history fade).
    this.color.setScalar(1);
    for (let i = 0; i < this.capacity; i += 1) {
      this.bidMesh.setColorAt(i, this.color);
      this.askMesh.setColorAt(i, this.color);
    }

    this.scaleGroup = this.createScale();

    this.frameCamera();
    this.resize();

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);

    this.animate();
  }

  /** Push a new snapshot into the rolling history and rebuild the geometry. */
  setData(snapshot: OrderBookSnapshot): void {
    if (this.disposed) return;
    this.history.unshift(snapshot);
    if (this.history.length > this.opts.historyDepth) {
      this.history.length = this.opts.historyDepth;
    }
    this.rebuild();
  }

  /** Reset the camera to the framing computed from the current options. */
  resetView(): void {
    this.frameCamera();
    this.controls.update();
  }

  resize(): void {
    const width = this.container.clientWidth;
    const height = this.container.clientHeight;
    if (!width || !height) return;
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(width, height, false);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    cancelAnimationFrame(this.animationFrame);
    this.resizeObserver.disconnect();
    this.controls.dispose();

    this.scene.remove(this.bidMesh, this.askMesh, this.grid);
    this.bidMesh.geometry.dispose();
    this.askMesh.geometry.dispose();
    (this.bidMesh.material as THREE.Material).dispose();
    (this.askMesh.material as THREE.Material).dispose();
    this.bidMesh.dispose();
    this.askMesh.dispose();

    this.scaleGroup.traverse((object) => {
      const mesh = object as THREE.Mesh;
      mesh.geometry?.dispose();
      const material = mesh.material as THREE.Material | THREE.Material[] | undefined;
      const materials = Array.isArray(material) ? material : material ? [material] : [];
      for (const entry of materials) {
        (entry as THREE.SpriteMaterial).map?.dispose();
        entry.dispose();
      }
    });
    this.scene.remove(this.scaleGroup);

    this.scene.traverse((object) => {
      const mesh = object as THREE.Mesh;
      if (mesh.geometry) mesh.geometry.dispose();
      const material = mesh.material as THREE.Material | THREE.Material[] | undefined;
      if (Array.isArray(material)) material.forEach((m) => m.dispose());
      else material?.dispose();
    });

    this.renderer.dispose();
    if (this.renderer.domElement.parentElement === this.container) {
      this.container.removeChild(this.renderer.domElement);
    }
  }

  private addLights(): void {
    const ambient = new THREE.AmbientLight(0xffffff, 0.55);
    const key = new THREE.DirectionalLight(0xdfe9ff, 2.1);
    key.position.set(-18, 34, 20);
    const fill = new THREE.DirectionalLight(0x3b6bff, 0.8);
    fill.position.set(24, 12, -22);
    this.scene.add(ambient, key, fill);
  }

  private addGrid(): THREE.GridHelper {
    const grid = new THREE.GridHelper(180, 60, 0x1b2742, 0x101a30);
    grid.position.y = -0.01;
    const materials = Array.isArray(grid.material) ? grid.material : [grid.material];
    materials.forEach((material) => {
      material.transparent = true;
      material.opacity = 0.55;
    });
    this.scene.add(grid);
    return grid;
  }

  private createBarGeometry(): THREE.BufferGeometry {
    const geometry = new THREE.BoxGeometry(1, 1, 1);
    const heat = new THREE.InstancedBufferAttribute(new Float32Array(this.capacity), 1);
    heat.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('aHeat', heat);
    return geometry;
  }

  /**
   * Builds a lit material whose colour is a per-bar vertical gradient
   * (bottom -> top) whose intensity and redness are driven by the volume of
   * that price level (the `aHeat` per-instance attribute).
   */
  private createBarMaterial(): THREE.MeshStandardMaterial {
    const material = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      metalness: 0.1,
      roughness: 0.5,
      emissive: 0x000000,
    });

    const bottom = this.colorToVec3(this.opts.gradientBottomColor);
    const top = this.colorToVec3(this.opts.gradientTopColor);

    material.onBeforeCompile = (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
          attribute float aHeat;
          varying vec3 vDepthColor;`,
        )
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
          float barT = clamp( position.y + 0.5, 0.0, 1.0 );
          float heat = clamp( aHeat, 0.0, 1.0 );
          float redMix = mix( 0.5, 1.0, heat );
          float glow = mix( 0.6, 1.35, heat );
          vDepthColor = mix( ${bottom}, ${top}, barT * redMix ) * glow;`,
        );

      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
          varying vec3 vDepthColor;`,
        )
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
          diffuseColor.rgb *= vDepthColor;`,
        );
    };
    material.customProgramCacheKey = () => `market-depth-bar-${bottom}-${top}`;

    return material;
  }

  private colorToVec3(color: THREE.Color): string {
    return `vec3(${color.r.toFixed(5)}, ${color.g.toFixed(5)}, ${color.b.toFixed(5)})`;
  }

  /** Axes: a vertical volume ruler plus horizontal bid/ask baselines, all in
   *  the spread gap between the two sides. */
  private createScale(): THREE.Group {
    const { maxHeight, rowGap, levelsPerSide, barWidth, columnGap } = this.opts;
    const group = new THREE.Group();
    group.position.set(0, 0, rowGap * 0.5);
    group.renderOrder = 10;

    const step = barWidth + columnGap;
    const halfWidth = levelsPerSide * step;

    const lineMaterial = new THREE.LineBasicMaterial({
      color: 0x6f82a8,
      transparent: true,
      opacity: 0.55,
      depthTest: false,
      depthWrite: false,
    });

    const axis = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(0, 0, 0),
        new THREE.Vector3(0, maxHeight, 0),
      ]),
      lineMaterial,
    );
    axis.renderOrder = 10;
    group.add(axis);

    const tickHalf = 0.3;
    const tickPoints: THREE.Vector3[] = [];
    for (const fraction of SCALE_FRACTIONS) {
      const y = fraction * maxHeight;
      tickPoints.push(new THREE.Vector3(-tickHalf, y, 0), new THREE.Vector3(tickHalf, y, 0));
    }
    const ticks = new THREE.LineSegments(
      new THREE.BufferGeometry().setFromPoints(tickPoints),
      lineMaterial,
    );
    ticks.renderOrder = 10;
    group.add(ticks);

    // Horizontal bid/ask baselines along the front, split around the ruler.
    const gap = step * 0.55;
    const baseline = new THREE.LineSegments(
      new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(-halfWidth, 0, 0),
        new THREE.Vector3(-gap, 0, 0),
        new THREE.Vector3(gap, 0, 0),
        new THREE.Vector3(halfWidth, 0, 0),
      ]),
      lineMaterial,
    );
    baseline.renderOrder = 10;
    group.add(baseline);

    const tickUp = maxHeight * 0.02;
    const levelTickPoints: THREE.Vector3[] = [];
    for (let i = 1; i <= levelsPerSide; i += 1) {
      const x = i * step;
      levelTickPoints.push(new THREE.Vector3(-x, 0, 0), new THREE.Vector3(-x, tickUp, 0));
      levelTickPoints.push(new THREE.Vector3(x, 0, 0), new THREE.Vector3(x, tickUp, 0));
    }
    const levelTicks = new THREE.LineSegments(
      new THREE.BufferGeometry().setFromPoints(levelTickPoints),
      lineMaterial,
    );
    levelTicks.renderOrder = 10;
    group.add(levelTicks);

    for (const fraction of SCALE_FRACTIONS) {
      const label = this.createTextLabel('', fraction);
      label.sprite.position.set(0, fraction * maxHeight, 0);
      group.add(label.sprite);
      this.scaleLabels.push(label);
    }

    const bidLabel = this.createTextLabel('BID');
    bidLabel.sprite.position.set(-halfWidth * 0.82, tickUp * 2.4, 0);
    group.add(bidLabel.sprite);

    const askLabel = this.createTextLabel('ASK');
    askLabel.sprite.position.set(halfWidth * 0.82, tickUp * 2.4, 0);
    group.add(askLabel.sprite);

    this.scene.add(group);
    return group;
  }

  private createTextLabel(text: string, fraction = 0): ScaleLabel {
    const canvas = document.createElement('canvas');
    canvas.width = 256;
    canvas.height = 72;

    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Unable to create 2D context for depth scale');

    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.minFilter = THREE.LinearFilter;
    texture.magFilter = THREE.LinearFilter;

    const sprite = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: texture,
        transparent: true,
        depthTest: false,
        depthWrite: false,
      }),
    );
    sprite.center.set(0.5, 0);
    sprite.renderOrder = 11;

    const worldHeight = this.opts.maxHeight * 0.07;
    sprite.scale.set(worldHeight * (canvas.width / canvas.height), worldHeight, 1);

    const label: ScaleLabel = { fraction, canvas, ctx, texture, sprite, text };
    this.redrawScaleLabel(label, text);
    return label;
  }

  private redrawScaleLabel(label: ScaleLabel, text: string): void {
    const { canvas, ctx } = label;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.font = '600 44px ui-monospace, "SF Mono", Menlo, monospace';
    ctx.fillStyle = '#a9b8da';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, canvas.width / 2, canvas.height / 2 + 1);
    label.texture.needsUpdate = true;
  }

  private updateScaleLabels(maxValue: number): void {
    for (const label of this.scaleLabels) {
      const text = this.formatVolume(maxValue * label.fraction);
      if (text === label.text) continue;
      label.text = text;
      this.redrawScaleLabel(label, text);
    }
  }

  private formatVolume(value: number): string {
    if (value <= 0) return '0';
    if (value >= 1000) {
      return new Intl.NumberFormat('en-US', {
        notation: 'compact',
        maximumFractionDigits: 1,
      }).format(value);
    }
    if (value >= 10) return Math.round(value).toString();
    return value.toFixed(1);
  }

  private frameCamera(): void {
    const { levelsPerSide, historyDepth, barWidth, columnGap, rowGap, maxHeight } = this.opts;
    const step = barWidth + columnGap;
    const width = levelsPerSide * step * 2;
    const depth = historyDepth * rowGap;

    const targetY = maxHeight * 0.24;
    this.controls.target.set(0, targetY, -depth * 0.34);
    this.camera.position.set(width * 0.56, maxHeight * 1.7, depth * 1.15 + maxHeight * 0.9);
    this.camera.lookAt(this.controls.target);
    this.camera.updateProjectionMatrix();
  }

  private rebuild(): void {
    const { levelsPerSide, historyDepth, barWidth, columnGap, rowGap, maxHeight } = this.opts;
    const step = barWidth + columnGap;

    let frameDepthMax = 0;
    let frameHeatMax = 1;
    for (const snapshot of this.history) {
      frameDepthMax = Math.max(frameDepthMax, this.maxCumulative(snapshot.bids, levelsPerSide));
      frameDepthMax = Math.max(frameDepthMax, this.maxCumulative(snapshot.asks, levelsPerSide));
      frameHeatMax = Math.max(frameHeatMax, this.maxLevelSize(snapshot.bids, levelsPerSide));
      frameHeatMax = Math.max(frameHeatMax, this.maxLevelSize(snapshot.asks, levelsPerSide));
    }

    // Remember the highest depth we have ever seen and normalize only to that,
    // so the scene (and its scale) doesn't rescale on every incoming tick.
    this.peakDepth = Math.max(this.peakDepth, frameDepthMax);

    if (!this.hasFramed) {
      this.smoothHeatMax = frameHeatMax;
      this.hasFramed = true;
    } else {
      this.smoothHeatMax += (frameHeatMax - this.smoothHeatMax) * 0.25;
    }

    const scale = Math.max(1e-3, this.peakDepth);
    const heatMax = Math.max(1e-3, this.smoothHeatMax);

    this.updateScaleLabels(scale);

    let bidIndex = 0;
    let askIndex = 0;

    for (let row = 0; row < this.history.length; row += 1) {
      const snapshot = this.history[row];
      const z = -row * rowGap;
      const age = this.history.length > 1 ? row / (this.history.length - 1) : 0;
      const brightness = 0.32 + 0.68 * (1 - age);

      bidIndex = this.writeSide(
        this.bidMesh,
        snapshot.bids,
        bidIndex,
        z,
        step,
        barWidth,
        maxHeight,
        scale,
        heatMax,
        brightness,
        -1,
      );
      askIndex = this.writeSide(
        this.askMesh,
        snapshot.asks,
        askIndex,
        z,
        step,
        barWidth,
        maxHeight,
        scale,
        heatMax,
        brightness,
        1,
      );
    }

    this.bidMesh.count = bidIndex;
    this.askMesh.count = askIndex;
    this.bidMesh.instanceMatrix.needsUpdate = true;
    this.askMesh.instanceMatrix.needsUpdate = true;
    if (this.bidMesh.instanceColor) this.bidMesh.instanceColor.needsUpdate = true;
    if (this.askMesh.instanceColor) this.askMesh.instanceColor.needsUpdate = true;
    this.bidMesh.geometry.getAttribute('aHeat').needsUpdate = true;
    this.askMesh.geometry.getAttribute('aHeat').needsUpdate = true;

    // Keep the history constrained to the configured depth.
    if (this.history.length > historyDepth) this.history.length = historyDepth;
  }

  private writeSide(
    mesh: THREE.InstancedMesh,
    levels: PriceLevel[],
    startIndex: number,
    z: number,
    step: number,
    barWidth: number,
    maxHeight: number,
    scale: number,
    heatMax: number,
    brightness: number,
    direction: 1 | -1,
  ): number {
    const count = Math.min(this.opts.levelsPerSide, levels.length);
    const heat = mesh.geometry.getAttribute('aHeat') as THREE.InstancedBufferAttribute;
    let index = startIndex;

    // Remaining depth from this level outward, so bars peak at the touch and
    // taper toward the deepest price levels — a hill centered on the mid.
    let total = 0;
    for (let i = 0; i < count; i += 1) total += Math.max(0, levels[i].size);

    let consumed = 0;
    for (let i = 0; i < count; i += 1) {
      const size = Math.max(0, levels[i].size);
      const remaining = total - consumed;
      consumed += size;
      const normalized = Math.min(1, remaining / scale);
      const height = Math.max(0.02, normalized * maxHeight);
      const x = direction * (i + 1) * step;

      // Square base, linearly proportional to the level volume: 0.5x -> 1.0x.
      const volumeFraction = Math.min(1, size / heatMax);
      const base = barWidth * (0.5 + 0.5 * volumeFraction);

      this.dummy.position.set(x, height / 2, z);
      this.dummy.scale.set(base, height, base);
      this.dummy.rotation.set(0, 0, 0);
      this.dummy.updateMatrix();

      mesh.setMatrixAt(index, this.dummy.matrix);

      // Volume drives the colour: brighter and redder as level size grows.
      heat.setX(index, Math.min(1, Math.sqrt(size / heatMax)));
      this.color.setScalar(brightness);
      mesh.setColorAt(index, this.color);

      index += 1;
    }

    return index;
  }

  private maxCumulative(levels: PriceLevel[], limit: number): number {
    const count = Math.min(limit, levels.length);
    let total = 0;
    for (let i = 0; i < count; i += 1) total += Math.max(0, levels[i].size);
    return total;
  }

  private maxLevelSize(levels: PriceLevel[], limit: number): number {
    const count = Math.min(limit, levels.length);
    let max = 0;
    for (let i = 0; i < count; i += 1) max = Math.max(max, levels[i].size);
    return max;
  }

  private animate = (): void => {
    if (this.disposed) return;
    this.animationFrame = requestAnimationFrame(this.animate);
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  };
}
