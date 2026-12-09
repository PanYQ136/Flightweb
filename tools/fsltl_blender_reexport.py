"""
fsltl_blender_reexport.py — 用 Blender 官方 glTF 导出器（Khronos glTF-Blender-IO）重导标准 glTF 2.0

背景（实测 + 官方文档）：
  FSLTL 的 LOD0 glTF 由 MSFS Package Builder 编译产出，含 NORMAL=VEC4/BYTE、COLOR_0 未归一化、
  MSFT_texture_dds 扩展等非标准项。Cesium / three.js / 通用查看器都会拒读。
  MSFS 官方 Blender 插件（Asobo Multi-Exporter）官方声明：只支持 Blender 3.3/3.6/4.2/4.5 LTS，
  且"不能导入用 Package Builder 编译过的 glTF"——所以同类文件只能用 Blender 官方导出器转身。

流程：
  1) 先用 tools/fsltl-normalize.mjs 把源文件修成"Blender 能读的 glTF"（只为过导入器，不追求最终质量）
  2) 本脚本导入 → 用 Blender 官方导出器写成标准 glTF 2.0（不含任何扩展、不含内嵌贴图）
  3) 贴图运行时由 CustomShader 外部采样（对应工程 liveryMode: 'shader'）

用法（无头）：
  blender.exe --background --factory-startup --python fsltl_blender_reexport.py -- <in.glb> <out.glb> [--embed-texture]

导出参数（对齐用户要求）：
  export_animation_mode='ACTIONS'   → Animation mode = Actions
  export_force_sampling=True        → Always Sample Animations（17 条动画不丢）
  export_image_format='NONE'        → 不内嵌贴图（体积小，换涂装只换 PNG）
  export_yup=True                   → 标准 glTF 右手 Y-up
"""
import bpy
import sys
import os


def argv_after_ddash():
    if "--" in sys.argv:
        return sys.argv[sys.argv.index("--") + 1:]
    return []


def main():
    args = argv_after_ddash()
    if len(args) < 2:
        print("USAGE: ... -- <in.glb> <out.glb> [--embed-texture]")
        return
    src, dst = args[0], args[1]
    embed = "--embed-texture" in args

    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=src)

    meshes = [o for o in bpy.data.objects if o.type == "MESH"]
    actions = len(bpy.data.actions)
    imgs = [(i.name, i.size[0], i.size[1]) for i in bpy.data.images if i.name != "Render Result"]
    print("IMPORT_OK meshes=%d actions=%d images=%s" % (len(meshes), actions, imgs))

    # 贴图缺失会让材质退化成 4x4 占位图；这里显式检查，避免静默降级
    missing = [n for (n, w, h) in imgs if w <= 4 and h <= 4]
    if missing:
        print("WARN_PLACEHOLDER_TEXTURE %s" % missing)

    os.makedirs(os.path.dirname(dst), exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=dst,
        export_format="GLB",
        export_animations=True,
        export_animation_mode="ACTIONS",
        export_force_sampling=True,
        export_texcoords=True,
        export_normals=True,
        export_tangents=False,          # 不加自定义切线（MSFS 口径也不支持）
        export_materials="EXPORT",
        export_image_format="AUTO" if embed else "NONE",
        export_yup=True,
        export_apply=False,
        use_selection=False,
    )
    print("EXPORT_OK %s %.2fMB" % (dst, os.path.getsize(dst) / 1024 / 1024))


main()
