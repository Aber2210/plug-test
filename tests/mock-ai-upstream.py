#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""AI mock 上游（测试资产）：OpenAI 兼容 /v1/chat/completions，stream=true 时分 4 段 SSE 吐出。

用法: python mock-ai-upstream.py [port]
固定回文: MOCK-CHUNK-1 .. MOCK-CHUNK-4（段间 150ms），供 e2e-b12-aistream.ps1 断言打字机增量。
"""
import json
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

CHUNKS = ['MOCK-CHUNK-1 ', 'MOCK-CHUNK-2 ', 'MOCK-CHUNK-3 ', 'MOCK-CHUNK-4 END']
FULL = ''.join(CHUNKS)


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, fmt, *args):
        pass

    def do_GET(self):
        # B29：OpenAI 兼容模型列表（连接测试/模型拉取用）
        if self.path.startswith('/v1/models'):
            out = json.dumps({'object': 'list', 'data': [
                {'id': 'mock-model', 'object': 'model'},
                {'id': 'mock-mini', 'object': 'model'}]}).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(out)))
            self.send_header('Access-Control-Allow-Origin', '*')
            self.end_headers()
            self.wfile.write(out)
        else:
            self.send_response(404)
            self.send_header('Content-Length', '0')
            self.end_headers()

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header('Content-Length', '0')
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Headers', 'Authorization, Content-Type')
        self.end_headers()

    def do_POST(self):
        n = int(self.headers.get('Content-Length') or 0)
        body = json.loads(self.rfile.read(n).decode('utf-8') or '{}')
        if body.get('stream'):
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream; charset=utf-8')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Access-Control-Allow-Origin', '*')
            self.send_header('Connection', 'close')
            self.close_connection = True
            self.end_headers()
            try:
                for c in CHUNKS:
                    frame = json.dumps({'choices': [{'delta': {'content': c}}]}, ensure_ascii=False)
                    self.wfile.write(('data: ' + frame + '\n\n').encode('utf-8'))
                    self.wfile.flush()
                    time.sleep(0.15)
                self.wfile.write(b'data: [DONE]\n\n')
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                pass
        else:
            out = json.dumps({'choices': [{'message': {'role': 'assistant', 'content': FULL}}]}).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(out)))
            self.send_header('Access-Control-Allow-Origin', '*')
            self.end_headers()
            self.wfile.write(out)


if __name__ == '__main__':
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8899
    print('mock-ai-upstream on http://127.0.0.1:%d/v1' % port, flush=True)
    ThreadingHTTPServer(('127.0.0.1', port), Handler).serve_forever()
