"""Fixed-host, bounded clients for knowledge providers.

Only stdlib HTTP and repository crypto primitives are used.  Authenticated
requests never follow redirects; remote links are parsed into identifiers and
resolved through provider APIs rather than fetched directly.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import re
import secrets
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from typing import Any, Iterable

from app.schemas.knowledge_sources import DocumentImport

GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"
GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token"
GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke"
GOOGLE_CERTS_URL = "https://www.googleapis.com/oauth2/v3/certs"
GOOGLE_DRIVE_URL = "https://www.googleapis.com/drive/v3"
NOTION_URL = "https://api.notion.com/v1"
GOOGLE_SCOPES = ("openid", "email", "https://www.googleapis.com/auth/drive.readonly")
MAX_REMOTE_BYTES = 8 * 1024 * 1024
MAX_DISCOVERED = 10_000
MAX_SUPPORTED = 2_000
MAX_DEPTH = 30
TEXT_MIMES = {"text/plain", "text/markdown", "text/x-markdown"}
SUPPORTED_MIMES = {
    "application/vnd.google-apps.document",
    "application/pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    *TEXT_MIMES,
}


class ProviderError(RuntimeError):
    def __init__(self, code: str, message: str, *, status: int = 503, retryable: bool = False):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status
        self.retryable = retryable


def _request(
    url: str,
    *,
    headers: dict[str, str] | None = None,
    data: bytes | None = None,
    timeout: float = 20,
    byte_limit: int | None = None,
) -> tuple[bytes, dict[str, str], int]:
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme != "https":
        raise ProviderError("provider_host_rejected", "Only fixed HTTPS provider endpoints are allowed", status=400)
    effective_limit = byte_limit if byte_limit is not None else MAX_REMOTE_BYTES + 1
    request = urllib.request.Request(url, data=data, headers=headers or {})
    # urllib's default redirect handler could forward Authorization to another
    # origin.  Refuse every redirect before it becomes a request.
    opener = urllib.request.build_opener(_NoRedirect())
    try:
        with opener.open(request, timeout=timeout) as response:
            content = response.read(effective_limit)
            if len(content) >= effective_limit:
                code = "provider_invalid_response" if byte_limit is not None else "remote_file_too_large"
                raise ProviderError(code, "Provider response exceeded its bounded limit", retryable=byte_limit is not None)
            return content, {k.lower(): v for k, v in response.headers.items()}, response.status
    except urllib.error.HTTPError as exc:
        # Error bodies are never surfaced; consume only a small bounded chunk.
        exc.read(64 * 1024)
        if exc.code in (401,):
            code, retryable = "provider_authentication_required", False
        elif exc.code in (429, 500, 502, 503, 504):
            code, retryable = "provider_rate_limited" if exc.code == 429 else "provider_unavailable", True
        elif exc.code in (403, 404):
            code, retryable = "provider_access_denied", False
        else:
            code, retryable = "provider_request_failed", False
        # Do not include provider response bodies: they may contain echoed
        # identifiers or sensitive grant details.
        raise ProviderError(code, f"Provider request failed with HTTP {exc.code}", status=exc.code, retryable=retryable) from exc
    except urllib.error.URLError as exc:
        raise ProviderError("provider_unavailable", "Provider could not be reached", retryable=True) from exc


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _json_request(url: str, **kwargs) -> dict[str, Any]:
    body, _, _ = _request(url, byte_limit=4 * 1024 * 1024 + 1, **kwargs)
    try:
        value = json.loads(body.decode("utf-8"))
    except (ValueError, UnicodeDecodeError) as exc:
        raise ProviderError("provider_invalid_response", "Provider returned invalid JSON", retryable=True) from exc
    if not isinstance(value, dict):
        raise ProviderError("provider_invalid_response", "Provider returned an unexpected response", retryable=True)
    return value


def _bounded_page_token(value: Any) -> str | None:
    return str(value) if isinstance(value, str) and len(value) < 16384 else None


def _provider_datetime(value: Any) -> datetime | None:
    if not isinstance(value, str):
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None


def pkce_pair() -> tuple[str, str]:
    verifier = secrets.token_urlsafe(48)[:64]
    challenge = base64.urlsafe_b64encode(
        hashlib.sha256(verifier.encode("ascii")).digest()
    ).rstrip(b"=").decode("ascii")
    return verifier, challenge


def google_authorization_url(
    *, client_id: str, redirect_uri: str, state: str, nonce: str, challenge: str
) -> str:
    query = urllib.parse.urlencode({
        "client_id": client_id,
        "redirect_uri": redirect_uri,
        "response_type": "code",
        "scope": " ".join(GOOGLE_SCOPES),
        "access_type": "offline",
        "prompt": "consent",
        "state": state,
        "nonce": nonce,
        "code_challenge": challenge,
        "code_challenge_method": "S256",
        "include_granted_scopes": "false",
    })
    return f"{GOOGLE_AUTH_URL}?{query}"


def _b64url_json(value: str) -> dict[str, Any]:
    try:
        padded = value + "=" * (-len(value) % 4)
        decoded = json.loads(base64.urlsafe_b64decode(padded.encode("ascii")))
    except (ValueError, UnicodeDecodeError) as exc:
        raise ProviderError("oidc_validation_failed", "Google identity token is malformed", status=400) from exc
    if not isinstance(decoded, dict):
        raise ProviderError("oidc_validation_failed", "Google identity token is malformed", status=400)
    return decoded


def validate_google_oidc(id_token: str, *, client_id: str, nonce: str) -> dict[str, str]:
    """Verify JWS signature, issuer, audience, time and the independent nonce."""
    try:
        header_raw, payload_raw, signature_raw = id_token.split(".")
        header = _b64url_json(header_raw)
        claims = _b64url_json(payload_raw)
        signature = base64.urlsafe_b64decode(signature_raw + "=" * (-len(signature_raw) % 4))
    except (ValueError, TypeError) as exc:
        raise ProviderError("oidc_validation_failed", "Google identity token is malformed", status=400) from exc
    if header.get("alg") != "RS256" or not isinstance(header.get("kid"), str):
        raise ProviderError("oidc_validation_failed", "Google identity token uses an unsupported key", status=400)
    certs = _json_request(GOOGLE_CERTS_URL, timeout=20)
    keys = [key for key in certs.get("keys", []) if key.get("kid") == header["kid"]]
    if not keys:
        raise ProviderError("oidc_validation_failed", "Google identity key was not found", status=400)
    try:
        from cryptography.exceptions import InvalidSignature
        from cryptography.hazmat.primitives.asymmetric import padding, rsa

        key = keys[0]
        public = rsa.RSAPublicNumbers(
            e=int.from_bytes(base64.urlsafe_b64decode(key["e"] + "=" * (-len(key["e"]) % 4)), "big"),
            n=int.from_bytes(base64.urlsafe_b64decode(key["n"] + "=" * (-len(key["n"]) % 4)), "big"),
        ).public_key()
        public.verify(
            signature,
            f"{header_raw}.{payload_raw}".encode("ascii"),
            padding.PKCS1v15(),
            __import__("cryptography.hazmat.primitives.hashes", fromlist=["SHA256"]).SHA256(),
        )
    except (InvalidSignature, KeyError, ValueError, TypeError) as exc:
        raise ProviderError("oidc_validation_failed", "Google identity token signature is invalid", status=400) from exc
    now = int(datetime.now(timezone.utc).timestamp())
    audience = claims.get("aud")
    if claims.get("iss") not in {"https://accounts.google.com", "accounts.google.com"}:
        raise ProviderError("oidc_validation_failed", "Google identity issuer is invalid", status=400)
    if not ((isinstance(audience, str) and hmac.compare_digest(audience, client_id)) or
            (isinstance(audience, list) and client_id in audience)):
        raise ProviderError("oidc_validation_failed", "Google identity audience is invalid", status=400)
    if not isinstance(claims.get("exp"), int) or claims["exp"] < now - 30:
        raise ProviderError("oidc_validation_failed", "Google identity token has expired", status=400)
    if not isinstance(claims.get("iat"), int) or claims["iat"] > now + 60:
        raise ProviderError("oidc_validation_failed", "Google identity issue time is invalid", status=400)
    if not isinstance(claims.get("nonce"), str) or not hmac.compare_digest(claims["nonce"], nonce):
        raise ProviderError("oidc_validation_failed", "Google identity nonce does not match", status=400)
    if not isinstance(claims.get("sub"), str) or not claims["sub"]:
        raise ProviderError("oidc_validation_failed", "Google identity subject is missing", status=400)
    return {"sub": claims["sub"], "email": claims.get("email") if isinstance(claims.get("email"), str) else ""}


class GoogleOAuthClient:
    def __init__(self, client_id: str, client_secret: str, redirect_uri: str):
        self.client_id = client_id
        self.client_secret = client_secret
        self.redirect_uri = redirect_uri

    def exchange(self, code: str, verifier: str) -> dict[str, Any]:
        body = urllib.parse.urlencode({
            "code": code,
            "client_id": self.client_id,
            "client_secret": self.client_secret,
            "redirect_uri": self.redirect_uri,
            "grant_type": "authorization_code",
            "code_verifier": verifier,
        }).encode()
        return _json_request(
            GOOGLE_TOKEN_URL,
            data=body,
            headers={"Content-Type": "application/x-www-form-urlencoded"},
        )

    def refresh(self, refresh_token: str) -> dict[str, Any]:
        body = urllib.parse.urlencode({
            "client_id": self.client_id,
            "client_secret": self.client_secret,
            "refresh_token": refresh_token,
            "grant_type": "refresh_token",
        }).encode()
        return _json_request(
            GOOGLE_TOKEN_URL,
            data=body,
            headers={"Content-Type": "application/x-www-form-urlencoded"},
        )

    def revoke(self, token: str) -> None:
        _request(
            GOOGLE_REVOKE_URL,
            data=urllib.parse.urlencode({"token": token}).encode(),
            headers={"Content-Type": "application/x-www-form-urlencoded"},
        )


_DRIVE_FIELDS = (
    "id,name,mimeType,parents,driveId,version,modifiedTime,size,md5Checksum,"
    "trashed,capabilities(canDownload),webViewLink"
)


def parse_drive_identifier(raw: str) -> str:
    """Accept an opaque ID or a recognized drive.google.com/docs.google.com URL."""
    value = raw.strip()
    parsed = urllib.parse.urlsplit(value)
    if parsed.scheme:
        if parsed.scheme != "https" or parsed.hostname not in {"drive.google.com", "docs.google.com"}:
            raise ProviderError("invalid_drive_selection", "Enter a Drive ID or a Google Drive/Docs URL", status=422)
        parts = [part for part in parsed.path.split("/") if part]
        if "d" in parts:
            index = parts.index("d")
            if index + 1 < len(parts):
                return parts[index + 1]
        query = urllib.parse.parse_qs(parsed.query)
        if query.get("id") and len(query["id"]) == 1:
            return query["id"][0]
        raise ProviderError("invalid_drive_selection", "The Google Drive URL has no recognizable file ID", status=422)
    if not re.fullmatch(r"[A-Za-z0-9_-]{3,512}", value):
        raise ProviderError("invalid_drive_selection", "The Drive identifier is invalid", status=422)
    return value


class GoogleDriveClient:
    def __init__(self, access_token: str, *, transfer_timeout: float = 60):
        self.access_token = access_token
        self.transfer_timeout = transfer_timeout

    def _headers(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self.access_token}", "Accept": "application/json"}

    def _get(self, path: str, params: dict[str, Any]) -> dict[str, Any]:
        query = urllib.parse.urlencode({key: value for key, value in params.items() if value is not None})
        return _json_request(f"{GOOGLE_DRIVE_URL}/{path}?{query}", headers=self._headers())

    def metadata(self, file_id: str) -> dict[str, Any]:
        return self._get(f"files/{urllib.parse.quote(file_id, safe='')}", {
            "fields": _DRIVE_FIELDS, "supportsAllDrives": "true",
        })

    def member_drives(self) -> set[str]:
        result: set[str] = set()
        token = None
        while True:
            page = self._get("drives", {"pageSize": 100, "pageToken": token, "fields": "drives(id),nextPageToken"})
            result.update(str(item["id"]) for item in page.get("drives", []) if item.get("id"))
            token = _bounded_page_token(page.get("nextPageToken"))
            if not token:
                return result

    def resolve_root(self, raw: str, *, kind: str, drive_id: str | None = None) -> dict[str, Any]:
        file_id = parse_drive_identifier(raw)
        item = self.metadata(file_id)
        if item.get("trashed") or item.get("capabilities", {}).get("canDownload") is False:
            raise ProviderError("provider_access_denied", "The Drive root is not downloadable", status=422)
        mime = item.get("mimeType")
        actual_kind = "folder" if mime == "application/vnd.google-apps.folder" else "file"
        if kind not in {"auto", actual_kind}:
            raise ProviderError("invalid_drive_selection", "The selected Drive item kind does not match", status=422)
        actual_drive = item.get("driveId") or drive_id
        if item.get("capabilities", {}).get("canDownload") is False:
            raise ProviderError("provider_access_denied", "Downloads are disabled for this item", status=422)
        if actual_drive and actual_drive not in self.member_drives():
            raise ProviderError("direct_account_access_required", "The account is not a member of this shared drive", status=422)
        return {"id": file_id, "drive_id": actual_drive, "name": item.get("name") or file_id, "metadata": item}

    def list_children(self, folder_id: str, *, drive_id: str | None, page_token: str | None = None) -> dict[str, Any]:
        escaped = str(folder_id).replace("\\", "\\\\").replace("'", "\\'")
        return self._get("files", {
            "q": f"'{escaped}' in parents and trashed = false",
            "pageSize": 1000,
            "pageToken": page_token,
            "fields": f"files({_DRIVE_FIELDS}),nextPageToken,incompleteSearch",
            "supportsAllDrives": "true",
            "includeItemsFromAllDrives": "true",
            "corpora": "drive" if drive_id else "user",
            "driveId": drive_id,
            "spaces": "drive",
        })

    def _download(self, file_id: str, *, export: bool) -> bytes:
        if export:
            path = f"files/{urllib.parse.quote(file_id, safe='')}/export"
            params = {"mimeType": "text/plain"}
        else:
            path = f"files/{urllib.parse.quote(file_id, safe='')}"
            params = {"alt": "media", "supportsAllDrives": "true"}
        query = urllib.parse.urlencode(params)
        body, _, _ = _request(
            f"{GOOGLE_DRIVE_URL}/{path}?{query}",
            headers={"Authorization": f"Bearer {self.access_token}"},
            timeout=self.transfer_timeout,
        )
        return body

    @staticmethod
    def supported(metadata: dict[str, Any]) -> bool:
        mime = str(metadata.get("mimeType") or "")
        name = str(metadata.get("name") or "").lower()
        return mime in SUPPORTED_MIMES or (
            mime == "application/octet-stream" and name.endswith((".txt", ".md", ".markdown"))
        )

    @staticmethod
    def _parser_name(metadata: dict[str, Any]) -> tuple[str, str]:
        mime = str(metadata.get("mimeType") or "")
        if mime == "application/pdf":
            return "remote.pdf", mime
        if mime == "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
            return "remote.docx", mime
        if mime in TEXT_MIMES or mime == "application/octet-stream":
            return "remote.md" if str(metadata.get("name", "")).lower().endswith((".md", ".markdown")) else "remote.txt", "text/plain"
        return "remote.txt", mime

    def import_file(self, metadata: dict[str, Any], root_ids: Iterable[str]) -> DocumentImport:
        if not self.supported(metadata):
            raise ProviderError("unsupported_type", "This Drive MIME type is not ingestible", status=422)
        if metadata.get("trashed") or metadata.get("capabilities", {}).get("canDownload") is False:
            raise ProviderError("provider_access_denied", "The Drive item cannot be downloaded", status=422)
        file_id = str(metadata["id"])
        before = self.metadata(file_id)
        if before.get("version") != metadata.get("version"):
            raise ProviderError("file_changed_during_download", "Drive file changed before download", retryable=True)
        parser_name, representation = self._parser_name(before)
        content = self._download(file_id, export=before.get("mimeType") == "application/vnd.google-apps.document")
        after = self.metadata(file_id)
        if after.get("version") != before.get("version") or after.get("capabilities", {}).get("canDownload") is False:
            raise ProviderError("file_changed_during_download", "Drive file changed during download", retryable=True)
        if representation == "text/plain" and (b"\x00" in content[:8192] or content.count(b"\xef\xbf\xbd") > 0):
            raise ProviderError("binary_text_rejected", "The selected text file contains binary data", status=422)
        return DocumentImport(
            remote_id=file_id,
            name=str(after.get("name") or file_id),
            mime=representation,
            content=content,
            source_url=after.get("webViewLink") if isinstance(after.get("webViewLink"), str) else None,
            provider_version=str(after.get("version")) if after.get("version") is not None else None,
            modified_at=_provider_datetime(after.get("modifiedTime")),
            parent_ids=[str(v) for v in after.get("parents", [])],
            root_ids=list(root_ids),
        )

    def enumerate(self, roots: list[dict[str, Any]]) -> tuple[list[DocumentImport], dict[str, int]]:
        """Breadth-first enumeration with complete paging and overlap dedupe."""
        discovered: dict[str, tuple[dict[str, Any], set[str]]] = {}
        folders: list[tuple[str, str | None, int, str]] = []
        files: list[tuple[dict[str, Any], set[str]]] = []
        visited: set[str] = set()
        unsupported = shortcuts = 0
        for root in roots:
            metadata = root["metadata"]
            root_id = str(root["id"])
            if root["kind"] == "folder":
                folders.append((root_id, root.get("drive_id"), 0, root_id))
            elif metadata.get("mimeType") == "application/vnd.google-apps.shortcut":
                shortcuts += 1
            elif self.supported(metadata):
                files.append((metadata, {root_id}))
            else:
                unsupported += 1
        while folders:
            folder_id, drive_id, depth, root_id = folders.pop(0)
            if depth > MAX_DEPTH:
                raise ProviderError("discovery_depth_exceeded", "Drive folder nesting exceeds 30 levels", status=422)
            if folder_id in visited:
                continue
            visited.add(folder_id)
            token = None
            while True:
                page = self.list_children(folder_id, drive_id=drive_id, page_token=token)
                if page.get("incompleteSearch") is True:
                    raise ProviderError("incomplete_drive_scan", "Google returned an incomplete folder scan", retryable=True)
                for item in page.get("files", []):
                    file_id = str(item.get("id") or "")
                    if not file_id:
                        continue
                    discovered.setdefault(file_id, (item, set()))[1].add(root_id)
                    if len(discovered) > MAX_DISCOVERED:
                        raise ProviderError("discovery_limit_exceeded", "Drive selection exceeds 10,000 items", status=422)
                    mime = item.get("mimeType")
                    if mime == "application/vnd.google-apps.folder":
                        if depth + 1 <= MAX_DEPTH:
                            folders.append((file_id, item.get("driveId") or drive_id, depth + 1, root_id))
                    elif mime == "application/vnd.google-apps.shortcut":
                        shortcuts += 1
                    elif self.supported(item):
                        prior = next((entry for entry in files if entry[0].get("id") == file_id), None)
                        if prior:
                            prior[1].add(root_id)
                        else:
                            files.append((item, {root_id}))
                        if len(files) > MAX_SUPPORTED:
                            raise ProviderError("file_limit_exceeded", "Drive selection exceeds 2,000 supported files", status=422)
                    else:
                        unsupported += 1
                token = _bounded_page_token(page.get("nextPageToken"))
                if not token:
                    break
        documents = [self.import_file(metadata, root_ids) for metadata, root_ids in files]
        return documents, {"discovered": len(discovered), "included": len(files), "unsupported": unsupported, "shortcuts": shortcuts}


_NOTION_ID = re.compile(r"[0-9a-fA-F]{32}")


def parse_notion_page(raw: str) -> str:
    value = raw.strip().replace("-", "")
    parsed = urllib.parse.urlsplit(raw.strip())
    match = _NOTION_ID.search(parsed.path if parsed.scheme else value)
    if not match or (parsed.scheme and parsed.hostname not in {"www.notion.so", "notion.so", "www.notion.site"}):
        raise ProviderError("invalid_notion_page", "Enter a Notion page ID or notion.so URL", status=422)
    return match.group(0)


def _rich_text(items: Any) -> str:
    if not isinstance(items, list):
        return ""
    return "".join(str(item.get("plain_text") or "") for item in items if isinstance(item, dict))


class NotionClient:
    def __init__(self, token: str):
        self.token = token

    def _get(self, path: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
        query = urllib.parse.urlencode(params or {})
        url = f"{NOTION_URL}/{path}{'?' + query if query else ''}"
        return _json_request(url, headers={
            "Authorization": f"Bearer {self.token}",
            "Notion-Version": "2022-06-28",
            "Accept": "application/json",
        })

    def validate(self) -> dict[str, Any]:
        response = self._get("users/me")
        if not response.get("id"):
            raise ProviderError("notion_validation_failed", "Notion did not return an integration identity", status=400)
        return {"id": str(response["id"]), "name": str(response.get("name") or "Notion")}

    def resolve_root(self, raw: str, *, kind: str, drive_id: str | None = None) -> dict[str, Any]:
        page_id = parse_notion_page(raw)
        page = self._get(f"pages/{page_id}")
        title = ""
        for prop in page.get("properties", {}).values():
            if isinstance(prop, dict) and prop.get("type") == "title":
                title = _rich_text(prop.get("title"))
                break
        return {"id": page_id, "name": title or "Notion page", "kind": "page", "metadata": page}

    def _blocks(self, block_id: str) -> Iterable[dict[str, Any]]:
        token = None
        while True:
            page = self._get(f"blocks/{block_id}/children", {"page_size": 100, **({"start_cursor": token} if token else {})})
            for block in page.get("results", []):
                if isinstance(block, dict):
                    yield block
            if not page.get("has_more"):
                return
            token = _bounded_page_token(page.get("next_cursor"))
            if not token:
                raise ProviderError("incomplete_notion_scan", "Notion pagination ended without a cursor", retryable=True)

    def _text(self, block_id: str, *, recursive: bool, depth: int = 0, seen: set[str] | None = None) -> list[str]:
        if depth > MAX_DEPTH:
            raise ProviderError("discovery_depth_exceeded", "Notion block nesting exceeds 30 levels", status=422)
        seen = seen if seen is not None else set()
        if block_id in seen:
            return []
        seen.add(block_id)
        output: list[str] = []
        for block in self._blocks(block_id):
            kind = str(block.get("type") or "")
            payload = block.get(kind)
            if isinstance(payload, dict):
                text = _rich_text(payload.get("rich_text") or payload.get("text") or payload.get("caption"))
                if text:
                    output.append(text)
            if kind == "child_page":
                title = str((payload or {}).get("title") or "") if isinstance(payload, dict) else ""
                if title:
                    output.append(title)
            if recursive and block.get("has_children") and kind != "child_database":
                output.extend(self._text(str(block.get("id")), recursive=True, depth=depth + 1, seen=seen))
            if len("\n".join(output)) > 2 * 1024 * 1024:
                raise ProviderError("parsed_text_too_large", "Notion page text exceeds 2 MiB", status=422)
        return output

    def enumerate(self, roots: list[dict[str, Any]]) -> tuple[list[DocumentImport], dict[str, int]]:
        documents: list[DocumentImport] = []
        for root in roots:
            page_id = str(root["id"])
            metadata = root["metadata"]
            text = "\n".join(self._text(page_id, recursive=root.get("recursive", True))).strip()
            if not text:
                raise ProviderError("empty_document", "The Notion page contains no supported text", status=422)
            documents.append(DocumentImport(
                remote_id=page_id,
                name=str(root.get("name") or "Notion page"),
                mime="text/plain",
                content=text.encode("utf-8"),
                source_url=metadata.get("url") if isinstance(metadata.get("url"), str) else None,
                provider_version=str(metadata.get("last_edited_time") or ""),
                modified_at=_provider_datetime(metadata.get("last_edited_time")),
                root_ids=[page_id],
            ))
        return documents, {"discovered": len(roots), "included": len(documents), "unsupported": 0}


@dataclass(frozen=True)
class S3Credentials:
    access_key_id: str
    secret_access_key: str
    session_token: str | None = None


class S3Client:
    """Minimal AWS Signature Version 4 client using fixed AWS HTTPS hosts."""
    def __init__(self, credentials: S3Credentials, bucket: str, region: str = "us-east-1"):
        if not re.fullmatch(r"[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]", bucket) or ".." in bucket:
            raise ProviderError("invalid_s3_bucket", "The S3 bucket name is invalid", status=422)
        if not re.fullmatch(r"[a-z0-9-]+", region):
            raise ProviderError("invalid_s3_region", "The S3 region is invalid", status=422)
        self.credentials = credentials
        self.bucket = bucket
        self.region = region
        self.host = f"{bucket}.s3.{region}.amazonaws.com"
        self.base = f"https://{self.host}"

    def _signed(self, method: str, path: str, query: dict[str, str], payload: bytes = b"") -> tuple[bytes, dict[str, str], int]:
        now = datetime.now(timezone.utc)
        amz_date = now.strftime("%Y%m%dT%H%M%SZ")
        date = now.strftime("%Y%m%d")
        payload_hash = hashlib.sha256(payload).hexdigest()
        canonical_query = urllib.parse.urlencode(sorted(query.items()), quote_via=urllib.parse.quote, safe="-_.~")
        encoded_path = urllib.parse.quote(path, safe="/-_.~")
        headers = {"host": self.host, "x-amz-content-sha256": payload_hash, "x-amz-date": amz_date}
        if self.credentials.session_token:
            headers["x-amz-security-token"] = self.credentials.session_token
        signed_headers = ";".join(sorted(headers))
        canonical_headers = "".join(f"{key}:{headers[key]}\n" for key in sorted(headers))
        canonical = f"{method}\n{encoded_path}\n{canonical_query}\n{canonical_headers}\n{signed_headers}\n{payload_hash}"
        scope = f"{date}/{self.region}/s3/aws4_request"
        to_sign = f"AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{hashlib.sha256(canonical.encode()).hexdigest()}"
        def sign(key: bytes, value: str) -> bytes:
            return hmac.new(key, value.encode("utf-8"), hashlib.sha256).digest()
        key = sign(sign(sign(sign(("AWS4" + self.credentials.secret_access_key).encode(), date), self.region), "s3"), "aws4_request")
        signature = hmac.new(key, to_sign.encode(), hashlib.sha256).hexdigest()
        headers["Authorization"] = (
            f"AWS4-HMAC-SHA256 Credential={self.credentials.access_key_id}/{scope},"
            f"SignedHeaders={signed_headers},Signature={signature}"
        )
        url = f"{self.base}{encoded_path}"
        if canonical_query:
            url += f"?{canonical_query}"
        return _request(url, headers=headers, data=payload if method != "GET" else None, timeout=60)

    def validate(self) -> dict[str, Any]:
        body, _, _ = self._signed("GET", "/", {"list-type": "2", "max-keys": "1"})
        root = _xml_root(body)
        if root.tag.split("}")[-1] not in {"ListBucketResult", "ListAllMyBucketsResult"}:
            raise ProviderError("s3_validation_failed", "S3 did not return a bucket listing", status=400)
        return {"bucket": self.bucket, "region": self.region}

    def _key(self, key: str) -> str:
        return "/" + key.lstrip("/")

    def enumerate(self, roots: list[dict[str, Any]]) -> tuple[list[DocumentImport], dict[str, int]]:
        documents: list[DocumentImport] = []
        seen: set[str] = set()
        discovered = 0
        for root in roots:
            prefix = str(root["id"])
            token = None
            while True:
                params = {"list-type": "2", "prefix": prefix, "max-keys": "1000"}
                if token:
                    params["continuation-token"] = token
                body, _, _ = self._signed("GET", "/", params)
                tree = _xml_root(body)
                values = _xml_values(tree, "Contents")
                for item in values:
                    key = _xml_text(item, "Key")
                    if not key or key in seen:
                        continue
                    seen.add(key)
                    discovered += 1
                    if discovered > MAX_DISCOVERED or len(documents) >= MAX_SUPPORTED:
                        raise ProviderError("file_limit_exceeded", "S3 prefix exceeds connector limits", status=422)
                    lower = key.lower()
                    if not lower.endswith((".txt", ".md", ".markdown", ".pdf", ".docx")):
                        continue
                    content, _, _ = self._signed("GET", self._key(key), {})
                    modified = _provider_datetime(_xml_text(item, "LastModified"))
                    documents.append(DocumentImport(
                        remote_id=key,
                        name=key.rsplit("/", 1)[-1] or key,
                        mime="application/pdf" if lower.endswith(".pdf") else
                             "application/vnd.openxmlformats-officedocument.wordprocessingml.document" if lower.endswith(".docx") else "text/plain",
                        content=content,
                        source_url=None,
                        provider_version=_xml_text(item, "ETag"),
                        modified_at=modified,
                        root_ids=[prefix],
                    ))
                if _xml_text(tree, "IsTruncated") != "true":
                    break
                token = _xml_text(tree, "NextContinuationToken")
                if not token:
                    raise ProviderError("incomplete_s3_scan", "S3 pagination did not supply a continuation token", retryable=True)
        return documents, {"discovered": discovered, "included": len(documents), "unsupported": discovered - len(documents)}


def _xml_root(content: bytes) -> ET.Element:
    try:
        return ET.fromstring(content)
    except ET.ParseError as exc:
        raise ProviderError("provider_invalid_response", "S3 returned malformed XML", retryable=True) from exc


def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def _xml_values(root: ET.Element, name: str) -> list[ET.Element]:
    return [item for item in root.iter() if _local(item.tag) == name]


def _xml_text(root: ET.Element, name: str) -> str | None:
    for item in root.iter():
        if _local(item.tag) == name:
            return item.text
    return None
