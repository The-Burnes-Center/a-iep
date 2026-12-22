"""mistral_ocr: request timeouts (Item 4) plus the filename/key leaks fixed
alongside them in the same file (Item 1 and Item 2).

requests has no default timeout -- an unresponsive Mistral endpoint hangs the
call indefinitely -- and with MistralOCRFunction's 600s Lambda timeout plus
the state machine's MaxAttempts: 3, that used to mean up to ~40 minutes of a
parent's progress bar per document. Every requests.post/get call must carry
an explicit (connect, read) timeout tuple.
"""
import json
import logging
import os
import re
from types import SimpleNamespace

import boto3
import pytest
import requests
from moto import mock_aws

from conftest import REPO_ROOT, load_lambda_module, unload

BUCKET = 'iep-uploads-test'
STUDENT_NAME = 'Jordan Smith'
KEY = f'user-1/child-1/iep-1/{STUDENT_NAME} IEP 2026.pdf'
SENTINEL = 'Sentinel-Jordan-Smith-9f3c-do-not-log-this'


class _FakeResponse:
    def __init__(self, json_data=None, status_code=200):
        self._json_data = json_data if json_data is not None else {}
        self.status_code = status_code

    def raise_for_status(self):
        if self.status_code >= 400:
            # response=self matches the real requests.Response.raise_for_status,
            # which is how _http_status_code (mistral_ocr.py) recovers the
            # status code from the exception. Omitting it here would make every
            # test pass while the real 4xx/5xx split (handler.py's
            # OcrClientError) went unexercised.
            raise requests.exceptions.HTTPError(f'{self.status_code} error', response=self)

    def json(self):
        return self._json_data


class _RecordingRequests:
    """Stand-in for the `requests` module: records every post/get call's
    kwargs (specifically `timeout`) and returns scripted responses in the
    order calls are made. A response that is an Exception instance is raised
    instead of returned, so a test can script a mid-sequence timeout."""

    def __init__(self, responses):
        self._responses = list(responses)
        self.calls = []
        # process_document_with_mistral_ocr also references these directly.
        self.exceptions = requests.exceptions

    def _next(self, method, url, **kwargs):
        self.calls.append({'method': method, 'url': url, 'kwargs': kwargs})
        response = self._responses.pop(0)
        if isinstance(response, Exception):
            raise response
        return response

    def post(self, url, **kwargs):
        return self._next('POST', url, **kwargs)

    def get(self, url, **kwargs):
        return self._next('GET', url, **kwargs)

    def delete(self, url, **kwargs):
        # The cleanup DELETE always comes last. Unless a test scripts its
        # answer, it succeeds, so the suites written before it existed keep
        # scripting just the three calls they are about.
        if not self._responses:
            self._responses.append(_FakeResponse({'id': 'file-1', 'deleted': True}))
        return self._next('DELETE', url, **kwargs)


SUCCESSFUL_SEQUENCE = [
    _FakeResponse({'id': 'file-1'}),                       # upload
    _FakeResponse({'url': 'https://signed.example/x'}),    # signed url
    _FakeResponse({'pages': [{'index': 0, 'markdown': 'hi'}]}),  # ocr
]


@pytest.fixture()
def mistral_ocr_module(monkeypatch):
    monkeypatch.setenv('MISTRAL_API_KEY', 'test-mistral-key')
    module = load_lambda_module('metadata-handler/steps/mistral_ocr',
                                'mistral_ocr_under_test', module_name='mistral_ocr')
    try:
        yield module
    finally:
        unload('mistral_ocr_under_test')


def _wire_s3_object(bucket=BUCKET, key=KEY, body=b'%PDF-1.4 fake pdf bytes'):
    s3 = boto3.client('s3', region_name='us-east-1')
    s3.create_bucket(Bucket=bucket)
    s3.put_object(Bucket=bucket, Key=key, Body=body)
    return s3


def test_every_request_call_carries_an_explicit_timeout(mistral_ocr_module, monkeypatch):
    with mock_aws():
        _wire_s3_object()
        fake_requests = _RecordingRequests(list(SUCCESSFUL_SEQUENCE))
        monkeypatch.setattr(mistral_ocr_module, 'requests', fake_requests)

        result = mistral_ocr_module.process_document_with_mistral_ocr(BUCKET, KEY)

    assert 'error' not in result
    # upload, signed URL, OCR, and the cleanup DELETE of the uploaded file
    assert [c['method'] for c in fake_requests.calls] == ['POST', 'GET', 'POST', 'DELETE']
    for call in fake_requests.calls:
        timeout = call['kwargs'].get('timeout')
        assert timeout is not None, f"{call['method']} {call['url']} had no timeout"
        connect, read = timeout  # unpacking alone proves this is a 2-tuple,
        assert connect > 0       # not the single scalar requests also accepts
        assert read > 0          # (and which would misapply one bound to both phases)
    # Every call stays comfortably under the Lambda's own 600s timeout so a
    # hung provider is caught by this code, not by Lambda's SIGKILL.
    assert all(sum(call['kwargs']['timeout']) < 600 for call in fake_requests.calls)


def test_a_provider_timeout_is_returned_as_a_clean_error_not_an_unhandled_exception(
        mistral_ocr_module, monkeypatch):
    with mock_aws():
        _wire_s3_object()
        fake_requests = _RecordingRequests([
            requests.exceptions.ReadTimeout('Mistral did not respond in time'),
        ])
        monkeypatch.setattr(mistral_ocr_module, 'requests', fake_requests)

        result = mistral_ocr_module.process_document_with_mistral_ocr(BUCKET, KEY)

    assert 'error' in result
    assert len(fake_requests.calls) == 1  # failed on the first call (upload); did not proceed


# ---------------------------------------------------------------------------
# Stop retrying a permanent OCR failure: a password-protected PDF gets a 400
# from Mistral's OCR call every time, so all three of the state machine's
# retries were guaranteed to fail. process_document_with_mistral_ocr's half
# of the fix is surfacing the HTTP status code so handler.py can tell a
# permanent 4xx apart from a transient failure (see test_handler below, and
# iep-processing.asl.json's MistralOCR Retry).
# ---------------------------------------------------------------------------

def test_a_4xx_from_the_ocr_call_surfaces_its_status_code(mistral_ocr_module, monkeypatch):
    with mock_aws():
        _wire_s3_object()
        fake_requests = _RecordingRequests([
            _FakeResponse({'id': 'file-1'}),                    # upload succeeds
            _FakeResponse({'url': 'https://signed.example/x'}),  # signed url succeeds
            _FakeResponse({}, status_code=400),                  # OCR call itself is rejected
        ])
        monkeypatch.setattr(mistral_ocr_module, 'requests', fake_requests)

        result = mistral_ocr_module.process_document_with_mistral_ocr(BUCKET, KEY)

    assert result['status_code'] == 400
    assert 'error' in result


def test_a_5xx_from_the_ocr_call_surfaces_its_status_code_too(mistral_ocr_module, monkeypatch):
    with mock_aws():
        _wire_s3_object()
        fake_requests = _RecordingRequests([
            _FakeResponse({'id': 'file-1'}),
            _FakeResponse({'url': 'https://signed.example/x'}),
            _FakeResponse({}, status_code=503),
        ])
        monkeypatch.setattr(mistral_ocr_module, 'requests', fake_requests)

        result = mistral_ocr_module.process_document_with_mistral_ocr(BUCKET, KEY)

    assert result['status_code'] == 503


def test_a_timeout_carries_no_status_code_at_all(mistral_ocr_module, monkeypatch):
    # No response was ever received, so there is no status to extract. This is
    # what keeps a hung provider on the transient (retryable) path.
    with mock_aws():
        _wire_s3_object()
        fake_requests = _RecordingRequests([
            requests.exceptions.ReadTimeout('Mistral did not respond in time'),
        ])
        monkeypatch.setattr(mistral_ocr_module, 'requests', fake_requests)

        result = mistral_ocr_module.process_document_with_mistral_ocr(BUCKET, KEY)

    assert result['status_code'] is None


def test_a_4xx_at_the_upload_step_also_surfaces_its_status_code(mistral_ocr_module, monkeypatch):
    # The reasoning ("this file will never be accepted") applies just as much
    # to a rejection at upload as at the final OCR call.
    with mock_aws():
        _wire_s3_object()
        fake_requests = _RecordingRequests([_FakeResponse({}, status_code=413)])
        monkeypatch.setattr(mistral_ocr_module, 'requests', fake_requests)

        result = mistral_ocr_module.process_document_with_mistral_ocr(BUCKET, KEY)

    assert result['status_code'] == 413


# ---------------------------------------------------------------------------
# The content type declared to Mistral must follow the file the parent picked.
#
# It was hardcoded to 'application/pdf'. The uploader offers .doc and .docx as
# well (UploadIEPDocument.tsx), and Mistral's OCR processor supports both, so
# the only thing wrong with a Word upload was the lie in the multipart part --
# which Mistral answers with a 422, which is a non-429 4xx, which handler.py
# retries zero times. Every Word document a parent uploaded failed permanently
# after a full wait on the processing screen; one of them is the 422 recorded
# in scripts/audit-residue.py's docblock.
# ---------------------------------------------------------------------------

DOCX_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'


def _content_type_sent_to_mistral(module, monkeypatch, filename):
    """Run an upload for `filename` and return the multipart part's MIME type."""
    key = f'user-1/child-1/iep-1/{filename}'
    with mock_aws():
        _wire_s3_object(key=key, body=b'fake document bytes')
        fake_requests = _RecordingRequests(list(SUCCESSFUL_SEQUENCE))
        monkeypatch.setattr(module, 'requests', fake_requests)

        result = module.process_document_with_mistral_ocr(BUCKET, key)

    assert 'error' not in result
    upload_call = fake_requests.calls[0]
    assert upload_call['url'] == 'https://api.mistral.ai/v1/files'
    _sent_filename, _sent_bytes, content_type = upload_call['kwargs']['files']['file']
    return content_type


@pytest.mark.parametrize('filename, expected', [
    (f'{STUDENT_NAME} IEP 2026.pdf', 'application/pdf'),
    (f'{STUDENT_NAME} IEP 2026.doc', 'application/msword'),
    (f'{STUDENT_NAME} IEP 2026.docx', DOCX_CONTENT_TYPE),
])
def test_the_upload_declares_the_type_of_the_file_the_parent_actually_picked(
        mistral_ocr_module, monkeypatch, filename, expected):
    assert _content_type_sent_to_mistral(mistral_ocr_module, monkeypatch, filename) == expected


def test_the_extension_is_matched_regardless_of_its_case(mistral_ocr_module, monkeypatch):
    # A parent's file picker hands over whatever the file is actually named,
    # and Windows still writes .DOC/.DOCX. Case must not decide whether the
    # document is processed or permanently rejected.
    assert _content_type_sent_to_mistral(
        mistral_ocr_module, monkeypatch, 'IEP 2026.DOCX') == DOCX_CONTENT_TYPE


@pytest.mark.parametrize('filename', ['IEP 2026.rtf', 'IEP 2026'])
def test_an_unrecognised_file_is_never_announced_as_a_pdf(
        mistral_ocr_module, monkeypatch, filename):
    # Nothing the uploader offers lands here, but if something ever does, the
    # fallback must not repeat the original defect by asserting a type the
    # bytes are not. It says "unknown bytes" instead, which is true.
    content_type = _content_type_sent_to_mistral(mistral_ocr_module, monkeypatch, filename)
    assert content_type == 'application/octet-stream'


def test_every_extension_the_uploader_offers_has_a_content_type(mistral_ocr_module):
    """The pin that would have caught this when .doc was added to the picker.

    The two halves live in different languages and different directories, so
    nothing else stops the file picker from gaining a format this step cannot
    name. Read the uploader's own allowlist and require an entry for each.
    """
    uploader = os.path.join(REPO_ROOT, 'lib', 'user-interface', 'app', 'src',
                            'pages', 'iep-folder', 'UploadIEPDocument.tsx')
    with open(uploader, encoding='utf-8') as handle:
        source = handle.read()

    match = re.search(r'fileExtensions\s*=\s*new Set\(\[(.*?)\]\)', source, re.S)
    # Not a soft skip: a test that quietly passes when it can no longer find
    # what it checks is worse than no test at all.
    assert match, ('Could not find fileExtensions in UploadIEPDocument.tsx. If the '
                   'file picker was refactored, point this test at the new allowlist '
                   'rather than deleting it.')
    offered = re.findall(r'["\']([^"\']+)["\']', match.group(1))
    assert offered, 'fileExtensions parsed as empty; the regex above needs updating'

    missing = [ext for ext in offered
               if ext.lower() not in mistral_ocr_module._CONTENT_TYPE_BY_EXTENSION]
    assert not missing, (
        f'The uploader accepts {missing} but mistral_ocr.py has no content type for '
        'them, so they would be uploaded as application/octet-stream. Add them to '
        '_CONTENT_TYPE_BY_EXTENSION, or stop offering them at the file picker.')


# ---------------------------------------------------------------------------
# Item 2 (same file): the S3 key / filename must not reach these log lines.
# ---------------------------------------------------------------------------

def test_download_and_encoding_logs_never_carry_the_filename(mistral_ocr_module, monkeypatch, caplog):
    caplog.set_level(logging.INFO)
    with mock_aws():
        # An already-URL-safe key (no re-encoding branch) still exercises the
        # "Downloading document from S3" log line.
        _wire_s3_object()
        fake_requests = _RecordingRequests(list(SUCCESSFUL_SEQUENCE))
        monkeypatch.setattr(mistral_ocr_module, 'requests', fake_requests)

        mistral_ocr_module.process_document_with_mistral_ocr(BUCKET, KEY)

    assert STUDENT_NAME not in caplog.text
    assert 'user-1/child-1/iep-1' in caplog.text  # ids still present and useful


def test_upload_and_download_logs_never_carry_the_filename_either(mistral_ocr_module, monkeypatch, caplog):
    caplog.set_level(logging.INFO)
    with mock_aws():
        _wire_s3_object()
        fake_requests = _RecordingRequests(list(SUCCESSFUL_SEQUENCE))
        monkeypatch.setattr(mistral_ocr_module, 'requests', fake_requests)

        mistral_ocr_module.process_document_with_mistral_ocr(BUCKET, KEY)

    # "Successfully downloaded file" and "Uploading file to Mistral" used to
    # interpolate the bare filename split off the key.
    assert STUDENT_NAME not in caplog.text


# ---------------------------------------------------------------------------
# Item 1 (handler.py, same lambda): the JSON-rejection message must carry the
# file extension only, never the key -- it is raised and ends up as
# error_message on the document row via $.error.Cause, not just printed.
# ---------------------------------------------------------------------------

@pytest.fixture()
def handler_module(monkeypatch):
    module = load_lambda_module('metadata-handler/steps/mistral_ocr',
                                'mistral_ocr_handler_under_test', module_name='handler')
    # The handler also decides the translation languages (language_prefs.py,
    # tested against a real moto table in test_check_language_prefs.py). The
    # tests below are about OCR, so they take the English-only answer rather
    # than reaching for DynamoDB.
    monkeypatch.setattr(module, 'target_languages_for', lambda user_id: [])
    try:
        yield module
    finally:
        unload('mistral_ocr_handler_under_test')


def test_json_file_rejection_message_carries_no_key_or_filename(handler_module, capsys):
    event = {
        'iep_id': 'iep-1', 'user_id': 'user-1', 'child_id': 'child-1',
        's3_bucket': BUCKET, 's3_key': KEY,  # KEY ends in .pdf; force the json branch instead
    }
    event['s3_key'] = f'user-1/child-1/iep-1/{STUDENT_NAME} content.json'

    with pytest.raises(Exception) as exc_info:
        handler_module.lambda_handler(event, None)

    message = str(exc_info.value)
    assert STUDENT_NAME not in message
    assert 'content.json' not in message
    assert 'user-1/child-1/iep-1' not in message

    logged = capsys.readouterr().out
    assert STUDENT_NAME not in logged


def test_outer_catch_all_never_logs_the_rejected_value(handler_module, monkeypatch, capsys):
    """The outermost catch-all used to print(str(e)) and
    traceback.format_exc() verbatim -- the last uncovered path by which a
    rejected value could reach CloudWatch after f48b08f's fixes elsewhere in
    the pipeline."""
    def _boom(bucket, key):
        raise Exception(SENTINEL)
    monkeypatch.setattr(handler_module, 'process_document_with_mistral_ocr', _boom)

    event = {
        'iep_id': 'iep-1', 'user_id': 'user-1', 'child_id': 'child-1',
        's3_bucket': BUCKET, 's3_key': KEY,
    }
    with pytest.raises(Exception):
        handler_module.lambda_handler(event, None)

    logged = capsys.readouterr().out
    assert SENTINEL not in logged
    assert 'Traceback (most recent call last)' not in logged
    assert 'Exception' in logged  # the class name survives


@pytest.mark.parametrize('status_code', [404, 400, 403])
def test_a_4xx_at_the_signed_url_step_is_marked_retryable(
        mistral_ocr_module, monkeypatch, status_code):
    # Staging, 21 Dec 2026: the upload succeeded and the signed-URL GET for
    # that same file id came back 404 a second later. That says nothing
    # about the document, so it must not be classed as a permanent failure.
    with mock_aws():
        _wire_s3_object()
        fake_requests = _RecordingRequests([
            _FakeResponse({'id': 'file-1'}),                 # upload succeeds
            _FakeResponse({}, status_code=status_code),      # signed url refused
        ])
        monkeypatch.setattr(mistral_ocr_module, 'requests', fake_requests)

        result = mistral_ocr_module.process_document_with_mistral_ocr(BUCKET, KEY)

    assert result['status_code'] == status_code
    assert result['retryable'] is True


def test_a_4xx_from_the_ocr_call_is_not_marked_retryable(mistral_ocr_module, monkeypatch):
    with mock_aws():
        _wire_s3_object()
        fake_requests = _RecordingRequests([
            _FakeResponse({'id': 'file-1'}),
            _FakeResponse({'url': 'https://signed.example/x'}),
            _FakeResponse({}, status_code=400),
        ])
        monkeypatch.setattr(mistral_ocr_module, 'requests', fake_requests)

        result = mistral_ocr_module.process_document_with_mistral_ocr(BUCKET, KEY)

    assert not result.get('retryable')


# ---------------------------------------------------------------------------
# handler.py's half of "stop retrying a permanent OCR failure": which
# exception class it raises for a given status_code, which is what
# iep-processing.asl.json's MistralOCR Retry actually matches on.
# ---------------------------------------------------------------------------

def _ocr_result_with_status(status_code):
    return {'error': '400 Client Error: Bad Request for url: https://api.mistral.ai/v1/ocr',
            'status_code': status_code}


@pytest.mark.parametrize('status_code', [400, 401, 403, 404, 413, 422, 499])
def test_a_4xx_other_than_429_raises_ocr_client_error(handler_module, monkeypatch, status_code):
    monkeypatch.setattr(
        handler_module, 'process_document_with_mistral_ocr',
        lambda bucket, key: _ocr_result_with_status(status_code))

    event = {
        'iep_id': 'iep-1', 'user_id': 'user-1', 'child_id': 'child-1',
        's3_bucket': BUCKET, 's3_key': KEY,
    }
    with pytest.raises(handler_module.OcrClientError):
        handler_module.lambda_handler(event, None)


@pytest.mark.parametrize('status_code', [429, 500, 502, 503, None])
def test_429_and_5xx_and_no_status_all_stay_on_the_retryable_path(
        handler_module, monkeypatch, status_code):
    monkeypatch.setattr(
        handler_module, 'process_document_with_mistral_ocr',
        lambda bucket, key: _ocr_result_with_status(status_code))

    event = {
        'iep_id': 'iep-1', 'user_id': 'user-1', 'child_id': 'child-1',
        's3_bucket': BUCKET, 's3_key': KEY,
    }
    with pytest.raises(Exception) as exc_info:
        handler_module.lambda_handler(event, None)

    # A bare Exception, specifically NOT the permanent-failure subclass: the
    # state machine's States.ALL retrier (not the zero-attempt one) must
    # catch this.
    assert type(exc_info.value) is Exception
    assert not isinstance(exc_info.value, handler_module.OcrClientError)


def test_a_signed_url_404_stays_on_the_retryable_path(handler_module, monkeypatch):
    # The real error string from the staging failure, flagged retryable by
    # the signed-URL step. Before the fix this raised OcrClientError, which
    # the state machine retries zero times.
    monkeypatch.setattr(
        handler_module, 'process_document_with_mistral_ocr',
        lambda bucket, key: {
            'error': 'Error getting signed URL from Mistral: 404 Client Error: '
                     'Not Found for url: https://api.mistral.ai/v1/files/f-1/url?expiry=24',
            'status_code': 404, 'retryable': True})

    event = {
        'iep_id': 'iep-1', 'user_id': 'user-1', 'child_id': 'child-1',
        's3_bucket': BUCKET, 's3_key': KEY,
    }
    with pytest.raises(Exception) as exc_info:
        handler_module.lambda_handler(event, None)

    assert type(exc_info.value) is Exception
    assert not isinstance(exc_info.value, handler_module.OcrClientError)


def test_ocr_client_error_message_stays_content_free(handler_module, monkeypatch):
    # Same content-free contract as every other error this pipeline raises
    # (f48b08f): the message is built from ocr_result['error'], which is
    # already just the provider's HTTP error text (status + a fixed Mistral
    # URL), never document content -- confirmed here so the new raise site
    # does not regress it.
    monkeypatch.setattr(
        handler_module, 'process_document_with_mistral_ocr',
        lambda bucket, key: _ocr_result_with_status(400))

    event = {
        'iep_id': 'iep-1', 'user_id': 'user-1', 'child_id': 'child-1',
        's3_bucket': BUCKET, 's3_key': KEY,
    }
    with pytest.raises(handler_module.OcrClientError) as exc_info:
        handler_module.lambda_handler(event, None)

    assert STUDENT_NAME not in str(exc_info.value)
    assert KEY not in str(exc_info.value)


def test_the_ocr_call_asks_for_no_images_so_a_word_document_is_accepted(
        mistral_ocr_module, monkeypatch):
    """image_limit 0 is the only thing that makes a .docx work.

    Verified against Mistral's live endpoint on 2026-09-11, not inferred from
    the docs: a synthetic .docx returns 400 without it ("For .docx files,
    extracted images can only be returned in base64. If you don't want images,
    try setting image_limit=0 instead.") and 200 with it, while a synthetic PDF
    returns 200 either way. A 400 is permanent and unretried, so without this
    every Word upload the picker accepts dies after a full processing wait.

    Declaring the correct content type on upload does NOT fix it. That is worth
    pinning separately here, because it is the intuitive fix and it is wrong:
    the upload succeeds whatever type is declared, and the refusal happens on
    this call.
    """
    fake = _RecordingRequests(SUCCESSFUL_SEQUENCE)
    monkeypatch.setattr(mistral_ocr_module, 'requests', fake)

    with mock_aws():
        _wire_s3_object()
        mistral_ocr_module.process_document_with_mistral_ocr(BUCKET, KEY)

    ocr_call = [c for c in fake.calls if c['url'].endswith('/v1/ocr')]
    assert len(ocr_call) == 1, fake.calls
    payload = ocr_call[0]['kwargs']['json']
    assert payload['image_limit'] == 0, payload
    # The pipeline reads text only, and a base64-inlined image would put
    # document content somewhere we do not want it.
    assert payload['include_image_base64'] is False, payload


# ---------------------------------------------------------------------------
# The OCR model is a dated id, never an alias. `mistral-ocr-latest` moved to
# OCR 4 on 2026-06-23 and to OCR 4.1 on 2026-07-16 with no deploy on our side,
# which changed the response shape (a new `blocks` array) and the price under
# a production pipeline nobody had reviewed against either.
# ---------------------------------------------------------------------------

def _ocr_payload_sent(module, monkeypatch):
    fake = _RecordingRequests(list(SUCCESSFUL_SEQUENCE))
    monkeypatch.setattr(module, 'requests', fake)
    with mock_aws():
        _wire_s3_object()
        module.process_document_with_mistral_ocr(BUCKET, KEY)
    ocr_calls = [c for c in fake.calls if c['url'].endswith('/v1/ocr')]
    assert len(ocr_calls) == 1, fake.calls
    return ocr_calls[0]['kwargs']['json']


def test_the_ocr_call_names_a_pinned_model_not_an_alias(mistral_ocr_module, monkeypatch):
    payload = _ocr_payload_sent(mistral_ocr_module, monkeypatch)

    assert payload['model'] == 'mistral-ocr-4-1'
    assert payload['model'] == mistral_ocr_module.MISTRAL_OCR_MODEL
    # Any alias Mistral can repoint: `-latest`, or the bare major version
    # (`mistral-ocr-4` follows 4.x the same way `-latest` does).
    assert not payload['model'].endswith('-latest')
    assert re.fullmatch(r'mistral-ocr-(\d{4}|\d+-\d+)', payload['model']), payload['model']


# ---------------------------------------------------------------------------
# Only `markdown` leaves this step as page text. The shape below is what
# `mistral-ocr-4-1` returned for e2e/fixtures/synthetic-iep.pdf on 2026-09-29
# with the lambda's own request options (text replaced): `blocks` is populated
# even though the request never asks for it (include_blocks is unset), and each
# block's `content` repeats the page text. RedactOCR rewrites `markdown` only,
# so a second copy anywhere else would be stored as "redacted" with the
# student's name intact.
# ---------------------------------------------------------------------------

def _ocr_4_page(index, text):
    return {
        'index': index,
        'markdown': f'# Present Levels\n\n{text}',
        'images': [],
        'tables': [{'id': f'tbl-{index}.md', 'content': f'| {text} |'}],
        'hyperlinks': [],
        'header': f'Header {text}',
        'footer': f'Footer {text}',
        'dimensions': {'dpi': 93, 'height': 1023, 'width': 791},
        'confidence_scores': None,
        'blocks': [{
            'top_left_x': 67, 'top_left_y': 36, 'bottom_right_x': 466, 'bottom_right_y': 56,
            'content': text, 'confidence_scores': None, 'type': 'text',
        }],
    }


def _ocr_4_response(text=SENTINEL):
    return {
        'pages': [_ocr_4_page(0, text), _ocr_4_page(1, text)],
        'model': 'mistral-ocr-4-1',
        'document_annotation': f'Annotation {text}',
        'usage_info': {'pages_processed': 2, 'doc_size_bytes': 8563},
    }


def _ocr_sequence(ocr_body):
    return [
        _FakeResponse({'id': 'file-1'}),
        _FakeResponse({'url': 'https://signed.example/x'}),
        _FakeResponse(ocr_body),
    ]


def _run_ocr_returning(module, monkeypatch, ocr_body):
    monkeypatch.setattr(module, 'requests', _RecordingRequests(_ocr_sequence(ocr_body)))
    with mock_aws():
        _wire_s3_object()
        return module.process_document_with_mistral_ocr(BUCKET, KEY)


def test_page_text_leaves_the_ocr_step_only_as_markdown(mistral_ocr_module, monkeypatch):
    result = _run_ocr_returning(mistral_ocr_module, monkeypatch, _ocr_4_response())

    for page in result['pages']:
        assert set(page) == {'index', 'markdown', 'dimensions'}, page
    assert 'document_annotation' not in result
    # The one copy per page that is kept is exactly the copy RedactOCR redacts.
    assert json.dumps(result).count(SENTINEL) == len(result['pages'])
    assert all(SENTINEL in page['markdown'] for page in result['pages'])


def test_the_fields_downstream_steps_read_survive_unchanged(mistral_ocr_module, monkeypatch):
    response = _ocr_4_response(text='Alex reads 52 words per minute.')
    result = _run_ocr_returning(mistral_ocr_module, monkeypatch, response)

    assert [p['index'] for p in result['pages']] == [0, 1]
    assert [p['markdown'] for p in result['pages']] == [p['markdown'] for p in response['pages']]
    assert result['pages'][0]['dimensions'] == {'dpi': 93, 'height': 1023, 'width': 791}
    assert result['model'] == 'mistral-ocr-4-1'
    assert result['usage_info'] == {'pages_processed': 2, 'doc_size_bytes': 8563}


def test_an_ocr_3_shaped_response_passes_through_the_same_way(mistral_ocr_module, monkeypatch):
    # The pre-OCR-4 shape (no blocks) must not trip the reduction.
    dimensions = {'dpi': 200, 'height': 2200, 'width': 1700}
    response = {'pages': [{'index': 0, 'markdown': 'hi', 'images': [], 'dimensions': dimensions}],
                'model': 'mistral-ocr-2512', 'usage_info': {'pages_processed': 1}}
    result = _run_ocr_returning(mistral_ocr_module, monkeypatch, response)

    assert result['pages'] == [{'index': 0, 'markdown': 'hi', 'dimensions': dimensions}]


class _SavingLambdaClient:
    """Records the payload the handler sends to the DDB service and answers 200."""

    def __init__(self):
        self.payloads = []

    def invoke(self, FunctionName, InvocationType, Payload):
        self.payloads.append(json.loads(Payload))
        body = json.dumps({'statusCode': 200}).encode()
        return {'Payload': SimpleNamespace(read=lambda: body)}


def test_the_handler_saves_and_counts_the_reduced_result(handler_module, monkeypatch):
    # The handler's own copy of the OCR module, not the mistral_ocr_module
    # fixture's: patch the globals the function it imported actually uses.
    ocr_globals = handler_module.process_document_with_mistral_ocr.__globals__
    monkeypatch.setitem(ocr_globals, 'requests', _RecordingRequests(_ocr_sequence(_ocr_4_response())))
    monkeypatch.setenv('MISTRAL_API_KEY', 'test-mistral-key')
    lambda_client = _SavingLambdaClient()
    real_client = boto3.client

    def _client(service, *args, **kwargs):
        return lambda_client if service == 'lambda' else real_client(service, *args, **kwargs)

    event = {'iep_id': 'iep-1', 'user_id': 'user-1', 'child_id': 'child-1',
             's3_bucket': BUCKET, 's3_key': KEY}
    with mock_aws():
        _wire_s3_object()
        monkeypatch.setattr(handler_module.boto3, 'client', _client)
        result = handler_module.lambda_handler(event, None)

    assert result['page_count'] == 2
    saved = lambda_client.payloads[0]['params']['ocr_data']
    assert all(set(page) == {'index', 'markdown', 'dimensions'} for page in saved['pages'])
    assert json.dumps(saved).count(SENTINEL) == 2


# ---------------------------------------------------------------------------
# The uploaded original is deleted from Mistral's file storage. It is the
# unredacted IEP, the Files API is outside Mistral's zero-data-retention
# scope, and nothing used to delete it: the account held 190 such files when
# this was written.
# ---------------------------------------------------------------------------

FILE_URL = 'https://api.mistral.ai/v1/files/file-1'


def _deletes(fake):
    return [c for c in fake.calls if c['method'] == 'DELETE']


def _run_with(module, monkeypatch, responses):
    fake = _RecordingRequests(responses)
    monkeypatch.setattr(module, 'requests', fake)
    with mock_aws():
        _wire_s3_object()
        result = module.process_document_with_mistral_ocr(BUCKET, KEY)
    return fake, result


def test_the_uploaded_file_is_deleted_after_a_successful_ocr(mistral_ocr_module, monkeypatch):
    fake, result = _run_with(mistral_ocr_module, monkeypatch, list(SUCCESSFUL_SEQUENCE))

    assert 'error' not in result
    deletes = _deletes(fake)
    assert [d['url'] for d in deletes] == [FILE_URL]
    assert deletes[0]['kwargs']['headers']['Authorization'] == 'Bearer test-mistral-key'
    assert fake.calls[-1]['method'] == 'DELETE'  # only once the OCR has answered


@pytest.mark.parametrize('failure', [
    [_FakeResponse({}, status_code=500)],                               # signed URL
    [_FakeResponse({'url': 'https://signed.example/x'}),
     _FakeResponse({}, status_code=400)],                               # OCR rejects
    [_FakeResponse({'url': 'https://signed.example/x'}),
     requests.exceptions.ReadTimeout('Mistral did not respond in time')],  # OCR hangs
])
def test_the_uploaded_file_is_deleted_when_ocr_fails_too(mistral_ocr_module, monkeypatch, failure):
    fake, result = _run_with(
        mistral_ocr_module, monkeypatch, [_FakeResponse({'id': 'file-1'}), *failure])

    assert 'error' in result
    assert [d['url'] for d in _deletes(fake)] == [FILE_URL]


def test_the_ocr_error_is_still_what_the_handler_sees_after_cleanup(mistral_ocr_module, monkeypatch):
    # The finally must not swallow or replace the status code that decides
    # whether Step Functions retries (handler.py's OcrClientError).
    _fake, result = _run_with(mistral_ocr_module, monkeypatch, [
        _FakeResponse({'id': 'file-1'}),
        _FakeResponse({'url': 'https://signed.example/x'}),
        _FakeResponse({}, status_code=422),
    ])

    assert result['status_code'] == 422


@pytest.mark.parametrize('delete_answer', [
    _FakeResponse({}, status_code=500),
    requests.exceptions.ConnectTimeout('no connection'),
])
def test_a_failed_delete_is_logged_and_does_not_fail_the_document(
        mistral_ocr_module, monkeypatch, caplog, delete_answer):
    with caplog.at_level(logging.INFO):
        fake, result = _run_with(
            mistral_ocr_module, monkeypatch, [*SUCCESSFUL_SEQUENCE, delete_answer])

    assert result == {'pages': [{'index': 0, 'markdown': 'hi'}]}
    assert len(_deletes(fake)) == 1
    errors = [r.getMessage() for r in caplog.records if r.levelno >= logging.ERROR]
    assert any('Could not delete uploaded file file-1' in m for m in errors), errors
    assert STUDENT_NAME not in caplog.text


def test_nothing_is_deleted_when_the_upload_itself_failed(mistral_ocr_module, monkeypatch):
    fake, result = _run_with(mistral_ocr_module, monkeypatch, [_FakeResponse({}, status_code=413)])

    assert result['status_code'] == 413
    assert _deletes(fake) == []


# ---------------------------------------------------------------------------
# The language decision the CheckLanguagePrefs step used to make now rides on
# this step's result (language_prefs.py). The decision's own cases, and parity
# with check_language_prefs/handler.py, are in test_check_language_prefs.py;
# this pins the handler's half: the fields leave it in the shape the state
# machine's ResultSelector reads, and a misconfigured table fails before the
# paid OCR call.
# ---------------------------------------------------------------------------

PROFILES_TABLE = 'profiles-test'


def _profiles_table():
    table = boto3.resource('dynamodb', region_name='us-east-1').create_table(
        TableName=PROFILES_TABLE,
        KeySchema=[{'AttributeName': 'userId', 'KeyType': 'HASH'}],
        AttributeDefinitions=[{'AttributeName': 'userId', 'AttributeType': 'S'}],
        BillingMode='PAY_PER_REQUEST',
    )
    return table


@pytest.mark.parametrize('profile, expected', [
    ({'primaryLanguage': 'es', 'secondaryLanguage': 'vi'}, ['es', 'vi']),
    ({'primaryLanguage': 'en'}, []),
])
def test_the_handler_returns_the_language_decision(handler_module, monkeypatch, profile, expected):
    import sys
    monkeypatch.setitem(handler_module.process_document_with_mistral_ocr.__globals__, 'requests',
                        _RecordingRequests(_ocr_sequence(_ocr_4_response())))
    monkeypatch.setenv('MISTRAL_API_KEY', 'test-mistral-key')
    monkeypatch.setenv('USER_PROFILES_TABLE', PROFILES_TABLE)
    monkeypatch.setattr(handler_module, 'target_languages_for', sys.modules['language_prefs'].target_languages_for)
    lambda_client = _SavingLambdaClient()
    real_client = boto3.client
    monkeypatch.setattr(
        handler_module.boto3, 'client',
        lambda service, *a, **kw: lambda_client if service == 'lambda' else real_client(service, *a, **kw))

    event = {'iep_id': 'iep-1', 'user_id': 'user-1', 'child_id': 'child-1',
             's3_bucket': BUCKET, 's3_key': KEY}
    with mock_aws():
        _wire_s3_object()
        _profiles_table().put_item(Item={'userId': 'user-1', **profile})
        result = handler_module.lambda_handler(event, None)

    assert result['target_languages'] == expected
    assert result['translation_needed'] is bool(expected)
    # And nothing else about the decision leaks into what OCR saves.
    assert 'target_languages' not in json.dumps(lambda_client.payloads)


def test_a_misconfigured_profiles_table_fails_before_the_paid_ocr_call(handler_module, monkeypatch):
    import sys
    fake = _RecordingRequests([])
    monkeypatch.setitem(handler_module.process_document_with_mistral_ocr.__globals__, 'requests', fake)
    monkeypatch.setenv('MISTRAL_API_KEY', 'test-mistral-key')
    monkeypatch.delenv('USER_PROFILES_TABLE', raising=False)
    monkeypatch.setattr(handler_module, 'target_languages_for', sys.modules['language_prefs'].target_languages_for)

    event = {'iep_id': 'iep-1', 'user_id': 'user-1', 'child_id': 'child-1',
             's3_bucket': BUCKET, 's3_key': KEY}
    with mock_aws():
        _wire_s3_object()
        with pytest.raises(KeyError):
            handler_module.lambda_handler(event, None)

    assert fake.calls == []  # Mistral was never called, so nothing was paid for


# ---------------------------------------------------------------------------
# The attempt finishes inside MistralOCR's state timeout
#
# iep-processing.asl.json gives MistralOCR 120s. Step Functions stops waiting
# then but does not cancel the lambda, so an attempt still running would save
# the raw OCR text after RecordFailure had purged it. The whole attempt budgets
# itself under the state's limit.
# ---------------------------------------------------------------------------

STATE_TIMEOUT_SECONDS = 120


class _Clock:
    def __init__(self):
        self.now = 1000.0

    def monotonic(self):
        return self.now


class _SlowRequests(_RecordingRequests):
    """Each call takes `durations[i]` seconds of the fake clock, then answers."""

    def __init__(self, responses, clock, durations):
        super().__init__(responses)
        self.clock = clock
        self.durations = list(durations)

    def _next(self, method, url, **kwargs):
        response = super()._next(method, url, **kwargs)
        self.clock.now += self.durations.pop(0) if self.durations else 0
        return response


def _run_with_clock(module, monkeypatch, durations):
    clock = _Clock()
    monkeypatch.setattr(module, 'time', clock)
    fake = _SlowRequests(list(SUCCESSFUL_SEQUENCE), clock, durations)
    monkeypatch.setattr(module, 'requests', fake)
    with mock_aws():
        _wire_s3_object()
        result = module.process_document_with_mistral_ocr(BUCKET, KEY)
    return result, fake


def test_in_the_ordinary_case_no_request_waits_longer_than_the_attempt_budget(
        mistral_ocr_module, monkeypatch):
    result, fake = _run_with_clock(mistral_ocr_module, monkeypatch, durations=[1, 1, 8])

    assert 'error' not in result
    reads = [call['kwargs']['timeout'][1] for call in fake.calls]
    # The old OCR read timeout was 300s: three times the state's own limit.
    assert max(reads) <= mistral_ocr_module.ATTEMPT_BUDGET_SECONDS
    assert max(reads) < STATE_TIMEOUT_SECONDS


def test_a_slow_upload_leaves_the_ocr_call_only_what_is_left_of_the_budget(
        mistral_ocr_module, monkeypatch):
    budget = mistral_ocr_module.ATTEMPT_BUDGET_SECONDS
    # Upload takes 50s and the signed URL 20s: 10s of the budget remain.
    _, fake = _run_with_clock(mistral_ocr_module, monkeypatch, durations=[50, budget - 60, 0])

    ocr_read = fake.calls[2]['kwargs']['timeout'][1]
    assert ocr_read == pytest.approx(10)


def test_an_exhausted_budget_still_yields_a_positive_timeout_not_none_or_zero(
        mistral_ocr_module, monkeypatch):
    # requests treats timeout=0 as an error and None as "wait forever".
    _, fake = _run_with_clock(mistral_ocr_module, monkeypatch, durations=[500, 500, 500])

    reads = [call['kwargs']['timeout'][1] for call in fake.calls[:3]]
    assert all(read >= mistral_ocr_module.MIN_READ_TIMEOUT_SECONDS for read in reads)
    assert reads[1:] == [mistral_ocr_module.MIN_READ_TIMEOUT_SECONDS] * 2


def test_the_worst_case_attempt_ends_before_the_state_gives_up(mistral_ocr_module):
    m = mistral_ocr_module
    # The last budgeted request can still spend its connect timeout, then the
    # cleanup delete spends its own connect and read; the handler's save to the
    # DDB service follows and is quick. All of it must fit under the state.
    worst = (m.ATTEMPT_BUDGET_SECONDS + m.CONNECT_TIMEOUT_SECONDS
             + m.DELETE_CONNECT_TIMEOUT_SECONDS + m.DELETE_READ_TIMEOUT_SECONDS)
    assert worst <= STATE_TIMEOUT_SECONDS - 5


def test_the_cleanup_delete_is_bounded_too(mistral_ocr_module, monkeypatch):
    _, fake = _run_with_clock(mistral_ocr_module, monkeypatch, durations=[1, 1, 1])

    delete, = [c for c in fake.calls if c['method'] == 'DELETE']
    connect, read = delete['kwargs']['timeout']
    assert connect <= mistral_ocr_module.DELETE_CONNECT_TIMEOUT_SECONDS
    assert read <= mistral_ocr_module.DELETE_READ_TIMEOUT_SECONDS
