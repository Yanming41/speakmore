/*
 * SPDX-FileCopyrightText: 2026 SpeakMore contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

package com.osfans.trime.speakmore

import android.content.Context
import android.util.Base64
import com.osfans.trime.data.base.DataManager
import org.json.JSONArray
import org.json.JSONObject
import timber.log.Timber
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

private const val SYNC_TIMEOUT_MS = 20_000

class SampleStore(context: Context) {
    private val root = File(context.applicationContext.filesDir, "speakmore_samples").apply { mkdirs() }

    private fun nowIso(): String {
        val fmt = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US)
        fmt.timeZone = TimeZone.getTimeZone("UTC")
        return fmt.format(Date())
    }

    @Synchronized
    fun saveSample(
        id: String,
        wavBytes: ByteArray,
        durationSec: Double,
        status: String,
        refinedText: String,
        error: String?,
        modelUsed: String?,
        draftText: String?,
        context: FieldContext?,
        stageTimings: JSONObject? = null,
        modelCalls: JSONArray? = null,
    ) {
        val dir = File(root, id).apply { mkdirs() }
        File(dir, "audio.wav").writeBytes(wavBytes)
        val ctxObj = context?.let {
            JSONObject()
                .put("app", it.app ?: "")
                .put("field", JSONObject().put("before", it.before).put("after", it.after).put("selected", it.selected))
        }
        val meta = JSONObject()
            .put("id", id)
            .put("device", "android")
            .put("created_at", nowIso())
            .put("duration", durationSec)
            .put("status", status)
            .put("refined_text", refinedText)
            .put("edited_text", JSONObject.NULL)
            .put("edited_source", JSONObject.NULL)
            .put("draft_text", draftText ?: JSONObject.NULL)
            .put("refiner_model", modelUsed ?: JSONObject.NULL)
            .put("error", error ?: JSONObject.NULL)
            .put("context", ctxObj ?: JSONObject.NULL)
            .put("stage_timings", stageTimings ?: JSONObject.NULL)
            .put("model_calls", modelCalls ?: JSONObject.NULL)
            .put("synced", false)
            .put("edited_synced", true)
        File(dir, "meta.json").writeText(meta.toString(2))
    }

    @Synchronized
    fun saveEdited(id: String, editedText: String) {
        val metaFile = File(root, "$id/meta.json")
        if (!metaFile.exists()) return
        val meta = JSONObject(metaFile.readText())
        meta.put("edited_text", editedText)
        meta.put("edited_source", "tracked")
        meta.put("edited_synced", false)
        metaFile.writeText(meta.toString(2))
    }

    @Synchronized
    fun saveShadowDraft(id: String, draftText: String) {
        val metaFile = File(root, "$id/meta.json")
        if (!metaFile.exists()) return
        val meta = JSONObject(metaFile.readText())
        meta.put("draft_text", draftText)
        meta.put("synced", false)
        metaFile.writeText(meta.toString(2))
    }

    @Synchronized
    fun counts(): Pair<Int, Int> {
        val dirs = root.listFiles()?.filter { it.isDirectory } ?: return 0 to 0
        var pending = 0
        for (d in dirs) {
            val mf = File(d, "meta.json")
            if (!mf.exists()) continue
            val m = runCatching { JSONObject(mf.readText()) }.getOrNull() ?: continue
            if (!m.optBoolean("synced", false) || !m.optBoolean("edited_synced", true)) pending++
        }
        return dirs.size to pending
    }

    fun syncNow(settings: SpeakMoreSettings): String {
        val url = settings.syncUrl
        if (url.isEmpty() || url.equals("off", ignoreCase = true)) return "未配置同步地址"
        val token = settings.syncToken.orEmpty()

        val dirs = root.listFiles()?.filter { it.isDirectory }?.sortedBy { it.lastModified() } ?: emptyList()
        var uploaded = 0
        var editedUpdated = 0

        for (d in dirs) {
            val mf = File(d, "meta.json")
            if (!mf.exists()) continue
            val meta = synchronized(this) { runCatching { JSONObject(mf.readText()) }.getOrNull() } ?: continue
            val aid = meta.optString("id")
            if (!meta.optBoolean("synced", false)) {
                val wav = File(d, "audio.wav")
                val body = JSONObject()
                    .put("id", aid)
                    .put("device", "android")
                    .put("created_at", meta.optString("created_at"))
                    .put("duration", meta.optDouble("duration", 0.0))
                    .put("status", meta.optString("status", "completed"))
                    .put("refined_text", meta.optString("refined_text", ""))
                    .put("edited_text", meta.opt("edited_text"))
                    .put("edited_source", meta.opt("edited_source"))
                    .put("draft_text", meta.opt("draft_text"))
                    .put("refiner_model", meta.opt("refiner_model"))
                    .put("error", meta.opt("error"))
                    .put("context", meta.opt("context"))
                if (!meta.isNull("stage_timings")) body.put("stage_timings", meta.opt("stage_timings"))
                if (!meta.isNull("model_calls")) body.put("model_calls", meta.opt("model_calls"))
                if (wav.exists()) {
                    body.put("audio_ext", "wav")
                    body.put("audio_base64", Base64.encodeToString(wav.readBytes(), Base64.NO_WRAP))
                }
                postJson("$url/api/v1/ingest", token, body)
                synchronized(this) {
                    val fresh = JSONObject(mf.readText())
                    fresh.put("synced", true)
                    if (!fresh.isNull("edited_text")) fresh.put("edited_synced", true)
                    mf.writeText(fresh.toString(2))
                }
                uploaded++
            } else if (!meta.optBoolean("edited_synced", true) && !meta.isNull("edited_text")) {
                val body = JSONObject()
                    .put("id", aid)
                    .put("device", "android")
                    .put("edited_text", meta.optString("edited_text"))
                    .put("edited_source", meta.optString("edited_source", "tracked"))
                postJson("$url/api/v1/edited", token, body)
                synchronized(this) {
                    val fresh = JSONObject(mf.readText())
                    fresh.put("edited_synced", true)
                    mf.writeText(fresh.toString(2))
                }
                editedUpdated++
            }
        }

        val wordsArr = JSONArray()
        for (w in settings.dictionary) {
            wordsArr.put(
                JSONObject()
                    .put("term", w.term)
                    .put("heard", JSONArray(w.heard))
                    .put("source", "android"),
            )
        }
        val dictRes = postJson("$url/api/v1/dictionary/sync", token, JSONObject().put("words", wordsArr))
        val remoteWords = dictRes.optJSONArray("words")
        if (remoteWords != null) {
            val merged = mutableListOf<DictionaryWord>()
            for (i in 0 until remoteWords.length()) {
                val o = remoteWords.optJSONObject(i) ?: continue
                val term = o.optString("term").trim()
                if (term.isEmpty()) continue
                val heardArr = o.optJSONArray("heard")
                val heard = if (heardArr != null) (0 until heardArr.length()).map { heardArr.optString(it) }.filter { it.isNotEmpty() } else emptyList()
                merged += DictionaryWord(term, heard)
            }
            settings.dictionaryText = formatDictionaryText(merged)
        }
        val rimeSummary = runCatching { syncRimeBundle(url, token) }.getOrNull()
        Timber.i("SpeakMoreSync synced uploaded=$uploaded edited=$editedUpdated dict=${settings.dictionary.size} rime=$rimeSummary")
        val baseMsg = "已同步：新传 $uploaded 条，修改更新 $editedUpdated 条，语音词典 ${settings.dictionary.size} 词"
        return if (rimeSummary.isNullOrEmpty()) baseMsg else "$baseMsg；$rimeSummary"
    }

    private fun sha256Hex(file: File): String {
        if (!file.exists()) return ""
        val md = MessageDigest.getInstance("SHA-256")
        md.update(file.readBytes())
        return md.digest().joinToString("") { "%02x".format(it) }
    }

    private fun getBytes(endpoint: String, token: String): ByteArray {
        val conn = URL(endpoint).openConnection() as HttpURLConnection
        try {
            conn.requestMethod = "GET"
            conn.connectTimeout = SYNC_TIMEOUT_MS
            conn.readTimeout = SYNC_TIMEOUT_MS
            if (token.isNotEmpty()) conn.setRequestProperty("Authorization", "Bearer $token")
            val code = conn.responseCode
            if (code !in 200..299) throw RuntimeException("HTTP $code")
            return conn.inputStream.use { it.readBytes() }
        } finally {
            conn.disconnect()
        }
    }

    private fun harvestAndroidCustomPhrases(rimeDir: File): JSONArray {
        val arr = JSONArray()
        val cp = File(rimeDir, "custom_phrase.txt")
        if (!cp.exists()) return arr
        val skipDefaults = setOf(
            "噷", "呣", "呒", "有", "又", "由", "一", "以", "已", "亦",
            "一个", "有个", "是一个", "有一个", "有没有", "又有", "又又又", "又双叒叕",
            "go", "Golang", "Hugo", "goto", "domain", "TODO", "Dota", "main",
            "Amazon", "NASA", "gone", "Go程", "code", "SOHO",
        )
        runCatching {
            cp.forEachLine(Charsets.UTF_8) { raw ->
                val line = raw.trim()
                if (line.isEmpty() || line.startsWith("#") || !line.contains('\t')) return@forEachLine
                val parts = line.split('\t')
                val text = parts[0].trim()
                val code = parts.getOrNull(1)?.trim().orEmpty()
                if (text.isEmpty() || text in skipDefaults) return@forEachLine
                val weight = parts.getOrNull(2)?.trim()?.toIntOrNull() ?: 3000
                arr.put(JSONObject().put("text", text).put("code", code).put("weight", weight))
            }
        }
        return arr
    }

    /** Bidirectional sync of 3-platform personal Rime dicts + weekly hotwords from 3080 Hub. */
    private fun syncRimeBundle(url: String, token: String): String {
        val rimeDir = DataManager.userDataDir.apply { mkdirs() }
        val localPhrases = harvestAndroidCustomPhrases(rimeDir)
        val resp = postJson(
            "$url/api/v1/rime/personal/sync",
            token,
            JSONObject().put("device", "android").put("phrases", localPhrases),
        )
        val manifest = resp.optJSONObject("manifest") ?: return ""
        val filesObj = manifest.optJSONObject("files") ?: return ""
        var updatedCount = 0
        var hotwordsCount = 0
        val keys = filesObj.keys()
        while (keys.hasNext()) {
            val fname = keys.next()
            val info = filesObj.optJSONObject(fname) ?: continue
            if (fname == "speakmore_hotwords.dict.yaml") hotwordsCount = info.optInt("entries", 0)
            val remoteSha = info.optString("sha256", "")
            val target = File(rimeDir, fname)
            if (remoteSha.isNotEmpty() && sha256Hex(target) == remoteSha) continue
            val raw = getBytes("$url/api/v1/rime/file/$fname", token)
            val tmp = File(rimeDir, "$fname.tmp")
            tmp.writeBytes(raw)
            tmp.renameTo(target)
            updatedCount++
        }
        val wrapperChanged = ShuangjianThemeInstaller.ensureSyncWrappers()
        if (updatedCount > 0 || wrapperChanged) {
            ShuangjianThemeInstaller.redeployRimeOnly()
        }
        return if (updatedCount > 0) {
            "Rime 词库更新 $updatedCount 份（热词 $hotwordsCount 条）并已自动部署"
        } else {
            "Rime 词库已是最新（热词 $hotwordsCount 条）"
        }
    }

    private fun postJson(endpoint: String, token: String, body: JSONObject): JSONObject {
        val conn = URL(endpoint).openConnection() as HttpURLConnection
        try {
            conn.requestMethod = "POST"
            conn.connectTimeout = SYNC_TIMEOUT_MS
            conn.readTimeout = SYNC_TIMEOUT_MS
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
            if (token.isNotEmpty()) conn.setRequestProperty("Authorization", "Bearer $token")
            conn.outputStream.use { it.write(body.toString().toByteArray()) }
            val code = conn.responseCode
            val text = (if (code in 200..299) conn.inputStream else conn.errorStream)
                ?.bufferedReader()?.use { it.readText() }.orEmpty()
            if (code !in 200..299) throw RuntimeException("同步失败 HTTP $code: ${text.take(120)}")
            return JSONObject(text)
        } finally {
            conn.disconnect()
        }
    }
}
