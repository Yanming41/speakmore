/*
 * SPDX-FileCopyrightText: 2026 SpeakMore contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

package com.osfans.trime.speakmore

import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import kotlin.math.sqrt

private const val STREAM_CONNECT_TIMEOUT_MS = 1_200
private const val STREAM_STEP_READ_TIMEOUT_MS = 4_500
private const val STREAM_FINISH_READ_TIMEOUT_MS = 8_000

data class StreamStepUpdate(
    val sessionId: String,
    val engine: String,
    val committed: String,
    val revising: String,
    val liveText: String,
    val stepMs: Long,
    val revisedPrev: Boolean,
    val revisionsCount: Int,
)

data class StreamFinishResult(
    val draftText: String,
    val refinedText: String,
    val tailAsrMs: Long,
    val s2wMs: Long,
    val totalFinishMs: Long,
    val revisionsCount: Int,
    val stepsCount: Int,
)

/** Compute RMS amplitude in [0, 1] for 16-bit little-endian mono PCM bytes. */
fun rmsOfPcm16(buffer: ByteArray, offset: Int = 0, length: Int = buffer.size - offset): Float {
    val evenLen = (length / 2) * 2
    if (evenLen <= 0) return 0f
    var sumSq = 0.0
    var count = 0
    var i = offset
    val end = offset + evenLen
    while (i + 1 < end) {
        val sample = ((buffer[i].toInt() and 0xFF) or (buffer[i + 1].toInt() shl 8)).toShort().toInt()
        val norm = sample / 32768.0
        sumSq += norm * norm
        count++
        i += 2
    }
    return if (count == 0) 0f else sqrt(sumSq / count).toFloat()
}

/**
 * Pure-Kotlin real-time energy VAD chunker for Scheme 1 (`chunked_vad`).
 * Emits completed 16kHz PCM segments during natural breath pauses (>=300ms silence after >=1.8s)
 * or soft max-duration cuts (>=5.2s) so 3080 pre-transcribes earlier clauses while user keeps speaking.
 */
class VadChunkAccumulator(
    private val sampleRate: Int = SAMPLE_RATE,
    private val minChunkSec: Float = 1.8f,
    private val maxChunkSec: Float = 5.2f,
    private val silenceRmsThreshold: Float = 0.011f,
    private val silenceHoldMs: Int = 300,
) {
    private val frameBytes = (sampleRate / 10) * 2 // 100ms = 3200 bytes @ 16kHz
    private val frameBuf = ByteArrayOutputStream()
    private val activeChunk = ByteArrayOutputStream()
    private var silentMs = 0

    @Synchronized
    fun pushPcm(bytes: ByteArray, length: Int = bytes.size): List<ByteArray> {
        if (length <= 0) return emptyList()
        frameBuf.write(bytes, 0, length)
        val all = frameBuf.toByteArray()
        if (all.size < frameBytes) return emptyList()

        val emitted = mutableListOf<ByteArray>()
        var pos = 0
        while (pos + frameBytes <= all.size) {
            val rms = rmsOfPcm16(all, pos, frameBytes)
            activeChunk.write(all, pos, frameBytes)
            pos += frameBytes
            if (rms < silenceRmsThreshold) {
                silentMs += 100
            } else {
                silentMs = 0
            }
            val curSec = activeChunk.size() / (sampleRate * 2f)
            if ((curSec >= minChunkSec && silentMs >= silenceHoldMs) || curSec >= maxChunkSec) {
                emitted += activeChunk.toByteArray()
                activeChunk.reset()
                silentMs = 0
            }
        }
        frameBuf.reset()
        if (pos < all.size) {
            frameBuf.write(all, pos, all.size - pos)
        }
        return emitted
    }

    @Synchronized
    fun flushTail(): ByteArray {
        val rem = frameBuf.toByteArray()
        if (rem.isNotEmpty()) activeChunk.write(rem)
        frameBuf.reset()
        val out = activeChunk.toByteArray()
        activeChunk.reset()
        silentMs = 0
        return out
    }
}

private fun normalizeV1Root(baseUrl: String): String {
    var clean = baseUrl.trim().trimEnd('/')
    if (clean.endsWith("/audio/transcriptions")) {
        clean = clean.removeSuffix("/audio/transcriptions").trimEnd('/')
    }
    if (!clean.endsWith("/v1")) {
        clean = "$clean/v1"
    }
    return clean
}

object RemoteStreamClient {
    fun startStream(
        baseUrl: String,
        engine: String,
        context: String = "",
        app: String = "",
        title: String = "",
        liveS2w: Boolean = true,
    ): String {
        val url = "${normalizeV1Root(baseUrl)}/stream/start"
        val body = JSONObject()
            .put("engine", engine)
            .put("context", context)
            .put("app", app)
            .put("title", title)
            .put("step_sec", 1.2)
            .put("rollback_tokens", 6)
            .put("max_window_sec", 6.0)
            .put("live_s2w", liveS2w)
            .toString()
            .toByteArray(Charsets.UTF_8)
        val text = postRaw(url, "application/json; charset=utf-8", body, STREAM_STEP_READ_TIMEOUT_MS)
        val sid = JSONObject(text).optString("session_id", "")
        if (sid.isEmpty()) throw IOException("stream/start returned empty session_id")
        return sid
    }

    fun pushChunk(
        baseUrl: String,
        sessionId: String,
        pcm16Bytes: ByteArray,
    ): StreamStepUpdate {
        val url = "${normalizeV1Root(baseUrl)}/stream/chunk?session_id=$sessionId"
        val text = postRaw(url, "application/octet-stream", pcm16Bytes, STREAM_STEP_READ_TIMEOUT_MS)
        val obj = JSONObject(text)
        return StreamStepUpdate(
            sessionId = sessionId,
            engine = obj.optString("engine", ""),
            committed = obj.optString("committed", ""),
            revising = obj.optString("revising", ""),
            liveText = obj.optString("live_text", ""),
            stepMs = obj.optLong("step_ms", 0L),
            revisedPrev = obj.optBoolean("revised_prev", false),
            revisionsCount = obj.optInt("revisions_count", 0),
        )
    }

    fun finishStream(
        baseUrl: String,
        sessionId: String,
        tailPcm16Bytes: ByteArray,
        s2wMode: String,
    ): StreamFinishResult {
        val url = "${normalizeV1Root(baseUrl)}/stream/finish?session_id=$sessionId&s2w=$s2wMode"
        val text = postRaw(url, "application/octet-stream", tailPcm16Bytes, STREAM_FINISH_READ_TIMEOUT_MS)
        val obj = JSONObject(text)
        val draft = obj.optString("draft_text", "").trim()
        val refined = obj.optString("refined_text", draft).trim().ifEmpty { draft }
        return StreamFinishResult(
            draftText = draft,
            refinedText = refined,
            tailAsrMs = obj.optLong("tail_asr_ms", 0L),
            s2wMs = obj.optLong("s2w_ms", 0L),
            totalFinishMs = obj.optLong("total_finish_ms", 0L),
            revisionsCount = obj.optInt("revisions_count", 0),
            stepsCount = obj.optInt("steps_count", 0),
        )
    }

    fun rewriteLocalS2w(
        baseUrl: String,
        draft: String,
        app: String = "",
        title: String = "",
    ): Pair<String, Long> {
        val url = "${normalizeV1Root(baseUrl)}/s2w/rewrite"
        val body = JSONObject()
            .put("draft", draft)
            .put("app", app)
            .put("title", title)
            .toString()
            .toByteArray(Charsets.UTF_8)
        val text = postRaw(url, "application/json; charset=utf-8", body, STREAM_FINISH_READ_TIMEOUT_MS)
        val obj = JSONObject(text)
        return obj.optString("text", draft).trim().ifEmpty { draft } to obj.optLong("s2w_ms", 0L)
    }

    fun pingHealth(baseUrl: String): String {
        val root = normalizeV1Root(baseUrl).removeSuffix("/v1")
        val conn = URL("$root/health").openConnection() as HttpURLConnection
        try {
            conn.requestMethod = "GET"
            conn.connectTimeout = 3_000
            conn.readTimeout = 3_000
            val t0 = System.currentTimeMillis()
            val code = conn.responseCode
            val ms = System.currentTimeMillis() - t0
            val resp = (if (code in 200..299) conn.inputStream else conn.errorStream)
                ?.bufferedReader()?.use { it.readText() }.orEmpty()
            if (code !in 200..299) throw IOException("HTTP $code")
            val obj = JSONObject(resp)
            val s2w = if (obj.optBoolean("s2w_loaded", false)) "S2W✓" else "S2W✗"
            val pf = if (obj.optBoolean("paraformer_loaded", false)) "双流✓" else "双流✗"
            return "3080 在线 (${ms}ms · Qwen3✓ $pf $s2w)"
        } finally {
            conn.disconnect()
        }
    }

    private fun postRaw(url: String, contentType: String, payload: ByteArray, readTimeoutMs: Int): String {
        val conn = URL(url).openConnection() as HttpURLConnection
        try {
            conn.requestMethod = "POST"
            conn.connectTimeout = STREAM_CONNECT_TIMEOUT_MS
            conn.readTimeout = readTimeoutMs
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", contentType)
            conn.setRequestProperty("Connection", "keep-alive")
            conn.setFixedLengthStreamingMode(payload.size)
            conn.outputStream.use { it.write(payload) }
            val code = conn.responseCode
            val resp = (if (code in 200..299) conn.inputStream else conn.errorStream)
                ?.bufferedReader()?.use { it.readText() }.orEmpty()
            if (code !in 200..299) {
                throw IOException("Stream HTTP $code: ${resp.take(140)}")
            }
            return resp
        } finally {
            conn.disconnect()
        }
    }
}
