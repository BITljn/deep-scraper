from pathlib import Path

from app.config import _env_file


def test_env_file_uses_persistent_config_when_deployed(monkeypatch) -> None:
    monkeypatch.setenv("TARCO_HOME", "/srv/tarco")
    assert _env_file() == Path("/srv/tarco/conf/backend.env")


def test_env_file_defaults_to_backend_directory(monkeypatch) -> None:
    monkeypatch.delenv("TARCO_HOME", raising=False)
    assert _env_file() == Path(__file__).resolve().parents[1] / ".env"
