#!/usr/bin/env python3
"""This checkout's page on http://127.0.0.1:8781/, never cached: the desktop
app's window (WebKit) otherwise keeps an old app.js or shim across reloads.
The deployed site needs none of this: its file names are versioned."""
import http.server
import os
import sys

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
port = int(sys.argv[1]) if len(sys.argv) > 1 else 8781


class NoStore(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()


print(f'serving {os.getcwd()} on http://127.0.0.1:{port}/', flush=True)
http.server.ThreadingHTTPServer(('127.0.0.1', port), NoStore).serve_forever()
