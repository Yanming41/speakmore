/*
 * SPDX-FileCopyrightText: 2026 SpeakMore contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

package com.osfans.trime.speakmore

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.RadioGroup
import android.widget.TextView
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.widget.SwitchCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import com.osfans.trime.R
import timber.log.Timber
import kotlin.concurrent.thread

class SpeakMoreSettingsActivity : AppCompatActivity() {
    private lateinit var settings: SpeakMoreSettings
    private lateinit var store: SampleStore
    private lateinit var state: TextView
    private lateinit var activeSummary: TextView
    private lateinit var result: TextView
    private lateinit var vertexSaField: EditText

    private lateinit var streamGroup: RadioGroup
    private lateinit var s2wGroup: RadioGroup
    private lateinit var holdSpaceSwitch: SwitchCompat
    private lateinit var liveComposingSwitch: SwitchCompat
    private lateinit var liveS2wSwitch: SwitchCompat
    private lateinit var geminiCleanSwitch: SwitchCompat

    private lateinit var asrField: EditText
    private lateinit var syncUrlField: EditText
    private lateinit var syncTokenField: EditText
    private lateinit var keyField: EditText
    private lateinit var vertexLocationField: EditText
    private lateinit var modelField: EditText
    private lateinit var fallbackField: EditText
    private lateinit var anchorField: EditText
    private lateinit var dictionaryField: EditText

    private var updatingUi = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_speakmore_settings)
        val rootView = findViewById<View>(R.id.speakmore_scroll_root)
        ViewCompat.setOnApplyWindowInsetsListener(rootView) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }

        settings = SpeakMoreSettings(this)
        store = SampleStore(this)
        state = findViewById(R.id.speakmore_setup_state)
        activeSummary = findViewById(R.id.speakmore_active_summary)
        result = findViewById(R.id.speakmore_save_result)

        streamGroup = findViewById(R.id.speakmore_stream_group)
        s2wGroup = findViewById(R.id.speakmore_s2w_group)
        holdSpaceSwitch = findViewById(R.id.speakmore_hold_space)
        liveComposingSwitch = findViewById(R.id.speakmore_live_composing)
        liveS2wSwitch = findViewById(R.id.speakmore_live_s2w)
        geminiCleanSwitch = findViewById(R.id.speakmore_gemini_clean)

        asrField = findViewById(R.id.speakmore_asr_url)
        syncUrlField = findViewById(R.id.speakmore_sync_url)
        syncTokenField = findViewById(R.id.speakmore_sync_token)
        keyField = findViewById(R.id.speakmore_key)
        vertexSaField = findViewById(R.id.speakmore_vertex_sa_json)
        vertexLocationField = findViewById(R.id.speakmore_vertex_location)
        modelField = findViewById(R.id.speakmore_model)
        fallbackField = findViewById(R.id.speakmore_fallback_model)
        anchorField = findViewById(R.id.speakmore_anchor_mode)
        dictionaryField = findViewById(R.id.speakmore_dictionary)

        loadSettingsIntoUi()

        // Instant save when user taps any radio option or toggle switch
        streamGroup.setOnCheckedChangeListener { _, _ ->
            if (updatingUi) return@setOnCheckedChangeListener
            val mode = selectedStreamMode()
            settings.streamMode = mode
            if (mode != "gemini_direct" && settings.asrUrl.isEmpty()) {
                settings.asrUrl = DEFAULT_3080_ASR_URL
                asrField.setText(DEFAULT_3080_ASR_URL)
            }
            updateS2wEnabledState()
            refreshState()
            result.text = "已切换识别引擎：${streamModeLabel(mode)}"
        }

        s2wGroup.setOnCheckedChangeListener { _, _ ->
            if (updatingUi) return@setOnCheckedChangeListener
            val backend = selectedS2wBackend()
            settings.s2wBackend = backend
            refreshState()
            result.text = "已切换口语润色：${s2wBackendLabel(backend)}"
        }

        holdSpaceSwitch.setOnCheckedChangeListener { _, checked ->
            if (!updatingUi) settings.holdSpaceToSpeak = checked
        }
        liveComposingSwitch.setOnCheckedChangeListener { _, checked ->
            if (!updatingUi) settings.liveComposing = checked
        }
        liveS2wSwitch.setOnCheckedChangeListener { _, checked ->
            if (!updatingUi) settings.liveS2w = checked
        }
        geminiCleanSwitch.setOnCheckedChangeListener { _, checked ->
            if (!updatingUi) settings.geminiCleanFillers = checked
        }

        // Quick action buttons
        findViewById<Button>(R.id.speakmore_grant_mic).setOnClickListener {
            requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), 1)
        }

        findViewById<Button>(R.id.speakmore_ping_3080).setOnClickListener { btn ->
            val url = asrField.text.toString().trim().ifEmpty { DEFAULT_3080_ASR_URL }
            btn.isEnabled = false
            result.text = "正在连接 3080 ($url)..."
            thread {
                val msg = runCatching { RemoteStreamClient.pingHealth(url) }
                    .getOrElse { "3080 连接失败：${it.message}（请检查手机 Tailscale）" }
                runOnUiThread {
                    btn.isEnabled = true
                    result.text = msg
                }
            }
        }

        // Self-hosted OTA update check & one-tap install via 3080 Hub (:8795)
        val updateBtn = findViewById<Button>(R.id.speakmore_check_update)
        updateBtn.text = "🔄 检查并自动安装更新（当前 ${AppUpdater.CURRENT_VERSION_NAME}）"
        var pendingRelease: AppUpdater.ReleaseInfo? = null

        fun startDownloadAndInstall(info: AppUpdater.ReleaseInfo) {
            val hubUrl = syncUrlField.text.toString().trim().ifEmpty { settings.syncUrl }.ifEmpty { DEFAULT_3080_SYNC_URL }
            val tok = settings.syncToken.orEmpty()
            updateBtn.isEnabled = false
            result.text = "正在从 3080 下载 ${info.versionName}（${info.sizeBytes / 1024 / 1024} MB）…"
            thread {
                runCatching {
                    AppUpdater.downloadAndVerify(this, hubUrl, tok, info) { pct ->
                        runOnUiThread { result.text = "正在下载 ${info.versionName}… $pct%" }
                    }
                }.onSuccess { apkFile ->
                    runOnUiThread {
                        updateBtn.isEnabled = true
                        val launched = runCatching { AppUpdater.launchInstaller(this, apkFile) }
                            .getOrElse {
                                result.text = "调起安装器失败：${it.message}"
                                return@runOnUiThread
                            }
                        result.text = if (launched) {
                            "✓ ${info.versionName} 下载并校验通过，请点系统弹窗里的「更新」完成安装"
                        } else {
                            "请先打开「允许安装未知应用」开关，返回后再点一次按钮即可直接安装 ${info.versionName}"
                        }
                    }
                }.onFailure { err ->
                    runOnUiThread {
                        updateBtn.isEnabled = true
                        result.text = "下载更新失败：${err.message}"
                    }
                }
            }
        }

        fun checkForUpdates(silentIfLatest: Boolean) {
            val hubUrl = syncUrlField.text.toString().trim().ifEmpty { settings.syncUrl }.ifEmpty { DEFAULT_3080_SYNC_URL }
            val tok = settings.syncToken.orEmpty()
            if (tok.isBlank()) {
                if (!silentIfLatest) result.text = "请先在高级设置里保存同步口令，或先点一次同步"
                return
            }
            if (!silentIfLatest) {
                updateBtn.isEnabled = false
                result.text = "正在向 3080 Hub 检查新版 APK…"
            }
            thread {
                runCatching { AppUpdater.checkLatest(hubUrl, tok) }
                    .onSuccess { info ->
                        runOnUiThread {
                            updateBtn.isEnabled = true
                            if (info.isNewer) {
                                pendingRelease = info
                                updateBtn.text = "⬇️ 发现新版 ${info.versionName}，点击一键下载安装"
                                val sizeMb = String.format("%.1f", info.sizeBytes / 1024.0 / 1024.0)
                                result.text = "发现新版本 ${info.versionName}（${sizeMb} MB）：${info.changelog}"
                                if (!isFinishing && !isDestroyed) {
                                    AlertDialog.Builder(this)
                                        .setTitle("发现新版本 ${info.versionName}")
                                        .setMessage("${info.changelog.ifBlank { "包含最新优化与修复" }}\n\n大小：${sizeMb} MB（直接从家里 3080 下载）")
                                        .setPositiveButton("立即下载安装") { _, _ -> startDownloadAndInstall(info) }
                                        .setNegativeButton("稍后", null)
                                        .show()
                                }
                            } else if (!silentIfLatest) {
                                result.text = "✓ 已是最新版本（${AppUpdater.CURRENT_VERSION_NAME}）"
                            }
                        }
                    }
                    .onFailure { err ->
                        runOnUiThread {
                            updateBtn.isEnabled = true
                            if (!silentIfLatest) result.text = "检查更新失败：${err.message}"
                        }
                    }
            }
        }

        updateBtn.setOnClickListener {
            val cached = pendingRelease
            if (cached != null && cached.isNewer) {
                startDownloadAndInstall(cached)
            } else {
                checkForUpdates(silentIfLatest = false)
            }
        }
        // Automatically check for updates in background whenever Settings opens
        checkForUpdates(silentIfLatest = true)

        // One-tap scenario presets (apply & save immediately!)
        findViewById<Button>(R.id.speakmore_preset_3080_gemini).setOnClickListener {
            applyPreset(
                streamMode = "hybrid_2pass",
                s2wBackend = "gemini",
                anchorMode = "fix_text",
                ensure3080Url = true,
                banner = "✓ 已切换：3080 混合双流边说边出字 + 云端 Gemini 精修",
            )
        }

        findViewById<Button>(R.id.speakmore_preset_3080_local).setOnClickListener {
            applyPreset(
                streamMode = "hybrid_2pass",
                s2wBackend = "local_3080",
                anchorMode = "fix_text",
                ensure3080Url = true,
                banner = "✓ 已切换：全本地 3080 极速（双流 + 分段预润色，零云端）",
            )
        }

        findViewById<Button>(R.id.speakmore_preset_cloud_gemini).setOnClickListener {
            applyPreset(
                streamMode = "gemini_direct",
                s2wBackend = "gemini",
                anchorMode = "off",
                ensure3080Url = false,
                banner = "✓ 已切换：纯云端 Gemini 直传（出门不连 3080 也能用）",
            )
        }

        // One-tap 14-key theme & EN/CN switch repair
        findViewById<Button>(R.id.speakmore_fix_14key_theme).setOnClickListener { btn ->
            btn.isEnabled = false
            result.text = "正在写入 14 键 ↔ 26 键英文配置并重新部署..."
            thread {
                val msg = runCatching { ShuangjianThemeInstaller.installAndRedeploy() }
                    .getOrElse { "修复失败：${it.message}" }
                runOnUiThread {
                    btn.isEnabled = true
                    result.text = msg
                }
            }
        }

        // Collapsible advanced section
        val advContainer = findViewById<View>(R.id.speakmore_advanced_container)
        val advToggle = findViewById<Button>(R.id.speakmore_toggle_advanced)
        advToggle.setOnClickListener {
            val showing = advContainer.visibility == View.VISIBLE
            advContainer.visibility = if (showing) View.GONE else View.VISIBLE
            advToggle.text = if (showing) {
                "展开：云端凭据、3080 地址、同步口令与个人词典 ▾"
            } else {
                "收起：云端凭据、3080 地址、同步口令与个人词典 ▴"
            }
        }

        findViewById<Button>(R.id.speakmore_import_sa_file).setOnClickListener {
            val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = "*/*"
            }
            @Suppress("DEPRECATION")
            startActivityForResult(intent, REQ_PICK_SA_JSON)
        }

        findViewById<Button>(R.id.speakmore_save).setOnClickListener { button ->
            val newKey = keyField.text.toString().trim()
            val newSa = vertexSaField.text.toString().trim()
            val newSyncToken = syncTokenField.text.toString().trim()

            settings.streamMode = selectedStreamMode()
            settings.s2wBackend = selectedS2wBackend()
            settings.holdSpaceToSpeak = holdSpaceSwitch.isChecked
            settings.liveComposing = liveComposingSwitch.isChecked
            settings.liveS2w = liveS2wSwitch.isChecked
            settings.geminiCleanFillers = geminiCleanSwitch.isChecked

            settings.model = modelField.text.toString()
            settings.fallbackModel = fallbackField.text.toString()
            settings.vertexLocation = vertexLocationField.text.toString()
            settings.anchorMode = anchorField.text.toString()
            settings.asrUrl = asrField.text.toString()
            settings.syncUrl = syncUrlField.text.toString()
            settings.dictionaryText = dictionaryField.text.toString()

            if (newKey.equals("off", ignoreCase = true)) settings.saveKey("")
            else if (newKey.isNotEmpty()) settings.saveKey(newKey)

            val saError = if (newSa.equals("off", ignoreCase = true) || newSa.equals("clear", ignoreCase = true)) {
                settings.saveVertexServiceAccountJson("")
                null
            } else if (newSa.isNotEmpty()) {
                runCatching { settings.saveVertexServiceAccountJson(newSa) }.exceptionOrNull()?.message
            } else {
                null
            }
            if (saError != null) {
                result.text = "Service Account JSON 保存失败：$saError"
                return@setOnClickListener
            }

            if (newSyncToken.isNotEmpty()) settings.saveSyncToken(newSyncToken)
            keyField.setText("")
            vertexSaField.setText("")
            syncTokenField.setText("")
            anchorField.setText(settings.anchorMode)
            vertexLocationField.setText(settings.vertexLocation)

            val client = settings.createGemini()
            if (client == null) {
                result.text = "已保存全部设置（词典 ${settings.dictionary.size} 个词）。当前未配置 Gemini 凭据，仅可使用 3080 本地模式。"
                refreshState()
                return@setOnClickListener
            }
            button.isEnabled = false
            val summary = settings.credentialSummary
            result.text = "正在用 ${settings.model} ($summary) 检查云端凭据..."
            val model = settings.model
            thread {
                val outcome = runCatching { client.check() }
                runOnUiThread {
                    button.isEnabled = true
                    result.text = outcome.fold(
                        onSuccess = { "✓ 已保存，云端凭据正常（$model · $summary · 词典 ${settings.dictionary.size} 个词）" },
                        onFailure = { error ->
                            Timber.w(error, "SpeakMore key_check_failed model=$model")
                            "已保存，但云端凭据检查未通过：${error.message}"
                        },
                    )
                    refreshState()
                }
            }
        }

        findViewById<Button>(R.id.speakmore_sync_now).setOnClickListener { button ->
            val urlNow = syncUrlField.text.toString().trim().ifEmpty { DEFAULT_3080_SYNC_URL }
            settings.syncUrl = urlNow
            syncUrlField.setText(urlNow)
            val newSyncToken = syncTokenField.text.toString().trim()
            if (newSyncToken.isNotEmpty()) settings.saveSyncToken(newSyncToken)
            syncTokenField.setText("")
            button.isEnabled = false
            result.text = "正在同步样本和三端词典..."
            thread {
                val msg = runCatching { store.syncNow(settings) }.getOrElse { "同步出错：${it.message}" }
                runOnUiThread {
                    button.isEnabled = true
                    dictionaryField.setText(settings.dictionaryText)
                    result.text = msg
                    refreshState()
                }
            }
        }
    }

    private fun applyPreset(
        streamMode: String,
        s2wBackend: String,
        anchorMode: String,
        ensure3080Url: Boolean,
        banner: String,
    ) {
        settings.streamMode = streamMode
        settings.s2wBackend = s2wBackend
        settings.anchorMode = anchorMode
        settings.liveComposing = true
        settings.liveS2w = true
        if (settings.model.isBlank()) settings.model = "gemini-3.5-flash-lite"
        if (ensure3080Url && settings.asrUrl.isEmpty()) settings.asrUrl = DEFAULT_3080_ASR_URL
        if (settings.syncUrl.isEmpty()) settings.syncUrl = DEFAULT_3080_SYNC_URL
        loadSettingsIntoUi()
        refreshState()
        result.text = banner
    }

    private fun loadSettingsIntoUi() {
        updatingUi = true
        try {
            val streamId = when (settings.streamMode) {
                "hybrid_2pass" -> R.id.rb_stream_hybrid
                "qwen3_bhpr" -> R.id.rb_stream_qwen
                "chunked_vad" -> R.id.rb_stream_vad
                "gemini_direct" -> R.id.rb_stream_gemini
                else -> R.id.rb_stream_offline
            }
            streamGroup.check(streamId)

            val s2wId = when (settings.s2wBackend) {
                "local_3080" -> R.id.rb_s2w_local
                "off" -> R.id.rb_s2w_off
                else -> R.id.rb_s2w_gemini
            }
            s2wGroup.check(s2wId)

            holdSpaceSwitch.isChecked = settings.holdSpaceToSpeak
            liveComposingSwitch.isChecked = settings.liveComposing
            liveS2wSwitch.isChecked = settings.liveS2w
            geminiCleanSwitch.isChecked = settings.geminiCleanFillers

            asrField.setText(settings.asrUrl)
            syncUrlField.setText(settings.syncUrl)
            vertexLocationField.setText(settings.vertexLocation)
            modelField.setText(settings.model)
            fallbackField.setText(settings.fallbackModel)
            anchorField.setText(settings.anchorMode)
            dictionaryField.setText(settings.dictionaryText)
            updateS2wEnabledState()
        } finally {
            updatingUi = false
        }
    }

    private fun updateS2wEnabledState() {
        val cloudDirect = selectedStreamMode() == "gemini_direct"
        for (i in 0 until s2wGroup.childCount) {
            s2wGroup.getChildAt(i).isEnabled = !cloudDirect
        }
        liveComposingSwitch.isEnabled = !cloudDirect
        liveS2wSwitch.isEnabled = !cloudDirect
    }

    private fun selectedStreamMode(): String = when (streamGroup.checkedRadioButtonId) {
        R.id.rb_stream_hybrid -> "hybrid_2pass"
        R.id.rb_stream_qwen -> "qwen3_bhpr"
        R.id.rb_stream_vad -> "chunked_vad"
        R.id.rb_stream_gemini -> "gemini_direct"
        else -> "off"
    }

    private fun selectedS2wBackend(): String = when (s2wGroup.checkedRadioButtonId) {
        R.id.rb_s2w_local -> "local_3080"
        R.id.rb_s2w_off -> "off"
        else -> "gemini"
    }

    private fun streamModeLabel(mode: String): String = when (mode) {
        "hybrid_2pass" -> "3080 混合双流"
        "qwen3_bhpr" -> "3080 纯 Qwen3 流式"
        "chunked_vad" -> "3080 换气分片"
        "gemini_direct" -> "纯云端 Gemini 直传"
        else -> "3080 离线整段"
    }

    private fun s2wBackendLabel(backend: String): String = when (backend) {
        "local_3080" -> "3080 本地微调"
        "off" -> "仅底稿不润色"
        else -> "云端 Gemini 精修"
    }

    @Suppress("DEPRECATION")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == REQ_PICK_SA_JSON && resultCode == RESULT_OK) {
            val uri = data?.data ?: return
            val jsonText = runCatching {
                contentResolver.openInputStream(uri)?.bufferedReader()?.use { it.readText() }.orEmpty()
            }.getOrElse {
                result.text = "读取文件失败：${it.message}"
                return
            }
            runCatching { parseServiceAccountJson(jsonText) }.fold(
                onSuccess = { creds ->
                    vertexSaField.setText(jsonText)
                    result.text = "已读取 Service Account (${creds.projectId})，点底部「保存设置并检查凭据」生效"
                },
                onFailure = { err ->
                    result.text = "JSON 无效：${err.message}"
                },
            )
        }
    }

    override fun onResume() {
        super.onResume()
        refreshState()
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        refreshState()
    }

    private fun refreshState() {
        val mic = checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        val (total, pending) = store.counts()
        val mark = { ok: Boolean -> if (ok) "✓" else "✗" }
        val modeDesc = if (settings.streamMode == "gemini_direct") {
            "当前方案：纯云端 Gemini 直传"
        } else {
            "当前方案：${streamModeLabel(settings.streamMode)} + ${s2wBackendLabel(settings.s2wBackend)}"
        }
        activeSummary.text = modeDesc
        state.text =
            "麦克风 ${mark(mic)}  ·  云端凭据 ${if (settings.hasCredential) settings.credentialSummary else "✗"}\n" +
            "3080 地址 ${mark(settings.asrUrl.isNotEmpty())}  ·  同步口令 ${mark(settings.hasSyncToken)}  ·  本机样本 $total 条（待传 $pending 条）"
    }

    companion object {
        private const val REQ_PICK_SA_JSON = 1001
        private const val DEFAULT_3080_ASR_URL = "http://100.65.155.48:8797/v1"
        private const val DEFAULT_3080_SYNC_URL = "http://100.65.155.48:8795"
    }
}
