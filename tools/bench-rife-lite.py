import argparse
import ctypes
import json
import subprocess
import sys
import threading
import time
from collections import deque
from pathlib import Path

import vapoursynth as vs


def read_frames(pipe, clip, width, height, buffer_size):
    frame_bytes = width * height * 3 // 2
    frames = {}
    next_index = 0
    access = threading.Lock()

    def load(n, f):
        nonlocal next_index
        index = n
        with access:
            while next_index <= index:
                data = pipe.read(frame_bytes)
                if len(data) != frame_bytes:
                    raise ValueError(f"Incomplete source frame {next_index}")
                frames[next_index] = data
                next_index += 1
            oldest = next_index - buffer_size
            for stale in tuple(frames):
                if stale < oldest:
                    del frames[stale]
            try:
                data = frames[index]
            except KeyError as error:
                raise ValueError(f"RIFE requested source frame {index} outside the rolling buffer") from error

        frame = f.copy()
        offset = 0
        for plane in range(3):
            row_bytes = width if plane == 0 else width // 2
            rows = height if plane == 0 else height // 2
            stride = frame.get_stride(plane)
            destination = ctypes.cast(frame.get_write_ptr(plane), ctypes.c_void_p).value
            size = row_bytes * rows
            if stride == row_bytes:
                ctypes.memmove(destination, data[offset:offset + size], size)
            else:
                for row in range(rows):
                    first = offset + row * row_bytes
                    ctypes.memmove(destination + row * stride, data[first:first + row_bytes], row_bytes)
            offset += size
        return frame

    return clip.std.ModifyFrame(clip, load)


def measure(clip, requests, warmup, limit):
    pending = deque()
    next_index = 0
    finished = 0
    begin = time.perf_counter()
    deadline = begin + limit
    start = None
    while finished < clip.num_frames:
        while len(pending) < requests and next_index < clip.num_frames:
            pending.append(clip.get_frame_async(next_index))
            next_index += 1
        try:
            with pending.popleft().result(timeout=max(0, deadline - time.perf_counter())):
                pass
        except TimeoutError:
            break
        finished += 1
        if finished == warmup:
            start = time.perf_counter()
    end = time.perf_counter()
    return {"seconds": end - begin, "frames": finished, "timed_out": finished < clip.num_frames,
            "steady_fps": (finished - warmup) / (end - start) if start and end > start else None}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("ffmpeg", type=Path)
    parser.add_argument("plugin", type=Path)
    parser.add_argument("model", type=Path)
    parser.add_argument("input", type=Path)
    parser.add_argument("width", type=int)
    parser.add_argument("height", type=int)
    parser.add_argument("frames", type=int)
    parser.add_argument("--requests", type=int, default=2)
    parser.add_argument("--warmup", type=int, default=8)
    parser.add_argument("--seconds", type=float, default=45)
    parser.add_argument("--pipe", action="store_true")
    options = parser.parse_args()
    core = vs.core
    core.max_cache_size = 512
    core.std.LoadPlugin(path=str(options.plugin.resolve()))
    width, height = options.width, options.height
    template = core.std.BlankClip(width=width, height=height, format=vs.YUV420P8,
                                  length=options.frames, fpsnum=24000, fpsden=1001)
    source_args = ["-analyzeduration", "0", "-probesize", "32768", "-f", "h264"] if options.pipe else []
    input_name = "pipe:0" if options.pipe else str(options.input.resolve())
    args = [str(options.ffmpeg.resolve()), "-v", "error", "-nostdin", *source_args, "-i", input_name,
            "-frames:v", str(options.frames), "-pix_fmt", "yuv420p", "-f", "rawvideo", "-"]
    with subprocess.Popen(args, stdout=subprocess.PIPE, creationflags=subprocess.CREATE_NO_WINDOW) as decoder:
        try:
            source = read_frames(decoder.stdout, template, width, height, options.requests + 4)
            rgb = source.resize.Bicubic(format=vs.RGBS, matrix_in_s="709")
            rife = core.rife.RIFE(rgb, model=65, model_path=str(options.model.resolve()),
                                  fps_num=60, fps_den=1, gpu_id=0, gpu_thread=options.requests, uhd=width >= 3840)
            if options.pipe:
                yuv = rife.resize.Bicubic(format=vs.YUV420P8, matrix_s="709")
                yuv.output(sys.stdout.buffer, prefetch=options.requests, backlog=options.requests)
                return
            result = measure(rife, options.requests, warmup=options.warmup, limit=options.seconds)
            print(json.dumps({"backend": "RIFE 4.22 Lite / ncnn Vulkan", "width": width, "height": height,
                              "requests": options.requests, **result}), flush=True)
        finally:
            if decoder.poll() is None:
                decoder.terminate()


if __name__ == "__main__":
    main()
