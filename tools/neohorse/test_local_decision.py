"""Loopback tests with a synthetic engine. No model or credentials required."""
import http.client
import json
import threading
import unittest

from serve import LoopbackServer, handler_for


class DecisionServerTests(unittest.TestCase):
    def test_local_readiness_and_authenticated_json(self):
        token = "test-only-local-synthetic"
        calls = []

        class Engine:
            @staticmethod
            def runtime_info():
                return {"test": True}

            @staticmethod
            def predict(request):
                calls.append(request)
                return {"ok": True}

        def validate(value):
            if not value.get("state"):
                raise ValueError("state required")
            return value

        handler = handler_for(Engine(), token, validate, lambda value: value)
        with LoopbackServer(("127.0.0.1", 0), handler) as server:
            thread = threading.Thread(target=server.serve_forever)
            thread.start()

            def request(path, body=None, **headers):
                conn = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=3)
                try:
                    conn.request("GET" if body is None else "POST", path, body, headers)
                    response = conn.getresponse()
                    response.read()
                    return response.status
                finally:
                    conn.close()

            try:
                self.assertEqual(request("/health"), 200)
                auth = {"Authorization": "Bearer " + token}
                headers = {**auth, "Content-Type": "application/json"}
                self.assertEqual(request("/v1/decision", "{}"), 401)
                self.assertEqual(request("/v1/decision", "{}", **auth), 415)
                self.assertEqual(request("/v1/decision", "{}", **headers), 400)
                for path in ["/v1/systemone", "/v1/decision"]:
                    self.assertEqual(request(path, json.dumps({"state": "test"}), **headers), 200)
                self.assertEqual(len(calls), 2)
            finally:
                server.shutdown()
                thread.join(2)
