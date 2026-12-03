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
