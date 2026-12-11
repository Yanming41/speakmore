/*
 * SPDX-FileCopyrightText: 2026 SpeakMore contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

package com.osfans.trime.speakmore

import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.security.KeyFactory
import java.security.PrivateKey
import java.security.Signature
import java.security.spec.PKCS8EncodedKeySpec
import java.util.concurrent.ConcurrentHashMap

const val DEFAULT_VERTEX_LOCATION = "us"
private const val DEFAULT_TOKEN_URI = "https://oauth2.googleapis.com/token"
private const val CLOUD_PLATFORM_SCOPE = "https://www.googleapis.com/auth/cloud-platform"
private const val TOKEN_REFRESH_SKEW_MS = 120_000L
private const val TOKEN_TIMEOUT_MS = 10_000

data class ServiceAccountCreds(
    val projectId: String,
    val clientEmail: String,
    val privateKeyPem: String,
    val tokenUri: String = DEFAULT_TOKEN_URI,
)

fun normalizeVertexLocation(location: String?): String =
    location?.trim()?.lowercase()?.ifEmpty { DEFAULT_VERTEX_LOCATION } ?: DEFAULT_VERTEX_LOCATION

fun isVertexExpressKey(key: String?): Boolean {
    val clean = key?.trim().orEmpty()
    return clean.startsWith("vertex:") || clean.startsWith("AQ.")
}

fun stripVertexPrefix(key: String): String =
    key.trim().removePrefix("vertex:").trim()

fun parseServiceAccountJson(jsonText: String): ServiceAccountCreds {
    val obj = runCatching { JSONObject(jsonText.trim()) }.getOrElse {
        throw IllegalArgumentException("Service Account JSON 格式不对：${it.message}")
    }
    val projectId = obj.optString("project_id").trim()
    val clientEmail = obj.optString("client_email").trim()
    val privateKey = obj.optString("private_key").trim()
    val tokenUri = obj.optString("token_uri").trim().ifEmpty { DEFAULT_TOKEN_URI }
    if (projectId.isEmpty() || clientEmail.isEmpty() || privateKey.isEmpty()) {
        throw IllegalArgumentException("Service Account JSON 缺少 project_id / client_email / private_key")
    }
    return ServiceAccountCreds(projectId, clientEmail, privateKey, tokenUri)
}

fun vertexEndpoint(
    model: String,
    location: String?,
    projectId: String? = null,
    useExpress: Boolean = false,
): String {
    val loc = normalizeVertexLocation(location)
    val host = when {
        useExpress || loc == "global" -> "aiplatform.googleapis.com"
        loc == "us" || loc == "eu" -> "aiplatform.$loc.rep.googleapis.com"
        else -> "$loc-aiplatform.googleapis.com"
    }
    val cleanModel = model.trim()
    return when {
        useExpress -> "https://$host/v1beta1/publishers/google/models/$cleanModel:generateContent"
        !projectId.isNullOrBlank() -> "https://$host/v1beta1/projects/${projectId.trim()}/locations/$loc/publishers/google/models/$cleanModel:generateContent"
        else -> throw IllegalArgumentException("Vertex AI 需要 project_id 或 Express key")
    }
}

fun parsePkcs8PrivateKey(pem: String): PrivateKey {
    val clean = pem
        .replace("\\n", "\n")
        .replace("-----BEGIN PRIVATE KEY-----", "")
        .replace("-----END PRIVATE KEY-----", "")
        .replace(Regex("\\s+"), "")
    val der = Base64Compat.decode(clean)
    return KeyFactory.getInstance("RSA").generatePrivate(PKCS8EncodedKeySpec(der))
}

fun mintJwtAssertion(creds: ServiceAccountCreds, nowEpochSec: Long = System.currentTimeMillis() / 1000L): String {
    val header = Base64Compat.encodeUrlNoPad("""{"alg":"RS256","typ":"JWT"}""".toByteArray(Charsets.UTF_8))
    val claims = JSONObject()
        .put("iss", creds.clientEmail)
        .put("scope", CLOUD_PLATFORM_SCOPE)
        .put("aud", creds.tokenUri)
        .put("iat", nowEpochSec)
        .put("exp", nowEpochSec + 3600L)
        .toString()
    val payload = Base64Compat.encodeUrlNoPad(claims.toByteArray(Charsets.UTF_8))
    val signingInput = "$header.$payload"
    val sig = Signature.getInstance("SHA256withRSA").apply {
        initSign(parsePkcs8PrivateKey(creds.privateKeyPem))
        update(signingInput.toByteArray(Charsets.US_ASCII))
    }.sign()
    return "$signingInput.${Base64Compat.encodeUrlNoPad(sig)}"
}

object VertexTokenCache {
    private data class CachedToken(val token: String, val expiresAtMs: Long)

    private val cache = ConcurrentHashMap<String, CachedToken>()
    private val locks = ConcurrentHashMap<String, Any>()

    fun getAccessToken(creds: ServiceAccountCreds): String {
        val cacheKey = "${creds.projectId}:${creds.clientEmail}"
        val now = System.currentTimeMillis()
        cache[cacheKey]?.let { hit ->
            if (now + TOKEN_REFRESH_SKEW_MS < hit.expiresAtMs) return hit.token
        }
        val lock = locks.getOrPut(cacheKey) { Any() }
        synchronized(lock) {
            val again = System.currentTimeMillis()
            cache[cacheKey]?.let { hit ->
                if (again + TOKEN_REFRESH_SKEW_MS < hit.expiresAtMs) return hit.token
            }
            val fetched = exchangeJwtForToken(creds)
            cache[cacheKey] = fetched
            return fetched.token
        }
    }

    private fun exchangeJwtForToken(creds: ServiceAccountCreds): CachedToken {
        val assertion = mintJwtAssertion(creds)
        val form = "grant_type=" +
            URLEncoder.encode("urn:ietf:params:oauth:grant-type:jwt-bearer", "UTF-8") +
            "&assertion=" +
            URLEncoder.encode(assertion, "UTF-8")
        val conn = URL(creds.tokenUri).openConnection() as HttpURLConnection
        try {
            conn.requestMethod = "POST"
            conn.connectTimeout = TOKEN_TIMEOUT_MS
            conn.readTimeout = TOKEN_TIMEOUT_MS
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/x-www-form-urlencoded; charset=utf-8")
            conn.outputStream.use { it.write(form.toByteArray(Charsets.UTF_8)) }
            val code = conn.responseCode
            val text = (if (code in 200..299) conn.inputStream else conn.errorStream)
                ?.bufferedReader()?.use { it.readText() }.orEmpty()
            if (code !in 200..299) {
                throw IOException("Vertex OAuth 换取 token 失败（HTTP $code）：${text.take(200)}")
            }
            val obj = JSONObject(text)
            val accessToken = obj.optString("access_token").trim()
            val expiresIn = obj.optLong("expires_in", 3600L)
            if (accessToken.isEmpty()) throw IOException("Vertex OAuth 没有返回 access_token")
            return CachedToken(accessToken, System.currentTimeMillis() + expiresIn * 1000L)
        } finally {
            conn.disconnect()
        }
    }
}
