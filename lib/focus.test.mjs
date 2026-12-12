// Run with `npm test` (Node >= 22.18 strips the TS types in focus.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CONFIG as C, headPose, initTracker, rawState, step } from "./focus.ts";

const frame = (o = {}) => ({ face: true, faceBox: { x: 0.4, y: 0.2, w: 0.2, h: 0.3 }, yaw: 0, pitch: 0, phones: [], ...o });
const phone = (cy, score = 0.8) => ({ score, box: { x: 0.05, y: cy - 0.05, w: 0.1, h: 0.1 } });

test("raw states", () => {
  assert.equal(rawState(frame(), C), "STUDYING");
  assert.equal(rawState(frame({ face: false, faceBox: null }), C), "AWAY");
  assert.equal(rawState(frame({ pitch: 30 }), C), "LOOKING_DOWN");
  assert.equal(rawState(frame({ yaw: -40 }), C), "LOOKING_AWAY");
});

test("phone on desk only counts with rule 'any'", () => {
  const desk = frame({ phones: [phone(0.9)] });
  assert.equal(rawState(desk, C), "STUDYING");
  assert.equal(rawState(desk, { ...C, phoneRule: "any" }), "PHONE");
  assert.equal(rawState(frame({ phones: [phone(0.9, 0.2)] }), { ...C, phoneRule: "any" }), "STUDYING"); // low score
});

test("phone in use: held up, near face, or head down", () => {
  assert.equal(rawState(frame({ phones: [phone(0.3)] }), C), "PHONE");
  assert.equal(rawState(frame({ phones: [{ score: 0.8, box: { x: 0.6, y: 0.6, w: 0.1, h: 0.1 } }] }), C), "PHONE");
  assert.equal(rawState(frame({ pitch: 30, phones: [phone(0.9)] }), C), "PHONE");
  assert.equal(rawState(frame({ face: false, faceBox: null, phones: [phone(0.3)] }), C), "PHONE");
});

test("hysteresis: short glance ignored, long one switches and is backdated", () => {
  let t = initTracker(0);
  t = step(t, "LOOKING_AWAY", 1000, C).tracker;
  t = step(t, "STUDYING", 3000, C).tracker; // 2s glance < 8s grace
  assert.equal(t.state, "STUDYING");
  t = step(t, "AWAY", 4000, C).tracker;
  assert.equal(step(t, "AWAY", 13999, C).tracker.state, "STUDYING");
  const r = step(t, "AWAY", 14000, C);
  assert.equal(r.tracker.state, "AWAY");
  assert.deepEqual(r.event, { at: 4000, from: "STUDYING", to: "AWAY" });
});

test("demo mode scales grace", () => {
  const D = { ...C, demoMode: true };
  const t = step(initTracker(0), "AWAY", 0, D).tracker;
  assert.equal(step(t, "AWAY", 2000, D).tracker.state, "AWAY");
});

test("headPose: identity = 0/0, face tilted down = positive pitch", () => {
  const id = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const p = headPose(id);
  assert.ok(Math.abs(p.yaw) + Math.abs(p.pitch) < 1e-9);
  const a = (20 * Math.PI) / 180; // rotate about X so the forward axis points down (-y)
  const down = [1, 0, 0, 0, 0, Math.cos(a), Math.sin(a), 0, 0, -Math.sin(a), Math.cos(a), 0, 0, 0, 0, 1];
  assert.ok(Math.abs(headPose(down).pitch - 20) < 1e-9);
});
