/*
 * SPDX-FileCopyrightText: 2026 SpeakMore contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

package com.osfans.trime.speakmore

object EditTracker {
    private const val ANCHOR_LEN = 48

    data class TrackedPaste(
        val audioId: String,
        val inserted: String,
        val prefixAnchor: String,
        val suffixAnchor: String,
        val app: String?,
        val createdAtMs: Long,
        var lastObserved: String = inserted,
        var lastEditAtMs: Long = createdAtMs,
        var clearedByDelete: Boolean = false,
        var finalized: Boolean = false,
    )

    fun isAbandonedStub(paste: TrackedPaste, candidate: String): Boolean {
        val trimmed = candidate.trim()
        if (trimmed.isEmpty()) return true
        if (paste.clearedByDelete) return true
        // User held Backspace to wipe a dictated sentence; lastObserved often freezes on final 1-2 chars
        if (paste.inserted.trim().length >= 6 && trimmed.length <= 2) return true
        return false
    }

    fun createAnchor(beforeAtPaste: String, afterAtPaste: String, inserted: String, audioId: String, app: String?, nowMs: Long): TrackedPaste =
        TrackedPaste(
            audioId = audioId,
            inserted = inserted,
            prefixAnchor = beforeAtPaste.takeLast(ANCHOR_LEN),
            suffixAnchor = afterAtPaste.take(ANCHOR_LEN),
            app = app,
            createdAtMs = nowMs,
        )

    fun extractEdited(paste: TrackedPaste, fullWindowText: String): String? {
        if (fullWindowText.isEmpty()) return null
        val startIdx = if (paste.prefixAnchor.isEmpty()) {
            0
        } else {
            val idx = fullWindowText.indexOf(paste.prefixAnchor)
            if (idx < 0) return null
            idx + paste.prefixAnchor.length
        }
        val endIdx = if (paste.suffixAnchor.isEmpty()) {
            fullWindowText.length
        } else {
            val idx = fullWindowText.lastIndexOf(paste.suffixAnchor)
            if (idx < startIdx) return null
            idx
        }
        val current = fullWindowText.substring(startIdx, endIdx)
        if (current.isEmpty() || current.length > paste.inserted.length * 3 + 40) return null
        return current
    }
}
