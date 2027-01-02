import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

/**
 * Mounts an interactive Three.js scene onto a BloodScript `<canvas ref={...}>`.
 * Never imported during SSR because BloodScript strips client-only externs in Mode.Server.
 */
export function mount(canvas, initialSpeed, initialWireframe, initialColor) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x0b0d12);

  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
  camera.position.set(0, 0.8, 3.8);

  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.06;

  const keyLight = new THREE.DirectionalLight(0xffffff, 2.2);
  keyLight.position.set(3, 4, 5);
  scene.add(keyLight);

  const fillLight = new THREE.DirectionalLight(0x60a5fa, 0.9);
  fillLight.position.set(-4, -2, -3);
  scene.add(fillLight);

  scene.add(new THREE.AmbientLight(0xffffff, 0.35));

  const geometry = new THREE.TorusKnotGeometry(0.95, 0.3, 140, 24);
  const material = new THREE.MeshStandardMaterial({
    color: new THREE.Color(initialColor),
    roughness: 0.28,
    metalness: 0.45,
    wireframe: initialWireframe,
  });
  const mesh = new THREE.Mesh(geometry, material);
  scene.add(mesh);

  const resize = () => {
    const w = Math.max(1, canvas.clientWidth || canvas.width || 640);
    const h = Math.max(1, canvas.clientHeight || canvas.height || 420);
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  };
  resize();

  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(resize) : null;
  ro?.observe(canvas);

  const state = {
    speed: initialSpeed,
    wireframe: initialWireframe,
    color: initialColor,
    raf: 0,
    disposed: false,
  };

  let last = performance.now();
  const tick = (now) => {
    if (state.disposed) return;
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    mesh.rotation.x += dt * 0.45 * state.speed;
    mesh.rotation.y += dt * 0.75 * state.speed;
    controls.update();
    renderer.render(scene, camera);
    state.raf = requestAnimationFrame(tick);
  };
  state.raf = requestAnimationFrame(tick);

  canvas.dataset.threeMounted = String((Number(canvas.dataset.threeMounted) || 0) + 1);
  canvas.dataset.threeState = JSON.stringify({
    speed: state.speed,
    wireframe: state.wireframe,
    color: state.color,
    controlsCameraOk: controls.object instanceof THREE.PerspectiveCamera,
  });

  return {
    update(speed, wireframe, color) {
      state.speed = speed;
      state.wireframe = wireframe;
      state.color = color;
      material.wireframe = wireframe;
      material.color.set(color);
      canvas.dataset.threeState = JSON.stringify({
        speed: state.speed,
        wireframe: state.wireframe,
        color: state.color,
        controlsCameraOk: controls.object instanceof THREE.PerspectiveCamera,
      });
    },
    dispose() {
      if (state.disposed) return;
      state.disposed = true;
      cancelAnimationFrame(state.raf);
      ro?.disconnect();
      controls.dispose();
      geometry.dispose();
      material.dispose();
      renderer.dispose();
    },
  };
}

export function update_scene(handle, speed, wireframe, color) {
  handle.update(speed, wireframe, color);
}

export function dispose_scene(handle) {
  handle.dispose();
}
