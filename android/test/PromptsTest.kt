/*
 * SPDX-FileCopyrightText: 2026 SpeakMore contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

package com.osfans.trime.speakmore

import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PromptsTest {
    @Test
    fun `Base64Compat 标准编码解码和 URL 无填充编码正确`() {
        val raw = "Hello-SpeakMore-中文-123".toByteArray(Charsets.UTF_8)
        assertArrayEquals(raw, Base64Compat.decode(Base64Compat.encode(raw)))
        val url = Base64Compat.encodeUrlNoPad(byteArrayOf(-1, -2, 0, 1, 63))
        assertTrue(!url.contains('+') && !url.contains('/') && !url.contains('='))
        assertArrayEquals(byteArrayOf(-1, -2, 0, 1, 63), Base64Compat.decode(url))
    }

    @Test
    fun `词典：一行一个词，等号后面是常被听成的说法，空行和注释不算`() {
        val words = parseDictionary("SpeakMore\n\n# 注释\nPi agent=派 agent，派agent\n=没有词\n")
        assertEquals(listOf(DictionaryWord("SpeakMore"), DictionaryWord("Pi agent", listOf("派 agent", "派agent"))), words)
    }

    @Test
    fun `词典写成一段：有听成的说法时写在括号里，空词典是 null`() {
        assertNull(formatDictionary(emptyList()))
        val text = formatDictionary(listOf(DictionaryWord("Pi", listOf("派"))))!!
        assertTrue(text.startsWith("<个人词典>\nPi（常被听成：派）\n</个人词典>\n"))
    }

    @Test
    fun `输入框上下文：什么字都没有时不交，有字时带上应用`() {
        assertNull(formatContext(FieldContext(app = "com.discord")))
        assertNull(formatContext(null))
        val text = formatContext(FieldContext(app = "com.discord", before = "用 Pi"))!!
        assertTrue(text.startsWith("<输入框上下文>\n应用：com.discord\n\n输入框里光标前的文字：\n用 Pi\n</输入框上下文>\n"))
    }

    @Test
    fun `光标前留靠近光标的那段，光标后留开头那段`() {
        val limited = limitField(FieldContext(before = "x".repeat(1500) + "近", after = "近" + "y".repeat(500)))
        assertEquals(1000, limited.before.length)
        assertTrue(limited.before.endsWith("近"))
        assertEquals(300, limited.after.length)
        assertTrue(limited.after.startsWith("近"))
    }

    @Test
    fun `上下文和词典都有时上下文在前，都没有时是 null`() {
        assertNull(formatHints(null, emptyList()))
        val text = formatHints(FieldContext(before = "a"), listOf(DictionaryWord("b")))!!
        assertTrue(text.indexOf("<输入框上下文>") < text.indexOf("<个人词典>"))
    }

    @Test
    fun `成品收尾：无人声是空的，去掉开头漏出来的外文词和最后的句号`() {
        assertEquals("", textFromModelOutput("<无人声>"))
        assertEquals("", textFromModelOutput(null))
        assertEquals("今天开会。明天再说", textFromModelOutput("me今天开会。明天再说。"))
        assertEquals("好的", textFromModelOutput("thought\n好的"))
        assertEquals("Hello 世界", textFromModelOutput("Hello 世界"))
    }

    @Test
    fun `请求：上下文、录音、提醒依次放，思考档位按模型自适应`() {
        val lite = buildRequest("系统", "上下文", "QUJD", "audio/wav", "gemini-3.5-flash-lite")
        val parts = lite.getJSONArray("contents").getJSONObject(0).getJSONArray("parts")
        assertEquals("上下文", parts.getJSONObject(0).getString("text"))
        assertEquals("QUJD", parts.getJSONObject(1).getJSONObject("inlineData").getString("data"))
        assertEquals(taskReminder(), parts.getJSONObject(2).getString("text"))
        assertEquals("MINIMAL", lite.getJSONObject("generationConfig").getJSONObject("thinkingConfig").getString("thinkingLevel"))

        val f38 = buildRequest("系统", null, "QUJD", "audio/wav", "gemini-3.8-flash")
        assertEquals(2, f38.getJSONArray("contents").getJSONObject(0).getJSONArray("parts").length())
        assertEquals("LOW", f38.getJSONObject("generationConfig").getJSONObject("thinkingConfig").getString("thinkingLevel"))

        val f25 = buildRequest("系统", null, "QUJD", "audio/wav", "gemini-2.5-flash")
        assertEquals(0, f25.getJSONObject("generationConfig").getJSONObject("thinkingConfig").getInt("thinkingBudget"))
    }

    @Test
    fun `回复：跳过思考过程，拼起文字；被拦下时说原因`() {
        val reply = JSONObject("""{"candidates":[{"content":{"parts":[{"text":"想","thought":true},{"text":"成"},{"text":"品"}]}}]}""")
        assertEquals("成品", parseReply(reply.toString()))
        val blocked = runCatching { parseReply("""{"promptFeedback":{"blockReason":"SAFETY"}}""") }.exceptionOrNull()
        assertTrue(blocked!!.message!!.contains("SAFETY"))
    }

    @Test
    fun `HTTP 错误换成能看懂的话`() {
        assertTrue(describeError(402, """{"error":{"message":"Your prepayment credits are depleted"}}""").startsWith("预付余额用完了"))
        assertTrue(describeError(429, "").startsWith("超出额度"))
    }

    @Test
    fun `WAV 头：44 字节，长度和采样率写对`() {
        val wav = wavFromPcm(ByteArray(320))
        assertEquals(364, wav.size)
        assertEquals("RIFF", String(wav, 0, 4))
        assertEquals(320, (wav[40].toInt() and 0xFF) or ((wav[41].toInt() and 0xFF) shl 8))
        assertEquals(16000, (wav[24].toInt() and 0xFF) or ((wav[25].toInt() and 0xFF) shl 8))
    }

    @Test
    fun `底稿纠错：只改存在的片段，fix 不删字、fix_clean 可删口头禅`() {
        val raw = """```json
            {"edits":[{"from":"派 agent","to":"Pi agent","why":"专有名词"},{"from":"那个 ","to":"","why":"口头禅"},{"from":"不存在的词","to":"x","why":"幻觉"}]}
        ```""".trimIndent()
        val edits = parseEdits(raw)
        assertEquals(3, edits.size)
        val fixOnly = applyEdits("那个 派 agent 跑一下", edits, clean = false)
        assertEquals("那个 Pi agent 跑一下", fixOnly.text)
        assertEquals(1, fixOnly.applied.size)
        assertEquals(2, fixOnly.rejected)

        val fixClean = applyEdits("那个 派 agent 跑一下", edits, clean = true)
        assertEquals("Pi agent 跑一下", fixClean.text)
        assertEquals(2, fixClean.applied.size)
        assertEquals(1, fixClean.rejected)
    }

    @Test
    fun `修改追踪：前后锚点在就能抽出用户改后的片段，清空或暴涨返回 null`() {
        val paste = EditTracker.createAnchor("前面原本的字：", "，后面原本的字", "现在这个速度很难移", "id1", "com.discord", 1000L)
        val edited = EditTracker.extractEdited(paste, "前面原本的字：现在这个速度很满意，后面原本的字")
        assertEquals("现在这个速度很满意", edited)
        assertNull(EditTracker.extractEdited(paste, ""))
        assertNull(EditTracker.extractEdited(paste, "前面原本的字：，后面原本的字"))
    }

    @Test
    fun `学词解析与词典回写`() {
        val learned = parseLearnedWords("""{"words":[{"term":"dsh","heard":"DSA"},{"term":"dsh","heard":"dsh"}]}""")
        assertEquals(2, learned.size)
        assertEquals(listOf("DSA"), learned[0].heard)
        assertEquals("dsh=DSA\nSpeakMore", formatDictionaryText(listOf(DictionaryWord("dsh", listOf("DSA")), DictionaryWord("SpeakMore"))))
    }

    @Test
    fun `Vertex 区域与端点拼接、Express 识别及 JWT RS256 签发`() {
        assertEquals("us", normalizeVertexLocation(null))
        assertEquals("us", normalizeVertexLocation("  "))
        assertEquals("global", normalizeVertexLocation("GLOBAL"))
        assertTrue(isVertexExpressKey("vertex:AQ.abc"))
        assertTrue(isVertexExpressKey("AQ.xyz"))
        assertEquals("AQ.abc", stripVertexPrefix("vertex:AQ.abc"))

        assertEquals(
            "https://aiplatform.us.rep.googleapis.com/v1beta1/projects/p1/locations/us/publishers/google/models/gemini-3.8-flash:generateContent",
            vertexEndpoint("gemini-3.8-flash", "us", projectId = "p1"),
        )
        assertEquals(
            "https://us-central1-aiplatform.googleapis.com/v1beta1/projects/p1/locations/us-central1/publishers/google/models/gemini-3.8-flash:generateContent",
            vertexEndpoint("gemini-3.8-flash", "us-central1", projectId = "p1"),
        )
        assertEquals(
            "https://aiplatform.googleapis.com/v1beta1/publishers/google/models/gemini-3.8-flash:generateContent",
            vertexEndpoint("gemini-3.8-flash", "global", useExpress = true),
        )

        val kp = java.security.KeyPairGenerator.getInstance("RSA").apply { initialize(2048) }.generateKeyPair()
        val pkcs8B64 = Base64Compat.encode(kp.private.encoded)
        val saJson = JSONObject()
            .put("project_id", "proj-1")
            .put("client_email", "sa@proj-1.iam.gserviceaccount.com")
            .put("private_key", "-----BEGIN PRIVATE KEY-----\n$pkcs8B64\n-----END PRIVATE KEY-----\n")
            .toString()
        val creds = parseServiceAccountJson(saJson)
        val jwt = mintJwtAssertion(creds, nowEpochSec = 1_700_000_000L)
        val segments = jwt.split('.')
        assertEquals(3, segments.size)
        val sigVerifier = java.security.Signature.getInstance("SHA256withRSA").apply {
            initVerify(kp.public)
            update("${segments[0]}.${segments[1]}".toByteArray(Charsets.US_ASCII))
        }
        assertTrue(sigVerifier.verify(Base64Compat.decode(segments[2])))
    }

    @Test
    fun `3080 ASR 上下文打包不超过上限并包含词典与光标邻近文字`() {
        val ctx = buildAnchorContext(
            context = FieldContext(app = "com.tencent.mm", before = "打开", after = "继续"),
            dictionary = listOf(DictionaryWord("SpeakMore"), DictionaryWord("Qwen3-ASR")),
            recentTexts = listOf("第一句", "第二句"),
            maxChars = 900,
        )
        assertTrue(ctx.length <= 900)
        assertTrue("SpeakMore" in ctx)
        assertTrue("Qwen3-ASR" in ctx)
        assertTrue("com.tencent.mm" in ctx)
        assertTrue("第二句" in ctx)
    }

    @Test
    fun `RMS 计算静音为 0、满幅正负脉冲接近 0_5`() {
        assertEquals(0f, rmsOfPcm16(ByteArray(320)), 1e-5f)
        val halfScale = ByteArray(4)
        // Little-endian +16384 = 0x4000 -> [0x00, 0x40], -16384 = 0xC000 -> [0x00, 0xC0]
        halfScale[0] = 0x00
        halfScale[1] = 0x40
        halfScale[2] = 0x00
        halfScale[3] = 0xC0.toByte()
        assertEquals(0.5f, rmsOfPcm16(halfScale), 1e-3f)
    }

    @Test
    fun `VAD 分片器：说话满最小长度遇到 300ms 停顿自动切分，尾部完整刷出`() {
        val acc = VadChunkAccumulator(sampleRate = 16000, minChunkSec = 1.8f, maxChunkSec = 5.2f, silenceHoldMs = 300)
        val loud100ms = ByteArray(3200) { idx -> if (idx % 2 == 1) 0x10 else 0x00 } // amplitude ~4096/32768 = 0.125
        val quiet100ms = ByteArray(3200) // silence

        // Feed 1.6s loud -> should NOT emit yet even with 200ms silence (<1.8s)
        repeat(16) { assertTrue(acc.pushPcm(loud100ms).isEmpty()) }
        assertTrue(acc.pushPcm(quiet100ms).isEmpty())
        assertTrue(acc.pushPcm(quiet100ms).isEmpty())

        // 1.8s total reached + 3rd 100ms silent frame (300ms total silence) -> emits 1st chunk!
        val emitted = acc.pushPcm(quiet100ms)
        assertEquals(1, emitted.size)
        assertEquals(19 * 3200, emitted[0].size)

        // Feed 0.5s tail speech and flush
        repeat(5) { assertTrue(acc.pushPcm(loud100ms).isEmpty()) }
        val tail = acc.flushTail()
        assertEquals(5 * 3200, tail.size)
    }

    @Test
    fun `VAD 分片器：连续不停顿说话满 maxChunkSec 强制软切分避免堆积`() {
        val acc = VadChunkAccumulator(sampleRate = 16000, minChunkSec = 1.8f, maxChunkSec = 2.5f, silenceHoldMs = 300)
        val loud100ms = ByteArray(3200) { idx -> if (idx % 2 == 1) 0x10 else 0x00 }
        var cuts = 0
        repeat(26) {
            cuts += acc.pushPcm(loud100ms).size
        }
        assertEquals(1, cuts)
        assertEquals(3200, acc.flushTail().size)
    }
}
