/**
 * ============================================================
 * GESTURE SHAPE CONTROLLER — script.js
 * Uses MediaPipe Hands for real-time hand tracking.
 * ============================================================
 *
 * Architecture:
 *   1. CameraManager   — webcam access & MediaPipe integration
 *   2. GestureEngine   — landmark → gesture classification
 *   3. ShapeRenderer   — HTML5 Canvas shape drawing & animation
 *   4. UIController    — DOM readout updates, FPS, toggles
 *   5. App             — wires everything together
 */

'use strict';

/* ============================================================
   1. UTILITY HELPERS
   ============================================================ */

/**
 * Linearly interpolate between a and b by t.
 * Used for smooth shape movement.
 */
function lerp(a, b, t) {
  return a + (b - a) * t;
}

/**
 * Map a value from one range to another.
 */
function mapRange(val, inMin, inMax, outMin, outMax) {
  return outMin + ((val - inMin) / (inMax - inMin)) * (outMax - outMin);
}

/** Clamp a value between min and max. */
function clamp(val, min, max) {
  return Math.min(Math.max(val, min), max);
}


/* ============================================================
   2. GESTURE ENGINE
   ============================================================
   Classifies hand poses from MediaPipe landmark arrays.
   Landmarks: https://mediapipe.dev/solutions/hands
   21 points (0-20). Key ones:
     0 = wrist
     4 = thumb tip,  3 = thumb IP,  2 = thumb MCP
     8 = index tip,  6 = index MCP
    12 = middle tip, 10 = middle MCP
    16 = ring tip,   14 = ring MCP
    20 = pinky tip,  18 = pinky MCP
   ============================================================ */

const GESTURES = {
  NONE:       'NONE',
  ONE_FINGER: 'ONE_FINGER',   // index only extended
  TWO_FINGERS:'TWO_FINGERS',  // index + middle extended
  OPEN_PALM:  'OPEN_PALM',    // all 5 fingers extended
  THUMB_UP:   'THUMB_UP',     // thumb up, others curled
  FIST:       'FIST',         // no fingers extended
};

const GestureEngine = (() => {

  /**
   * Determine whether each of the five fingers is extended.
   * @param {Array} lm  - 21 normalised landmarks {x,y,z}
   * @returns {number[]} [thumb, index, middle, ring, pinky]  1=up, 0=down
   */
  function getFingerStates(lm) {
    // For thumb: compare tip.x vs MCP.x (mirror-aware using wrist direction)
    const wristX = lm[0].x;
    const thumbMCP = lm[2].x;
    const thumbTip = lm[4].x;
    // If wrist is to the left of MCP the hand is facing forward,
    // thumb extends in opposite direction. We use a simple heuristic:
    const thumbUp = Math.abs(thumbTip.x - wristX) > Math.abs(thumbMCP - wristX)
      ? 1 : 0; // Not reliable alone; refined below in THUMB_UP check.

    // For fingers: tip.y < PIP.y means extended (y=0 is top)
    const PIP = [6, 10, 14, 18]; // PIP joints for index..pinky
    const TIP = [8, 12, 16, 20];
    const fingers = TIP.map((tip, i) => (lm[tip].y < lm[PIP[i]].y ? 1 : 0));

    return [thumbUp, ...fingers]; // [thumb, index, middle, ring, pinky]
  }

  /**
   * Check if thumb is pointing clearly upward and other fingers are closed.
   */
  function isThumbUp(lm) {
    const thumbTip = lm[4];
    const thumbIP  = lm[3];
    const wrist    = lm[0];

    // Thumb tip must be above wrist by a decent margin
    const thumbRising = wrist.y - thumbTip.y > 0.15;
    // Other fingers must be mostly curled
    const fingerStates = getFingerStates(lm);
    const othersDown = fingerStates.slice(1).reduce((a, b) => a + b, 0) <= 1;

    return thumbRising && othersDown;
  }

  /**
   * Classify gesture from landmark array.
   * Returns { gesture, fingerCount, indexTip }
   */
  function classify(lm) {
    const fs = getFingerStates(lm);
    const fingerCount = fs.slice(1).reduce((a, b) => a + b, 0); // exclude thumb
    const indexTip = lm[8]; // normalised 0-1 coords

    // THUMB UP — checked before general counting
    if (isThumbUp(lm)) {
      return { gesture: GESTURES.THUMB_UP, fingerCount: 0, indexTip };
    }

    switch (fingerCount) {
      case 0: return { gesture: GESTURES.FIST,        fingerCount, indexTip };
      case 1: return { gesture: GESTURES.ONE_FINGER,  fingerCount, indexTip };
      case 2: return { gesture: GESTURES.TWO_FINGERS, fingerCount, indexTip };
      case 5: return { gesture: GESTURES.OPEN_PALM,   fingerCount, indexTip };
      default:
        return { gesture: GESTURES.NONE, fingerCount, indexTip };
    }
  }

  return { classify, GESTURES };
})();


/* ============================================================
   3. SHAPE RENDERER
   ============================================================ */

const ShapeRenderer = (() => {
  /* -- Internal state -- */
  const SHAPES  = ['CIRCLE', 'SQUARE', 'TRIANGLE'];
  let shapeIndex = 0;

  // Target & current positions/sizes (smooth lerp)
  let targetX, targetY, targetSize;
  let currentX, currentY, currentSize;
  let paused = false;

  // Canvas & context set in init()
  let canvas, ctx;

  // Hue cycling for colour effect
  let hue = 200; // cyan-ish start
  let targetHue = 200;

  // Decorative particle trail
  const trail = [];
  const MAX_TRAIL = 18;

  /**
   * Initialise with the canvas element.
   */
  function init(canvasEl) {
    canvas = canvasEl;
    ctx    = canvas.getContext('2d');

    // Start shape in centre
    const cx = canvas.width  / 2;
    const cy = canvas.height / 2;
    targetX = currentX = cx;
    targetY = currentY = cy;
    targetSize = currentSize = 70;
  }

  /** Resize canvas to match its CSS layout size. */
  function resize() {
    if (!canvas) return;
    canvas.width  = canvas.clientWidth;
    canvas.height = canvas.clientHeight;
  }

  /** Set a new position target from normalised coords [0-1]. */
  function setTarget(normX, normY) {
    if (paused) return;
    // MediaPipe x is mirrored; flip it
    targetX = (1 - normX) * canvas.width;
    targetY = normY * canvas.height;
  }

  /** Grow the shape. */
  function growShape() {
    targetSize = clamp(targetSize + 18, 20, 200);
  }

  /** Cycle to the next shape type. */
  function nextShape() {
    shapeIndex = (shapeIndex + 1) % SHAPES.length;
    // Flash hue shift on shape change
    targetHue = (targetHue + 120) % 360;
    return SHAPES[shapeIndex];
  }

  /** Reset to centre of canvas. */
  function resetShape() {
    targetX    = canvas.width  / 2;
    targetY    = canvas.height / 2;
    targetSize = 70;
    targetHue  = 200;
  }

  function setPaused(val) { paused = val; }
  function getShapeName() { return SHAPES[shapeIndex]; }
  function getCurrentColor() {
    return `hsl(${Math.round(hue)}, 90%, 60%)`;
  }

  /**
   * Draw a single frame.
   * @param {number} dt  delta time in ms (for normalised lerp)
   */
  function draw(dt) {
    if (!canvas || !ctx) return;

    const W = canvas.width;
    const H = canvas.height;

    // Lerp factor (60fps target)
    const alpha = clamp(dt / 16 * 0.12, 0.01, 0.25);

    // Smooth position & size
    currentX    = lerp(currentX,    targetX,    alpha);
    currentY    = lerp(currentY,    targetY,    alpha);
    currentSize = lerp(currentSize, targetSize, alpha);
    hue         = lerp(hue, targetHue, 0.04);

    // Clear
    ctx.clearRect(0, 0, W, H);

    // Background subtle radial gradient
    const radGrad = ctx.createRadialGradient(W/2, H/2, 0, W/2, H/2, Math.max(W,H)*.7);
    radGrad.addColorStop(0,   'rgba(10,15,30,1)');
    radGrad.addColorStop(1,   'rgba(5,8,16,1)');
    ctx.fillStyle = radGrad;
    ctx.fillRect(0, 0, W, H);

    // -- Trail particles --
    if (!paused) {
      trail.push({ x: currentX, y: currentY, r: currentSize * 0.35, life: 1 });
      if (trail.length > MAX_TRAIL) trail.shift();
    }

    trail.forEach((p, i) => {
      const frac = i / trail.length;
      p.life -= 0.02;
      if (p.life < 0) return;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r * frac * 0.6, 0, Math.PI * 2);
      ctx.fillStyle = `hsla(${hue}, 80%, 60%, ${frac * 0.18})`;
      ctx.fill();
    });

    // -- Glow ring around shape --
    const glowGrad = ctx.createRadialGradient(
      currentX, currentY, currentSize * 0.5,
      currentX, currentY, currentSize * 1.6
    );
    glowGrad.addColorStop(0, `hsla(${hue},90%,60%,0.18)`);
    glowGrad.addColorStop(1, 'transparent');
    ctx.fillStyle = glowGrad;
    ctx.beginPath();
    ctx.arc(currentX, currentY, currentSize * 1.6, 0, Math.PI * 2);
    ctx.fill();

    // -- Main shape --
    ctx.save();
    ctx.shadowColor = `hsl(${hue},90%,60%)`;
    ctx.shadowBlur  = 28;
    ctx.strokeStyle = `hsl(${hue},90%,65%)`;
    ctx.lineWidth   = 2.5;
    ctx.fillStyle   = `hsla(${hue},80%,50%,0.18)`;

    const s = SHAPES[shapeIndex];
    const r = currentSize;

    if (s === 'CIRCLE') {
      ctx.beginPath();
      ctx.arc(currentX, currentY, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // Inner ring
      ctx.shadowBlur  = 8;
      ctx.strokeStyle = `hsla(${hue},90%,80%,0.5)`;
      ctx.lineWidth   = 1;
      ctx.beginPath();
      ctx.arc(currentX, currentY, r * 0.6, 0, Math.PI * 2);
      ctx.stroke();

    } else if (s === 'SQUARE') {
      const half = r;
      ctx.beginPath();
      ctx.rect(currentX - half, currentY - half, half * 2, half * 2);
      ctx.fill();
      ctx.stroke();

      // Corner accents
      ctx.shadowBlur  = 8;
      ctx.strokeStyle = `hsla(${hue},90%,80%,0.5)`;
      ctx.lineWidth   = 1;
      const inset = half * 0.3;
      const len   = half * 0.35;
      const corners = [
        [currentX - half + inset, currentY - half + inset],
        [currentX + half - inset, currentY - half + inset],
        [currentX + half - inset, currentY + half - inset],
        [currentX - half + inset, currentY + half - inset],
      ];
      const dirs = [
        [ 1, 1], [-1, 1], [-1,-1], [ 1,-1],
      ];
      corners.forEach(([cx, cy], i) => {
        const [dx, dy] = dirs[i];
        ctx.beginPath();
        ctx.moveTo(cx - dx * len, cy);
        ctx.lineTo(cx, cy);
        ctx.lineTo(cx, cy + dy * len);
        ctx.stroke();
      });

    } else if (s === 'TRIANGLE') {
      const h3 = r * Math.sqrt(3);
      ctx.beginPath();
      ctx.moveTo(currentX,           currentY - r * 1.15);
      ctx.lineTo(currentX + h3/2,    currentY + r * 0.58);
      ctx.lineTo(currentX - h3/2,    currentY + r * 0.58);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      // Inner smaller triangle
      const scale = 0.5;
      ctx.shadowBlur  = 8;
      ctx.strokeStyle = `hsla(${hue},90%,80%,0.5)`;
      ctx.lineWidth   = 1;
      ctx.beginPath();
      ctx.moveTo(currentX,                     currentY - r * 1.15 * scale);
      ctx.lineTo(currentX + h3/2 * scale,      currentY + r * 0.58 * scale);
      ctx.lineTo(currentX - h3/2 * scale,      currentY + r * 0.58 * scale);
      ctx.closePath();
      ctx.stroke();
    }

    ctx.restore();

    // -- Pause indicator --
    if (paused) {
      ctx.save();
      ctx.font = '700 13px "Share Tech Mono", monospace';
      ctx.fillStyle = 'rgba(255,184,0,0.8)';
      ctx.textAlign = 'center';
      ctx.fillText('[ PAUSED ]', W / 2, H - 18);
      ctx.restore();
    }

    // Cross-hair at centre when idle
    if (Math.abs(currentX - W/2) < 3 && Math.abs(currentY - H/2) < 3) {
      ctx.save();
      ctx.strokeStyle = 'rgba(0,229,255,0.15)';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 6]);
      ctx.beginPath();
      ctx.moveTo(W/2, 0);   ctx.lineTo(W/2, H);
      ctx.moveTo(0, H/2);   ctx.lineTo(W, H/2);
      ctx.stroke();
      ctx.restore();
    }
  }

  return {
    init, resize, draw,
    setTarget, growShape, nextShape, resetShape,
    setPaused, getShapeName, getCurrentColor,
  };
})();


/* ============================================================
   4. LANDMARK CANVAS RENDERER
   ============================================================ */

const LandmarkRenderer = (() => {
  let canvas, ctx;
  let visible = true;

  function init(canvasEl) {
    canvas = canvasEl;
    ctx    = canvas.getContext('2d');
  }

  function resize(w, h) {
    if (!canvas) return;
    canvas.width  = w;
    canvas.height = h;
  }

  function setVisible(v) { visible = v; }

  /** Draw hand skeleton from MediaPipe landmark results. */
  function draw(results) {
    if (!canvas || !ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (!visible || !results.multiHandLandmarks) return;

    // MediaPipe hand connections
    const CONNECTIONS = [
      [0,1],[1,2],[2,3],[3,4],          // thumb
      [0,5],[5,6],[6,7],[7,8],          // index
      [5,9],[9,10],[10,11],[11,12],     // middle
      [9,13],[13,14],[14,15],[15,16],   // ring
      [13,17],[17,18],[18,19],[19,20],  // pinky
      [0,17],                           // palm base
    ];

    const W = canvas.width;
    const H = canvas.height;

    for (const landmarks of results.multiHandLandmarks) {
      // Draw connections
      ctx.strokeStyle = 'rgba(0,229,255,0.4)';
      ctx.lineWidth   = 1.5;
      for (const [a, b] of CONNECTIONS) {
        const pa = landmarks[a];
        const pb = landmarks[b];
        ctx.beginPath();
        // x is NOT flipped here because the canvas has CSS transform scaleX(-1)
        ctx.moveTo(pa.x * W, pa.y * H);
        ctx.lineTo(pb.x * W, pb.y * H);
        ctx.stroke();
      }

      // Draw joint dots
      for (const [i, lm] of landmarks.entries()) {
        const isTip = [4, 8, 12, 16, 20].includes(i);
        ctx.beginPath();
        ctx.arc(lm.x * W, lm.y * H, isTip ? 5 : 3, 0, Math.PI * 2);
        ctx.fillStyle = isTip ? '#00e5ff' : 'rgba(0,229,255,0.6)';
        ctx.shadowColor = '#00e5ff';
        ctx.shadowBlur  = isTip ? 10 : 4;
        ctx.fill();
        ctx.shadowBlur  = 0;
      }
    }
  }

  return { init, resize, draw, setVisible };
})();


/* ============================================================
   5. UI CONTROLLER
   ============================================================ */

const UIController = (() => {
  // DOM refs
  const els = {};
  let frameCount   = 0;
  let lastFPSTime  = performance.now();
  let currentFPS   = 0;

  // Debounce two-finger gesture to avoid rapid cycling
  let lastShapeChange = 0;
  const SHAPE_DEBOUNCE = 800; // ms

  // Gesture → command list item mapping
  const GESTURE_CMD_MAP = {
    [GESTURES.ONE_FINGER]:  0,
    [GESTURES.TWO_FINGERS]: 1,
    [GESTURES.OPEN_PALM]:   2,
    [GESTURES.THUMB_UP]:    3,
    [GESTURES.FIST]:        4,
  };

  const GESTURE_LABELS = {
    [GESTURES.ONE_FINGER]:  { name: 'ONE FINGER',  action: 'Moving shape' },
    [GESTURES.TWO_FINGERS]: { name: 'TWO FINGERS', action: 'Shape change' },
    [GESTURES.OPEN_PALM]:   { name: 'OPEN PALM',   action: 'Resetting' },
    [GESTURES.THUMB_UP]:    { name: 'THUMB UP',    action: 'Growing' },
    [GESTURES.FIST]:        { name: 'FIST',        action: 'Paused' },
    [GESTURES.NONE]:        { name: '—',           action: '—' },
  };

  function init() {
    els.fps          = document.getElementById('fps-value');
    els.status       = document.getElementById('status-text');
    els.gestureName  = document.getElementById('gesture-name');
    els.actionName   = document.getElementById('action-name');
    els.fingerCount  = document.getElementById('finger-count');
    els.shapeLabel   = document.getElementById('shape-type-label');
    els.colorSwatch  = document.getElementById('color-swatch');
    els.infoBanner   = document.getElementById('info-banner');
    els.camOverlay   = document.getElementById('cam-overlay');
    els.cmdItems     = document.querySelectorAll('.cmd-item');
  }

  function setStatus(text) {
    if (els.status) els.status.textContent = text;
  }

  function hideCamOverlay() {
    if (els.camOverlay) els.camOverlay.classList.add('hidden');
  }

  function showError(msg) {
    if (!els.infoBanner) return;
    els.infoBanner.textContent = msg;
    els.infoBanner.style.display = 'block';
  }

  function tickFPS() {
    frameCount++;
    const now = performance.now();
    const dt  = now - lastFPSTime;
    if (dt >= 500) {
      currentFPS = Math.round(frameCount / (dt / 1000));
      frameCount  = 0;
      lastFPSTime = now;
      if (els.fps) els.fps.textContent = currentFPS;
    }
  }

  let prevGesture = null;

  /**
   * Update all UI elements based on detected gesture result.
   * Returns whether gesture detection should act (respects toggle).
   */
  function updateGesture(result) {
    const { gesture, fingerCount } = result;
    const labels = GESTURE_LABELS[gesture] || GESTURE_LABELS[GESTURES.NONE];

    // Update readout
    if (els.gestureName) {
      if (gesture !== prevGesture) {
        els.gestureName.classList.remove('flash');
        void els.gestureName.offsetWidth; // reflow
        els.gestureName.classList.add('flash');
      }
      els.gestureName.textContent = labels.name;
    }
    if (els.actionName)  els.actionName.textContent  = labels.action;
    if (els.fingerCount) els.fingerCount.textContent = String(fingerCount);

    // Highlight active command item
    els.cmdItems.forEach((el, i) => el.classList.toggle(
      'active', i === GESTURE_CMD_MAP[gesture]
    ));

    prevGesture = gesture;
  }

  function updateShapeLabel(name) {
    if (els.shapeLabel) els.shapeLabel.textContent = name;
  }

  function updateColorSwatch(color) {
    if (els.colorSwatch) {
      els.colorSwatch.style.background  = color;
      els.colorSwatch.style.boxShadow   = `0 0 8px ${color}55`;
    }
  }

  function canChangShape() {
    const now = Date.now();
    if (now - lastShapeChange > SHAPE_DEBOUNCE) {
      lastShapeChange = now;
      return true;
    }
    return false;
  }

  return {
    init, setStatus, hideCamOverlay, showError,
    tickFPS, updateGesture, updateShapeLabel, updateColorSwatch,
    canChangShape,
  };
})();


/* ============================================================
   6. CAMERA MANAGER (MediaPipe Hands)
   ============================================================ */

const CameraManager = (() => {
  let hands      = null;
  let mpCamera   = null;
  let isStarted  = false;

  /**
   * Start MediaPipe Hands and the webcam stream.
   * @param {HTMLVideoElement} videoEl
   * @param {Function} onResults  — called with MediaPipe results each frame
   */
  async function start(videoEl, onResults) {
    if (isStarted) return;

    // 1. Check for MediaPipe availability
    if (typeof Hands === 'undefined') {
      throw new Error('MediaPipe Hands library not loaded. Check CDN connection.');
    }

    // 2. Create Hands instance
    hands = new Hands({
      locateFile: (file) =>
        `https://cdn.jsdelivr.net/npm/@mediapipe/hands/${file}`,
    });

    hands.setOptions({
      maxNumHands:          1,
      modelComplexity:      1,
      minDetectionConfidence: 0.75,
      minTrackingConfidence:  0.65,
    });

    hands.onResults(onResults);

    // 3. Create Camera utility
    mpCamera = new Camera(videoEl, {
      onFrame: async () => {
        await hands.send({ image: videoEl });
      },
      width:  640,
      height: 480,
    });

    await mpCamera.start();
    isStarted = true;
  }

  function stop() {
    if (mpCamera) mpCamera.stop();
    if (hands)    hands.close();
    isStarted = false;
  }

  return { start, stop };
})();


/* ============================================================
   7. APP — Main controller that wires everything together
   ============================================================ */

(function App() {

  /* -- DOM elements -- */
  const videoEl          = document.getElementById('webcam-video');
  const shapeCanvas      = document.getElementById('shape-canvas');
  const landmarkCanvas   = document.getElementById('landmark-canvas');
  const toggleDetection  = document.getElementById('toggle-detection');
  const toggleLandmarks  = document.getElementById('toggle-landmarks');

  /* -- App state -- */
  let detectionEnabled  = true;
  let showLandmarks     = true;
  let lastFrameTime     = performance.now();
  let animFrameId       = null;
  let gestureEnabled    = true;

  /* -- Gesture state tracking -- */
  let lastGesture     = GESTURES.NONE;
  let gestureHoldTime = 0;         // ms the current gesture has been held
  const HOLD_THRESHOLD = 300;      // ms before "sustained" gestures fire

  // Current landmark results from MediaPipe
  let latestResults = null;

  /* ── Initialise subsystems ── */
  function init() {
    UIController.init();
    ShapeRenderer.init(shapeCanvas);
    LandmarkRenderer.init(landmarkCanvas);
    resizeAll();

    // Attach toggle listeners
    toggleDetection.addEventListener('change', () => {
      gestureEnabled = toggleDetection.checked;
      UIController.setStatus(gestureEnabled ? 'ONLINE' : 'PAUSED');
    });

    toggleLandmarks.addEventListener('change', () => {
      showLandmarks = toggleLandmarks.checked;
      LandmarkRenderer.setVisible(showLandmarks);
    });

    // Resize on window resize
    window.addEventListener('resize', () => {
      resizeAll();
    });

    startCamera();
    startRenderLoop();
  }

  /* ── Resize all canvases ── */
  function resizeAll() {
    ShapeRenderer.resize();

    // Landmark canvas should match video element size
    const rect = videoEl.getBoundingClientRect();
    LandmarkRenderer.resize(rect.width || 280, rect.height || 260);
  }

  /* ── Start camera + MediaPipe ── */
  async function startCamera() {
    UIController.setStatus('CONNECTING');
    try {
      await CameraManager.start(videoEl, onHandResults);
      UIController.setStatus('ONLINE');
      UIController.hideCamOverlay();
    } catch (err) {
      console.error('[GestureCtrl] Camera error:', err);

      // Try to give helpful feedback
      let msg = 'Camera error: ' + (err.message || String(err));
      if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
        msg = 'Camera permission denied. Please allow camera access and reload.';
      } else if (err.name === 'NotFoundError') {
        msg = 'No camera found. Please connect a webcam and reload.';
      }
      UIController.setStatus('ERROR');
      UIController.showError(msg);
    }
  }

  /* ── Called every MediaPipe frame with hand landmark results ── */
  function onHandResults(results) {
    latestResults = results;
  }

  /* ── Main render / logic loop ── */
  function startRenderLoop() {
    function loop(now) {
      animFrameId = requestAnimationFrame(loop);
      const dt = now - lastFrameTime;
      lastFrameTime = now;

      UIController.tickFPS();

      // Process latest landmarks
      if (latestResults) {
        processResults(latestResults, dt);
      } else {
        // No hand detected
        updateGestureResult({ gesture: GESTURES.NONE, fingerCount: 0, indexTip: null }, dt);
      }

      // Draw shape canvas
      ShapeRenderer.draw(dt);

      // Update colour swatch in controls panel
      UIController.updateColorSwatch(ShapeRenderer.getCurrentColor());
      UIController.updateShapeLabel(ShapeRenderer.getShapeName());
    }
    animFrameId = requestAnimationFrame(loop);
  }

  /* ── Process MediaPipe hand landmark results ── */
  function processResults(results, dt) {
    // Draw landmarks regardless of gestureEnabled
    LandmarkRenderer.draw(results);

    if (!results.multiHandLandmarks || results.multiHandLandmarks.length === 0) {
      updateGestureResult({ gesture: GESTURES.NONE, fingerCount: 0, indexTip: null }, dt);
      return;
    }

    // Use first detected hand
    const landmarks  = results.multiHandLandmarks[0];
    const classified = GestureEngine.classify(landmarks);

    updateGestureResult(classified, dt);
  }

  /* ── Apply gesture logic to shape ── */
  function updateGestureResult(result, dt) {
    const { gesture, fingerCount, indexTip } = result;

    // Track hold duration for sustained gestures
    if (gesture === lastGesture) {
      gestureHoldTime += dt;
    } else {
      gestureHoldTime = 0;
      lastGesture     = gesture;
    }

    // Update UI
    UIController.updateGesture(result);

    if (!gestureEnabled) return; // detection toggled off

    // Apply gesture actions
    switch (gesture) {

      case GESTURES.ONE_FINGER:
        // Move shape to index fingertip position
        if (indexTip) {
          ShapeRenderer.setTarget(indexTip.x, indexTip.y);
        }
        ShapeRenderer.setPaused(false);
        break;

      case GESTURES.TWO_FINGERS:
        // Change shape (debounced — fires once per hold cycle)
        if (gestureHoldTime < dt * 2 && UIController.canChangShape()) {
          ShapeRenderer.nextShape();
        }
        ShapeRenderer.setPaused(false);
        break;

      case GESTURES.OPEN_PALM:
        // Reset
        if (gestureHoldTime < dt * 2) {
          ShapeRenderer.resetShape();
        }
        ShapeRenderer.setPaused(false);
        break;

      case GESTURES.THUMB_UP:
        // Grow shape (fires once on new gesture, not continuously)
        if (gestureHoldTime < dt * 2) {
          ShapeRenderer.growShape();
        }
        ShapeRenderer.setPaused(false);
        break;

      case GESTURES.FIST:
        // Pause shape movement
        ShapeRenderer.setPaused(true);
        break;

      default:
        // No/unknown gesture — don't change paused state
        break;
    }
  }

  /* ── Boot ── */
  // Wait for DOM + MediaPipe scripts to be fully loaded
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

})();
