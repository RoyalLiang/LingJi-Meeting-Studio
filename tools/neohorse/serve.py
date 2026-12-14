#!/usr/bin/env python3
"""Loopback-only, authenticated debugging server for the NF4 adapter."""

import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import hmac
import os
import threading
import json
import pathlib

class LoopbackServer(ThreadingHTTPServer):
    slots = threading.BoundedSemaphore(16)
    def get_request(self):
        client, address = super().get_request()
        client.settimeout(10)
        return client, address

    def process_request(self, request, client_address):
        if not self.slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except Exception:
            self.slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.slots.release()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model-dir", default=str(pathlib.Path(__file__).parent / "model"))
    parser.add_argument("--head-checkpoint", type=pathlib.Path, help="Optional trained pointer-head checkpoint")
    parser.add_argument("--lora-adapter", type=pathlib.Path, help="Optional local PEFT adapter directory")
    parser.add_argument("--port", type=int, default=18081)
    args = parser.parse_args()
    token = os.environ.get("NEOHORSE_DEBUG_TOKEN", "")
    if not token.isascii() or len(token.strip()) < 24:
        parser.error("Set NEOHORSE_DEBUG_TOKEN to a random ASCII token of at least 24 characters")
    from neohorse_decision.systemone import validate_request, with_confidence
    from quantized_runtime import QuantizedDecisionEngine
    engine = QuantizedDecisionEngine(args.model_dir, head_checkpoint=args.head_checkpoint, lora_adapter=args.lora_adapter)

    with LoopbackServer(("127.0.0.1", args.port), handler_for(engine, token, validate_request, with_confidence)) as server:
        print(f"READY http://127.0.0.1:{args.port}; debugging only", flush=True)
        server.serve_forever()


def handler_for(engine, token, validate_request, with_confidence):
    inference = threading.Lock()

    class Handler(BaseHTTPRequestHandler):
        def allowed(self):
            port = self.server.server_port
            return (self.headers.get_all("Host") in ([f"127.0.0.1:{port}"], [f"localhost:{port}"])
                    and not self.headers.get("Origin"))
        def reply(self, status, value):
            body = json.dumps(value, ensure_ascii=False).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if not self.allowed():
                return self.reply(403, {"error": "forbidden"})
            if self.path != "/health":
                return self.reply(404, {"error": "not_found"})
            self.reply(200, {"ready": True, "runtime": engine.runtime_info()})

        def do_POST(self):
            if self.path not in ("/v1/decision", "/v1/systemone"):
                return self.reply(404, {"error": "not_found"})
            if not self.allowed():
                return self.reply(403, {"error": "forbidden"})
            supplied = self.headers.get("Authorization", "")
            if not supplied.isascii() or not hmac.compare_digest(supplied, "Bearer " + token):
                return self.reply(401, {"error": "unauthorized"})
            if self.headers.get_content_type() != "application/json":
                return self.reply(415, {"error": "json_required"})
            if len(self.headers.get_all("Content-Length", [])) != 1:
                return self.reply(400, {"error": "invalid_content_length"})
            try:
                size = int(self.headers.get("Content-Length", "0"))
                if self.headers.get("Transfer-Encoding") or not 0 < size <= 1024 * 1024:
                    return self.reply(413, {"error": "content_length_required_and_limited_to_1_MiB"})
                request = json.loads(self.rfile.read(size))
                if not isinstance(request, dict):
                    raise ValueError("Request must be a JSON object")
                request = validate_request(request)
                if not inference.acquire(blocking=False):
                    return self.reply(503, {"error": "busy"})
                try:
                    result = with_confidence(engine.predict(request))
                finally:
                    inference.release()
                self.reply(200, result)
            except (ValueError, TypeError, KeyError) as error:
                self.reply(400, {"error": "invalid_request", "detail": str(error)})
            except Exception as error:
                # Details remain in the local terminal rather than being exposed over HTTP.
                self.log_error("Inference failed: %s", type(error).__name__)
                self.reply(500, {"error": "inference_failed"})

    return Handler


if __name__ == "__main__":
    main()
