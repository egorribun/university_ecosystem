"""Branch closure tests for OpenAPI hardening helpers."""

import pytest
from fastapi import FastAPI

from app.openapi import (
    _default_operation_description,
    _derive_tag_from_path,
    _humanize,
    harden_openapi_schema,
    install_custom_openapi,
)


def test_humanize_and_derive_tag_cover_empty_and_api_paths():
    assert _humanize("hello_world") == "Hello world"
    assert _humanize("___") == "API"
    assert _derive_tag_from_path("/api/v1/events/{event_id}") == "events"
    assert _derive_tag_from_path("/health") == "health"
    assert _derive_tag_from_path("/") == "root"


def test_default_operation_description_prefers_summary_then_operation_id():
    assert (
        _default_operation_description("get", "/items", {"summary": "  List  "})
        == "List"
    )
    assert (
        _default_operation_description("post", "/items", {"operationId": "create_item"})
        == "Create item"
    )
    assert (
        _default_operation_description("get", "/items", {"tags": ["catalog"]})
        == "GET /items for catalog resources."
    )
    assert (
        _default_operation_description("get", "/items", {})
        == "GET /items for items resources."
    )


def test_harden_openapi_schema_handles_irregular_nodes_and_marks_nested_pii():
    schema = {
        "info": "legacy-info",
        "paths": {
            "/ignored": "not-an-operation",
            "/api/v1/items": {
                "parameters": {},
                "options": {},
                "get": "not-an-operation",
                "post": {"tags": [], "responses": {}},
            },
        },
        "tags": [
            {"name": "existing", "description": "kept"},
            {"description": "ignored"},
            "ignored",
        ],
        "components": {
            "schemas": [
                {
                    "properties": {
                        "email": {},
                        "phone": "not-a-schema",
                        "nested": {"properties": {"password_hash": {}}},
                    }
                }
            ]
        },
    }

    result = harden_openapi_schema(schema)

    assert result["servers"]
    assert result["tags"] == [
        {"name": "existing", "description": "kept"},
        {"name": "items", "description": "Items API operations."},
    ]
    operation = result["paths"]["/api/v1/items"]["post"]
    assert operation["description"] == "POST /api/v1/items for items resources."
    assert result["components"]["schemas"][0]["properties"]["email"]["x-pii"] is True
    assert (
        result["components"]["schemas"][0]["properties"]["nested"]["properties"][
            "password_hash"
        ]["x-pii"]
        is True
    )


def test_harden_openapi_schema_accepts_non_mapping_paths_and_tags():
    schema = {"info": {}, "paths": "legacy", "tags": "legacy"}

    result = harden_openapi_schema(schema)

    assert result["info"]["contact"]["name"]
    assert result["tags"] == []


def test_harden_openapi_schema_describes_the_deployment_and_its_maintainers():
    result = harden_openapi_schema({})

    assert result == {
        "servers": [{"url": "/", "description": "Current deployment"}],
        "info": {
            "contact": {
                "name": "University Ecosystem maintainers",
                "url": "https://github.com/egorribun/university_ecosystem",
            }
        },
        "tags": [],
    }


def test_every_operation_gets_a_tag_and_keeps_what_it_already_says():
    methods = ["get", "post", "put", "patch", "delete"]
    paths = {f"/api/v1/{method}s": {method: {}} for method in methods}
    paths["/api/v1/news"] = {
        "get": {"tags": ["curated", "extra"], "description": "Written by hand."}
    }
    curated = {"name": "curated", "description": "Chosen text."}

    result = harden_openapi_schema({"paths": paths, "tags": [curated]})

    for method in methods:
        operation = result["paths"][f"/api/v1/{method}s"][method]
        assert operation["tags"] == [f"{method}s"]
        assert operation["description"] == (
            f"{method.upper()} /api/v1/{method}s for {method}s resources."
        )
    news = result["paths"]["/api/v1/news"]["get"]
    assert news == {"tags": ["curated", "extra"], "description": "Written by hand."}
    assert [tag["name"] for tag in result["tags"]] == [
        "curated",
        "deletes",
        "extra",
        "gets",
        "patchs",
        "posts",
        "puts",
    ]
    assert result["tags"][0] == curated


_LINKED_OPERATIONS = {
    "login_api_v1_auth_login_post": {
        "GetCurrentUser": {
            "operationId": "get_me_api_v1_users_me_get",
            "description": "Get current user profile after login",
        }
    },
    "create_event_api_v1_events_post": {
        "GetEventById": {
            "operationId": "get_event_api_v1_events__event_id__get",
            "parameters": {"event_id": "$response.body#/id"},
            "description": "Retrieve the created event details",
        }
    },
    "create_chat_api_v1_chats_post": {
        "GetChatMessages": {
            "operationId": "get_messages_api_v1_chats__chat_id__messages_get",
            "parameters": {"chat_id": "$response.body#/id"},
            "description": "Get messages for the created chat",
        }
    },
}


@pytest.mark.parametrize("operation_id", sorted(_LINKED_OPERATIONS))
def test_successful_responses_link_to_the_follow_up_operation(operation_id):
    operation = {
        "operationId": operation_id,
        "responses": {"200": {}, "201": {}, "422": {}},
    }

    harden_openapi_schema({"paths": {"/a": {"post": operation}}})

    links = _LINKED_OPERATIONS[operation_id]
    assert operation["responses"] == {
        "200": {"links": links},
        "201": {"links": links},
        "422": {},
    }


@pytest.mark.parametrize("operation_id", sorted(_LINKED_OPERATIONS))
def test_a_linked_operation_without_responses_is_accepted(operation_id):
    operation = {"operationId": operation_id}

    harden_openapi_schema({"paths": {"/a": {"post": operation}}})

    assert operation["responses"] == {}


def test_harden_openapi_schema_injects_all_known_response_links():
    schema = {
        "paths": {
            "/api/v1/auth/login": {
                "post": {
                    "operationId": "login_api_v1_auth_login_post",
                    "description": "Documented login operation.",
                    "responses": {"200": {}},
                }
            },
            "/api/v1/events": {
                "post": {
                    "operationId": "create_event_api_v1_events_post",
                    "responses": {"201": {}},
                }
            },
            "/api/v1/chats": {
                "post": {
                    "operationId": "create_chat_api_v1_chats_post",
                    "responses": {"200": {}},
                }
            },
        }
    }

    result = harden_openapi_schema(schema)

    assert (
        result["paths"]["/api/v1/auth/login"]["post"]["responses"]["200"]["links"][
            "GetCurrentUser"
        ]["operationId"]
        == "get_me_api_v1_users_me_get"
    )
    assert (
        result["paths"]["/api/v1/events"]["post"]["responses"]["201"]["links"][
            "GetEventById"
        ]["parameters"]["event_id"]
        == "$response.body#/id"
    )
    assert (
        result["paths"]["/api/v1/chats"]["post"]["responses"]["200"]["links"][
            "GetChatMessages"
        ]["parameters"]["chat_id"]
        == "$response.body#/id"
    )


def test_install_custom_openapi_publishes_the_application_metadata():
    app = FastAPI(
        title="Closure API",
        version="1.0.0",
        summary="Short summary",
        description="Long description",
    )
    app.openapi_version = "3.0.3"
    install_custom_openapi(app)

    schema = app.openapi()

    assert schema["openapi"] == "3.0.3"
    assert schema["info"]["summary"] == "Short summary"
    assert schema["info"]["description"] == "Long description"


def test_install_custom_openapi_builds_once_and_reuses_schema():
    app = FastAPI(title="Closure API", version="1.0.0")

    @app.get("/health")
    def health():
        return {"ok": True}

    install_custom_openapi(app)

    first = app.openapi()
    second = app.openapi()

    assert first is second
    assert first["servers"][0]["url"] == "/"
    assert first["paths"]["/health"]["get"]["description"]


def test_derive_tag_from_the_bare_api_prefix():
    assert _derive_tag_from_path("/api/v1") == "api"
    assert _derive_tag_from_path("api/v1/news/") == "news"
