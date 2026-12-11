import * as THREE from '../../node_modules/three/build/three.module.js';

const PLANE_SIZE = 3.2;

function createSoftGlowTexture(innerColor, outerColor) {
  const size = 128;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(size / 2, size / 2, 2, size / 2, size / 2, size / 2);
  g.addColorStop(0, innerColor);
  g.addColorStop(0.35, outerColor);
  g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(c);
  tex.needsUpdate = true;
  return tex;
}

const CHARACTER_VERT = /* glsl */ `
  uniform sampler2D uDepthMap;
  uniform float uBreath;
  varying vec2 vUv;

  void main() {
    vUv = uv;
    float d = texture2D(uDepthMap, uv).r;

    vec3 pos = position;
    pos.z += d * 0.14;

    float torsoWeight = exp(-pow((uv.x - 0.36) / 0.22, 2.0) - pow((uv.y - 0.54) / 0.22, 2.0));
    pos.y += uBreath * 0.012 * torsoWeight;

    gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.0);
  }
`;

// Unified Original-Artwork Shader:
// - 1:1 exact sRGB color pass-through (zero skin color shift)
// - Real-time GPU UV eye tracking + natural blinking on exact verified eye sockets
// - Smooth crossfade to real painted expr_*.png sprites (giggle, confused, rest, angry)
// - Smooth crossfade to transparent VP9 WebM Flow animation (task_lantern.webm)
const CHARACTER_FRAG = /* glsl */ `
  uniform sampler2D uBaseMap;
  uniform sampler2D uExprMap;
  uniform sampler2D uVideoMap;
  uniform float uExprBlend;
  uniform float uVideoBlend;
  uniform vec2 uEyeOffset;
  uniform float uBlink;
  uniform float uAllowEyeTrack;

  varying vec2 vUv;

  float ellipseMask(vec2 uv, vec2 c, vec2 r) {
    vec2 d = (uv - c) / r;
    return smoothstep(1.0, 0.28, dot(d, d));
  }

  void main() {
    vec2 uv = vUv;

    // Exact visually verified eye centers on 1024x1024 base_idle.png
    vec2 lEyeC = vec2(0.3223, 0.8164);
    vec2 rEyeC = vec2(0.3623, 0.8086);
    vec2 lEyeR = vec2(0.0145, 0.0095);
    vec2 rEyeR = vec2(0.0108, 0.0090);

    float lMask = ellipseMask(uv, lEyeC, lEyeR);
    float rMask = ellipseMask(uv, rEyeC, rEyeR);
    float eyeMask = max(lMask, rMask);

    // Real-time iris tracking on original painted pixels (disabled while eyes are closed or video is playing)
    float activeTrack = uAllowEyeTrack * (1.0 - uVideoBlend) * (1.0 - uBlink);
    float irisMask = max(ellipseMask(uv, lEyeC, lEyeR * 0.84), ellipseMask(uv, rEyeC, rEyeR * 0.84));
    vec2 sampleUv = uv - uEyeOffset * irisMask * activeTrack;

    // Natural periodic blink via vertical eye-socket compression
    float effBlink = uBlink * uAllowEyeTrack * (1.0 - uVideoBlend);
    if (effBlink > 0.01 && eyeMask > 0.01) {
      vec2 ec = lMask > rMask ? lEyeC : rEyeC;
      float squeeze = mix(1.0, 3.6, effBlink);
      sampleUv.y = ec.y + (sampleUv.y - ec.y) * mix(1.0, squeeze, eyeMask);
    }

    vec4 baseCol = texture2D(uBaseMap, sampleUv);
    vec4 col = baseCol;

    if (uExprBlend > 0.005) {
      vec4 exprCol = texture2D(uExprMap, sampleUv);
      col = mix(baseCol, exprCol, uExprBlend);
    }

    if (uVideoBlend > 0.005) {
      vec4 vidCol = texture2D(uVideoMap, vUv);
      col = mix(col, vidCol, uVideoBlend);
    }

    if (col.a < 0.02) discard;
    gl_FragColor = col;
  }
`;

export class HybridPetScene {
  constructor(canvas) {
    this.canvas = canvas;
    this.disposed = false;

    this.renderer = new THREE.WebGLRenderer({
      canvas,
      alpha: true,
      antialias: true,
      powerPreference: 'high-performance',
      premultipliedAlpha: true,
    });
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(32, 1, 0.1, 30);
    this.camera.position.set(0, 0, 6.2);

    this.rigGroup = new THREE.Group();
    this.scene.add(this.rigGroup);

    this.time = 0;
    this.expression = 'idle';

    // ONLY eyes track mouse; body stays steady
    this.targetEye = new THREE.Vector2(0, 0);
    this.smoothEye = new THREE.Vector2(0, 0);

    this.exprBlend = 0;
    this.videoBlend = 0;
    this.videoPlaying = false;

    this.nextBlinkAt = 2.8;
    this.blinkPhase = 0;

    // 128x128 CPU hit-mask (zero GPU readPixels stall)
    this.hitMaskSize = 128;
    this.hitMask = new Uint8Array(this.hitMaskSize * this.hitMaskSize);
    this.hitMaskReady = false;

    this.resize(canvas.clientWidth || 440, canvas.clientHeight || 440);
  }

  async init(sprites) {
    const loader = new THREE.TextureLoader();
    const loadTex = (url) =>
      new Promise((resolve, reject) => {
        loader.load(
          url,
          (tex) => {
            tex.colorSpace = THREE.NoColorSpace;
            tex.minFilter = THREE.LinearMipmapLinearFilter;
            tex.magFilter = THREE.LinearFilter;
            resolve(tex);
          },
          undefined,
          reject
        );
      });

    const baseTex = await loadTex(sprites.baseIdle);
    const depthTex = sprites.baseDepth ? await loadTex(sprites.baseDepth) : baseTex;

    // Load all 4 painted expression sprites
    this.exprTextures = {};
    if (sprites.expressions) {
      for (const [key, url] of Object.entries(sprites.expressions)) {
        if (url) {
          this.exprTextures[key] = await loadTex(url);
        }
      }
    }

    // Prepare hardware-decoded transparent VP9 WebM video for task_lantern
    let videoTex = baseTex;
    if (sprites.taskVideo) {
      const vid = document.createElement('video');
      vid.src = sprites.taskVideo;
      vid.loop = true;
      vid.muted = true;
      vid.playsInline = true;
      vid.preload = 'auto';
      vid.crossOrigin = 'anonymous';
      this.taskVideoEl = vid;

      videoTex = new THREE.VideoTexture(vid);
      videoTex.colorSpace = THREE.NoColorSpace;
      videoTex.minFilter = THREE.LinearFilter;
      videoTex.magFilter = THREE.LinearFilter;
      videoTex.generateMipmaps = false;
      this.taskVideoTex = videoTex;
    }

    this._buildHitMask(baseTex.image);
    this._buildCharacterMesh(baseTex, depthTex, videoTex);
    this._buildWisps();

    this.renderer.compile(this.scene, this.camera);
    this.renderer.render(this.scene, this.camera);
  }

  _buildHitMask(img) {
    if (!img) return;
    const s = this.hitMaskSize;
    const c = document.createElement('canvas');
    c.width = s;
    c.height = s;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.clearRect(0, 0, s, s);
    ctx.drawImage(img, 0, 0, s, s);
    const rgba = ctx.getImageData(0, 0, s, s).data;
    for (let i = 0; i < s * s; i++) {
      this.hitMask[i] = rgba[i * 4 + 3] > 28 ? 1 : 0;
    }
    this.hitMaskReady = true;
  }

  _buildCharacterMesh(baseTex, depthTex, videoTex) {
    const geo = new THREE.PlaneGeometry(PLANE_SIZE, PLANE_SIZE, 32, 32);
    this.charUniforms = {
      uBaseMap: { value: baseTex },
      uExprMap: { value: baseTex },
      uVideoMap: { value: videoTex },
      uExprBlend: { value: 0 },
      uVideoBlend: { value: 0 },
      uDepthMap: { value: depthTex },
      uEyeOffset: { value: new THREE.Vector2(0, 0) },
      uBlink: { value: 0 },
      uAllowEyeTrack: { value: 1 },
      uBreath: { value: 0 },
    };

    this.charMat = new THREE.ShaderMaterial({
      uniforms: this.charUniforms,
      vertexShader: CHARACTER_VERT,
      fragmentShader: CHARACTER_FRAG,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });

    this.charMesh = new THREE.Mesh(geo, this.charMat);
    this.rigGroup.add(this.charMesh);
  }

  _buildWisps() {
    // Subtle 3D glowing emerald spirit wisps orbiting gently around the lantern area
    const count = 20;
    this.wispCount = count;
    this.wispPositions = new Float32Array(count * 3);
    this.wispMeta = [];

    for (let i = 0; i < count; i++) {
      this.wispMeta.push({
        angle: (i / count) * Math.PI * 2,
        radius: 0.18 + Math.random() * 0.34,
        speed: 0.55 + Math.random() * 0.9,
        yOffset: (Math.random() - 0.5) * 0.45,
        phase: Math.random() * Math.PI * 2,
      });
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(this.wispPositions, 3));

    const wispTex = createSoftGlowTexture('rgba(195,255,230,0.95)', 'rgba(34,235,165,0.40)');
    const mat = new THREE.PointsMaterial({
      size: 0.11,
      map: wispTex,
      transparent: true,
      opacity: 0.72,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    this.wispPoints = new THREE.Points(geo, mat);
    this.rigGroup.add(this.wispPoints);
  }

  setExpression(expression) {
    const next = expression || 'idle';
    if (next === this.expression) return;
    this.expression = next;

    if (this.taskVideoEl) {
      if (next === 'task_lantern') {
        this.taskVideoEl.currentTime = 0;
        const p = this.taskVideoEl.play();
        if (p && typeof p.catch === 'function') p.catch(() => {});
        this.videoPlaying = true;
      }
    }
  }

  setGlobalCursor({ screenX, screenY, winX, winY, winW, winH }) {
    const eyeScreenX = winX + winW * 0.342;
    const eyeScreenY = winY + winH * 0.19;
    const dx = screenX - eyeScreenX;
    const dy = screenY - eyeScreenY;

    const nx = Math.tanh(dx / 280);
    const ny = Math.tanh(-dy / 240);
    this.targetEye.set(nx * 0.0052, ny * 0.0032);
  }

  hitTest(clientX, clientY, width, height) {
    if (!this.hitMaskReady || width <= 0 || height <= 0) return true;
    const u = clientX / width;
    const v = clientY / height;
    if (u < 0 || u > 1 || v < 0 || v > 1) return false;
    const mx = Math.min(this.hitMaskSize - 1, Math.max(0, Math.floor(u * this.hitMaskSize)));
    const my = Math.min(this.hitMaskSize - 1, Math.max(0, Math.floor(v * this.hitMaskSize)));
    return this.hitMask[my * this.hitMaskSize + mx] === 1;
  }

  resize(width, height) {
    const w = Math.max(1, width);
    const h = Math.max(1, height);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
  }

  update(dt) {
    if (this.disposed) return;
    const clampedDt = Math.min(dt, 0.05);
    this.time += clampedDt;

    const eyeLerp = 1 - Math.exp(-clampedDt * 14.0);
    const blendLerp = 1 - Math.exp(-clampedDt * 7.5);

    this.smoothEye.lerp(this.targetEye, eyeLerp);

    // Periodic natural blink
    let blinkVal = 0;
    if (this.time >= this.nextBlinkAt) {
      this.blinkPhase += clampedDt * 11.0;
      if (this.blinkPhase >= Math.PI) {
        this.blinkPhase = 0;
        this.nextBlinkAt = this.time + 3.0 + Math.random() * 2.8;
      } else {
        blinkVal = Math.sin(this.blinkPhase);
      }
    }

    // Smoothly crossfade painted expression sprites
    const targetExprTex = this.exprTextures?.[this.expression] || null;
    if (targetExprTex && this.charUniforms) {
      this.charUniforms.uExprMap.value = targetExprTex;
    }
    const targetExprBlend = targetExprTex ? 1 : 0;
    this.exprBlend += (targetExprBlend - this.exprBlend) * blendLerp;

    // Smoothly crossfade transparent Flow task video
    const isTask = this.expression === 'task_lantern' && Boolean(this.taskVideoEl);
    const targetVideoBlend = isTask ? 1 : 0;
    this.videoBlend += (targetVideoBlend - this.videoBlend) * blendLerp;

    if (!isTask && this.videoPlaying && this.videoBlend < 0.02 && this.taskVideoEl) {
      this.taskVideoEl.pause();
      this.videoPlaying = false;
    }

    // Calm idle breathing (body does NOT move with mouse)
    const breathSpeed = this.expression === 'rest' ? 1.0 : 1.75;
    const breath = Math.sin(this.time * breathSpeed);
    this.rigGroup.position.set(0, breath * 0.010, 0);
    this.rigGroup.rotation.set(0, 0, 0);

    // Subtle 3D emerald wisps around the hanging lantern (shift up to her hands during task video)
    if (this.wispPoints) {
      const posAttr = this.wispPoints.geometry.attributes.position;
      const cx = THREE.MathUtils.lerp(-0.98, -0.05, this.videoBlend);
      const cy = THREE.MathUtils.lerp(-0.82, 0.52, this.videoBlend);
      const energy = 1.0 + this.videoBlend * 1.2;
      for (let i = 0; i < this.wispCount; i++) {
        const m = this.wispMeta[i];
        const ang = m.angle + this.time * m.speed * energy;
        const rad = m.radius * (0.85 + 0.22 * Math.sin(this.time * 1.8 + m.phase));
        posAttr.setXYZ(
          i,
          cx + Math.cos(ang) * rad,
          cy + m.yOffset + Math.sin(this.time * 2.0 + m.phase) * 0.10,
          0.32 + Math.sin(ang) * rad * 0.5
        );
      }
      posAttr.needsUpdate = true;
    }

    // Allow eye tracking on idle, confused, and angry (disable on closed-eye rest, giggle & stretch)
    const allowEyeTrack =
      this.expression === 'rest' || this.expression === 'giggle' || this.expression === 'stretch' ? 0 : 1;

    if (this.charUniforms) {
      this.charUniforms.uExprBlend.value = this.exprBlend;
      this.charUniforms.uVideoBlend.value = this.videoBlend;
      this.charUniforms.uEyeOffset.value.copy(this.smoothEye);
      this.charUniforms.uBlink.value = blinkVal;
      this.charUniforms.uAllowEyeTrack.value = allowEyeTrack;
      this.charUniforms.uBreath.value = breath;
    }

    this.renderer.render(this.scene, this.camera);
  }

  dispose() {
    this.disposed = true;
    if (this.taskVideoEl) {
      this.taskVideoEl.pause();
      this.taskVideoEl.src = '';
    }
    this.renderer.dispose();
  }
}
