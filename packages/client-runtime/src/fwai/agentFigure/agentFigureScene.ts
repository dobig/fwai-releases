// fwai: draws the 3D figure on a canvas. The host keeps the canvas one size and puts the flat icon
// over it: `onShrink` says how far the figure has become its head, 1 being gone into the icon.
import {
  DirectionalLight,
  MathUtils,
  Mesh,
  NeutralToneMapping,
  PerspectiveCamera,
  PMREMGenerator,
  Scene,
  Sprite,
  type Material,
  type Texture,
  WebGLRenderer,
} from "three";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";

import type { Rgb } from "./agentFigureColors.ts";
import { createAgentFigureModel } from "./agentFigureModel.ts";
import { type AgentFigurePose, createAgentFigurePoser } from "./agentFigurePose.ts";
import { createAgentFigureSignal } from "./agentFigureSignal.ts";
import type { AgentFigureMood } from "./agentFigureState.ts";
import { AGENT_FIGURE_FRAME } from "./agentGlyph.ts";

const FIELD_OF_VIEW = 27;
const CAMERA = { y: 1.4, z: 10.4, lookY: 0.78 };
/** World height the canvas shows at the figure's depth, for placing the head in pixels. */
const VIEW_HEIGHT =
  2 *
  Math.hypot(CAMERA.z, CAMERA.y - CAMERA.lookY) *
  Math.tan(MathUtils.degToRad(FIELD_OF_VIEW / 2));
const HEAD = { y: 1.44, width: 2.95 };

const FRAME_MS = 1000 / 30;
const SHRINK_SECONDS = 0.65;
const GREETING_SECONDS = 2.6;

export interface AgentFigureState {
  readonly mood: AgentFigureMood;
  readonly shrunk: boolean;
  readonly held: boolean;
  readonly seated: boolean;
  /** Its antenna is red: it has something for the user. */
  readonly lit: boolean;
  /** A new number plays an arrival; 0 plays nothing. */
  readonly arriving: number;
}

export interface AgentFigure {
  readonly setState: (next: AgentFigureState) => void;
  readonly setColor: (primary: Rgb) => void;
  /** Where to look, each from -1 to 1. */
  readonly look: (x: number, y: number) => void;
  readonly swing: (pixels: number) => void;
  readonly greet: () => void;
  readonly dispose: () => void;
}

export function createAgentFigure(options: {
  readonly canvas: HTMLCanvasElement;
  /** CSS pixels, without the headroom the canvas has above them. */
  readonly height: number;
  readonly pixelRatio: number;
  /** The icon it shrinks into: its size, and its centre's distance from the canvas's bottom. */
  readonly icon: { readonly size: number; readonly centerFromBottom: number };
  readonly color: Rgb;
  readonly state: AgentFigureState;
  /** 1 starts as the icon and grows out of it. */
  readonly startShrink: number;
  readonly reducedMotion: boolean;
  readonly onShrink: (shrink: number) => void;
  readonly onUnavailable: () => void;
}): AgentFigure {
  const { canvas, height, reducedMotion } = options;
  const renderer = new WebGLRenderer({ canvas, alpha: true, antialias: true });
  renderer.toneMapping = NeutralToneMapping;
  renderer.setPixelRatio(Math.min(options.pixelRatio, 2));
  const width = height * AGENT_FIGURE_FRAME.aspect;
  const headroom = height * AGENT_FIGURE_FRAME.headroom;
  renderer.setSize(width, height + headroom, false);

  const scene = new Scene();
  const environment = new PMREMGenerator(renderer);
  const room = new RoomEnvironment();
  const reflections = environment.fromScene(room, 0.04);
  room.dispose();
  environment.dispose();
  scene.environment = reflections.texture;
  scene.environmentIntensity = 0.55;
  const key = new DirectionalLight("#fff6ea", 2.1);
  key.position.set(-3, 6, 6);
  const rim = new DirectionalLight("#ffffff", 1.6);
  rim.position.set(4, 4, -5);
  const model = createAgentFigureModel();
  scene.add(key, rim, model.root);
  const camera = new PerspectiveCamera(FIELD_OF_VIEW, AGENT_FIGURE_FRAME.aspect, 0.1, 50);
  camera.position.set(0, CAMERA.y, CAMERA.z);
  camera.lookAt(0, CAMERA.lookY, 0);
  camera.setViewOffset(width, height, 0, -headroom, width, height + headroom);

  const perPixel = VIEW_HEIGHT / height;
  const iconScale = (options.icon.size * perPixel) / HEAD.width;
  const iconY = CAMERA.lookY - VIEW_HEIGHT / 2 + options.icon.centerFromBottom * perPixel;

  const poser = createAgentFigurePoser(model);
  const signal = createAgentFigureSignal(model.antenna, model.antennaBall, model.lamp);
  let state = options.state;
  let disposed = false;
  let frame: number | null = null;
  let last = 0;
  let time = 0;
  let shrink = options.startShrink;
  let greetUntil = 0;
  let seated = state.seated ? 1 : 0;
  let swing = 0;
  let push = 0;
  const gaze = { x: 0, y: 0, toX: 0, toY: 0 };

  const pose = (): AgentFigurePose =>
    state.held ? "held" : state.mood === "awake" && time < greetUntil ? "greeting" : state.mood;

  const draw = (seconds: number) => {
    time += seconds;
    const blend = reducedMotion ? 1 : 1 - Math.exp(-seconds * 9);
    const before = shrink;
    const step = reducedMotion ? 1 : seconds / SHRINK_SECONDS;
    shrink = MathUtils.clamp(shrink + (state.shrunk ? step : -step), 0, 1);
    seated += ((state.seated && !state.held ? 1 : 0) - seated) * blend;
    gaze.x += (gaze.toX - gaze.x) * blend;
    gaze.y += (gaze.toY - gaze.y) * blend;
    push *= Math.exp(-seconds * 6);
    swing += (MathUtils.clamp(push, -0.6, 0.6) - swing) * blend;
    const eased = MathUtils.smoothstep(shrink, 0, 1);
    poser.approach(pose(), blend);
    signal.approach(state.lit, blend, seconds, !state.shrunk && shrink < 0.4);
    poser.draw({
      time: reducedMotion ? 0.5 : time,
      shrink: eased,
      lookX: reducedMotion ? 0 : gaze.x,
      lookY: reducedMotion ? 0 : gaze.y,
      swing: reducedMotion ? 0 : swing,
      seated,
      still: reducedMotion,
      jump: signal.jump(),
      grins: signal.grins(),
    });
    signal.draw(1 - eased);
    const scale = MathUtils.lerp(1, iconScale, eased);
    model.root.scale.setScalar(scale);
    model.root.position.y = MathUtils.lerp(0, iconY - HEAD.y * iconScale, eased);
    renderer.render(scene, camera);
    if (before !== shrink) options.onShrink(shrink);
  };

  const settled = () => state.shrunk && shrink === 1;
  const tick = (now: number) => {
    frame = null;
    // With reduced motion no later frame makes up for a skipped one, and a frame's own time may be
    // from before the change that asked for it.
    if (reducedMotion || now - last >= FRAME_MS - 2) {
      draw(MathUtils.clamp((now - last) / 1000, 0, 0.06));
      last = now;
    }
    // Reduced motion draws once per change; as the icon it draws nothing.
    if (!reducedMotion && !settled()) schedule();
  };
  // The browser holds frames back while the page is out of sight, so nothing here has to.
  const schedule = () => {
    if (frame !== null || disposed) return;
    frame = requestAnimationFrame(tick);
  };
  const wake = () => {
    if (frame === null) last = performance.now() - FRAME_MS;
    schedule();
  };
  const lost = (event: Event) => {
    event.preventDefault();
    options.onUnavailable();
  };
  canvas.addEventListener("webglcontextlost", lost);

  const arrive = () => {
    if (reducedMotion) return;
    greetUntil = 0;
    signal.arrive();
  };

  model.setColor(options.color);
  poser.approach(pose(), 1);
  signal.approach(state.lit, 1, 0, false);
  if (state.arriving > 0) arrive();
  options.onShrink(shrink);
  wake();

  return {
    setState(next) {
      if (next.arriving > 0 && next.arriving !== state.arriving) arrive();
      state = next;
      wake();
    },
    setColor(primary) {
      model.setColor(primary);
      wake();
    },
    look(x, y) {
      gaze.toX = x;
      gaze.toY = y;
    },
    swing(pixels) {
      push += pixels * 0.05;
    },
    greet() {
      if (state.arriving > 0) return;
      greetUntil = time + GREETING_SECONDS;
      wake();
    },
    dispose() {
      disposed = true;
      if (frame !== null) cancelAnimationFrame(frame);
      canvas.removeEventListener("webglcontextlost", lost);
      scene.traverse((object) => {
        if (!(object instanceof Mesh) && !(object instanceof Sprite)) return;
        object.geometry.dispose();
        const material = object.material as Material & {
          readonly map?: Texture | null;
          readonly bumpMap?: Texture | null;
        };
        material.map?.dispose();
        material.bumpMap?.dispose();
        material.dispose();
      });
      reflections.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}
