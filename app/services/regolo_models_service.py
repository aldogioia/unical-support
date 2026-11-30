"""
Elenco dei modelli chat disponibili su Regolo.ai per la chiave configurata sul
server, usato dal menu a tendina delle impostazioni AI.

La chiave resta solo nel backend: il browser chiede la lista a
/api/ai-settings/regolo-models e non vede mai REGOLO_API_KEY.

Usa solo la libreria standard (urllib): nessuna dipendenza aggiuntiva.
"""
import json
import logging
import time
import urllib.error
import urllib.request

from app.core.config import settings

logger = logging.getLogger(__name__)

REGOLO_API_ROOT = "https://api.regolo.ai"
REQUEST_TIMEOUT_SECONDS = 10
MAX_RESPONSE_BYTES = 4 * 1024 * 1024
CACHE_SECONDS = 300

_cache: dict[str, tuple[float, list[dict]]] = {}


class RegoloModelsError(Exception):
    """La chiave non è configurata o Regolo.ai non ha restituito una lista di modelli."""


class RegoloKeyMissing(RegoloModelsError):
    """REGOLO_API_KEY non è disponibile nel backend."""


def _api_key() -> str:
    key = settings.REGOLO_API_KEY.get_secret_value().strip()
    if not key:
        raise RegoloKeyMissing(
            "REGOLO_API_KEY non è configurata nel backend: aggiungila e riavvia backend e worker."
        )
    return key


def _get_json(url: str, api_key: str) -> dict:
    request = urllib.request.Request(
        url,
        headers={"Accept": "application/json", "Authorization": f"Bearer {api_key}"},
    )
    with urllib.request.urlopen(request, timeout=REQUEST_TIMEOUT_SECONDS) as response:
        return json.loads(response.read(MAX_RESPONSE_BYTES).decode("utf-8"))


def _describe(exc: Exception) -> str:
    if isinstance(exc, urllib.error.HTTPError):
        if exc.code in (401, 403):
            return f"chiave rifiutata (HTTP {exc.code})"
        return f"risposta HTTP {exc.code}"
    if isinstance(exc, urllib.error.URLError):
        return str(exc.reason)
    if isinstance(exc, (TimeoutError, OSError)):
        return str(exc) or exc.__class__.__name__
    if isinstance(exc, ValueError):
        return "risposta non in formato JSON"
    return exc.__class__.__name__


def _from_catalog(data: dict) -> list[dict]:
    """`/model_group/info`: tiene solo i modelli con mode 'chat' (niente embedding, rerank, immagini...)."""
    models = []
    for item in data.get("data", []):
        if not isinstance(item, dict) or item.get("mode") != "chat":
            continue
        model_id = item.get("model_group")
        if not isinstance(model_id, str) or not model_id.strip():
            continue
        max_input = item.get("max_input_tokens")
        models.append({
            "id": model_id.strip(),
            "description": (item.get("description") or "").strip() or None,
            "max_input_tokens": max_input if isinstance(max_input, int) and max_input > 0 else None,
        })
    return models


def _from_openai_list(data: dict) -> list[dict]:
    """`/v1/models`: solo gli ID, senza distinguere il tipo di modello."""
    return [
        {"id": item["id"].strip(), "description": None, "max_input_tokens": None}
        for item in data.get("data", [])
        if isinstance(item, dict) and isinstance(item.get("id"), str) and item["id"].strip()
    ]


def list_regolo_models(force_refresh: bool = False) -> list[dict]:
    """
    Prova prima il catalogo completo `/model_group/info` (con il tipo di ogni
    modello, così si propongono solo quelli chat), poi l'elenco
    OpenAI-compatibile `/v1/models`. Il risultato resta in cache per qualche
    minuto per non interrogare Regolo a ogni apertura della pagina.
    """
    api_key = _api_key()
    cached = _cache.get(api_key)
    if cached and not force_refresh and time.monotonic() - cached[0] < CACHE_SECONDS:
        return cached[1]

    attempts = [
        (f"{REGOLO_API_ROOT}/model_group/info", _from_catalog),
        (f"{REGOLO_API_ROOT}/v1/models", _from_openai_list),
    ]
    errors: list[str] = []
    for endpoint, extract in attempts:
        try:
            found = extract(_get_json(endpoint, api_key))
        except Exception as exc:
            errors.append(f"{endpoint}: {_describe(exc)}")
            continue
        unique = {m["id"]: m for m in found}
        if unique:
            models = sorted(unique.values(), key=lambda m: m["id"].lower())
            _cache.clear()
            _cache[api_key] = (time.monotonic(), models)
            return models
        errors.append(f"{endpoint}: nessun modello chat nella risposta")

    logger.warning("Lista modelli Regolo.ai non disponibile: %s", " | ".join(errors))
    raise RegoloModelsError(f"Regolo.ai non ha restituito modelli ({'; '.join(errors)})")
