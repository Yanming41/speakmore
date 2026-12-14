/*
 * SPDX-FileCopyrightText: 2026 SpeakMore contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

package com.osfans.trime.speakmore

import com.osfans.trime.daemon.RimeDaemon
import com.osfans.trime.daemon.launchOnReady
import com.osfans.trime.data.base.DataManager
import com.osfans.trime.data.theme.ThemeManager
import timber.log.Timber
import java.io.File

/**
 * Installs a self-contained 14-key (shuangjian) <-> 26-key English (en26) <-> number/schema
 * theme patch into Trime's userDataDir without needing ADB.
 *
 * Fixes:
 * 1. Eliminates literal "Keyboard_defaulten" ("饿boad_defaulten") typing when preset key is missing.
 * 2. Adds a matching steel-blue 26-key English layout (`en26`) whose bottom row mirrors the 14-key layout
 *    and returns cleanly to `.default` (14-key for shuangjian, 26-key for rime_ice/luna_pinyin).
 * 3. Overrides `space_R2` and `Keyboard_default` to `.default` so `letter`, `number`, and `symbols`
 *    never jump to `fbj` or strand 14-key users on a 26-key Chinese layout.
 * 4. Sets `ascii_keyboard: en26` on `shuangjian` so toggling ascii_mode switches to 26-key English.
 */
object ShuangjianThemeInstaller {
    private const val MARKER = "# speakmore-14key-v9-fast"

    private val MANAGED_DICT_NAMES = listOf(
        "speakmore_personal_cn",
        "speakmore_personal_en",
        "speakmore_hotwords",
        "speakmore_hotwords_en",
    )

    private val RIME_ICE_SYNC_DICT = """
# Rime dictionary (auto-managed by SpeakMore Hub)
# encoding: utf-8
---
name: rime_ice_sync
version: "2026-sync"
sort: by_weight
import_tables:
  - rime_ice
  - speakmore_personal_cn
  - speakmore_hotwords
...
""".trimIndent() + "\n"

    private val MELT_ENG_SYNC_DICT = """
# Rime dictionary (auto-managed by SpeakMore Hub)
# encoding: utf-8
---
name: melt_eng_sync
version: "2026-sync"
sort: by_weight
import_tables:
  - melt_eng
  - speakmore_personal_en
  - speakmore_hotwords_en
...
""".trimIndent() + "\n"

    private val RIME_ICE_CUSTOM_YAML = """
# Auto-managed by SpeakMore Hub 3-Platform Rime Sync
patch:
  translator/dictionary: rime_ice_sync
  melt_eng/dictionary: melt_eng_sync
""".trimIndent() + "\n"

    private val MELT_ENG_CUSTOM_YAML = """
# Auto-managed by SpeakMore Hub 3-Platform Rime Sync
patch:
  translator/dictionary: melt_eng_sync
""".trimIndent() + "\n"

    private val MELT_ENG_SHUANGJIAN_SCHEMA = """
$MARKER
# 14 键双键折叠英文（挂在 shuangjian 次翻译器，同时包含三端个人英文词 + 每周热词，不影响 26 键方案）
schema:
  schema_id: melt_eng_shuangjian
  name: 双键英文
  version: "1.1"
  description: 仿讯飞 14 键直接中英混输（drive/google/claude 等）

engine:
  processors:
    - speller
    - selector
    - navigator
    - express_editor
  segmentors:
    - abc_segmentor
    - fallback_segmentor
  translators:
    - table_translator

speller:
  alphabet: "qetuoadgjlzcbm"
  delimiter: " '"
  algebra:
    - xform/[^a-zA-Z]//
    - xlit/ABCDEFGHIJKLMNOPQRSTUVWXYZ/abcdefghijklmnopqrstuvwxyz/
    - erase/^.{1,2}${'$'}/
    - xlit/wryipsfhkxvn/qetuoadgjzcb/

translator:
  dictionary: melt_eng_sync
  prism: melt_eng_shuangjian
  enable_sentence: false
  enable_user_dict: false
""".trimIndent() + "\n"

    private val SHUANGJIAN_RIME_ICE_SCHEMA = """
$MARKER
# 双键（仿讯飞 14 键）：Q W | E R | T Y | U I | O P / A S | D F | G H | J K | L / ' | Z X | C V | B N | M
# v9 极速版：零 Lua 滤镜开销 + 精简高频词库（shuangjian_sync，不含 40MB tencent 冗余库）+ 14 键直打英文（melt_eng_shuangjian）
__include: rime_ice.schema.yaml:/

schema:
  schema_id: shuangjian
  name: 双键拼音
  version: "0.6"
  description: 仿讯飞双键（14 键极速版，支持三端同步中英混输与热词），基于雾凇核心词库
  dependencies:
    - melt_eng_shuangjian

# 覆盖 rime_ice 的重型 Lua 引擎，只保留纯 C++ 核心链路，杜绝每次按键卡顿
engine:
  processors:
    - ascii_composer
    - recognizer
    - key_binder
    - speller
    - punctuator
    - selector
    - navigator
    - express_editor
  segmentors:
    - ascii_segmentor
    - matcher
    - abc_segmentor
    - punct_segmentor
    - fallback_segmentor
  translators:
    - punct_translator
    - table_translator@custom_phrase
    - script_translator
    - table_translator@melt_eng
  filters:
    - uniquifier

translator:
  dictionary: shuangjian_sync
  prism: shuangjian
  initial_quality: 1.2
  spelling_hints: 0
  always_show_comments: false
  max_sentences: 2
  enable_completion: false
  comment_format: []

melt_eng:
  dictionary: melt_eng_sync
  prism: melt_eng_shuangjian
  enable_sentence: false
  enable_user_dict: false
  enable_completion: false
  initial_quality: 1.2
  comment_format:
    - xform/.*//

speller:
  alphabet: "qetuoadgjlzcbm'"
  initials: qetuoadgjlzcbm
  delimiter: " '"
  algebra:
    - erase/^m${'$'}/
    - erase/^hm${'$'}/
    - erase/^n${'$'}/
    - erase/^ng${'$'}/
    - abbrev/^([a-z]).+${'$'}/${'$'}1/
    - abbrev/^([zcs]h).+${'$'}/${'$'}1/
    - derive/^([nl])ve${'$'}/${'$'}1ue/
    - derive/^([jqxy])u/${'$'}1v/
    - derive/un${'$'}/uen/
    - derive/ui${'$'}/uei/
    - derive/iu${'$'}/iou/
    # 12 对 12 精确折叠：w->q, r->e, y->t, i->u, p->o, s->a, f->d, h->g, k->j, x->z, v->c, n->b
    - xlit/wryipsfhkxvn/qetuoadgjzcb/
""".trimIndent() + "\n"

    private val CUSTOM_YAML = """
$MARKER
patch:
  "style/horizontal_gap": 5
  "style/vertical_gap": 11
  "style/round_corner": 6
  "style/key_text_size": 19
  "style/key_long_text_size": 16
  "style/symbol_text_size": 10
  "preset_color_schemes/default/key_text_color": 0xff2d527c
  "preset_color_schemes/default/th1": 0xff2d527c
  "preset_color_schemes/default/th2": 0xff2d527c
  "preset_color_schemes/default/th3": 0xff2d527c
  "preset_color_schemes/default/th4": 0xff2d527c
  "preset_color_schemes/default/tkg": 0xff2d527c
  "preset_color_schemes/default/hilited_key_text_color": 0xff2d527c
  "preset_color_schemes/default/hilited_text_color": 0xff2d527c
  "preset_color_schemes/default/candidate_text_color": 0xff2d527c
  "preset_color_schemes/default/label_color": 0xff3266a0
  "preset_color_schemes/default/key_symbol_color": 0xff6e7b8b
  "preset_color_schemes/default/comment_text_color": 0xff6e7b8b
  "preset_color_schemes/default/text_color": 0xff3266a0

  # Self-contained preset_keys (never fall back to literal key name text)
  "preset_keys/SpeakMoreHold":
    label: "按住说话"
    command: speakmore_hold
  "preset_keys/SpeakMoreToggle":
    label: "语音"
    command: speakmore_toggle
  "preset_keys/SpeakMoreSettings":
    label: "设置"
    command: speakmore_settings
  "preset_keys/Keyboard_en26":
    label: "中/英"
    functional: false
    send: Eisu_toggle
    select: en26
  "preset_keys/Keyboard_defaulten":
    label: "EN"
    functional: false
    send: Eisu_toggle
    select: en26
  "preset_keys/Keyboard_cn":
    label: "中/英"
    functional: false
    send: Eisu_toggle
    select: .default
  "preset_keys/space_R2":
    label: "中"
    functional: false
    send: Eisu_toggle
    select: .default
  "preset_keys/Keyboard_default":
    label: "返回"
    functional: false
    send: Eisu_toggle
    select: .default

  # 14-key Chinese (shuangjian) with ascii_keyboard -> en26
  "preset_keyboards/shuangjian":
    name: 双键
    ascii_mode: 0
    ascii_keyboard: en26
    width: 20
    height: 55
    lock: true
    keys:
      # Row 1: QW | ER | TY | UI | OP
      - {click: q, label: "QW", long_click: "1", key_back_color: bh1, key_text_color: th1, width: 20}
      - {click: e, label: "ER", long_click: "2", key_back_color: bh1, key_text_color: th1, width: 20}
      - {click: t, label: "TY", long_click: "3", key_back_color: bh1, key_text_color: th1, width: 20}
      - {click: u, label: "UI", long_click: "4", key_back_color: bh1, key_text_color: th1, width: 20}
      - {click: o, label: "OP", long_click: "5", key_back_color: bh1, key_text_color: th1, width: 20}
      # Row 2: AS | DF | GH | JK | L
      - {click: a, label: "AS", long_click: "6", key_back_color: bh2, key_text_color: th2, width: 20}
      - {click: d, label: "DF", long_click: "7", key_back_color: bh2, key_text_color: th2, width: 20}
      - {click: g, label: "GH", long_click: "8", key_back_color: bh2, key_text_color: th2, width: 20}
      - {click: j, label: "JK", long_click: "9", key_back_color: bh2, key_text_color: th2, width: 20}
      - {click: l, label: "L", long_click: "0", key_back_color: bh2, key_text_color: th2, width: 20}
      # Row 3: ' | ZX | CV | BN | M | 退格
      - {click: apostrophe, label: "'", key_back_color: bgn, key_text_color: tgn, key_text_size: 17, width: 12}
      - {click: z, label: "ZX", long_click: "~", key_back_color: bh3, key_text_color: th3, width: 18}
      - {click: c, label: "CV", long_click: "!", key_back_color: bh3, key_text_color: th3, width: 18}
      - {click: b, label: "BN", long_click: "@", key_back_color: bh3, key_text_color: th3, width: 18}
      - {click: m, label: "M", long_click: "?", key_back_color: bh3, key_text_color: th3, width: 14}
      - {click: BackSpace, label: "退格", key_back_color: bbs, key_text_color: tbs, key_text_size: 16, width: 20}
      # Row 4: 123(长按方案菜单) | ， | 空格(长按说话) | 。 | 语音(长按设置) | 中/英(长按切输入法) | 完成
      - {click: Keyboard_number, label: "123", long_click: Menu, key_text_size: 15, key_back_color: bgn, key_text_color: tgn, width: 12}
      - {click: ",", label: "，", long_click: Keyboard_symbols, key_text_size: 17, key_back_color: bh4, key_text_color: th4, width: 10}
      - {click: space, label: "空格", long_click: SpeakMoreHold, swipe_left: Left, swipe_right: Right, key_text_size: 15, key_back_color: bkg, key_text_color: tkg, width: 26}
      - {click: ".", label: "。", long_click: "？", key_text_size: 17, key_back_color: bh4, key_text_color: th4, width: 10}
      - {click: SpeakMoreToggle, label: "语音", long_click: SpeakMoreSettings, key_text_size: 15, key_back_color: bgn, key_text_color: tgn, width: 13}
      - {click: Keyboard_en26, label: "中/英", long_click: IME_switch, key_text_size: 14, key_back_color: bgn, key_text_color: tgn, width: 14}
      - {click: Return, composing: Return1, label: "完成", key_text_size: 15, key_back_color: benter, key_text_color: tenter, width: 15}

  # Matching 26-key English layout with identical bottom row & clean return to .default
  "preset_keyboards/en26":
    name: 英文26键
    ascii_mode: 1
    width: 10
    height: 55
    lock: false
    keys:
      - {click: q, long_click: "1", key_back_color: bh1, key_text_color: th1}
      - {click: w, long_click: "2", key_back_color: bh1, key_text_color: th1}
      - {click: e, long_click: "3", key_back_color: bh1, key_text_color: th1}
      - {click: r, long_click: "4", key_back_color: bh1, key_text_color: th1}
      - {click: t, long_click: "5", key_back_color: bh1, key_text_color: th1}
      - {click: y, long_click: "6", key_back_color: bh1, key_text_color: th1}
      - {click: u, long_click: "7", key_back_color: bh1, key_text_color: th1}
      - {click: i, long_click: "8", key_back_color: bh1, key_text_color: th1}
      - {click: o, long_click: "9", key_back_color: bh1, key_text_color: th1}
      - {click: p, long_click: "0", key_back_color: bh1, key_text_color: th1}
      - {width: 5, key_back_color: bh2, key_text_color: th2}
      - {click: a, long_click: "@", key_back_color: bh2, key_text_color: th2}
      - {click: s, long_click: "#", key_back_color: bh2, key_text_color: th2}
      - {click: d, long_click: "$", key_back_color: bh2, key_text_color: th2}
      - {click: f, long_click: "%", key_back_color: bh2, key_text_color: th2}
      - {click: g, long_click: "&", key_back_color: bh2, key_text_color: th2}
      - {click: h, long_click: "-", key_back_color: bh2, key_text_color: th2}
      - {click: j, long_click: "+", key_back_color: bh2, key_text_color: th2}
      - {click: k, long_click: "(", key_back_color: bh2, key_text_color: th2}
      - {click: l, long_click: ")", key_back_color: bh2, key_text_color: th2}
      - {width: 5, key_back_color: bh2, key_text_color: th2}
      - {click: Shift_L, label: "⇧", width: 15, hilited_key_back_color: benter, key_back_color: bbs, key_text_color: tbs}
      - {click: z, long_click: "*", key_back_color: bh3, key_text_color: th3}
      - {click: x, long_click: "'", key_back_color: bh3, key_text_color: th3}
      - {click: c, long_click: "\"", key_back_color: bh3, key_text_color: th3}
      - {click: v, long_click: ":", key_back_color: bh3, key_text_color: th3}
      - {click: b, long_click: ";", key_back_color: bh3, key_text_color: th3}
      - {click: n, long_click: "!", key_back_color: bh3, key_text_color: th3}
      - {click: m, long_click: "?", key_back_color: bh3, key_text_color: th3}
      - {click: BackSpace, label: "退格", width: 15, key_text_size: 15, key_back_color: bbs, key_text_color: tbs}
      - {click: Keyboard_number, label: "123", long_click: Menu, key_text_size: 15, key_back_color: bgn, key_text_color: tgn, width: 12}
      - {click: ",", label: ",", long_click: Keyboard_symbols, key_text_size: 17, key_back_color: bh4, key_text_color: th4, width: 10}
      - {click: space, label: "EN", long_click: SpeakMoreHold, swipe_left: Left, swipe_right: Right, key_text_size: 15, key_back_color: bkg, key_text_color: tkg, width: 26}
      - {click: ".", label: ".", long_click: "/", key_text_size: 17, key_back_color: bh4, key_text_color: th4, width: 10}
      - {click: SpeakMoreToggle, label: "语音", long_click: SpeakMoreSettings, key_text_size: 15, key_back_color: bgn, key_text_color: tgn, width: 13}
      - {click: Keyboard_cn, label: "英/中", long_click: IME_switch, key_text_size: 14, key_back_color: bgn, key_text_color: tgn, width: 14}
      - {click: Return, label: "完成", key_text_size: 15, key_back_color: benter, key_text_color: tenter, width: 15}
""".trimIndent() + "\n"

    private fun parseImportTables(dictFile: File, fallback: List<String>): List<String> {
        if (!dictFile.exists()) return fallback
        val tables = mutableListOf<String>()
        var inImports = false
        runCatching {
            dictFile.forEachLine(Charsets.UTF_8) { raw ->
                val line = raw.trim()
                if (line == "...") return@forEachLine
                if (line.startsWith("import_tables:")) {
                    inImports = true
                    return@forEachLine
                }
                if (inImports) {
                    if (line.startsWith("- ")) {
                        val item = line.removePrefix("- ").substringBefore("#").trim()
                        if (item.isNotEmpty()) tables += item
                    } else if (line.isNotEmpty() && !line.startsWith("#") && ":" in line) {
                        inImports = false
                    }
                }
            }
        }
        return tables.ifEmpty { fallback }
    }

    private fun buildSyncDictYaml(name: String, tables: List<String>): String {
        val body = tables.distinct().joinToString("\n") { "  - $it" }
        return "# Rime dictionary (auto-managed by SpeakMore Hub)\n" +
            "# encoding: utf-8\n" +
            "---\n" +
            "name: $name\n" +
            "version: \"2026-sync\"\n" +
            "sort: by_weight\n" +
            "import_tables:\n" +
            "$body\n" +
            "...\n"
    }

    /** Ensures stub dicts + rime_ice_sync / melt_eng_sync wrapper files exist when rime_ice is installed. */
    fun ensureSyncWrappers(): Boolean {
        val dir = DataManager.userDataDir.apply { mkdirs() }
        val shared = DataManager.sharedDataDir
        val hasRimeIce = File(dir, "rime_ice.schema.yaml").exists() || File(shared, "rime_ice.schema.yaml").exists()
        val hasMeltEng = File(dir, "melt_eng.dict.yaml").exists() || File(shared, "melt_eng.dict.yaml").exists()
        if (!hasRimeIce || !hasMeltEng) return false

        var changed = false
        for (name in MANAGED_DICT_NAMES) {
            val f = File(dir, "$name.dict.yaml")
            if (!f.exists()) {
                f.writeText(
                    "# Rime dictionary (placeholder until first Hub sync)\n# encoding: utf-8\n---\nname: $name\nversion: \"0\"\nsort: by_weight\n...\n",
                    Charsets.UTF_8,
                )
                changed = true
            }
        }
        val cnBase = parseImportTables(
            File(dir, "rime_ice.dict.yaml").takeIf { it.exists() } ?: File(shared, "rime_ice.dict.yaml"),
            listOf("cn_dicts/8105", "cn_dicts/base", "cn_dicts/ext", "cn_dicts/tencent", "cn_dicts/others"),
        )
        val enBase = parseImportTables(
            File(dir, "melt_eng.dict.yaml").takeIf { it.exists() } ?: File(shared, "melt_eng.dict.yaml"),
            listOf("en_dicts/en_ext", "en_dicts/en"),
        )
        // 14 键专用极速词库：去掉 40MB+ 的 cn_dicts/tencent 与冷僻 ext，保留常用字表 + 核心高频词 + 杂项 + 三端个人词 + 1.85 万热词
        val shuangjianCnBase = cnBase.filterNot { it.endsWith("/tencent") || it.endsWith("/ext") }
            .ifEmpty { listOf("cn_dicts/8105", "cn_dicts/base", "cn_dicts/others") }
        val wrappers = mapOf(
            "shuangjian_sync.dict.yaml" to buildSyncDictYaml(
                "shuangjian_sync",
                shuangjianCnBase + listOf("speakmore_personal_cn", "speakmore_hotwords"),
            ),
            "rime_ice_sync.dict.yaml" to buildSyncDictYaml(
                "rime_ice_sync",
                cnBase + listOf("speakmore_personal_cn", "speakmore_hotwords"),
            ),
            "melt_eng_sync.dict.yaml" to buildSyncDictYaml(
                "melt_eng_sync",
                enBase + listOf("speakmore_personal_en", "speakmore_hotwords_en"),
            ),
            "rime_ice.custom.yaml" to RIME_ICE_CUSTOM_YAML,
            "melt_eng.custom.yaml" to MELT_ENG_CUSTOM_YAML,
        )
        for ((fname, content) in wrappers) {
            val f = File(dir, fname)
            val prev = if (f.exists()) runCatching { f.readText(Charsets.UTF_8) }.getOrNull() else null
            if (prev != content) {
                f.writeText(content, Charsets.UTF_8)
                changed = true
            }
        }
        return changed
    }

    fun writePatchFiles(): Pair<List<File>, Boolean> {
        val dir = DataManager.userDataDir.apply { mkdirs() }
        val shared = DataManager.sharedDataDir
        val targets = listOf("tongwenfeng.trime.custom.yaml", "trime.custom.yaml")
        val written = mutableListOf<File>()
        for (name in targets) {
            val f = File(dir, name)
            f.writeText(CUSTOM_YAML, Charsets.UTF_8)
            written += f
        }
        // Enable 14-key mixed English typing + 3-platform synced dicts when rime_ice + melt_eng exist on device
        var mixedEngInstalled = false
        val hasRimeIce = File(dir, "rime_ice.schema.yaml").exists() || File(shared, "rime_ice.schema.yaml").exists()
        val hasMeltEng = File(dir, "melt_eng.dict.yaml").exists() || File(shared, "melt_eng.dict.yaml").exists()
        if (hasRimeIce && hasMeltEng) {
            ensureSyncWrappers()
            val engSchema = File(dir, "melt_eng_shuangjian.schema.yaml")
            engSchema.writeText(MELT_ENG_SHUANGJIAN_SCHEMA, Charsets.UTF_8)
            written += engSchema

            val sjSchema = File(dir, "shuangjian.schema.yaml")
            sjSchema.writeText(SHUANGJIAN_RIME_ICE_SCHEMA, Charsets.UTF_8)
            written += sjSchema
            mixedEngInstalled = true
        }
        return written to mixedEngInstalled
    }

    fun redeployRimeOnly() {
        val active = RimeDaemon.getFirstSessionOrNull()
        if (active != null) {
            active.launchOnReady { api -> api.deploy(skipImport = true) }
        } else {
            RimeDaemon.restartRime(fullCheck = true)
        }
    }

    /** Automatically repairs legacy theme/schema patch (v4/v5) to v6 (en26 + 14-key mixed English). */
    fun repairIfLegacy(): Boolean {
        val f = File(DataManager.userDataDir, "tongwenfeng.trime.custom.yaml")
        if (!f.exists()) return false
        val text = runCatching { f.readText(Charsets.UTF_8) }.getOrNull() ?: return false
        if (text.contains(MARKER)) return false
        if (!text.contains("preset_keyboards/shuangjian")) return false
        return runCatching {
            writePatchFiles()
            redeployAndReloadTheme()
            Timber.i("SpeakMore auto-repaired legacy shuangjian theme/schema -> v6 (en26 + en14)")
            true
        }.getOrElse {
            Timber.w(it, "SpeakMore auto-repair shuangjian theme failed")
            false
        }
    }

    fun installAndRedeploy(): String {
        val (_, mixedEng) = writePatchFiles()
        redeployAndReloadTheme()
        return if (mixedEng) {
            "✓ 已修复 14 键直接中英混输（drive/google 等）+ 26 键英文 + 123 返回，并已触发重新部署"
        } else {
            "✓ 已修复 14 键 ↔ 26 键英文与 123 返回并重新部署（未检测到雾凇 melt_eng 词库，跳过 14 键混输）"
        }
    }

    private fun redeployAndReloadTheme() {
        val active = RimeDaemon.getFirstSessionOrNull()
        if (active != null) {
            active.launchOnReady { api ->
                api.deploy(skipImport = true)
                runCatching { ThemeManager.selectTheme("tongwenfeng.trime") }
                    .onFailure { Timber.w(it, "ThemeManager.selectTheme(tongwenfeng.trime) failed") }
            }
        } else {
            RimeDaemon.restartRime(fullCheck = true)
            runCatching { ThemeManager.selectTheme("tongwenfeng.trime") }
                .onFailure { Timber.w(it, "ThemeManager.selectTheme(tongwenfeng.trime) failed") }
        }
    }
}
