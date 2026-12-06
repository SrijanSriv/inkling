import random

from fillers import FillerPicker
from policy import starts_with_stop, Phase, PauseHistory, Rules, TurnPolicy, hanging


def drive(policy, frames):
    """frames: (speech, prob, transcript) per 32 ms; returns the events."""
    out = []
    for speech, prob, text in frames:
        e = policy.frame(speech, 32, prob if policy.wants_check() else None, text)
        if e:
            out.append(e)
    return out


def test_confident_end_commits_after_min_silence():
    ev = drive(TurnPolicy(), [(True, None, "")] * 5 + [(False, 0.95, "book a table for four")] * 20)
    phases = [e.phase for e in ev]
    assert phases[:2] == [Phase.PAUSED, Phase.SOFT_END]
    hard = [e for e in ev if e.phase is Phase.HARD_END][0]
    assert 400 <= hard.silence_ms < 600


def test_hanging_word_waits_for_ceiling():
    ev = drive(TurnPolicy(Rules(ceiling_ms=1600)), [(True, None, "")] * 5 + [(False, 0.95, "a table for um")] * 60)
    hard = [e for e in ev if e.phase is Phase.HARD_END][0]
    assert hard.reason == "silence ceiling" and hard.silence_ms == 1600


def test_resuming_cancels_soft_end():
    frames = [(True, None, "")] * 5 + [(False, 0.6, "so")] * 8 + [(True, None, "")] * 3
    ev = drive(TurnPolicy(), frames)
    assert [e.phase for e in ev] == [Phase.PAUSED, Phase.SOFT_END, Phase.LISTENING]
    assert "cancelled" in ev[-1].reason


def test_silence_before_any_speech_is_ignored():
    assert drive(TurnPolicy(), [(False, 0.99, "")] * 100) == []


def test_hanging_words():
    assert hanging("I want to book a table for, um,") and hanging("mujhe kal jaana hai toh")
    assert not hanging("Add bananas to the list.") and not hanging(None)
    assert hanging("") and hanging("hm")  # the recognizer has not caught up, or heard "Hmm," as "hm"


def test_fillers_only_when_slow_and_never_twice_running():
    f = FillerPicker(p=1.0, rng=random.Random(1))
    assert f.pick(answer_ready_ms=100) is None
    first = f.pick(answer_ready_ms=900)
    assert first is not None
    assert f.pick(answer_ready_ms=900) is None  # not two turns running
    second = f.pick(answer_ready_ms=900)
    assert second is not None and second != first


def test_filler_rate_tracks_p():
    f = FillerPicker(p=0.4, rng=random.Random(7))
    used = sum(f.pick(answer_ready_ms=1000) is not None for _ in range(2000))
    assert 500 < used < 800  # p=0.4 minus the "not twice running" rule


def test_complete_endings_close_the_sentence():
    from policy import hanging
    for done in ["Thank you", "okay, thanks", "Excuse me", "see you", "I love you", "can you help me", "tell me", "I'll come with you", "this is for you", "say it to me"]:
        assert not hanging(done), done
    for open_ in ["can you tell me about", "tell me about", "I was talking to you about", "thank you for"]:
        assert hanging(open_), open_


def test_weak_hanging_word_yields_to_a_confident_smart_turn():
    # 20:41 and earlier calls: "how about you", "example of that", "can think of" waited 1.6 s with Smart Turn at 0.95+.
    ev = drive(TurnPolicy(Rules(ceiling_ms=1600)), [(True, None, "")] * 5 + [(False, 0.95, "how about you")] * 60)
    hard = [e for e in ev if e.phase is Phase.HARD_END][0]
    assert hard.reason.startswith("smart turn") and 600 <= hard.silence_ms < 800
    unsure = drive(TurnPolicy(Rules(ceiling_ms=1600)), [(True, None, "")] * 5 + [(False, 0.8, "how about you")] * 60)
    assert [e for e in unsure if e.phase is Phase.HARD_END][0].reason == "silence ceiling"
    strong = drive(TurnPolicy(Rules(ceiling_ms=1600)), [(True, None, "")] * 5 + [(False, 0.99, "a table for")] * 60)
    assert [e for e in strong if e.phase is Phase.HARD_END][0].reason == "silence ceiling"


def test_stop_words_start_a_barge_in():
    for t in ["no", "No.", "wait, actually", "Hold on", "stop it", "one sec"]:
        assert starts_with_stop(t), t
    for t in ["know what", "not now", "I said no", "", "one", "hold"]:
        assert not starts_with_stop(t), t


def test_an_early_sure_score_still_ends_the_turn_when_later_checks_dip():
    # Real calls: 0.99 at the first check (~200 ms), below 0.85 by the next, and the turn waited the whole ceiling.
    frames = [(True, None, "")] * 5 + [(False, 0.99, "what is the capital of spain")] * 8 + [(False, 0.5, "what is the capital of spain")] * 60
    hard = [e for e in drive(TurnPolicy(), frames) if e.phase is Phase.HARD_END][0]
    assert hard.reason.startswith("smart turn 0.99") and 400 <= hard.silence_ms < 600


def test_ceiling_shrinks_with_smart_turn_confidence_on_a_finished_sentence():
    ev = drive(TurnPolicy(), [(True, None, "")] * 5 + [(False, 0.6, "tell me about madrid")] * 60)
    hard = [e for e in ev if e.phase is Phase.HARD_END][0]
    assert hard.reason == "silence ceiling 1180 ms" and 1180 <= hard.silence_ms < 1212


def test_unsure_smart_turn_keeps_most_of_the_ceiling():
    ev = drive(TurnPolicy(), [(True, None, "")] * 5 + [(False, 0.05, "tell me about madrid")] * 60)
    hard = [e for e in ev if e.phase is Phase.HARD_END][0]
    assert hard.reason == "silence ceiling 1565 ms"


def test_a_person_who_pauses_long_keeps_a_longer_floor():
    h = PauseHistory()
    for _ in range(10):
        h.resumed(1200)
    assert h.floor(Rules()) == 1400
    ev = drive(TurnPolicy(floor_ms=h.floor(Rules())), [(True, None, "")] * 5 + [(False, 0.6, "tell me about madrid")] * 60)
    hard = [e for e in ev if e.phase is Phase.HARD_END][0]
    assert 1400 <= hard.silence_ms < 1432


def test_few_pauses_keep_the_default_floor_and_short_ones_are_ignored():
    h = PauseHistory()
    for ms in (2000,) * 7 + (100,) * 20:
        h.resumed(ms)
    assert h.floor(Rules()) == 900


def test_resuming_reports_how_long_the_pause_was():
    ev = drive(TurnPolicy(), [(True, None, "")] * 5 + [(False, 0.1, "so")] * 15 + [(True, None, "")])
    assert ev[-1].phase is Phase.LISTENING and ev[-1].silence_ms == 15 * 32
