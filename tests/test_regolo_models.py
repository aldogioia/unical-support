"""Lista dei modelli chat di Regolo.ai per il menu a tendina delle impostazioni."""
import urllib.error
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import SecretStr

from app.api.authentication import get_current_user
from app.api.endpoints.ai_settings import router
from app.models.enumerators.enumerators import UserRole
from app.services import regolo_models_service
from app.services.regolo_models_service import RegoloKeyMissing, RegoloModelsError, list_regolo_models

CATALOG = {'data': [
    {'model_group': 'gpt-oss-120b', 'mode': 'chat', 'description': 'Open-weight', 'max_input_tokens': 128000},
    {'model_group': 'Qwen3-Embedding-8B', 'mode': 'embedding'},
    {'model_group': 'Llama-3.3-70B-Instruct', 'mode': 'chat', 'description': '', 'max_input_tokens': None},
    {'model_group': 'Qwen-Image', 'mode': 'image_generation'},
]}


@pytest.fixture(autouse=True)
def regolo_key(monkeypatch):
    monkeypatch.setattr(regolo_models_service.settings, 'REGOLO_API_KEY', SecretStr('regolo-test-key'))
    regolo_models_service._cache.clear()
    yield
    regolo_models_service._cache.clear()


def fake_api(routes: dict, calls: list | None = None):
    def get_json(url, api_key):
        if calls is not None:
            calls.append((url, api_key))
        body = routes.get(url)
        if body is None:
            raise urllib.error.HTTPError(url, 404, 'Not Found', {}, None)
        if isinstance(body, Exception):
            raise body
        return body
    return get_json


def test_keeps_only_chat_models_from_the_catalog(monkeypatch):
    calls = []
    monkeypatch.setattr(regolo_models_service, '_get_json', fake_api(
        {'https://api.regolo.ai/model_group/info': CATALOG}, calls))
    assert list_regolo_models() == [
        {'id': 'gpt-oss-120b', 'description': 'Open-weight', 'max_input_tokens': 128000},
        {'id': 'Llama-3.3-70B-Instruct', 'description': None, 'max_input_tokens': None},
    ]
    assert calls == [('https://api.regolo.ai/model_group/info', 'regolo-test-key')]


def test_falls_back_to_the_openai_model_list(monkeypatch):
    monkeypatch.setattr(regolo_models_service, '_get_json', fake_api({
        'https://api.regolo.ai/v1/models': {'data': [{'id': 'b-model'}, {'id': 'a-model'}, {'id': 'a-model'}]},
    }))
    assert [m['id'] for m in list_regolo_models()] == ['a-model', 'b-model']


def test_result_is_cached_until_refresh(monkeypatch):
    calls = []
    monkeypatch.setattr(regolo_models_service, '_get_json', fake_api(
        {'https://api.regolo.ai/model_group/info': CATALOG}, calls))
    list_regolo_models()
    list_regolo_models()
    assert len(calls) == 1
    list_regolo_models(force_refresh=True)
    assert len(calls) == 2


def test_missing_key_is_reported_without_calling_regolo(monkeypatch):
    monkeypatch.setattr(regolo_models_service.settings, 'REGOLO_API_KEY', SecretStr('  '))
    calls = []
    monkeypatch.setattr(regolo_models_service, '_get_json', fake_api({}, calls))
    with pytest.raises(RegoloKeyMissing, match='REGOLO_API_KEY'):
        list_regolo_models()
    assert calls == []


def test_rejected_key_is_explained(monkeypatch):
    denied = urllib.error.HTTPError('u', 401, 'Unauthorized', {}, None)
    monkeypatch.setattr(regolo_models_service, '_get_json', fake_api({
        'https://api.regolo.ai/model_group/info': denied,
        'https://api.regolo.ai/v1/models': denied,
    }))
    with pytest.raises(RegoloModelsError, match='chiave rifiutata'):
        list_regolo_models()


def client(role):
    app = FastAPI()
    app.include_router(router, prefix='/api/ai-settings')
    app.dependency_overrides[get_current_user] = lambda: SimpleNamespace(id=uuid4(), role=role)
    return TestClient(app)


def test_endpoint_is_admin_only():
    with patch.object(regolo_models_service, 'list_regolo_models') as listing:
        response = client(UserRole.user).get('/api/ai-settings/regolo-models')
    assert response.status_code == 403
    listing.assert_not_called()


def test_endpoint_returns_models_and_maps_errors():
    models = [{'id': 'gpt-oss-120b', 'description': None, 'max_input_tokens': 128000}]
    with patch.object(regolo_models_service, 'list_regolo_models', return_value=models) as listing:
        ok = client(UserRole.admin).get('/api/ai-settings/regolo-models', params={'refresh': 'true'})
    assert ok.status_code == 200
    assert ok.json() == {'models': models}
    listing.assert_called_once_with(force_refresh=True)

    with patch.object(regolo_models_service, 'list_regolo_models', side_effect=RegoloKeyMissing('REGOLO_API_KEY mancante')):
        missing = client(UserRole.admin).get('/api/ai-settings/regolo-models')
    assert missing.status_code == 503

    with patch.object(regolo_models_service, 'list_regolo_models', side_effect=RegoloModelsError('chiave rifiutata')):
        down = client(UserRole.admin).get('/api/ai-settings/regolo-models')
    assert down.status_code == 502
    assert 'chiave rifiutata' in down.json()['detail']
