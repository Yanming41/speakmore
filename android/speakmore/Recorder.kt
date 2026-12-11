/*
 * SPDX-FileCopyrightText: 2026 SpeakMore contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

package com.osfans.trime.speakmore

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.concurrent.thread

const val SAMPLE_RATE = 16_000
private const val MAX_SECONDS = 300

fun wavFromPcm(pcm: ByteArray, sampleRate: Int = SAMPLE_RATE): ByteArray {
    val header = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN)
    header.put("RIFF".toByteArray()).putInt(36 + pcm.size).put("WAVE".toByteArray())
    header.put("fmt ".toByteArray()).putInt(16).putShort(1).putShort(1)
        .putInt(sampleRate).putInt(sampleRate * 2).putShort(2).putShort(16)
    header.put("data".toByteArray()).putInt(pcm.size)
    return header.array() + pcm
}

fun levelOf(buffer: ByteArray, length: Int): Float {
    var peak = 0
    var i = 0
    while (i + 1 < length) {
        val sample = (buffer[i].toInt() and 0xFF) or (buffer[i + 1].toInt() shl 8)
        peak = maxOf(peak, kotlin.math.abs(sample.toShort().toInt()))
        i += 2
    }
    return peak / 32768f
}

class Recorder(
    private val onLevel: (Float) -> Unit,
    private val onLimit: () -> Unit,
    private val onPcm: ((ByteArray, Int) -> Unit)? = null,
) {
    private var record: AudioRecord? = null
    private var worker: Thread? = null
    private val pcm = ByteArrayOutputStream()
    @Volatile private var running = false

    @SuppressLint("MissingPermission")
    fun start() {
        val minBuffer = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        val audio = AudioRecord(
            MediaRecorder.AudioSource.VOICE_RECOGNITION,
            SAMPLE_RATE,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
            maxOf(minBuffer, SAMPLE_RATE),
        )
        if (audio.state != AudioRecord.STATE_INITIALIZED) {
            audio.release()
            throw IllegalStateException("麦克风打不开（可能被别的应用占着）")
        }
        synchronized(pcm) { pcm.reset() }
        audio.startRecording()
        record = audio
        running = true
        worker = thread(name = "speakmore-recorder") {
            val buffer = ByteArray(minBuffer)
            val limit = SAMPLE_RATE * 2 * MAX_SECONDS
            while (running) {
                val read = audio.read(buffer, 0, buffer.size)
                if (read <= 0) continue
                val size = synchronized(pcm) {
                    pcm.write(buffer, 0, read)
                    pcm.size()
                }
                onLevel(levelOf(buffer, read))
                onPcm?.invoke(buffer.copyOf(read), read)
                if (size >= limit) {
                    onLimit()
                    break
                }
            }
        }
    }

    fun stop(): ByteArray {
        stopInternal()
        return synchronized(pcm) { wavFromPcm(pcm.toByteArray()).also { pcm.reset() } }
    }

    fun cancel() {
        stopInternal()
        synchronized(pcm) { pcm.reset() }
    }

    private fun stopInternal() {
        running = false
        worker?.join(500)
        worker = null
        record?.run {
            runCatching { stop() }
            release()
        }
        record = null
    }

    fun seconds(): Float = synchronized(pcm) { pcm.size() / (SAMPLE_RATE * 2f) }
}
