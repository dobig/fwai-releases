// fwai: the personal agent's 3D figure, built in code so it needs no model file and every part can
// take the theme's colour. `agentFigureScene.ts` lights, poses and draws it.
import {
  AdditiveBlending,
  BufferGeometry,
  CanvasTexture,
  CapsuleGeometry,
  CatmullRomCurve3,
  CircleGeometry,
  Color,
  CylinderGeometry,
  Float32BufferAttribute,
  Group,
  LatheGeometry,
  type Material,
  Mesh,
  MeshBasicMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  type Object3D,
  PlaneGeometry,
  PointLight,
  RepeatWrapping,
  SphereGeometry,
  Sprite,
  SpriteMaterial,
  SRGBColorSpace,
  TorusGeometry,
  TubeGeometry,
  Vector2,
  Vector3,
} from "three";

import { agentFigureColors, type Hsl, type Rgb } from "./agentFigureColors.ts";

type Side = -1 | 1;
const SIDES: readonly [Side, Side] = [-1, 1];
type Point = readonly [number, number, number];

const HEAD = { x: 1.2, y: 0.9, z: 0.95, power: 2.75 };
const TORSO_DEPTH = 0.9;
/** Shoulders and hips, where the pose hangs the limbs from. */
export const SHOULDER = { x: 0.64, y: 0.3, z: 0.12 };
export const HIP = { x: 0.36, y: -0.62, z: 0.05 };

function mesh(
  parent: Object3D,
  geometry: BufferGeometry,
  material: Material,
  x = 0,
  y = 0,
  z = 0,
): Mesh {
  const made = new Mesh(geometry, material);
  made.position.set(x, y, z);
  parent.add(made);
  return made;
}

function group(parent: Object3D, x = 0, y = 0, z = 0): Group {
  const made = new Group();
  made.position.set(x, y, z);
  parent.add(made);
  return made;
}

/** A rounded box: power 2 is an ellipsoid, higher is boxier. `warp` may pull points out of it. */
function blob(
  x: number,
  y: number,
  z: number,
  power: number,
  warp?: (point: Vector3, direction: Vector3) => void,
): BufferGeometry {
  const at = (direction: Vector3) => {
    const scale =
      (Math.abs(direction.x) ** power +
        Math.abs(direction.y) ** power +
        Math.abs(direction.z) ** power) **
      (-1 / power);
    const point = new Vector3(
      direction.x * scale * x,
      direction.y * scale * y,
      direction.z * scale * z,
    );
    warp?.(point, direction);
    return point;
  };
  const geometry = new SphereGeometry(1, warp ? 56 : 32, warp ? 40 : 22);
  const position = geometry.getAttribute("position");
  const normal = geometry.getAttribute("normal");
  const direction = new Vector3();
  const across = new Vector3();
  const along = new Vector3();
  for (let index = 0; index < position.count; index += 1) {
    direction.fromBufferAttribute(position, index).normalize();
    across.set(Math.abs(direction.y) > 0.9 ? 1 : 0, Math.abs(direction.y) > 0.9 ? 0 : 1, 0);
    across.cross(direction).normalize();
    along.crossVectors(direction, across);
    const point = at(direction);
    const stepAcross = at(direction.clone().addScaledVector(across, 0.01).normalize()).sub(point);
    const stepAlong = at(direction.clone().addScaledVector(along, 0.01).normalize()).sub(point);
    const outward = stepAcross.cross(stepAlong).normalize();
    position.setXYZ(index, point.x, point.y, point.z);
    normal.setXYZ(index, outward.x, outward.y, outward.z);
  }
  return geometry;
}

function lathe(profile: ReadonlyArray<readonly [radius: number, y: number]>, grow = 0) {
  const curve = new CatmullRomCurve3(
    profile.map(([radius, y]) => new Vector3(radius > 0.01 ? radius + grow : radius, y, 0)),
  );
  const points = curve.getPoints(28).map((point) => new Vector2(Math.max(point.x, 0), point.y));
  return new LatheGeometry(points, 40);
}

const tube = (points: ReadonlyArray<Point>, radius: number, segments = 20) =>
  new TubeGeometry(
    new CatmullRomCurve3(points.map((point) => new Vector3(...point))),
    segments,
    radius,
    10,
  );

const faceDepth = (x: number, y: number) =>
  HEAD.z *
  (1 - Math.abs(x / HEAD.x) ** HEAD.power - Math.abs(y / HEAD.y) ** HEAD.power) ** (1 / HEAD.power);

/** Puts something on the curve of the face, turned to face outward there. */
function onFace<T extends Object3D>(object: T, x: number, y: number, out: number): T {
  const z = faceDepth(x, y);
  const slope = (value: number, size: number) =>
    (Math.sign(value) * Math.abs(value / size) ** (HEAD.power - 1)) / size;
  const normal = new Vector3(slope(x, HEAD.x), slope(y, HEAD.y), slope(z, HEAD.z)).normalize();
  object.position.set(x, y, z).addScaledVector(normal, out);
  object.quaternion.setFromUnitVectors(new Vector3(0, 0, 1), normal);
  return object;
}

/** A panel following the curve of the face, `halfWidth` by `halfHeight`, rounded off at its edge. */
function facePanel(halfWidth: number, halfHeight: number, lift: number, edge: number) {
  const rings = 16;
  const steps = 72;
  const positions: Array<number> = [];
  const indices: Array<number> = [];
  for (let ring = 0; ring <= rings; ring += 1) {
    const reach = 1 - (1 - ring / rings) ** 1.8;
    const bevel = Math.max(0, (reach - (1 - edge)) / edge);
    for (let step = 0; step <= steps; step += 1) {
      const angle = (step / steps) * Math.PI * 2;
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const scale = reach * (cos ** 4 + sin ** 4) ** (-1 / 4);
      const x = cos * scale * halfWidth;
      const y = sin * scale * halfHeight;
      positions.push(
        x,
        y,
        faceDepth(x, y) - 0.05 + (lift + 0.05) * Math.sqrt(Math.max(0, 1 - bevel * bevel)),
      );
      if (ring === rings || step === steps) continue;
      const inner = ring * (steps + 1) + step;
      const outer = inner + steps + 1;
      indices.push(inner, outer, outer + 1, inner, outer + 1, inner + 1);
    }
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

function drawn(size: number, draw: (context: CanvasRenderingContext2D) => void): CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext("2d");
  if (context) draw(context);
  return new CanvasTexture(canvas);
}

const fleece = () => {
  const texture = drawn(128, (context) => {
    const image = context.createImageData(128, 128);
    for (let index = 0; index < image.data.length; index += 4) {
      const noise = Math.sin(index * 12.9898) * 43_758.5453;
      const shade = 110 + (noise - Math.floor(noise)) * 110;
      image.data.set([shade, shade, shade, 255], index);
    }
    context.putImageData(image, 0, 0);
  });
  texture.wrapS = RepeatWrapping;
  texture.wrapT = RepeatWrapping;
  texture.repeat.set(5, 4);
  return texture;
};

const glow = () =>
  drawn(128, (context) => {
    const gradient = context.createRadialGradient(64, 64, 0, 64, 64, 64);
    gradient.addColorStop(0, "#fff");
    gradient.addColorStop(0.4, "#666");
    gradient.addColorStop(1, "#000");
    context.fillStyle = gradient;
    context.fillRect(0, 0, 128, 128);
  });

const letter = (text: string) =>
  drawn(128, (context) => {
    context.font = "800 96px system-ui, sans-serif";
    context.textAlign = "center";
    context.textBaseline = "middle";
    context.fillStyle = "#fff";
    context.fillText(text, 64, 68);
  });

const paint = (color: Color, [hue, saturation, lightness]: Hsl) =>
  color.setHSL(hue, saturation, lightness, SRGBColorSpace);

export function createAgentFigureModel() {
  const bumps = fleece();
  const cloth = () =>
    new MeshPhysicalMaterial({
      roughness: 0.88,
      sheen: 0.6,
      sheenRoughness: 0.5,
      bumpMap: bumps,
      bumpScale: 0.6,
    });
  const shiny = (roughness: number, clearcoat: number) =>
    new MeshPhysicalMaterial({ roughness, clearcoat, clearcoatRoughness: 0.28 });
  const body = shiny(0.38, 0.55);
  const accent = shiny(0.35, 0.6);
  const lamp = new MeshStandardMaterial({ roughness: 0.3, emissiveIntensity: 0.4 });
  const top = cloth();
  const trim = cloth();
  const trousers = cloth();
  const shoe = shiny(0.5, 0.3);
  const screen = shiny(0.4, 0.4);
  screen.envMapIntensity = 0.4;
  const face = new MeshBasicMaterial({ toneMapped: false });
  const halo = new MeshBasicMaterial({
    map: glow(),
    transparent: true,
    opacity: 0.22,
    depthWrite: false,
    blending: AdditiveBlending,
    toneMapped: false,
  });
  const blush = new MeshBasicMaterial({
    color: "#ff7f92",
    transparent: true,
    opacity: 0.8,
    depthWrite: false,
    toneMapped: false,
  });
  const metal = new MeshStandardMaterial({ color: "#c9ccd4", metalness: 0.5, roughness: 0.35 });

  const root = new Group();
  const character = group(root);
  const frame = group(character);

  const torso = group(frame);
  torso.scale.z = TORSO_DEPTH;
  mesh(
    torso,
    lathe([
      [0, -0.79],
      [0.42, -0.76],
      [0.72, -0.58],
      [0.84, -0.28],
      [0.81, 0.02],
      [0.7, 0.3],
      [0.54, 0.54],
      [0.36, 0.7],
      [0, 0.78],
    ]),
    top,
  );
  mesh(
    torso,
    lathe(
      [
        [0, -0.8],
        [0.42, -0.77],
        [0.72, -0.6],
        [0.77, -0.5],
      ],
      0.012,
    ),
    trousers,
  );
  const hem = mesh(torso, new TorusGeometry(0.775, 0.065, 12, 48), trim, 0, -0.47, 0);
  hem.rotation.x = Math.PI / 2;
  hem.scale.z = 1.25;
  const hood = mesh(torso, new TorusGeometry(0.5, 0.19, 16, 40), top, 0, 0.55, -0.08);
  hood.rotation.x = Math.PI / 2 + 0.22;
  hood.scale.set(1.12, 1.15, 0.85);
  mesh(torso, blob(0.4, 0.2, 0.1, 3.4), trim, 0, -0.2, 0.8).rotation.x = 0.07;
  for (const side of SIDES) {
    mesh(
      torso,
      tube(
        [
          [side * 0.17, 0.46, 0.62],
          [side * 0.19, 0.3, 0.755],
          [side * 0.17, 0.13, 0.83],
        ],
        0.022,
      ),
      shoe,
    );
    mesh(torso, new CapsuleGeometry(0.034, 0.05, 4, 10), accent, side * 0.17, 0.1, 0.845);
  }

  const makeArm = (side: Side) => {
    const arm = group(frame, side * SHOULDER.x, SHOULDER.y, SHOULDER.z);
    mesh(arm, new CapsuleGeometry(0.215, 0.42, 8, 20), top, 0, -0.3, 0);
    mesh(arm, new TorusGeometry(0.165, 0.062, 10, 24), trim, 0, -0.65, 0).rotation.x = Math.PI / 2;
    mesh(arm, new SphereGeometry(0.2, 22, 16), body, 0, -0.82, 0);
    mesh(arm, new SphereGeometry(0.08, 14, 10), body, -side * 0.13, -0.76, 0.12);
    return arm;
  };
  const makeLeg = (side: Side) => {
    const leg = group(frame, side * HIP.x, HIP.y, HIP.z);
    mesh(leg, new CapsuleGeometry(0.22, 0.14, 8, 18), trousers, 0, -0.14, 0);
    mesh(leg, blob(0.27, 0.19, 0.36, 2.5), shoe, 0, -0.36, 0.09);
    mesh(leg, blob(0.28, 0.06, 0.37, 3), accent, 0, -0.5, 0.09);
    return leg;
  };
  const arms = [makeArm(-1), makeArm(1)] as const;
  const legs = [makeLeg(-1), makeLeg(1)] as const;

  const neck = group(frame, 0, 0.6, 0);
  const head = group(neck, 0, 0.84, 0.04);
  // The app's icon is a speech bubble: the head keeps its lower-left corner as a small tail.
  const tail = new Vector3(-0.8, -0.6, 0.12).normalize();
  mesh(
    head,
    blob(HEAD.x, HEAD.y, HEAD.z, HEAD.power, (point, direction) => {
      const pull = Math.max(0, (direction.dot(tail) - 0.93) / 0.07) ** 2 * 0.2;
      point.x -= pull * 0.8;
      point.y -= pull * 0.9;
    }),
    body,
  );
  for (const side of SIDES) {
    mesh(head, new CylinderGeometry(0.3, 0.33, 0.14, 28), accent, side * 1.2, 0, 0).rotation.z =
      (-side * Math.PI) / 2;
    mesh(head, new CapsuleGeometry(0.15, 0.16, 8, 20), accent, side * 1.32, 0, 0).rotation.z =
      Math.PI / 2;
  }
  const antenna = group(head, 0, 0.86, 0);
  mesh(antenna, new SphereGeometry(0.17, 20, 12), accent).scale.y = 0.55;
  mesh(
    antenna,
    tube(
      [
        [0, 0, 0],
        [0, 0.2, 0],
        [0, 0.36, 0],
        [-0.08, 0.47, 0],
        [-0.24, 0.5, 0],
      ],
      0.055,
    ),
    accent,
  );
  // Its own material: the sign for an unread message must not colour the laptop's light.
  const antennaBall = new Mesh(new SphereGeometry(0.15, 24, 18), lamp.clone());
  antennaBall.position.set(-0.34, 0.5, 0);
  antenna.add(antennaBall);

  mesh(head, facePanel(1, 0.68, 0.035, 0.1), accent);
  mesh(head, facePanel(0.93, 0.61, 0.06, 0.08), screen);
  const arc = (radius: number, width: number, angle: number) =>
    new TorusGeometry(radius, width, 8, 22, angle);
  const eyes = SIDES.map((side) => {
    const eye = onFace(group(head), side * 0.4, 0.06, 0.075);
    mesh(eye, new PlaneGeometry(0.72, 0.8), halo, 0, 0, -0.004);
    const open = mesh(eye, new CapsuleGeometry(0.125, 0.17, 8, 24), face);
    open.scale.z = 0.12;
    const happy = mesh(eye, arc(0.135, 0.042, Math.PI), face, 0, -0.05, 0);
    happy.scale.z = 0.3;
    const shut = mesh(eye, arc(0.14, 0.036, Math.PI * 0.8), face, 0, 0.05, 0);
    shut.rotation.z = Math.PI * 1.1;
    shut.scale.z = 0.3;
    onFace(mesh(head, new CircleGeometry(0.1, 24), blush), side * 0.67, -0.24, 0.078).scale.y = 0.5;
    return { open, happy, shut };
  });
  const mouth = onFace(group(head), 0, -0.25, 0.075);
  const smile = mesh(mouth, arc(0.12, 0.034, Math.PI * 0.84), face, 0, 0.04, 0);
  smile.rotation.z = Math.PI * 1.08;
  smile.scale.z = 0.3;
  const openMouth = group(mouth);
  mesh(openMouth, new SphereGeometry(1, 22, 14), face).scale.set(0.125, 0.11, 0.012);

  const laptop = group(frame, 0, -0.24, 1.16);
  mesh(laptop, blob(0.68, 0.04, 0.34, 7), metal);
  const lid = group(laptop, 0, 0.03, 0.32);
  lid.rotation.x = 0.28;
  mesh(lid, blob(0.68, 0.43, 0.032, 7), metal, 0, 0.42, 0);
  mesh(
    lid,
    new PlaneGeometry(1.2, 0.72),
    new MeshBasicMaterial({ color: "#eaf3ff" }),
    0,
    0.43,
    -0.036,
  ).rotation.y = Math.PI;
  mesh(lid, new SphereGeometry(0.085, 18, 12), lamp, 0, 0.43, 0.03).scale.z = 0.25;
  const laptopLight = new PointLight("#bfdcff", 0, 3);
  laptopLight.position.set(0, 0.5, 0.1);
  laptop.add(laptopLight);

  const bubble = mesh(
    head,
    new SphereGeometry(0.17, 22, 16),
    new MeshPhysicalMaterial({
      color: "#dff1ff",
      transparent: true,
      opacity: 0.45,
      roughness: 0.05,
      clearcoat: 1,
    }),
    0.14,
    -0.12,
    1.16,
  );

  const floating = (["resting", "working"] as const).flatMap((mood) => {
    const map = letter(mood === "resting" ? "Z" : "✓");
    return [0, 1, 2].map((order) => {
      const sprite = new Sprite(
        new SpriteMaterial({ map, transparent: true, depthWrite: false, toneMapped: false }),
      );
      root.add(sprite);
      return { mood, order, sprite };
    });
  });

  return {
    root,
    character,
    torso,
    torsoDepth: TORSO_DEPTH,
    arms,
    legs,
    neck,
    antenna,
    antennaBall,
    lamp,
    eyes,
    smile,
    openMouth,
    laptop,
    laptopLight,
    bubble,
    floating,
    setColor(primary: Rgb) {
      const colors = agentFigureColors(primary);
      paint(top.color, colors.cloth);
      paint(accent.color, colors.cloth);
      paint(trim.color, colors.trim);
      paint(trousers.color, colors.trousers);
      paint(lamp.color, colors.glow);
      lamp.emissive.copy(lamp.color);
      paint(body.color, colors.body);
      paint(shoe.color, colors.shoe);
      paint(screen.color, colors.screen);
      paint(face.color, colors.face);
      paint(halo.color, colors.halo);
      for (const material of [top, trim, trousers]) paint(material.sheenColor, colors.sheen);
      for (const { sprite } of floating) paint(sprite.material.color, colors.floating);
    },
  };
}

export type AgentFigureModel = ReturnType<typeof createAgentFigureModel>;
