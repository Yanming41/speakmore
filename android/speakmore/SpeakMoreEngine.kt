/*
 * SPDX-FileCopyrightText: 2026 SpeakMore contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

package com.osfans.trime.speakmore

import android.Manifest
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import androidx.core.content.ContextCompat
import com.osfans.trime.ime.core.TrimeInputMethodService
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.json.JSONArray
import org.json.JSONObject
import timber.log.Timber
import java.io.ByteArrayOutputStream
import java.io.File
import java.lang.ref.WeakReference
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import kotlin.concurrent.thread

sealed interface SpeakMoreBarState {
    data object Hidden : SpeakMoreBarState

    data class Recording(
        val holdMode: Boolean,
        val level: Float,
        val seconds: Int,
        val livePreview: String = "",
        val revisedCount: Int = 0,
    ) : SpeakMoreBarState

    data class Thinking(
        val stage: String,
    ) : SpeakMoreBarState

    data class Result(
        val text: String,
        val canUndoAnchor: Boolean,
    ) : SpeakMoreBarState

    data class Error(
        val message: String,
        val needsSetup: Boolean = false,
    ) : SpeakMoreBarState
}

/**
 * In-process SpeakMore voice dictation coordinator embedded directly inside Trime IME.
 * Supports:
 *  - Classic post-speech ASR + S2W (`streamMode = "off"`)
 *  - Scheme 1: Client energy-VAD incremental chunked pre-ASR (`streamMode = "chunked_vad"`)
 *  - Scheme 2/3: Real-time streaming dynamic-revision ASR (`paraformer`, `qwen3_bhpr`, `hybrid_2pass`)
 *    with live `InputConnection.setComposingText` prefix revision + `<120ms` 3080 local S2W or Gemini polish.
 */
object SpeakMoreEngine {
    const val ACTION_SIMULATE = "com.osfans.trime.debug.SPEAKMORE_SIMULATE"
    private const val MIN_HOLD_DURATION_MS = 250L
    private const val BANNER_AUTO_HIDE_MS = 8_000L
    private const val STREAM_PUSH_BYTES = 19_200 // 600ms @ 16kHz PCM16LE

    private enum class Phase { IDLE, RECORDING_TOGGLE, RECORDING_HOLD, THINKING }

    private class LiveStreamRuntime(
        val localSessionId: Int,
        val mode: String,
        val asrUrl: String,
        val s2wBackend: String,
        val liveComposing: Boolean,
        val anchorCtx: String,
        val appName: String,
    ) {
        @Volatile var remoteSid: String? = null
        @Volatile var streamFailed: Boolean = false
        @Volatile var liveText: String = ""
        @Volatile var revisionsCount: Int = 0
        @Volatile var preChunksCount: Int = 0
        val stagingPcm = ByteArrayOutputStream()
        val fullSimPcm = ByteArrayOutputStream()
        val vadAcc = VadChunkAccumulator()
        val vadParts = mutableListOf<String>()
    }

    private val main = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadExecutor()
    private val streamWorker = Executors.newSingleThreadExecutor()
    private val syncWorker = Executors.newSingleThreadExecutor()

    private var appContext: Context? = null
    private var serviceRef: WeakReference<TrimeInputMethodService>? = null
    private var settings: SpeakMoreSettings? = null
    private var store: SampleStore? = null
    private var systemPrompt: String = ""
    private var simReceiverRegistered = false

    private var phase = Phase.IDLE
    private var session = 0
    private var holdStartedAtMs = 0L
    private var recorder: Recorder? = null
    private var liveRuntime: LiveStreamRuntime? = null
    private var hasActiveComposing = false
    @Volatile private var simRunning = false

    private var activeContext: FieldContext? = null
    private var rawBeforeAtStart = ""
    private var rawAfterAtStart = ""

    private var trackedPaste: EditTracker.TrackedPaste? = null
    private var editSettleRunnable: Runnable? = null
    private var lastSelectionComposing = false
    private var lastAnchorUndo: Pair<String, String>? = null
    private val recentTexts = ArrayDeque<String>(2)
    private var autoHideRunnable: Runnable? = null

    private val _barState = MutableStateFlow<SpeakMoreBarState>(SpeakMoreBarState.Hidden)
    val barState: StateFlow<SpeakMoreBarState> = _barState.asStateFlow()

    private val simReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (intent?.action != ACTION_SIMULATE) return
            val wavPath = intent.getStringExtra("wav") ?: return
            intent.getStringExtra("stream_mode")?.let { settings?.streamMode = it }
            intent.getStringExtra("s2w_backend")?.let { settings?.s2wBackend = it }
            intent.getStringExtra("asr_url")?.let { settings?.asrUrl = it }
            if (intent.hasExtra("live_composing")) {
                settings?.liveComposing = intent.getBooleanExtra("live_composing", true)
            }
            val speed = intent.getFloatExtra("speed", 1.0f).coerceIn(0.25f, 8.0f)
            simulateWavFile(wavPath, speed)
        }
    }

    @Synchronized
    fun attachService(service: TrimeInputMethodService) {
        val app = service.applicationContext
        appContext = app
        serviceRef = WeakReference(service)
        if (settings == null) settings = SpeakMoreSettings(app)
        if (store == null) store = SampleStore(app)
        if (systemPrompt.isEmpty()) {
            systemPrompt = app.assets.open("system_prompt.txt").bufferedReader().use { it.readText() }
        }
        if (!simReceiverRegistered) {
            runCatching {
                ContextCompat.registerReceiver(
                    app,
                    simReceiver,
                    IntentFilter(ACTION_SIMULATE),
                    ContextCompat.RECEIVER_EXPORTED,
                )
                simReceiverRegistered = true
            }
        }
        syncWorker.execute { runCatching { ShuangjianThemeInstaller.repairIfLegacy() } }
        triggerSync()
    }

    fun isHoldRecording(): Boolean = phase == Phase.RECORDING_HOLD
    fun isRecording(): Boolean = phase == Phase.RECORDING_HOLD || phase == Phase.RECORDING_TOGGLE

    fun openSettings(ctx: Context? = appContext) {
        val target = ctx ?: return
        val intent = Intent(target, SpeakMoreSettingsActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        target.startActivity(intent)
    }

    fun toggleRecording() {
        when (phase) {
            Phase.IDLE -> startSession(holdMode = false)
            Phase.RECORDING_TOGGLE, Phase.RECORDING_HOLD -> finishSession()
            Phase.THINKING -> Unit
        }
    }

    fun startHoldToTalk() {
        if (phase == Phase.IDLE) {
            startSession(holdMode = true)
        }
    }

    fun finishHoldToTalk() {
        if (phase != Phase.RECORDING_HOLD) return
        val elapsed = SystemClock.elapsedRealtime() - holdStartedAtMs
        if (elapsed < MIN_HOLD_DURATION_MS) {
            cancelSession(null)
            return
        }
        finishSession()
    }

    fun finishAnyRecording() {
        if (isRecording()) finishSession()
    }

    fun cancelRecording(message: String? = "已取消录音") {
        cancelSession(message)
    }

    fun dismissBanner() {
        cancelAutoHide()
        if (phase == Phase.IDLE) {
            _barState.value = SpeakMoreBarState.Hidden
        }
    }

    /** Dismiss non-critical status banners once the user starts typing normal Rime candidates. */
    fun dismissIdleStatusOnTyping() {
        if (phase == Phase.IDLE && _barState.value !is SpeakMoreBarState.Hidden) {
            cancelAutoHide()
            _barState.value = SpeakMoreBarState.Hidden
        }
    }

    fun onFinishInputView() {
        finalizeTrackedEdit("finish_input")
        if (isRecording()) {
            cancelSession(null)
        }
    }

    fun onSelectionChanged(isComposing: Boolean = false) {
        lastSelectionComposing = isComposing
        val paste = trackedPaste ?: return
        if (paste.finalized || phase != Phase.IDLE) return
        if (isComposing) {
            // User is actively typing pinyin/composing a correction; defer settle instead of capturing raw pinyin
            scheduleEditSettle(paste, 6_000L)
            return
        }
        checkTrackedEdit(paste)
    }

    fun onServiceDestroy() {
        finalizeTrackedEdit("destroy")
        if (isRecording()) cancelSession(null)
    }

    private fun canRunWithoutCloudKey(cfg: SpeakMoreSettings): Boolean =
        cfg.streamMode != "gemini_direct" && cfg.asrUrl.isNotEmpty() && cfg.s2wBackend != "gemini"

    private fun initLiveRuntime(id: Int, cfg: SpeakMoreSettings, svc: TrimeInputMethodService): LiveStreamRuntime? {
        val mode = cfg.streamMode
        val asrUrl = cfg.asrUrl
        if (mode == "off" || mode == "gemini_direct" || asrUrl.isEmpty()) return null

        val anchorCtx = buildAnchorContext(activeContext, cfg.dictionary, recentTexts.toList())
        val appName = activeContext?.app.orEmpty()
        val rt = LiveStreamRuntime(
            localSessionId = id,
            mode = mode,
            asrUrl = asrUrl,
            s2wBackend = cfg.s2wBackend,
            liveComposing = cfg.liveComposing,
            anchorCtx = anchorCtx,
            appName = appName,
        )
        if (cfg.liveComposing) {
            svc.postRimeJob { commitComposition() }
        }
        if (mode in setOf("paraformer", "qwen3_bhpr", "hybrid_2pass")) {
            val enableLiveS2w = cfg.liveS2w && cfg.s2wBackend == "local_3080"
            streamWorker.execute {
                if (session != id) return@execute
                runCatching {
                    RemoteStreamClient.startStream(
                        baseUrl = asrUrl,
                        engine = mode,
                        context = anchorCtx,
                        app = appName,
                        liveS2w = enableLiveS2w,
                    )
                }.fold(
                    onSuccess = { sid -> rt.remoteSid = sid },
                    onFailure = { err ->
                        Timber.w(err, "SpeakMore stream_start_failed mode=$mode")
                        rt.streamFailed = true
                    },
                )
            }
        }
        return rt
    }

    private fun onIncomingPcm(id: Int, rt: LiveStreamRuntime?, chunk: ByteArray, length: Int) {
        if (rt == null || length <= 0 || session != id || rt.streamFailed) return
        if (rt.mode == "chunked_vad") {
            val completedSegments = rt.vadAcc.pushPcm(chunk, length)
            for (segPcm in completedSegments) {
                streamWorker.execute {
                    if (session != id || rt.streamFailed) return@execute
                    val rollingCtx = (rt.anchorCtx + " " + synchronized(rt.vadParts) { rt.vadParts.joinToString("，") }.takeLast(48)).trim()
                    runCatching {
                        transcribeRemoteAsr(rt.asrUrl, wavFromPcm(segPcm), rollingCtx)
                    }.fold(
                        onSuccess = { res ->
                            val piece = res.text.trim()
                            if (piece.isNotEmpty()) {
                                val joined = synchronized(rt.vadParts) {
                                    rt.vadParts += piece
                                    rt.preChunksCount = rt.vadParts.size
                                    rt.vadParts.joinToString("，") { it.trimEnd('，', '。', ',', '.', ' ') }
                                }
                                publishLiveText(id, rt, joined, rt.revisionsCount)
                            }
                        },
                        onFailure = { err ->
                            Timber.w(err, "SpeakMore chunked_vad_step_failed")
                            rt.streamFailed = true
                        },
                    )
                }
            }
        } else {
            val toSend: ByteArray? = synchronized(rt.stagingPcm) {
                rt.stagingPcm.write(chunk, 0, length)
                if (rt.stagingPcm.size() >= STREAM_PUSH_BYTES) {
                    rt.stagingPcm.toByteArray().also { rt.stagingPcm.reset() }
                } else {
                    null
                }
            }
            if (toSend != null) {
                streamWorker.execute {
                    if (session != id || rt.streamFailed) return@execute
                    val sid = rt.remoteSid
                    if (sid == null) {
                        // Start hasn't returned or failed; re-queue bytes at front is unnecessary if streamFailed,
                        // otherwise buffer into next push
                        synchronized(rt.stagingPcm) {
                            val cur = rt.stagingPcm.toByteArray()
                            rt.stagingPcm.reset()
                            rt.stagingPcm.write(toSend)
                            rt.stagingPcm.write(cur)
                        }
                        return@execute
                    }
                    runCatching {
                        RemoteStreamClient.pushChunk(rt.asrUrl, sid, toSend)
                    }.fold(
                        onSuccess = { upd ->
                            rt.preChunksCount++
                            if (upd.liveText.isNotBlank()) {
                                publishLiveText(id, rt, upd.liveText, upd.revisionsCount)
                            }
                        },
                        onFailure = { err ->
                            Timber.w(err, "SpeakMore stream_chunk_failed")
                            rt.streamFailed = true
                        },
                    )
                }
            }
        }
    }

    private fun publishLiveText(id: Int, rt: LiveStreamRuntime, live: String, revisions: Int) {
        rt.liveText = live
        rt.revisionsCount = revisions
        main.post {
            if (session != id || !isRecording()) return@post
            val cur = _barState.value
            if (cur is SpeakMoreBarState.Recording) {
                _barState.value = cur.copy(livePreview = live, revisedCount = revisions)
            }
            if (rt.liveComposing) {
                val conn = serviceRef?.get()?.currentInputConnection
                if (conn != null) {
                    conn.setComposingText(live, 1)
                    hasActiveComposing = true
                }
            }
        }
    }

    private fun clearLiveComposingIfNeeded() {
        if (!hasActiveComposing) return
        hasActiveComposing = false
        runCatching {
            val conn = serviceRef?.get()?.currentInputConnection
            if (conn != null) {
                conn.setComposingText("", 1)
                conn.finishComposingText()
            }
        }
    }

    private fun startSession(holdMode: Boolean) {
        cancelAutoHide()
        finalizeTrackedEdit("new_dictation")
        lastAnchorUndo = null
        hasActiveComposing = false

        val svc = serviceRef?.get() ?: return
        val cfg = settings ?: return

        if (svc.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            _barState.value = SpeakMoreBarState.Error("还没允许麦克风权限（点右侧设置）", needsSetup = true)
            scheduleAutoHide(BANNER_AUTO_HIDE_MS)
            return
        }
        if (!cfg.hasCredential && !canRunWithoutCloudKey(cfg)) {
            _barState.value = SpeakMoreBarState.Error("还没配置凭据或 3080 本地服务（点右侧设置）", needsSetup = true)
            scheduleAutoHide(BANNER_AUTO_HIDE_MS)
            return
        }

        activeContext = readField(svc)
        val id = ++session
        val rt = initLiveRuntime(id, cfg, svc)
        liveRuntime = rt

        val next = Recorder(
            onLevel = { level ->
                main.post {
                    if (session == id && isRecording()) {
                        val secs = recorder?.seconds()?.toInt() ?: 0
                        _barState.value = SpeakMoreBarState.Recording(
                            holdMode = phase == Phase.RECORDING_HOLD,
                            level = level,
                            seconds = secs,
                            livePreview = rt?.liveText.orEmpty(),
                            revisedCount = rt?.revisionsCount ?: 0,
                        )
                    }
                }
            },
            onLimit = {
                main.post {
                    if (session == id && isRecording()) finishSession()
                }
            },
            onPcm = { buf, len ->
                onIncomingPcm(id, rt, buf, len)
            },
        )
        try {
            next.start()
        } catch (error: Exception) {
            Timber.w(error, "SpeakMore record_start_failed")
            liveRuntime = null
            _barState.value = SpeakMoreBarState.Error(error.message ?: "麦克风打不开", needsSetup = false)
            scheduleAutoHide(5_000L)
            return
        }
        recorder = next
        holdStartedAtMs = SystemClock.elapsedRealtime()
        phase = if (holdMode) Phase.RECORDING_HOLD else Phase.RECORDING_TOGGLE
        vibrateOnce(svc, 20L)
        _barState.value = SpeakMoreBarState.Recording(holdMode = holdMode, level = 0f, seconds = 0)
        if (cfg.s2wBackend == "gemini" || cfg.asrUrl.isEmpty()) {
            cfg.createGemini()?.let { g -> syncWorker.execute { g.warmUpAuth() } }
        }
        Timber.i("SpeakMore recording session=$id hold=$holdMode stream=${cfg.streamMode} s2w=${cfg.s2wBackend}")
    }

    /**
     * Feeds a real 16kHz mono WAV file at real-time 100ms cadence through the exact streaming / VAD
     * pipeline and live `InputConnection.setComposingText` so headless emulators can test & screenshot
     * real-time prefix revision and end-of-speech latency end-to-end.
     */
    fun simulateWavFile(wavPath: String, speed: Float = 1.0f) {
        if (phase != Phase.IDLE || simRunning) return
        val svc = serviceRef?.get() ?: return
        val cfg = settings ?: return
        val f = File(wavPath)
        if (!f.exists()) {
            _barState.value = SpeakMoreBarState.Error("找不到测试音频：$wavPath")
            scheduleAutoHide(5_000L)
            return
        }
        val raw = runCatching { f.readBytes() }.getOrNull() ?: return
        val pcmBytes = if (raw.size > 44 && raw[0] == 'R'.code.toByte() && raw[1] == 'I'.code.toByte()) {
            raw.copyOfRange(44, raw.size)
        } else {
            raw
        }

        cancelAutoHide()
        finalizeTrackedEdit("sim_dictation")
        lastAnchorUndo = null
        hasActiveComposing = false
        activeContext = readField(svc)

        val id = ++session
        val rt = initLiveRuntime(id, cfg, svc)
        liveRuntime = rt
        simRunning = true
        holdStartedAtMs = SystemClock.elapsedRealtime()
        phase = Phase.RECORDING_TOGGLE
        _barState.value = SpeakMoreBarState.Recording(holdMode = false, level = 0.2f, seconds = 0)

        thread(name = "speakmore-sim") {
            val frameBytes = 3_200 // 100ms @ 16kHz PCM16LE
            val sleepMs = (100f / speed).toLong().coerceAtLeast(10L)
            var pos = 0
            while (pos < pcmBytes.size && session == id && isRecording()) {
                val end = minOf(pos + frameBytes, pcmBytes.size)
                val slice = pcmBytes.copyOfRange(pos, end)
                rt?.fullSimPcm?.write(slice)
                val lvl = levelOf(slice, slice.size)
                val secs = (end / (SAMPLE_RATE * 2f)).toInt()
                main.post {
                    if (session == id && isRecording()) {
                        _barState.value = SpeakMoreBarState.Recording(
                            holdMode = false,
                            level = lvl,
                            seconds = secs,
                            livePreview = rt?.liveText.orEmpty(),
                            revisedCount = rt?.revisionsCount ?: 0,
                        )
                    }
                }
                onIncomingPcm(id, rt, slice, slice.size)
                pos = end
                Thread.sleep(sleepMs)
            }
            simRunning = false
            main.post {
                if (session == id && isRecording()) {
                    val fullWav = wavFromPcm(pcmBytes)
                    val durSec = pcmBytes.size / (SAMPLE_RATE * 2.0)
                    finishWithCapturedAudio(id, fullWav, durSec, rt)
                }
            }
        }
    }

    private fun finishSession() {
        val rec = recorder
        if (rec == null) {
            if (simRunning) {
                // Stop active simulation early and finalize what was streamed so far
                val id = session
                val rt = liveRuntime
                simRunning = false
                val bytes = rt?.fullSimPcm?.toByteArray() ?: ByteArray(0)
                finishWithCapturedAudio(id, wavFromPcm(bytes), bytes.size / (SAMPLE_RATE * 2.0), rt)
            }
            return
        }
        val svc = serviceRef?.get()
        val durationSec = rec.seconds().toDouble()
        val audio = rec.stop()
        recorder = null
        val rt = liveRuntime
        if (svc != null) vibrateOnce(svc, 12L)
        finishWithCapturedAudio(session, audio, durationSec, rt)
    }

    private fun finishWithCapturedAudio(
        id: Int,
        audio: ByteArray,
        durationSec: Double,
        rt: LiveStreamRuntime?,
    ) {
        val cfg = settings ?: return
        val sampleStore = store ?: return
        liveRuntime = null
        phase = Phase.THINKING

        val audioId = UUID.randomUUID().toString()
        val capturedCtx = activeContext
        val beforeSnap = rawBeforeAtStart
        val afterSnap = rawAfterAtStart
        val hints = formatHints(capturedCtx, cfg.dictionary)
        val anchorCtx = buildAnchorContext(capturedCtx, cfg.dictionary, recentTexts.toList())
        val model = cfg.model
        val anchorMode = cfg.anchorMode
        val streamMode = cfg.streamMode
        val s2wBackend = cfg.s2wBackend
        val geminiClean = cfg.geminiCleanFillers
        val asrUrl = cfg.asrUrl
        val gemini = cfg.createGemini()

        if (gemini == null && !canRunWithoutCloudKey(cfg)) {
            clearLiveComposingIfNeeded()
            failSession(id, "凭据解不开，请到设置重新配置", needsSetup = true)
            return
        }

        _barState.value = SpeakMoreBarState.Thinking(
            when {
                rt != null && !rt.streamFailed -> "收尾润色中..."
                asrUrl.isNotEmpty() -> "3080 听写与润色中..."
                else -> "Gemini 整理中..."
            },
        )

        val startedAt = SystemClock.elapsedRealtime()
        worker.execute {
            data class Outcome(
                val text: String,
                val modelUsed: String,
                val draftText: String?,
                val anchorResult: AnchorResult?,
                val asrResult: RemoteAsrResult?,
                val geminiMs: Long,
                val s2wLocalMs: Long,
                val revisionsCount: Int,
                val preChunksCount: Int,
                val usedStreamMode: String,
                val fallbackFrom: String?,
                val modelCalls: JSONArray,
            )

            val result = runCatching {
                var draftText: String? = null
                var anchorResult: AnchorResult? = null
                var asrResult: RemoteAsrResult? = null
                var modelUsed = if (s2wBackend == "local_3080") "qwen3-0.6b-s2w" else model
                var finalText = ""
                var geminiMs = 0L
                var s2wLocalMs = 0L
                var revisionsCount = rt?.revisionsCount ?: 0
                var preChunksCount = rt?.preChunksCount ?: 0
                var usedMode = "offline"
                var fallbackFrom: String? = null
                var modelCalls = JSONArray()

                // 1) Try finalizing active real-time stream (`paraformer` / `qwen3_bhpr` / `hybrid_2pass`)
                if (rt != null && !rt.streamFailed && rt.mode in setOf("paraformer", "qwen3_bhpr", "hybrid_2pass")) {
                    val streamFin = streamWorker.submit(Callable {
                        val sid = rt.remoteSid ?: return@Callable null
                        val rem = synchronized(rt.stagingPcm) {
                            rt.stagingPcm.toByteArray().also { rt.stagingPcm.reset() }
                        }
                        val remoteS2w = if (s2wBackend == "local_3080") "local" else "off"
                        RemoteStreamClient.finishStream(rt.asrUrl, sid, rem, remoteS2w)
                    }).let { fut -> runCatching { fut.get() }.getOrNull() }

                    if (streamFin != null && streamFin.draftText.isNotBlank()) {
                        usedMode = rt.mode
                        draftText = streamFin.draftText
                        revisionsCount = streamFin.revisionsCount
                        preChunksCount = maxOf(preChunksCount, streamFin.stepsCount)
                        asrResult = RemoteAsrResult(
                            text = streamFin.draftText,
                            totalMs = streamFin.tailAsrMs,
                            inferMs = streamFin.tailAsrMs,
                            transferMs = (streamFin.totalFinishMs - streamFin.tailAsrMs - streamFin.s2wMs).coerceAtLeast(0L),
                        )
                        if (s2wBackend == "local_3080") {
                            finalText = streamFin.refinedText
                            s2wLocalMs = streamFin.s2wMs
                            modelUsed = "qwen3-0.6b-s2w"
                        } else if (s2wBackend == "gemini" && gemini != null) {
                            val gOut = runCatching {
                                gemini.correctDraftWithDetails(streamFin.draftText, geminiClean, hints, null, "audio/wav")
                            }.getOrNull()
                            if (gOut != null) {
                                anchorResult = gOut.anchor
                                finalText = gOut.anchor.text
                                modelUsed = gOut.modelUsed
                                geminiMs = gOut.geminiMs
                                fallbackFrom = gOut.fallbackFrom
                                modelCalls = gOut.modelCalls
                            } else {
                                finalText = streamFin.draftText
                                modelUsed = rt.mode
                            }
                        } else {
                            finalText = streamFin.draftText
                            modelUsed = rt.mode
                        }
                    }
                }

                // 2) Try finalizing `chunked_vad` incremental pre-transcribed segments + tail
                if (finalText.isEmpty() && rt != null && !rt.streamFailed && rt.mode == "chunked_vad") {
                    val vadDraft = streamWorker.submit(Callable {
                        val tailPcm = rt.vadAcc.flushTail()
                        var tailMs = 0L
                        if (tailPcm.size >= 1600 && rmsOfPcm16(tailPcm) >= 0.003f) {
                            val rollingCtx = (rt.anchorCtx + " " + synchronized(rt.vadParts) { rt.vadParts.joinToString("，") }.takeLast(48)).trim()
                            val res = transcribeRemoteAsr(rt.asrUrl, wavFromPcm(tailPcm), rollingCtx)
                            tailMs = res.totalMs
                            val piece = res.text.trim()
                            if (piece.isNotEmpty()) {
                                synchronized(rt.vadParts) { rt.vadParts += piece }
                            }
                        }
                        val joined = synchronized(rt.vadParts) {
                            preChunksCount = rt.vadParts.size
                            rt.vadParts.joinToString("，") { it.trimEnd('，', '。', ',', '.', ' ') }
                        }.trim()
                        joined to tailMs
                    }).let { fut -> runCatching { fut.get() }.getOrNull() }

                    if (vadDraft != null && vadDraft.first.isNotBlank()) {
                        usedMode = "chunked_vad"
                        draftText = vadDraft.first
                        asrResult = RemoteAsrResult(vadDraft.first, vadDraft.second, vadDraft.second, 0L)
                        if (s2wBackend == "local_3080") {
                            val s2wOut = runCatching {
                                RemoteStreamClient.rewriteLocalS2w(asrUrl, vadDraft.first, app = capturedCtx?.app.orEmpty())
                            }.getOrNull()
                            finalText = s2wOut?.first ?: vadDraft.first
                            s2wLocalMs = s2wOut?.second ?: 0L
                            modelUsed = "qwen3-0.6b-s2w"
                        } else if (s2wBackend == "gemini" && gemini != null) {
                            val gOut = runCatching {
                                gemini.correctDraftWithDetails(vadDraft.first, geminiClean, hints, null, "audio/wav")
                            }.getOrNull()
                            if (gOut != null) {
                                anchorResult = gOut.anchor
                                finalText = gOut.anchor.text
                                modelUsed = gOut.modelUsed
                                geminiMs = gOut.geminiMs
                                fallbackFrom = gOut.fallbackFrom
                                modelCalls = gOut.modelCalls
                            } else {
                                finalText = vadDraft.first
                                modelUsed = "chunked_vad"
                            }
                        } else {
                            finalText = vadDraft.first
                            modelUsed = "chunked_vad"
                        }
                    }
                }

                // 3) Classic offline 3080 ASR (+ local S2W or Gemini) fallback
                if (finalText.isEmpty() && streamMode != "gemini_direct" && asrUrl.isNotEmpty() && (anchorMode != "off" || s2wBackend != "gemini" || streamMode != "off")) {
                    val asr = runCatching { transcribeRemoteAsr(asrUrl, audio, anchorCtx) }.getOrNull()
                    if (asr != null && asr.text.isNotBlank()) {
                        usedMode = "offline_3080"
                        asrResult = asr
                        draftText = asr.text
                        if (s2wBackend == "local_3080") {
                            val s2wOut = runCatching {
                                RemoteStreamClient.rewriteLocalS2w(asrUrl, asr.text, app = capturedCtx?.app.orEmpty())
                            }.getOrNull()
                            finalText = s2wOut?.first ?: asr.text
                            s2wLocalMs = s2wOut?.second ?: 0L
                            modelUsed = "qwen3-0.6b-s2w"
                        } else if (s2wBackend == "off") {
                            finalText = asr.text
                            modelUsed = "qwen3-asr-1.7b"
                        } else if (gemini != null) {
                            val useTextOnlyFix = anchorMode == "fix_text" || streamMode != "off"
                            val cleanFix = geminiClean && (anchorMode == "fix_clean" || useTextOnlyFix)
                            val audioPayload = if (useTextOnlyFix) null else audio
                            val outcome = runCatching {
                                gemini.correctDraftWithDetails(asr.text, cleanFix, hints, audioPayload, "audio/wav")
                            }.getOrNull()
                            if (outcome != null) {
                                anchorResult = outcome.anchor
                                finalText = outcome.anchor.text
                                modelUsed = outcome.modelUsed
                                geminiMs = outcome.geminiMs
                                fallbackFrom = outcome.fallbackFrom
                                modelCalls = outcome.modelCalls
                            } else {
                                finalText = asr.text
                            }
                        } else {
                            finalText = asr.text
                        }
                    }
                }

                // 4) Cloud Gemini direct-audio ultimate fallback
                if (finalText.isEmpty() && draftText == null) {
                    if (gemini == null) throw IllegalStateException("连不上 3080 ASR ($asrUrl)，且未配置云端 Gemini 凭据兜底")
                    usedMode = "gemini_direct"
                    val out = gemini.generateWithFallback(systemPrompt, hints, audio, "audio/wav")
                    modelUsed = out.modelUsed
                    geminiMs = out.geminiMs
                    fallbackFrom = out.fallbackFrom
                    modelCalls = out.modelCalls
                    finalText = textFromModelOutput(out.text)
                }

                Outcome(
                    text = finalText,
                    modelUsed = modelUsed,
                    draftText = draftText,
                    anchorResult = anchorResult,
                    asrResult = asrResult,
                    geminiMs = geminiMs,
                    s2wLocalMs = s2wLocalMs,
                    revisionsCount = revisionsCount,
                    preChunksCount = preChunksCount,
                    usedStreamMode = usedMode,
                    fallbackFrom = fallbackFrom,
                    modelCalls = modelCalls,
                )
            }

            val ms = SystemClock.elapsedRealtime() - startedAt
            result.fold(
                onSuccess = { out ->
                    val timings = JSONObject()
                        .put("total_ms", ms)
                        .put("gemini_ms", out.geminiMs)
                        .put("s2w_local_ms", out.s2wLocalMs)
                        .put("anchor_mode", anchorMode)
                        .put("stream_mode", out.usedStreamMode)
                        .put("revisions_count", out.revisionsCount)
                        .put("pre_chunks", out.preChunksCount)
                    out.fallbackFrom?.let { timings.put("fallback_from", it) }
                    out.asrResult?.let { asr ->
                        timings.put("asr_total_ms", asr.totalMs)
                        asr.inferMs?.let { timings.put("asr_infer_ms", it) }
                        asr.transferMs?.let { timings.put("asr_transfer_ms", it) }
                    }
                    sampleStore.saveSample(
                        id = audioId,
                        wavBytes = audio,
                        durationSec = durationSec,
                        status = "completed",
                        refinedText = out.text,
                        error = null,
                        modelUsed = out.modelUsed,
                        draftText = out.draftText,
                        context = capturedCtx,
                        stageTimings = timings,
                        modelCalls = out.modelCalls,
                    )
                    triggerSync()
                    main.post {
                        if (session != id) return@post
                        deliver(
                            audioId = audioId,
                            text = out.text,
                            beforeSnap = beforeSnap,
                            afterSnap = afterSnap,
                            app = capturedCtx?.app,
                            draftText = out.draftText,
                            anchorResult = out.anchorResult,
                            asrResult = out.asrResult,
                            modelUsed = out.modelUsed,
                            geminiMs = out.geminiMs,
                            s2wLocalMs = out.s2wLocalMs,
                            revisionsCount = out.revisionsCount,
                            usedStreamMode = out.usedStreamMode,
                            totalMs = ms,
                        )
                    }
                },
                onFailure = { error ->
                    val timings = JSONObject().put("total_ms", ms)
                    sampleStore.saveSample(
                        id = audioId,
                        wavBytes = audio,
                        durationSec = durationSec,
                        status = "failed",
                        refinedText = "",
                        error = error.message ?: error.javaClass.simpleName,
                        modelUsed = model,
                        draftText = null,
                        context = capturedCtx,
                        stageTimings = timings,
                    )
                    triggerSync()
                    main.post {
                        Timber.w(error, "SpeakMore refine_failed session=$id model=$model ms=$ms")
                        clearLiveComposingIfNeeded()
                        failSession(id, error.message ?: error.javaClass.simpleName)
                    }
                },
            )
        }
    }

    private fun deliver(
        audioId: String,
        text: String,
        beforeSnap: String,
        afterSnap: String,
        app: String?,
        draftText: String?,
        anchorResult: AnchorResult?,
        asrResult: RemoteAsrResult?,
        modelUsed: String,
        geminiMs: Long,
        s2wLocalMs: Long,
        revisionsCount: Int,
        usedStreamMode: String,
        totalMs: Long,
    ) {
        phase = Phase.IDLE
        if (text.isEmpty()) {
            clearLiveComposingIfNeeded()
            _barState.value = SpeakMoreBarState.Result("没听出说话内容", canUndoAnchor = false)
            scheduleAutoHide(3_500L)
            return
        }
        val svc = serviceRef?.get()
        val conn = svc?.currentInputConnection
        if (svc == null || conn == null) {
            hasActiveComposing = false
            _barState.value = SpeakMoreBarState.Error("输入框不见了，这段没写进去")
            scheduleAutoHide(4_500L)
            return
        }

        if (!hasActiveComposing) {
            svc.postRimeJob {
                commitComposition()
            }
        }
        val commitStart = SystemClock.elapsedRealtime()
        // If live composing was active, commitText atomically replaces the composing span in-place!
        conn.commitText(text, 1)
        hasActiveComposing = false
        val commitMs = SystemClock.elapsedRealtime() - commitStart

        if (recentTexts.size >= 2) recentTexts.removeFirst()
        recentTexts.addLast(text)

        val paste = EditTracker.createAnchor(beforeSnap, afterSnap, text, audioId, app, SystemClock.elapsedRealtime())
        trackedPaste = paste
        lastSelectionComposing = false
        main.postDelayed({ checkTrackedEdit(paste) }, 3_000L)
        scheduleEditSettle(paste, 10_000L)

        val parts = mutableListOf<String>()
        if (usedStreamMode !in setOf("offline", "offline_3080", "gemini_direct")) {
            val modeLabel = when (usedStreamMode) {
                "hybrid_2pass" -> "双流"
                "qwen3_bhpr" -> "BHPR流"
                "paraformer" -> "PF流"
                "chunked_vad" -> "VAD分片"
                else -> usedStreamMode
            }
            val revInfo = if (revisionsCount > 0) "↻$revisionsCount" else ""
            parts += "$modeLabel$revInfo 尾${asrResult?.totalMs ?: 0}ms"
        } else {
            asrResult?.let { asr ->
                if (asr.transferMs != null && asr.inferMs != null) {
                    parts += "3080传 ${asr.transferMs}ms · Qwen ${asr.inferMs}ms"
                } else {
                    parts += "ASR ${asr.totalMs}ms"
                }
            }
        }
        if (s2wLocalMs > 0L) parts += "S2W ${s2wLocalMs}ms"
        if (geminiMs > 0L) parts += "${modelUsed.removePrefix("gemini-")} ${geminiMs}ms"
        parts += "贴 ${commitMs}ms"
        val timingLine = "松手${totalMs}ms (${parts.joinToString(" · ")})"

        val s2wChanged = draftText != null && draftText.trim() != text.trim()
        val hasAnchorEdits = anchorResult != null && anchorResult.applied.isNotEmpty() && draftText != null
        if (hasAnchorEdits) {
            lastAnchorUndo = audioId to draftText!!
            val summary = anchorResult!!.applied.joinToString("；") { "${it.from}→${if (it.to.isEmpty()) "(删)" else it.to}" }
            _barState.value = SpeakMoreBarState.Result("改 ${anchorResult.applied.size} 处：$summary · $timingLine", canUndoAnchor = true)
            scheduleAutoHide(10_000L)
        } else if (s2wChanged) {
            lastAnchorUndo = audioId to draftText!!
            _barState.value = SpeakMoreBarState.Result("✓ 已润色 · $timingLine", canUndoAnchor = true)
            scheduleAutoHide(10_000L)
        } else {
            _barState.value = SpeakMoreBarState.Result("✓ $timingLine", canUndoAnchor = false)
            scheduleAutoHide(BANNER_AUTO_HIDE_MS)
        }
    }

    fun onUndoAnchor() {
        val (audioId, draftText) = lastAnchorUndo ?: return
        val paste = trackedPaste
        val conn = serviceRef?.get()?.currentInputConnection ?: return
        if (paste != null && paste.audioId == audioId) {
            val before = conn.getTextBeforeCursor(2000, 0)?.toString().orEmpty()
            val after = conn.getTextAfterCursor(1000, 0)?.toString().orEmpty()
            val current = EditTracker.extractEdited(paste, before + after)
            if (current != null && before.endsWith(current)) {
                conn.deleteSurroundingText(current.length, 0)
                conn.commitText(draftText, 1)
                store?.saveEdited(audioId, draftText)
                triggerSync()
                lastAnchorUndo = null
                _barState.value = SpeakMoreBarState.Result("已撤回至底稿", canUndoAnchor = false)
                scheduleAutoHide(4_000L)
            }
        }
    }

    private fun scheduleEditSettle(target: EditTracker.TrackedPaste, delayMs: Long) {
        editSettleRunnable?.let { main.removeCallbacks(it) }
        val elapsed = SystemClock.elapsedRealtime() - target.createdAtMs
        val remainingCap = (35_000L - elapsed).coerceAtLeast(500L)
        val effectiveDelay = delayMs.coerceAtMost(remainingCap)
        val runnable = Runnable { finalizeTrackedEdit("idle_settle", target = target) }
        editSettleRunnable = runnable
        main.postDelayed(runnable, effectiveDelay)
    }

    private fun checkTrackedEdit(target: EditTracker.TrackedPaste) {
        if (target.finalized || trackedPaste != target) return
        if (lastSelectionComposing) return
        val conn = serviceRef?.get()?.currentInputConnection ?: return
        val before = conn.getTextBeforeCursor(2000, 0)?.toString().orEmpty()
        val after = conn.getTextAfterCursor(1000, 0)?.toString().orEmpty()
        val full = before + after
        if (full.isEmpty()) {
            // If user had already shrunk a long sentence to <=2 chars before clearing, it was Backspace delete-all (not Send)
            if (target.inserted.trim().length >= 6 && target.lastObserved.trim().length <= 2) {
                target.clearedByDelete = true
            }
            return
        }
        val current = EditTracker.extractEdited(target, full) ?: return
        if (current != target.lastObserved) {
            target.lastObserved = current
            target.lastEditAtMs = SystemClock.elapsedRealtime()
            target.clearedByDelete = false
            // User is actively editing: debounce settle timer by 6s (up to 35s max cap)
            scheduleEditSettle(target, 6_000L)
        }
    }

    fun finalizeTrackedEdit(reason: String, target: EditTracker.TrackedPaste? = trackedPaste) {
        val paste = target ?: return
        if (paste.finalized || trackedPaste != paste) return
        if (reason == "idle_settle" && lastSelectionComposing && SystemClock.elapsedRealtime() - paste.createdAtMs < 35_000L) {
            scheduleEditSettle(paste, 5_000L)
            return
        }
        checkTrackedEdit(paste)
        editSettleRunnable?.let { main.removeCallbacks(it) }
        editSettleRunnable = null
        paste.finalized = true
        if (trackedPaste == paste) trackedPaste = null
        val finalObserved = paste.lastObserved
        if (finalObserved == paste.inserted || EditTracker.isAbandonedStub(paste, finalObserved)) return

        val cfg = settings ?: return
        val sampleStore = store ?: return
        sampleStore.saveEdited(paste.audioId, finalObserved)
        Timber.i("SpeakMore edit_tracked reason=$reason orig_len=${paste.inserted.length} edited_len=${finalObserved.length}")
        val learnClient = cfg.createGemini()
        if (learnClient != null) {
            syncWorker.execute {
                val learned = runCatching { learnClient.learnWords(paste.inserted, finalObserved) }.getOrNull().orEmpty()
                if (learned.isNotEmpty()) {
                    val existing = cfg.dictionary.toMutableList()
                    var changed = false
                    for (w in learned) {
                        val hit = existing.find { it.term.equals(w.term, ignoreCase = true) }
                        if (hit == null) {
                            existing += w
                            changed = true
                        } else {
                            val mergedHeard = (hit.heard + w.heard).distinct()
                            if (mergedHeard.size > hit.heard.size) {
                                existing[existing.indexOf(hit)] = hit.copy(heard = mergedHeard)
                                changed = true
                            }
                        }
                    }
                    if (changed) cfg.dictionaryText = formatDictionaryText(existing)
                }
                runCatching { sampleStore.syncNow(cfg) }
            }
        } else {
            triggerSync()
        }
    }

    private fun triggerSync() {
        val cfg = settings ?: return
        val sampleStore = store ?: return
        syncWorker.execute { runCatching { sampleStore.syncNow(cfg) } }
    }

    private fun failSession(id: Int, message: String, needsSetup: Boolean = false) {
        if (session != id) return
        phase = Phase.IDLE
        _barState.value = SpeakMoreBarState.Error(message, needsSetup = needsSetup)
        scheduleAutoHide(BANNER_AUTO_HIDE_MS)
    }

    private fun cancelSession(message: String?) {
        session++
        simRunning = false
        liveRuntime = null
        recorder?.cancel()
        recorder = null
        clearLiveComposingIfNeeded()
        phase = Phase.IDLE
        if (message != null) {
            _barState.value = SpeakMoreBarState.Result(message, canUndoAnchor = false)
            scheduleAutoHide(2_500L)
        } else {
            _barState.value = SpeakMoreBarState.Hidden
        }
    }

    private fun readField(svc: TrimeInputMethodService): FieldContext? {
        val connection = svc.currentInputConnection ?: return null
        val before = connection.getTextBeforeCursor(2000, 0)?.toString().orEmpty()
        val after = connection.getTextAfterCursor(1000, 0)?.toString().orEmpty()
        val selected = connection.getSelectedText(0)?.toString().orEmpty()
        rawBeforeAtStart = before
        rawAfterAtStart = after
        return limitField(FieldContext(svc.currentInputEditorInfo?.packageName, before, after, selected))
    }

    private fun scheduleAutoHide(delayMs: Long) {
        cancelAutoHide()
        val r = Runnable {
            if (phase == Phase.IDLE) _barState.value = SpeakMoreBarState.Hidden
        }
        autoHideRunnable = r
        main.postDelayed(r, delayMs)
    }

    private fun cancelAutoHide() {
        autoHideRunnable?.let { main.removeCallbacks(it) }
        autoHideRunnable = null
    }

    @Suppress("DEPRECATION")
    private fun vibrateOnce(context: Context, ms: Long) {
        runCatching {
            val vibrator = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                (context.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager)?.defaultVibrator
            } else {
                context.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
            } ?: return
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                vibrator.vibrate(VibrationEffect.createOneShot(ms, VibrationEffect.DEFAULT_AMPLITUDE))
            } else {
                vibrator.vibrate(ms)
            }
        }
    }
}
