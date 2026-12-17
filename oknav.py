"""SAG NAV (formerly OKNav) - offline/online turn-by-turn navigation for Oklahoma.

Native desktop window (Edge WebView2 via pywebview). No web server:
the page talks to this Python process through pywebview's JS bridge for
offline map tiles, GPS (serial NMEA), route storage and keep-awake.
"""
import base64
import ctypes
import json
import os
import sys
import threading
import time
import uuid

import webview

try:
    import serial
    import serial.tools.list_ports
except ImportError:  # GPS puck support is optional
    serial = None

APP_DIR = getattr(sys, "_MEIPASS", os.path.dirname(os.path.abspath(__file__)))
# The page, offline map pack, voices and speech models live next to OKNav.exe (or oknav.py),
# so they can be updated without rebuilding the exe
DATA_ROOT = os.path.dirname(os.path.abspath(sys.executable if getattr(sys, "frozen", False) else __file__))
WEB_DIR = os.path.join(DATA_ROOT, "web")
if not os.path.exists(os.path.join(WEB_DIR, "index.html")):
    WEB_DIR = os.path.join(APP_DIR, "web")
OFFLINE_DIR = os.path.join(DATA_ROOT, "web", "offline")
if not os.path.isdir(OFFLINE_DIR):
    OFFLINE_DIR = os.path.join(WEB_DIR, "offline")
PMTILES_PATH = os.path.join(OFFLINE_DIR, "oklahoma.pmtiles")

# Demo: simulated SAGs, its own data folder, no APRS network and no radio. Started with --demo, or by a demo.txt beside the exe
DEMO = "--demo" in sys.argv or os.path.exists(os.path.join(DATA_ROOT, "demo.txt"))
LINUX = sys.platform.startswith("linux")
USER_DIR = os.path.join(os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config") if LINUX
                        else os.environ.get("APPDATA", os.path.expanduser("~")), "OKNav Demo" if DEMO else "OKNav")
ROUTES_DIR = os.path.join(USER_DIR, "routes")
SETTINGS_PATH = os.path.join(USER_DIR, "settings.json")
TRACKS_DIR = os.path.join(USER_DIR, "tracks")  # one .jsonl file per day: where each SAG has been
os.makedirs(ROUTES_DIR, exist_ok=True)
LOGS_DIR = os.path.join(USER_DIR, "log")  # command post log, one .jsonl file per day
os.makedirs(TRACKS_DIR, exist_ok=True)
os.makedirs(LOGS_DIR, exist_ok=True)

_file_lock = threading.RLock()  # the page's calls run on separate threads: never read a file while it is being saved


def read_json(path):
    with _file_lock, open(path, encoding="utf-8") as fh:
        return json.load(fh)


def write_json(path, data):
    """All or nothing: the old file stays until the new one is completely on disk."""
    text = json.dumps(data)
    with _file_lock:
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            fh.write(text)
            fh.flush()
            os.fsync(fh.fileno())
        for attempt in range(20):
            try:
                os.replace(tmp, path)
                return
            except PermissionError:  # antivirus or a backup program has it open for a moment
                if attempt == 19:
                    raise
                time.sleep(0.05)


def open_path(path):
    """Open a file in the program the user normally uses for it."""
    if LINUX:
        import subprocess
        subprocess.Popen(["xdg-open", path], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    else:
        os.startfile(path)


class LinuxSound:
    """Plays a wav file without waiting for it, like winsound does on Windows."""
    proc = None

    @classmethod
    def play(cls, path):
        import shutil
        import subprocess
        cls.stop()
        for player in ("pw-play", "paplay", "aplay"):
            if shutil.which(player):
                cls.proc = subprocess.Popen([player, path], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                return
        raise RuntimeError("no sound player found: install alsa-utils")

    @classmethod
    def stop(cls):
        p, cls.proc = cls.proc, None
        if p:
            if p.poll() is None:
                p.terminate()
            p.wait()


class LinuxAwake:
    """Holds off sleep and the screen saver. Both holds end by themselves if the app dies."""
    proc = None
    cookie = None

    @classmethod
    def _saver(cls, call, *args):
        from qtpy.QtDBus import QDBusConnection, QDBusInterface
        name = "org.freedesktop.ScreenSaver"
        reply = QDBusInterface(name, "/org/freedesktop/ScreenSaver", name, QDBusConnection.sessionBus()).call(call, *args)
        return (reply.arguments() or [None])[0] if not reply.errorName() else None

    @classmethod
    def set(cls, on):
        import shutil
        import subprocess
        if on and cls.proc is None and shutil.which("systemd-inhibit"):
            cls.proc = subprocess.Popen(["systemd-inhibit", "--what=idle:sleep", "--who=SAG NAV", "--why=Navigating",
                                         "tail", f"--pid={os.getpid()}", "-f", "/dev/null"],
                                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        elif not on and cls.proc is not None:
            cls.proc.terminate()
            cls.proc.wait()
            cls.proc = None
        try:
            if on and cls.cookie is None:
                cls.cookie = cls._saver("Inhibit", "SAG NAV", "Navigating")
            elif not on and cls.cookie is not None:
                from qtpy.QtCore import QMetaType
                from qtpy.QtDBus import QDBusArgument
                arg = QDBusArgument()
                arg.add(int(cls.cookie), QMetaType.Type.UInt.value)
                cls._saver("UnInhibit", arg)
                cls.cookie = None
        except Exception as e:  # no desktop session bus: the systemd hold above still works
            print("Screen saver:", e)


class GpsdPort:
    """Reads a GPS through gpsd, so it can be shared with other ham programs. Looks like a serial port."""

    def __init__(self, host="127.0.0.1", port=2947):
        import socket
        self.sock = socket.create_connection((host, port), timeout=5)
        self.sock.settimeout(1)
        self.sock.sendall(b'?WATCH={"enable":true,"nmea":true};\n')

    def read(self, n):
        import socket
        try:
            data = self.sock.recv(n)
        except socket.timeout:
            return b""
        if not data:
            raise ConnectionError("gpsd closed the connection")
        return data

    def __enter__(self):
        return self

    def __exit__(self, *a):
        self.sock.close()


window = None
display = None  # visitor display window (Command Post mode)


# ---------------------------------------------------------------- NMEA GPS
def _nmea_coord(value, hemi):
    if not value:
        return None
    dot = value.index(".")
    deg = float(value[: dot - 2])
    minutes = float(value[dot - 2:])
    v = deg + minutes / 60.0
    return -v if hemi in ("S", "W") else v


def _nmea_ok(line):
    if "*" not in line:
        return True
    body, _, cs = line[1:].partition("*")
    calc = 0
    for ch in body:
        calc ^= ord(ch)
    try:
        return calc == int(cs[:2], 16)
    except ValueError:
        return False


NO_PERMISSION = "Linux is not letting you use {} yet. Run install-linux.sh, then restart the computer"


class SerialGps:
    def __init__(self, push):
        self.push = push
        self.thread = None
        self.stop_evt = threading.Event()
        self.state = {}

    def start(self, port, baud):
        self.stop()
        self.stop_evt.clear()
        self.thread = threading.Thread(target=self._run, args=(port, int(baud)), daemon=True)
        self.thread.start()

    def stop(self):
        self.stop_evt.set()
        if self.thread:
            self.thread.join(timeout=2)
        self.thread = None

    def _run(self, port, baud):
        while not self.stop_evt.is_set():
            try:
                with GpsdPort() if port == "gpsd" else serial.Serial(port, baud, timeout=1) as ser:
                    self.push({"type": "status", "text": "Connected to gpsd" if port == "gpsd" else f"Connected {port} @ {baud}"})
                    buf = b""
                    while not self.stop_evt.is_set():
                        chunk = ser.read(512)
                        if not chunk:
                            continue
                        buf += chunk
                        while b"\n" in buf:
                            raw, buf = buf.split(b"\n", 1)
                            line = raw.decode("ascii", "ignore").strip()
                            # u-blox mixes binary UBX into the stream with no newline,
                            # so a sentence can be glued onto junk: start at the last '$'.
                            i = line.rfind("$")
                            if i > 0:
                                line = line[i:]
                            if line.startswith("$") and _nmea_ok(line):
                                self._sentence(line)
            except Exception as e:  # unplugged, busy, wrong port...
                if port == "gpsd":
                    e = "gpsd is not running. Start it, or choose USB / serial GPS"
                elif LINUX and "Permission denied" in str(e):
                    e = NO_PERMISSION.format(port)
                self.push({"type": "status", "text": f"GPS error: {e}. Retrying..."})
                self.stop_evt.wait(3)

    def _sentence(self, line):
        f = line.split("*")[0].split(",")
        kind = f[0][3:]
        try:
            if kind == "GGA":
                self.state["fixq"] = int(f[6] or 0)
                self.state["sats"] = int(f[7] or 0)
                self.state["hdop"] = float(f[8] or 0)
                self.state["alt"] = float(f[9]) if f[9] else None
            elif kind == "RMC":
                if f[2] != "A":
                    self.push({"type": "nofix", "sats": self.state.get("sats", 0)})
                    return
                lat = _nmea_coord(f[3], f[4])
                lon = _nmea_coord(f[5], f[6])
                spd = float(f[7]) * 0.514444 if f[7] else None  # knots -> m/s
                crs = float(f[8]) if f[8] else None
                hdop = self.state.get("hdop") or 1.5
                self.push({
                    "type": "fix", "lat": lat, "lon": lon, "speed": spd, "course": crs,
                    "acc": hdop * 5.0, "sats": self.state.get("sats"), "t": time.time() * 1000,
                })
        except (ValueError, IndexError):
            pass


# ---------------------------------------------------------------- neural voice (Piper, offline)
VOICES_DIR = os.path.join(DATA_ROOT, "voices")
SPEECH_DIR = os.path.join(DATA_ROOT, "speech")


class Speaker:
    """Queue of phrases spoken with Piper neural voices; played async so it can be interrupted."""

    def __init__(self):
        import queue
        self.q = queue.Queue()
        self.voices = {}
        self.cache = {}
        self.busy = False
        self.stop_evt = threading.Event()
        self.tmpdir = os.path.join(USER_DIR, "tts")
        os.makedirs(self.tmpdir, exist_ok=True)
        threading.Thread(target=self._run, daemon=True).start()

    @staticmethod
    def available():
        if not os.path.isdir(VOICES_DIR):
            return []
        return sorted(f[:-5] for f in os.listdir(VOICES_DIR) if f.endswith(".onnx") and os.path.exists(os.path.join(VOICES_DIR, f + ".json")))

    def _voice(self, name):
        if name not in self.voices:
            from piper_tts import PiperVoice
            self.voices[name] = PiperVoice.load(os.path.join(VOICES_DIR, name + ".onnx"))
        return self.voices[name]

    def _synth(self, text, name, rate):
        import io
        import wave
        key = (text, name, rate)
        if key in self.cache:
            return self.cache[key]
        v = self._voice(name)
        buf = io.BytesIO()
        with wave.open(buf, "wb") as wf:
            try:
                from piper_tts import SynthesisConfig
                v.synthesize_wav(text, wf, syn_config=SynthesisConfig(length_scale=1.0 / max(0.5, float(rate))))
            except ImportError:
                v.synthesize_wav(text, wf)
        data = buf.getvalue()
        with wave.open(io.BytesIO(data)) as wf:
            dur = wf.getnframes() / float(wf.getframerate())
        if len(self.cache) > 200:
            self.cache.clear()
        self.cache[key] = (data, dur)
        return data, dur

    def say(self, text, name, urgent=False, rate=1.0):
        if urgent:
            self.stop()
        self.q.put((text, name, rate))

    def stop(self):
        while not self.q.empty():
            try:
                self.q.get_nowait()
            except Exception:
                break
        self.stop_evt.set()
        if LINUX:
            LinuxSound.stop()
        else:
            import winsound
            winsound.PlaySound(None, 0)

    def _run(self):
        n = 0
        while True:
            text, name, rate = self.q.get()
            try:
                data, dur = self._synth(text, name, rate)
                n = (n + 1) % 4
                path = os.path.join(self.tmpdir, f"say{n}.wav")
                with open(path, "wb") as fh:
                    fh.write(data)
                self.stop_evt.clear()
                self.busy = True
                if LINUX:
                    LinuxSound.play(path)
                else:
                    import winsound
                    winsound.PlaySound(path, winsound.SND_FILENAME | winsound.SND_ASYNC | winsound.SND_NODEFAULT)
                self.stop_evt.wait(dur + 0.15)
            except Exception as e:
                print("TTS error:", e)
            finally:
                self.busy = False


# ---------------------------------------------------------------- voice commands (offline)
# Vosk listens all the time (cheap) for the wake word and to find where each spoken phrase
# ends. The command itself (after the wake word or 🎤) is then re-read by Whisper, which
# knows far more words, including Oklahoma town names Vosk's small vocabulary lacks.
WHISPER_PROMPT = ("Navigation commands in Oklahoma. Take me to Tahlequah. Navigate to Okmulgee. "
                  "Go to Wewoka, Pawhuska, Chickasha, Sallisaw, Okemah, Anadarko, Waurika, Muskogee, Stillwater.")


class Whisper:
    def __init__(self):
        self.model = None
        self.name = None
        self.lock = threading.Lock()

    @staticmethod
    def available():
        try:
            import faster_whisper  # noqa: F401
        except ImportError:
            return []
        if not os.path.isdir(SPEECH_DIR):
            return []
        return [d[8:] for d in os.listdir(SPEECH_DIR)
                if d.startswith("whisper-") and os.path.exists(os.path.join(SPEECH_DIR, d, "model.bin"))]

    def load(self, quality):
        have = self.available()
        want = "small.en" if quality == "best" else "base.en"
        name = want if want in have else (have[0] if have else None)
        if not name:
            return None
        with self.lock:
            if self.name != name:
                from faster_whisper import WhisperModel
                self.model = WhisperModel(os.path.join(SPEECH_DIR, "whisper-" + name), device="cpu",
                                          compute_type="int8", cpu_threads=max(2, (os.cpu_count() or 4)))
                self.name = name
        return self.model

    def transcribe(self, pcm16, quality):
        import numpy as np
        m = self.load(quality)
        if m is None:
            return None
        audio = np.frombuffer(pcm16, np.int16).astype(np.float32) / 32768.0
        peak = float(np.abs(audio).max()) if audio.size else 0
        if peak > 0.005:
            audio = audio * min(8.0, 0.7 / peak)  # quiet mic -> normalize
        with self.lock:
            segs, _ = m.transcribe(audio, language="en", beam_size=3, initial_prompt=WHISPER_PROMPT,
                                   without_timestamps=True, condition_on_previous_text=False)
            text = " ".join(s.text for s in segs).strip()
        # Whisper sometimes echoes its prompt on silence
        if not text or text.lower().startswith("navigation commands"):
            return ""
        return text


class Listener:
    def __init__(self, push, speaker):
        self.push, self.speaker = push, speaker
        self.thread = None
        self.stop_evt = threading.Event()
        self.whisper = Whisper()
        self.armed_until = 0.0
        self.wake = "jarvis"
        self.quality = "fast"

    def configure(self, wake, quality):
        self.wake = (wake or "jarvis").lower().strip()
        self.quality = quality or "fast"
        if self.whisper.available():
            threading.Thread(target=lambda: self.whisper.load(self.quality), daemon=True).start()

    def arm(self, seconds):
        self.armed_until = time.time() + float(seconds) if seconds else 0.0

    def _heard_wake(self, text):
        import difflib
        words = text.split()
        n = len(self.wake.split())
        for i in range(len(words)):
            chunk = " ".join(words[i:i + n])
            if chunk == self.wake or difflib.SequenceMatcher(None, chunk, self.wake).ratio() >= 0.75:
                return True
        return False

    @staticmethod
    def model_path():
        if not os.path.isdir(SPEECH_DIR):
            return None
        for d in os.listdir(SPEECH_DIR):
            if d.startswith("vosk-model") and os.path.isdir(os.path.join(SPEECH_DIR, d)):
                return os.path.join(SPEECH_DIR, d)
        return None

    def start(self):
        if self.thread and self.thread.is_alive():
            return "ok"
        if not self.model_path():
            return "Speech model not installed"
        self.stop_evt.clear()
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.thread.start()
        return "ok"

    def stop(self):
        self.stop_evt.set()

    def _run(self):
        import queue
        import sounddevice as sd
        import vosk
        vosk.SetLogLevel(-1)
        model = vosk.Model(self.model_path())
        rec = vosk.KaldiRecognizer(model, 16000)
        audio = queue.Queue()

        def cb(indata, frames, t, status):
            audio.put(bytes(indata))

        has_whisper = bool(self.whisper.available())
        utt, pre = [], []          # audio of the current phrase, and ~0.75 s before it

        def whisper_final(pcm, vosk_text):
            try:
                text = self.whisper.transcribe(pcm, self.quality)
            except Exception as e:
                self.push({"type": "error", "text": f"Whisper error: {e}"})
                text = None
            self.push({"type": "final", "text": text if text else vosk_text, "engine": "whisper" if text else "vosk"})

        try:
            with _sound_lock:
                _sound_users.add(self)
            with sd.RawInputStream(samplerate=16000, blocksize=4000, dtype="int16", channels=1, callback=cb):
                self.push({"type": "listening", "on": True, "whisper": has_whisper})
                last_partial = ""
                while not self.stop_evt.is_set():
                    try:
                        data = audio.get(timeout=0.5)
                    except queue.Empty:
                        continue
                    if self.speaker.busy:  # don't hear our own voice
                        rec.Reset()
                        utt, pre = [], []
                        continue
                    utt.append(data)
                    if len(utt) > 60:  # 15 s cap
                        utt = utt[-60:]
                    if rec.AcceptWaveform(data):
                        text = json.loads(rec.Result()).get("text", "").strip()
                        pcm = b"".join(pre + utt)
                        pre, utt = utt[-3:], []
                        if text and has_whisper and (time.time() < self.armed_until or self._heard_wake(text)):
                            self.push({"type": "partial", "text": text, "thinking": True})
                            threading.Thread(target=whisper_final, args=(pcm, text), daemon=True).start()
                        elif text:
                            self.push({"type": "final", "text": text, "engine": "vosk"})
                        last_partial = ""
                    else:
                        p = json.loads(rec.PartialResult()).get("partial", "")
                        if p and p != last_partial:
                            last_partial = p
                            self.push({"type": "partial", "text": p})
        except Exception as e:
            self.push({"type": "error", "text": f"Microphone error: {e}"})
        with _sound_lock:
            _sound_users.discard(self)
        self.push({"type": "listening", "on": False})


# ---------------------------------------------------------------- APRS-IS (receive only)
class AprsIs:
    """Listen-only APRS-IS client (passcode -1 = cannot transmit). Pushes station positions to the page."""
    SERVERS = [("rotate.aprs2.net", 14580), ("noam.aprs2.net", 14580)]

    def __init__(self, push):
        self.push = push
        self.thread = None
        self.stop_evt = threading.Event()
        self.sock = None
        self.cfg = None
        self.pending = {}            # call -> latest position, sent to the page once a second
        self.known = {}              # call -> latest position, saved to disk so a restart isn't empty
        self.plock = threading.Lock()
        self.recent = {}             # (call, packet) -> when, to drop the 2nd copy (digipeated, or radio + internet)
        self._load_cache()
        threading.Thread(target=self._flusher, daemon=True).start()

    CACHE = os.path.join(USER_DIR, "aprs_cache.json")
    KEEP_MS = 3 * 3600 * 1000

    def _load_cache(self):
        try:
            with open(self.CACHE, encoding="utf-8") as fh:
                now = time.time() * 1000
                self.known = {m["call"]: m for m in json.load(fh) if now - m.get("t", 0) < self.KEEP_MS}
        except Exception:
            self.known = {}

    def save_cache(self):
        now = time.time() * 1000
        with self.plock:
            items = [m for m in self.known.values() if now - m.get("t", 0) < self.KEEP_MS]
        try:
            with open(self.CACHE, "w", encoding="utf-8") as fh:
                json.dump(items, fh)
        except OSError:
            pass

    def cached(self):
        now = time.time() * 1000
        with self.plock:
            return [m for m in self.known.values() if now - m.get("t", 0) < self.KEEP_MS]

    def _flusher(self):
        last_save = time.time()
        while True:
            time.sleep(1.0)
            if time.time() - last_save > 60:
                last_save = time.time()
                self.save_cache()
            with self.plock:
                items, self.pending = list(self.pending.values()), {}
            if items:
                try:
                    self.push({"type": "batch", "items": items})
                except Exception:
                    pass

    def start(self, login, filt):
        login = "".join(c for c in (login or "").upper() if c.isalnum() or c == "-")[:9]
        if not login:
            return "Enter your callsign (used only to log in; nothing is transmitted)"
        try:
            import aprslib  # noqa: F401
        except ImportError:
            return "aprslib not installed: pip install aprslib"
        cfg = (login, (filt or "").strip())
        if not cfg[1]:
            return "Nothing to listen for: add SAG callsigns or turn on All APRS"
        if self.thread and self.thread.is_alive():
            if cfg == self.cfg:
                return "ok"
            self.stop()
        self.cfg = cfg
        self.stop_evt.clear()
        self.thread = threading.Thread(target=self._run, args=cfg, daemon=True)
        self.thread.start()
        return "ok"

    def stop(self):
        self.stop_evt.set()
        try:
            if self.sock:
                self.sock.close()
        except OSError:
            pass
        if self.thread:
            self.thread.join(timeout=3)
        self.thread = None

    def _run(self, login, filt):
        import socket
        import aprslib
        n = 0
        servers = self.SERVERS
        while not self.stop_evt.is_set():
            host, port = servers[n % len(servers)]
            n += 1
            try:
                self.push({"type": "status", "text": f"Connecting to {host}…", "ok": False})
                self.sock = socket.create_connection((host, port), timeout=15)
                self.sock.settimeout(75)  # servers send a keepalive every ~20 s
                f = self.sock.makefile("rb")
                f.readline()
                login_line = f"user {login} pass -1 vers SAGNav 1.2.2 filter {filt}"
                self.sock.sendall((login_line + "\r\n").encode("ascii", "ignore"))
                self.push({"type": "status", "text": f"Listening (receive only) via {host}", "ok": True})
                n = 0
                while not self.stop_evt.is_set():
                    raw = f.readline()
                    if not raw:
                        raise ConnectionError("server closed the connection")
                    line = raw.decode("latin-1").strip()
                    if line.startswith("#") and "not allowed" in line.lower():
                        self.push({"type": "status", "text": f"Server refused login '{login}' — enter your own callsign", "ok": False})
                        self.stop_evt.wait(60)
                        break
                    if not line or line.startswith("#"):
                        continue
                    self._packet(aprslib, line)
            except Exception as e:
                if self.stop_evt.is_set():
                    break
                self.push({"type": "status", "text": f"APRS-IS: {e}. Retrying…", "ok": False})
                self.stop_evt.wait(min(60, 5 * max(1, n)))
            finally:
                try:
                    if self.sock:
                        self.sock.close()
                except OSError:
                    pass
        self.push({"type": "status", "text": "Off", "ok": False})

    def _seen(self, frm, body):
        """True when this exact packet already arrived in the last 30 s by any path."""
        now = time.time()
        key = (frm, body.strip())
        with self.plock:
            if len(self.recent) > 3000:
                self.recent = {k: t for k, t in self.recent.items() if now - t < 30}
            if now - self.recent.get(key, 0) < 30:
                return True
            self.recent[key] = now
        return False

    def _packet(self, aprslib, line, via="net"):
        """Handle one "FROM>TO,PATH:data" packet. Returns True if it was a readable APRS packet."""
        try:
            p = aprslib.parse(line)
            if p.get("format") == "thirdparty":  # relayed by an IGate: use the packet inside
                p = p["subpacket"]
        except Exception:
            return False
        if "latitude" not in p or "longitude" not in p:
            return True
        name = p.get("object_name") or p.get("item_name")
        if self._seen(p.get("from"), p.get("raw", line).partition(":")[2]):
            if via == "radio":  # the internet copy came first; still let the page know the radio hears this SAG
                self.push({"type": "rheard", "call": (name or p.get("from", "?")).strip()})
            return True
        if name is not None and p.get("alive") is False:
            self.push({"type": "kill", "call": name.strip()})
            return True
        spd = p.get("speed")  # km/h
        call = (name or p.get("from", "?")).strip()
        with self.plock:
            self.pending[call] = {
                "type": "pos", "call": call, "from": p.get("from"),
                "object": name is not None, "lat": round(p["latitude"], 5), "lon": round(p["longitude"], 5),
                "course": p.get("course"), "mph": round(spd / 1.609344) if spd is not None else None,
                "sym": (p.get("symbol_table") or "/") + (p.get("symbol") or "."),
                "comment": (p.get("comment") or "")[:60], "t": time.time() * 1000,
                "via": via,
            }
            self.known[call] = self.pending[call]
        return True

    def aprsfi(self, key, calls):
        """Last known positions of named stations from aprs.fi (needs the user's free API key)."""
        import urllib.parse
        import urllib.request
        names = [c for c in calls if c and "*" not in c][:20]
        if not key or not names:
            return []
        url = "https://api.aprs.fi/api/get?" + urllib.parse.urlencode(
            {"name": ",".join(names), "what": "loc", "apikey": key, "format": "json"})
        req = urllib.request.Request(url, headers={"User-Agent": "SAGNav/1.2.2 (desktop navigation app)"})
        with urllib.request.urlopen(req, timeout=10) as r:
            j = json.loads(r.read().decode("utf-8"))
        if j.get("result") != "ok":
            raise RuntimeError(j.get("description") or "aprs.fi error")
        out = []
        for e in j.get("entries", []):
            spd = e.get("speed")
            m = {"type": "pos", "call": e["name"], "from": e.get("srccall", e["name"]), "object": e.get("type") in ("o", "i"),
                 "lat": float(e["lat"]), "lon": float(e["lng"]),
                 "course": float(e["course"]) if e.get("course") not in (None, "") else None,
                 "mph": round(float(spd) / 1.609344) if spd not in (None, "") else None,
                 "sym": e.get("symbol") or "/.", "comment": (e.get("comment") or "")[:60],
                 "t": float(e.get("lasttime") or e.get("time")) * 1000}
            out.append(m)
            with self.plock:
                if m["call"] not in self.known or self.known[m["call"]]["t"] < m["t"]:
                    self.known[m["call"]] = m
        return out


# ---------------------------------------------------------------- APRS from a radio (receive only)
def ax25_to_text(frame):
    """AX.25 UI frame -> "FROM>TO,PATH:data", or None if it isn't an APRS packet."""
    addrs, i = [], 0
    while True:
        if i + 7 > len(frame) or len(addrs) > 10:
            return None
        a = frame[i:i + 7]
        call = "".join(chr(c >> 1) for c in a[:6]).strip()
        ssid = (a[6] >> 1) & 0x0F
        addrs.append((call + (f"-{ssid}" if ssid else ""), bool(a[6] & 0x80)))
        i += 7
        if a[6] & 1:
            break
    if len(addrs) < 2 or frame[i:i + 2] != b"\x03\xf0":
        return None
    path = "".join("," + c + ("*" if used else "") for c, used in addrs[2:])
    return f"{addrs[1][0]}>{addrs[0][0]}{path}:" + frame[i + 2:].decode("latin-1").rstrip("\r\n")


class PacketStream:
    """Turns the bytes from a TNC or radio into packets. Understands KISS frames and the plain text
    packet monitor many radios/TNCs print ("CALL>APRS,WIDE1-1:data", data possibly on the next line)."""
    import re
    HEAD = re.compile(r"([A-Z0-9]{3,9}(?:-\d{1,2})?)>([A-Z0-9-]+(?:,[A-Z0-9*-]+)*)"
                      r"\s*(?:\[[^\]]*\])?\s*(?:<[^>]*>)?\s*:(.*)$", re.S)

    def __init__(self):
        self.kbuf = self.tbuf = b""
        self.kiss = False  # True once a good KISS frame arrives; until then both forms are tried
        self.head = None   # text header still waiting for its data line

    def feed(self, chunk):
        out = self._kiss(chunk)
        if out:
            self.kiss = True
        return out if self.kiss else self._text(chunk)

    def _kiss(self, chunk):
        out = []
        *frames, self.kbuf = (self.kbuf + chunk).split(b"\xc0")
        self.kbuf = self.kbuf[-4096:]
        for f in frames:
            if len(f) > 16 and f[0] & 0x0F == 0:
                t = ax25_to_text(f[1:].replace(b"\xdb\xdc", b"\xc0").replace(b"\xdb\xdd", b"\xdb"))
                if t:
                    out.append(t)
        return out

    def _text(self, chunk):
        out = []
        *lines, self.tbuf = (self.tbuf + chunk).replace(b"\r", b"\n").split(b"\n")
        self.tbuf = self.tbuf[-4096:]
        for raw in lines:
            line = raw.decode("latin-1")
            if not line.strip():
                continue
            m = self.HEAD.search(line)
            if m:
                self.head = None
                start = f"{m.group(1)}>{m.group(2)}:"
                if m.group(3).strip():
                    out.append(start + m.group(3))
                else:
                    self.head = start
            elif self.head:
                out.append(self.head + line)
                self.head = None
        return out


# The sound system keeps the list of devices it saw when it started. Starting it again finds one plugged in since,
# but stops every sound input in use, so that is only done while nothing is listening.
_sound_lock = threading.Lock()
_sound_users = set()


def sound_inputs(fresh=False):
    """The computer's sound inputs: [{"name", "index", "rate", "channels", "speaker"}]"""
    import sounddevice as sd
    with _sound_lock:
        if fresh and not _sound_users:
            sd._terminate()
            sd._initialize()
        apis, devs = sd.query_hostapis(), sd.query_devices()
    # Windows lists every device once per sound system; WASAPI has the full names and the real sample rate
    api = next((i for i, a in enumerate(apis) if "WASAPI" in a["name"]), None)
    if api is None:
        api = sd.default.hostapi if sd.default.hostapi >= 0 else 0
    speaker = apis[api]["default_output_device"] if api < len(apis) else -1
    gear = lambda name: name[name.find("(") + 1:name.rfind(")")] if "(" in name else name
    out_gear = gear(devs[speaker]["name"]) if 0 <= speaker < len(devs) else None
    seen, out = set(), []
    for i, d in enumerate(devs):
        if d["hostapi"] == api and d["max_input_channels"] > 0 and d["name"] not in seen:
            seen.add(d["name"])
            out.append({"name": d["name"], "index": i, "rate": int(d["default_samplerate"] or 48000),
                        "channels": min(2, d["max_input_channels"]), "speaker": not LINUX and gear(d["name"]) == out_gear})
    return out


class SoundTnc:
    """The built-in TNC: the radio's sound, from a sound input, decoded by softtnc.py.
    Only an input is ever opened, so it makes no sound and cannot key a radio."""

    def __init__(self, name, level):
        import queue
        import sounddevice as sd
        import softtnc
        dev = next((d for d in sound_inputs(fresh=True) if d["name"] == name), None)
        if not dev:
            raise LookupError("not connected")
        self.level, self.heard_at, self.level_at, self.peak = level, time.time(), 0.0, 0.0
        self.audio = queue.Queue(maxsize=200)
        # a stereo input is decoded as two radios, so it doesn't matter which side the cable uses
        self.tncs = [softtnc.Tnc(dev["rate"]) for _ in range(dev["channels"])]
        self.recent = {}

        def cb(data, frames, t, status):
            try:
                self.audio.put_nowait(data.copy())
            except queue.Full:
                pass  # the computer can't keep up for a moment: skip some sound instead of falling behind
        self.Empty = queue.Empty
        with _sound_lock:
            _sound_users.add(self)
        try:
            self.stream = sd.InputStream(device=dev["index"], samplerate=dev["rate"], channels=dev["channels"],
                                         dtype="float32", blocksize=dev["rate"] // 10, callback=cb)
            self.stream.start()
        except Exception:
            self.close()
            raise

    def read(self):
        """-> packets finished since the last call"""
        try:
            data = self.audio.get(timeout=1)
        except self.Empty:
            if time.time() - self.heard_at > 6 or not self.stream.active:
                raise ConnectionError("the sound stopped")
            return []
        now = self.heard_at = time.time()
        self.peak = max(self.peak, float(abs(data).max()))
        if now - self.level_at > 0.5:
            self.level(self.peak)
            self.level_at, self.peak = now, 0.0
        out = []
        for i, tnc in enumerate(self.tncs):
            for f in tnc.feed(data[:, i]):
                text = ax25_to_text(f)
                if text and now - self.recent.get(text, 0) > 1:
                    out.append(text)
                if text:
                    self.recent[text] = now
        if len(self.recent) > 200:
            self.recent = {k: t for k, t in self.recent.items() if now - t < 5}
        return out

    def close(self):
        stream = getattr(self, "stream", None)
        try:
            if stream:
                stream.close()
        finally:
            with _sound_lock:
                _sound_users.discard(self)


class AprsRadio:
    """APRS heard off the air: from a serial TNC/radio, a network TNC such as Direwolf, or the built-in TNC.
    Receive only: this class never writes to the port, so it cannot transmit."""

    def __init__(self, push, aprs):
        self.push, self.aprs = push, aprs
        self.thread = None
        self.stop_evt = threading.Event()
        self.count = 0

    def start(self, cfg):
        self.stop()
        if cfg.get("kind") == "serial":
            if serial is None:
                return "pyserial not installed"
            if not cfg.get("port"):
                return "Choose the radio's COM port"
        if cfg.get("kind") == "sound" and not cfg.get("sound"):
            return "Choose the sound input your radio is connected to"
        self.count = 0
        # each connection gets its own stop flag, so an old one that is slow to close can't come back
        self.stop_evt = threading.Event()
        self.thread = threading.Thread(target=self._run, args=(dict(cfg), self.stop_evt), daemon=True)
        self.thread.start()
        return "ok"

    def stop(self):
        self.stop_evt.set()
        if self.thread:
            self.thread.join(timeout=3)
        self.thread = None

    def _status(self, text, ok):
        self.push({"type": "rstatus", "text": text, "ok": ok})

    @staticmethod
    def _explain(cfg, e):
        if cfg.get("kind") == "serial":
            port, text = cfg["port"], str(e)
            if LINUX and "Permission denied" in text:
                return NO_PERMISSION.format(port) + "."
            if "could not open" in text and "PermissionError" in text:
                return f"{port} is in use by another program. Close it and this will connect by itself."
            return f"{port} is not connected. Plug the radio in and this will connect by itself."
        if cfg.get("kind") == "sound":
            name = cfg["sound"]
            if isinstance(e, (LookupError, ConnectionError)):
                return f"{name} is not connected. Plug it in and this will connect by itself."
            how = ("Check that another program isn't using it." if LINUX else "Another program may be using it, or Windows may be "
                   "blocking it: open Windows Settings, Privacy, Microphone, and let desktop apps use the microphone.")
            return f"{name} can't be opened. {how}"
        return (f"Nothing is answering at {cfg.get('host')}:{cfg.get('tcpPort')}. "
                "Start Direwolf (or your TNC program) and this will connect by itself.")

    def _open(self, cfg):
        """-> (name, read function returning b"" when nothing arrived, close function)"""
        if cfg.get("kind") == "serial":
            lines = bool(cfg.get("lines"))
            ser = serial.Serial()
            ser.port, ser.baudrate, ser.timeout = cfg["port"], int(cfg.get("baud") or 9600), 1
            # Set before opening: on many radio interfaces raising RTS or DTR keys the transmitter
            ser.rts = ser.dtr = lines
            ser.open()
            return cfg["port"], lambda: ser.read(max(1, ser.in_waiting)), ser.close
        import socket
        host, port = cfg.get("host") or "127.0.0.1", int(cfg.get("tcpPort") or 8001)
        sock = socket.create_connection((host, port), timeout=10)
        sock.settimeout(1)

        def read():
            try:
                data = sock.recv(4096)
            except socket.timeout:
                return b""
            if not data:
                raise ConnectionError("connection closed")
            return data
        return f"{host}:{port}", read, sock.close

    def _run_sound(self, cfg, stop):
        import aprslib
        while not stop.is_set():
            tnc = None
            try:
                tnc = SoundTnc(cfg["sound"], lambda v: self.push({"type": "rlevel", "peak": round(v, 4)}))
                self._status("Built-in TNC listening. Waiting for packets…", True)
                while not stop.is_set():
                    for line in tnc.read():
                        if self.aprs._packet(aprslib, line, "radio"):
                            self.count += 1
                            self._status(f"Built-in TNC: {self.count} packets heard, last from {line.split('>')[0]}", True)
            except Exception as e:
                if not stop.is_set():
                    self._status(self._explain(cfg, e), False)
                    stop.wait(5)
            finally:
                if tnc:
                    tnc.close()
        self._status("Off", False)

    def _run(self, cfg, stop):
        import aprslib
        if cfg.get("kind") == "sound":
            return self._run_sound(cfg, stop)
        while not stop.is_set():
            close = None
            try:
                name, read, close = self._open(cfg)
                self._status(f"Connected to {name}. Waiting for packets…", True)
                stream = PacketStream()
                got, good, hinted = 0, 0, False
                while not stop.is_set():
                    data = read()
                    got += len(data)
                    if got > 3000 and not good and not hinted:
                        hinted = True
                        self._status(f"{name} is sending data, but no APRS packets. Check the speed (baud) and "
                                     "that the radio is set to KISS or packet monitor.", False)
                    for line in stream.feed(data) if data else ():
                        if self.aprs._packet(aprslib, line, "radio"):
                            self.count += 1
                            good += 1
                            self._status(f"{name}: {self.count} packets heard, last from {line.split('>')[0]}", True)
            except Exception as e:  # unplugged, port busy, Direwolf not running...
                if not stop.is_set():
                    self._status(self._explain(cfg, e), False)
                    stop.wait(5)
            finally:
                if close:
                    try:
                        close()
                    except Exception:
                        pass
        self._status("Off", False)


# ---------------------------------------------------------------- SAG tracks + reports
def documents_dir():
    """The user's real Documents folder (it may be redirected to OneDrive)."""
    if LINUX:
        import subprocess
        try:
            got = subprocess.run(["xdg-user-dir", "DOCUMENTS"], capture_output=True, text=True, timeout=5).stdout.strip()
        except (OSError, subprocess.TimeoutExpired):
            got = ""
        return got or os.path.join(os.path.expanduser("~"), "Documents")
    buf = ctypes.create_unicode_buffer(260)
    if ctypes.windll.shell32.SHGetFolderPathW(None, 5, None, 0, buf) == 0 and buf.value:
        return buf.value
    return os.path.join(os.path.expanduser("~"), "Documents")


def safe_name(s, default="report"):
    return ("".join(c if c.isalnum() or c in " -_.()" else "-" for c in str(s)).strip(" .") or default)[:100]


# ---------------------------------------------------------------- JS API
class Api:
    def __init__(self):
        self._pm_lock = threading.Lock()
        self._pm = None
        self.gps = SerialGps(self._push_gps)
        self.speaker = Speaker()
        self.listener = Listener(self._push_voice, self.speaker)
        self.aprs = AprsIs(self._push_aprs)
        self.radio = AprsRadio(self._push_aprs, self.aprs)
        self._track_lock = threading.Lock()
        self._snapshot = {}
        self._display_opening = False

    # --- neural voice + voice commands
    def tts_voices(self):
        return Speaker.available()

    def tts_speak(self, text, voice, urgent=False, rate=1.0):
        self.speaker.say(text, voice, bool(urgent), rate)
        return "ok"

    def tts_preload(self, voice):
        threading.Thread(target=lambda: self.speaker._synth("Ready.", voice, 1.0), daemon=True).start()
        return "ok"

    def tts_stop(self):
        self.speaker.stop()
        return "ok"

    def listen_start(self):
        return self.listener.start()

    def listen_stop(self):
        self.listener.stop()
        return "ok"

    def listen_config(self, wake, quality):
        self.listener.configure(wake, quality)
        return {"whisper": Whisper.available()}

    def listen_arm(self, seconds):
        self.listener.arm(seconds)
        return "ok"

    def speech_available(self):
        return bool(Listener.model_path())

    # --- APRS (receive only, from the APRS-IS internet feed)
    def demo(self):
        return DEMO

    def aprs_start(self, login, filt):
        if DEMO:
            return "ok"
        return self.aprs.start(login, filt)

    def aprs_stop(self):
        self.aprs.stop()
        return "ok"

    # --- APRS from a radio (Command Post mode; receive only)
    def radio_start(self, cfg):
        if DEMO:
            return "not used in the demo"
        return self.radio.start(cfg or {})

    def radio_sounds(self):
        """Sound inputs for the built-in TNC."""
        try:
            return [{"name": d["name"], "speaker": d["speaker"]} for d in sound_inputs(fresh=True)]
        except Exception as e:
            self.radio._status(f"The computer's sound inputs can't be read: {e}", False)
            return []

    def radio_stop(self):
        self.radio.stop()
        return "ok"

    def open_manual(self):
        path = os.path.join(WEB_DIR, "manual", "manual.html")
        if not os.path.exists(path):
            return False
        open_path(path)  # in the normal browser, so it can be printed and kept beside the app
        return True

    # --- a saved event as a file, to open on another computer
    def save_event_file(self, name, text, ext=".sagevent"):
        ext = ext if ext in (".sagevent", ".sagstation") else ".sagevent"
        try:
            got = window.create_file_dialog(webview.FileDialog.SAVE, directory=documents_dir(), save_filename=safe_name(name, "event") + ext,
                                            file_types=(f"SAG NAV {'event' if ext == '.sagevent' else 'station'} (*{ext})",))
            if not got:
                return {"ok": False}  # cancelled
            path = got if isinstance(got, str) else got[0]
            if not path.lower().endswith(ext):
                path += ext
            with open(path, "w", encoding="utf-8") as fh:
                fh.write(text)
            return {"ok": True, "path": path}
        except Exception as e:
            return {"ok": False, "error": str(e)}

    # --- visitor display: the main page hands over a snapshot, the other window only reads it
    def display_screens(self):
        out = []
        for i, s in enumerate(webview.screens):
            main = s.x <= window.x + window.width // 2 < s.x + s.width and s.y <= window.y + window.height // 2 < s.y + s.height
            out.append({"i": i, "w": s.width, "h": s.height, "main": main})
        return out

    def display_reset(self):
        self._snapshot = {}
        self._display_opening = True  # display_open comes next
        return "ok"

    def display_update(self, state):
        """Returns False once the visitor window has been closed."""
        self._snapshot = {**self._snapshot, **state}
        return display is not None or self._display_opening

    def display_open(self, screen=""):
        global display
        try:
            if display:
                return {"ok": True, "fullscreen": True}
            infos = self.display_screens()
            others = [s["i"] for s in infos if not s["main"]]
            pick = int(screen) if str(screen).isdigit() and int(screen) < len(infos) else (others[0] if others else None)
            full = pick is not None and not infos[pick]["main"]
            if LINUX:
                qt_second_window()
            w = webview.create_window(
                "SAG NAV visitor display", os.path.join(WEB_DIR, "display.html"), js_api=DisplayApi(self),
                width=1100, height=700, fullscreen=full, focus=False,
                screen=webview.screens[pick] if full else None, background_color="#111418")

            def closed():
                global display
                display = None
            w.events.closed += closed
            display = w
            return {"ok": True, "fullscreen": full}
        except Exception as e:
            return {"ok": False, "error": str(e)}
        finally:
            self._display_opening = False

    def display_close(self):
        if display:
            display.destroy()
        return "ok"

    # --- SAG tracks: {"c": call, "n": name, "t": ms, "a": lat, "o": lon}
    def track_add(self, points):
        return self._day_add(TRACKS_DIR, points)

    def track_days(self):
        return sorted({f[:-6] for d in (TRACKS_DIR, LOGS_DIR) for f in os.listdir(d) if f.endswith(".jsonl")}, reverse=True)

    def track_load(self, start_ms, end_ms):
        return self._day_load(TRACKS_DIR, start_ms, end_ms)

    # --- command post log: {"t": ms, "k": kind, ...}
    def log_add(self, entries):
        return self._day_add(LOGS_DIR, entries)

    def log_load(self, start_ms, end_ms):
        return self._day_load(LOGS_DIR, start_ms, end_ms)

    def _day_add(self, folder, points):
        days = {}
        for p in points or []:
            day = time.strftime("%Y-%m-%d", time.localtime(p["t"] / 1000))
            days.setdefault(day, []).append(json.dumps(p, separators=(",", ":")) + "\n")
        with self._track_lock:
            for day, lines in days.items():
                with open(os.path.join(folder, day + ".jsonl"), "a", encoding="utf-8") as fh:
                    fh.writelines(lines)
        return "ok"

    def _day_load(self, folder, start_ms, end_ms):
        first = time.strftime("%Y-%m-%d", time.localtime(start_ms / 1000))
        last = time.strftime("%Y-%m-%d", time.localtime(end_ms / 1000))
        out = []
        with self._track_lock:
            for day in reversed(self.track_days()):
                if not first <= day <= last:
                    continue
                if not os.path.exists(os.path.join(folder, day + ".jsonl")):
                    continue
                with open(os.path.join(folder, day + ".jsonl"), encoding="utf-8") as fh:
                    for line in fh:
                        try:
                            p = json.loads(line)
                            if start_ms <= p["t"] <= end_ms:
                                out.append(p)
                        except (ValueError, KeyError, TypeError):
                            pass  # half-written line after a power loss
        return out

    def save_report(self, name, files, show=True):
        """Write the report's files to Documents\\SAG NAV Reports\\<name> and open it."""
        base = os.path.join(documents_dir(), "SAG NAV Reports", safe_name(name))
        folder, n = base, 2
        while os.path.exists(folder):  # never overwrite an earlier report
            folder, n = f"{base} ({n})", n + 1
        try:
            os.makedirs(folder)
            for fn, text in files.items():
                with open(os.path.join(folder, safe_name(fn)), "w", encoding="utf-8", newline="") as fh:
                    fh.write(text)
            if show:
                open_path(os.path.join(folder, "report.html"))
        except OSError as e:
            return {"ok": False, "error": str(e)}
        return {"ok": True, "folder": folder}

    def aprs_cached(self):
        return self.aprs.cached()

    def aprs_lookup(self, key, calls):
        if DEMO:
            return {"ok": True, "items": []}
        try:
            return {"ok": True, "items": self.aprs.aprsfi((key or "").strip(), calls or [])}
        except Exception as e:
            return {"ok": False, "error": str(e)}

    def _push_aprs(self, msg):
        if window:
            window.evaluate_js(f"window.OKNav && OKNav.onAprs && OKNav.onAprs({json.dumps(msg)})")

    def _push_voice(self, msg):
        if window:
            window.evaluate_js(f"window.OKNav && OKNav.onVoice && OKNav.onVoice({json.dumps(msg)})")

    # --- offline map pack
    def offline_info(self):
        if os.path.exists(PMTILES_PATH):
            return {"available": True, "mb": round(os.path.getsize(PMTILES_PATH) / 1e6),
                    "path": PMTILES_PATH}
        return {"available": False, "path": PMTILES_PATH}

    def read_range(self, offset, length):
        with self._pm_lock:
            if self._pm is None:
                self._pm = open(PMTILES_PATH, "rb")
            self._pm.seek(int(offset))
            data = self._pm.read(int(length))
        return base64.b64encode(data).decode("ascii")

    def read_asset(self, rel):
        """Fonts / sprites for the offline style (restricted to the offline folder)."""
        path = os.path.normpath(os.path.join(OFFLINE_DIR, rel))
        if not path.startswith(os.path.normpath(OFFLINE_DIR)) or not os.path.isfile(path):
            return None
        with open(path, "rb") as fh:
            return base64.b64encode(fh.read()).decode("ascii")

    # --- GPS
    def list_ports(self):
        if serial is None:
            return []
        return [{"device": p.device, "desc": p.description} for p in serial.tools.list_ports.comports()
                # Linux lists built-in ports that are not really there; keep USB and Bluetooth ones
                if not LINUX or p.hwid != "n/a" or "rfcomm" in p.device]

    def gps_start(self, port, baud):
        if serial is None:
            return "pyserial not installed"
        self.gps.start(port, baud)
        return "ok"

    def gps_stop(self):
        self.gps.stop()
        return "ok"

    def _push_gps(self, msg):
        if window:
            window.evaluate_js(f"window.OKNav && OKNav.onNativeGps({json.dumps(msg)})")

    # --- routes
    def list_routes(self):
        out = []
        for fn in os.listdir(ROUTES_DIR):
            if fn.endswith(".json"):
                try:
                    r = read_json(os.path.join(ROUTES_DIR, fn))
                    out.append({"id": r["id"], "name": r["name"], "km": r.get("km"),
                                "added": r.get("added", 0), "source": r.get("source", "")})
                except Exception:
                    pass
        return sorted(out, key=lambda r: -r["added"])

    def load_route(self, rid):
        return read_json(os.path.join(ROUTES_DIR, os.path.basename(rid) + ".json"))

    def save_route(self, route):
        route.setdefault("id", uuid.uuid4().hex[:12])
        route.setdefault("added", time.time())
        write_json(os.path.join(ROUTES_DIR, os.path.basename(route["id"]) + ".json"), route)
        return route["id"]

    def delete_route(self, rid):
        p = os.path.join(ROUTES_DIR, os.path.basename(rid) + ".json")
        with _file_lock:
            if os.path.exists(p):
                os.remove(p)
        return "ok"

    # --- address search fallback (Nominatim needs a User-Agent the web page can't set)
    def geocode(self, q):
        import urllib.parse
        import urllib.request
        url = "https://nominatim.openstreetmap.org/search?" + urllib.parse.urlencode({
            "q": q, "format": "jsonv2", "limit": 8, "countrycodes": "us", "addressdetails": 1,
            "viewbox": "-103.05,37.05,-94.4,33.6", "bounded": 1,
        })
        req = urllib.request.Request(url, headers={"User-Agent": "SAGNav/1.2.2 (personal navigation app)"})
        try:
            with urllib.request.urlopen(req, timeout=8) as r:
                return json.loads(r.read().decode("utf-8"))
        except Exception as e:
            return {"error": str(e)}

    # --- settings
    def load_settings(self):
        try:
            return read_json(SETTINGS_PATH)
        except Exception:
            return {}

    def save_settings(self, s):
        write_json(SETTINGS_PATH, s)
        return "ok"

    # --- keep the laptop awake while navigating
    def keep_awake(self, on):
        if LINUX:
            LinuxAwake.set(on)
            return "ok"
        ES_CONTINUOUS, ES_SYSTEM, ES_DISPLAY = 0x80000000, 0x1, 0x2
        flags = ES_CONTINUOUS | (ES_SYSTEM | ES_DISPLAY if on else 0)
        ctypes.windll.kernel32.SetThreadExecutionState(flags)
        return "ok"

    def toggle_fullscreen(self):
        window.toggle_fullscreen()
        return "ok"


class DisplayApi:
    """Everything the visitor window is allowed to do: look at the snapshot and read the offline map."""

    def __init__(self, main_api):
        self._api = main_api

    def poll(self, course_key=None):
        s = dict(self._api._snapshot)
        if s.get("courseKey") == course_key:
            s.pop("course", None)  # it already has this course
        return s

    def read_range(self, offset, length):
        return self._api.read_range(offset, length)

    def read_asset(self, rel):
        return self._api.read_asset(rel)

    def fullscreen(self):
        if display:
            display.toggle_fullscreen()


def selftest():
    """SAGNav.exe --selftest : check the bundled parts load, write selftest.txt next to the exe."""
    out = []
    def t(name, fn):
        try:
            out.append(f"OK   {name}: {fn()}")
        except Exception as e:
            out.append(f"FAIL {name}: {type(e).__name__}: {e}")
    t("web dir", lambda: WEB_DIR)
    t("vosk", lambda: (__import__("vosk").Model(Listener.model_path()) and Listener.model_path()))
    t("whisper", lambda: (Whisper().load("fast") and Whisper.available()))
    t("piper", lambda: (Speaker()._voice(Speaker.available()[0]) and Speaker.available()))
    t("microphone", lambda: str(__import__("sounddevice").query_devices(kind="input")["name"]))
    t("built-in TNC", lambda: str(__import__("softtnc").Tnc(48000).feed([0.0] * 4800)) + f" {len(sound_inputs())} sound inputs")
    t("aprslib", lambda: __import__("aprslib").parse("N0CALL>APRS:!3529.00N/09731.00W>test")["latitude"])
    t("serial", lambda: len(serial.tools.list_ports.comports()) if serial else "missing")
    with open(os.path.join(DATA_ROOT, "selftest.txt"), "w", encoding="utf-8") as fh:
        fh.write("\n".join(out) + "\n")


def clear_stale_cache(profile=os.path.join(os.path.dirname(USER_DIR), "pywebview", "EBWebView", "Default")):
    """WebView2 may reuse cached page files for hours, so after an update it could mix old and new ones.
    When anything in web\\ has changed since the last run, drop that cache (not settings or permissions)."""
    import shutil
    stamp_file = os.path.join(USER_DIR, "web_version.txt")
    newest = 0
    for folder, dirs, files in os.walk(WEB_DIR):
        if "offline" in dirs:
            dirs.remove("offline")
        newest = max([newest] + [os.path.getmtime(os.path.join(folder, f)) for f in files])
    stamp = f"{WEB_DIR}|{newest}"
    try:
        with open(stamp_file, encoding="utf-8") as fh:
            if fh.read() == stamp:
                return
    except OSError:
        pass
    for d in ("Cache", "Code Cache"):
        shutil.rmtree(os.path.join(profile, d), ignore_errors=True)
    try:
        with open(stamp_file, "w", encoding="utf-8") as fh:
            fh.write(stamp)
    except OSError:
        pass


def qt_second_window():
    """pywebview gives every Qt window the same storage folder, but Qt lets only one window use it, so the
    visitor display would stay blank. The main window already has the folder; later windows store nothing."""
    from webview.platforms import qt

    class Unstored(qt.QWebEngineProfile):
        def __init__(self, *args):
            super().__init__()
    if qt.QWebEngineProfile.__name__ != "Unstored":
        qt.QWebEngineProfile = Unstored


def reset_demo():
    """Every demo starts from the same clean setup. Only ever touches the demo's own folder."""
    import shutil
    for d in (ROUTES_DIR, TRACKS_DIR, LOGS_DIR):
        shutil.rmtree(d, ignore_errors=True)
        os.makedirs(d, exist_ok=True)
    for f, to in (("settings.json", SETTINGS_PATH), ("route.json", os.path.join(ROUTES_DIR, "demo-ride.json")),
                  ("route-demo-mid.json", os.path.join(ROUTES_DIR, "demo-mid.json")), ("route-demo-long.json", os.path.join(ROUTES_DIR, "demo-long.json"))):
        shutil.copyfile(os.path.join(WEB_DIR, "demo", f), to)


def main():
    global window
    if "--selftest" in sys.argv:
        return selftest()
    if DEMO:
        reset_demo()
        clear_stale_cache(os.path.join(USER_DIR, "webview", "EBWebView", "Default"))
    elif not LINUX:
        clear_stale_cache()
    api = Api()
    window = webview.create_window(
        "SAG NAV DEMO - created by KJ5JDO" if DEMO else "SAG NAV - created by KJ5JDO",
        os.path.join(WEB_DIR, "index.html"),
        js_api=api, width=1280, height=800, min_size=(800, 500),
        background_color="#111418",
    )
    window.events.closed += api.display_close  # don't leave the visitor window open on its own
    extra = {}
    if DEMO or LINUX:
        extra["storage_path"] = os.path.join(USER_DIR, "webview")
        os.makedirs(extra["storage_path"], exist_ok=True)
    if DEMO:
        extra["http_port"] = 42011
    if LINUX:
        extra["icon"] = os.path.join(WEB_DIR, "manual", "logo.png")
        from qtpy.QtGui import QGuiApplication
        QGuiApplication.setDesktopFileName("sagnav")  # shows the right icon in the dock
    webview.start(gui="qt" if LINUX else "edgechromium", debug="--debug" in sys.argv, private_mode=False,
                  **extra)
    api.gps.stop()
    api.aprs.stop()
    api.radio.stop()
    api.aprs.save_cache()
    api.keep_awake(False)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        import traceback
        with open(os.path.join(USER_DIR, "error.log"), "a", encoding="utf-8") as fh:
            fh.write(time.strftime("%Y-%m-%d %H:%M:%S ") + traceback.format_exc() + "\n")
        raise
