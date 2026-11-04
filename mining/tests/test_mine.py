"""How many candidates a round of mining asks for (docs/dataset-builder.md,
"Mining the shortfall")."""

from tuneloop_mining import mine


def test_the_first_round_oversamples_as_enterprise_did():
    assert mine.oversample(1, frozen=0, ended=0) == mine.OVERSAMPLE == 2.5


def test_a_later_round_oversamples_by_what_the_datasets_own_mining_yielded():
    assert mine.oversample(2, frozen=1, ended=5) == 5.0, "one in five froze"
    assert mine.oversample(2, frozen=3, ended=4) == 2.5, "never less than the first round's"
    assert mine.oversample(3, frozen=1, ended=50) == mine.MAX_OVERSAMPLE == 10.0, "nor more than ten"
    assert mine.oversample(2, frozen=0, ended=7) == 10.0, "nothing froze yet: as many as a round asks"
    assert mine.oversample(2, frozen=0, ended=0) == 2.5, "nothing to go on"
