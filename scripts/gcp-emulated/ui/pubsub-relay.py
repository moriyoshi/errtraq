"""Container-loopback Pub/Sub push endpoint bridged to the runner over docker exec stdio."""
import base64
import http.server
import json
import queue
import sys
import threading
import uuid

pending = {}
lock = threading.Lock()
output_lock = threading.Lock()


def send(value):
    with output_lock:
        print(json.dumps(value, separators=(",", ":")), flush=True)


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_POST(self):
        if not self.path.startswith("/_errtraq/push/"):
            self.send_response(404)
            self.end_headers()
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            size = -1
        if size < 0 or size > 2_000_000:
            self.send_response(413)
            self.end_headers()
            return
        data = self.rfile.read(size)
        delivery_id = uuid.uuid4().hex
        result = queue.Queue(maxsize=1)
        with lock:
            pending[delivery_id] = result
        send({"type": "delivery", "id": delivery_id, "path": self.path,
              "contentType": self.headers.get("Content-Type", "application/json"),
              "body": base64.b64encode(data).decode("ascii")})
        try:
            status = result.get(timeout=25)
        except queue.Empty:
            status = 503
        finally:
            with lock:
                pending.pop(delivery_id, None)
        self.send_response(status)
        self.end_headers()


server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
server.daemon_threads = True
threading.Thread(target=server.serve_forever, daemon=True).start()
send({"type": "ready", "port": server.server_port})
for line in sys.stdin:
    try:
        result = json.loads(line)
        with lock:
            waiter = pending.get(result.get("id"))
        if waiter is not None:
            waiter.put_nowait(result.get("status", 503))
    except (ValueError, TypeError, queue.Full):
        continue
server.shutdown()
server.server_close()
