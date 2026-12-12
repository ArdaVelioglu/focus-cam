"use client";

import { useEffect, useRef, useState } from "react";
import { FaceLandmarker, FilesetResolver, ObjectDetector } from "@mediapipe/tasks-vision";
import {
  type Box,
  DEFAULT_CONFIG,
  type Config,
  type FocusEvent,
  type FocusState,
  type Frame,
  headPose,
  initTracker,
  lookingDown,
  type Phone,
  type PhoneSample,
  phoneInUse,
  phoneRatios,
  phoneSample,
  rawState,
  step,
} from "@/lib/focus";

// Models and wasm are fetched once; video frames never leave the browser.
const WASM = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.4.0/wasm";
const FACE_MODEL =
  "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task";
const OBJECT_MODELS: Record<Config["objectModel"], string> = {
  lite0: "https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/float16/1/efficientdet_lite0.tflite",
  lite2: "https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite2/float16/1/efficientdet_lite2.tflite",
};

type Debug = {
  frame: Frame;
  rawPose: { yaw: number; pitch: number };
  phones: Phone[];
  ratios: { seen: number; held: number };
  objMs: number;
  lookingDown: boolean;
  phoneInUse: boolean;
  fps: number;
  raw: FocusState;
  state: FocusState;
};

const SLIDERS: [keyof Config, number, number, number][] = [
  ["pitchDownDeg", 2, 60, 1],
  ["yawAwayDeg", 10, 80, 1],
  ["eyeDownMin", 0, 1, 0.05],
  ["eyeDownMinPitchDeg", 0, 30, 1],
  ["phoneMinScore", 0.05, 0.9, 0.05],
  ["phoneUpperFrac", 0.1, 1, 0.05],
  ["nearFaceMargin", 0, 0.5, 0.05],
  ["objectFps", 1, 15, 1],
  ["phoneWindowSec", 0.5, 5, 0.5],
  ["phoneSeenRatio", 0, 1, 0.05],
  ["graceAway", 0, 60, 1],
  ["gracePhone", 0, 60, 1],
  ["graceLookingDown", 0, 120, 1],
  ["graceLookingAway", 0, 60, 1],
  ["graceStudying", 0, 20, 0.5],
  ["demoScale", 0.05, 1, 0.05],
];

async function withGpuFallback<T>(make: (delegate: "GPU" | "CPU") => Promise<T>): Promise<T> {
  try {
    return await make("GPU");
  } catch {
    return make("CPU");
  }
}

export default function Home() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const objRef = useRef<ObjectDetector | null>(null);
  const [cfg, setCfg] = useState(DEFAULT_CONFIG);
  const cfgRef = useRef(cfg);
  const neutral = useRef({ yaw: 0, pitch: 0 });
  const lastRawPose = useRef({ yaw: 0, pitch: 0 });
  const [status, setStatus] = useState("Requesting camera…");
  const [objStatus, setObjStatus] = useState({ model: "", text: "" });
  const [dbg, setDbg] = useState<Debug | null>(null);
  const [events, setEvents] = useState<FocusEvent[]>([]);

  useEffect(() => {
    cfgRef.current = cfg;
  }, [cfg]);

  // Object detector lives in its own effect so the model can be swapped live.
  useEffect(() => {
    let cancelled = false;
    let det: ObjectDetector | undefined;
    (async () => {
      try {
        const fs = await FilesetResolver.forVisionTasks(WASM);
        det = await withGpuFallback((delegate) =>
          ObjectDetector.createFromOptions(fs, {
            baseOptions: { modelAssetPath: OBJECT_MODELS[cfg.objectModel], delegate },
            runningMode: "VIDEO",
            scoreThreshold: 0.1, // low on purpose; the live phoneMinScore slider filters
            categoryAllowlist: ["cell phone"],
          }),
        );
        if (cancelled) return det.close();
        objRef.current = det;
        setObjStatus({ model: cfg.objectModel, text: cfg.objectModel });
      } catch (e) {
        setObjStatus({ model: cfg.objectModel, text: `error: ${e instanceof Error ? e.message : String(e)}` });
      }
    })();
    return () => {
      cancelled = true;
      if (objRef.current === det) objRef.current = null;
      det?.close();
    };
  }, [cfg.objectModel]);

  useEffect(() => {
    let cancelled = false;
    let raf = 0;
    let stream: MediaStream | undefined;
    let face: FaceLandmarker | undefined;
    const stopAll = () => {
      cancelAnimationFrame(raf);
      stream?.getTracks().forEach((t) => t.stop());
      face?.close();
      stream = face = undefined;
    };

    (async () => {
      try {
        const video = videoRef.current!;
        stream = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480 }, audio: false });
        if (cancelled) return stopAll();
        video.srcObject = stream;
        await video.play();

        setStatus("Loading models…");
        const fs = await FilesetResolver.forVisionTasks(WASM);
        face = await withGpuFallback((delegate) =>
          FaceLandmarker.createFromOptions(fs, {
            baseOptions: { modelAssetPath: FACE_MODEL, delegate },
            runningMode: "VIDEO",
            numFaces: 1,
            outputFacialTransformationMatrixes: true,
            outputFaceBlendshapes: true,
          }),
        );
        if (cancelled) return stopAll();
        setStatus("");

        let tracker = initTracker(performance.now());
        let lastObj = -Infinity;
        let phones: Phone[] = [];
        let hist: PhoneSample[] = [];
        let objMs = 0;
        let fps = 0;
        let lastT = performance.now();

        const tick = () => {
          raf = requestAnimationFrame(tick);
          if (!face || video.readyState < 2) return;
          const now = performance.now();
          const c = cfgRef.current;
          const W = video.videoWidth;
          const H = video.videoHeight;

          const fr = face.detectForVideo(video, now);
          const lm = fr.faceLandmarks[0];
          let faceBox: Box | null = null;
          if (lm) {
            const xs = lm.map((p) => p.x);
            const ys = lm.map((p) => p.y);
            const [x0, y0] = [Math.min(...xs), Math.min(...ys)];
            faceBox = { x: x0, y: y0, w: Math.max(...xs) - x0, h: Math.max(...ys) - y0 };
          }

          const obj = objRef.current;
          if (obj && now - lastObj >= 1000 / c.objectFps) {
            lastObj = now;
            const t0 = performance.now();
            phones = obj.detectForVideo(video, now).detections.map((d) => ({
              score: d.categories[0]?.score ?? 0,
              box: {
                x: d.boundingBox!.originX / W,
                y: d.boundingBox!.originY / H,
                w: d.boundingBox!.width / W,
                h: d.boundingBox!.height / H,
              },
            }));
            objMs = performance.now() - t0;
            hist.push({ t: now, ...phoneSample(phones, faceBox, c) });
          }
          hist = hist.filter((s) => now - s.t <= c.phoneWindowSec * 1000);
          const ratios = phoneRatios(hist, now, c);

          const mat = fr.facialTransformationMatrixes?.[0];
          const rawPose = mat ? headPose(mat.data) : { yaw: 0, pitch: 0 };
          if (mat) lastRawPose.current = rawPose;
          const bs = fr.faceBlendshapes?.[0]?.categories ?? [];
          const blend = (name: string) => bs.find((b) => b.categoryName === name)?.score ?? 0;
          const frame: Frame = {
            face: !!lm,
            yaw: rawPose.yaw - neutral.current.yaw,
            pitch: (rawPose.pitch - neutral.current.pitch) * (c.invertPitch ? -1 : 1),
            eyeDown: (blend("eyeLookDownLeft") + blend("eyeLookDownRight")) / 2,
            phoneSeen: ratios.seen > c.phoneSeenRatio,
            phoneHeld: ratios.held > c.phoneSeenRatio,
          };

          const raw = rawState(frame, c);
          const res = step(tracker, raw, now, c);
          tracker = res.tracker;
          const ev = res.event;
          if (ev) setEvents((e) => [{ ...ev, at: performance.timeOrigin + ev.at }, ...e]);

          fps = fps * 0.9 + (1000 / Math.max(1, now - lastT)) * 0.1;
          lastT = now;
          setDbg({
            frame,
            rawPose,
            phones,
            ratios,
            objMs,
            lookingDown: lookingDown(frame, c),
            phoneInUse: phoneInUse(frame, c),
            fps,
            raw,
            state: tracker.state,
          });

          // Overlay is drawn in raw video coords; CSS mirrors canvas and video together.
          const canvas = canvasRef.current!;
          canvas.width = W;
          canvas.height = H;
          const ctx = canvas.getContext("2d")!;
          ctx.setLineDash([6, 6]);
          ctx.strokeStyle = "rgba(255,255,255,0.5)";
          ctx.beginPath();
          ctx.moveTo(0, c.phoneUpperFrac * H);
          ctx.lineTo(W, c.phoneUpperFrac * H);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.lineWidth = 3;
          ctx.font = "16px monospace";
          for (const p of phones) {
            const ok = p.score >= c.phoneMinScore;
            const [x, y, w, h] = [p.box.x * W, p.box.y * H, p.box.w * W, p.box.h * H];
            ctx.strokeStyle = ctx.fillStyle = ok ? "#f43f5e" : "#a1a1aa";
            ctx.strokeRect(x, y, w, h);
            ctx.save();
            ctx.scale(-1, 1); // un-mirror the label text
            ctx.fillText(`phone ${p.score.toFixed(2)}`, -(x + w), y - 6);
            ctx.restore();
          }
        };
        tick();
      } catch (e) {
        setStatus(`Error: ${e instanceof Error ? e.message : String(e)}`);
      }
    })();

    return () => {
      cancelled = true;
      stopAll();
    };
  }, []);

  const set = <K extends keyof Config>(k: K, v: Config[K]) => setCfg((c) => ({ ...c, [k]: v }));
  const f = dbg?.frame;
  const top = dbg?.phones.toSorted((a, b) => b.score - a.score)[0];

  return (
    <main className="flex flex-wrap gap-4 p-4 font-mono text-sm">
      <div className="relative w-[640px] max-w-full self-start">
        <video ref={videoRef} playsInline muted className="w-full -scale-x-100" />
        <canvas ref={canvasRef} className="absolute inset-0 h-full w-full -scale-x-100" />
        {status && <div className="absolute inset-0 grid place-items-center bg-black/70 text-white">{status}</div>}
      </div>

      <aside className="flex w-[420px] flex-col gap-3">
        <section>
          <div className="text-2xl font-bold">{dbg?.state ?? "—"}</div>
          <div>raw: {dbg?.raw ?? "—"}</div>
          <div>
            fps: {dbg?.fps.toFixed(1) ?? "—"} · object model:{" "}
            {objStatus.model === cfg.objectModel ? objStatus.text : `loading ${cfg.objectModel}…`} ({dbg?.objMs.toFixed(0) ?? "—"} ms/run)
          </div>
          <div>face: {f?.face ? "yes" : "no"}</div>
          <div>
            yaw: {f?.yaw.toFixed(1)}° pitch: {f?.pitch.toFixed(1)}° (raw {dbg?.rawPose.yaw.toFixed(1)}° /{" "}
            {dbg?.rawPose.pitch.toFixed(1)}°)
          </div>
          <div>
            eyeDown: {f?.eyeDown.toFixed(2)} · looking down: {dbg?.lookingDown ? "yes" : "no"}
          </div>
          <div>
            phone (this frame): {top && top.score >= cfg.phoneMinScore ? "yes" : "no"}
            {top &&
              ` ${top.score.toFixed(2)} @ cx ${(top.box.x + top.box.w / 2).toFixed(2)} cy ${(top.box.y + top.box.h / 2).toFixed(2)} w ${top.box.w.toFixed(2)} h ${top.box.h.toFixed(2)}`}
          </div>
          <div>
            phone ratio {cfg.phoneWindowSec}s: seen {dbg?.ratios.seen.toFixed(2)} → {f?.phoneSeen ? "yes" : "no"} ·
            held {dbg?.ratios.held.toFixed(2)} → {f?.phoneHeld ? "yes" : "no"}
          </div>
          <div>phone in use (rule {cfg.phoneRule}): {dbg?.phoneInUse ? "yes" : "no"}</div>
        </section>

        <section className="flex flex-col gap-1">
          <button
            className="border px-2 py-1"
            onClick={() => (neutral.current = { ...lastRawPose.current })}
            title="Look at your screen normally, then click: current pose becomes 0°/0°"
          >
            Calibrate neutral pose
          </button>
          <label>
            <input type="checkbox" checked={cfg.demoMode} onChange={(e) => set("demoMode", e.target.checked)} /> Demo
            mode (grace × {cfg.demoScale})
          </label>
          <label>
            <input type="checkbox" checked={cfg.invertPitch} onChange={(e) => set("invertPitch", e.target.checked)} />{" "}
            Invert pitch
          </label>
          <label>
            object model{" "}
            <select
              className="border"
              value={cfg.objectModel}
              onChange={(e) => set("objectModel", e.target.value as Config["objectModel"])}
            >
              <option value="lite2">efficientdet_lite2 (accurate)</option>
              <option value="lite0">efficientdet_lite0 (fast)</option>
            </select>
          </label>
          <label>
            phone rule{" "}
            <select
              className="border"
              value={cfg.phoneRule}
              onChange={(e) => set("phoneRule", e.target.value as Config["phoneRule"])}
            >
              <option value="inUse">in use (held up/near face, or seen + looking down)</option>
              <option value="any">any visible phone</option>
            </select>
          </label>
          {SLIDERS.map(([k, min, max, stepSize]) => (
            <label key={k} className="flex items-center gap-2">
              <span className="w-40">{k}</span>
              <input
                type="range"
                min={min}
                max={max}
                step={stepSize}
                value={cfg[k] as number}
                onChange={(e) => set(k, Number(e.target.value) as never)}
              />
              <span>{cfg[k] as number}</span>
            </label>
          ))}
          <button className="border px-2 py-1" onClick={() => setCfg(DEFAULT_CONFIG)}>
            Reset config
          </button>
        </section>

        <section>
          <div className="font-bold">Events ({events.length})</div>
          <ol className="max-h-64 overflow-auto">
            {events.map((e, i) => (
              <li key={i}>
                {new Date(e.at).toLocaleTimeString()} {e.from} → {e.to}
              </li>
            ))}
          </ol>
        </section>
      </aside>
    </main>
  );
}
