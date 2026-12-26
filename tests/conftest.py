import pytest
from fastapi.testclient import TestClient

from backend.main import app


# create one FastAPI test client for all tests
@pytest.fixture(scope="session")
def client():
    with TestClient(app) as c:
        yield c
