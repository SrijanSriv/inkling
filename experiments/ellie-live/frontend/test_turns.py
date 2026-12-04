import numpy as np
from exp_turns import FRAME, activity


def frames(*levels):
    return np.concatenate([np.full(FRAME, lvl, np.float32) for lvl in levels])


def test_short_blips_do_not_count_as_speech():
    assert not activity(frames(*[0] * 3, *[0.1] * 3, *[0] * 6)).any()


def test_speech_switches_on_with_its_first_frames_and_off_after_silence():
    act = activity(frames(*[0] * 2, *[0.1] * 8, *[0] * 6))
    assert act.tolist() == [False] * 2 + [True] * 8 + [False] * 6


def test_a_short_gap_inside_speech_stays_speech():
    act = activity(frames(*[0.1] * 6, 0, 0, *[0.1] * 6))
    assert act.all()
