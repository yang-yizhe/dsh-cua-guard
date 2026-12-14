#!/usr/bin/env python3
"""Compose the generated demo screenshots into a small animated GIF."""

from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parents[2]
ASSETS = ROOT / "assets"
WIDTH, HEIGHT = 900, 700
BACKGROUND = (11, 18, 32)


def fit_width(image: Image.Image, width: int) -> Image.Image:
    height = round(image.height * width / image.width)
    return image.resize((width, height), Image.Resampling.LANCZOS)


def place(canvas: Image.Image, image: Image.Image, y: int) -> Image.Image:
    frame = Image.new("RGB", (WIDTH, HEIGHT), BACKGROUND)
    frame.paste(image, (0, y))
    return frame


def main() -> None:
    scene = fit_width(Image.open(ASSETS / "demo-guard.png").convert("RGB"), WIDTH)
    report = fit_width(Image.open(ASSETS / "demo-report.png").convert("RGB"), WIDTH)

    frames: list[Image.Image] = []
    durations: list[int] = []

    # Scene 1: real acceptance transcript (blocked and ASK-routed calls).
    scene_frame = place(Image.new("RGB", (WIDTH, HEIGHT), BACKGROUND), scene, 12)
    frames.extend([scene_frame] * 4)
    durations.extend([500] * 4)

    # Cross-fade to the report.
    first_report = place(Image.new("RGB", (WIDTH, HEIGHT), BACKGROUND), report, 0)
    for step in range(1, 6):
        blended = Image.blend(scene_frame, first_report, step / 5)
        frames.append(blended)
        durations.append(80)

    # Scroll through the actual generated HTML report.
    max_scroll = max(0, report.height - HEIGHT)
    scroll_frames = 18
    for index in range(scroll_frames + 1):
        eased = index / scroll_frames
        eased = eased * eased * (3 - 2 * eased)
        offset = round(max_scroll * eased)
        frames.append(place(Image.new("RGB", (WIDTH, HEIGHT), BACKGROUND), report, -offset))
        durations.append(110 if index < scroll_frames else 1700)

    frames[0].save(
        ASSETS / "demo.gif",
        save_all=True,
        append_images=frames[1:],
        duration=durations,
        loop=0,
        optimize=True,
        disposal=2,
    )
    print(f"wrote {ASSETS / 'demo.gif'} ({len(frames)} frames)")


if __name__ == "__main__":
    main()
