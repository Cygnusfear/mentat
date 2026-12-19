# Derive src/assets/plates/tab-stamp.webp from the 2048 px certification stamp master (cert-stamp-master.png):
# erase the guilloche band between the two clean ink gaps (r ~524 and ~692 around the fitted centre), found per
# angle, so it becomes an empty lettering band like a postmark's.
#   uv run --with numpy --with pillow --with scipy python scripts/tab-stamp-plate.py cert-stamp-master.png
#   magick /tmp/master-ink-band-clean.png -crop 1640x1640+209+206 +repage -resize 640x640 \
#     \( +clone -fill black -colorize 100 \) +swap -alpha off -compose CopyOpacity -composite /tmp/tab-stamp.png
#   magick /tmp/tab-stamp.png -quality 86 -define webp:alpha-quality=88 src/assets/plates/tab-stamp.webp
# Plate geometry (fractions of the 640 box): centre 0.497/0.499, clear centre r 0.276, lettering band r 0.322-0.420.
import numpy as np
from PIL import Image
from scipy.ndimage import median_filter, map_coordinates
import subprocess, sys
master = sys.argv[1] if len(sys.argv) > 1 else "cert-stamp-master.png"
subprocess.run(["magick", master, "-colorspace", "gray", "-negate", "-level", "6%,80%", "/tmp/master-ink.png"], check=True)
a = np.asarray(Image.open('/tmp/master-ink.png').convert('L')).astype(float) / 255
h, w = a.shape
cx, cy = 1024.8, 1024.04  # circle fit to the inner clear disc of the 2048 master
N = 240; th = np.linspace(0, 2 * np.pi, N, endpoint=False); rs = np.arange(480, 740, 0.5)
prof = np.zeros((N, len(rs)))
for i, t in enumerate(th):
    acc = np.zeros(len(rs))
    for dt in np.linspace(-np.pi / N, np.pi / N, 7):
        acc += map_coordinates(a, [cy + rs * np.sin(t + dt), cx + rs * np.cos(t + dt)], order=1)
    prof[i] = acc / 7
def gap(lo, hi):
    m = (rs >= lo) & (rs <= hi); return rs[m][np.argmin(prof[:, m], 1)]
rin = median_filter(gap(505, 545), 5, mode='wrap'); rout = median_filter(gap(684, 700), 5, mode='wrap')
Y, X = np.mgrid[0:h, 0:w]; R = np.hypot(X - cx, Y - cy); T = np.mod(np.arctan2(Y - cy, X - cx), 2 * np.pi)
idx = T / (2 * np.pi) * N; i0 = np.floor(idx).astype(int) % N; i1 = (i0 + 1) % N; f = idx - np.floor(idx)
band = (R > rin[i0] * (1 - f) + rin[i1] * f) & (R < rout[i0] * (1 - f) + rout[i1] * f)
a[band] = 0; a[R > 850] = 0
Image.fromarray((a * 255).astype(np.uint8)).save('/tmp/master-ink-band-clean.png')
