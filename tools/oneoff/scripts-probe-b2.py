# -*- coding: utf-8 -*-
# 生成两个隔离语法探针：把今日编辑块作为独立模块在 about:blank 解析
import io, json, re

def cut(path, start, end):
    s = io.open(path, encoding='utf-8').read()
    i = s.find(start)
    j = s.find(end, i) + len(end)
    assert i >= 0 and j > i, (path, start[:30])
    return s[i:j]

opt = cut('js/options.js', "const verBox = el('div', {});", "t('opts.viewVersions')));")
acct = cut('js/account.js', "const sessBox = el('div', {});", "t('acct.revokeOthers')));")

def probe(name, block, stubs):
    js = (
        "const el = () => ({}); const t = () => ''; const mkSeg = () => ({});\n"
        "const unwrap = () => ({}); const sendMsg = async () => ({}); const toast = () => ({});\n"
        "const fmtTime = () => ''; const recoverMissingLists = async () => 0;\n"
        "const settings = {}; const storageGet = async () => ({}); const storageSet = async () => ({});\n"
        "const dbGetAll = async () => []; const dbPut = async () => ({});\n"
        "const T = " + json.dumps(block) + ";\n"
        "try { const url = URL.createObjectURL(new Blob(['const el=()=>({});const t=()=>\\'\\';const mkSeg=()=>({});const unwrap=()=>({});const sendMsg=async()=>({});const toast=()=>({});const fmtTime=()=>\\'\\';const recoverMissingLists=async()=>0;const settings={};const storageGet=async()=>({});const storageSet=async()=>({});const dbGetAll=async()=>[];const dbPut=async()=>({});\\n' + T], { type: 'text/javascript' }));\n"
        "    await import(url); return JSON.stringify({ name: " + json.dumps(name) + ", ok: true });\n"
        "} catch (e) { return JSON.stringify({ name: " + json.dumps(name) + ", ok: false, msg: String(e.message || e), stack: String(e.stack || '').slice(0, 200) }); }"
    )
    io.open(r'D:/tmp/b2/probe_%s.js' % name, 'w', encoding='utf-8').write(js)

probe('optver', opt, True)
probe('acctsess', acct, True)
print('probes written')
