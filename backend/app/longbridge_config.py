from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from app.config import Settings


def create_longbridge_config(
    app_key: str,
    app_secret: str,
    access_token: str,
) -> Any:
    from longbridge.openapi import Config

    if hasattr(Config, "from_apikey"):
        return Config.from_apikey(
            app_key=app_key,
            app_secret=app_secret,
            access_token=access_token,
        )
    return Config(
        app_key=app_key,
        app_secret=app_secret,
        access_token=access_token,
    )


def get_longbridge_config(settings: "Settings | None" = None) -> Any:
    from app.config import get_settings

    s = settings or get_settings()
    return create_longbridge_config(
        app_key=s.LONGBRIDGE_APP_KEY,
        app_secret=s.LONGBRIDGE_APP_SECRET,
        access_token=s.LONGBRIDGE_ACCESS_TOKEN,
    )


def get_longbridge_tax_config(settings: "Settings | None" = None) -> Any:
    from app.config import get_settings

    s = settings or get_settings()
    client_id = s.LONGBRIDGE_TAX_OAUTH_CLIENT_ID.strip()
    if not client_id:
        return get_longbridge_config(s)

    from longbridge.openapi import Config, OAuthBuilder

    def require_login(_: str) -> None:
        raise RuntimeError("Longbridge OAuth authorization is required. Run longbridge login as the service user.")

    if Path(client_id).name != client_id or not (Path.home() / ".longbridge/openapi/tokens" / client_id).is_file():
        require_login("")
    return Config.from_oauth(OAuthBuilder(client_id).build(require_login))
