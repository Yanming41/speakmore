/*
 * SPDX-FileCopyrightText: 2026 SpeakMore contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

package com.osfans.trime.speakmore

import android.content.Context
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.text.TextUtils
import android.view.Gravity
import android.view.View
import android.widget.LinearLayout
import android.widget.TextView
import com.osfans.trime.data.theme.ColorManager
import splitties.dimensions.dp
import splitties.views.dsl.core.Ui
import splitties.views.dsl.core.lParams
import splitties.views.dsl.core.matchParent
import splitties.views.dsl.core.wrapContent

/**
 * Compact status/waveform/action bar rendered inside Trime's quick bar whenever SpeakMore is active.
 */
class SpeakMoreBarUi(
    override val ctx: Context,
) : Ui {

    private val primaryTextColor = runCatching { ColorManager.getColor("candidate_text_color") }.getOrElse { 0xFFFFFFFF.toInt() }
    private val accentColor = runCatching { ColorManager.getColor("hilited_candidate_back_color") }.getOrElse { 0xFF3367D6.toInt() }
    private val accentTextColor = runCatching { ColorManager.getColor("hilited_candidate_text_color") }.getOrElse { 0xFFFFFFFF.toInt() }

    private val statusText = TextView(ctx).apply {
        textSize = 13f
        setTextColor(primaryTextColor)
        isSingleLine = true
        ellipsize = TextUtils.TruncateAt.END
        gravity = Gravity.CENTER_VERTICAL
        setPadding(ctx.dp(8), 0, ctx.dp(6), 0)
    }

    private fun makePill(label: String, emphasized: Boolean = false, onClick: () -> Unit): TextView =
        TextView(ctx).apply {
            text = label
            textSize = 12f
            typeface = Typeface.DEFAULT_BOLD
            setTextColor(if (emphasized) accentTextColor else primaryTextColor)
            gravity = Gravity.CENTER
            val hPad = ctx.dp(10)
            val vPad = ctx.dp(4)
            setPadding(hPad, vPad, hPad, vPad)
            background = GradientDrawable().apply {
                cornerRadius = ctx.dp(12).toFloat()
                if (emphasized) {
                    setColor(accentColor)
                } else {
                    setColor((primaryTextColor and 0x00FFFFFF) or 0x22000000)
                }
            }
            visibility = View.GONE
            setOnClickListener { onClick() }
        }

    private val finishBtn = makePill("完成", emphasized = true) { SpeakMoreEngine.finishAnyRecording() }
    private val cancelBtn = makePill("取消") { SpeakMoreEngine.cancelRecording() }
    private val undoAnchorBtn = makePill("撤回底稿", emphasized = true) { SpeakMoreEngine.onUndoAnchor() }
    private val setupBtn = makePill("设置", emphasized = true) { SpeakMoreEngine.openSettings(ctx) }
    private val closeBtn = makePill("×") { SpeakMoreEngine.dismissBanner() }

    override val root: LinearLayout = LinearLayout(ctx).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        setPadding(ctx.dp(6), 0, ctx.dp(6), 0)

        addView(statusText, LinearLayout.LayoutParams(0, matchParent, 1f))
        val btnParams = lParams(wrapContent, wrapContent) {
            marginStart = ctx.dp(4)
        }
        addView(undoAnchorBtn, btnParams)
        addView(finishBtn, btnParams)
        addView(cancelBtn, btnParams)
        addView(setupBtn, btnParams)
        addView(closeBtn, btnParams)
    }

    fun render(state: SpeakMoreBarState) {
        undoAnchorBtn.visibility = View.GONE
        finishBtn.visibility = View.GONE
        cancelBtn.visibility = View.GONE
        setupBtn.visibility = View.GONE
        closeBtn.visibility = View.GONE
        statusText.setOnClickListener(null)

        when (state) {
            SpeakMoreBarState.Hidden -> {
                statusText.text = ""
            }
            is SpeakMoreBarState.Recording -> {
                val bars = "▁▂▃▄▅▆▇"
                val bar = bars[(state.level * 4 * (bars.length - 1)).toInt().coerceIn(0, bars.length - 1)]
                if (state.livePreview.isNotBlank()) {
                    val revTag = if (state.revisedCount > 0) "↻${state.revisedCount} " else ""
                    val tail = if (state.livePreview.length > 26) "…${state.livePreview.takeLast(25)}" else state.livePreview
                    statusText.text = "🎤 ${state.seconds}s $bar $revTag$tail"
                } else {
                    val hint = if (state.holdMode) "松手完成" else "点完成"
                    statusText.text = "🎤 $hint  $bar  ${state.seconds}s"
                }
                finishBtn.visibility = View.VISIBLE
                cancelBtn.visibility = View.VISIBLE
            }
            is SpeakMoreBarState.Thinking -> {
                statusText.text = "⏳ ${state.stage}"
            }
            is SpeakMoreBarState.Result -> {
                statusText.text = state.text
                undoAnchorBtn.visibility = if (state.canUndoAnchor) View.VISIBLE else View.GONE
                closeBtn.visibility = View.VISIBLE
            }
            is SpeakMoreBarState.Error -> {
                statusText.text = "⚠ ${state.message}"
                if (state.needsSetup) {
                    setupBtn.visibility = View.VISIBLE
                    statusText.setOnClickListener { SpeakMoreEngine.openSettings(ctx) }
                }
                closeBtn.visibility = View.VISIBLE
            }
        }
    }
}
