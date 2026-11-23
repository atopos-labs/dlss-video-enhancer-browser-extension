// Decode an independent LZ4 block into its known, bounded NV12 frame size.
function decodeLz4(buffer, size) {
  const input = new Uint8Array(buffer);
  const output = new Uint8Array(size);
  let src = 0;
  let dst = 0;

  function extendedLength(length) {
    if (length !== 15) return length;
    let byte;
    do {
      if (src === input.length) throw new Error("Truncated LZ4 length");
      byte = input[src++];
      length += byte;
    } while (byte === 255);
    return length;
  }

  while (src < input.length) {
    const token = input[src++];
    const literals = extendedLength(token >>> 4);
    if (literals > input.length - src || literals > size - dst) throw new Error("Invalid LZ4 literal run");
    if (literals >= 16) {
      output.set(input.subarray(src, src + literals), dst);
      src += literals;
      dst += literals;
    } else {
      for (let i = 0; i < literals; i++) output[dst++] = input[src++];
    }
    if (src === input.length) break;
    if (src + 2 > input.length) throw new Error("Truncated LZ4 offset");
    const offset = input[src] | (input[src + 1] << 8);
    src += 2;
    const length = extendedLength(token & 15) + 4;
    if (!offset || offset > dst || length > size - dst) throw new Error("Invalid LZ4 match");

    const end = dst + length;
    if (length < 24) {
      while (dst < end) {
        output[dst] = output[dst - offset];
        dst++;
      }
    } else if (offset === 1) {
      output.fill(output[dst - 1], dst, end);
      dst = end;
    } else {
      const start = dst - offset;
      while (dst < end) {
        const count = Math.min(dst - start, end - dst);
        output.copyWithin(dst, start, start + count);
        dst += count;
      }
    }
  }
  if (dst !== size) throw new Error("Incomplete LZ4 frame");
  return output.buffer;
}

if (typeof module !== "undefined") module.exports = { decodeLz4 };
