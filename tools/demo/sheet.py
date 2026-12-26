"""Stills at the moments that matter, copied into one folder, to look at before encoding.

    python tools/demo/sheet.py tools/demo/takes/take1
"""
import json, shutil, struct, sys
from pathlib import Path
take = Path(sys.argv[1])
d = json.loads((take / "frames.json").read_text()); F, M = d["frames"], d["marks"]

def size(path):
    """Width and height of a JPEG, from its header."""
    data = path.read_bytes(); i = 2
    while i < len(data):
        marker, length = data[i + 1], struct.unpack(">H", data[i + 2:i + 4])[0]
        if 0xC0 <= marker <= 0xC3: return struct.unpack(">HH", data[i + 5:i + 9])[::-1]
        i += 2 + length
print("frame sizes:", {size(take / "frames" / f["file"]) for f in F[::40]}, "| waits:", [round(m["to"] - m["from"], 1) for m in M])
def frame_at(t): return max((f for f in F if f["t"] <= t), key=lambda f: f["t"])["file"]
start, end = F[0]["t"], F[-1]["t"]
picks = [("intro", start + 2.0)] + [(f"after-wait-{i + 1}", m["to"] + 2.2) for i, m in enumerate(M)]
picks += [(f"at-{int(share * 100)}-percent", start + (end - start) * share) for share in (0.06, 0.1, 0.8, 0.86, 0.92)] + [("end", end - 1.0)]
picks += [(name, float(t)) for name, t in (arg.split("=") for arg in sys.argv[2:])]  # extra moments: name=seconds from the start
out = take / "stills"; shutil.rmtree(out, ignore_errors=True); out.mkdir()
for n, (name, t) in enumerate(picks):
    t = start + t if t < 1e6 else t
    shutil.copy(take / "frames" / frame_at(t), out / f"{n:02d}-{name}.jpg")
print(len(picks), "stills in", out)
