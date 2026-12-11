# Android Trime-SpeakMore Module

Complete Android streaming voice input engine, 14-key Shuangjian direct mixed-English theme installer, debounced edit-tracker, and 3-platform Rime dictionary sync integrated into **Trime (`osfans/trime` v3.3.12)**.

## Contents

- `speakmore/` — All Kotlin sources (`StreamingAsrClient.kt`, `SpeakMoreEngine.kt`, `SpeakMoreSettingsActivity.kt`, `ShuangjianThemeInstaller.kt`, `Gemini.kt`, `VertexAuth.kt`, `EditTracker.kt`, `SyncClient.kt`, `Prompts.kt`, `SpeakMoreConfig.kt`, etc.)
- `res/` — Settings UI layout (`activity_speakmore_settings.xml`) and card drawable (`speakmore_card_bg.xml`)
- `assets/system_prompt.txt` — Voice dictation system prompt
- `test/` — JVM unit tests (`PromptsTest.kt`)
- `trime-v3.3.12-hooks.patch` — Minimal integration hooks into `osfans/trime` tag `v3.3.12` (InputBarDelegate, TrimeInputMethodService, KeyboardActionListener, KeyView, MainFragment, Gradle deps)

## Building the APK from `osfans/trime` v3.3.12

```bash
git clone --depth 1 --branch v3.3.12 https://github.com/osfans/trime.git trime-speakmore
cd trime-speakmore
git apply /path/to/speakmore/android/trime-v3.3.12-hooks.patch
cp -r /path/to/speakmore/android/speakmore app/src/main/java/com/osfans/trime/
cp -r /path/to/speakmore/android/test app/src/test/java/com/osfans/trime/speakmore
cp -r /path/to/speakmore/android/res/* app/src/main/res/
cp /path/to/speakmore/android/assets/system_prompt.txt app/src/main/assets/
./gradlew :app:testDebugUnitTest :app:assembleDebug
```
