// Pure detection logic: no browser APIs, so it can be tested with `npm test`.

export type FocusState = "STUDYING" | "AWAY" | "PHONE" | "LOOKING_DOWN" | "LOOKING_AWAY";

export const DEFAULT_CONFIG = {
  // Head pose (degrees, relative to the calibrated neutral pose)
  pitchDownDeg: 12,
  yawAwayDeg: 30,
  invertPitch: false, // flip if "looking down" shows negative pitch on your camera
  // Eyes: people look down mostly with their eyes, so eyes + a small head tilt also counts
  eyeDownMin: 0.5, // avg of eyeLookDownLeft/Right blendshapes
  eyeDownMinPitchDeg: 4,
  // Phone
  objectModel: "lite2" as "lite2" | "lite0", // lite0 for slower machines
  phoneMinScore: 0.25,
  phoneRule: "inUse" as "inUse" | "any",
  phoneUpperFrac: 0.55, // phone box centre above this fraction of frame height = "held up"
  nearFaceMargin: 0.15, // face box grown by this fraction of the frame when testing "near face"
  objectFps: 4,
  phoneWindowSec: 2, // smoothing window over object-detection frames
  phoneSeenRatio: 0.5, // phone must be in more than this share of those frames
  // Grace periods (seconds) a raw state must persist before it becomes the state
  graceAway: 10,
  gracePhone: 5,
  graceLookingDown: 20,
  graceLookingAway: 8,
  graceStudying: 2,
  demoMode: false,
  demoScale: 0.2, // demo mode multiplies every grace period by this
};
export type Config = typeof DEFAULT_CONFIG;

export type Box = { x: number; y: number; w: number; h: number }; // normalised 0..1
export type Phone = { box: Box; score: number };

export type Frame = {
  face: boolean;
  yaw: number; // degrees, already calibrated
  pitch: number; // degrees, positive = down, already calibrated
  eyeDown: number; // 0..1
  phoneSeen: boolean; // smoothed: phone visible
  phoneHeld: boolean; // smoothed: phone visible in the upper frame or near the face
};

const intersects = (a: Box, b: Box) =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

// One object-detection frame: is a phone visible, and is one held up / near the face?
export function phoneSample(phones: Phone[], faceBox: Box | null, c: Config) {
  const ok = phones.filter((p) => p.score >= c.phoneMinScore);
  const m = c.nearFaceMargin;
  const zone = faceBox && { x: faceBox.x - m, y: faceBox.y - m, w: faceBox.w + 2 * m, h: faceBox.h + 2 * m };
  return {
    seen: ok.length > 0,
    held: ok.some((p) => p.box.y + p.box.h / 2 < c.phoneUpperFrac || (zone !== null && intersects(p.box, zone))),
  };
}

export type PhoneSample = { t: number; seen: boolean; held: boolean };

// Share of object-detection frames in the window that saw / held a phone.
export function phoneRatios(hist: PhoneSample[], now: number, c: Config) {
  const win = hist.filter((s) => now - s.t <= c.phoneWindowSec * 1000);
  const n = win.length || 1;
  return { seen: win.filter((s) => s.seen).length / n, held: win.filter((s) => s.held).length / n };
}

export const lookingDown = (f: Frame, c: Config) =>
  f.face && (f.pitch >= c.pitchDownDeg || (f.eyeDown >= c.eyeDownMin && f.pitch >= c.eyeDownMinPitchDeg));

export const phoneInUse = (f: Frame, c: Config) =>
  c.phoneRule === "any" ? f.phoneSeen : f.phoneHeld || (f.phoneSeen && lookingDown(f, c));

export function rawState(f: Frame, c: Config): FocusState {
  if (phoneInUse(f, c)) return "PHONE"; // first: a held-up phone can hide the face
  if (!f.face) return "AWAY";
  if (lookingDown(f, c)) return "LOOKING_DOWN";
  if (Math.abs(f.yaw) >= c.yawAwayDeg) return "LOOKING_AWAY";
  return "STUDYING";
}

export function graceMs(s: FocusState, c: Config): number {
  const sec = {
    STUDYING: c.graceStudying,
    AWAY: c.graceAway,
    PHONE: c.gracePhone,
    LOOKING_DOWN: c.graceLookingDown,
    LOOKING_AWAY: c.graceLookingAway,
  }[s];
  return sec * 1000 * (c.demoMode ? c.demoScale : 1);
}

export type Tracker = { state: FocusState; candidate: FocusState; candidateSince: number };
export type FocusEvent = { at: number; from: FocusState; to: FocusState };

export const initTracker = (now: number): Tracker => ({ state: "STUDYING", candidate: "STUDYING", candidateSince: now });

// Hysteresis: switch only once the raw state has held for its grace period.
// The event is stamped with when the behaviour started, not when the grace ran out.
export function step(t: Tracker, raw: FocusState, now: number, c: Config): { tracker: Tracker; event?: FocusEvent } {
  const cand = raw === t.candidate ? t : { ...t, candidate: raw, candidateSince: now };
  if (cand.candidate !== t.state && now - cand.candidateSince >= graceMs(cand.candidate, c)) {
    return {
      tracker: { ...cand, state: cand.candidate },
      event: { at: cand.candidateSince, from: t.state, to: cand.candidate },
    };
  }
  return { tracker: cand };
}

// Head pose from MediaPipe's 4x4 facial transformation matrix (column-major).
// Uses the face's forward axis (3rd column) in camera space.
export function headPose(m: number[]): { yaw: number; pitch: number } {
  const [fx, fy, fz] = [m[8], m[9], m[10]];
  const deg = 180 / Math.PI;
  return { yaw: Math.atan2(fx, fz) * deg, pitch: Math.asin(Math.max(-1, Math.min(1, -fy))) * deg };
}
