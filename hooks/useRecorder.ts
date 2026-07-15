import { useCallback, useRef, useState } from "react";
import {
  createStartedStopWatch,
  createStoppedStopWatch,
  getStopWatchDuration,
  StopWatch,
  tickStopWatch,
} from "@/lib/stopWatch";
import useAutoResetState from "./useAutoResetState";
import { PitchDetector } from "pitchy";
import { useWakeLock } from "./useWakeLock";
import { getDifferenceInCents } from "@/lib/music";
import { useOnExit } from "./useOnExit";
import {
  polishRecordingForPlayback,
  createSoftClipCurve,
} from "@/lib/audioPolish";

const fftLength = 16 * 1024;
const musicDetectionWindowSize = 100;

function isFakeMode() {
  return process.env.NEXT_PUBLIC_FAKE_RECORDER === "true";
}

export function useRecorder(tuning: number, limitLength: number = -1) {
  const { request, release } = useWakeLock();
  const [isRecording, setIsRecording] = useState<boolean>(false);
  const isRecordingRef = useRef<boolean>(isRecording);
  isRecordingRef.current = isRecording;
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [stopWatch, setStopWatch] = useState<StopWatch>(
    createStoppedStopWatch(),
  );
  const [totalDuration, setTotalDuration] = useState<number>(0);
  const [recordedBlob, setRecordedBlob] = useState<Blob | null>(null);
  const [message, setMessage] = useAutoResetState<string | null>(null, 5000);
  const centMeasurements = useRef<Map<number, number>>(new Map());
  const [cents, setCents] = useState<number>(0);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioElementRef = useRef<HTMLAudioElement | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const analyserNodeRef = useRef<AnalyserNode | null>(null);
  const pitchDetectorRef = useRef<PitchDetector<Float32Array>>(
    PitchDetector.forFloat32Array(fftLength / 2),
  );
  const [isMusicDetected, setIsMusicDetected] = useState<boolean>(false);
  const isMusicDetectedWindow = useRef<boolean[]>([]);

  const setDuration = useCallback(
    (newTime: number) => {
      setStopWatch(createStoppedStopWatch(newTime * 1000));
    },
    [setStopWatch],
  );

  const handleRecord = async () => {
    if (isRecording) {
      // Pause recording
      mediaRecorderRef.current?.pause();
      setIsRecording(false);
      release();
    } else {
      // Start recording
      try {
        if (!mediaRecorderRef.current) {
          if (isFakeMode()) {
            setInterval(() => {
              setIsMusicDetected(Math.random() > 0.3);
              setTotalDuration((d) => d + 1);
            }, 1000);
          } else {
            const stream = await navigator.mediaDevices.getUserMedia({
              audio: {
                sampleRate: 44100,
                channelCount: 1, // Mono assuming a single audio source
                // The browser's own voice-call DSP (echo cancellation, noise
                // suppression, AGC) works against music: it chases speech,
                // not tone. Disabling it doesn't cost latency — it removes
                // processing — so it's safe for the live tuner too.
                echoCancellation: false,
                noiseSuppression: false,
                autoGainControl: false,
              },
            });

            // Real-time processing setup
            audioContextRef.current = new AudioContext();
            const source =
              audioContextRef.current.createMediaStreamSource(stream);

            analyserNodeRef.current = audioContextRef.current.createAnalyser();
            analyserNodeRef.current.fftSize = fftLength;

            // Tuner/statistics tap: reads straight off `source`, untouched by
            // the recording chain below, so it never inherits its latency.
            source.connect(analyserNodeRef.current);

            // Recording-only branch, in parallel with the analyser tap above
            // so none of this touches the tuner's latency.
            //
            // A phone is often only ~50cm from the instrument, close enough
            // to run hot. Clipping can't be fixed afterwards, but a quiet
            // take can — polishRecordingForPlayback normalizes peak level
            // back up — so a fixed pad here trades a little headroom for
            // dynamics that survive untouched, and leaves the limiter/soft
            // clip below as a rare-event net instead of routine compression.
            const inputPad = audioContextRef.current.createGain();
            inputPad.gain.value = 10 ** (-6 / 20); // -6dB
            const limiter = audioContextRef.current.createDynamicsCompressor();
            limiter.threshold.value = -6;
            limiter.knee.value = 0;
            limiter.ratio.value = 20;
            limiter.attack.value = 0.001;
            limiter.release.value = 0.1;
            const softClip = audioContextRef.current.createWaveShaper();
            softClip.curve = createSoftClipCurve();
            softClip.oversample = "4x";
            const recordDest =
              audioContextRef.current.createMediaStreamDestination();
            source.connect(inputPad);
            inputPad.connect(limiter);
            limiter.connect(softClip);
            softClip.connect(recordDest);

            const options: MediaRecorderOptions = {
              audioBitsPerSecond: 256000,
            };
            if (
              typeof MediaRecorder.isTypeSupported === "function" &&
              MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
            ) {
              options.mimeType = "audio/webm;codecs=opus";
            }
            const mr = new MediaRecorder(recordDest.stream, options);
            mediaRecorderRef.current = mr;
            const chunks: Blob[] = [];

            mr.ondataavailable = (e) => {
              if (limitLength === 0) {
                return;
              }

              chunks.push(e.data);

              while (limitLength > 0 && chunks.length > limitLength) {
                chunks.unshift();
              }
            };

            mr.onstop = async () => {
              const rawBlob = new Blob(chunks, {
                type: mr.mimeType || "audio/webm",
              });

              stream.getTracks().forEach((track) => {
                track.stop();
              });

              // Close the audio context
              if (audioContextRef.current) {
                await audioContextRef.current.close();
                audioContextRef.current = null;
              }

              // Perceptual EQ/loudness pass for the take the user listens
              // back to and shares. Runs after recording stops, so it never
              // touches the live tuner path above.
              const blob = await polishRecordingForPlayback(rawBlob);
              if (audioElementRef.current) {
                audioElementRef.current.src = URL.createObjectURL(blob);
              }
              setRecordedBlob(blob);
            };
          }

          setTotalDuration(0);
          centMeasurements.current.clear();
          setStopWatch(createStartedStopWatch());
          mediaRecorderRef.current?.start();

          // Start the pitch detection loop
          updatePitch();
        } else {
          mediaRecorderRef.current?.resume();
        }

        request();
        setIsRecording(true);
      } catch (err) {
        console.error("Error accessing microphone:", err);
      }
    }
  };

  // Play or stop playback
  const handlePlay = () => {
    if (isPlaying) {
      audioElementRef.current?.pause();
      setIsPlaying(false);
      release();
    } else {
      audioElementRef.current!.play();
      setIsPlaying(true);
      request();

      audioElementRef.current!.ontimeupdate = () => {
        if (audioElementRef.current) {
          setDuration(Math.round(audioElementRef.current.currentTime));
        }
      };
    }
  };

  const handleExit = useCallback(() => {
    if (mediaRecorderRef.current) {
      mediaRecorderRef.current.stop();
      mediaRecorderRef.current = null;
    }
    setIsRecording(false);
    release();
  }, [release]);

  useOnExit(handleExit);

  // Stop recording or playback
  const handleStop = () => {
    if (mediaRecorderRef.current) {
      setTotalDuration(getStopWatchDuration(stopWatch));
      mediaRecorderRef.current.stop();
      mediaRecorderRef.current = null;
    }

    if (isRecordingRef.current) {
      setIsRecording(false);
    }

    if (isPlaying && audioElementRef.current) {
      audioElementRef.current.pause();
      audioElementRef.current.currentTime = 0;
      setIsPlaying(false);
    }

    release();
  };

  // Seek to a specific time in the audio
  const handleSeek = (newTime: number) => {
    if (audioElementRef.current && !isNaN(newTime)) {
      audioElementRef.current.currentTime = newTime / 1000;
      setDuration(newTime / 1000);
    }
  };

  const handleBackBy5s = () => {
    if (audioElementRef.current) {
      audioElementRef.current.currentTime = Math.max(
        0,
        audioElementRef.current.currentTime - 5,
      );
      setDuration(Math.round(audioElementRef.current.currentTime));
    }
  };

  const handleForwardBy5s = () => {
    if (audioElementRef.current) {
      audioElementRef.current.currentTime = Math.min(
        totalDuration,
        audioElementRef.current.currentTime + 5,
      );
      setDuration(Math.round(audioElementRef.current.currentTime));
    }
  };

  // Share recorded audio using the Web Share API
  const handleShare = async () => {
    if (recordedBlob) {
      try {
        const file = new File([recordedBlob], "recording.wav", {
          type: "audio/wav",
        });

        if (
          navigator.canShare &&
          navigator.canShare({
            files: [file],
          })
        ) {
          await navigator.share({
            files: [file],
            title: "Recorded Audio",
            text: "Check out this recorded audio!",
          });
        } else {
          // Create a download link if sharing is not supported
          const downloadUrl = URL.createObjectURL(file);
          const downloadLink = document.createElement("a");
          downloadLink.href = downloadUrl;
          downloadLink.download = "recording.wav";
          downloadLink.textContent = "Download the recording";

          // Append the link to the DOM and click it to trigger the download
          document.body.appendChild(downloadLink);
          downloadLink.click();

          // Remove the link from the DOM
          document.body.removeChild(downloadLink);
        }
      } catch (error) {
        console.error("Error sharing audio:", error);
        setMessage("Failed to share the audio.");
      }
    } else {
      setMessage("No recording to share.");
    }
  };

  const updatePitch = useCallback(() => {
    if (
      analyserNodeRef.current &&
      audioContextRef.current &&
      isRecordingRef.current
    ) {
      const dataArray = new Float32Array(
        analyserNodeRef.current.frequencyBinCount,
      );
      analyserNodeRef.current.getFloatTimeDomainData(dataArray);

      const [pitch, clarity] = pitchDetectorRef.current.findPitch(
        dataArray,
        audioContextRef.current.sampleRate,
      );

      const minClarity = 0.9;
      const minFrequency = 32.7; // C1 with 440 Hz tuning
      const maxFrequency = 2093; // C7 with 440 Hz tuning
      if (
        clarity > minClarity &&
        pitch > minFrequency &&
        pitch < maxFrequency
      ) {
        const centResult = getDifferenceInCents(pitch, tuning);
        setCents(centResult);
        setStopWatch((currentWatch) => {
          const result = tickStopWatch(currentWatch);
          const duration = getStopWatchDuration(result);
          centMeasurements.current.set(duration, centResult);
          return result;
        });
        isMusicDetectedWindow.current.push(true);
      } else {
        setStopWatch(tickStopWatch);
        isMusicDetectedWindow.current.push(false);
      }

      while (isMusicDetectedWindow.current.length > musicDetectionWindowSize) {
        isMusicDetectedWindow.current.shift();
      }

      setIsMusicDetected(!!isMusicDetectedWindow.current.find((c) => c));
    }

    // Call updatePitch again at the next animation frame
    requestAnimationFrame(updatePitch);
  }, [setCents, setStopWatch, tuning]);

  return {
    totalDuration,
    stopWatch,
    isRecording,
    isPlaying,
    recordedBlob,
    message,
    audioElementRef,
    cents,
    centMeasurements,
    isMusicDetected,
    handlePlay,
    handleRecord,
    handleStop,
    handleShare,
    handleBackBy5s,
    handleForwardBy5s,
    handleSeek,
    setTotalDuration,
  };
}
