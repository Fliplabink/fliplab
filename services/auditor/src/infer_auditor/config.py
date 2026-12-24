"""Environment of the auditor, validated at start."""

from __future__ import annotations

from datetime import date
from pathlib import Path
from typing import Literal

from infer_miner.config import LOCAL, ChainSettings, check_private_key, load
from pydantic import Field, SecretStr, field_validator, model_validator


class Settings(ChainSettings):
    AUDITOR_KEY: SecretStr
    AUDITOR_MODELS_DIR: Path | None = None
    #: Fetch every model of the network's list that is not in AUDITOR_MODELS_DIR yet.
    AUDITOR_FETCH_MODELS: bool = False
    AUDITOR_RUNTIME: Literal["transformers", "vllm"] = "transformers"
    AUDIT_RATE_BPS: int = Field(default=250, ge=0, le=10_000)
    AUDIT_EPOCH_MODE: Literal["commit", "immediate"] = "commit"
    DISPUTE_MISSING_EVIDENCE: bool = False
    MAX_EVIDENCE_BYTES: int = Field(default=64 * 1024 * 1024, ge=1024)
    #: First day (UTC, 2027-01-31) of the points programme in points.py. Without it there is no programme.
    POINTS_START: date | None = None
    #: Contract (EarlyMinerToken.sol) that gets the shares of each finished day. Without it they stay in this server's list.
    TEST_TOKEN_ADDRESS: str | None = Field(default=None, pattern=r"^0x[0-9a-fA-F]{40}$")
    #: Per client address, without /health.
    RATE_LIMIT_PER_MIN: int = Field(default=120, ge=1)
    PORT: int = Field(default=8080, ge=0, le=65535)
    DATA_DIR: Path = Path("./data")

    _key = field_validator("AUDITOR_KEY")(check_private_key)

    @model_validator(mode="after")
    def _token_needs_programme(self):
        if self.TEST_TOKEN_ADDRESS and not self.POINTS_START:
            raise ValueError("TEST_TOKEN_ADDRESS needs POINTS_START")
        return self

    @model_validator(mode="after")
    def _fetched_to(self):
        if self.AUDITOR_FETCH_MODELS and self.AUDITOR_MODELS_DIR is None:
            raise ValueError("AUDITOR_FETCH_MODELS needs AUDITOR_MODELS_DIR")
        return self

    @model_validator(mode="after")
    def _immediate_is_local(self):
        if self.AUDIT_EPOCH_MODE == "immediate" and self.CHAIN_ID not in LOCAL:
            raise ValueError("AUDIT_EPOCH_MODE=immediate is only for the local demo chain")
        return self


def load_settings(env=None) -> Settings:
    return load(Settings, env)
