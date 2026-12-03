from typing import TYPE_CHECKING

import numpy as np
from numpy.typing import NDArray
from scipy.optimize import linprog

if TYPE_CHECKING:
    from .api import Basis, Study

# Fixed-fixture tolerances in human token units, used only for numerical checks.
QUOTE_TOLERANCE = 1e-6
BASE_TOLERANCE = 1e-8


def amounts_per_liquidity(
    prices: NDArray[np.float64], lower: float, upper: float
) -> tuple[NDArray[np.float64], NDArray[np.float64]]:
    sqrt_prices = np.sqrt(np.clip(prices, lower, upper))
    return 1 / sqrt_prices - 1 / np.sqrt(upper), sqrt_prices - np.sqrt(lower)


def evaluate(basis: "Basis", request: "Study") -> dict[str, object]:
    base, quote = float(basis.base.amount), float(basis.quote.amount)
    spot, reserve = float(basis.spotPrice), float(request.reserve)
    lower, upper = (
        1.0001**tick * 10 ** (basis.base.decimals - basis.quote.decimals)
        for tick in basis.ticks
    )

    if reserve > quote:
        return {
            "status": "infeasible",
            "reason": f"Only {quote:,.2f} QUOTE is available. Lower the reserve minimum.",
        }

    unit_base, unit_quote = amounts_per_liquidity(np.array([spot]), lower, upper)
    base_at_spot, quote_at_spot = float(unit_base[0]), float(unit_quote[0])
    max_liquidity = min(
        base / base_at_spot if base_at_spot > 0 else np.inf,
        (quote - reserve) / quote_at_spot if quote_at_spot > 0 else np.inf,
    )
    starting_value = spot * base + quote
    scale = max(starting_value, 1.0)

    prices = np.array(basis.checkpointPrices)
    targets = np.array([float(checkpoint.target) for checkpoint in request.checkpoints])
    exact = np.array([checkpoint.exact for checkpoint in request.checkpoints])

    def value_delta(prices: NDArray[np.float64]) -> NDArray[np.float64]:
        range_base, range_quote = amounts_per_liquidity(prices, lower, upper)
        return prices * (range_base - base_at_spot) + range_quote - quote_at_spot

    hold = prices * base + quote
    change = value_delta(prices) * max_liquidity
    for price, hard, target, ceiling, floor in zip(
        prices, exact, targets, hold, hold + change, strict=True
    ):
        if hard and target > ceiling + QUOTE_TOLERANCE:
            return {
                "status": "infeasible",
                "reason": f"At {price:g}, the hold line caps payoff at {ceiling:,.2f} QUOTE. Lower the exact target.",
            }
        if hard and target < floor - QUOTE_TOLERANCE:
            return {
                "status": "infeasible",
                "reason": f"At {price:g}, this range reaches a minimum of {floor:,.2f} QUOTE with the current reserve. Raise the exact target or lower the reserve.",
            }

    # Solve for a fraction of available liquidity and the worst normalized checkpoint error.
    # With both off-anchor slopes strictly negative, a nonzero capacity gives a unique minimax
    # fraction. At zero capacity every fraction describes the same hold portfolio.
    coefficient = change / scale
    target_delta = (targets - hold) / scale
    result = linprog(
        c=[0, 1],
        A_ub=np.column_stack(
            (np.r_[coefficient, -coefficient], -np.ones(2 * len(prices)))
        ),
        b_ub=np.r_[target_delta, -target_delta],
        A_eq=np.column_stack((coefficient[exact], np.zeros(exact.sum())))
        if exact.any()
        else None,
        b_eq=target_delta[exact] if exact.any() else None,
        bounds=[(0, 1), (0, None)],
        method="highs",
        options={
            "primal_feasibility_tolerance": 1e-10,
            "dual_feasibility_tolerance": 1e-10,
            "time_limit": 1.0,
        },
    )
    if result.status == 2:
        return {
            "status": "infeasible",
            "reason": "The exact checkpoints require different liquidity amounts. Clear an exact target or change its value.",
        }

    unavailable = {
        "status": "unavailable",
        "reason": "The compiler could not verify this result. Try compiling again.",
    }
    if not result.success or not np.isfinite(result.x).all():
        return unavailable

    liquidity = float(np.clip(result.x[0], 0, 1) * max_liquidity)
    base_committed = liquidity * base_at_spot
    quote_committed = liquidity * quote_at_spot
    free_base, free_quote = base - base_committed, quote - quote_committed
    compiled = hold + value_delta(prices) * liquidity
    errors = compiled - targets
    if (
        free_base < -BASE_TOLERANCE
        or free_quote < reserve - QUOTE_TOLERANCE
        or np.any(np.abs(errors[exact]) > QUOTE_TOLERANCE)
    ):
        return unavailable

    range_samples = [
        price for price in (lower, upper) if basis.domain[0] < price < basis.domain[1]
    ]
    samples = np.unique(
        np.r_[np.linspace(*basis.domain, num=81), range_samples, spot, prices]
    )
    hold_samples = samples * base + quote
    compiled_samples = hold_samples + value_delta(samples) * liquidity
    return {
        "status": "compiled",
        "startingValue": starting_value,
        "maxError": float(np.max(np.abs(errors))),
        "freeBase": max(0, free_base),
        "freeQuote": max(0, free_quote),
        "position": {
            "lowerPrice": lower,
            "upperPrice": upper,
            "liquidity": liquidity,
            "baseCommitted": base_committed,
            "quoteCommitted": quote_committed,
        }
        if liquidity > 0
        else None,
        "checkpoints": [
            {"price": price, "target": target, "compiled": payoff, "difference": error}
            for price, target, payoff, error in zip(
                prices, targets, compiled, errors, strict=True
            )
        ],
        "curve": [
            {"price": price, "hold": reference, "compiled": payoff}
            for price, reference, payoff in zip(
                samples, hold_samples, compiled_samples, strict=True
            )
        ],
    }
