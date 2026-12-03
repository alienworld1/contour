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
