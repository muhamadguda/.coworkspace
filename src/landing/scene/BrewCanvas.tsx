"use client";

import { Suspense, useMemo, useRef } from "react";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { ContactShadows, Environment, useTexture } from "@react-three/drei";
import { DepthOfField, EffectComposer, N8AO } from "@react-three/postprocessing";
import * as THREE from "three";

// Light: Poly Haven "studio_small_09" (CC0).
// Wood: Poly Haven "wood_table_001" diffuse, GL normal, roughness (CC0).
// The cup, kettle and stream are modeled here. Nothing else is a downloaded mesh.

const CAM_D0 = new THREE.Vector3(0.22, 0.2, 0.42);
const CAM_D1 = new THREE.Vector3(0.1, 0.16, 0.3);
const CAM_N0 = new THREE.Vector3(0.0, 0.36, 0.92);
const CAM_N1 = new THREE.Vector3(0.0, 0.3, 0.74);
const spoutWorld = new THREE.Vector3();
const surfaceWorld = new THREE.Vector3();

function smooth(edge0: number, edge1: number, x: number) {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function shadeCavity(geo: THREE.BufferGeometry) {
  const pos = geo.getAttribute("position");
  const colors = new Float32Array(pos.count * 3);
  for (let i = 0; i < pos.count; i++) {
    const radial = Math.hypot(pos.getX(i), pos.getZ(i));
    const y = pos.getY(i);
    const inside = radial < 0.044 && y > 0.025 && y < 0.102;
    const shade = inside ? 0.55 : y < 0.014 ? 0.86 : 0.98;
    colors[i * 3] = shade;
    colors[i * 3 + 1] = shade * 0.985;
    colors[i * 3 + 2] = shade * 0.96;
  }
  geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  return geo;
}

function cupProfile() {
  const r = [
    [0.0, 0.0],
    [0.033, 0.0],
    [0.036, 0.005],
    [0.02, 0.011],
    [0.034, 0.016],
    [0.04, 0.04],
    [0.046, 0.078],
    [0.049, 0.098],
    [0.05, 0.104],
    [0.0455, 0.108],
    [0.0425, 0.104],
    [0.039, 0.055],
    [0.034, 0.022],
    [0.0, 0.02],
  ];
  return r.map(([x, y]) => new THREE.Vector2(x, y));
}

function kettleProfile() {
  const r = [
    [0.0, 0.0],
    [0.046, 0.0],
    [0.05, 0.008],
    [0.052, 0.03],
    [0.048, 0.07],
    [0.034, 0.095],
    [0.02, 0.108],
    [0.016, 0.112],
    [0.0, 0.112],
  ];
  return r.map(([x, y]) => new THREE.Vector2(x, y));
}

function speckleMap() {
  const c = document.createElement("canvas");
  c.width = c.height = 512;
  const g = c.getContext("2d");
  if (!g) return null;
  g.fillStyle = "rgb(48,48,48)";
  g.fillRect(0, 0, 512, 512);
  for (let i = 0; i < 6000; i++) {
    const v = 28 + Math.random() * 70;
    g.fillStyle = `rgb(${v},${v},${v})`;
    g.fillRect(Math.random() * 512, Math.random() * 512, 1.4, 1.4);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(2, 2);
  tex.colorSpace = THREE.NoColorSpace;
  return tex;
}

function steamTexture() {
  const c = document.createElement("canvas");
  c.width = c.height = 128;
  const g = c.getContext("2d");
  if (!g) return null;
  const grd = g.createRadialGradient(64, 64, 4, 64, 64, 62);
  grd.addColorStop(0, "rgba(255,255,255,0.45)");
  grd.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = grd;
  g.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function World({ progress, reduced }: { progress: React.RefObject<number>; reduced: boolean }) {
  const kettle = useRef<THREE.Group>(null);
  const spout = useRef<THREE.Object3D>(null);
  const liquid = useRef<THREE.Mesh>(null);
  const drops = useRef<THREE.Mesh[]>([]);
  const steams = useRef<THREE.Mesh[]>([]);
  const { camera, size } = useThree();
  const wood = useTexture({
    map: "/landing/wood_diff.jpg",
    normalMap: "/landing/wood_nor.jpg",
    roughnessMap: "/landing/wood_rough.jpg",
  });
  const glazeRough = useMemo(() => speckleMap(), []);
  const steamMap = useMemo(() => steamTexture(), []);

  const woodMaps = useMemo(() => {
    const prep = (source: THREE.Texture, colorSpace: THREE.ColorSpace) => {
      const tex = source.clone();
      tex.colorSpace = colorSpace;
      tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
      tex.repeat.set(1.4, 1.4);
      tex.anisotropy = 8;
      tex.needsUpdate = true;
      return tex;
    };
    return {
      map: prep(wood.map, THREE.SRGBColorSpace),
      normalMap: prep(wood.normalMap, THREE.NoColorSpace),
      roughnessMap: prep(wood.roughnessMap, THREE.NoColorSpace),
    };
  }, [wood]);

  const cupGeo = useMemo(() => shadeCavity(new THREE.LatheGeometry(cupProfile(), 128)), []);
  const kettleGeo = useMemo(() => new THREE.LatheGeometry(kettleProfile(), 80), []);
  const handleGeo = useMemo(() => {
    const curve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0.04, 0.036, 0),
      new THREE.Vector3(0.062, 0.042, 0),
      new THREE.Vector3(0.066, 0.07, 0),
      new THREE.Vector3(0.04, 0.086, 0),
    ]);
    return new THREE.TubeGeometry(curve, 48, 0.0042, 18, false);
  }, []);
  const kettleHandle = useMemo(() => {
    const curve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(-0.02, 0.04, 0),
      new THREE.Vector3(-0.07, 0.05, 0),
      new THREE.Vector3(-0.075, 0.09, 0),
      new THREE.Vector3(-0.02, 0.1, 0),
    ]);
    return new THREE.TubeGeometry(curve, 32, 0.006, 12, false);
  }, []);
  const spoutGeo = useMemo(() => {
    const curve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0.045, 0.09, 0),
      new THREE.Vector3(0.075, 0.125, 0),
      new THREE.Vector3(0.1, 0.132, 0),
      new THREE.Vector3(0.112, 0.122, 0),
    ]);
    return new THREE.TubeGeometry(curve, 28, 0.007, 12, false);
  }, []);

  useFrame((state) => {
    const p = reduced ? 0.84 : (progress.current ?? 0);
    const pour = smooth(0.06, 0.78, p);
    const tilt = smooth(0.04, 0.22, p) * (1 - smooth(0.8, 0.96, p));
    const narrow = size.width / size.height < 1;

    const camFrom = narrow ? CAM_N0 : CAM_D0;
    const camTo = narrow ? CAM_N1 : CAM_D1;
    camera.position.lerpVectors(camFrom, camTo, smooth(0, 1, p));
    camera.lookAt(narrow ? 0.0 : 0.02, 0.07, 0);
    camera.updateProjectionMatrix();

    if (kettle.current) {
      kettle.current.rotation.z = -tilt * 0.28;
      kettle.current.position.y = tilt * 0.012;
    }
    const level = 0.035 + pour * 0.96;
    if (liquid.current) {
      liquid.current.scale.y = level;
      liquid.current.position.y = 0.021 + (0.078 * level) / 2;
    }
    const spoutTip = spout.current;
    if (spoutTip) {
      spoutTip.getWorldPosition(spoutWorld);
      surfaceWorld.set(0.055, 0.1, 0);
      const show = tilt > 0.25 && pour < 0.99;
      drops.current.forEach((drop, i) => {
        if (!drop) return;
        const along = (state.clock.elapsedTime * 0.55 + i / drops.current.length) % 1;
        drop.position.lerpVectors(spoutWorld, surfaceWorld, along);
        drop.visible = show;
        const s = show ? 0.0044 * (0.65 + 0.35 * (1 - along)) : 0.001;
        drop.scale.setScalar(s);
      });
    }
    const wisps = steams.current;
    const steamAmt = smooth(0.55, 0.9, p);
    for (let i = 0; i < wisps.length; i++) {
      const s = wisps[i];
      if (!s) continue;
      s.visible = steamAmt > 0.02 && !reduced;
      if (!s.visible) continue;
      const age = (state.clock.elapsedTime * 0.22 + i / wisps.length) % 1;
      s.position.y = 0.12 + age * 0.16;
      s.position.x = 0.055 + Math.sin(age * 6 + i) * 0.012;
      s.position.z = Math.cos(age * 5 + i) * 0.01;
      const mat = s.material as THREE.MeshBasicMaterial;
      mat.opacity = steamAmt * (1 - age) * 0.35;
      s.scale.setScalar(0.03 + age * 0.06);
      s.lookAt(camera.position);
    }
  });

  return (
    <>
      <Environment files="/landing/studio.hdr" environmentIntensity={1.35} />
      <hemisphereLight args={["#f7f4ee", "#6d5a48", 0.22]} />
      <spotLight position={[0.9, 1.6, 0.8]} angle={0.55} penumbra={1} intensity={6} color="#fff6ea" castShadow />

      <mesh position={[0, -0.02, 0]} receiveShadow>
        <cylinderGeometry args={[0.72, 0.72, 0.04, 96]} />
        <meshPhysicalMaterial attach="material-0" color="#4a3426" roughness={0.78} metalness={0} />
        <meshPhysicalMaterial
          attach="material-1"
          map={woodMaps.map}
          normalMap={woodMaps.normalMap}
          roughnessMap={woodMaps.roughnessMap}
          roughness={0.55}
          metalness={0}
          envMapIntensity={0.55}
          clearcoat={0.18}
          clearcoatRoughness={0.4}
        />
        <meshPhysicalMaterial attach="material-2" color="#2e2118" roughness={0.85} metalness={0} />
      </mesh>
      <ContactShadows position={[0, 0.001, 0]} opacity={0.55} scale={1.6} blur={2.2} far={0.45} color="#1a2422" resolution={1024} />

      <group position={[0.055, 0, 0]}>
        <mesh geometry={cupGeo} castShadow receiveShadow>
          <meshPhysicalMaterial
            color="#f3efe8"
            vertexColors
            roughness={0.12}
            roughnessMap={glazeRough ?? undefined}
            metalness={0}
            clearcoat={1}
            clearcoatRoughness={0.06}
            sheen={0.55}
            sheenColor="#fff8f0"
            sheenRoughness={0.25}
            envMapIntensity={1.45}
            ior={1.52}
            specularIntensity={1}
            specularColor="#fff5ea"
          />
        </mesh>
        <mesh geometry={handleGeo} castShadow>
          <meshPhysicalMaterial color="#f1ece4" roughness={0.16} metalness={0} clearcoat={1} clearcoatRoughness={0.08} envMapIntensity={1.3} sheen={0.4} sheenColor="#fff6ee" />
        </mesh>
        <mesh ref={liquid} position={[0, 0.05, 0]} castShadow>
          <cylinderGeometry args={[0.034, 0.031, 0.078, 64]} />
          <meshPhysicalMaterial
            color="#2a120c"
            roughness={0.08}
            metalness={0}
            transmission={0.22}
            thickness={0.45}
            ior={1.34}
            attenuationColor="#140804"
            attenuationDistance={0.12}
            clearcoat={1}
            clearcoatRoughness={0.04}
            envMapIntensity={1.4}
            side={THREE.DoubleSide}
          />
        </mesh>
        {Array.from({ length: 7 }).map((_, i) => (
          <mesh
            key={i}
            ref={(node) => {
              if (node) steams.current[i] = node;
            }}
            position={[0, 0.14, 0]}
          >
            <planeGeometry args={[1, 1]} />
            <meshBasicMaterial map={steamMap ?? undefined} transparent depthWrite={false} opacity={0} />
          </mesh>
        ))}
      </group>

      <group ref={kettle} position={[-0.09, 0, 0.01]}>
        <mesh geometry={kettleGeo} castShadow>
          <meshPhysicalMaterial color="#c4c9ce" metalness={1} roughness={0.42} envMapIntensity={1.05} />
        </mesh>
        <mesh geometry={kettleHandle} castShadow>
          <meshPhysicalMaterial color="#aeb6bc" metalness={1} roughness={0.48} envMapIntensity={0.95} />
        </mesh>
        <mesh geometry={spoutGeo} castShadow>
          <meshPhysicalMaterial color="#d5dadf" metalness={1} roughness={0.34} envMapIntensity={1.15} />
        </mesh>
        <object3D ref={spout} position={[0.112, 0.122, 0]} />
        <mesh position={[0, 0.118, 0]}>
          <cylinderGeometry args={[0.008, 0.01, 0.012, 20]} />
          <meshPhysicalMaterial color="#2a2724" roughness={0.55} metalness={0.15} />
        </mesh>
      </group>

      {Array.from({ length: 18 }).map((_, i) => (
        <mesh
          key={i}
          ref={(node) => {
            if (node) drops.current[i] = node;
          }}
          visible={false}
        >
          <sphereGeometry args={[1, 16, 12]} />
          <meshPhysicalMaterial
            color="#4a2616"
            roughness={0.05}
            metalness={0}
            transmission={0.55}
            thickness={0.08}
            ior={1.33}
            attenuationColor="#2a120c"
            attenuationDistance={0.08}
            clearcoat={1}
            clearcoatRoughness={0.02}
            envMapIntensity={1.5}
          />
        </mesh>
      ))}
    </>
  );
}

function Look({ quality }: { quality: "full" | "lite" }) {
  if (quality === "lite") return null;
  return (
    <EffectComposer multisampling={4} enableNormalPass>
      <N8AO halfRes aoRadius={0.12} intensity={1.1} distanceFalloff={1} aoSamples={8} denoiseSamples={4} />
      <DepthOfField worldFocusDistance={0.5} worldFocusRange={0.35} bokehScale={1.4} />
    </EffectComposer>
  );
}

export function BrewCanvas({ progress, reduced }: { progress: React.RefObject<number>; reduced: boolean }) {
  const lite = typeof window !== "undefined" && (window.innerWidth < 800 || window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  return (
    <Canvas
      dpr={lite ? [1, 1.25] : [1, 1.7]}
      gl={{ antialias: true, toneMapping: THREE.ACESFilmicToneMapping, toneMappingExposure: 1.08, powerPreference: lite ? "default" : "high-performance" }}
      camera={{ fov: 32, near: 0.05, far: 20, position: [0.28, 0.3, 0.62] }}
      frameloop={reduced ? "demand" : "always"}
      style={{ width: "100%", height: "100%", display: "block" }}
    >
      <color attach="background" args={["#eaf0ea"]} />
      <Suspense fallback={null}>
        <World progress={progress} reduced={reduced} />
        <Look quality={lite ? "lite" : "full"} />
      </Suspense>
    </Canvas>
  );
}
