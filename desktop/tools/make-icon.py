from PIL import Image, ImageDraw
import os, math

SIZE = 256
SCALE = SIZE / 48.0

def P(x, y):
    return (x * SCALE, y * SCALE)

def cubic(p0, p1, p2, p3, n=16):
    pts = []
    for i in range(1, n + 1):
        t = i / n
        mt = 1 - t
        x = mt**3 * p0[0] + 3 * mt**2 * t * p1[0] + 3 * mt * t**2 * p2[0] + t**3 * p3[0]
        y = mt**3 * p0[1] + 3 * mt**2 * t * p1[1] + 3 * mt * t**2 * p2[1] + t**3 * p3[1]
        pts.append((x, y))
    return pts

# Build a 2x supersampled icon for smooth edges
S = SIZE * 4
scale = S / 48.0
def Q(x, y):
    return (x * scale, y * scale)

img = Image.new('RGBA', (S, S), (0, 0, 0, 0))
draw = ImageDraw.Draw(img)

# Gradient rounded rectangle background
grad = Image.new('RGBA', (S, S), (0, 0, 0, 0))
gp = grad.load()
c1 = (255, 156, 92)
c2 = (238, 96, 28)
for y in range(S):
    for x in range(S):
        t = (x / S * 0.45 + y / S * 0.55)
        r = int(c1[0] + (c2[0] - c1[0]) * t)
        g = int(c1[1] + (c2[1] - c1[1]) * t)
        b = int(c1[2] + (c2[2] - c1[2]) * t)
        gp[x, y] = (r, g, b, 255)

mask = Image.new('L', (S, S), 0)
md = ImageDraw.Draw(mask)
md.rounded_rectangle([0, 0, S - 1, S - 1], radius=int(12 * scale), fill=255)
img.paste(grad, (0, 0), mask)
draw = ImageDraw.Draw(img)

# White bird silhouette (approximates the SVG logo)
pts = []
pts.append(Q(10, 34))
pts += cubic(Q(10, 34), Q(14, 32), Q(17, 28), Q(18, 23))
pts.append(Q(21, 14))
pts.append(Q(26, 17))
pts.append(Q(33, 10))
pts.append(Q(32, 19))
pts.append(Q(38, 21))
pts.append(Q(31, 25))
pts += cubic(Q(31, 25), Q(30, 32), Q(25, 38), Q(16, 40))
pts.append(Q(10, 34))
draw.polygon(pts, fill=(255, 255, 255, 255))

# Eye
ex, ey = Q(27.7, 17.7)
er = 1.9 * scale
draw.ellipse([ex - er, ey - er, ex + er, ey + er], fill=(238, 100, 32, 255))

# Downsample
img = img.resize((SIZE, SIZE), Image.LANCZOS)

out_dir = os.path.join(os.path.dirname(__file__), '..', 'Resources')
os.makedirs(out_dir, exist_ok=True)
png_path = os.path.join(out_dir, 'app.png')
ico_path = os.path.join(out_dir, 'app.ico')
img.save(png_path)
img.save(ico_path, format='ICO', sizes=[(256, 256), (128, 128), (64, 64), (48, 48), (32, 32), (16, 16)])
print('icon written:', ico_path, os.path.getsize(ico_path), 'bytes')
