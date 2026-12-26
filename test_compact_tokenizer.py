"""Offline parity checks against the installed, cached model tokenizer."""
import os
from unittest.mock import patch
import random
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from compact_tokenizer import CompactTokenizer
from tokenizers import Tokenizer


def fixtures():
    yield from (
        "", " \n\r\t ", "中文分词", "English 中文，é e\u0301", "ＡＢＣ１２３", "中文▁token",
        "👨‍👨‍👦‍👦🔭👨🏻", "한글 テスト สวัสดี", "أهلاً بالعالم", "㈱㍍", "v1.2.3/src\\file",
        "e<mask>x<unk><s> </s><pad>", "Ａ<mask>Ｂ", "🚀" * 1024, "ABC_中文 " * 900,
        "A" * 2000, "\u200b\u3000\u00a0x\u2002", "x\x00y", "x\n\n y", "éÍç💖И", "€₹₽￥",
    )
    rng = random.Random(421)
    chars = "".join(chr(i) for i in range(127)) + "中文检索✨é測試㈱Ａ한국어🩷😀"
    for _ in range(128):
        yield "".join(rng.choices(chars, k=rng.randrange(4, 90)))
        yield "".join(chr(rng.randrange(0x4E00, 0x9000)) for _ in range(36))
        yield "".join(chr(rng.randrange(0x20, 0xD7FF)) for _ in range(36))


class CompactEncoderTest(unittest.TestCase):
    def test_unknown_model_uses_upstream(self):
        from tokenizers.models import WordLevel

        with tempfile.TemporaryDirectory() as temp:
            path = str(Path(temp) / "tokenizer.json")
            Tokenizer(WordLevel({"[UNK]": 0}, unk_token="[UNK]")).save(path)
            self.assertIsInstance(CompactTokenizer.from_file(path), Tokenizer)

    def test_cached_model(self):
        path = (Path.home() / ".cache/mcp_memory/onnx_models"
                / "paraphrase-multilingual-MiniLM-L12-v2" / "tokenizer.json")
        if not path.is_file():
            self.skipTest("No cached model. Download the pinned model to check parity.")
        candidate = CompactTokenizer.from_file(str(path))
        if not isinstance(candidate, CompactTokenizer):
            self.skipTest("The cached tokenizer is not one of the two supported builds.")
        self.compare(candidate, path)
        del candidate
        from memory_vocab import compile_vocab
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, MEMORY_VOCAB_DIR=tmp):
            cache = Path(tmp)/'unigram.bin'
            data = compile_vocab(path)
            cache.write_bytes(data[:-1])
            fallback = CompactTokenizer.from_file(str(path))
            self.assertIsInstance(fallback, CompactTokenizer)
            self.assertFalse(getattr(fallback, 'packed', False))
            del fallback
            cache.write_bytes(data)
            candidate = CompactTokenizer.from_file(str(path))
            self.assertTrue(candidate.packed)
            self.compare(candidate, path)
            del candidate

    def compare(self, candidate, path):
        reference = Tokenizer.from_file(str(path))
        texts = list(fixtures())
        for start in range(0, len(texts), 16):
            batch = texts[start:start + 16]
            expected = reference.encode_batch(batch)
            actual = candidate.encode_batch(batch)
            self.assertEqual(len(actual), len(expected))
            for text, a, b in zip(batch, actual, expected):
                self.assertEqual(candidate._encode(text), reference.encode(text).ids)
                self.assertEqual(a.ids, b.ids)
                self.assertEqual(a.type_ids, b.type_ids)
                self.assertEqual(a.attention_mask, b.attention_mask)


if __name__ == "__main__":
    unittest.main(verbosity=2)
