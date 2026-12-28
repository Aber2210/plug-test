#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""XSS 探针 mock：OpenAI 兼容 /v1/chat/completions，返回含 HTML 载荷的文本，
用于验证扩展端 AI 结果渲染是否转义（修复前 r.raw 直入 innerHTML 会执行 onerror）。"""
import json, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PAYLOAD = '<img src=x onerror="window.__xss=1"><script>window.__xss=1</script>JSON-BREAK'

class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    def log_message(self, fmt, *args): pass
    def do_GET(self):
        if self.path.startswith('/v1/models'):
            out = json.dumps({'object':'list','data':[{'id':'mock-xss','object':'model'}]}).encode()
            self.send_response(200); self.send_header('Content-Type','application/json')
            self.send_header('Content-Length',str(len(out))); self.end_headers(); self.wfile.write(out)
        else:
            self.send_response(404); self.send_header('Content-Length','0'); self.end_headers()
    def do_POST(self):
        n = int(self.headers.get('Content-Length','0') or 0)
        self.rfile.read(n)
        out = json.dumps({'id':'x','object':'chat.completion','created':0,'model':'mock-xss',
            'choices':[{'index':0,'finish_reason':'stop',
            'message':{'role':'assistant','content':PAYLOAD}}]}).encode()
        self.send_response(200); self.send_header('Content-Type','application/json')
        self.send_header('Content-Length',str(len(out))); self.end_headers(); self.wfile.write(out)

if __name__ == '__main__':
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8766
    ThreadingHTTPServer(('127.0.0.1', port), Handler).serve_forever()
