/*
 * SPDX-FileCopyrightText: 2026 SpeakMore contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

package com.osfans.trime.speakmore

import android.annotation.SuppressLint
import android.content.Context
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

private const val PREFS = "speakmore_trime"
private const val KEY_ALIAS = "speakmore-trime-api-key"
private const val GCM_TAG_BITS = 128

const val DEFAULT_FALLBACK_MODEL = "gemini-3.5-flash-lite"

class SpeakMoreSettings(context: Context) {
    private val prefs = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    var model: String
        get() = prefs.getString("model", null)?.takeIf { it.isNotBlank() } ?: DEFAULT_MODEL
        set(value) = prefs.edit().putString("model", value.trim()).apply()

    var fallbackModel: String
        get() = prefs.getString("fallback_model", null)?.trim() ?: DEFAULT_FALLBACK_MODEL
        set(value) = prefs.edit().putString("fallback_model", value.trim()).apply()

    var vertexLocation: String
        get() = normalizeVertexLocation(prefs.getString("vertex_location", DEFAULT_VERTEX_LOCATION))
        set(value) = prefs.edit().putString("vertex_location", normalizeVertexLocation(value)).apply()

    /** off / fix_text / fix / fix_clean */
    var anchorMode: String
        get() = prefs.getString("anchor_mode", "off")?.takeIf { it in VALID_ANCHOR_MODES } ?: "off"
        set(value) = prefs.edit().putString("anchor_mode", value.trim().lowercase().takeIf { it in VALID_ANCHOR_MODES } ?: "off").apply()

    /** off / chunked_vad / paraformer / qwen3_bhpr / hybrid_2pass / gemini_direct */
    var streamMode: String
        get() = prefs.getString("stream_mode", "hybrid_2pass")?.takeIf { it in VALID_STREAM_MODES } ?: "hybrid_2pass"
        set(value) = prefs.edit().putString("stream_mode", value.trim().lowercase().takeIf { it in VALID_STREAM_MODES } ?: "off").apply()

    /** local_3080 / gemini / off */
    var s2wBackend: String
        get() = prefs.getString("s2w_backend", "gemini")?.takeIf { it in VALID_S2W_BACKENDS } ?: "gemini"
        set(value) = prefs.edit().putString("s2w_backend", value.trim().lowercase().takeIf { it in VALID_S2W_BACKENDS } ?: "gemini").apply()

    /** 边说边把流式动态回改文本实时投进当前输入框 (setComposingText) */
    var liveComposing: Boolean
        get() = prefs.getBoolean("live_composing", true)
        set(value) = prefs.edit().putBoolean("live_composing", value).apply()

    /** 说话换气停顿时后台分段预润色，长句松手延迟可从 ~1.2s 压到 ~0.5s */
    var liveS2w: Boolean
        get() = prefs.getBoolean("live_s2w", true)
        set(value) = prefs.edit().putBoolean("live_s2w", value).apply()

    /** Gemini 纠错时是否顺便删除「嗯/那个/就是」等口癖语气词；默认关闭（只纠错字与英文，保留原味语气） */
    var geminiCleanFillers: Boolean
        get() = prefs.getBoolean("gemini_clean_fillers", false)
        set(value) = prefs.edit().putBoolean("gemini_clean_fillers", value).apply()

    var asrUrl: String
        get() = prefs.getString("asr_url", "").orEmpty().trim().trimEnd('/')
        set(value) = prefs.edit().putString("asr_url", value.trim().trimEnd('/')).apply()

    var syncUrl: String
        get() = prefs.getString("sync_url", "").orEmpty().trim().trimEnd('/')
        set(value) = prefs.edit().putString("sync_url", value.trim().trimEnd('/')).apply()

    var dictionaryText: String
        get() = prefs.getString("dictionary", "").orEmpty()
        set(value) = prefs.edit().putString("dictionary", value).apply()

    /** 长按空格键直接按住说话（松开即整理上屏） */
    var holdSpaceToSpeak: Boolean
        get() = prefs.getBoolean("hold_space_to_speak", true)
        set(value) = prefs.edit().putBoolean("hold_space_to_speak", value).apply()

    val dictionary: List<DictionaryWord> get() = parseDictionary(dictionaryText)

    val hasKey: Boolean get() = prefs.contains("key")
    val hasVertexSa: Boolean get() = prefs.contains("vertex_sa")
    val hasCredential: Boolean get() = hasVertexSa || hasKey
    val hasSyncToken: Boolean get() = prefs.contains("sync_token")
    val vertexProjectId: String? get() = prefs.getString("vertex_project_id", null)?.takeIf { it.isNotBlank() }

    val apiKey: String? get() = decryptPref("key")
    fun saveKey(key: String) {
        val clean = key.trim()
        if (clean.isEmpty()) prefs.edit().remove("key").apply()
        else encryptPref("key", clean)
    }

    val vertexServiceAccountJson: String? get() = decryptPref("vertex_sa")
    fun saveVertexServiceAccountJson(jsonText: String) {
        val clean = jsonText.trim()
        if (clean.isEmpty()) {
            prefs.edit().remove("vertex_sa").remove("vertex_project_id").apply()
            return
        }
        val parsed = parseServiceAccountJson(clean)
        encryptPref("vertex_sa", clean)
        prefs.edit().putString("vertex_project_id", parsed.projectId).apply()
    }

    val credentialSummary: String
        get() = when {
            hasVertexSa -> "Vertex SA (${vertexProjectId ?: "已配置"}) @ $vertexLocation"
            isVertexExpressKey(apiKey) -> "Vertex Express @ $vertexLocation"
            hasKey -> "AI Studio"
            else -> "未配置"
        }

    fun createGemini(): Gemini? {
        val sa = vertexServiceAccountJson
        val key = apiKey
        if (sa.isNullOrBlank() && key.isNullOrBlank()) return null
        return Gemini(
            apiKey = key,
            model = model,
            fallbackModel = fallbackModel,
            vertexServiceAccountJson = sa,
            vertexLocation = vertexLocation,
        )
    }

    val syncToken: String? get() = decryptPref("sync_token")
    fun saveSyncToken(token: String) {
        if (token.trim().isEmpty()) prefs.edit().remove("sync_token").apply()
        else encryptPref("sync_token", token.trim())
    }

    private fun decryptPref(prefKey: String): String? {
        val stored = prefs.getString(prefKey, null) ?: return null
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            return runCatching { String(Base64.decode(stored, Base64.NO_WRAP)) }.getOrNull()
        }
        return runCatching {
            val bytes = Base64.decode(stored, Base64.NO_WRAP)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, secretKey(), GCMParameterSpec(GCM_TAG_BITS, bytes, 0, 12))
            String(cipher.doFinal(bytes, 12, bytes.size - 12))
        }.getOrNull()
    }

    private fun encryptPref(prefKey: String, plaintext: String) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            prefs.edit().putString(prefKey, Base64.encodeToString(plaintext.toByteArray(), Base64.NO_WRAP)).apply()
            return
        }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, secretKey())
        val stored = cipher.iv + cipher.doFinal(plaintext.toByteArray())
        prefs.edit().putString(prefKey, Base64.encodeToString(stored, Base64.NO_WRAP)).apply()
    }

    @SuppressLint("NewApi")
    private fun secretKey(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(
            KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build(),
        )
        return generator.generateKey()
    }

    companion object {
        private val VALID_ANCHOR_MODES = setOf("off", "fix_text", "fix", "fix_clean")
        val VALID_STREAM_MODES = setOf("off", "chunked_vad", "paraformer", "qwen3_bhpr", "hybrid_2pass", "gemini_direct")
        val VALID_S2W_BACKENDS = setOf("local_3080", "gemini", "off")
    }
}
