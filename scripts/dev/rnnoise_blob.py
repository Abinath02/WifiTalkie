"""Builds the RNNoise weights blob the engine ships (ADR-047).

RNNoise v0.2 keeps its trained model in a generated C file (src/rnnoise_data.c from
rnnoise_data-<model_version>.tar.gz on media.xiph.org, about 29 MB of source). The engine does
not compile that file: it builds RNNoise with USE_WEIGHTS_FILE and loads this blob at runtime
with rnnoise_model_from_buffer(). The blob uses the same record format as RNNoise's own
write_weights.c (64-byte "DNNw" header + data padded to 64 bytes).

The float copies of int8 weights (the DISABLE_DEBUG_FLOAT blocks) are left out; RNNoise only
uses them when no int8 weights exist.

Usage: python -I rnnoise_blob.py <rnnoise_data.c> <out.bin>
"""

import re
import struct
import sys

ARRAY_RE = re.compile(r"^static const (float|opus_int8|int) (\w+)\[(\d+)\] = \{$")
TYPES = {"float": (0, "f"), "int": (1, "i"), "opus_int8": (3, "b")}
BLOCK = 64


def parse(path):
    arrays = []
    debug_depth = 0
    current = None
    values = []
    with open(path, encoding="ascii") as f:
        for raw in f:
            line = raw.strip()
            if current is None:
                if line == "#ifndef DISABLE_DEBUG_FLOAT":
                    debug_depth += 1
                    continue
                if line.startswith("#endif /*DISABLE_DEBUG_FLOAT*/"):
                    debug_depth -= 1
                    continue
                m = ARRAY_RE.match(line)
                if m:
                    current = (m.group(1), m.group(2), int(m.group(3)), debug_depth > 0)
                    values = []
                continue
            if line == "};":
                ctype, name, count, debug = current
                if len(values) != count:
                    raise ValueError(f"{name}: expected {count} values, got {len(values)}")
                if not debug:
                    arrays.append((ctype, name, values))
                current = None
                continue
            for tok in line.split(","):
                tok = tok.strip()
                if tok:
                    values.append(float(tok) if ctype_of(current) == "float" else int(tok))
    if current is not None or debug_depth != 0:
        raise ValueError("unterminated array or #ifndef block")
    return arrays


def ctype_of(current):
    return current[0]


def write_blob(arrays, out_path):
    with open(out_path, "wb") as out:
        for ctype, name, values in arrays:
            type_id, fmt = TYPES[ctype]
            data = struct.pack("<%d%s" % (len(values), fmt), *values)
            size = len(data)
            block_size = (size + BLOCK - 1) // BLOCK * BLOCK
            name_bytes = name.encode("ascii")
            if len(name_bytes) >= 43:
                raise ValueError(f"name too long: {name}")
            head = b"DNNw" + struct.pack("<iiii", 0, type_id, size, block_size)
            head += name_bytes + b"\0" * (44 - len(name_bytes))
            assert len(head) == BLOCK
            out.write(head)
            out.write(data)
            out.write(b"\0" * (block_size - size))


def main():
    if len(sys.argv) != 3:
        print(__doc__)
        sys.exit(2)
    arrays = parse(sys.argv[1])
    write_blob(arrays, sys.argv[2])
    total = sum(len(v) for _, _, v in arrays)
    print(f"{len(arrays)} arrays, {total} values -> {sys.argv[2]}")
    for ctype, name, values in arrays:
        print(f"  {name} {ctype}[{len(values)}]")


if __name__ == "__main__":
    main()
