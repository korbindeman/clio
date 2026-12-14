# Makes portrait.heic, the HEIC fixture for tests/browser/decode.test.ts
# (CI has no HEVC encoder): the four-quadrant test picture, 160x240 upright,
# stored landscape the way iPhones store portrait photos, with the rotation
# both as a HEIF transform (irot) and as EXIF orientation 6.
#
#   pip install pillow pillow-heif && python3 tests/fixtures/heic.py
from pathlib import Path

import pillow_heif
from PIL import Image

pillow_heif.register_heif_opener()
RED, BLUE, GREEN, YELLOW = (220, 40, 40), (40, 60, 200), (40, 170, 60), (230, 200, 50)
upright = Image.new("RGB", (160, 240))
for y in range(240):
    for x in range(160):
        top, left = y < 120, x < 80
        upright.putpixel((x, y), (RED if left else BLUE) if top else (GREEN if left else YELLOW))
# Stored turned 90° counter-clockwise; orientation 6 turns it back.
stored = upright.transpose(Image.Transpose.ROTATE_90)
exif = Image.Exif()
exif[0x0112] = 6
stored.info["exif"] = exif.tobytes()
stored.save(Path(__file__).with_name("portrait.heic"), quality=92)
