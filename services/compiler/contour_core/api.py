from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Annotated, Literal

from fastapi import FastAPI
from pydantic import BaseModel, ConfigDict, Field, model_validator

from .solve import evaluate, optimize, warm_solver

Amount = Annotated[str, Field(pattern=r"^(0|[1-9][0-9]{0,14})(\.[0-9]{1,18})?$")]
Raw = Annotated[str, Field(pattern=r"^(0|[1-9][0-9]{0,77})$")]
Positive = Annotated[float, Field(gt=0)]
Quantity = Annotated[float, Field(ge=0)]
Tick = Annotated[int, Field(ge=-887272, le=887272)]


class Wire(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)


class Token(Wire):
    raw: Raw
    decimals: Annotated[int, Field(ge=0, le=18)]


class Interval(Wire):
    lower: Positive
    upper: Positive
    liquidity: Quantity

    @model_validator(mode="after")
    def ordered(self) -> "Interval":
        if self.upper <= self.lower:
            raise ValueError("Invalid price bounds")
        return self


class Candidate(Wire):
    ticks: Annotated[list[Tick], Field(min_length=2, max_length=2)]
    lower: Positive
    upper: Positive

    @model_validator(mode="after")
    def ordered(self) -> "Candidate":
        if self.upper <= self.lower or self.ticks[0] >= self.ticks[1]:
            raise ValueError("Invalid range")
        return self


class Basis(Wire):
    spot: Positive
    base: Token
    quote: Token
    domain: Annotated[list[Positive], Field(min_length=2, max_length=2)]
    feePpm: Annotated[int, Field(ge=0, lt=1_000_000)] | None
    existing: Annotated[list[Interval], Field(max_length=513)] | None

    @model_validator(mode="after")
    def valid_domain(self) -> "Basis":
        if not self.domain[0] < self.spot < self.domain[1]:
            raise ValueError("Invalid pool price")
        return self


class Checkpoint(Wire):
    id: Annotated[str, Field(pattern=r"^[a-z0-9-]{1,32}$")]
    price: Positive
    target: Amount
    pinned: bool
    tolerance: Amount


class NoDepth(Wire):
    kind: Literal["none"]


class TradeDepth(Wire):
    kind: Literal["trade"]
    direction: Literal["base", "quote", "both"]
    baseInput: Amount
    quoteInput: Amount
    maxMove: Annotated[float, Field(gt=0, lt=100)]


class BandDepth(Wire):
    kind: Literal["band"]
    lower: Positive
    upper: Positive
    minimum: Quantity


class Study(Wire):
    reserve: Amount
    checkpoints: Annotated[list[Checkpoint], Field(max_length=12)]
    depth: Annotated[NoDepth | TradeDepth | BandDepth, Field(discriminator="kind")]


class Preference(Wire):
    objective: Literal["reserve", "depth"]
    maxError: Quantity


class SolveInput(Wire):
    study: Study
    basis: Basis
    candidates: Annotated[list[Candidate], Field(max_length=8)]
    preference: Preference | None = None


class RoundedPosition(Candidate):
    liquidity: Positive
    liquidityRaw: Raw
    baseRaw: Raw
    quoteRaw: Raw


class RoundedSupport(Wire):
    planId: str
    positions: Annotated[list[RoundedPosition], Field(max_length=3)]
    freeBaseRaw: Raw
    freeQuoteRaw: Raw
    continuousError: Quantity


class Diagnosis(Wire):
    shortfallQuote: Positive | None = None
    shortfallBase: Positive | None = None
    maxReserveQuote: Quantity | None = None
    achievableMovePct: Positive | None = None
    achievableBandLiquidity: Quantity | None = None
    minCeilingNeeded: Annotated[int, Field(ge=0, le=3)] | None = None


class Failure(Wire):
    status: Literal["infeasible", "unavailable"]
    category: Literal[
        "geometry",
        "assets",
        "liquidity",
        "resolution",
        "rounding",
        "unsupported",
        "stale",
        "timeout",
        "solver",
    ]
    reason: str
    diagnosis: Diagnosis | None = None


class EvaluationInput(SolveInput):
    rounded: Annotated[list[RoundedSupport], Field(max_length=93)]
    continuous: Annotated[list[Quantity | None], Field(min_length=4, max_length=4)]
    failures: Annotated[list[Failure | None], Field(min_length=4, max_length=4)]


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    warm_solver()
    yield


app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)


@app.get("/healthz")
def health() -> dict[str, bool]:
    return {"ready": True}


@app.post("/solve")
def solve(payload: SolveInput) -> dict[str, object]:
    return optimize(
        payload.basis, payload.study, payload.candidates, payload.preference
    )


@app.post("/evaluate")
def evaluate_rounded(payload: EvaluationInput) -> list[object]:
    return evaluate(payload)
