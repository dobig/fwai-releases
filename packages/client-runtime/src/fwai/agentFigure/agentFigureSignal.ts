// fwai: the 3D figure's sign that it has something for the user: its antenna's ball lights up red.
// As one arrives the figure jumps twice while rings spread from the ball; then it only glows.
import {
  type BufferGeometry,
  CanvasTexture,
  Color,
  type Group,
  MathUtils,
  Mesh,
  MeshBasicMaterial,
  type MeshStandardMaterial,
  Sprite,
  SpriteMaterial,
  TorusGeometry,
} from "three";

import { AGENT_ARRIVAL_SECONDS, AGENT_UNREAD_RED } from "./agentUnreadMark.ts";

const JUMPS_SECONDS = 1.5;
const GRIN_SECONDS = 2.2;
const RING_SECONDS = 1.5;
const RING_LAG_SECONDS = 0.6;

function glowTexture(): CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 128;
  const context = canvas.getContext("2d");
  if (context !== null) {
    const fade = context.createRadialGradient(64, 64, 0, 64, 64, 64);
    fade.addColorStop(0, "rgba(255,45,66,1)");
    fade.addColorStop(0.35, "rgba(255,45,66,.5)");
    fade.addColorStop(1, "rgba(255,60,80,0)");
    context.fillStyle = fade;
    context.fillRect(0, 0, 128, 128);
  }
  return new CanvasTexture(canvas);
}

/** `lamp` is the antenna's own colour, which the ball has while there is nothing to say. */
export function createAgentFigureSignal(
  antenna: Group,
  ball: Mesh<BufferGeometry, MeshStandardMaterial>,
  lamp: MeshStandardMaterial,
) {
  const red = new Color(AGENT_UNREAD_RED);
  const glow = new Sprite(
    new SpriteMaterial({
      map: glowTexture(),
      transparent: true,
      depthWrite: false,
      toneMapped: false,
    }),
  );
  glow.position.copy(ball.position);
  glow.position.z -= 0.05;
  antenna.add(glow);
  const rings = [0, 1, 2, 3].map(() => {
    const ring = new Mesh(
      new TorusGeometry(0.3, 0.042, 8, 48),
      new MeshBasicMaterial({
        color: AGENT_UNREAD_RED,
        transparent: true,
        depthWrite: false,
        toneMapped: false,
      }),
    );
    ring.position.copy(ball.position);
    antenna.add(ring);
    return ring;
  });
  let lit = 0;
  let arrived = Number.POSITIVE_INFINITY;
  return {
    arrive() {
      arrived = 0;
    },
    /** `blend` 1 lands on it; an arrival waits until the figure is `up`. */
    approach(on: boolean, blend: number, seconds: number, up: boolean) {
      lit += ((on ? 1 : 0) - lit) * blend;
      if (!on) arrived = Number.POSITIVE_INFINITY;
      else if (up) arrived += seconds;
    },
    /** How high it jumps, from 0 to 1. */
    jump: () =>
      arrived < JUMPS_SECONDS ? Math.abs(Math.sin((arrived / JUMPS_SECONDS) * Math.PI * 2)) : 0,
    grins: () => arrived < GRIN_SECONDS,
    /** After the pose, which sets the lamp. `whole` is 0 once only the icon is left. */
    draw(whole: number) {
      const calling = arrived < AGENT_ARRIVAL_SECONDS;
      const pulse = calling ? Math.max(0, Math.sin(arrived * 7)) : 0;
      ball.material.color.copy(lamp.color).lerp(red, lit);
      ball.material.emissive.copy(ball.material.color);
      ball.material.emissiveIntensity = MathUtils.lerp(
        lamp.emissiveIntensity,
        0.75 + pulse * 0.45,
        lit,
      );
      ball.scale.setScalar(1 + lit * (0.55 + pulse * 0.18));
      const shown = lit * whole;
      glow.visible = shown > 0.02;
      glow.scale.setScalar(1.55 + pulse * 0.5);
      glow.material.opacity = shown * (calling ? 1 : 0.8);
      rings.forEach((ring, index) => {
        const spread = (arrived - index * RING_LAG_SECONDS) / RING_SECONDS;
        ring.visible = shown > 0.05 && spread > 0 && spread < 1;
        if (!ring.visible) return;
        ring.scale.setScalar(0.7 + spread * 2.6);
        ring.material.opacity = shown * (1 - spread) ** 1.2;
      });
    },
  };
}
