import numpy as np

from contour_core.solve import amounts_per_liquidity


def test_boundary_inventory_and_quote_value_geometry() -> None:
    lower, upper = 81.0, 121.0
    prices = np.array([64.0, lower, 100.0, upper, 144.0])
    base, quote = amounts_per_liquidity(prices, lower, upper)
    np.testing.assert_allclose(
        base, [1 / 9 - 1 / 11, 1 / 9 - 1 / 11, 0.1 - 1 / 11, 0, 0]
    )
    np.testing.assert_allclose(quote, [0, 0, 1, 2, 2])
    slopes = np.diff(prices * base + quote) / np.diff(prices)
    assert np.all(slopes >= 0)
    assert np.all(np.diff(slopes) <= 0)


def test_capacity_integrates_intersections_in_both_directions() -> None:
    from contour_core.solve import overlap, segments

    ranges = [(64, 100, 10), (81, 121, 20)]
    assert segments(ranges, 72, 130) == [
        (72, 81, 10),
        (81, 100, 30),
        (100, 121, 20),
        (121, 130, 0),
    ]
    np.testing.assert_allclose(overlap("quote", 81, 121, 64, 100), 1)
    np.testing.assert_allclose(overlap("base", 64, 100, 81, 121), 1 / 9 - 1 / 10)
    assert overlap("base", 64, 81, 81, 121) == 0


def test_infeasibility_diagnosis_reports_shortfalls_ceilings_and_achievable_move() -> (
    None
):
    from contour_core.api import (
        Basis,
        Candidate,
        Checkpoint,
        Interval,
        Study,
        Token,
        TradeDepth,
    )
    from contour_core.solve import optimize

    basis = Basis(
        spot=100.0,
        base=Token(raw="1000000000", decimals=8),
        quote=Token(raw="1000000000", decimals=6),
        domain=[60.0, 160.0],
        feePpm=3000,
        existing=[Interval(lower=60.0, upper=160.0, liquidity=200.0)],
    )
    candidates = [
        Candidate(ticks=[-3600, 0], lower=69.77, upper=100.0),
        Candidate(ticks=[-240, 0], lower=97.628688, upper=100.0),
        Candidate(ticks=[0, 240], lower=100.0, upper=102.428909),
        Candidate(ticks=[0, 2640], lower=100.0, upper=130.21),
    ]

    # 1. Reserve exceeds available quote balance
    over_reserve = optimize(
        basis,
        Study(reserve="1250", checkpoints=[], depth={"kind": "none"}),
        candidates,
    )
    f0 = over_reserve["failures"][3]
    assert isinstance(f0, dict)
    assert f0["category"] == "assets"
    assert abs(f0["diagnosis"]["shortfallQuote"] - 250.0) < 1e-6
    assert abs(f0["diagnosis"]["maxReserveQuote"] - 1000.0) < 1e-6

    # 2. Trade capacity feasible at 2 positions, infeasible at 1 position, and quantifiable achievable move
    tight_trade = optimize(
        basis,
        Study(
            reserve="400",
            checkpoints=[
                Checkpoint(
                    id="left", price=75.0, target="1720", pinned=False, tolerance="0"
                ),
                Checkpoint(
                    id="right", price=125.0, target="2160", pinned=False, tolerance="0"
                ),
            ],
            depth=TradeDepth(
                kind="trade",
                direction="both",
                baseInput="0.5",
                quoteInput="50",
                maxMove=1.0,
            ),
        ),
        candidates,
    )
    # 0 positions cannot meet 1% move -> needs minCeilingNeeded = 2
    f_zero = tight_trade["failures"][0]
    assert isinstance(f_zero, dict)
    assert f_zero["diagnosis"]["minCeilingNeeded"] == 2
    # 1 position cannot satisfy BOTH directions simultaneously -> achievable move & ceiling 2
    f_one = tight_trade["failures"][1]
    assert isinstance(f_one, dict)
    assert f_one["diagnosis"]["minCeilingNeeded"] == 2
    assert f_one["diagnosis"]["achievableMovePct"] > 1.0

    # 3. Over-constrained liquidity request gives reserve shortfall & achievable move
    impossible_depth = optimize(
        basis,
        Study(
            reserve="990",
            checkpoints=[],
            depth=TradeDepth(
                kind="trade",
                direction="base",
                baseInput="2",
                quoteInput="0",
                maxMove=0.5,
            ),
        ),
        candidates,
    )
    f_three = impossible_depth["failures"][3]
    assert isinstance(f_three, dict)
    assert f_three["category"] == "liquidity"
    assert f_three["diagnosis"]["shortfallQuote"] > 0
    assert f_three["diagnosis"]["achievableMovePct"] > 0.5
