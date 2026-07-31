/**
 * Penalty King — browser penalty shootout
 *
 * Game loop (requestAnimationFrame):
 *  1. tickRoundTimer() — 30s countdown while the round is active
 *  2. moveGoalkeeper() — patrol + occasional jumps between posts
 *  3. If a kick is in flight, advance the ball along a curved path
 *  4. On arrival: detectCollision(), updateScoreboard(), show result, resetShot()
 */

(() => {
  "use strict";

  // ----- DOM -----
  const gameEl = document.getElementById("game");
  const pitchEl = document.getElementById("pitch");
  const goalEl = document.getElementById("goal");
  const netEl = document.getElementById("goal-net");
  const keeperEl = document.getElementById("goalkeeper");
  const ballWrap = document.getElementById("ball-wrap");
  const ballShadow = document.getElementById("ball-shadow");
  const aimCursor = document.getElementById("aim-cursor");
  const resultBanner = document.getElementById("result-banner");
  const confettiCanvas = document.getElementById("confetti");
  const hintEl = document.getElementById("hint");

  const statTimer = document.getElementById("stat-timer");
  const timerStatEl = statTimer.closest(".stat");
  const statGoals = document.getElementById("stat-goals");
  const statSaves = document.getElementById("stat-saves");
  const statShots = document.getElementById("stat-shots");
  const statAccuracy = document.getElementById("stat-accuracy");
  const statBest = document.getElementById("stat-best");
  const roundOverGoals = document.getElementById("round-over-goals");
  const roundOverBest = document.getElementById("round-over-best");

  const difficultySelect = document.getElementById("difficulty");
  const speedBoostInput = document.getElementById("speed-boost");
  const soundToggle = document.getElementById("toggle-sound");

  const modalSettings = document.getElementById("modal-settings");
  const modalHelp = document.getElementById("modal-help");
  const modalPause = document.getElementById("modal-pause");
  const modalRoundOver = document.getElementById("modal-round-over");

  // ----- Config -----
  const DIFFICULTY = {
    easy: { baseSpeed: 95, jitter: 18, jumpChance: 0.35, jumpPower: 1.35 },
    medium: { baseSpeed: 155, jitter: 28, jumpChance: 0.5, jumpPower: 1.55 },
    hard: { baseSpeed: 230, jitter: 40, jumpChance: 0.65, jumpPower: 1.75 },
  };

  const KICK_DURATION_MS = 700;
  const RESET_DELAY_MS = 1000;
  const ROUND_DURATION_S = 30;
  const BEST_KEY = "penaltyKingBestRound";
  const JUMP_GRAVITY = 3.4; // normalized units / s²
  const MAX_JUMP = 0.72; // fraction of available vertical travel in the mouth

  // Keeper collision uses a tighter box than the full element (body only).
  const KEEPER_HITBOX = { xPad: 0.12, yPad: 0.08, widthScale: 0.76, heightScale: 0.9 };

  // ----- State -----
  let bestRound = Number(localStorage.getItem(BEST_KEY) || 0);
  let currentStreak = 0;

  const stats = { goals: 0, saves: 0, shots: 0 };

  let paused = false;
  let shooting = false;
  let soundEnabled = true;
  let roundStarted = false;
  let roundActive = false;
  let roundEnded = false;
  let timeLeft = ROUND_DURATION_S;

  let keeperX = 0.5; // 0–1 across the inner goal mouth
  let keeperY = 0; // 0 = grounded, 1 = max jump height
  let keeperVY = 0;
  let keeperDir = 1;
  let keeperSpeed = DIFFICULTY.medium.baseSpeed;
  let speedJitterTimer = 0;
  let currentJitter = 0;
  let jumpCooldown = 0.4 + Math.random() * 0.8;

  let lastTimestamp = 0;
  let kick = null; // { start, end, startTime, duration, startSize, endSize }
  let resetTimer = null;

  let confettiParticles = [];
  let confettiCtx = confettiCanvas.getContext("2d");

  // ----- Audio (Web Audio API — no external files) -----
  let audioCtx = null;

  function ensureAudio() {
    if (!audioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (Ctx) audioCtx = new Ctx();
    }
    if (audioCtx && audioCtx.state === "suspended") {
      audioCtx.resume();
    }
  }

  function playTone({ freq, duration, type = "sine", gain = 0.08, slideTo = null }) {
    if (!soundEnabled) return;
    ensureAudio();
    if (!audioCtx) return;

    const now = audioCtx.currentTime;
    const osc = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    if (slideTo != null) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(1, slideTo), now + duration);
    }
    g.gain.setValueAtTime(gain, now);
    g.gain.exponentialRampToValueAtTime(0.001, now + duration);
    osc.connect(g);
    g.connect(audioCtx.destination);
    osc.start(now);
    osc.stop(now + duration);
  }

  function playKickSound() {
    playTone({ freq: 180, duration: 0.12, type: "triangle", gain: 0.1, slideTo: 60 });
    playTone({ freq: 90, duration: 0.18, type: "sine", gain: 0.06 });
  }

  function playSaveSound() {
    playTone({ freq: 220, duration: 0.1, type: "square", gain: 0.05 });
    playTone({ freq: 140, duration: 0.22, type: "triangle", gain: 0.07, slideTo: 80 });
  }

  function playCheerSound() {
    // Layered rising tones to suggest a crowd swell
    playTone({ freq: 320, duration: 0.35, type: "sawtooth", gain: 0.03, slideTo: 480 });
    playTone({ freq: 240, duration: 0.45, type: "triangle", gain: 0.04, slideTo: 360 });
    playTone({ freq: 180, duration: 0.55, type: "sine", gain: 0.035, slideTo: 260 });
  }

  function playWhistleSound() {
    playTone({ freq: 880, duration: 0.18, type: "square", gain: 0.04, slideTo: 720 });
    playTone({ freq: 990, duration: 0.28, type: "triangle", gain: 0.035 });
  }

  function saveBest() {
    localStorage.setItem(BEST_KEY, String(bestRound));
  }

  // ----- Geometry helpers -----
  function getGoalInnerRect() {
    const rect = goalEl.getBoundingClientRect();
    const post = Math.max(8, rect.width * 0.018);
    return {
      left: rect.left + post,
      top: rect.top + post,
      right: rect.right - post,
      bottom: rect.bottom,
      width: rect.width - post * 2,
      height: rect.height - post,
    };
  }

  function getBallStartPoint() {
    const pitch = pitchEl.getBoundingClientRect();
    return {
      x: pitch.left + pitch.width / 2,
      y: pitch.bottom - pitch.height * 0.08 - 24,
    };
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function lerp(a, b, t) {
    return a + (b - a) * t;
  }

  function easeOutCubic(t) {
    return 1 - Math.pow(1 - t, 3);
  }

  /**
   * Collision detection:
   * Compare the ball's axis-aligned box at the target point with a
   * tightened keeper hitbox (not the full DOM element / arms padding).
   */
  function detectCollision(ballPoint, ballSize) {
    const keeperRect = keeperEl.getBoundingClientRect();
    const hit = {
      left: keeperRect.left + keeperRect.width * KEEPER_HITBOX.xPad,
      top: keeperRect.top + keeperRect.height * KEEPER_HITBOX.yPad,
      width: keeperRect.width * KEEPER_HITBOX.widthScale,
      height: keeperRect.height * KEEPER_HITBOX.heightScale,
    };
    hit.right = hit.left + hit.width;
    hit.bottom = hit.top + hit.height;

    const half = ballSize / 2;
    const ballBox = {
      left: ballPoint.x - half * 0.7,
      right: ballPoint.x + half * 0.7,
      top: ballPoint.y - half * 0.7,
      bottom: ballPoint.y + half * 0.7,
    };

    return !(
      ballBox.right < hit.left ||
      ballBox.left > hit.right ||
      ballBox.bottom < hit.top ||
      ballBox.top > hit.bottom
    );
  }

  // ----- Scoreboard -----
  function formatTime(seconds) {
    return Math.max(0, seconds).toFixed(1);
  }

  function updateScoreboard() {
    const accuracy = stats.shots === 0 ? 0 : (stats.goals / stats.shots) * 100;
    statTimer.textContent = formatTime(timeLeft);
    timerStatEl.classList.toggle("is-urgent", roundActive && timeLeft <= 5);
    statGoals.textContent = String(stats.goals);
    statSaves.textContent = String(stats.saves);
    statShots.textContent = String(stats.shots);
    statAccuracy.textContent = `${accuracy.toFixed(1)}%`;
    statBest.textContent = String(bestRound);
  }

  // ----- Round timer -----
  function tickRoundTimer(dt) {
    if (!roundStarted || !roundActive || paused || roundEnded) return;

    timeLeft -= dt;
    if (timeLeft <= 0) {
      timeLeft = 0;
      roundActive = false;
      // Wait for an in-flight shot so last-second goals still count
      if (!kick) endRound();
    }
    updateScoreboard();
  }

  function endRound() {
    if (roundEnded) return;
    roundEnded = true;
    roundActive = false;
    timeLeft = 0;

    const isNewBest = stats.goals > bestRound;
    if (isNewBest) {
      bestRound = stats.goals;
      saveBest();
    }

    updateScoreboard();
    playWhistleSound();
    aimCursor.hidden = true;
    hintEl.textContent = "Time's up!";

    roundOverGoals.textContent = String(stats.goals);
    roundOverBest.textContent = isNewBest
      ? "New best round!"
      : `Best round: ${bestRound}`;

    modalPause.hidden = true;
    modalSettings.hidden = true;
    modalHelp.hidden = true;
    modalRoundOver.hidden = false;

    if (stats.goals > 0) {
      spawnConfetti();
    }
  }

  function startNewRound() {
    clearTimeout(resetTimer);
    kick = null;
    shooting = false;
    paused = false;
    roundStarted = false;
    roundActive = false;
    roundEnded = false;
    timeLeft = ROUND_DURATION_S;
    stats.goals = 0;
    stats.saves = 0;
    stats.shots = 0;
    currentStreak = 0;
    keeperY = 0;
    keeperVY = 0;
    jumpCooldown = 0.4 + Math.random() * 0.8;
    keeperEl.classList.remove("is-diving", "is-jumping");

    modalRoundOver.hidden = true;
    modalPause.hidden = true;
    modalSettings.hidden = true;
    modalHelp.hidden = true;
    pitchEl.classList.remove("is-busy", "is-paused");
    placeBallAtStart();
    resultBanner.classList.remove("is-visible");
    netEl.classList.remove("is-bulging");
    goalEl.classList.remove("is-shaking");
    gameEl.classList.remove("is-shaking");
    hintEl.textContent = "Click or tap inside the goal to shoot — 30 seconds!";
    updateScoreboard();
  }

  // ----- Goalkeeper -----
  function applyDifficulty() {
    const key = difficultySelect.value;
    const cfg = DIFFICULTY[key] || DIFFICULTY.medium;
    const boost = Number(speedBoostInput.value) || 0;
    keeperSpeed = cfg.baseSpeed + boost;
  }

  function getDifficultyCfg() {
    return DIFFICULTY[difficultySelect.value] || DIFFICULTY.medium;
  }

  function moveGoalkeeper(dt) {
    if (paused || roundEnded) return;

    speedJitterTimer -= dt;
    if (speedJitterTimer <= 0) {
      const jitter = getDifficultyCfg().jitter;
      currentJitter = (Math.random() * 2 - 1) * jitter;
      speedJitterTimer = 0.35 + Math.random() * 0.55;
    }

    const mouth = getGoalInnerRect();
    // Convert px/s into normalized 0–1 units across the mouth
    const speedNorm = (keeperSpeed + currentJitter) / Math.max(mouth.width, 1);
    keeperX += keeperDir * speedNorm * dt;

    const keeperWidthNorm = (keeperEl.offsetWidth || 40) / mouth.width;
    const minX = keeperWidthNorm / 2;
    const maxX = 1 - keeperWidthNorm / 2;

    if (keeperX <= minX) {
      keeperX = minX;
      keeperDir = 1;
    } else if (keeperX >= maxX) {
      keeperX = maxX;
      keeperDir = -1;
    }

    // Occasional jumps so the keeper can contest high shots
    const grounded = keeperY <= 0 && keeperVY <= 0;
    if (grounded) {
      jumpCooldown -= dt;
      if (jumpCooldown <= 0) {
        const cfg = getDifficultyCfg();
        if (Math.random() < cfg.jumpChance) {
          keeperVY = cfg.jumpPower;
          jumpCooldown = 0.9 + Math.random() * 1.4;
        } else {
          jumpCooldown = 0.25 + Math.random() * 0.45;
        }
      }
    }

    if (keeperY > 0 || keeperVY > 0) {
      keeperVY -= JUMP_GRAVITY * dt;
      keeperY += keeperVY * dt;
      if (keeperY >= MAX_JUMP) {
        keeperY = MAX_JUMP;
        keeperVY = Math.min(0, keeperVY);
      }
      if (keeperY <= 0) {
        keeperY = 0;
        keeperVY = 0;
      }
    }

    const keeperHeightNorm = (keeperEl.offsetHeight || 50) / Math.max(mouth.height, 1);
    const groundBottomPct = 2;
    const maxLiftPct = Math.max(10, (1 - keeperHeightNorm) * 100 - groundBottomPct);

    keeperEl.style.left = `${keeperX * 100}%`;
    keeperEl.style.bottom = `${groundBottomPct + keeperY * maxLiftPct}%`;
    keeperEl.classList.toggle("is-jumping", keeperY > 0.02);
  }

  // ----- Ball / kick -----
  function placeBallAtStart() {
    const start = getBallStartPoint();
    const pitch = pitchEl.getBoundingClientRect();
    const size = Math.min(48, pitch.width * 0.07);
    ballWrap.style.width = `${size}px`;
    ballWrap.style.height = `${size}px`;
    ballWrap.style.left = `${start.x - pitch.left}px`;
    ballWrap.style.top = `${start.y - pitch.top}px`;
    ballWrap.style.transform = "translate(-50%, -50%)";
    ballWrap.style.bottom = "auto";
    ballShadow.style.opacity = "1";
    ballShadow.style.transform = "translateX(-50%) scale(1)";
  }

  function setBallVisual(point, size, progress) {
    const pitch = pitchEl.getBoundingClientRect();
    ballWrap.style.width = `${size}px`;
    ballWrap.style.height = `${size}px`;
    ballWrap.style.left = `${point.x - pitch.left}px`;
    ballWrap.style.top = `${point.y - pitch.top}px`;
    ballWrap.style.transform = "translate(-50%, -50%)";
    // Shadow shrinks / fades as ball rises toward goal
    const shadowScale = lerp(1, 0.45, progress);
    ballShadow.style.opacity = String(lerp(1, 0.35, progress));
    ballShadow.style.transform = `translateX(-50%) scale(${shadowScale})`;
  }

  function curvedPoint(start, end, t) {
    // Quadratic bezier with an upward arc for a kick loft
    const midX = (start.x + end.x) / 2;
    const midY = Math.min(start.y, end.y) - Math.abs(start.y - end.y) * 0.35 - 40;
    const u = 1 - t;
    return {
      x: u * u * start.x + 2 * u * t * midX + t * t * end.x,
      y: u * u * start.y + 2 * u * t * midY + t * t * end.y,
    };
  }

  function kickBall(targetClientX, targetClientY) {
    if (shooting || paused || roundEnded) return;
    if (roundStarted && !roundActive) return;

    const mouth = getGoalInnerRect();
    const target = {
      x: clamp(targetClientX, mouth.left, mouth.right),
      y: clamp(targetClientY, mouth.top, mouth.bottom),
    };

    // First shot starts the 30s clock
    if (!roundStarted) {
      roundStarted = true;
      roundActive = true;
      timeLeft = ROUND_DURATION_S;
    }

    // Only allow shots aimed inside the goal mouth
    const pitch = pitchEl.getBoundingClientRect();
    const start = getBallStartPoint();
    const startSize = Math.min(48, pitch.width * 0.07);
    const endSize = startSize * 0.55;

    shooting = true;
    pitchEl.classList.add("is-busy");
    aimCursor.hidden = true;
    hintEl.textContent = "Ball in flight…";
    playKickSound();

    kick = {
      start,
      end: target,
      startTime: performance.now(),
      duration: KICK_DURATION_MS + (Math.random() * 100 - 50),
      startSize,
      endSize,
    };
  }

  function finishShot(saved) {
    stats.shots += 1;
    if (saved) {
      stats.saves += 1;
      currentStreak = 0;
      showResult("SAVE!", false);
      playSaveSound();
      keeperEl.style.setProperty("--dive-rot", `${keeperDir > 0 ? 12 : -12}deg`);
      keeperEl.classList.remove("is-diving");
      void keeperEl.offsetWidth;
      keeperEl.classList.add("is-diving");
    } else {
      stats.goals += 1;
      currentStreak += 1;
      showResult("GOAL!", true);
      playCheerSound();
      netEl.classList.remove("is-bulging");
      void netEl.offsetWidth;
      netEl.classList.add("is-bulging");
      goalEl.classList.remove("is-shaking");
      void goalEl.offsetWidth;
      goalEl.classList.add("is-shaking");
      gameEl.classList.remove("is-shaking");
      void gameEl.offsetWidth;
      gameEl.classList.add("is-shaking");

      if (stats.goals > 0 && stats.goals % 10 === 0) {
        spawnConfetti();
      }
    }

    updateScoreboard();

    clearTimeout(resetTimer);
    resetTimer = setTimeout(() => {
      resetShot();
      if (roundStarted && !roundActive && !roundEnded) endRound();
    }, RESET_DELAY_MS);
  }

  function showResult(text, isGoal) {
    resultBanner.textContent = text;
    resultBanner.classList.remove("is-visible", "is-goal", "is-save");
    void resultBanner.offsetWidth;
    resultBanner.classList.add("is-visible", isGoal ? "is-goal" : "is-save");
  }

  function resetShot() {
    kick = null;
    shooting = false;
    pitchEl.classList.remove("is-busy");
    placeBallAtStart();
    if (roundEnded) {
      hintEl.textContent = "Time's up!";
    } else {
      hintEl.textContent = paused ? "Paused" : "Click or tap inside the goal to shoot — 30 seconds!";
    }
    resultBanner.classList.remove("is-visible");
    netEl.classList.remove("is-bulging");
    goalEl.classList.remove("is-shaking");
    gameEl.classList.remove("is-shaking");
    keeperEl.classList.remove("is-diving");
  }

  // ----- Confetti -----
  function resizeConfetti() {
    const rect = pitchEl.getBoundingClientRect();
    confettiCanvas.width = rect.width * devicePixelRatio;
    confettiCanvas.height = rect.height * devicePixelRatio;
    confettiCtx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
  }

  function spawnConfetti() {
    resizeConfetti();
    const colors = ["#ffe66d", "#ffffff", "#ff6b6b", "#4ecdc4", "#f4d03f", "#1a1a1a"];
    const w = pitchEl.clientWidth;
    for (let i = 0; i < 90; i++) {
      confettiParticles.push({
        x: Math.random() * w,
        y: -20 - Math.random() * 80,
        vx: (Math.random() - 0.5) * 4,
        vy: 2 + Math.random() * 4,
        size: 4 + Math.random() * 6,
        rot: Math.random() * Math.PI,
        vr: (Math.random() - 0.5) * 0.2,
        color: colors[i % colors.length],
        life: 1,
      });
    }
  }

  function updateConfetti(dt) {
    if (!confettiParticles.length) return;
    const h = pitchEl.clientHeight;
    const w = pitchEl.clientWidth;
    confettiCtx.clearRect(0, 0, w, h);
    confettiParticles = confettiParticles.filter((p) => {
      p.x += p.vx;
      p.y += p.vy;
      p.vy += 8 * dt;
      p.rot += p.vr;
      p.life -= dt * 0.35;
      if (p.life <= 0 || p.y > h + 40) return false;
      confettiCtx.save();
      confettiCtx.translate(p.x, p.y);
      confettiCtx.rotate(p.rot);
      confettiCtx.globalAlpha = Math.max(0, p.life);
      confettiCtx.fillStyle = p.color;
      confettiCtx.fillRect(-p.size / 2, -p.size / 2, p.size, p.size * 0.6);
      confettiCtx.restore();
      return true;
    });
    if (!confettiParticles.length) {
      confettiCtx.clearRect(0, 0, w, h);
    }
  }

  // ----- Aim cursor -----
  function updateAimCursor(clientX, clientY) {
    if (shooting || paused || roundEnded) {
      aimCursor.hidden = true;
      return;
    }
    const mouth = getGoalInnerRect();
    const inside =
      clientX >= mouth.left &&
      clientX <= mouth.right &&
      clientY >= mouth.top &&
      clientY <= mouth.bottom;

    if (!inside) {
      aimCursor.hidden = true;
      return;
    }

    const goalRect = goalEl.getBoundingClientRect();
    aimCursor.hidden = false;
    aimCursor.style.left = `${clientX - goalRect.left}px`;
    aimCursor.style.top = `${clientY - goalRect.top}px`;
  }

  // ----- Main loop -----
  function gameLoop(timestamp) {
    if (!lastTimestamp) lastTimestamp = timestamp;
    const dt = Math.min(0.05, (timestamp - lastTimestamp) / 1000);
    lastTimestamp = timestamp;

    tickRoundTimer(dt);
    moveGoalkeeper(dt);

    if (kick) {
      const elapsed = timestamp - kick.startTime;
      const t = clamp(elapsed / kick.duration, 0, 1);
      const eased = easeOutCubic(t);
      const point = curvedPoint(kick.start, kick.end, eased);
      const size = lerp(kick.startSize, kick.endSize, eased);
      setBallVisual(point, size, eased);

      if (t >= 1) {
        const saved = detectCollision(kick.end, kick.endSize);
        const finishedKick = kick;
        kick = null;
        // Reposition at exact target for collision frame
        setBallVisual(finishedKick.end, finishedKick.endSize, 1);
        finishShot(saved);
      }
    }

    updateConfetti(dt);
    requestAnimationFrame(gameLoop);
  }

  // ----- Input -----
  function pointInGoal(clientX, clientY) {
    const mouth = getGoalInnerRect();
    return (
      clientX >= mouth.left &&
      clientX <= mouth.right &&
      clientY >= mouth.top &&
      clientY <= mouth.bottom
    );
  }

  pitchEl.addEventListener("pointermove", (e) => {
    updateAimCursor(e.clientX, e.clientY);
  });

  pitchEl.addEventListener("pointerleave", () => {
    aimCursor.hidden = true;
  });

  pitchEl.addEventListener("pointerdown", (e) => {
    if (e.target.closest("button, select, label, a")) return;
    ensureAudio();
    if (paused || shooting || roundEnded) return;
    if (!pointInGoal(e.clientX, e.clientY)) return;
    e.preventDefault();
    kickBall(e.clientX, e.clientY);
  });

  // ----- UI controls -----
  function setPaused(value, { showOverlay = true } = {}) {
    if (roundEnded) return;
    paused = value;
    if (showOverlay) {
      modalPause.hidden = !value;
    } else {
      modalPause.hidden = true;
    }
    pitchEl.classList.toggle("is-paused", value);
    if (!shooting) {
      hintEl.textContent = value
        ? "Paused"
        : "Click or tap inside the goal to shoot — 30 seconds!";
    }
  }

  document.getElementById("btn-pause").addEventListener("click", () => {
    if (!modalSettings.hidden || !modalHelp.hidden || roundEnded) return;
    setPaused(!paused, { showOverlay: true });
  });
  document.getElementById("btn-resume").addEventListener("click", () =>
    setPaused(false, { showOverlay: true })
  );

  document.getElementById("btn-settings").addEventListener("click", () => {
    if (roundEnded) return;
    modalPause.hidden = true;
    modalSettings.hidden = false;
    setPaused(true, { showOverlay: false });
  });
  document.getElementById("close-settings").addEventListener("click", () => {
    modalSettings.hidden = true;
    setPaused(false, { showOverlay: false });
  });

  document.getElementById("btn-help").addEventListener("click", () => {
    if (roundEnded) return;
    modalPause.hidden = true;
    modalHelp.hidden = false;
    setPaused(true, { showOverlay: false });
  });
  document.getElementById("close-help").addEventListener("click", () => {
    modalHelp.hidden = true;
    setPaused(false, { showOverlay: false });
  });

  difficultySelect.addEventListener("change", applyDifficulty);
  speedBoostInput.addEventListener("input", applyDifficulty);
  soundToggle.addEventListener("change", () => {
    soundEnabled = soundToggle.checked;
    if (soundEnabled) ensureAudio();
  });

  document.getElementById("btn-reset").addEventListener("click", () => {
    startNewRound();
  });

  document.getElementById("btn-play-again").addEventListener("click", () => {
    startNewRound();
  });

  window.addEventListener("resize", () => {
    placeBallAtStart();
    resizeConfetti();
  });

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      modalSettings.hidden = true;
      modalHelp.hidden = true;
      if (!roundEnded) setPaused(false);
    } else if (e.key === "p" || e.key === "P") {
      if (modalSettings.hidden && modalHelp.hidden && !roundEnded) setPaused(!paused);
    }
  });

  // ----- Boot -----
  applyDifficulty();
  updateScoreboard();
  placeBallAtStart();
  resizeConfetti();
  requestAnimationFrame(gameLoop);
})();
