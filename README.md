# Focus Cam

A privacy-first "smartwatch for studying" (Ryze Hacks 2026). The webcam measures how long you really study
and where you lose focus. Nothing is blocked; we measure, analyze and plan. Everything runs locally in the
browser; video never leaves the device (only the MediaPipe models and wasm are downloaded, once).

**Status: Phase 1, detection prototype.**

## Run

```
npm install
npm run dev     # http://localhost:3000 (camera needs localhost or https)
npm test        # state-logic tests (Node >= 22.18)
```

## How it works

- `@mediapipe/tasks-vision` FaceLandmarker (with facial transformation matrix) gives presence + head yaw/pitch.
- ObjectDetector (efficientdet_lite0, `cell phone` only, ~4 fps) gives phone boxes.
- `lib/focus.ts` turns each frame into a raw state (STUDYING / AWAY / PHONE / LOOKING_DOWN / LOOKING_AWAY),
  then applies per-state grace periods (hysteresis) before the state changes. State changes are logged as events.
- All thresholds live in `DEFAULT_CONFIG` and can be tuned live in the debug panel.
