"use client";

import { Suspense, useMemo, useRef } from "react";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { ContactShadows, Environment, useGLTF, useTexture } from "@react-three/drei";
import { DepthOfField, EffectComposer, N8AO } from "@react-three/postprocessing";
import * as THREE from "three";

// CC0 scans from Poly Haven:
// - vintage_electric_kettle (gooseneck), 1k maps
// - tea_set_01 cup + saucer, 1k maps
// - studio_small_09 HDRI, 1k
// - wood_table_001 color, GL normal, roughness, 1k

const CAM_D0 = new THREE.Vector3(-0.02, 0.34, 0.78);
const CAM_D1 = new THREE.Vector3(-0.08, 0.28, 0.58);
const CAM_N0 = new THREE.Vector3(-0.04, 0.58, 1.45);
const CAM_N1 = new THREE.Vector3(-0.06, 0.5, 1.22);
const spoutWorld = new THREE.Vector3();
const mouthWorld = new THREE.Vector3();
const hoverWorld = new THREE.Vector3();
const fallWorld = new THREE.Vector3();

function smooth(edge0: number, edge1: number, x: number) {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function steamTexture() {
  const c = document.createElement("canvas");
  c.width = c.height = 128;
  const g = c.getContext("2d");
  if (!g) return null;
  const grd = g.createRadialGradient(64, 64, 6, 64, 64, 60);
  grd.addColorStop(0, "rgba(255,255,255,0.5)");
  grd.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = grd;
  g.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function prepScanned(root: THREE.Object3D) {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const material of mats) {
      const mat = material as THREE.MeshStandardMaterial;
      mat.envMapIntensity = 1.25;
      if (mat.name.includes("glass")) {
        mat.transparent = true;
        mat.opacity = 0.35;
        mat.roughness = 0.04;
        mat.metalness = 0;
      }
    }
  });
}

function World({ progress, reduced }: { progress: React.RefObject<number>; reduced: boolean }) {
  const kettleGltf = useGLTF("/landing/kettle/vintage_electric_kettle_1k.gltf");
  const teaGltf = useGLTF("/landing/tea/tea_set_01_1k.gltf");
  const kettle = useMemo(() => {
    const clone = kettleGltf.scene.clone(true);
    prepScanned(clone);
    return clone;
  }, [kettleGltf.scene]);
  const cup = useMemo(() => {
    const source = teaGltf.scene.getObjectByName("tea_set_01_cup_small_01");
    const clone = (source ?? teaGltf.scene).clone(true);
    clone.position.set(0, 0.012, 0);
    clone.rotation.set(0, 0, 0);
    clone.scale.set(1, 1, 1);
    prepScanned(clone);
    return clone;
  }, [teaGltf.scene]);
  const saucer = useMemo(() => {
    const source = teaGltf.scene.getObjectByName("tea_set_01_saucer_circular_03");
    const clone = (source ?? new THREE.Group()).clone(true);
    clone.position.set(0, 0, 0);
    clone.rotation.set(0, 0, 0);
    clone.scale.set(1, 1, 1);
    prepScanned(clone);
    return clone;
  }, [teaGltf.scene]);

  const wood = useTexture({
    map: "/landing/wood_diff.jpg",
    normalMap: "/landing/wood_nor.jpg",
    roughnessMap: "/landing/wood_rough.jpg",
  });
  const woodMaps = useMemo(() => {
    const prep = (source: THREE.Texture, colorSpace: THREE.ColorSpace) => {
      const tex = source.clone();
      tex.colorSpace = colorSpace;
      tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
      tex.repeat.set(2.2, 2.2);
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
  const steamMap = useMemo(() => steamTexture(), []);

  const kettlePivot = useRef<THREE.Group>(null);
  const spout = useRef<THREE.Object3D>(null);
  const mouth = useRef<THREE.Object3D>(null);
  const liquid = useRef<THREE.Mesh>(null);
  const drops = useRef<THREE.Mesh[]>([]);
  const steams = useRef<THREE.Mesh[]>([]);
  const { camera, size } = useThree();

  useFrame((state) => {
    const p = reduced ? 0.86 : (progress.current ?? 0);
    const pour = smooth(0.08, 0.82, p);
    const tilt = smooth(0.05, 0.28, p) * (1 - smooth(0.84, 0.98, p));
    const narrow = size.width / size.height < 1;
    camera.position.lerpVectors(narrow ? CAM_N0 : CAM_D0, narrow ? CAM_N1 : CAM_D1, smooth(0, 1, p));
    camera.lookAt(narrow ? -0.05 : -0.1, 0.1, 0);

    if (kettlePivot.current) kettlePivot.current.rotation.z = tilt * 0.22;
    const level = 0.05 + pour * 0.95;
    if (liquid.current) {
      liquid.current.scale.y = level;
      liquid.current.position.y = 0.02 + (0.045 * level) / 2;
    }
    const tip = spout.current;
    const lip = mouth.current;
    if (tip && lip) {
      tip.getWorldPosition(spoutWorld);
      lip.getWorldPosition(mouthWorld);
      hoverWorld.copy(mouthWorld);
      hoverWorld.y += 0.045;
      fallWorld.copy(mouthWorld);
      fallWorld.y -= 0.02;
      const show = tilt > 0.2 && pour < 0.995;
      drops.current.forEach((drop, i) => {
        if (!drop) return;
        const along = i / Math.max(1, drops.current.length - 1);
        const sag = Math.sin(along * Math.PI) * 0.012;
        drop.position.lerpVectors(spoutWorld, along < 0.62 ? hoverWorld : fallWorld, along < 0.62 ? along / 0.62 : (along - 0.62) / 0.38);
        if (along < 0.62) drop.position.y -= sag;
        drop.visible = show;
        drop.scale.setScalar(show ? 0.0064 - along * 0.0016 : 0.001);
      });
    }
    const steamAmt = smooth(0.45, 0.8, p);
    steams.current.forEach((s, i) => {
      if (!s) return;
      s.visible = steamAmt > 0.05 && !reduced;
      if (!s.visible) return;
      const age = (state.clock.elapsedTime * 0.18 + i / steams.current.length) % 1;
      s.position.set(Math.sin(age * 5 + i) * 0.008, 0.09 + age * 0.1, Math.cos(age * 4 + i) * 0.008);
      const mat = s.material as THREE.MeshBasicMaterial;
      mat.opacity = steamAmt * (1 - age) * 0.7;
      s.scale.setScalar(0.045 + age * 0.07);
      s.lookAt(camera.position);
    });
  });

  return (
    <>
      <Environment files="/landing/studio.hdr" environmentIntensity={1.2} />
      <hemisphereLight args={["#f7f4ee", "#6a5644", 0.18]} />
      <spotLight position={[1.1, 1.8, 0.9]} angle={0.6} penumbra={1} intensity={4.5} color="#fff4e6" />

      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0, 0]} receiveShadow>
        <planeGeometry args={[2.2, 2.2]} />
        <meshPhysicalMaterial
          map={woodMaps.map}
          normalMap={woodMaps.normalMap}
          normalScale={new THREE.Vector2(1.7, 1.7)}
          roughnessMap={woodMaps.roughnessMap}
          roughness={0.85}
          metalness={0}
          envMapIntensity={0.55}
          clearcoat={0.15}
          clearcoatRoughness={0.42}
        />
      </mesh>
      <ContactShadows position={[0, 0.002, 0]} opacity={0.42} scale={1.4} blur={2.4} far={0.5} color="#1a2422" resolution={1024} />

      <group ref={kettlePivot} position={[0.08, 0, 0]}>
        <primitive object={kettle} />
        <object3D ref={spout} position={[-0.12, 0.2, 0]} />
      </group>

      <group position={[-0.22, 0, 0]}>
        <primitive object={saucer} />
        <primitive object={cup} />
        <object3D ref={mouth} position={[0, 0.085, 0]} />
        <mesh ref={liquid} position={[0, 0.045, 0]}>
          <cylinderGeometry args={[0.026, 0.024, 0.04, 48]} />
          <meshPhysicalMaterial
            color="#1c0d09"
            roughness={0.05}
            metalness={0}
            transmission={0.42}
            thickness={0.25}
            ior={1.34}
            attenuationColor="#120704"
            attenuationDistance={0.06}
            clearcoat={1}
            clearcoatRoughness={0.03}
            envMapIntensity={1.35}
          />
        </mesh>
        {Array.from({ length: 6 }).map((_, i) => (
          <mesh
            key={i}
            ref={(node) => {
              if (node) steams.current[i] = node;
            }}
          >
            <planeGeometry args={[1, 1]} />
            <meshBasicMaterial map={steamMap ?? undefined} transparent depthWrite={false} opacity={0} />
          </mesh>
        ))}
      </group>

      {Array.from({ length: 24 }).map((_, i) => (
        <mesh
          key={i}
          ref={(node) => {
            if (node) drops.current[i] = node;
          }}
          visible={false}
        >
          <sphereGeometry args={[1, 18, 14]} />
          <meshPhysicalMaterial
            color="#3a1c12"
            roughness={0.04}
            metalness={0}
            transmission={0.62}
            thickness={0.06}
            ior={1.33}
            attenuationColor="#2a120c"
            attenuationDistance={0.05}
            clearcoat={1}
            clearcoatRoughness={0.02}
            envMapIntensity={1.6}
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
      <N8AO halfRes aoRadius={0.15} intensity={1.15} distanceFalloff={1} aoSamples={8} denoiseSamples={4} />
      <DepthOfField worldFocusDistance={0.55} worldFocusRange={0.4} bokehScale={1.2} />
    </EffectComposer>
  );
}

export function BrewCanvas({ progress, reduced }: { progress: React.RefObject<number>; reduced: boolean }) {
  const lite = typeof window !== "undefined" && (window.innerWidth < 800 || window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  return (
    <Canvas
      dpr={lite ? [1, 1.25] : [1, 1.7]}
      gl={{ antialias: true, toneMapping: THREE.ACESFilmicToneMapping, toneMappingExposure: 1.05, powerPreference: lite ? "default" : "high-performance" }}
      camera={{ fov: 32, near: 0.02, far: 20, position: [0.05, 0.28, 0.52] }}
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

useGLTF.preload("/landing/kettle/vintage_electric_kettle_1k.gltf");
useGLTF.preload("/landing/tea/tea_set_01_1k.gltf");
