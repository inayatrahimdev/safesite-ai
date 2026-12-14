# SafeSite AI

### A browser-resident PPE compliance screening tool for construction and industrial sites.

**Live Tool:** [safesite-deploy.vercel.app](https://safesite-deploy.vercel.app)

---

## The Gap

It is 6:00 AM on a construction site. A crew is working at height. Most are wearing hard hats and hi-vis vests, but one worker is missing gloves, and another has forgotten their safety goggles. 

The site supervisor cannot watch every worker at every moment. Reviewing recorded CCTV or hundreds of phone inspection photos is slow, inconsistent, and rarely audited with precise timestamps. Missing PPE is often noticed late, or not at all.

## The Tool

SafeSite AI is a computer vision application that screens recorded images and videos for missing Personal Protective Equipment (PPE). 

Instead of uploading footage to a cloud server, the AI model runs **entirely inside the visitor's web browser**. You drop in a photo or a recorded video clip, and the tool returns:
- An annotated view with bounding boxes on workers, compliant PPE, and violations.
- An incident register — one row per detected violation, timestamped, with a confidence score.
- A CSV export with source metadata, the exact threshold used, and a per-row review status.

The output is **decision support**. Every flagged incident requires human confirmation. A missed detection does not confirm PPE is present. The tool does not replace site safety procedures.

---

## Why It Is Not Another Cloud AI Product

| Cloud AI tool | SafeSite AI |
| :--- | :--- |
| Uploads site footage to a vendor's server | Processes it in the visitor's browser — **nothing leaves the machine** |
| Costs money every time a supervisor clicks "Run" | Costs **£0** to serve. The inference runs on the user's CPU. |
| Fails when the vendor's API changes or goes down | A static file. It works offline. It cannot be shut down by a vendor. |
| Requires a data-handling agreement to review footage | No agreement needed — the footage never moves |

This architecture means a safety officer can use the tool on sensitive site footage without a privacy review, a data-handling contract, or a server bill.

---

## Model Performance

The model is a **YOLO11n** architecture fine-tuned for 100 epochs on the Ultralytics Construction-PPE dataset (v2026). It was trained locally in 25 minutes on an RTX 3080 Laptop GPU. 

Final validation on the held-out 200-image split:

| Metric | Value |
| :--- | :--- |
| **mAP50** | **0.778** |
| **mAP50-95** | **0.549** |
| **Precision** | 0.851 |
| **Recall** | 0.721 |
| **Model size** | 10.6 MB (ONNX, `opset=12`, simplified) |
| **Inference** | ~308 ms per frame in-browser, on CPU |

**The honest breakdown:**
The model is excellent at detecting PPE that is *present* — 0.94 mAP50 on vests, 0.95 on goggles, 0.93 on person detection. It is weaker at detecting PPE that is *absent* — 0.50 mAP50 on `no_goggle`. 

To handle this, `no_goggle` is deployed with a higher confidence threshold (0.40) and is marked `(advisory)` in the interface. It only fires when the model is unusually certain. The other violation classes use thresholds between 0.15 and 0.25, calibrated against the per-class metrics, not guessed.

---

## What It Detects

Twelve classes, mapped from the dataset:

| Class | Type |
| :--- | :--- |
| `helmet`, `vest`, `goggles`, `gloves`, `boots` | Compliant PPE (Green boxes) |
| `Person` | Worker (Grey boxes) |
| `forklift` | Context object (Grey boxes, not flagged as a violation) |
| `no_helmet`, `no_vest`, `no_goggle`, `no_gloves`, `no_boots` | Violation classes (Red boxes) |

A violation is flagged **only** when the model predicts one of the five explicit `no_*` classes. Absence of a positive detection is never treated as a violation.

---

## What It Does Not Do

This section exists because the professional answer is more useful than the aspirational one.

- **It does not process live camera streams.** Recorded footage only. Real-time monitoring is a different product with a different cost structure.
- **It does not identify workers.** No face recognition, no tracking by identity, no automated penalties. Out of scope by design.
- **It does not replace a safety officer.** Every flagged incident requires human confirmation in the UI before it is exported as "confirmed."
- **It does not cover every workplace.** The model was trained on construction and warehouse scenes. Food processing, chemical plants, mining, or night-time footage are not in the training data. Do not deploy it there without retraining.

---

## Architecture

```text
┌──────────────┐    ┌──────────────┐    ┌──────────────┐    ┌──────────────┐
│ Upload       │───▶│ Read frame   │───▶│ YOLO11n      │───▶│ Rule engine  │
│ image/video  │    │ (Canvas API) │    │ (ONNX/WASM)  │    │ + merge      │
└──────────────┘    └──────────────┘    └──────────────┘    └──────────────┘
                                                                   │
                                            ┌──────────────────────┘
                                            ▼
                                    ┌──────────────┐
                                    │ Incident     │
                                    │ register     │───▶ CSV export
                                    └──────────────┘
```

Every step runs in the browser. There is no server between the upload and the result. That is not an optimisation — it is the architecture.

---

## Repository Layout

```text
safesite-ai/
├── index.html                     # Application shell
├── style.css                      # Industrial stylesheet — no gradients, no glows
├── app.js                         # Config, state machine, rule engine, UI
├── vercel.json                    # COOP/COEP headers for WASM threading
├── models/
│   └── best.onnx                  # Fine-tuned YOLO11n (10.6 MB)
└── vendor/
    ├── ort.min.js                 # ONNX Runtime Web loader
    ├── ort-wasm-simd-threaded.mjs # Module loader
    └── ort-wasm-simd-threaded.wasm # Inference engine (11 MB)
```

---

## Run It Locally

ONNX Runtime Web will not load from `file://`. Serve the folder over HTTP:

```bash
cd safesite-ai
python -m http.server 8000
```

Open `http://localhost:8000`. The status dot in the top-right turns from grey to amber to green over 3–8 seconds as the model and WASM runtime download. After that, drop in an image or clip.

## Deploy It

The project is a static site. No build step.

```bash
npm i -g vercel
vercel login
vercel --prod
```

---

## What Would Make This Production-Grade

A short, honest list — the kind of list that a technical reviewer reads first, because it tells them whether the author knows the difference between a working prototype and a deployed system.

1. **Real-site validation:** The model was trained on stock construction imagery. It needs to be tested on footage from actual client sites, across lighting conditions, camera angles, and weather.
2. **A monitoring loop:** When accuracy on a new site drops below expectation, there needs to be a path to capture the failures, retrain, and redeploy. Right now there isn't one.
3. **Latency benchmarks on real hardware:** ~308 ms per frame was measured on a developer laptop. A mid-range site laptop may be slower.
4. **Model integrity:** The ONNX file is served from a CDN with no signature. A replaced file would be executed silently. A production deployment needs integrity verification.
5. **Multi-user workflows:** Two supervisors reviewing the same register need shared state, not two CSVs on two laptops.

Writing that list took fifteen minutes. It is the most important part of this README.

---

## Built By

Inayat Rahim · M Kamran · Eshal Fatima

Department of Robotics & Artificial Intelligence, SZABIST

*SafeSite AI is a research prototype, not a certified safety product. It was built to answer one question: can a supervisor review a week of footage in fifteen minutes instead of four hours? The answer, so far, is yes — with the caveat that the supervisor still has to make the call.*
```
