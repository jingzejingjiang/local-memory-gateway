"""Optional Unigram encoder for the embedding worker's encode_batch API."""
import os
from memory_vocab import _LENGTHS, Packed, digest
import base64
import hashlib
import json
import re
from array import array
from collections import namedtuple
from pathlib import Path

_Encoding = namedtuple("_Encoding", "ids attention_mask type_ids")
_SPECIALS = re.compile(r"(<s>|<pad>|</s>|<unk>|<mask>)")


class CompactTokenizer:
    """Only for unpaired embedding inputs. Other models use the stock tokenizer."""

    @classmethod
    def from_file(cls, filename):
        from tokenizers import Tokenizer
        try:
            mapped = os.environ.get('MEMORY_VOCAB_DIR') or os.environ.get('MEMORY_MAPPED_DIR')
            if mapped and (limit := _LENGTHS.get(digest(filename))):
                try:
                    cache = Packed(Path(mapped)/'unigram.bin')
                    return cls(None, filename, cache, limit)
                except (OSError, ValueError):
                    pass
            buf = Path(filename).read_bytes()
            if hashlib.sha256(buf).hexdigest() in _LENGTHS:
                return cls(json.loads(buf), filename)
        except Exception:
            pass
        return Tokenizer.from_file(str(filename))

    def __init__(self, config, filename, cache=None, limit=None):
        from tokenizers import normalizers, pre_tokenizers
        self.filename = str(filename)
        self.normalizer = normalizers.Precompiled(
            cache.normalization if cache else base64.b64decode(config["normalizer"]["precompiled_charsmap"])
        )
        self.splitter = pre_tokenizers.Sequence([
            pre_tokenizers.WhitespaceSplit(),
            pre_tokenizers.Metaspace(replacement="▁", prepend_scheme="always", split=True),
        ])
        if cache:
            self.limit = limit - 2
            self.special = {'<s>': 0, '<pad>': 1, '</s>': 2, '<unk>': 3, '<mask>': 250001}
            self._segment = cache.segment
            self.packed = True
            return
        self.limit = config["truncation"]["max_length"] - 2
        self.special = {v["content"]: v["id"] for v in config["added_tokens"]}
        vocab = config["model"]["vocab"]
        self.ids = {word: i for i, (word, _) in enumerate(vocab)}
        self.scores = array("d", (score for _, score in vocab))
        self.unknown = min(self.scores) - 10.0
        self.width = {}
        for word in self.ids:
            k = word[0]
            self.width[k] = max(self.width.get(k, 0), len(word))

    def _segment(self, word):
        """Highest-scoring segmentation, breaking ties by earliest start."""
        n = len(word)
        if n == 1:
            return [self.ids.get(word, 3)]
        best = [0.0] + [float("-inf")] * n
        previous = [0] * (n + 1)
        pieces = [0] * (n + 1)
        for i, char in enumerate(word):
            stop = min(n, i + self.width.get(char, 1))
            for j in range(i + 1, stop + 1):
                token = self.ids.get(word[i:j])
                if token is None:
                    if j > i + 1:
                        continue
                    token, score = 3, self.unknown
                else:
                    score = self.scores[token]
                value = best[i] + score
                if value > best[j]:
                    best[j], previous[j], pieces[j] = value, i, token
        result = []
        while n:
            token = pieces[n]
            if not (token == 3 and result and result[-1] == 3):
                result.append(token)
            n = previous[n]
        return result[::-1]

    def _encode(self, text):
        ids = []
        for chunk in _SPECIALS.split(text):
            if len(ids) >= self.limit:
                break
            if chunk in self.special:
                ids.append(self.special[chunk])
                continue
            clean = self.normalizer.normalize_str(chunk)
            for word, _ in self.splitter.pre_tokenize_str(clean):
                ids.extend(self._segment(word))
                if len(ids) >= self.limit:
                    break
        return [0, *ids[:self.limit], 2]

    def encode_batch(self, texts):
        from tokenizers import Tokenizer
        try:
            rows = [self._encode(text) for text in texts]
            size = max(map(len, rows), default=0)
            return [
                _Encoding(row + [1] * (size - len(row)),
                          [1] * len(row) + [0] * (size - len(row)),
                          [0] * size)
                for row in rows
            ]
        except Exception:
            return Tokenizer.from_file(self.filename).encode_batch(texts)
