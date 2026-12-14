/*
 * SPDX-FileCopyrightText: 2026 SpeakMore contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

package com.osfans.trime.speakmore

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

/**
 * Self-hosted in-app OTA updater backed by Ubuntu 3080 SpeakMore Hub (:8795).
 * Checks `/api/v1/apk/latest`, downloads `/api/v1/apk/download` with SHA-256 verification,
 * and launches Android's native package installer via FileProvider.
 */
object AppUpdater {
    const val CURRENT_VERSION_CODE = 10
    const val CURRENT_VERSION_NAME = "v10"

    data class ReleaseInfo(
        val versionCode: Int,
        val versionName: String,
        val sha256: String,
        val sizeBytes: Long,
        val changelog: String,
        val publishedAt: String,
        val downloadPath: String,
    ) {
        val isNewer: Boolean get() = versionCode > CURRENT_VERSION_CODE
    }

    private fun normalizeBase(url: String): String = url.trim().trimEnd('/')

    fun checkLatest(syncUrl: String, syncToken: String): ReleaseInfo {
        val base = normalizeBase(syncUrl)
        require(base.isNotEmpty() && !base.equals("off", ignoreCase = true)) {
            "未配置 3080 Hub 同步地址"
        }
        val conn = (URL("$base/api/v1/apk/latest").openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            connectTimeout = 5_000
            readTimeout = 10_000
            if (syncToken.isNotBlank()) setRequestProperty("Authorization", "Bearer ${syncToken.trim()}")
        }
        val code = conn.responseCode
        val body = runCatching {
            (if (code in 200..299) conn.inputStream else conn.errorStream)?.bufferedReader(Charsets.UTF_8)?.readText().orEmpty()
        }.getOrDefault("")
        conn.disconnect()
        if (code == 404) error("3080 Hub 尚未发布新版 APK")
        if (code == 401) error("同步口令无效（401），请检查高级设置里的同步口令")
        if (code !in 200..299) error("检查更新失败 (HTTP $code)")

        val json = JSONObject(body)
        return ReleaseInfo(
            versionCode = json.optInt("version_code", 0),
            versionName = json.optString("version_name", "v0"),
            sha256 = json.optString("sha256", ""),
            sizeBytes = json.optLong("size_bytes", 0L),
            changelog = json.optString("changelog", ""),
            publishedAt = json.optString("published_at", ""),
            downloadPath = json.optString("download_path", "/api/v1/apk/download"),
        )
    }

    fun downloadAndVerify(
        context: Context,
        syncUrl: String,
        syncToken: String,
        info: ReleaseInfo,
        onProgress: (Int) -> Unit = {},
    ): File {
        val base = normalizeBase(syncUrl)
        val path = if (info.downloadPath.startsWith("/")) info.downloadPath else "/${info.downloadPath}"
        val dir = File(context.cacheDir, "updates").apply { mkdirs() }
        // Clean previous cached APKs
        dir.listFiles()?.forEach { if (it.name.endsWith(".apk")) it.delete() }
        val tmp = File(dir, "speakmore-${info.versionName}.apk.tmp")
        val target = File(dir, "speakmore-${info.versionName}.apk")

        val conn = (URL("$base$path").openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            connectTimeout = 8_000
            readTimeout = 60_000
            if (syncToken.isNotBlank()) setRequestProperty("Authorization", "Bearer ${syncToken.trim()}")
        }
        val code = conn.responseCode
        if (code !in 200..299) {
            conn.disconnect()
            error("下载 APK 失败 (HTTP $code)")
        }
        val total = if (conn.contentLengthLong > 0) conn.contentLengthLong else info.sizeBytes
        val digest = MessageDigest.getInstance("SHA-256")
        var downloaded = 0L
        var lastPct = -1
        conn.inputStream.use { input ->
            FileOutputStream(tmp).use { output ->
                val buf = ByteArray(65536)
                while (true) {
                    val n = input.read(buf)
                    if (n <= 0) break
                    output.write(buf, 0, n)
                    digest.update(buf, 0, n)
                    downloaded += n
                    if (total > 0) {
                        val pct = ((downloaded * 100) / total).toInt().coerceIn(0, 100)
                        if (pct != lastPct) {
                            lastPct = pct
                            onProgress(pct)
                        }
                    }
                }
            }
        }
        conn.disconnect()

        val actualSha = digest.digest().joinToString("") { "%02x".format(it) }
        if (info.sha256.isNotBlank() && !actualSha.equals(info.sha256, ignoreCase = true)) {
            tmp.delete()
            error("安装包 SHA-256 校验失败，已取消安装")
        }
        if (target.exists()) target.delete()
        if (!tmp.renameTo(target)) {
            tmp.copyTo(target, overwrite = true)
            tmp.delete()
        }
        onProgress(100)
        return target
    }

    /** Returns true if installer launched, false if user must first grant unknown-app install permission. */
    fun launchInstaller(activity: Activity, apkFile: File): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !activity.packageManager.canRequestPackageInstalls()) {
            val intent = Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:${activity.packageName}"),
            )
            activity.startActivity(intent)
            return false
        }
        val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", apkFile)
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        activity.startActivity(intent)
        return true
    }
}
