"""tools/cohere_stt.py 의 자르기·문장 나누기 검증 (모델 없이 numpy 만 쓴다).

  .venv-cohere/bin/python test/cohere_stt_test.py
"""
import pathlib
import sys
import unittest

sys.dont_write_bytecode = True
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "tools"))

import numpy as np
from cohere_stt import RATE, STREAM_MAX, Segmenter, quietest_cut, split_sentences

rng = np.random.default_rng(0)


def speech(sec, amp=0.1):
    return (rng.normal(0, amp, int(sec * RATE))).astype(np.float32)


def cut_all(audio, chunk=1600):
    seg, out = Segmenter(), []
    for i in range(0, len(audio), chunk):
        out += seg.push(audio[i : i + chunk])
    return out + list(seg.flush())


class SegmenterTest(unittest.TestCase):
    def assertLossless(self, audio, pieces):
        """잘린 조각을 이으면 원본과 같고, 위치가 빈틈없이 이어진다."""
        np.testing.assert_array_equal(np.concatenate([p for _, p in pieces]), audio)
        pos = 0
        for start, piece in pieces:
            self.assertEqual(start, pos)
            pos += len(piece)

    def test_cuts_in_the_pause(self):
        audio = np.concatenate([speech(3), speech(1, 0.001), speech(3)])
        pieces = cut_all(audio)
        self.assertLossless(audio, pieces)
        self.assertEqual(len(pieces), 2)
        self.assertTrue(3 * RATE < pieces[1][0] < 4 * RATE)

    def test_never_exceeds_max_without_pause(self):
        audio = speech(47)
        pieces = cut_all(audio)
        self.assertLossless(audio, pieces)
        self.assertLessEqual(max(len(p) for _, p in pieces), STREAM_MAX)

    def test_same_result_for_any_chunk_size(self):
        audio = np.concatenate([speech(3), speech(1, 0.001), speech(12), speech(1, 0.001), speech(2.03)])
        starts = [s for s, _ in cut_all(audio)]
        for chunk in (777, 16000, len(audio)):
            pieces = cut_all(audio, chunk)
            self.assertLossless(audio, pieces)
            self.assertEqual([s for s, _ in pieces], starts)

    def test_quiet_voice_is_kept(self):
        audio = speech(5, 0.0005)   # 먼 마이크
        self.assertLossless(audio, cut_all(audio))

    def test_digital_silence(self):
        audio = np.zeros(25 * RATE, np.float32)
        self.assertLossless(audio, cut_all(audio))

    def test_quietest_cut(self):
        audio = speech(10)
        audio[8 * RATE : 8 * RATE + 1600] = 0
        self.assertEqual(quietest_cut(audio, 4 * RATE), 8 * RATE + 800)


class SentenceTest(unittest.TestCase):
    def words(self, *items):
        return [{"text": t, "start": a, "end": b} for t, a, b in items]

    def test_splits_on_punctuation_not_decimals(self):
        w = self.words(("전환율은", 0, 1), ("2.3%입니다.", 1, 2), ("다음", 2.1, 2.5), ("안건은요?", 2.5, 3))
        self.assertEqual(
            split_sentences("전환율은 2.3%입니다. 다음 안건은요?", w, 3),
            [(0, 2, "전환율은 2.3%입니다."), (2.1, 3, "다음 안건은요?")],
        )

    def test_splits_on_long_gap(self):
        w = self.words(("그래서", 0, 1), ("음", 4, 5))
        self.assertEqual([s[2] for s in split_sentences("그래서 음", w, 5)], ["그래서", "음"])

    def test_missing_words_never_drop_text(self):
        text = "첫 문장입니다. 둘째 문장입니다."
        for words in ([], self.words(("첫", 0, 1))):
            out = split_sentences(text, words, 10)
            self.assertEqual(" ".join(s[2] for s in out), text)
            self.assertTrue(all(0 <= a <= b <= 10 for a, b, _ in out))

    def test_empty(self):
        self.assertEqual(split_sentences("  ", [], 3), [])


if __name__ == "__main__":
    unittest.main()
