"""Pre-render the landing hero in Blender (Cycles, AgX, OpenImageDenoise).

The scroll playback is an image sequence, not a live WebGL scene. Lighting is
the product-viz light-path setup: an HDRI lights the metal, and the film is
transparent so the page's sage shows through with no rectangle.

Assets
- Cup and saucer: Poly Haven tea_set_01 (CC0)
  https://polyhaven.com/a/tea_set_01
- Wood: Poly Haven wood_table_001 (CC0)
  https://polyhaven.com/a/wood_table_001
- HDRI: Poly Haven studio_small_09 (CC0)
  https://polyhaven.com/a/studio_small_09

The kettle is modeled in this file. Poly Haven's only kettle is the worn
vintage_electric_kettle. The downloadable CC0 gooseneck
(3dassets.dev coffee-roastery, CC0) is a lumpy low-poly mesh with a faceted
handle. Sketchfab's CC-BY Gooseneck_kettle (AzoriusW) and BlenderKit's modern
goosenecks need an account, so they could not be fetched. This mesh is a
single closed body, one lid, and a short gooseneck that starts inside the
body, shaded as brushed steel (Principled BSDF, anisotropy, roughness noise).

Liquid uses the Blender manual glass setup: Principled transmission, IOR 1.333,
volume absorption, plus a thick bevelled curve and rings where it lands.

Usage
  blender -b -P scripts/render_hero.py -- --frames 1,60,100 --camera desktop --out /tmp/hero
  blender -b -P scripts/render_hero.py -- --camera both
"""

import math
import sys
from pathlib import Path

import bpy
from mathutils import Vector

ROOT = Path("/workspace")
ASSET = ROOT / "public" / "landing"
HDR = ASSET / "studio.hdr"
WOOD_DIFF = ASSET / "wood_diff.jpg"
WOOD_NOR = ASSET / "wood_nor.jpg"
WOOD_ROUGH = ASSET / "wood_rough.jpg"
TEA = ASSET / "tea" / "tea_set_01_1k.gltf"

# A small tilt. The gooseneck already aims down; a hard tilt drives the tip into the saucer.
POUR_ANGLE = 0.18
TIP_LOCAL = Vector((0.168, 0.0, 0.118))


def arg_value(flag, default):
    if flag in sys.argv:
        return sys.argv[sys.argv.index(flag) + 1]
    return default


def arg_frames():
    raw = arg_value("--frames", "")
    if not raw:
        return None
    return [int(part) for part in raw.split(",") if part]


OUT = Path(arg_value("--out", str(ASSET / "seq")))
SAMPLES = int(arg_value("--samples", "28"))


def clean_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def new_material(name, builder):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    builder(mat.node_tree)
    return mat


def principled(tree):
    for node in tree.nodes:
        if node.type == "BSDF_PRINCIPLED":
            return node
    return tree.nodes.new("ShaderNodeBsdfPrincipled")


def steel_material():
    """Brushed steel. Roughness stays high enough that the HDRI does not turn it into chrome."""

    def build(tree):
        bsdf = principled(tree)
        bsdf.inputs["Base Color"].default_value = (0.66, 0.67, 0.65, 1)
        bsdf.inputs["Metallic"].default_value = 1
        bsdf.inputs["Roughness"].default_value = 0.32
        bsdf.inputs["Anisotropic"].default_value = 0.8
        bsdf.inputs["Anisotropic Rotation"].default_value = 0.0
        bsdf.inputs["Coat Weight"].default_value = 0.04
        bsdf.inputs["Specular IOR Level"].default_value = 0.45

        tex_coord = tree.nodes.new("ShaderNodeTexCoord")
        mapping = tree.nodes.new("ShaderNodeMapping")
        mapping.inputs["Scale"].default_value = (1, 1, 4)
        tree.links.new(tex_coord.outputs["Object"], mapping.inputs["Vector"])

        noise = tree.nodes.new("ShaderNodeTexNoise")
        noise.inputs["Scale"].default_value = 6.0
        noise.inputs["Detail"].default_value = 3.0
        noise.inputs["Roughness"].default_value = 0.55
        tree.links.new(mapping.outputs["Vector"], noise.inputs["Vector"])

        ramp = tree.nodes.new("ShaderNodeMapRange")
        ramp.inputs["From Min"].default_value = 0.35
        ramp.inputs["From Max"].default_value = 0.7
        ramp.inputs["To Min"].default_value = 0.26
        ramp.inputs["To Max"].default_value = 0.42
        tree.links.new(noise.outputs["Fac"], ramp.inputs["Value"])
        tree.links.new(ramp.outputs["Result"], bsdf.inputs["Roughness"])

        bands = tree.nodes.new("ShaderNodeTexWave")
        bands.wave_type = "BANDS"
        bands.bands_direction = "Z"
        bands.inputs["Scale"].default_value = 90
        bands.inputs["Distortion"].default_value = 1.5
        tree.links.new(mapping.outputs["Vector"], bands.inputs["Vector"])
        bump = tree.nodes.new("ShaderNodeBump")
        bump.inputs["Strength"].default_value = 0.15
        bump.inputs["Distance"].default_value = 0.002
        tree.links.new(bands.outputs["Fac"], bump.inputs["Height"])
        tree.links.new(bump.outputs["Normal"], bsdf.inputs["Normal"])

    return new_material("steel", build)


def handle_material():
    def build(tree):
        bsdf = principled(tree)
        bsdf.inputs["Base Color"].default_value = (0.015, 0.016, 0.015, 1)
        bsdf.inputs["Metallic"].default_value = 0
        bsdf.inputs["Roughness"].default_value = 0.62

    return new_material("handle", build)


def liquid_material():
    """IOR 1.333 and volume absorption, the Blender manual liquid/glass setup."""

    def build(tree):
        bsdf = principled(tree)
        bsdf.inputs["Base Color"].default_value = (0.62, 0.24, 0.08, 1)
        bsdf.inputs["Metallic"].default_value = 0
        bsdf.inputs["Roughness"].default_value = 0.035
        bsdf.inputs["IOR"].default_value = 1.333
        bsdf.inputs["Transmission Weight"].default_value = 1
        bsdf.inputs["Specular IOR Level"].default_value = 0.5

        noise = tree.nodes.new("ShaderNodeTexNoise")
        noise.inputs["Scale"].default_value = 12
        noise.inputs["Detail"].default_value = 2
        bump = tree.nodes.new("ShaderNodeBump")
        bump.inputs["Strength"].default_value = 0.045
        bump.inputs["Distance"].default_value = 0.004
        tree.links.new(noise.outputs["Fac"], bump.inputs["Height"])
        tree.links.new(bump.outputs["Normal"], bsdf.inputs["Normal"])

        absorb = tree.nodes.new("ShaderNodeVolumeAbsorption")
        absorb.inputs["Color"].default_value = (0.55, 0.14, 0.03, 1)
        absorb.inputs["Density"].default_value = 7
        out = tree.nodes["Material Output"]
        tree.links.new(absorb.outputs["Volume"], out.inputs["Volume"])

    return new_material("coffee", build)


def wood_material():
    def build(tree):
        bsdf = principled(tree)
        bsdf.inputs["Roughness"].default_value = 0.55
        coord = tree.nodes.new("ShaderNodeTexCoord")
        mapping = tree.nodes.new("ShaderNodeMapping")
        mapping.inputs["Scale"].default_value = (1.6, 1.6, 1.6)
        tree.links.new(coord.outputs["UV"], mapping.inputs["Vector"])
        diff = tree.nodes.new("ShaderNodeTexImage")
        diff.image = bpy.data.images.load(str(WOOD_DIFF))
        nor = tree.nodes.new("ShaderNodeTexImage")
        nor.image = bpy.data.images.load(str(WOOD_NOR))
        nor.image.colorspace_settings.name = "Non-Color"
        rough = tree.nodes.new("ShaderNodeTexImage")
        rough.image = bpy.data.images.load(str(WOOD_ROUGH))
        rough.image.colorspace_settings.name = "Non-Color"
        normal = tree.nodes.new("ShaderNodeNormalMap")
        normal.inputs["Strength"].default_value = 0.8
        for tex in (diff, nor, rough):
            tree.links.new(mapping.outputs["Vector"], tex.inputs["Vector"])
        tree.links.new(diff.outputs["Color"], bsdf.inputs["Base Color"])
        tree.links.new(nor.outputs["Color"], normal.inputs["Color"])
        tree.links.new(normal.outputs["Normal"], bsdf.inputs["Normal"])
        tree.links.new(rough.outputs["Color"], bsdf.inputs["Roughness"])

    return new_material("wood", build)


def sage_world():
    world = bpy.data.worlds.new("sage")
    bpy.context.scene.world = world
    world.use_nodes = True
    nt = world.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputWorld")
    bg = nt.nodes.new("ShaderNodeBackground")
    env = nt.nodes.new("ShaderNodeTexEnvironment")
    env.image = bpy.data.images.load(str(HDR))
    bg.inputs["Strength"].default_value = 1.15
    nt.links.new(env.outputs["Color"], bg.inputs["Color"])
    nt.links.new(bg.outputs["Background"], out.inputs["Surface"])


def link_object(mesh, name, material):
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    if material is not None:
        obj.data.materials.append(material)
    return obj


def smooth(obj):
    for poly in obj.data.polygons:
        poly.use_smooth = True


def spin_profile(name, profile, material, steps=160):
    import bmesh

    bm = bmesh.new()
    verts = [bm.verts.new((r, 0.0, z)) for r, z in profile]
    for a, b in zip(verts, verts[1:]):
        bm.edges.new((a, b))
    geom = list(bm.verts) + list(bm.edges)
    bmesh.ops.spin(bm, geom=geom, angle=math.tau, steps=steps, axis=(0, 0, 1), cent=(0, 0, 0))
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=1e-5)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()
    obj = link_object(mesh, name, material)
    smooth(obj)
    return obj


def make_kettle(steel, handle_mat):
    # One body, flat top. The lid is a separate shallow cap, not a second body.
    body = spin_profile(
        "kettleBody",
        [
            (0.000, 0.000),
            (0.044, 0.000),
            (0.054, 0.008),
            (0.059, 0.022),
            (0.059, 0.098),
            (0.055, 0.110),
            (0.048, 0.116),
            (0.000, 0.116),
        ],
        steel,
    )
    lid = spin_profile(
        "kettleLid",
        [
            (0.000, 0.110),
            (0.044, 0.110),
            (0.052, 0.114),
            (0.050, 0.122),
            (0.022, 0.128),
            (0.000, 0.130),
        ],
        steel,
        steps=96,
    )

    bpy.ops.mesh.primitive_uv_sphere_add(segments=48, ring_count=24, radius=0.012, location=(0, 0, 0.136))
    knob = bpy.context.active_object
    knob.name = "kettleKnob"
    knob.scale = (1, 1, 0.62)
    bpy.ops.object.transform_apply(scale=True)
    knob.data.materials.append(handle_mat)
    smooth(knob)

    spout_curve = bpy.data.curves.new("spout", "CURVE")
    spout_curve.dimensions = "3D"
    spout_curve.resolution_u = 24
    spout_curve.bevel_depth = 0.0074
    spout_curve.bevel_resolution = 10
    spout_curve.use_fill_caps = True
    spline = spout_curve.splines.new("BEZIER")
    spline.bezier_points.add(2)
    # Handles are absolute positions. The tip tangent stays nearly horizontal so the
    # neck does not hook downward.
    spout_pts = [
        (Vector((0.030, 0.0, 0.048)), Vector((0.010, 0.0, 0.048)), Vector((0.055, 0.0, 0.058))),
        (Vector((0.098, 0.0, 0.102)), Vector((0.068, 0.0, 0.078)), Vector((0.130, 0.0, 0.126))),
        (Vector(TIP_LOCAL), Vector((0.142, 0.0, 0.128)), Vector((0.192, 0.0, 0.108))),
    ]
    for point, (co, left, right) in zip(spline.bezier_points, spout_pts):
        point.co = co
        point.handle_left_type = "FREE"
        point.handle_right_type = "FREE"
        point.handle_left = left
        point.handle_right = right
    taper_data = bpy.data.curves.new("spoutTaper", "CURVE")
    taper_data.dimensions = "2D"
    ts = taper_data.splines.new("BEZIER")
    ts.bezier_points.add(1)
    ts.bezier_points[0].co = (0, 1.25, 0)
    ts.bezier_points[1].co = (1, 0.78, 0)
    for point in ts.bezier_points:
        point.handle_left_type = "VECTOR"
        point.handle_right_type = "VECTOR"
    taper = bpy.data.objects.new("spoutTaper", taper_data)
    bpy.context.scene.collection.objects.link(taper)
    taper.hide_render = True
    spout_curve.taper_object = taper
    spout = bpy.data.objects.new("spout", spout_curve)
    bpy.context.scene.collection.objects.link(spout)
    spout.data.materials.append(steel)

    handle_curve = bpy.data.curves.new("handle", "CURVE")
    handle_curve.dimensions = "3D"
    handle_curve.bevel_depth = 0.011
    handle_curve.bevel_resolution = 8
    handle_curve.use_fill_caps = True
    handle_curve.resolution_u = 16
    hs = handle_curve.splines.new("BEZIER")
    hs.bezier_points.add(3)
    handle_pts = [
        (Vector((-0.030, 0.0, 0.028)), Vector((0.02, 0, 0)), Vector((-0.02, 0, 0.01))),
        (Vector((-0.086, 0.0, 0.055)), Vector((0.004, 0, -0.02)), Vector((-0.004, 0, 0.02))),
        (Vector((-0.086, 0.0, 0.092)), Vector((-0.004, 0, -0.02)), Vector((0.004, 0, 0.02))),
        (Vector((-0.028, 0.0, 0.108)), Vector((-0.02, 0, -0.006)), Vector((0.02, 0, 0))),
    ]
    for point, (co, left, right) in zip(hs.bezier_points, handle_pts):
        point.co = co
        point.handle_left_type = "FREE"
        point.handle_right_type = "FREE"
        point.handle_left = co + left
        point.handle_right = co + right
    handle = bpy.data.objects.new("handle", handle_curve)
    bpy.context.scene.collection.objects.link(handle)
    handle.data.materials.append(handle_mat)

    root = bpy.data.objects.new("kettle", None)
    bpy.context.scene.collection.objects.link(root)
    tip = bpy.data.objects.new("spoutTip", None)
    bpy.context.scene.collection.objects.link(tip)
    tip.parent = root
    tip.location = TIP_LOCAL
    for part in (body, lid, knob, spout, handle, taper):
        part.parent = root
    return root, tip


def import_cup():
    bpy.ops.import_scene.gltf(filepath=str(TEA))
    cup = bpy.data.objects.get("tea_set_01_cup_small_01")
    saucer = bpy.data.objects.get("tea_set_01_saucer_circular_03")
    if cup is None or saucer is None:
        names = [o.name for o in bpy.data.objects]
        raise RuntimeError(f"cup import failed, objects: {names}")
    root = bpy.data.objects.new("cupRig", None)
    bpy.context.scene.collection.objects.link(root)
    cup.parent = root
    saucer.parent = root
    cup.location = (0, 0, 0.012)
    saucer.location = (0, 0, 0)
    for obj in list(bpy.data.objects):
        if obj.name.startswith("tea_") and obj not in {cup, saucer}:
            bpy.data.objects.remove(obj, do_unlink=True)
    return root, cup


def make_stream(start, end, material):
    curve = bpy.data.curves.new("stream", "CURVE")
    curve.dimensions = "3D"
    curve.resolution_u = 32
    curve.bevel_depth = 0.012
    curve.bevel_resolution = 8
    curve.use_fill_caps = True
    curve.bevel_factor_start = 0
    curve.bevel_factor_end = 1
    spline = curve.splines.new("BEZIER")
    spline.bezier_points.add(2)
    sag = Vector(
        (
            start.x + (end.x - start.x) * 0.5,
            (start.y + end.y) * 0.5,
            (start.z + end.z) * 0.5 - 0.016,
        )
    )
    coords = [start, sag, end]
    for point, co in zip(spline.bezier_points, coords):
        point.co = co
        point.handle_left_type = "AUTO"
        point.handle_right_type = "AUTO"
    taper_data = bpy.data.curves.new("streamTaper", "CURVE")
    taper_data.dimensions = "2D"
    ts = taper_data.splines.new("BEZIER")
    ts.bezier_points.add(2)
    ts.bezier_points[0].co = (0.0, 1.0, 0)
    ts.bezier_points[1].co = (0.5, 1.05, 0)
    ts.bezier_points[2].co = (1.0, 0.88, 0)
    for point in ts.bezier_points:
        point.handle_left_type = "VECTOR"
        point.handle_right_type = "VECTOR"
    taper = bpy.data.objects.new("streamTaper", taper_data)
    bpy.context.scene.collection.objects.link(taper)
    taper.hide_render = True
    curve.taper_object = taper
    obj = bpy.data.objects.new("stream", curve)
    bpy.context.scene.collection.objects.link(obj)
    obj.data.materials.append(material)
    return obj


def make_fill(material, cup_rig):
    bpy.ops.mesh.primitive_cylinder_add(vertices=64, radius=0.027, depth=0.042, location=(0, 0, 0))
    liquid = bpy.context.active_object
    liquid.name = "fill"
    liquid.parent = cup_rig
    liquid.location = (0.0, 0.0, 0.034)
    liquid.data.materials.append(material)
    smooth(liquid)

    rings = []
    for name, radius in (("rippleA", 0.012), ("rippleB", 0.020)):
        bpy.ops.mesh.primitive_torus_add(
            major_radius=radius,
            minor_radius=0.0024,
            major_segments=48,
            minor_segments=12,
            location=(0, 0, 0),
        )
        ring = bpy.context.active_object
        ring.name = name
        ring.parent = cup_rig
        ring.location = (0.0, 0.0, 0.052)
        ring.scale = (1, 1, 0.28)
        bpy.ops.object.transform_apply(scale=True)
        ring.data.materials.append(material)
        smooth(ring)
        rings.append(ring)
    return liquid, rings


def make_table(material):
    bpy.ops.mesh.primitive_cube_add(size=1, location=(0.32, 0.0, -0.02))
    table = bpy.context.active_object
    table.name = "table"
    table.scale = (0.70, 0.46, 0.04)
    bpy.ops.object.transform_apply(scale=True)
    table.data.materials.append(material)
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.uv.smart_project()
    bpy.ops.object.mode_set(mode="OBJECT")
    return table


def animate(kettle, stream, liquid, rings):
    kettle.rotation_euler = (0, 0, 0)
    kettle.keyframe_insert("rotation_euler", frame=1)
    kettle.rotation_euler.y = POUR_ANGLE
    kettle.keyframe_insert("rotation_euler", frame=34)
    kettle.keyframe_insert("rotation_euler", frame=90)
    kettle.rotation_euler.y = 0.08
    kettle.keyframe_insert("rotation_euler", frame=114)

    stream.data.bevel_factor_end = 0.0
    stream.data.keyframe_insert("bevel_factor_end", frame=30)
    stream.data.bevel_factor_end = 1.0
    stream.data.keyframe_insert("bevel_factor_end", frame=52)
    stream.data.keyframe_insert("bevel_factor_end", frame=86)
    stream.data.bevel_factor_start = 0.0
    stream.data.keyframe_insert("bevel_factor_start", frame=86)
    stream.data.bevel_factor_start = 1.0
    stream.data.keyframe_insert("bevel_factor_start", frame=102)
    stream.data.bevel_factor_end = 1.0
    stream.data.keyframe_insert("bevel_factor_end", frame=102)

    liquid.scale = (1, 1, 0.06)
    liquid.location.z = 0.02
    liquid.keyframe_insert("scale", frame=36)
    liquid.keyframe_insert("location", frame=36)
    liquid.scale = (1, 1, 1)
    liquid.location.z = 0.036
    liquid.keyframe_insert("scale", frame=96)
    liquid.keyframe_insert("location", frame=96)

    for ring in rings:
        ring.scale = (0.15, 0.15, 0.3)
        ring.keyframe_insert("scale", frame=36)
        ring.location.z = 0.028
        ring.keyframe_insert("location", frame=36)
    rings[0].scale = (1.05, 1.05, 0.35)
    rings[1].scale = (1.15, 1.15, 0.3)
    for frame in (58, 78, 98):
        for ring in rings:
            ring.keyframe_insert("scale", frame=frame)
            ring.location.z = 0.052
            ring.keyframe_insert("location", frame=frame)
        rings[0].scale = (0.7, 0.7, 0.3) if frame == 78 else (1.1, 1.1, 0.35)
        rings[1].scale = (0.85, 0.85, 0.28) if frame == 78 else (1.2, 1.2, 0.3)


def look_at(obj, target):
    direction = Vector(target) - obj.location
    obj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()


def add_camera(name, location, target, lens, focus):
    data = bpy.data.cameras.new(name)
    data.lens = lens
    data.dof.use_dof = True
    data.dof.focus_object = focus
    data.dof.aperture_fstop = 8
    obj = bpy.data.objects.new(name, data)
    bpy.context.scene.collection.objects.link(obj)
    obj.location = location
    look_at(obj, target)
    return obj


def add_lights():
    key_data = bpy.data.lights.new("key", "AREA")
    key_data.energy = 22
    key_data.size = 0.55
    key_data.color = (1, 0.97, 0.93)
    key = bpy.data.objects.new("key", key_data)
    bpy.context.scene.collection.objects.link(key)
    key.location = (0.55, -0.55, 0.72)
    look_at(key, Vector((0.28, 0, 0.08)))

    fill_data = bpy.data.lights.new("fill", "AREA")
    fill_data.energy = 8
    fill_data.size = 1.1
    fill_data.color = (0.94, 0.97, 0.96)
    fill = bpy.data.objects.new("fill", fill_data)
    bpy.context.scene.collection.objects.link(fill)
    fill.location = (-0.15, -0.35, 0.48)
    look_at(fill, Vector((0.28, 0, 0.08)))


def configure_render(scene):
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = SAMPLES
    scene.cycles.use_adaptive_sampling = True
    scene.cycles.adaptive_threshold = 0.035
    scene.cycles.use_denoising = True
    scene.cycles.denoiser = "OPENIMAGEDENOISE"
    scene.cycles.use_animated_seed = False
    scene.cycles.max_bounces = 8
    scene.cycles.diffuse_bounces = 3
    scene.cycles.glossy_bounces = 3
    scene.cycles.transmission_bounces = 8
    scene.cycles.transparent_max_bounces = 8
    scene.view_settings.view_transform = "AgX"
    scene.view_settings.look = "None"
    scene.view_settings.exposure = 0.05
    scene.render.fps = 24
    scene.frame_start = 1
    scene.frame_end = 120
    scene.render.image_settings.file_format = "WEBP"
    scene.render.image_settings.quality = 80
    scene.render.film_transparent = True
    scene.render.threads = 4


def render_camera(scene, cam, folder, width, height):
    scene.camera = cam
    scene.render.resolution_x = width
    scene.render.resolution_y = height
    scene.render.resolution_percentage = 100
    folder.mkdir(parents=True, exist_ok=True)
    frames = arg_frames()
    if frames:
        for frame in frames:
            scene.frame_set(frame)
            scene.render.filepath = str(folder / f"frame_{frame:04d}")
            bpy.ops.render.render(write_still=True)
        return
    scene.render.filepath = str(folder / "frame_")
    scene.frame_start = int(arg_value("--start", "1"))
    scene.frame_end = int(arg_value("--end", "120"))
    bpy.ops.render.render(animation=True)


def main():
    clean_scene()
    sage_world()
    steel = steel_material()
    handle = handle_material()
    coffee = liquid_material()
    wood = wood_material()

    cup_rig, cup = import_cup()
    cup_rig.location = (0.40, 0.0, 0.0)
    kettle, tip = make_kettle(steel, handle)
    kettle.location = (0.18, 0.0, 0.0)
    make_table(wood)

    kettle.rotation_euler.y = POUR_ANGLE
    bpy.context.view_layer.update()
    tip_world = tip.matrix_world.translation.copy()
    rim_z = max((cup.matrix_world @ v.co).z for v in cup.data.vertices)
    mouth = Vector((cup_rig.matrix_world.translation.x, cup_rig.matrix_world.translation.y, rim_z - 0.016))
    print("SPOUT_TIP", tuple(round(v, 4) for v in tip_world))
    print("CUP_MOUTH", tuple(round(v, 4) for v in mouth), "RIM", round(rim_z, 4))
    stream = make_stream(tip_world, mouth, coffee)
    liquid, rings = make_fill(coffee, cup_rig)
    animate(kettle, stream, liquid, rings)

    # Negative shift_x moves the still life into the right half, leaving the
    # left side empty for the headline. The cup stays fully inside the frame.
    cam_d = add_camera(
        "cameraDesktop",
        Vector((0.30, -1.28, 0.50)),
        Vector((0.32, 0.0, 0.06)),
        52,
        cup_rig,
    )
    cam_d.data.shift_x = -0.10
    # High camera plus a downward shift keeps the portrait headline in empty sage.
    cam_m = add_camera(
        "cameraMobile",
        Vector((0.32, -0.86, 0.72)),
        Vector((0.32, 0.0, 0.07)),
        38,
        cup_rig,
    )
    cam_m.data.shift_y = 0.08
    add_lights()

    scene = bpy.context.scene
    configure_render(scene)
    which = arg_value("--camera", "both")
    if which in ("both", "desktop"):
        render_camera(scene, cam_d, OUT / "desktop", 1280, 720)
    if which in ("both", "mobile"):
        render_camera(scene, cam_m, OUT / "mobile", 720, 1280)
    print("DONE")


if __name__ == "__main__":
    main()
