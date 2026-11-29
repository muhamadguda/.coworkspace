"use client";

import { Suspense, useMemo, useRef } from "react";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { ContactShadows, Environment, useGLTF, useTexture } from "@react-three/drei";
import { DepthOfField, EffectComposer, N8AO } from "@react-three/postprocessing";
import * as THREE from "three";
import { STORY } from "../story";

// CC0:
// - gooseneck kettle, 3DAssets.dev "Gooseneck Kettle (Coffee Roastery and Cupping Room)", CC0
// - tea_set_01 cup + saucer, Poly Haven, 1k
// - studio_small_09 HDRI, Poly Haven, 1k
// - wood_table_001, Poly Haven, 1k

const CAM_D0 = new THREE.Vector3(0.12, 0.32, 0.78);
const CAM_D1 = new THREE.Vector3(0.16, 0.28, 0.62);
const CAM_N0 = new THREE.Vector3(0.2, 0.52, 1.55);
const CAM_N1 = new THREE.Vector3(0.22, 0.46, 1.32);
const CAM_ROOM = new THREE.Vector3(0.16, 0.38, 0.98);
const CAM_ROOM_N = new THREE.Vector3(0.08, 0.46, 1.25);
const LOOK_HERO = new THREE.Vector3(0.12, 0.1, 0);
const LOOK_ROOM = new THREE.Vector3(0.12, 0.28, -0.15);
const CUP_HOME = new THREE.Vector3(0.4, 0, 0);
const spoutWorld = new THREE.Vector3();
const mouthWorld = new THREE.Vector3();
const cornerWorld = new THREE.Vector3();
const lookAt = new THREE.Vector3();
const camTarget = new THREE.Vector3();
const streamPts = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
const streamCurve = new THREE.CatmullRomCurve3(streamPts, false, "catmullrom", 0.35);
const woodRepeat = new THREE.Vector2(1.6, 1.6);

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
  grd.addColorStop(0, "rgba(255,255,255,0.55)");
  grd.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = grd;
  g.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function brushedMaps() {
  const size = 256;
  const rough = document.createElement("canvas");
  rough.width = rough.height = size;
  const normal = document.createElement("canvas");
  normal.width = normal.height = size;
  const rg = rough.getContext("2d");
  const ng = normal.getContext("2d");
  if (!rg || !ng) return null;
  const rImg = rg.createImageData(size, size);
  const nImg = ng.createImageData(size, size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const grain = Math.sin(y * 1.7) * 0.5 + Math.sin(y * 5.3 + x * 0.15) * 0.25;
      const speck = ((x * 17 + y * 49) % 11) / 11 - 0.5;
      const value = Math.round(118 + grain * 36 + speck * 18);
      const i = (y * size + x) * 4;
      rImg.data[i] = rImg.data[i + 1] = rImg.data[i + 2] = value;
      rImg.data[i + 3] = 255;
      const slope = Math.cos(y * 1.7) * 28;
      nImg.data[i] = 128;
      nImg.data[i + 1] = Math.max(0, Math.min(255, 128 + slope));
      nImg.data[i + 2] = 255;
      nImg.data[i + 3] = 255;
    }
  }
  rg.putImageData(rImg, 0, 0);
  ng.putImageData(nImg, 0, 0);
  const roughTex = new THREE.CanvasTexture(rough);
  const norTex = new THREE.CanvasTexture(normal);
  for (const tex of [roughTex, norTex]) {
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.colorSpace = THREE.NoColorSpace;
    tex.anisotropy = 8;
  }
  return { roughTex, norTex };
}

function prepCup(root: THREE.Object3D) {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const material of mats) {
      (material as THREE.MeshStandardMaterial).envMapIntensity = 1.15;
    }
  });
}

function taperedTube(curve: THREE.CatmullRomCurve3) {
  const tubular = 48;
  const radial = 10;
  const geo = new THREE.TubeGeometry(curve, tubular, 0.0055, radial, false);
  const pos = geo.getAttribute("position");
  const stride = radial + 1;
  for (let i = 0; i <= tubular; i++) {
    const t = i / tubular;
    const narrow = 1 - t * 0.48;
    const center = curve.getPointAt(t);
    for (let j = 0; j < stride; j++) {
      const idx = i * stride + j;
      pos.setXYZ(
        idx,
        center.x + (pos.getX(idx) - center.x) * narrow,
        center.y + (pos.getY(idx) - center.y) * narrow,
        center.z + (pos.getZ(idx) - center.z) * narrow,
      );
    }
  }
  geo.computeVertexNormals();
  return geo;
}

function World({ progress, reduced }: { progress: React.RefObject<number>; reduced: boolean }) {
  const kettleGltf = useGLTF("/landing/kettle/gooseneck.glb");
  const teaGltf = useGLTF("/landing/tea/tea_set_01_1k.gltf");
  const brush = useMemo(() => brushedMaps(), []);
  const kettle = useMemo(() => {
    const clone = kettleGltf.scene.clone(true);
    const steel = new THREE.MeshPhysicalMaterial({
      color: "#d5dbd6",
      metalness: 1,
      roughness: 0.38,
      roughnessMap: brush?.roughTex ?? null,
      normalMap: brush?.norTex ?? null,
      normalScale: new THREE.Vector2(0.45, 0.45),
      anisotropy: 0.75,
      anisotropyRotation: Math.PI / 2,
      clearcoat: 0.18,
      clearcoatRoughness: 0.4,
      envMapIntensity: 1.35,
    });
    const handle = new THREE.MeshStandardMaterial({
      color: "#1c2624",
      metalness: 0.08,
      roughness: 0.62,
      envMapIntensity: 0.4,
    });
    clone.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      const name = (mesh.material as THREE.Material).name;
      if (name === "steel") {
        const geo = mesh.geometry;
        const pos = geo.getAttribute("position");
        const uv = new Float32Array(pos.count * 2);
        for (let i = 0; i < pos.count; i++) {
          uv[i * 2] = Math.atan2(pos.getZ(i), pos.getX(i)) / Math.PI + 1;
          uv[i * 2 + 1] = pos.getY(i) * 4;
        }
        geo.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
        try {
          geo.computeTangents();
        } catch {
          steel.anisotropy = 0;
        }
        mesh.material = steel;
      } else {
        mesh.material = handle;
      }
    });
    return clone;
  }, [brush, kettleGltf.scene]);
  const cup = useMemo(() => {
    const source = teaGltf.scene.getObjectByName("tea_set_01_cup_small_01");
    const clone = (source ?? teaGltf.scene).clone(true);
    clone.position.set(0, 0.012, 0);
    clone.rotation.set(0, 0, 0);
    clone.scale.set(1, 1, 1);
    prepCup(clone);
    return clone;
  }, [teaGltf.scene]);
  const saucer = useMemo(() => {
    const source = teaGltf.scene.getObjectByName("tea_set_01_saucer_circular_03");
    const clone = (source ?? new THREE.Group()).clone(true);
    clone.position.set(0, 0, 0);
    clone.rotation.set(0, 0, 0);
    clone.scale.set(1, 1, 1);
    prepCup(clone);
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
      tex.repeat.set(2.4, 2.4);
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
  const kettleTilt = useRef<THREE.Group>(null);
  const cupGroup = useRef<THREE.Group>(null);
  const spout = useRef<THREE.Object3D>(null);
  const mouth = useRef<THREE.Object3D>(null);
  const liquid = useRef<THREE.Mesh>(null);
  const stream = useRef<THREE.Mesh>(null);
  const ripple = useRef<THREE.Mesh>(null);
  const ripple2 = useRef<THREE.Mesh>(null);
  const room = useRef<THREE.Group>(null);
  const floorShadow = useRef<THREE.Group>(null);
  const board = useRef<THREE.Group>(null);
  const notebook = useRef<THREE.Group>(null);
  const steams = useRef<THREE.Mesh[]>([]);
  const { camera, size } = useThree();

  useFrame((state) => {
    const p = reduced ? 0.3 : (progress.current ?? 0);
    const pour = smooth(0.05, STORY.pourEnd, p);
    const tilt = smooth(0.06, 0.18, p) * (1 - smooth(0.3, STORY.dockStart, p));
    const dock = smooth(STORY.dockStart, STORY.dockEnd, p);
    const roomIn = smooth(STORY.dockEnd, STORY.meet + 0.08, p);
    const work = smooth(STORY.work, STORY.work + 0.08, p);
    const teach = smooth(STORY.teach, STORY.teach + 0.08, p);
    const narrow = size.width / size.height < 1;

    camTarget.lerpVectors(narrow ? CAM_N0 : CAM_D0, narrow ? CAM_N1 : CAM_D1, pour);
    camTarget.lerp(narrow ? CAM_ROOM_N : CAM_ROOM, roomIn);
    camera.position.copy(camTarget);
    lookAt.lerpVectors(LOOK_HERO, LOOK_ROOM, roomIn);
    if (narrow && roomIn < 0.4) lookAt.x = 0.24;
    camera.lookAt(lookAt);
    camera.updateMatrixWorld();

    if (kettleTilt.current) kettleTilt.current.rotation.z = -tilt * 0.38;
    if (kettlePivot.current) {
      const gone = dock > 0.5;
      kettlePivot.current.visible = !gone;
      kettlePivot.current.position.y = gone ? -4 : 0;
      kettlePivot.current.position.z = gone ? 0 : -dock * 0.2;
      kettlePivot.current.scale.setScalar(0.66);
    }

    const level = 0.08 + pour * 0.92;
    if (liquid.current) {
      liquid.current.scale.y = level;
      liquid.current.position.y = 0.02 + (0.04 * level) / 2;
    }
    const hit = mouth.current;
    const tip = spout.current;
    const ribbon = stream.current;
    if (tip && hit && ribbon) {
      tip.getWorldPosition(spoutWorld);
      hit.getWorldPosition(mouthWorld);
      const wobble = Math.sin(state.clock.elapsedTime * 6.5);
      streamPts[0].copy(spoutWorld);
      streamPts[1].lerpVectors(spoutWorld, mouthWorld, 0.38);
      streamPts[1].y -= 0.015;
      streamPts[1].z += wobble * 0.004;
      streamPts[2].copy(mouthWorld);
      streamPts[2].y += 0.055;
      streamPts[2].x += wobble * 0.003;
      streamPts[3].copy(mouthWorld);
      streamPts[3].y -= 0.012;
      streamCurve.points = streamPts;
      streamCurve.updateArcLengths();
      const show = tilt > 0.18 && pour < 0.985 && dock < 0.2;
      ribbon.visible = show;
      if (show) {
        const next = taperedTube(streamCurve);
        ribbon.geometry.dispose();
        ribbon.geometry = next;
      }
    }
    const splash = 1 - smooth(0.9, 1, pour);
    const pulse = 0.65 + Math.sin(state.clock.elapsedTime * 9) * 0.35;
    if (ripple.current) {
      ripple.current.visible = tilt > 0.2 && dock < 0.3;
      ripple.current.scale.setScalar(0.7 + pulse * 0.55);
      (ripple.current.material as THREE.MeshPhysicalMaterial).opacity = (tilt > 0.2 ? 0.55 : 0) * splash * (1 - dock);
    }
    if (ripple2.current) {
      ripple2.current.visible = tilt > 0.2 && dock < 0.3;
      ripple2.current.scale.setScalar(1.1 + (1 - pulse) * 0.7);
      (ripple2.current.material as THREE.MeshPhysicalMaterial).opacity = (tilt > 0.2 ? 0.28 : 0) * splash * (1 - dock);
    }

    const holder = cupGroup.current;
    if (holder) {
      cornerWorld.set(0.22, narrow ? 0.08 : 0.02, -0.7);
      cornerWorld.applyMatrix4(camera.matrixWorld);
      holder.position.lerpVectors(CUP_HOME, cornerWorld, dock);
      const s = 1 - dock * 0.74;
      holder.scale.setScalar(s);
    }

    const steamAmt = smooth(0.22, 0.4, p) * (1 - dock);
    steams.current.forEach((s, i) => {
      if (!s) return;
      s.visible = steamAmt > 0.04 && !reduced;
      if (!s.visible) return;
      const age = (state.clock.elapsedTime * 0.18 + i / steams.current.length) % 1;
      s.position.set(Math.sin(age * 5 + i) * 0.008, 0.09 + age * 0.1, Math.cos(age * 4 + i) * 0.008);
      const mat = s.material as THREE.MeshBasicMaterial;
      mat.opacity = steamAmt * (1 - age) * 0.65;
      s.scale.setScalar(0.045 + age * 0.07);
      s.lookAt(camera.position);
    });

    if (floorShadow.current) {
      floorShadow.current.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (mesh.material && "opacity" in mesh.material) {
          (mesh.material as THREE.Material & { opacity: number }).opacity = dock > 0.4 ? 0.08 : 0.4;
        }
      });
    }
    if (room.current) {
      room.current.visible = roomIn > 0.02;
      room.current.position.y = (1 - roomIn) * -0.35;
    }
    if (board.current) {
      const boardAmt = Math.max(smooth(STORY.meet, STORY.meet + 0.06, p) * (1 - work * 0.85), teach);
      board.current.visible = boardAmt > 0.05;
      board.current.scale.setScalar(0.92 + boardAmt * 0.14);
      board.current.position.x = -work * 0.15;
    }
    if (notebook.current) {
      notebook.current.visible = work > 0.08 && teach < 0.6;
      notebook.current.position.y = 0.012 + (1 - work) * 0.08;
    }
  });

  return (
    <>
      <Environment files="/landing/studio.hdr" environmentIntensity={1.15} />
      <hemisphereLight args={["#f4f7f2", "#6d624f", 0.22]} />
      <spotLight position={[1.2, 1.9, 0.8]} angle={0.55} penumbra={1} intensity={5} color="#fff6ea" />

      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0, 0]} receiveShadow>
        <planeGeometry args={[3.2, 3.2]} />
        <meshPhysicalMaterial
          map={woodMaps.map}
          normalMap={woodMaps.normalMap}
          normalScale={woodRepeat}
          roughnessMap={woodMaps.roughnessMap}
          roughness={0.82}
          metalness={0}
          envMapIntensity={0.45}
          clearcoat={0.12}
          clearcoatRoughness={0.4}
        />
      </mesh>
      <ContactShadows ref={floorShadow} position={[0, 0.002, 0]} opacity={0.4} scale={1.6} blur={2.4} far={0.55} color="#1a2422" resolution={1024} />

      <group ref={room} visible={false}>
        <mesh position={[0, 0.85, -0.9]} receiveShadow>
          <planeGeometry args={[3.4, 1.8]} />
          <meshStandardMaterial color="#e7eee8" roughness={0.92} metalness={0} />
        </mesh>
        <group ref={board} position={[0.62, 0.52, -0.72]}>
          <mesh castShadow>
            <boxGeometry args={[0.7, 0.42, 0.03]} />
            <meshStandardMaterial color="#6e5644" roughness={0.62} metalness={0.04} />
          </mesh>
          <mesh position={[0, 0, 0.018]}>
            <planeGeometry args={[0.58, 0.32]} />
            <meshStandardMaterial color="#1a3331" roughness={0.88} metalness={0} />
          </mesh>
        </group>
        <group ref={notebook} position={[0.35, 0.02, -0.05]} visible={false}>
          <mesh castShadow receiveShadow>
            <boxGeometry args={[0.28, 0.016, 0.36]} />
            <meshStandardMaterial color="#243330" roughness={0.55} metalness={0.05} />
          </mesh>
          <mesh position={[0, 0.007, 0]}>
            <boxGeometry args={[0.24, 0.006, 0.32]} />
            <meshStandardMaterial color="#f4f1e8" roughness={0.8} />
          </mesh>
        </group>
      </group>

      <group ref={kettlePivot} position={[0.02, 0, 0]} scale={0.66}>
        <group ref={kettleTilt}>
          <primitive object={kettle} />
          <object3D ref={spout} position={[0.292, 0.274, 0]} />
        </group>
      </group>

      <group ref={cupGroup} position={[0.4, 0, 0]}>
        <primitive object={saucer} />
        <primitive object={cup} />
        <object3D ref={mouth} position={[0, 0.082, 0]} />
        <mesh ref={liquid} position={[0, 0.04, 0]}>
          <cylinderGeometry args={[0.026, 0.024, 0.04, 48]} />
          <meshPhysicalMaterial
            color="#1c0d09"
            roughness={0.04}
            metalness={0}
            transmission={0.4}
            thickness={0.25}
            ior={1.34}
            attenuationColor="#120704"
            attenuationDistance={0.06}
            clearcoat={1}
            clearcoatRoughness={0.04}
            envMapIntensity={1.3}
          />
        </mesh>
        <mesh ref={ripple} position={[0, 0.055, 0]} rotation={[-Math.PI / 2, 0, 0]}>
          <ringGeometry args={[0.01, 0.02, 40]} />
          <meshPhysicalMaterial color="#6a3a24" roughness={0.12} metalness={0} transmission={0.35} transparent opacity={0.5} depthWrite={false} />
        </mesh>
        <mesh ref={ripple2} position={[0, 0.056, 0]} rotation={[-Math.PI / 2, 0, 0]}>
          <ringGeometry args={[0.016, 0.026, 40]} />
          <meshPhysicalMaterial color="#8a5340" roughness={0.2} metalness={0} transparent opacity={0.25} depthWrite={false} />
        </mesh>
        {Array.from({ length: 5 }).map((_, i) => (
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

      <mesh ref={stream} frustumCulled={false}>
        <sphereGeometry args={[0.001, 4, 4]} />
        <meshPhysicalMaterial
          color="#c4784a"
          roughness={0.03}
          metalness={0}
          transmission={0.86}
          thickness={0.08}
          ior={1.333}
          attenuationColor="#3a1a10"
          attenuationDistance={0.08}
          clearcoat={1}
          clearcoatRoughness={0.04}
          transparent
          opacity={0.95}
          envMapIntensity={1.45}
          side={THREE.DoubleSide}
        />
      </mesh>
    </>
  );
}

function Look({ quality }: { quality: "full" | "lite" }) {
  if (quality === "lite") return null;
  return (
    <EffectComposer multisampling={4} enableNormalPass>
      <N8AO halfRes aoRadius={0.16} intensity={1.05} distanceFalloff={1} aoSamples={8} denoiseSamples={4} />
      <DepthOfField worldFocusDistance={0.7} worldFocusRange={0.45} bokehScale={1.1} />
    </EffectComposer>
  );
}

export function BrewCanvas({ progress, reduced }: { progress: React.RefObject<number>; reduced: boolean }) {
  const lite = typeof window !== "undefined" && (window.innerWidth < 800 || window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  return (
    <Canvas
      dpr={lite ? [1, 1.25] : [1, 1.6]}
      gl={{ antialias: true, toneMapping: THREE.ACESFilmicToneMapping, toneMappingExposure: 1.05, powerPreference: lite ? "default" : "high-performance" }}
      camera={{ fov: 32, near: 0.02, far: 20, position: [0.12, 0.32, 0.78] }}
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

useGLTF.preload("/landing/kettle/gooseneck.glb");
useGLTF.preload("/landing/tea/tea_set_01_1k.gltf");
