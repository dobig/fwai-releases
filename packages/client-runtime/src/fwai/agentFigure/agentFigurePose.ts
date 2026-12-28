// fwai: how the 3D figure holds itself in each state, and what moves on top of that.
import { MathUtils, Vector3 } from "three";

import { type AgentFigureModel, HIP, SHOULDER } from "./agentFigureModel.ts";

/** `greeting` is awake with a wave; `held` is while it is dragged. */
export type AgentFigurePose = "awake" | "greeting" | "held" | "working" | "resting";
const POSES = ["awake", "greeting", "held", "working", "resting"] as const;

const stance = {
  yaw: 0,
  sit: 0,
  leftX: -0.05,
  leftZ: -0.42,
  rightX: -0.05,
  rightZ: 0.42,
  headX: 0,
  headZ: 0,
  antenna: 0,
  eyes: 1,
  shut: 0,
  mouth: 0,
  laptop: 0,
  bubble: 0,
};
type Stance = typeof stance;
const STANCE_KEYS = Object.keys(stance) as ReadonlyArray<keyof Stance>;

const STANCES: Readonly<Record<AgentFigurePose, Stance>> = {
  awake: stance,
  greeting: {
    ...stance,
    leftX: -0.1,
    leftZ: -0.55,
    rightX: -0.1,
    rightZ: 2,
    headX: -0.04,
    headZ: 0.06,
  },
  held: {
    ...stance,
    leftX: -0.2,
    leftZ: -1.9,
    rightX: -0.2,
    rightZ: 1.9,
    headX: -0.1,
    eyes: 1.12,
    mouth: 0.75,
  },
  working: {
    ...stance,
    yaw: -0.62,
    sit: 1,
    leftX: -1.16,
    leftZ: 0.2,
    rightX: -1.16,
    rightZ: -0.2,
    headX: 0.13,
    antenna: 0.05,
    eyes: 0.86,
    laptop: 1,
  },
  resting: {
    ...stance,
    yaw: 0.22,
    sit: 1,
    leftX: -0.75,
    leftZ: -0.12,
    rightX: -0.75,
    rightZ: 0.12,
    headX: 0.2,
    headZ: -0.2,
    antenna: 0.5,
    eyes: 0,
    shut: 1,
    bubble: 1,
  },
};

const NECK = new Vector3(0, 0.75, 0);
const sin = Math.sin;
const show = (object: { visible: boolean; scale: Vector3 }, size: number) => {
  object.visible = size > 0.02;
  if (object.visible) object.scale.setScalar(size);
};

export interface AgentFigureMotion {
  readonly time: number;
  /** 0 is the whole figure, 1 is only its head. */
  readonly shrink: number;
  readonly lookX: number;
  readonly lookY: number;
  /** How hard it is being swung sideways while held. */
  readonly swing: number;
  /** Seated on the edge of a button, legs over it. */
  readonly seated: number;
  readonly still: boolean;
  /** A jump for joy, from 0 to 1, and the face that goes with it. */
  readonly jump: number;
  readonly grins: boolean;
}

export function createAgentFigurePoser(model: AgentFigureModel) {
  const now: Stance = { ...stance };
  const weight: Record<AgentFigurePose, number> = {
    awake: 1,
    greeting: 0,
    held: 0,
    working: 0,
    resting: 0,
  };
  const legSeat = new Vector3();
  return {
    /** Moves toward a pose; `blend` 1 lands on it. */
    approach(pose: AgentFigurePose, blend: number) {
      const target = STANCES[pose];
      for (const key of STANCE_KEYS) now[key] += (target[key] - now[key]) * blend;
      for (const key of POSES) weight[key] += ((key === pose ? 1 : 0) - weight[key]) * blend;
    },
    draw({ time, shrink, lookX, lookY, swing, seated, still, jump, grins }: AgentFigureMotion) {
      const whole = 1 - shrink;
      const sit = now.sit * whole;
      const { greeting, held, working, resting } = weight;
      const alert = 1 - resting;
      const hop = greeting * Math.abs(sin(time * 3.1));
      const breath = sin(time * (resting > 0.5 ? 1.4 : 2.4));
      const typing = (offset: number) => working * Math.max(0, sin(time * 15 + offset)) * 0.13;
      const { character, torso, arms, legs, neck, antenna, lamp } = model;

      character.rotation.set(
        0,
        now.yaw * whole + lookX * 0.12 * (1 - working - resting),
        -swing * 0.8 * held,
      );
      character.position.y =
        MathUtils.lerp(-0.36 * sit + hop * 0.16, hop * 0.05, seated * whole) +
        jump * 0.19 * whole * (1 - working);
      const squash = greeting * (hop - 0.55) * 0.05 + breath * (0.008 + 0.018 * resting);
      character.scale.set(1 - squash, 1 + squash, 1 - squash);

      arms[0].rotation.set(now.leftX - typing(0), 0, now.leftZ - greeting * hop * 0.22);
      arms[1].rotation.set(
        now.rightX - typing(2.4),
        0,
        now.rightZ + greeting * sin(time * 9) * 0.28,
      );
      arms.forEach((arm, index) => {
        arm.position.set((index === 0 ? -1 : 1) * SHOULDER.x, SHOULDER.y, SHOULDER.z);
        arm.position.lerp(NECK, shrink);
      });
      legs.forEach((leg, index) => {
        const side = index === 0 ? -1 : 1;
        const kick = held * sin(time * 13 + index * Math.PI) * 0.55;
        const dangle = still ? 0 : sin(time * 2.3 + index * 1.7) * 0.2;
        const over = seated * whole;
        leg.rotation.set(
          MathUtils.lerp(-1.4 * sit, -0.42 + dangle, over) + kick,
          MathUtils.lerp(side * 0.16 * sit, 0, over),
          0,
        );
        leg.position.set(side * (HIP.x + 0.04 * sit), HIP.y + 0.1 * sit, HIP.z + 0.5 * sit);
        leg.position.lerp(legSeat.set(side * 0.37, -0.66, 0.62), over);
        leg.position.lerp(NECK, shrink);
      });
      torso.position.set(0, 0, 0).lerp(NECK, shrink);
      torso.scale.set(whole, whole, whole * model.torsoDepth);
      torso.visible = whole > 0.03;
      for (const limb of [...arms, ...legs]) {
        limb.visible = whole > 0.03;
        limb.scale.setScalar(Math.max(whole, 0.001));
      }

      neck.rotation.set(
        now.headX * whole +
          lookY * 0.16 * alert +
          resting * breath * 0.04 +
          working * sin(time * 2.2) * 0.025,
        lookX * 0.32 * alert + working * sin(time * 0.9) * 0.09 * whole,
        now.headZ * (1 - shrink) + greeting * sin(time * 3.1) * 0.05,
      );
      antenna.rotation.z =
        now.antenna * whole + greeting * sin(time * 6.2) * 0.1 + working * sin(time * 15) * 0.015;
      lamp.emissiveIntensity = 0.15 + greeting * 0.35 + working * (0.55 + 0.45 * sin(time * 5));

      const beat = (time + 0.7) % 3.4;
      const blink = !still && beat < 0.16 ? Math.abs(beat / 0.08 - 1) : 1;
      const grin = !still && weight.awake + greeting > 0.8 && (grins || time % 9 > 7.6);
      for (const { open, happy, shut } of model.eyes) {
        open.visible = !grin && now.eyes > 0.05;
        open.scale.set(1, Math.max(0.06, now.eyes * blink), 0.12);
        happy.visible = grin;
        shut.visible = now.shut > 0.5;
      }
      model.openMouth.visible = now.mouth > 0.12;
      model.openMouth.scale.set(1, Math.max(now.mouth, 0.01), 1);
      model.smile.visible = !model.openMouth.visible;
      show(model.laptop, now.laptop * whole);
      model.laptopLight.intensity = now.laptop * whole * (1.3 + 0.2 * sin(time * 7));
      show(model.bubble, now.bubble * whole * (0.65 + 0.4 * breath));

      for (const { mood, order, sprite } of model.floating) {
        const rise = (time / (mood === "resting" ? 3.6 : 4.2) + order / 3) % 1;
        sprite.position.set(
          (mood === "resting" ? 1 : -1) * (1.15 + rise * 0.55) + sin(rise * 7 + order) * 0.07,
          1.3 + rise * 1.15,
          0.5,
        );
        sprite.scale.setScalar((0.22 + rise * 0.3) * (mood === "working" ? 0.85 : 1));
        sprite.material.opacity = still ? 0 : weight[mood] * whole * sin(Math.PI * rise);
        sprite.visible = sprite.material.opacity > 0.02;
      }
    },
  };
}
