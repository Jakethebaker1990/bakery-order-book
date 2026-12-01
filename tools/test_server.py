"""Test-only web server: serves the app, with vendor/supabase.js swapped for the
stand-in (tools/mock-supabase.js), photos from export/_photos, and a canned
ask-claude reply.  python3 tools/test_server.py [port]"""
import http.server
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
UPLOADS = {}
STAFF = [{"id": "u-owner", "email": "owner@example.com", "name": "Jake", "owner": True, "joined": True,
          "invitedAt": "2026-12-01T00:00:00Z", "lastSignIn": "2026-12-01T00:00:00Z", "you": True}]


class H(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **k):
        super().__init__(*a, directory=ROOT, **k)

    def log_message(self, *a):
        pass

    def send_bytes(self, code, body, ctype):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "*")
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_bytes(204, b"", "text/plain")

    def do_GET(self):
        p = self.path.split("?")[0]
        if p == "/vendor/supabase.js":
            with open(os.path.join(ROOT, "tools", "mock-supabase.js"), "rb") as f:
                return self.send_bytes(200, f.read(), "text/javascript")
        if p == "/config.js":
            return self.send_bytes(200, b'window.BAKERY_CONFIG={"url":"http://localhost:%d/mockapi","anonKey":"anon"};' % self.server.server_port, "text/javascript")
        if p.startswith("/mockapi/storage/v1/object/authenticated/uploads/"):
            pid = p.rsplit("/", 1)[1]
            if pid in UPLOADS:
                return self.send_bytes(200, UPLOADS[pid][0], UPLOADS[pid][1])
            fp = os.path.join(ROOT, "export", "_photos", pid + ".jpg")
            if os.path.exists(fp):
                with open(fp, "rb") as f:
                    return self.send_bytes(200, f.read(), "image/jpeg")
            return self.send_bytes(404, b"{}", "application/json")
        return super().do_GET()

    def do_POST(self):
        p = self.path.split("?")[0]
        n = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(n)
        if p.startswith("/mockapi/storage/v1/object/uploads/"):
            UPLOADS[p.rsplit("/", 1)[1]] = (body, self.headers.get("Content-Type", "image/jpeg"))
            return self.send_bytes(200, b'{"Key":"ok"}', "application/json")
        if p == "/mockapi/functions/v1/ask-claude":
            req = json.loads(body or b"{}")
            text = json.dumps({"customer": "Test Customer", "items": [{"name": "Cupcakes", "qty": 12}]}) if req.get("mode") == "json" else "ok"
            return self.send_bytes(200, json.dumps({"text": text}).encode(), "application/json")
        if p == "/mockapi/functions/v1/manage-staff":
            req = json.loads(body or b"{}")
            a = req.get("action")
            if a == "invite":
                em = req.get("email", "").lower()
                if not any(x["email"] == em for x in STAFF):
                    STAFF.append({"id": "u-" + str(len(STAFF)), "email": em, "name": "", "owner": False, "joined": False,
                                  "invitedAt": "2026-12-01T00:00:00Z", "lastSignIn": None, "you": False})
                return self.send_bytes(200, b'{"ok":true}', "application/json")
            if a == "remove":
                STAFF[:] = [x for x in STAFF if x["id"] != req.get("id")]
                return self.send_bytes(200, b'{"ok":true}', "application/json")
            return self.send_bytes(200, json.dumps({"people": STAFF}).encode(), "application/json")
        return self.send_bytes(404, b"{}", "application/json")


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    http.server.ThreadingHTTPServer(("127.0.0.1", port), H).serve_forever()
