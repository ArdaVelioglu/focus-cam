// Run with `npm test` (Node >= 22.18 strips the TS types in focus.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CONFIG as C, headPose, initTracker, phoneRatios, phoneSample, rawState, step } from "./focus.ts";

const frame = (o = {}) => ({ face: true, yaw: 0, pitch: 0, eyeDown: 0, phoneSeen: false, phoneHeld: false, ...o });
const phone = (cy, score = 0.8) => ({ score, box: { x: 0.05, y: cy - 0.05, w: 0.1, h: 0.1 } });
const faceBox = { x: 0.4, y: 0.2, w: 0.2, h: 0.3 };

test("raw states", () => {
  assert.equal(rawState(frame(), C), "STUDYING");
  assert.equal(rawState(frame({ face: false }), C), "AWAY");
  assert.equal(rawState(frame({ yaw: -40 }), C), "LOOKING_AWAY");
});

test("looking down: head pitch, or eyes down + slight pitch", () => {
  assert.equal(rawState(frame({ pitch: 12 }), C), "LOOKING_DOWN");
  assert.equal(rawState(frame({ pitch: 11 }), C), "STUDYING");
  assert.equal(rawState(frame({ pitch: 4, eyeDown: 0.5 }), C), "LOOKING_DOWN");
  assert.equal(rawState(frame({ pitch: 3, eyeDown: 0.9 }), C), "STUDYING"); // eyes alone: not enough
  assert.equal(rawState(frame({ pitch: 8, eyeDown: 0.4 }), C), "STUDYING");
});

test("phone sample: low score ignored, upper frame or near face = held", () => {
  assert.deepEqual(phoneSample([phone(0.9, 0.2)], faceBox, C), { seen: false, held: false });
  assert.deepEqual(phoneSample([phone(0.9)], faceBox, C), { seen: true, held: false }); // on the desk
  assert.deepEqual(phoneSample([phone(0.3)], null, C), { seen: true, held: true }); // upper frame
  const nearFace = { score: 0.8, box: { x: 0.6, y: 0.6, w: 0.1, h: 0.1 } };
  assert.deepEqual(phoneSample([nearFace], faceBox, C), { seen: true, held: true });
  assert.deepEqual(phoneSample([nearFace], null, C), { seen: true, held: false });
});

test("phone ratios over the window", () => {
  const s = (t, seen, held = false) => ({ t, seen, held });
  const hist = [s(0, true, true), s(1500, true), s(2000, false), s(2500, true), s(3000, false)];
  assert.deepEqual(phoneRatios(hist, 3000, C), { seen: 0.5, held: 0 }); // t=0 is outside 2s
  assert.deepEqual(phoneRatios([], 3000, C), { seen: 0, held: 0 });
});

test("phone rules", () => {
  assert.equal(rawState(frame({ phoneSeen: true }), C), "STUDYING"); // on desk, looking at screen
  assert.equal(rawState(frame({ phoneSeen: true }), { ...C, phoneRule: "any" }), "PHONE");
  assert.equal(rawState(frame({ phoneSeen: true, phoneHeld: true }), C), "PHONE");
  assert.equal(rawState(frame({ face: false, phoneSeen: true, phoneHeld: true }), C), "PHONE");
});

test("looking down + phone seen = PHONE; looking down alone stays LOOKING_DOWN", () => {
  assert.equal(rawState(frame({ pitch: 5, eyeDown: 0.7, phoneSeen: true }), C), "PHONE");
  assert.equal(rawState(frame({ pitch: 15, phoneSeen: true }), C), "PHONE");
  assert.equal(rawState(frame({ pitch: 15 }), C), "LOOKING_DOWN");
  // ...and it uses the shorter PHONE grace period
  let t = step(initTracker(0), "PHONE", 0, C).tracker;
  assert.equal(step(t, "PHONE", C.gracePhone * 1000, C).tracker.state, "PHONE");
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
