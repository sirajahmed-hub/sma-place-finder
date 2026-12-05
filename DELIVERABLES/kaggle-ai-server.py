# Place Finder AI server on Kaggle (free T4 GPU), for demos and short trials.
#
# Kaggle notebook settings first: Accelerator = GPU T4 x1, Internet = On
# (Internet needs a phone-verified Kaggle account).
# Paste this whole file into one cell and press Shift+Enter. When it prints
# "PUT THESE IN PLACE FINDER .env", copy the LLM_BASE_URL line.
#
# The address is temporary and works only while this cell runs; anyone who has
# it can use the model, so share it only with whoever runs Place Finder. Keep
# the Kaggle tab open; stop the session when you are done.

import os, re, subprocess, time, json, urllib.request

def sh(c):
    r = subprocess.run(c, shell=True, capture_output=True, text=True)
    print((r.stdout + r.stderr)[-600:], flush=True)

# 1. Ollama (reinstalled only if the session was restarted)
if not os.path.exists('/usr/local/bin/ollama'):
    sh('pip -q install zstandard')
    sh('curl -fsL --retry 8 --retry-all-errors -o /tmp/o.tzst https://ollama.com/download/ollama-linux-amd64.tar.zst')
    import zstandard, tarfile
    tarfile.open(fileobj=zstandard.ZstdDecompressor().stream_reader(open('/tmp/o.tzst', 'rb')), mode='r|').extractall('/usr/local')

env = dict(os.environ, OLLAMA_NUM_PARALLEL='2', CUDA_VISIBLE_DEVICES='0',
           OLLAMA_HOST='127.0.0.1:11434', OLLAMA_KEEP_ALIVE='2h')
try:
    urllib.request.urlopen('http://127.0.0.1:11434/api/version', timeout=3)
except Exception:
    subprocess.Popen(['/usr/local/bin/ollama', 'serve'], env=env,
                     stdout=open('/tmp/ollama.log', 'w'), stderr=subprocess.STDOUT)
    time.sleep(10)

# 2. Model (skipped if already downloaded)
urllib.request.urlopen(urllib.request.Request('http://127.0.0.1:11434/api/pull',
    data=json.dumps({'model': 'qwen3:8b', 'stream': False}).encode()), timeout=3600).read()
print('model ready', flush=True)

# 3. Temporary public address for the model (Cloudflare quick tunnel)
if not os.path.exists('/tmp/cloudflared'):
    sh('curl -fsSL -o /tmp/cloudflared https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 && chmod +x /tmp/cloudflared')
subprocess.Popen(['/tmp/cloudflared', 'tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:11434',
                  '--http-host-header', 'localhost:11434'],
                 stdout=open('/tmp/tunnel.log', 'w'), stderr=subprocess.STDOUT)
url = None
for _ in range(60):
    time.sleep(2)
    m = re.search(r'https://[a-z0-9-]+\.trycloudflare\.com', open('/tmp/tunnel.log').read())
    if m:
        url = m.group(0)
        break
print('\nPUT THESE IN PLACE FINDER .env:\nLLM_BASE_URL=' + str(url) + '/v1\nLLM_API_KEY=ollama\nLLM_MODEL=qwen3:8b\n', flush=True)

# 4. Keep the session busy so Kaggle does not stop it, and show requests as they arrive
while True:
    time.sleep(60)
    n = open('/tmp/ollama.log').read().count('/v1/chat/completions')
    print(time.strftime('%H:%M'), '- AI requests from Place Finder so far:', n, flush=True)
