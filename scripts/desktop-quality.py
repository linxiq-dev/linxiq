"""Generate a common high-DPI office page and score decoded text edges at matching source positions."""
import argparse
import json
import subprocess
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont


def generate(directory, font):
    page = Image.new("RGB", (3840, 2520), "white")
    draw = ImageDraw.Draw(page)
    fonts = [ImageFont.truetype(font, size) for size in (15, 18, 24, 32)]
    for column in range(5):
        left = 18 + column * 766
        draw.line((left - 7, 10, left - 7, 2510), fill="#96a4b3", width=2)
        for row in range(70):
            top = row * 36
            text = f"{row + 1:02}  收支明细  Office AaBb  0.125%  1IlO  月度合计  {3842 + row * 31:,}.08"
            draw.text((left, top), text, font=fonts[(row + column) % 4], fill="#172b42")
    page.save(directory / "page.png")
    (directory / "page.bgra").write_bytes(page.convert("RGBA").tobytes("raw", "BGRA"))


def score(directory, filename, fps):
    reference = Image.open(directory / "page.png").convert("L")
    metrics = {}
    # Each stage includes three distinct decoded frames. Luma edge MAE is in 8-bit levels.
    for stage, seconds in {"static": (0.3, 0.6, 0.9), "scroll": (1.4, 2, 2.8),
                           "limited": (3.5, 4, 4.8), "restored": (5.3, 5.6, 5.9),
                           "settled": (6.3, 6.6, 6.9)}.items():
        indices = [int(sec * fps) for sec in seconds]
        select = "+".join(f"eq(n\\,{n})" for n in indices)
        result = subprocess.run(["ffmpeg", "-v", "error", "-i", filename, "-vf",
                                 f"select='{select}',scale=3840:2160:flags=bilinear,format=gray",
                                 "-fps_mode", "passthrough", "-f", "rawvideo", "-"],
                                check=True, stdout=subprocess.PIPE)
        frames = np.frombuffer(result.stdout, dtype=np.uint8).reshape((len(indices), 2160, 3840))
        values = []
        for frame, n in zip(frames, indices):
            y = min(360, max(0, n - fps) * 72 // fps)
            ideal = np.asarray(reference.crop((0, y, 3840, y + 2160)), dtype=np.int16)
            edge = np.abs(np.diff(ideal, axis=1, prepend=ideal[:, :1])) > 28
            values.append(float(np.abs(frame.astype(np.int16) - ideal)[edge].mean()))
        metrics[stage] = round(float(np.mean(values)), 2)
    probe = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_packets",
                            "-show_entries", "packet=size", "-of", "json", filename], check=True, stdout=subprocess.PIPE)
    sizes = [int(packet["size"]) for packet in json.loads(probe.stdout)["packets"]]
    if len(sizes) != 7 * fps:
        raise ValueError(f"Expected {7 * fps} encoded frames, found {len(sizes)}")
    intervals = {"static": (0, 1), "scroll": (1, 3), "limited": (3, 5), "restored": (5, 6), "settled": (6, 7)}
    bitrate = {stage: round(sum(sizes[a * fps:b * fps]) * 8 / (1000 * (b - a)))
               for stage, (a, b) in intervals.items()}
    print(json.dumps({"stream": Path(filename).name, "fps": fps, "textEdgeMae": metrics, "encodedKbps": bitrate}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--font")
    parser.add_argument("--stream")
    parser.add_argument("--fps", type=int)
    args = parser.parse_args()
    if args.font:
        args.directory.mkdir(parents=True, exist_ok=True)
        generate(args.directory, args.font)
    elif args.stream and args.fps:
        score(args.directory, args.stream, args.fps)
    else:
        parser.error("Supply --font to generate the page, or --stream and --fps to score it")
