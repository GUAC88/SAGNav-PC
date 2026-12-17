"""SAG NAV's built-in TNC: turns the sound of a radio on the APRS frequency into packets.
1200 baud AFSK (Bell 202), AX.25. Receive only: it listens to a sound input and has no way to make a sound.

How it works: two filters measure how strong the two tones (1200 and 2200 Hz) are at each moment. Comparing them
gives the bits. Radios make one tone louder than the other by different amounts, so the comparison is done with
several balances at once, and a packet counts when any of them gives a correct checksum."""
import numpy as np

MARK, SPACE, BAUD = 1200.0, 2200.0, 1200.0
BALANCES = [0.35, 0.5, 0.71, 1.0, 1.41, 2.0, 2.8, 4.0, 5.6]


def _crc_table():
    out = []
    for n in range(256):
        for _ in range(8):
            n = (n >> 1) ^ 0x8408 if n & 1 else n >> 1
        out.append(n)
    return out


CRC = _crc_table()


def crc_ok(frame):
    c = 0xFFFF
    for b in frame:
        c = (c >> 8) ^ CRC[(c ^ b) & 0xFF]
    return c == 0xF0B8


def addresses_ok(frame):
    """Real callsigns only: letters and digits, then spaces. Keeps out noise that passes the checksum by luck."""
    for at in (0, 7):
        call = bytes(c >> 1 for c in frame[at:at + 6])
        if any(c & 1 for c in frame[at:at + 6]) or not call.rstrip(b" ").isalnum() or not call.isascii():
            return False
    return True


class _Bits:
    """One balance: level changes -> bits -> frames."""

    def __init__(self, step):
        self.step = step                # samples per bit
        self.next = step                # when to read the next bit
        self.level = self.prev = 0      # tone now, and at the last bit read
        self.ones = 0
        self.bits = None                # bits of the frame being received, None between frames
        self.good = 0                   # how long the timing has been steady

    def run(self, changes, level, count):
        """changes: when the level flipped, in samples from the start of this block."""
        out, step, t = [], self.step, self.next
        for x in changes:
            while t < x:
                self._bit(level, out)
                t += step
            level ^= 1
            # the flips belong halfway between two readings: nudge the clock that way, gently once it is locked
            err = x - (t - step / 2)
            if abs(err) < step * 0.22:
                self.good = min(self.good + 1, 40)
            else:
                self.good = max(self.good - 3, 0)
            t += err * (0.2 if self.good > 16 else 0.45)
        while t < count:
            self._bit(level, out)
            t += step
        self.next = t - count
        return out

    def _bit(self, level, out):
        bit = 1 if level == self.prev else 0
        self.prev = level
        if bit:
            self.ones += 1
            if self.ones > 6:
                self.bits = None        # 7 in a row never happens inside a packet
            elif self.bits is not None:
                self.bits.append(1)
            return
        ones, self.ones = self.ones, 0
        if ones == 6:                   # 01111110 marks the start and the end of a packet
            b = self.bits
            if b is not None and len(b) >= 7 + 18 * 8 and (len(b) - 7) % 8 == 0:
                f = np.packbits(np.array(b[:-7], dtype=np.uint8), bitorder="little").tobytes()
                if crc_ok(f) and addresses_ok(f):
                    out.append(f[:-2])
            self.bits = []
        elif ones < 5 and self.bits is not None:   # after 5 ones the sender adds a 0 that isn't data
            self.bits.append(0)
            if len(self.bits) > 8 * 400:
                self.bits = None


class _Fir:
    """Filter that carries on smoothly from one block to the next."""

    def __init__(self, taps):
        self.taps = taps
        self.tail = np.zeros(len(taps) - 1, dtype=np.float32)

    def __call__(self, x):
        buf = np.concatenate([self.tail, x])
        self.tail = buf[len(buf) - len(self.taps) + 1:]
        return np.convolve(buf, self.taps, "valid")


class Tnc:
    """feed() takes mono samples (floats, any volume) and returns the AX.25 frames finished in that block."""

    def __init__(self, rate):
        self.rate = float(rate)
        self.thin = max(1, int(self.rate // 11025))          # work at about 11-16 kHz
        self.fs = self.rate / self.thin
        n = int(self.rate / 1200 * 4) | 1                     # let through only the band the tones use
        t = np.arange(n) - n // 2
        low = lambda f: 2 * f / self.rate * np.sinc(2 * f / self.rate * t)
        taps = (low(2700) - low(700)) * np.hamming(n)
        self.band = _Fir(taps.astype(np.float32))
        self.phase = 0                                        # where thinning is up to
        m = int(round(self.fs / BAUD * 1.15))
        k = np.arange(m)
        win = np.hamming(m + 2)[1:-1]
        self.tones = [[_Fir((win * f(2 * np.pi * hz * k / self.fs)).astype(np.float32)) for f in (np.cos, np.sin)] for hz in (MARK, SPACE)]
        self.last = np.zeros((2, 1), dtype=np.float32)        # last tone strengths, to find a flip between two blocks
        self.slicers = [(g, _Bits(self.fs / BAUD)) for g in BALANCES]
        self.clock = 0.0                                      # seconds of sound heard
        self.recent = {}

    def feed(self, x):
        x = np.asarray(x, dtype=np.float32)
        if not len(x):
            return []
        y = self.band(x)[self.phase::self.thin]
        self.phase = (self.phase - len(x)) % self.thin
        self.clock += len(x) / self.rate
        if not len(y):
            return []
        mark, space = (np.hypot(c(y), s(y)) for c, s in self.tones)
        mark, space = np.concatenate([self.last[0], mark]), np.concatenate([self.last[1], space])
        self.last = np.array([mark[-1:], space[-1:]])
        out = []
        for g, bits in self.slicers:
            d = mark - g * space
            up = d > 0
            i = np.nonzero(up[1:] != up[:-1])[0]
            at = i + d[i] / (d[i] - d[i + 1])                # exact moment of the flip
            for f in bits.run(at.tolist(), int(up[0]), len(y)):
                # the other balances usually get it too, a moment apart
                if self.clock - self.recent.get(f, -9) > 1.0:
                    out.append(f)
                self.recent[f] = self.clock
        if len(self.recent) > 200:
            self.recent = {f: t for f, t in self.recent.items() if self.clock - t < 5}
        return out
