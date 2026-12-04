from itertools import combinations
from os import environ
from time import monotonic
from typing import TYPE_CHECKING

import numpy as np
from numpy.typing import NDArray
from scipy.optimize import linprog

if TYPE_CHECKING:
    from .api import Basis, Candidate, EvaluationInput, Preference, Study

TOL = 1e-10
CEILINGS = range(4)
SOLVE_SECONDS = float(environ.get("CONTOUR_SOLVE_SECONDS", "2.5"))
if not 2.5 <= SOLVE_SECONDS <= 8:
    raise ValueError("CONTOUR_SOLVE_SECONDS must be between 2.5 and 8")


def warm_solver() -> None:
    if SOLVE_SECONDS > 2.5:
        # Keep HiGHS's first-use initialization out of a hosted user's solve budget.
        result = linprog([1.0], A_ub=[[-1.0]], b_ub=[-1.0], method="highs")
        if not result.success:
            raise RuntimeError("The compiler failed its startup solve")


def amounts_per_liquidity(
    prices: NDArray[np.float64], lower: float, upper: float
) -> tuple[NDArray[np.float64], NDArray[np.float64]]:
    root = np.sqrt(np.clip(prices, lower, upper))
    return 1 / root - 1 / np.sqrt(upper), root - np.sqrt(lower)


def failure(
    category: str,
    reason: str,
    diagnosis: dict[str, float | int] | None = None,
) -> dict[str, object]:
    status = (
        "unavailable"
        if category in {"unsupported", "timeout", "solver"}
        else "infeasible"
    )
    payload: dict[str, object] = dict(status=status, category=category, reason=reason)
    if diagnosis:
        payload["diagnosis"] = diagnosis
    return payload


def overlap(direction: str, lo: float, hi: float, lower: float, upper: float) -> float:
    lo, hi = max(lo, lower), min(hi, upper)
    if hi <= lo:
        return 0.0
    # Rationalize the square-root difference for narrow intervals.
    a, b = np.sqrt(lo), np.sqrt(hi)
    difference = (hi - lo) / (a + b)
    return float(difference if direction == "quote" else difference / (a * b))


def segments(
    intervals: list[tuple[float, float, float]], lo: float, hi: float
) -> list[tuple[float, float, float]]:
    edges = sorted(
        {lo, hi} | {p for a, b, _ in intervals for p in (a, b) if lo < p < hi}
    )
    return [
        (a, b, sum(liq for lower, upper, liq in intervals if lower <= a < upper))
        for a, b in zip(edges, edges[1:])
    ]


def inventory_segments(
    intervals: list[tuple[float, float, float]], lo: float, hi: float
) -> list[dict]:
    # Between tick boundaries, the LP token balances have a constant offset
    # plus active liquidity times sqrt(price) or its reciprocal.
    result = []
    for lower, upper, liquidity in segments(intervals, lo, hi):
        base_offset = quote_offset = 0.0
        active = 0
        for a, b, liq in intervals:
            root_a, root_b = np.sqrt(a), np.sqrt(b)
            if lower < a:
                base_offset += liq * (1 / root_a - 1 / root_b)
            elif lower < b:
                base_offset -= liq / root_b
                quote_offset -= liq * root_a
                active += 1
            else:
                quote_offset += liq * (root_b - root_a)
        result.append(
            dict(
                lower=lower,
                upper=upper,
                liquidity=liquidity,
                baseOffset=base_offset,
                quoteOffset=quote_offset,
                active=active,
            )
        )
    return result


class Model:
    def __init__(self, basis: "Basis", study: "Study", candidates: list["Candidate"]):
        self.basis = basis
        self.study = study
        self.candidates = candidates
        self.base = int(basis.base.raw) / 10**basis.base.decimals
        self.quote = int(basis.quote.raw) / 10**basis.quote.decimals
        self.spot = basis.spot
        self.reserve = float(study.reserve)
        self.prices = np.array(
            [point.price for point in study.checkpoints], dtype=float
        )
        self.targets = np.array([float(point.target) for point in study.checkpoints])
        self.tolerance = np.array(
            [
                float(point.tolerance) if point.pinned else np.inf
                for point in study.checkpoints
            ]
        )
        self.scale = max(self.spot * self.base + self.quote, 1e-6)
        self.liq_scale = self.scale / np.sqrt(self.spot)
        self.hold = self.prices * self.base + self.quote
        self.x, self.y = self.amounts(np.array([self.spot]))
        x, y = self.amounts(self.prices)
        self.change = self.prices[:, None] * (x - self.x) + y - self.y
        self.existing = [(r.lower, r.upper, r.liquidity) for r in basis.existing or []]
        self.rows: list[tuple[list[float], float]] = []
        self.trades: list[tuple[str, float, float, float, float]] = []
        self.band: tuple[float, float] | None = None

    def amounts(self, prices: NDArray[np.float64]) -> tuple[NDArray, NDArray]:
        x, y = (np.empty((len(prices), len(self.candidates))) for _ in range(2))
        for i, candidate in enumerate(self.candidates):
            x[:, i], y[:, i] = amounts_per_liquidity(
                prices, candidate.lower, candidate.upper
            )
        return x, y

    def constraints(self) -> dict[str, object] | None:
        if self.reserve > self.quote:
            shortfall = self.reserve - self.quote
            return failure(
                "assets",
                f"Reserve exceeds the available quote balance by {shortfall:.10g}. Lower the reserve.",
                {
                    "shortfallQuote": float(shortfall),
                    "maxReserveQuote": float(self.quote),
                },
            )
        depth = self.study.depth
        if depth.kind == "none":
            return None
        floor, ceiling = self.basis.domain
        if depth.kind == "band":
            if not floor <= depth.lower < depth.upper <= ceiling:
                return failure(
                    "unsupported", "The liquidity band extends beyond the study domain."
                )
            self.band = depth.lower, depth.upper
            edges = {depth.lower, depth.upper}
            edges.update(
                edge
                for r in self.candidates
                for edge in (r.lower, r.upper)
                if depth.lower < edge < depth.upper
            )
            edges.update(
                edge
                for a, b, _ in self.existing
                for edge in (a, b)
                if depth.lower < edge < depth.upper
            )
            for start in sorted(edges)[:-1]:
                self.rows.append(
                    (
                        [float(r.lower <= start < r.upper) for r in self.candidates],
                        depth.minimum,
                    )
                )
            return None
        if self.basis.existing is None or self.basis.feePpm is None:
            return failure(
                "unsupported",
                "Trade capacity needs complete tick coverage and supported fixed fees.",
            )
        step = depth.maxMove / 100
        directions = (
            ("base", "quote") if depth.direction == "both" else (depth.direction,)
        )
        for direction in directions:
            bound = self.spot * (1 - step if direction == "base" else 1 + step)
            lo, hi = min(bound, self.spot), max(bound, self.spot)
            if not floor <= lo < hi <= ceiling or not self.covered(lo, hi):
                return failure(
                    "unsupported",
                    "The terminal price bound extends beyond verified tick coverage.",
                )
            gross = float(depth.baseInput if direction == "base" else depth.quoteInput)
            net = gross * (1 - self.basis.feePpm / 1_000_000)
            existing = sum(
                liq * overlap(direction, lo, hi, a, b) for a, b, liq in self.existing
            )
            coefficients = [
                overlap(direction, lo, hi, r.lower, r.upper) for r in self.candidates
            ]
            self.rows.append((coefficients, net - existing))
            self.trades.append((direction, gross, net, bound, existing))
        return None

    def covered(self, lo: float, hi: float) -> bool:
        cursor = lo
        for a, b, _ in self.existing:
            if a <= cursor < b:
                cursor = b
            if cursor >= hi:
                return True
        return False

    def hard_valid(self, errors: NDArray, liquidity: NDArray) -> bool:
        pin_noise = max(self.scale * 4e-14, 1e-12)
        if np.any(np.abs(errors) > self.tolerance + pin_noise):
            return False
        for row, needed in self.rows:
            actual = float(np.dot(row, liquidity))
            if actual < needed - max(abs(needed) * 4e-14, 1e-12):
                return False
        return True

    def _walk_trade(
        self,
        intervals: list[tuple[float, float, float]],
        direction: str,
        net: float,
        lo: float,
        hi: float,
    ) -> tuple[float, float] | None:
        up = direction == "quote"
        combined = segments(intervals, lo, hi)
        remaining, out = net, 0.0
        terminal = self.spot
        # A zero-liquidity interval does not prove a bounded executable path.
        # Refuse to produce a trade result if the input must cross such a gap.
        for a, b, liq in combined if up else reversed(combined):
            if liq <= 0:
                return None
            take = min(remaining, liq * overlap(direction, lo, hi, a, b))
            root = np.sqrt(a) + take / liq if up else 1 / (1 / np.sqrt(b) + take / liq)
            terminal = min(b, max(a, root**2))
            if up:
                out += liq * overlap("base", a, terminal, a, terminal)
            else:
                out += liq * overlap("quote", terminal, b, terminal, b)
            remaining -= take
            if remaining <= max(net * 4e-14, 1e-12):
                break
        if remaining > max(net * 4e-14, 1e-12):
            return None
        return float(terminal), float(out)

    def trade_metrics(
        self, intervals: list[tuple[float, float, float]]
    ) -> list[dict] | None:
        metrics = []
        floor, ceiling = self.basis.domain
        for direction, gross, net, bound, existing in self.trades:
            up = direction == "quote"
            lo, hi = sorted((self.spot, bound))
            walked = self._walk_trade(self.existing + intervals, direction, net, lo, hi)
            if walked is None:
                return None
            terminal, out = walked
            hold_lo, hold_hi = (self.spot, ceiling) if up else (floor, self.spot)
            hold_walked = (
                self._walk_trade(self.existing, direction, net, hold_lo, hold_hi)
                if self.covered(hold_lo, hold_hi)
                else None
            )
            hold_move = (
                abs(hold_walked[0] / self.spot - 1) * 100
                if hold_walked is not None
                else None
            )
            metrics.append(
                dict(
                    direction=direction,
                    input=gross,
                    fee=gross - net,
                    existingCapacity=existing,
                    proposedCapacity=sum(
                        liq * overlap(direction, lo, hi, a, b)
                        for a, b, liq in intervals
                    ),
                    terminal=terminal,
                    move=abs(terminal / self.spot - 1) * 100,
                    holdMove=hold_move,
                    averagePrice=(gross / out if up else out / gross)
                    if out > 0 and gross > 0
                    else None,
                )
            )
        return metrics


def optimize(
    basis: "Basis",
    study: "Study",
    candidates: list["Candidate"],
    preference: "Preference | None" = None,
) -> dict[str, object]:
    model = Model(basis, study, candidates)
    problem = model.constraints()
    if problem:
        return {"supports": [], "continuous": [None] * 4, "failures": [problem] * 4}

    count = len(candidates)
    value = model.change * (model.liq_scale / model.scale)
    delta = (model.targets - model.hold) / model.scale
    hard = np.isfinite(model.tolerance)
    ap, bp = np.r_[value, -value], np.r_[delta, -delta]
    assets = np.r_[model.x * model.spot, model.y] * (model.liq_scale / model.scale)
    asset_bounds = [
        model.base * model.spot / model.scale,
        (model.quote - model.reserve) / model.scale,
    ]
    depth_rows = []
    depth_bounds = []
    for row, needed in model.rows:
        row = np.array(row) * model.liq_scale
        scale = max(np.max(row, initial=0), abs(needed), 1e-12)
        depth_rows.append(-row / scale)
        depth_bounds.append(-needed / scale)
    fixed_rows = np.concatenate(
        (
            assets,
            value[hard],
            -value[hard],
            np.reshape(depth_rows, (len(depth_rows), count)),
        )
    )
    band = model.tolerance[hard] / model.scale
    fixed_bounds = np.r_[
        asset_bounds, delta[hard] + band, -delta[hard] + band, depth_bounds
    ]
    all_rows = np.c_[
        np.concatenate((ap, fixed_rows)),
        np.r_[-np.ones(len(ap)), np.zeros(len(fixed_rows))],
    ]
    all_bounds = np.r_[bp, fixed_bounds]
    capital = assets.sum(axis=0)
    secondary = capital
    depth_coefficients, existing_capacity = [], []
    if preference and preference.objective == "reserve":
        secondary = assets[1]
    elif preference:
        secondary = -np.array(
            [float(c.lower <= model.spot < c.upper) for c in candidates]
        )
        for direction, _, net, bound, _ in model.trades:
            # Optimize the weakest direction inside the required movement limit.
            # Rounded alternatives are ranked by actual terminal movement below.
            lo, hi = sorted((model.spot, (model.spot + bound) / 2))
            depth_coefficients.append(
                [
                    overlap(direction, lo, hi, r.lower, r.upper) * model.liq_scale / net
                    for r in candidates
                ]
            )
            existing_capacity.append(
                sum(
                    liq * overlap(direction, lo, hi, a, b)
                    for a, b, liq in model.existing
                )
                / net
            )
        if model.band:
            depth_coefficients = [row for row, _ in model.rows]
            existing_capacity = [0.0] * len(depth_coefficients)
    supports = []
    best: list[float | None] = [None] * 4
    failures = []
    deadline = monotonic() + SOLVE_SECONDS
    numerical = False

    for size in CEILINGS:
        for support in combinations(range(count), size):
            if not support:
                if not model.hard_valid(-delta * model.scale, np.zeros(count)):
                    continue
                values = np.array([])
            else:
                columns = [*support, count]
                matrix = all_rows[:, columns]
                if monotonic() >= deadline:
                    return {
                        "supports": [],
                        "continuous": [None] * 4,
                        "failures": [
                            failure(
                                "timeout",
                                "The compiler timed out while comparing ranges. Try again.",
                            )
                        ]
                        * 4,
                    }
                options = {
                    "primal_feasibility_tolerance": TOL,
                    "dual_feasibility_tolerance": TOL,
                    "time_limit": max(0.001, deadline - monotonic()),
                }
                result = linprog(
                    np.r_[np.zeros(size), 1],
                    A_ub=matrix,
                    b_ub=all_bounds,
                    bounds=(0, None),
                    method="highs",
                    options=options,
                )
                if result.status == 2:
                    continue
                if not result.success or not np.isfinite(result.x).all():
                    numerical = True
                    continue
                # Explicit payoff latitude permits a different soft objective.
                # The same hard rows apply to both passes.
                if monotonic() >= deadline:
                    numerical = True
                    continue
                error_limit = float(max(0, result.fun))
                objective = capital
                fit = error_limit
                preference_applies = (
                    preference and fit <= preference.maxError / model.scale
                )
                if preference_applies and preference:
                    error_limit = preference.maxError / model.scale
                    objective = secondary
                if preference_applies and depth_coefficients:
                    depth_matrix = np.c_[
                        -np.array(depth_coefficients)[:, list(support)],
                        np.zeros(len(depth_coefficients)),
                        np.ones(len(depth_coefficients)),
                    ]
                    tied = linprog(
                        np.r_[np.zeros(size + 1), -1],
                        A_ub=np.r_[np.c_[matrix, np.zeros(len(matrix))], depth_matrix],
                        b_ub=np.r_[all_bounds, existing_capacity],
                        bounds=[(0, None)] * size + [(0, error_limit), (0, None)],
                        method="highs",
                        options=options,
                    )
                else:
                    tied = linprog(
                        np.r_[objective[list(support)], 0],
                        A_ub=matrix,
                        b_ub=all_bounds,
                        bounds=[(0, None)] * size + [(0, error_limit)],
                        method="highs",
                        options=options,
                    )
                values = np.maximum(0, (tied.x if tied.success else result.x)[:size])
            liquidity = values * model.liq_scale
            error = float(
                np.max(
                    np.abs(
                        model.change[:, list(support)] @ liquidity
                        + model.hold
                        - model.targets
                    ),
                    initial=0,
                )
            )
            supports.append(
                {"indices": support, "liquidities": liquidity.tolist(), "error": error}
            )
            if best[size] is None or error < best[size]:
                best[size] = error
        if size and best[size - 1] is not None:
            best[size] = (
                best[size - 1]
                if best[size] is None
                else min(best[size], best[size - 1])
            )
        if best[size] is not None:
            failures.append(None)
        elif model.rows:
            failures.append(
                failure(
                    "liquidity",
                    "The requested depth and active constraints exceed what these balances and ranges can provide. Reduce depth or change the ceiling.",
                )
            )
        else:
            failures.append(
                failure(
                    "resolution",
                    "The available ranges at this ceiling cannot meet the pinned tolerances. Change the ceiling or edit a pin.",
                )
            )
    if numerical:
        return {
            "supports": [],
            "continuous": [None] * 4,
            "failures": [
                failure(
                    "solver",
                    "The compiler could not verify every range support. Try again.",
                )
            ]
            * 4,
        }

    diag_deadline = min(deadline - 0.1, monotonic() + 1.0)
    for size in reversed(CEILINGS):
        if best[size] is not None:
            continue
        diag: dict[str, float | int] = {}
        higher = next((s for s in CEILINGS if s > size and best[s] is not None), None)
        if higher is not None:
            diag["minCeilingNeeded"] = higher
        if (
            size > 0
            and (model.rows or bool(np.any(hard)))
            and fixed_rows.shape[0] > 0
            and monotonic() < diag_deadline
        ):
            pin_start = 2
            pin_end = 2 + int(np.sum(hard)) * 2
            pin_rows = fixed_rows[pin_start:pin_end]
            pin_bounds = fixed_bounds[pin_start:pin_end]
            base_diag_rows = np.concatenate((assets, pin_rows))
            base_diag_bounds = np.r_[asset_bounds, pin_bounds]
            opts = {
                "primal_feasibility_tolerance": TOL,
                "dual_feasibility_tolerance": TOL,
                "time_limit": max(0.001, diag_deadline - monotonic()),
            }

            # 1) Quantify quote asset/reserve shortfall keeping depth + pins fixed.
            best_shortfall: float | None = None
            quote_slack_col = np.zeros(len(fixed_rows))
            quote_slack_col[1] = -1.0
            for support in combinations(range(count), size):
                if monotonic() >= diag_deadline:
                    break
                mat = np.c_[fixed_rows[:, list(support)], quote_slack_col]
                res = linprog(
                    np.r_[np.zeros(size), 1.0],
                    A_ub=mat,
                    b_ub=fixed_bounds,
                    bounds=(0, None),
                    method="highs",
                    options=opts,
                )
                if res.success and np.isfinite(res.x).all():
                    val = float(max(0.0, res.fun) * model.scale)
                    if best_shortfall is None or val < best_shortfall:
                        best_shortfall = val
            if best_shortfall is not None and best_shortfall > 1e-8:
                diag["shortfallQuote"] = round(best_shortfall, 8)
                if best_shortfall <= model.reserve + 1e-8:
                    diag["maxReserveQuote"] = max(
                        0.0, round(model.reserve - best_shortfall - 1e-6, 6)
                    )

            # 2) Quantify achievable liquidity band or terminal movement % within assets + pins.
            if model.band and monotonic() < diag_deadline:
                band_raw = np.array([row for row, _ in model.rows]) * model.liq_scale
                b_scale = max(float(np.max(band_raw, initial=1.0)), 1.0)
                band_norm = -band_raw / b_scale
                top = np.c_[base_diag_rows, np.zeros(len(base_diag_rows))]
                bot = np.c_[band_norm, np.ones(len(band_norm))]
                full_mat = np.r_[top, bot]
                full_b = np.r_[base_diag_bounds, np.zeros(len(band_norm))]
                best_liq: float | None = None
                for support in combinations(range(count), size):
                    if monotonic() >= diag_deadline:
                        break
                    cols = [*support, count]
                    res = linprog(
                        np.r_[np.zeros(size), -1.0],
                        A_ub=full_mat[:, cols],
                        b_ub=full_b,
                        bounds=(0, None),
                        method="highs",
                        options=opts,
                    )
                    if res.success and np.isfinite(res.x).all():
                        val = float(max(0.0, -res.fun) * b_scale)
                        if best_liq is None or val > best_liq:
                            best_liq = val
                if best_liq is not None:
                    diag["achievableBandLiquidity"] = round(best_liq, 6)

            elif model.trades and monotonic() < diag_deadline:
                floor_p, ceil_p = model.basis.domain
                current_step = model.study.depth.maxMove / 100.0  # type: ignore[union-attr]
                max_steps = [0.99]
                for d, _, _, _, _ in model.trades:
                    if d == "base":
                        max_steps.append(
                            max(current_step, (1 - floor_p / model.spot) * 0.999)
                        )
                    else:
                        max_steps.append(
                            max(current_step, (ceil_p / model.spot - 1) * 0.999)
                        )
                hi_step = min(max_steps)

                def _feasible_at(step_val: float) -> bool:
                    t_rows, t_bounds = [], []
                    for d, _, net, _, _ in model.trades:
                        bnd = model.spot * (
                            1 - step_val if d == "base" else 1 + step_val
                        )
                        lo_s, hi_s = min(bnd, model.spot), max(bnd, model.spot)
                        if not floor_p <= lo_s < hi_s <= ceil_p or not model.covered(
                            lo_s, hi_s
                        ):
                            return False
                        ex_cap = sum(
                            liq * overlap(d, lo_s, hi_s, a, b)
                            for a, b, liq in model.existing
                        )
                        needed_cap = net - ex_cap
                        coeffs = (
                            np.array(
                                [
                                    overlap(d, lo_s, hi_s, r.lower, r.upper)
                                    for r in model.candidates
                                ]
                            )
                            * model.liq_scale
                        )
                        sc = max(
                            float(np.max(coeffs, initial=0)), abs(needed_cap), 1e-12
                        )
                        t_rows.append(-coeffs / sc)
                        t_bounds.append(-needed_cap / sc)
                    comb_mat = np.concatenate(
                        (base_diag_rows, np.reshape(t_rows, (len(t_rows), count)))
                    )
                    comb_b = np.r_[base_diag_bounds, t_bounds]
                    zeros = np.zeros(size)
                    for support in combinations(range(count), size):
                        if monotonic() >= diag_deadline:
                            return False
                        res = linprog(
                            zeros,
                            A_ub=comb_mat[:, list(support)],
                            b_ub=comb_b,
                            bounds=(0, None),
                            method="highs",
                            options=opts,
                        )
                        if res.success:
                            return True
                    return False

                if hi_step > current_step and _feasible_at(hi_step):
                    lo_s, hi_s = current_step, hi_step
                    for _ in range(7):
                        if monotonic() >= diag_deadline:
                            break
                        mid_s = (lo_s + hi_s) / 2.0
                        if _feasible_at(mid_s):
                            hi_s = mid_s
                        else:
                            lo_s = mid_s
                    achievable_pct = min(99.99, round(hi_s * 100.0 + 0.005, 3))
                    diag["achievableMovePct"] = achievable_pct

        if diag:
            existing_failure = failures[size]
            if isinstance(existing_failure, dict):
                parts = [str(existing_failure["reason"])]
                if "maxReserveQuote" in diag:
                    parts.append(
                        f"Lower quote reserve to {diag['maxReserveQuote']:.6g} (shortfall {diag['shortfallQuote']:.6g})."
                    )
                elif "shortfallQuote" in diag:
                    parts.append(f"Needs +{diag['shortfallQuote']:.6g} quote tokens.")
                if "achievableMovePct" in diag:
                    parts.append(
                        f"Tightest feasible movement cap: {diag['achievableMovePct']:.4g}%."
                    )
                if "achievableBandLiquidity" in diag:
                    parts.append(
                        f"Max achievable band liquidity: {diag['achievableBandLiquidity']:.6g}."
                    )
                if "minCeilingNeeded" in diag:
                    parts.append(f"Feasible at {diag['minCeilingNeeded']} positions.")
                existing_failure["reason"] = " ".join(parts)
                existing_failure["diagnosis"] = diag

    return {"supports": supports, "continuous": best, "failures": failures}


def evaluate(payload: "EvaluationInput") -> list[object]:
    model = Model(payload.basis, payload.study, payload.candidates)
    problem = model.constraints()
    if problem:
        return [problem] * 4
    options = []
    for rounded in payload.rounded:
        ranges = rounded.positions
        candidate_index = {tuple(r.ticks): i for i, r in enumerate(model.candidates)}
        liquidity = np.zeros(len(model.candidates))
        for position in ranges:
            liquidity[candidate_index[tuple(position.ticks)]] = position.liquidity
        free_base = int(rounded.freeBaseRaw) / 10**model.basis.base.decimals
        free_quote = int(rounded.freeQuoteRaw) / 10**model.basis.quote.decimals
        if free_quote < model.reserve:
            continue
        lx, ly = model.amounts(model.prices)
        checkpoints = (
            model.prices * (free_base + lx @ liquidity) + free_quote + ly @ liquidity
        )
        errors = checkpoints - model.targets
        anchor = (
            model.spot * (free_base + (model.x @ liquidity)[0])
            + free_quote
            + (model.y @ liquidity)[0]
        )
        rounding_budget = sum(
            model.spot * 10**-model.basis.base.decimals
            + 10**-model.basis.quote.decimals
            for _ in ranges
        )
        if (
            abs(anchor - model.scale)
            > rounding_budget + max(model.scale * 4e-14, 1e-12)
            and model.spot * model.base + model.quote >= 1e-6
        ):
            continue
        if not model.hard_valid(errors, liquidity):
            continue
        intervals = [(r.lower, r.upper, r.liquidity) for r in ranges]
        trades = model.trade_metrics(intervals)
        if trades is None:
            continue
        cost = (model.base - free_base) * model.spot + model.quote - free_quote
        maximum = float(np.max(np.abs(errors), initial=0))
        depth_score = (
            -max(trade["move"] for trade in trades)
            if trades
            else min(liq for _, _, liq in segments(intervals, *model.band))
            if model.band
            else sum(liq for lo, hi, liq in intervals if lo <= model.spot < hi)
        )
        options.append(
            (
                maximum,
                len(ranges),
                cost,
                tuple((r.ticks, int(r.liquidityRaw)) for r in ranges),
                rounded,
                free_base,
                free_quote,
                liquidity,
                checkpoints,
                errors,
                intervals,
                trades,
                depth_score,
            )
        )

    results = []
    for ceiling in CEILINGS:
        possible = [option for option in options if option[1] <= ceiling]
        if not possible:
            prior_failure = payload.failures[ceiling]
            if prior_failure is not None:
                results.append(prior_failure.model_dump(exclude_none=True))
            else:
                higher_rounded = [opt[1] for opt in options if opt[1] > ceiling]
                diag_round: dict[str, float | int] | None = (
                    {"minCeilingNeeded": min(higher_rounded)}
                    if higher_rounded
                    else None
                )
                results.append(
                    failure(
                        "rounding",
                        "No checked plan at this ceiling still meets all hard requirements after integer rounding and route checks. Change the ceiling or adjust a requirement.",
                        diag_round,
                    )
                )
            continue
        minimum = min(option[0] for option in possible)
        near = [
            option
            for option in possible
            if option[0] <= minimum + max(model.scale * 4e-14, 1e-12)
        ]
        choice = min(near, key=lambda option: option[1:4])
        if payload.preference:
            eligible = [
                option
                for option in possible
                if option[0]
                <= payload.preference.maxError + max(model.scale * 4e-14, 1e-12)
            ]
            if eligible:
                metric = 6 if payload.preference.objective == "reserve" else 12
                choice = min(
                    eligible, key=lambda option: (-option[metric], *option[:4])
                )
        (
            maximum,
            _,
            _,
            _,
            rounded,
            free_base,
            free_quote,
            liquidity,
            checkpoints,
            errors,
            intervals,
            trades,
            _,
        ) = choice
        lo, hi = model.basis.domain
        samples = np.unique(
            np.r_[
                np.linspace(lo, hi, 129),
                model.spot,
                model.prices,
                [p for a, b, _ in intervals for p in (a, b) if lo < p < hi],
            ]
        )
        x, y = model.amounts(samples)
        principal = samples * (free_base + x @ liquidity) + free_quote + y @ liquidity
        proposed = inventory_segments(intervals, lo, hi)
        band_minimum = (
            min(liq for _, _, liq in segments(intervals, *model.band))
            if model.band
            else None
        )
        results.append(
            {
                **rounded.model_dump(exclude={"continuousError"}),
                "status": "compiled",
                "continuousError": rounded.continuousError
                if payload.preference
                else payload.continuous[ceiling],
                "maxError": maximum,
                "freeBase": free_base,
                "freeQuote": free_quote,
                "checkpoints": [
                    dict(id=point.id, compiled=value, difference=error)
                    for point, value, error in zip(
                        model.study.checkpoints, checkpoints, errors, strict=True
                    )
                ],
                "curve": [
                    dict(price=price, hold=hold, compiled=value)
                    for price, hold, value in zip(
                        samples,
                        samples * model.base + model.quote,
                        principal,
                        strict=True,
                    )
                ],
                "proposed": proposed,
                "trades": trades,
                "bandMinimum": band_minimum,
                "bandLower": model.band[0] if model.band else None,
                "bandUpper": model.band[1] if model.band else None,
            }
        )
    return results
