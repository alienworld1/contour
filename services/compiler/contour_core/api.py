from typing import Annotated, Literal

from fastapi import FastAPI
from pydantic import BaseModel, ConfigDict, Field, model_validator

from .solve import evaluate

DecimalAmount = Annotated[str, Field(pattern=r"^(0|[1-9][0-9]{0,5})([.][0-9]{1,2})?$")]
Price = Annotated[float, Field(gt=0, le=1_000_000)]
Tick = Annotated[int, Field(ge=-100_000, le=100_000)]


class WireModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)


class Token(WireModel):
    symbol: str
    decimals: Annotated[int, Field(ge=0, le=18)]
    amount: DecimalAmount


class Basis(WireModel):
    id: Literal["commons-example-v1"]
    name: str
    provenance: Literal["synthetic"]
    base: Token
    quote: Token
    spotPrice: DecimalAmount
    feeBps: Annotated[int, Field(ge=0, lt=10_000)]
    tickSpacing: Annotated[int, Field(gt=0, le=32767)]
    ticks: Annotated[list[Tick], Field(min_length=2, max_length=2)]
    domain: Annotated[list[Price], Field(min_length=2, max_length=2)]
    checkpointPrices: Annotated[list[Price], Field(min_length=2, max_length=2)]
    maxPositions: Literal[1]

    @model_validator(mode="after")
    def validate_geometry(self) -> "Basis":
        lower, upper = self.ticks
        domain_lower, domain_upper = self.domain
        left, right = self.checkpointPrices
        if not (
            lower < upper and lower % self.tickSpacing == upper % self.tickSpacing == 0
        ):
            raise ValueError("The candidate range must align to tick spacing.")
        if not (domain_lower <= left < float(self.spotPrice) < right <= domain_upper):
            raise ValueError("The checkpoints must bracket the starting price.")
        return self


class Checkpoint(WireModel):
    target: DecimalAmount
    exact: bool


class Study(WireModel):
    schemaVersion: Literal[1]
    revision: Annotated[int, Field(ge=0, le=2_147_483_647)]
    snapshotId: Literal["commons-example-v1"]
    reserve: DecimalAmount
    checkpoints: Annotated[list[Checkpoint], Field(min_length=2, max_length=2)]


class SolveInput(WireModel):
    request: Study
    basis: Basis


app = FastAPI(docs_url=None, redoc_url=None)


@app.get("/healthz")
def health() -> dict[str, bool]:
    return {"ready": True}


@app.post("/solve")
def solve(payload: SolveInput) -> dict[str, object]:
    request = payload.request
    identity = {
        "schemaVersion": request.schemaVersion,
        "revision": request.revision,
        "snapshotId": request.snapshotId,
        "purpose": "evaluation-only",
    }
    return identity | evaluate(payload.basis, request)
