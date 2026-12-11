/*
 * SPDX-FileCopyrightText: 2026 SpeakMore contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

package com.osfans.trime.speakmore

import android.os.SystemClock
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InterruptedIOException
import java.net.HttpURLConnection
import java.net.URL

const val DEFAULT_MODEL = "gemini-3.8-flash"
private const val AI_STUDIO_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models"
private const val PRIMARY_TIMEOUT_MS = 5_500
private const val FALLBACK_TIMEOUT_MS = 20_000
private const val ASR_CONNECT_TIMEOUT_MS = 2_500
private const val ASR_READ_TIMEOUT_MS = 8_000

class GeminiException(
    message: String,
    val status: Int? = null,
    val retryable: Boolean = false,
    val timedOut: Boolean = false,
) : IOException(message)

fun thinkingConfigFor(model: String): JSONObject = when {
    "2.5" in model -> JSONObject().put("thinkingBudget", 0)
    model.startsWith("gemini-3.7") ||
        model.startsWith("gemini-3.8") ||
        model.startsWith("gemini-3.1-pro") ||
        model.startsWith("gemini-4") -> JSONObject().put("thinkingLevel", "LOW")
    else -> JSONObject().put("thinkingLevel", "MINIMAL")
}

fun buildRequest(systemPrompt: String, hints: String?, audioBase64: String, mimeType: String, model: String = DEFAULT_MODEL): JSONObject {
    val parts = JSONArray()
    if (hints != null) parts.put(JSONObject().put("text", hints))
    parts.put(JSONObject().put("inlineData", JSONObject().put("mimeType", mimeType).put("data", audioBase64)))
    parts.put(JSONObject().put("text", taskReminder()))
    return JSONObject()
        .put("systemInstruction", JSONObject().put("parts", JSONArray().put(JSONObject().put("text", systemPrompt))))
        .put("contents", JSONArray().put(JSONObject().put("role", "user").put("parts", parts)))
        .put("generationConfig", JSONObject().put("thinkingConfig", thinkingConfigFor(model)))
}

fun buildAnchorRequest(
    systemPrompt: String,
    hints: String?,
    draft: String,
    audioBase64: String?,
    mimeType: String,
    model: String,
    clean: Boolean = true,
): JSONObject {
    val parts = JSONArray()
    if (hints != null) parts.put(JSONObject().put("text", hints))
    if (!audioBase64.isNullOrEmpty()) {
        parts.put(JSONObject().put("inlineData", JSONObject().put("mimeType", mimeType).put("data", audioBase64)))
    }
    parts.put(JSONObject().put("text", anchorRequest(draft, textOnly = audioBase64.isNullOrEmpty(), clean = clean)))
    return JSONObject()
        .put("systemInstruction", JSONObject().put("parts", JSONArray().put(JSONObject().put("text", systemPrompt))))
        .put("contents", JSONArray().put(JSONObject().put("role", "user").put("parts", parts)))
        .put("generationConfig", JSONObject().put("thinkingConfig", thinkingConfigFor(model)))
}

fun parseReply(body: String): String {
    val json = JSONObject(body)
    val candidate = json.optJSONArray("candidates")?.optJSONObject(0)
        ?: throw GeminiException(
            json.optJSONObject("promptFeedback")?.optString("blockReason")?.let { "Gemini 拒绝了这次请求：$it" }
                ?: "Gemini 没有返回内容",
        )
    val parts = candidate.optJSONObject("content")?.optJSONArray("parts") ?: return ""
    return (0 until parts.length())
        .map { parts.getJSONObject(it) }
        .filter { !it.optBoolean("thought", false) }
        .joinToString("") { it.optString("text") }
}

fun describeError(status: Int, body: String): String {
    val message = runCatching { JSONObject(body).getJSONObject("error").optString("message") }.getOrNull().orEmpty()
    val reason = when (status) {
        400 -> if ("API key" in message) "key 不对" else "请求不对"
        401, 403 -> "凭据不对或没有权限"
        402 -> "预付余额用完了，去 AI Studio 充值"
        429 -> "超出额度（免费层每天的次数用完了，或者说得太快）"
        in 500..599 -> "Gemini 那边出错了，过一会儿再试"
        else -> "请求失败"
    }
    return "$reason（HTTP $status）${if (message.isNotEmpty()) "：${message.take(200)}" else ""}"
}

data class RemoteAsrResult(
    val text: String,
    val totalMs: Long,
    val inferMs: Long?,
    val transferMs: Long?,
)

class Gemini(
    private val apiKey: String? = null,
    private val model: String = DEFAULT_MODEL,
    private val fallbackModel: String = "",
    private val vertexServiceAccountJson: String? = null,
    private val vertexLocation: String = DEFAULT_VERTEX_LOCATION,
) {
    data class Output(
        val text: String,
        val modelUsed: String,
        val geminiMs: Long = 0L,
        val fallbackFrom: String? = null,
        val modelCalls: JSONArray = JSONArray(),
    )

    data class AnchorOutcome(
        val anchor: AnchorResult,
        val modelUsed: String,
        val geminiMs: Long = 0L,
        val fallbackFrom: String? = null,
        val modelCalls: JSONArray = JSONArray(),
    )

    private val saCreds: ServiceAccountCreds? by lazy {
        vertexServiceAccountJson?.trim()?.takeIf { it.isNotEmpty() }?.let { parseServiceAccountJson(it) }
    }

    fun generate(systemPrompt: String, hints: String?, audio: ByteArray, mimeType: String): String =
        generateWithFallback(systemPrompt, hints, audio, mimeType).text

    fun generateWithFallback(systemPrompt: String, hints: String?, audio: ByteArray, mimeType: String): Output {
        val b64 = Base64Compat.encode(audio)
        return runWithRetryAndFallback { m, timeoutMs ->
            val body = buildRequest(systemPrompt, hints, b64, mimeType, m)
            parseReply(postGenerate(m, body, timeoutMs))
        }
    }

    fun warmUpAuth() {
        val creds = saCreds ?: return
        runCatching { VertexTokenCache.getAccessToken(creds) }
    }

    fun correctDraftWithDetails(draft: String, clean: Boolean, hints: String?, audio: ByteArray?, mimeType: String): AnchorOutcome {
        val b64 = audio?.let { Base64Compat.encode(it) }
        val sys = anchorSystemPrompt(clean)
        val out = runWithRetryAndFallback { m, timeoutMs ->
            val body = buildAnchorRequest(sys, hints, draft, b64, mimeType, m, clean)
            parseReply(postGenerate(m, body, timeoutMs))
        }
        val edits = parseEdits(out.text)
        return AnchorOutcome(applyEdits(draft, edits, clean), out.modelUsed, out.geminiMs, out.fallbackFrom, out.modelCalls)
    }

    fun correctDraft(draft: String, clean: Boolean, hints: String?, audio: ByteArray?, mimeType: String): AnchorResult =
        correctDraftWithDetails(draft, clean, hints, audio, mimeType).anchor

    fun learnWords(inserted: String, edited: String): List<DictionaryWord> {
        val body = buildLearnRequest(inserted, edited, model)
        val reply = parseReply(postGenerate(model, body, FALLBACK_TIMEOUT_MS))
        return parseLearnedWords(reply)
    }

    fun check() {
        val body = JSONObject()
            .put("contents", JSONArray().put(JSONObject().put("role", "user").put("parts", JSONArray().put(JSONObject().put("text", "hi")))))
            .put("generationConfig", JSONObject().put("maxOutputTokens", 8).put("thinkingConfig", thinkingConfigFor(model)))
        postGenerate(model, body, FALLBACK_TIMEOUT_MS)
    }

    private fun resolvedFallback(): String? =
        fallbackModel.trim().takeIf { it.isNotEmpty() && !it.equals("off", ignoreCase = true) && it != model }

    private fun runWithRetryAndFallback(call: (modelName: String, timeoutMs: Int) -> String): Output {
        val overallStart = SystemClock.elapsedRealtime()
        val calls = JSONArray()
        val fb = resolvedFallback()
        val primaryTimeout = if (fb != null) PRIMARY_TIMEOUT_MS else FALLBACK_TIMEOUT_MS
        val backoffs = longArrayOf(350L)
        var lastError: GeminiException? = null

        for (attempt in 0..backoffs.size) {
            val t0 = SystemClock.elapsedRealtime()
            try {
                val reply = call(model, primaryTimeout)
                val dt = SystemClock.elapsedRealtime() - t0
                calls.put(JSONObject().put("model", model).put("ms", dt).put("ok", true))
                return Output(reply, model, SystemClock.elapsedRealtime() - overallStart, null, calls)
            } catch (e: GeminiException) {
                val dt = SystemClock.elapsedRealtime() - t0
                calls.put(JSONObject().put("model", model).put("ms", dt).put("ok", false).put("status", e.status ?: JSONObject.NULL).put("error", e.message?.take(120)))
                lastError = e
                // 超时时如果有备用模型，立即切备用，不反复等待多次超时
                if (e.timedOut && fb != null) break
                val retryable = e.retryable || e.status == 503 || e.status == 500 || e.status == 504 || e.status == 429
                if (!retryable) throw e
                if (attempt < backoffs.size) Thread.sleep(backoffs[attempt])
            }
        }

        if (fb != null) {
            val t0 = SystemClock.elapsedRealtime()
            try {
                val reply = call(fb, FALLBACK_TIMEOUT_MS)
                val dt = SystemClock.elapsedRealtime() - t0
                calls.put(JSONObject().put("model", fb).put("ms", dt).put("ok", true).put("fallback", true))
                return Output(reply, fb, SystemClock.elapsedRealtime() - overallStart, model, calls)
            } catch (e: GeminiException) {
                val dt = SystemClock.elapsedRealtime() - t0
                calls.put(JSONObject().put("model", fb).put("ms", dt).put("ok", false).put("fallback", true).put("error", e.message?.take(120)))
            }
        }
        throw lastError ?: GeminiException("请求失败")
    }

    internal fun buildRequestTarget(targetModel: String): Pair<String, Map<String, String>> {
        val creds = saCreds
        if (creds != null) {
            val token = VertexTokenCache.getAccessToken(creds)
            val url = vertexEndpoint(targetModel, vertexLocation, projectId = creds.projectId)
            return url to mapOf("Authorization" to "Bearer $token")
        }
        val key = apiKey?.trim().orEmpty()
        if (key.isEmpty()) throw GeminiException("还没配置 Gemini key 或 Vertex Service Account")
        if (isVertexExpressKey(key)) {
            val url = vertexEndpoint(targetModel, vertexLocation, useExpress = true)
            return url to mapOf("x-goog-api-key" to stripVertexPrefix(key))
        }
        return "$AI_STUDIO_ENDPOINT/$targetModel:generateContent" to mapOf("x-goog-api-key" to key)
    }

    private fun postGenerate(targetModel: String, body: JSONObject, timeoutMs: Int): String {
        val (url, authHeaders) = try {
            buildRequestTarget(targetModel)
        } catch (e: GeminiException) {
            throw e
        } catch (e: IOException) {
            throw GeminiException(e.message ?: "Vertex 认证失败", retryable = true)
        }
        val connection = URL(url).openConnection() as HttpURLConnection
        try {
            connection.requestMethod = "POST"
            connection.connectTimeout = timeoutMs
            connection.readTimeout = timeoutMs
            connection.doOutput = true
            for ((k, v) in authHeaders) connection.setRequestProperty(k, v)
            connection.setRequestProperty("Content-Type", "application/json; charset=utf-8")
            connection.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            val status = connection.responseCode
            val text = (if (status in 200..299) connection.inputStream else connection.errorStream)
                ?.bufferedReader()?.use { it.readText() }.orEmpty()
            if (status !in 200..299) {
                val retryable = status == 429 || status in 500..599
                throw GeminiException(describeError(status, text), status, retryable)
            }
            return text
        } catch (error: GeminiException) {
            throw error
        } catch (error: InterruptedIOException) {
            throw GeminiException("请求超时（>${timeoutMs}ms）", retryable = true, timedOut = true)
        } catch (error: IOException) {
            throw GeminiException("连不上 Gemini：${error.message ?: error.javaClass.simpleName}", retryable = true)
        } finally {
            connection.disconnect()
        }
    }
}

/** 调远端 OpenAI 兼容 /audio/transcriptions（如 Ubuntu 3080 Qwen3-ASR）出逐字底稿 */
fun transcribeRemoteAsr(baseUrl: String, wavBytes: ByteArray, context: String? = null): RemoteAsrResult {
    val cleanBase = baseUrl.trim().trimEnd('/')
    val endpoint = if (cleanBase.endsWith("/audio/transcriptions")) cleanBase else "$cleanBase/audio/transcriptions"
    val boundary = "----SpeakMore${System.currentTimeMillis()}"
    val out = ByteArrayOutputStream()
    fun writeField(name: String, value: String) {
        out.write("--$boundary\r\nContent-Disposition: form-data; name=\"$name\"\r\n\r\n".toByteArray(Charsets.UTF_8))
        out.write(value.toByteArray(Charsets.UTF_8))
        out.write("\r\n".toByteArray(Charsets.UTF_8))
    }
    writeField("language", "zh")
    if (!context.isNullOrBlank()) writeField("context", context)
    out.write("--$boundary\r\nContent-Disposition: form-data; name=\"file\"; filename=\"audio.wav\"\r\nContent-Type: audio/wav\r\n\r\n".toByteArray(Charsets.UTF_8))
    out.write(wavBytes)
    out.write("\r\n--$boundary--\r\n".toByteArray(Charsets.UTF_8))
    val bodyBytes = out.toByteArray()

    val t0 = SystemClock.elapsedRealtime()
    val conn = URL(endpoint).openConnection() as HttpURLConnection
    try {
        conn.requestMethod = "POST"
        conn.connectTimeout = ASR_CONNECT_TIMEOUT_MS
        conn.readTimeout = ASR_READ_TIMEOUT_MS
        conn.doOutput = true
        conn.setRequestProperty("Content-Type", "multipart/form-data; boundary=$boundary")
        conn.outputStream.use { it.write(bodyBytes) }
        val status = conn.responseCode
        val text = (if (status in 200..299) conn.inputStream else conn.errorStream)
            ?.bufferedReader()?.use { it.readText() }.orEmpty()
        val totalMs = SystemClock.elapsedRealtime() - t0
        if (status !in 200..299) throw IOException("ASR HTTP $status: ${text.take(150)}")
        val obj = JSONObject(text)
        val transcript = obj.optString("text", "").trim()
        val inferMs = obj.optDouble("infer_ms", -1.0).let { if (it >= 0.0) it.toLong() else null }
        val transferMs = inferMs?.let { (totalMs - it).coerceAtLeast(0L) }
        return RemoteAsrResult(transcript, totalMs, inferMs, transferMs)
    } finally {
        conn.disconnect()
    }
}
