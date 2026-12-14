/* ══════════════════════════════════════════════════════════════════════
   SafeSite AI — application runtime
   Client-side PPE compliance screening via ONNX Runtime Web.
   ══════════════════════════════════════════════════════════════════════ */
"use strict";

var CONFIG = Object.freeze({
  modelUrl: "models/best.onnx",
  inputSize: 640,
  iouThreshold: 0.45,
  mergeWindowS: 2.0,
  defaultConf: 0.25,
  defaultStride: 5,
  classNames: [
    "helmet", "gloves", "vest", "boots", "goggles", "Person",
    "no_helmet", "no_goggle", "no_gloves", "no_boots", "forklift", "no_vest"
  ],
  violationClasses: ["no_helmet", "no_goggle", "no_gloves", "no_boots", "no_vest"],
  compliantClasses: ["helmet", "goggles", "gloves", "boots", "vest"],
  personClass: "Person",
  contextClass: "forklift",
  classThresholds: {
    "no_boots": 0.15, "no_vest": 0.20, "no_helmet": 0.25, "no_gloves": 0.25, "no_goggle": 0.40
  },
  advisoryClasses: ["no_goggle"],
  colors: { violation: "#d0021b", compliance: "#2e7d32", person: "#8a94a6", context: "#6c7380" }
});

function isViolation(cls) { return CONFIG.violationClasses.indexOf(cls) !== -1; }
function isAdvisory(cls) { return CONFIG.advisoryClasses.indexOf(cls) !== -1; }

var State = (function () {
  var listeners = [];
  var s = {
    engine: "idle", engineMessage: "Engine idle", source: null, incidents: [],
    metrics: { workers: 0, violations: 0, processingMs: 0, frames: 0, inferenceTotalMs: 0, perFrameMs: 0 },
    config: { conf: CONFIG.defaultConf, stride: CONFIG.defaultStride }
  };
  function notify() { for (var i = 0; i < listeners.length; i++) listeners[i](s); }
  return {
    get: function () { return s; },
    subscribe: function (fn) { listeners.push(fn); },
    setEngine: function (engine, msg) { s.engine = engine; s.engineMessage = msg; notify(); },
    setSource: function (src) { s.source = src; notify(); },
    setIncidents: function (inc) { s.incidents = inc; notify(); },
    setMetrics: function (patch) { for (var k in patch) if (patch.hasOwnProperty(k)) s.metrics[k] = patch[k]; notify(); },
    setConfig: function (patch) { for (var k in patch) if (patch.hasOwnProperty(k)) s.config[k] = patch[k]; notify(); },
    resetRun: function () { s.incidents = []; s.metrics = { workers: 0, violations: 0, processingMs: 0, frames: 0, inferenceTotalMs: 0, perFrameMs: 0 }; notify(); }
  };
})();

var Rules = (function () {
  function findViolations(items, timestampS) {
    var out = [];
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (!isViolation(it.class)) continue;
      var override = CONFIG.classThresholds[it.class];
      if (override !== undefined && it.confidence < override) continue;
      out.push({ time_s: Math.round(timestampS * 10) / 10, type: it.class, confidence: it.confidence, advisory: isAdvisory(it.class) });
    }
    return out;
  }
  function groupIncidents(raw) {
    if (!raw.length) return [];
    var byType = {};
    for (var i = 0; i < raw.length; i++) {
      var ev = raw[i];
      if (!byType[ev.type]) byType[ev.type] = [];
      byType[ev.type].push(ev);
    }
    var incidents = [];
    for (var type in byType) {
      if (!byType.hasOwnProperty(type)) continue;
      var events = byType[type];
      events.sort(function (a, b) { return a.time_s - b.time_s; });
      var cur = null;
      for (var j = 0; j < events.length; j++) {
        var e = events[j];
        if (cur === null) cur = { time_s: e.time_s, type: type, confidence: e.confidence, advisory: e.advisory };
        else if (e.time_s - cur.time_s <= CONFIG.mergeWindowS) { if (e.confidence > cur.confidence) cur.confidence = e.confidence; }
        else { incidents.push(cur); cur = { time_s: e.time_s, type: type, confidence: e.confidence, advisory: e.advisory }; }
      }
      if (cur) incidents.push(cur);
    }
    incidents.sort(function (a, b) { return a.time_s - b.time_s || a.type.localeCompare(b.type); });
    for (var k = 0; k < incidents.length; k++) incidents[k].reviewed = false;
    return incidents;
  }
  return { findViolations: findViolations, groupIncidents: groupIncidents };
})();

var Report = (function () {
  function esc(v) { var str = String(v); return /[",\n]/.test(str) ? '"' + str.replace(/"/g, '""') + '"' : str; }
  function buildCsv(incidents, src, conf, stride) {
    var L = [];
    L.push("# SafeSite AI — Incident Report"); L.push("# Generated: " + new Date().toISOString()); L.push("# Source: " + src.name + " (" + src.kind + ")"); L.push("# Dimensions: " + src.width + "x" + src.height); L.push("# Confidence threshold: " + conf); L.push("# Frame stride: every " + stride + " frame(s)"); L.push("# Merge window: " + CONFIG.mergeWindowS + " s"); L.push("# Total incidents: " + incidents.length); L.push("# Notice: advisory output — requires human verification"); L.push("");
    L.push("time_s,violation,confidence,review_status,advisory");
    for (var i = 0; i < incidents.length; i++) {
      var inc = incidents[i];
      L.push([inc.time_s.toFixed(1), esc(inc.type), inc.confidence.toFixed(2), inc.reviewed ? "confirmed" : "pending", inc.advisory ? "yes" : "no"].join(","));
    }
    return L.join("\n");
  }
  function download(filename, text) {
    var blob = new Blob([text], { type: "text/csv;charset=utf-8" }); var url = URL.createObjectURL(blob); var a = document.createElement("a"); a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove(); setTimeout(function () { URL.revokeObjectURL(url); }, 0);
  }
  return { buildCsv: buildCsv, download: download };
})();

var Detector = (function () {
  var session = null; var loading = null;
  function init(maxAttempts) {
    if (session) return Promise.resolve(session);
    if (loading) return loading;
    maxAttempts = maxAttempts || 2;
    loading = (function () {
      var attempt = 0;
      function tryLoad() {
        attempt++; State.setEngine("loading", "Loading model (attempt " + attempt + ")");
        if (typeof ort === "undefined") return Promise.reject(new Error("ONNX Runtime not loaded"));
        ort.env.wasm.wasmPaths = "/vendor/"; ort.env.wasm.numThreads = 1;
        return ort.InferenceSession.create(CONFIG.modelUrl, { executionProviders: ["wasm"], graphOptimizationLevel: "all" }).then(function (sess) {
          session = sess; var size = CONFIG.inputSize * CONFIG.inputSize * 3; var warm = new Float32Array(size);
          return session.run({ images: new ort.Tensor("float32", warm, [1, 3, CONFIG.inputSize, CONFIG.inputSize]) }).then(function () { State.setEngine("ready", "Engine ready"); return session; });
        }).catch(function (err) {
          console.error("Model load attempt " + attempt + " failed:", err);
          if (attempt >= maxAttempts) { State.setEngine("error", "Model load failed"); throw new Error("Could not load model."); }
          return new Promise(function (res) { setTimeout(res, 400 * attempt); }).then(tryLoad);
        });
      }
      return tryLoad();
    })();
    return loading;
  }
  function preprocess(srcCanvas) {
    var size = CONFIG.inputSize, sw = srcCanvas.width, sh = srcCanvas.height;
    var scale = Math.min(size / sw, size / sh), nw = Math.round(sw * scale), nh = Math.round(sh * scale);
    var padX = Math.floor((size - nw) / 2), padY = Math.floor((size - nh) / 2);
    var tmp = document.createElement("canvas"); tmp.width = size; tmp.height = size;
    var ctx = tmp.getContext("2d", { willReadFrequently: true }); ctx.fillStyle = "#727272"; ctx.fillRect(0, 0, size, size);
    ctx.drawImage(srcCanvas, 0, 0, sw, sh, padX, padY, nw, nh);
    var img = ctx.getImageData(0, 0, size, size).data, plane = size * size, out = new Float32Array(3 * plane);
    for (var i = 0; i < plane; i++) { out[i] = img[i * 4] / 255; out[i + plane] = img[i * 4 + 1] / 255; out[i + plane * 2] = img[i * 4 + 2] / 255; }
    return { data: out, scale: scale, padX: padX, padY: padY };
  }
  function iou(a, b) {
    var x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]), x2 = Math.min(a[2], b[2]), y2 = Math.min(a[3], b[3]);
    var inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1), aA = (a[2] - a[0]) * (a[3] - a[1]), aB = (b[2] - b[0]) * (b[3] - b[1]);
    return inter / (aA + aB - inter + 1e-6);
  }
  function nms(items, thresh) {
    var byClass = {}; for (var i = 0; i < items.length; i++) { var it = items[i]; if (!byClass[it.class]) byClass[it.class] = []; byClass[it.class].push(it); }
    var kept = [];
    for (var cls in byClass) {
      if (!byClass.hasOwnProperty(cls)) continue; var grp = byClass[cls].sort(function (a, b) { return b.confidence - a.confidence; });
      while (grp.length) { var head = grp.shift(); kept.push(head); for (var j = grp.length - 1; j >= 0; j--) { if (iou(head.box, grp[j].box) > thresh) grp.splice(j, 1); } }
    }
    return kept;
  }
  function postprocess(output, conf, scale, padX, padY, srcW, srcH) {
    var dims = output.dims, rows = dims[1], cols = dims[2], data = output.data, numClasses = rows - 4, items = [];
    for (var b = 0; b < cols; b++) {
      var best = 0, bc = -1;
      for (var c = 0; c < numClasses; c++) { var sc = data[(4 + c) * cols + b]; if (sc > best) { best = sc; bc = c; } }
      if (best < conf || bc < 0) continue;
      var cx = data[0 * cols + b], cy = data[1 * cols + b], w = data[2 * cols + b], h = data[3 * cols + b];
      var x1 = (cx - w / 2 - padX) / scale, y1 = (cy - h / 2 - padY) / scale, x2 = (cx + w / 2 - padX) / scale, y2 = (cy + h / 2 - padY) / scale;
      items.push({ class: CONFIG.classNames[bc] || "unknown", confidence: best, box: [Math.max(0, Math.min(srcW, x1)), Math.max(0, Math.min(srcH, y1)), Math.max(0, Math.min(srcW, x2)), Math.max(0, Math.min(srcH, y2))] });
    }
    return nms(items, CONFIG.iouThreshold);
  }
  function annotate(srcCanvas, items) {
    var out = document.createElement("canvas"); out.width = srcCanvas.width; out.height = srcCanvas.height;
    var ctx = out.getContext("2d"); ctx.drawImage(srcCanvas, 0, 0);
    for (var i = 0; i < items.length; i++) {
      var it = items[i], x1 = it.box[0], y1 = it.box[1], x2 = it.box[2], y2 = it.box[3];
      var isV = isViolation(it.class), isP = it.class === CONFIG.personClass, isC = it.class === CONFIG.contextClass;
      var color = isV ? CONFIG.colors.violation : isP ? CONFIG.colors.person : isC ? CONFIG.colors.context : CONFIG.colors.compliance;
      ctx.strokeStyle = color; ctx.lineWidth = isV ? 2.5 : 1.5; ctx.strokeRect(x1, y1, x2 - x1, y2 - y1);
      var label = it.class + " " + it.confidence.toFixed(2); ctx.font = "12px 'IBM Plex Mono', monospace";
      var tw = ctx.measureText(label).width, ly = Math.max(y1 - 4, 16);
      ctx.fillStyle = color; ctx.fillRect(x1, ly - 15, tw + 6, 16); ctx.fillStyle = "#ffffff"; ctx.fillText(label, x1 + 3, ly - 3);
    }
    return out;
  }
  function detect(srcCanvas, conf) {
    return init().then(function () {
      var pre = preprocess(srcCanvas); var t0 = performance.now();
      var input = new ort.Tensor("float32", pre.data, [1, 3, CONFIG.inputSize, CONFIG.inputSize]);
      return session.run({ images: input }).then(function (res) {
        var inferMs = performance.now() - t0; var output = res[session.outputNames[0]];
        var items = postprocess(output, conf, pre.scale, pre.padX, pre.padY, srcCanvas.width, srcCanvas.height);
        var annotatedCanvas = annotate(srcCanvas, items);
        return { items: items, annotatedCanvas: annotatedCanvas, inferMs: inferMs };
      });
    });
  }
  return { init: init, detect: detect };
})();

(function () {
  function $(id) { return document.getElementById(id); }
  var els = {
    status: $("status-engine"), statusLabel: document.querySelector("#status-engine .status__label"),
    confSlider: $("conf-slider"), confValue: $("conf-value"), skipSelect: $("skip-select"), skipValue: $("skip-value"),
    dropzone: $("dropzone"), browseBtn: $("browse-btn"), fileInput: $("file-input"), uploadPanel: $("upload-panel"),
    metrics: $("metrics"), results: $("results"), diagnostics: $("diagnostics"), canvas: $("canvas"), video: $("video-el"),
    mWorkers: $("m-workers"), mViolations: $("m-violations"), mTime: $("m-time"), mFrames: $("m-frames"),
    sourceMeta: $("source-meta"), progress: $("progress"), progressFill: $("progress-fill"), progressText: $("progress-text"),
    tbody: $("incident-body"), exportBtn: $("export-btn"), dSource: $("d-source"), dDims: $("d-dims"),
    dThreshold: $("d-threshold"), dStride: $("d-stride"), dInfer: $("d-infer"), dPerframe: $("d-perframe")
  };

  State.subscribe(function (s) {
    els.status.dataset.state = s.engine;
    els.statusLabel.textContent = s.engineMessage;
  });

  els.confSlider.addEventListener("input", function (e) { var v = parseFloat(e.target.value); els.confValue.textContent = v.toFixed(2); State.setConfig({ conf: v }); });
  els.skipSelect.addEventListener("change", function (e) { var v = parseInt(e.target.value, 10); els.skipValue.textContent = v === 1 ? "every frame" : "every " + v + "th"; State.setConfig({ stride: v }); });

  els.browseBtn.addEventListener("click", function (e) { e.stopPropagation(); els.fileInput.click(); });
  els.dropzone.addEventListener("click", function (e) { if (e.target === els.browseBtn) return; els.fileInput.click(); });
  els.dropzone.addEventListener("keydown", function (e) { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); els.fileInput.click(); } });
  ["dragenter", "dragover"].forEach(function (ev) { els.dropzone.addEventListener(ev, function (e) { e.preventDefault(); els.dropzone.classList.add("is-over"); }); });
  ["dragleave", "drop"].forEach(function (ev) { els.dropzone.addEventListener(ev, function (e) { e.preventDefault(); els.dropzone.classList.remove("is-over"); }); });
  els.dropzone.addEventListener("drop", function (e) { var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]; if (f) handleFile(f); });
  els.fileInput.addEventListener("change", function (e) { var f = e.target.files && e.target.files[0]; if (f) handleFile(f); });

  function handleFile(file) {
    var isVideo = file.type.indexOf("video/") === 0;
    var isImage = file.type.indexOf("image/") === 0;
    if (!isVideo && !isImage) { State.setEngine("error", "Unsupported file type"); return; }

    State.resetRun(); els.results.hidden = true; els.metrics.hidden = true; els.diagnostics.hidden = true; els.exportBtn.disabled = true;
    els.tbody.innerHTML = '<tr class="table__empty"><td colspan="4">No incidents flagged.</td></tr>';
    State.setEngine("working", isVideo ? "Scanning video" : "Analysing image");

    (isImage ? runImage(file) : runVideo(file)).then(function () { State.setEngine("ready", "Analysis complete"); })
      .catch(function (err) { console.error(err); State.setEngine("error", err.message || "Analysis failed"); });
  }

  function runImage(file) {
    return createImageBitmap(file).then(function (bitmap) {
      var src = document.createElement("canvas"); src.width = bitmap.width; src.height = bitmap.height;
      src.getContext("2d").drawImage(bitmap, 0, 0);
      var t0 = performance.now();
      return Detector.detect(src, State.get().config.conf).then(function (res) {
        var totalMs = performance.now() - t0;
        drawToMain(res.annotatedCanvas);
        var raw = Rules.findViolations(res.items, 0); var incidents = Rules.groupIncidents(raw);
        State.setSource({ name: file.name, kind: "image", width: bitmap.width, height: bitmap.height });
        State.setIncidents(incidents);
        var workerCount = 0; for (var i = 0; i < res.items.length; i++) { if (res.items[i].class === CONFIG.personClass) workerCount++; }
        State.setMetrics({ workers: workerCount, violations: incidents.length, processingMs: totalMs, frames: 1, inferenceTotalMs: res.inferMs, perFrameMs: res.inferMs });
        renderRun();
      });
    });
  }

  function runVideo(file) {
    var url = URL.createObjectURL(file); var video = els.video; video.src = url;
    return new Promise(function (resolve, reject) { video.onloadedmetadata = resolve; video.onerror = function () { reject(new Error("Video could not be loaded")); }; })
    .then(function () {
      var fps = 25, stride = State.get().config.stride, conf = State.get().config.conf, durationS = video.duration || 0;
      els.progress.hidden = false; els.progressFill.style.width = "0%"; els.progressText.textContent = "Scanning frames…";
      var raw = [], workerTotal = 0, inferTotal = 0, frameCount = 0;
      var src = document.createElement("canvas"); 
      // Downscale to max 720p for stable browser inference and drawing
      var scaleDown = Math.min(1, 1280 / video.videoWidth);
      src.width = Math.round(video.videoWidth * scaleDown); 
      src.height = Math.round(video.videoHeight * scaleDown);
      var ctx = src.getContext("2d", { willReadFrequently: true });
      
      function seekTo(t) { return new Promise(function (res) { var h = function () { video.removeEventListener("seeked", h); res(); }; video.addEventListener("seeked", h); video.currentTime = Math.min(t, Math.max(0, durationS - 0.05)); }); }
      
      var totalFrames = Math.max(1, Math.round(durationS * fps)); var fi = 0;
      
      function step() {
        if (fi >= totalFrames) return Promise.resolve();
        var t = fi / fps;
        return seekTo(t).then(function () { ctx.drawImage(video, 0, 0, src.width, src.height); return Detector.detect(src, conf); })
        .then(function (res) {
          inferTotal += res.inferMs;
          for (var i = 0; i < res.items.length; i++) { if (res.items[i].class === CONFIG.personClass) workerTotal++; }
          raw = raw.concat(Rules.findViolations(res.items, t)); frameCount++;
          if (frameCount % 5 === 0) {
            var pct = Math.min(100, (fi / totalFrames) * 100); els.progressFill.style.width = pct.toFixed(1) + "%";
            els.progressText.textContent = "Frame " + fi + " / " + totalFrames + " · " + t.toFixed(1) + " s";
            return new Promise(function (r) { setTimeout(r, 0); }).then(function () { fi += stride; return step(); });
          }
          fi += stride; return step();
        });
      }
      
      return step().then(function () {
        var incidents = Rules.groupIncidents(raw);
        els.progressFill.style.width = "100%"; els.progressText.textContent = "Complete · " + frameCount + " frames scanned";
        State.setSource({ name: file.name, kind: "video", width: src.width, height: src.height, durationS: durationS });
        State.setIncidents(incidents);
        State.setMetrics({ workers: workerTotal, violations: incidents.length, processingMs: inferTotal, frames: frameCount, inferenceTotalMs: inferTotal, perFrameMs: inferTotal / Math.max(1, frameCount) });
        
        renderRun();
        
        // Setup canvas dimensions to match the downscaled video
        els.canvas.width = src.width; 
        els.canvas.height = src.height;
        video.muted = true;
        video.loop = true;
        
        var isProcessing = false;
        function drawLoop() {
            if (video.paused || video.ended) return;
            var mainCtx = els.canvas.getContext("2d");
            if (!isProcessing) {
                isProcessing = true;
                ctx.drawImage(video, 0, 0, src.width, src.height);
                Detector.detect(src, conf).then(function(res) {
                    mainCtx.drawImage(res.annotatedCanvas, 0, 0);
                    isProcessing = false;
                    requestAnimationFrame(drawLoop);
                }).catch(function() { isProcessing = false; requestAnimationFrame(drawLoop); });
            } else {
                requestAnimationFrame(drawLoop);
            }
        }
        
        video.play();
        drawLoop();
        URL.revokeObjectURL(url);
      });
    });
  }

  function drawToMain(src) { els.canvas.width = src.width; els.canvas.height = src.height; els.canvas.getContext("2d").drawImage(src, 0, 0); }

  function renderRun() {
    var s = State.get(); els.uploadPanel.hidden = true; els.metrics.hidden = false; els.results.hidden = false; els.diagnostics.hidden = false;
    els.mWorkers.textContent = s.metrics.workers; els.mViolations.textContent = s.metrics.violations; els.mTime.textContent = formatMs(s.metrics.processingMs); els.mFrames.textContent = s.metrics.frames;
    if (s.source.kind === "video") { els.sourceMeta.textContent = s.source.name + " · " + s.source.durationS.toFixed(1) + " s"; } else { els.sourceMeta.textContent = s.source.name; }
    renderIncidents(s.incidents);
    els.dSource.textContent = s.source.name + " (" + s.source.kind + ")"; els.dDims.textContent = s.source.width + " × " + s.source.height;
    els.dThreshold.textContent = s.config.conf.toFixed(2); els.dStride.textContent = "every " + s.config.stride + " frame(s)";
    els.dInfer.textContent = formatMs(s.metrics.inferenceTotalMs); els.dPerframe.textContent = formatMs(s.metrics.perFrameMs); els.exportBtn.disabled = s.incidents.length === 0;
  }

  function renderIncidents(incidents) {
    var tb = els.tbody; tb.innerHTML = "";
    if (!incidents.length) { tb.innerHTML = '<tr class="table__empty"><td colspan="4">No incidents flagged.</td></tr>'; return; }
    for (var i = 0; i < incidents.length; i++) {
      var inc = incidents[i]; var tr = document.createElement("tr"); var label = inc.type;
      if (inc.advisory) label += ' <em style="color:var(--text-m);font-style:normal">(advisory)</em>';
      tr.innerHTML = '<td>' + inc.time_s.toFixed(1) + '</td>' + '<td class="col-violation">' + label + '</td>' + '<td>' + inc.confidence.toFixed(2) + '</td>' + '<td><input type="checkbox" data-idx="' + i + '"' + (inc.reviewed ? " checked" : "") + ' aria-label="Confirm"></td>';
      tb.appendChild(tr);
      
      // Click row to jump video to timestamp and pause
      tr.style.cursor = "pointer";
      tr.addEventListener("click", function(e) {
          if (e.target.tagName !== "INPUT" && els.video.src) {
              els.video.currentTime = inc.time_s;
              els.video.pause();
              var srcW = els.canvas.width, srcH = els.canvas.height;
              var tempCanvas = document.createElement("canvas");
              tempCanvas.width = srcW; tempCanvas.height = srcH;
              tempCanvas.getContext("2d").drawImage(els.video, 0, 0, srcW, srcH);
              Detector.detect(tempCanvas, State.get().config.conf).then(function(res) {
                  els.canvas.getContext("2d").drawImage(res.annotatedCanvas, 0, 0);
              });
          }
      });
    }
    var boxes = tb.querySelectorAll("input[type=checkbox]");
    for (var j = 0; j < boxes.length; j++) {
      boxes[j].addEventListener("change", function (e) {
        var idx = parseInt(e.target.getAttribute("data-idx"), 10); var list = State.get().incidents.slice();
        list[idx] = Object.assign({}, list[idx], { reviewed: e.target.checked }); State.setIncidents(list);
      });
    }
  }

  function formatMs(ms) { if (!ms || !isFinite(ms)) return "—"; if (ms < 1000) return ms.toFixed(0) + " ms"; return (ms / 1000).toFixed(2) + " s"; }
  
  els.exportBtn.addEventListener("click", function () {
    var s = State.get(); if (!s.incidents.length || !s.source) return;
    var csv = Report.buildCsv(s.incidents, s.source, s.config.conf, s.config.stride);
    var base = s.source.name.replace(/\.[^.]+$/, ""); Report.download("safesite-" + base + ".csv", csv);
  });

  Detector.init().catch(function (err) { console.error("Engine init failed:", err); });
})();