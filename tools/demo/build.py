"""Turn a take into an mp4: real timing everywhere except while the model is working, which is cut to a moment.

    python tools/demo/build.py tools/demo/takes/take1 docs/demo.mp4
"""
import json, subprocess, sys
from pathlib import Path
import imageio_ffmpeg
take, out = Path(sys.argv[1]), Path(sys.argv[2]); out.parent.mkdir(parents=True, exist_ok=True)
KEEP = 1.4  # seconds of waiting left in for each question
d = json.loads((take / "frames.json").read_text()); F, M = d["frames"], d["marks"]
def squeezed(a, b):
    """Length of the stretch a..b on the film, with each wait shrunk to KEEP seconds."""
    length = b - a
    for m in M:
        overlap = max(0.0, min(b, m["to"]) - max(a, m["from"]))
        if overlap and m["to"] - m["from"] > KEEP:
            length -= overlap * (1 - KEEP / (m["to"] - m["from"]))
    return length
lines, total = ["ffconcat version 1.0"], 0.0
for this, nxt in zip(F, F[1:]):
    span = squeezed(this["t"], nxt["t"])
    if span <= 0: continue
    lines += [f"file '{(take / 'frames' / this['file']).resolve()}'", f"duration {span:.4f}"]; total += span
lines.append(f"file '{(take / 'frames' / F[-1]['file']).resolve()}'")
(take / "list.txt").write_text("\n".join(lines) + "\n")
waits = [m["to"] - m["from"] for m in M]
print(f"recorded {F[-1]['t'] - F[0]['t']:.1f}s -> film {total:.1f}s; waits cut from {sum(waits):.1f}s to {sum(min(w, KEEP) for w in waits):.1f}s")
cmd = [imageio_ffmpeg.get_ffmpeg_exe(), "-y", "-hide_banner", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", str(take / "list.txt"),
       "-t", f"{total:.3f}",  # the list ends by naming the last frame again, which would otherwise hold it twice as long
       "-vf", "fps=30,scale=1920:1080:in_color_matrix=bt601:out_color_matrix=bt709:in_range=pc:out_range=tv,format=yuv420p",
       "-color_range", "tv", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
       "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-movflags", "+faststart", "-an", str(out)]
subprocess.run(cmd, check=True)
print(out, f"{out.stat().st_size / 1e6:.1f} MB")
