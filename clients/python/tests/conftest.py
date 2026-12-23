import json
from pathlib import Path

import pytest
from jsonschema import Draft202012Validator
from referencing import Registry, Resource

CONTRACTS = Path(__file__).resolve().parents[3] / "contracts"


@pytest.fixture(scope="session")
def binding_validator():
    schemas = {p.name: json.loads(p.read_text()) for p in (CONTRACTS / "schemas").glob("*.json")}
    registry = Registry().with_resources((name, Resource.from_contents(s)) for name, s in schemas.items())
    return Draft202012Validator(schemas["binding.schema.json"], registry=registry)


def fixtures():
    return sorted((CONTRACTS / "fixtures").glob("*.jsonl"))
