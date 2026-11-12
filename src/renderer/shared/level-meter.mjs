// 麦克风和它的瞬时音量：悬浮条录音、首次引导里测麦克风，用的是这一份，测的就是录的那一路声音。
// 判断标准和原版一样（targets/typeless/docs/11-audio-recorder.md）：8 位波形只要偏离中点 1 格就算有信号。
// 它不是在判断有没有人说话，只是"麦克风有没有声音进来"。

/**
 * 打开麦克风。参数照原版（docs/11-audio-recorder.md）：单声道，回声消除、降噪、自动增益全部关掉，
 * 把未加工的声音交给模型
 */
const audioConstraints = { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false };

/** @param {string} [deviceId] 设置里选的麦克风；空 = 系统默认。选的那支拔掉了就退回默认，并在控制台留一句 */
export async function openMicrophone(deviceId = "") {
  if (deviceId) {
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: { ...audioConstraints, deviceId: { exact: deviceId } },
      });
    } catch (error) {
      console.warn("selected microphone unavailable, falling back to system default:", error?.name);
    }
  }
  return navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
}

/** 每隔这么久报一次音量 */
const LEVEL_INTERVAL_MS = 50;

/**
 * @param {MediaStream} stream 麦克风
 * @param {(level: number) => void} onLevel 0–1 的瞬时音量，每 50 ms 一次
 * @returns {{ hadSignal: () => boolean, stop: () => void }} hadSignal：到现在为止有没有过信号
 */
export function meterLevels(stream, onLevel) {
  const audioContext = new AudioContext();
  const analyser = audioContext.createAnalyser();
  analyser.fftSize = 512;
  audioContext.createMediaStreamSource(stream).connect(analyser);
  const waveform = new Uint8Array(analyser.fftSize);
  let peak = 0;
  const timer = setInterval(() => {
    analyser.getByteTimeDomainData(waveform);
    let deviation = 0;
    for (const sample of waveform) deviation = Math.max(deviation, Math.abs(sample - 128));
    peak = Math.max(peak, deviation);
    onLevel(deviation / 128);
  }, LEVEL_INTERVAL_MS);

  return {
    hadSignal: () => peak >= 1,
    stop() {
      clearInterval(timer);
      audioContext.close().catch((error) => console.warn("关闭 AudioContext 失败", error));
    },
  };
}
