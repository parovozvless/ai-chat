FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    MPLBACKEND=Agg \
    DATA_DIR=/data

# unshare gives every run a network namespace without connectivity.
RUN apt-get update \
    && apt-get install -y --no-install-recommends util-linux bash fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /srv
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY app ./app
RUN mkdir -p /data \
    && useradd --create-home --uid 10001 sandbox \
    && chown -R sandbox:sandbox /data /srv \
    && chmod 700 /data \
    && chmod -R go-w /srv

USER sandbox
EXPOSE 8080
CMD ["sh", "-c", "uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-8080} --workers 1 --limit-concurrency 24"]
