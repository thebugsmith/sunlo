FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PORT=3000 \
    HOST=0.0.0.0 \
    VOICE_BACKEND="https://voiceapp.thebugsmith.site,https://thebugsmith.site/voice-api" \
    VOICE_TOKEN="c35e73dd18ec2e38aa75e0e34f328d6a52e9e52d"

WORKDIR /app

COPY server ./server
COPY web ./web
COPY prompts ./prompts
COPY assets ./assets
COPY data/categories.json ./data/categories.json

RUN useradd --uid 10001 --create-home --shell /usr/sbin/nologin app \
 && mkdir -p /app/data/media /app/data/audio-cache \
 && chown -R app:app /app

USER app
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD python3 -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:3000/healthz', timeout=3).status==200 else 1)"

CMD ["python3", "server/app.py"]
