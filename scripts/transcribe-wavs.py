"""Print as JSON what a speech recognizer hears in each WAV file (24 kHz, 16 bits, mono).

    pip install faster-whisper
    python scripts/transcribe-wavs.py one.wav two.wav
"""
import json
import sys
import wave

import numpy as np
from faster_whisper import WhisperModel


def read_at_16_khz(path):
    """The recognizer wants 16 kHz. Its own reader fails with newer versions of PyAV."""
    with wave.open(path) as file:
        assert (file.getframerate(), file.getsampwidth(), file.getnchannels()) == (24000, 2, 1)
        samples = np.frombuffer(file.readframes(file.getnframes()), np.int16) / 32768
    offsets = np.arange(-32, 33)
    low_pass = np.sinc(offsets * 2 / 3) * np.hanning(65) * 2 / 3
    samples = np.convolve(samples, low_pass, "same")
    positions = np.arange(len(samples) * 2 // 3) * 1.5
    return np.interp(positions, np.arange(len(samples)), samples).astype(np.float32)


model = WhisperModel("base.en", device="cpu", compute_type="int8")
print(json.dumps([
    " ".join(part.text.strip()
             for part in model.transcribe(read_at_16_khz(path), language="en")[0])
    for path in sys.argv[1:]
]))
