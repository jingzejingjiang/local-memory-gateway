"""Pack a known Unigram vocabulary into a read-only, breadth-first trie."""
from array import array
import base64
from bisect import bisect_left
import hashlib
import json
import mmap
import os
from pathlib import Path
import struct
import sys

_LENGTHS = {
    'cad551d5600a84242d0973327029452a1e3672ba6313c2a3c3d69c4310e12719': 128,
    'c4e27443e5384f60b6b9a1f67702565e142b57985d3695575df83fbf6b241bd7': 512,
}
_EXPECTED = '77f93ff045b486024609ef947ce7db07c04997774f3ec980cf834e29dfa0635e'
_HEADER = struct.Struct('<4I')
_MISSING = 0xffffffff


def digest(path):
    with Path(path).open('rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()


def compile_vocab(source):
    from collections import deque
    raw = Path(source).read_bytes()
    if hashlib.sha256(raw).hexdigest() not in _LENGTHS or sys.byteorder != 'little':
        raise ValueError('Unknown tokenizer file or byte order')
    cfg = json.loads(raw)
    vocab = cfg['model']['vocab']
    scores = array('d', (s for w, s in vocab))
    chars = base64.b64decode(cfg['normalizer']['precompiled_charsmap'])
    entries = sorted((word, i) for i, (word, _) in enumerate(vocab))
    labels, tokens, offsets = array('I', [0]), array('I'), array('I')
    pending = deque([(0, len(entries), 0)])
    # Every edge and its destination share an index. Siblings are contiguous.
    while pending:
        start, end, depth = pending.popleft()
        offsets.append(len(labels))
        if len(entries[start][0]) == depth:
            tokens.append(entries[start][1])
            start += 1
        else:
            tokens.append(_MISSING)
        while start < end:
            letter = entries[start][0][depth]
            stop = start + 1
            while stop < end and entries[stop][0][depth] == letter:
                stop += 1
            labels.append(ord(letter))
            pending.append((start, stop, depth + 1))
            start = stop
    offsets.append(len(labels))
    assert len(tokens) == len(labels) and labels.itemsize == 4
    header = _HEADER.pack(1, len(scores), len(labels), len(chars))
    return b''.join((header, scores, labels, tokens, offsets, chars))


class Packed:
    def __init__(self, path):
        if sys.byteorder != 'little' or path.is_symlink() or path.stat().st_size > 10_000_000:
            raise ValueError('Unsupported cache')
        with path.open('rb') as f:
            data = mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ)
        if hashlib.sha256(data).hexdigest() != _EXPECTED:
            data.close()
            raise ValueError('Unexpected trie digest')
        version, size, n, norm = _HEADER.unpack_from(data)
        cursor = _HEADER.size
        def take(count, kind='I'):
            nonlocal cursor
            end = cursor + count * struct.calcsize('<' + kind)
            view = memoryview(data)[cursor:end].cast(kind)
            cursor = end
            return view
        self.scores = take(size, 'd')
        self.labels, self.tokens, self.offsets = take(n), take(n), take(n+1)
        self.normalization = data[cursor:cursor+norm]
        self.unknown = min(self.scores) - 10
        self.first = {self.labels[i]: i for i in range(1, self.offsets[1])}

    def segment(self, word):
        n = len(word)
        best = [0.0] + [float('-inf')] * n
        previous = [0] * (n+1)
        ids = [0] * (n+1)
        labels, tokens, offsets, scores = self.labels, self.tokens, self.offsets, self.scores
        chars = list(map(ord, word))
        for i, char in enumerate(chars):
            node = self.first.get(char, 0)
            j = i
            while True:
                j += 1
                token = tokens[node]
                if token != _MISSING or j == i + 1:
                    if token == _MISSING:
                        token, score = 3, self.unknown
                    else:
                        score = scores[token]
                    value = best[i] + score
                    if value > best[j]:
                        best[j], previous[j], ids[j] = value, i, token
                if j == n or not node:
                    break
                start, end = offsets[node], offsets[node+1]
                if start == end:
                    break
                letter = chars[j]
                node = bisect_left(labels, letter, start, end)
                if node == end or labels[node] != letter:
                    break
        result = []
        while n:
            token = ids[n]
            if token != 3 or not result or result[-1] != 3:
                result.append(token)
            n = previous[n]
        return result[::-1]


def main():
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true', help='verify an existing file')
    args = parser.parse_args()
    root = Path(os.environ.get('MEMORY_HOME') or os.environ.get('ZCODE_MEMORY_HOOK_ROOT')
                or Path(__file__).resolve().parent)
    source = (Path.home() / '.cache/mcp_memory/onnx_models'
              / 'paraphrase-multilingual-MiniLM-L12-v2/tokenizer.json')
    target = root / 'model-cache' / 'unigram.bin'
    if digest(source) not in _LENGTHS:
        raise ValueError('unsupported tokenizer')
    if not args.check and not target.exists():
        data = compile_vocab(source)
        if hashlib.sha256(data).hexdigest() != _EXPECTED:
            raise ValueError('unexpected compiled vocabulary')
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open('xb') as stream:
            stream.write(data)
    Packed(target)
    print('Verified unigram.bin. Enable compactTokenizer and restart the worker.')


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError) as exc:
        raise SystemExit('Vocabulary unavailable. Check the model and cache. Existing files are never replaced.') from None
