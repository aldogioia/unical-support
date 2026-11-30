"""Check the Regolo client against a synthetic OpenAI-compatible transport."""
from functools import partial
import json

import httpx
from pydantic import SecretStr
import pytest

from app.ai import llm_factory


@pytest.mark.parametrize(
    ('get_client', 'model', 'temperature', 'uses_tools'),
    [
        (llm_factory.get_classifier_llm, 'regolo-classifier', 0, True),
        (llm_factory.get_responder_llm, 'regolo-responder', 0.2, True),
        (llm_factory.get_formatter_llm, 'regolo-responder', 0, False),
    ],
)
def test_regolo_sends_configured_model_and_server_key(monkeypatch, get_client, model, temperature, uses_tools):
    monkeypatch.setattr(llm_factory.settings, 'REGOLO_API_KEY', SecretStr('regolo-test-key'))
    monkeypatch.setattr(llm_factory, '_get_current_settings', lambda: {
        'classifier_provider': 'regolo',
        'classifier_model': 'regolo-classifier',
        'classifier_base_url': 'https://old-local-server.example/v1',
        'responder_provider': 'regolo',
        'responder_model': 'regolo-responder',
        'responder_base_url': None,
    })

    def test_lookup() -> str:
        """Return a synthetic fact for the test."""
        return 'Fatto di prova'

    def handle_request(request):
        assert request.method == 'POST'
        assert str(request.url) == 'https://api.regolo.ai/v1/chat/completions'
        assert request.headers['Authorization'] == 'Bearer regolo-test-key'
        body = json.loads(request.content)
        assert body['model'] == model
        assert body['temperature'] == temperature
        message = {'role': 'assistant', 'content': 'Risposta di prova'}
        if uses_tools:
            assert body['tools'][0]['function']['name'] == 'test_lookup'
            message['content'] = None
            message['tool_calls'] = [{
                'id': 'call-test',
                'type': 'function',
                'function': {'name': 'test_lookup', 'arguments': '{}'},
            }]
        else:
            assert 'tools' not in body
        return httpx.Response(200, json={
            'id': 'regolo-test',
            'object': 'chat.completion',
            'created': 0,
            'model': model,
            'choices': [{
                'index': 0,
                'message': message,
                'finish_reason': 'tool_calls' if uses_tools else 'stop',
            }],
        })

    with httpx.Client(transport=httpx.MockTransport(handle_request)) as http_client:
        monkeypatch.setattr(llm_factory, 'ChatOpenAI', partial(llm_factory.ChatOpenAI, http_client=http_client))
        client = get_client()
        if uses_tools:
            response = client.bind_tools([test_lookup]).invoke('Messaggio di prova')
            assert response.tool_calls[0]['name'] == 'test_lookup'
        else:
            assert client.invoke('Messaggio di prova').content == 'Risposta di prova'


def test_regolo_requires_its_own_key(monkeypatch):
    monkeypatch.setattr(llm_factory.settings, 'REGOLO_API_KEY', SecretStr(' '))
    monkeypatch.setenv('OPENAI_API_KEY', 'other-provider-test-key')
    with pytest.raises(ValueError, match='REGOLO_API_KEY'):
        llm_factory._build_llm('regolo', 'regolo-test-model', None, 0)
