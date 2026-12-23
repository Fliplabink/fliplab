# Build context: repository root. EXTRAS=transformers or gpu adds a runtime for larger models.
ARG BASE=python:3.12-slim
FROM ${BASE}
ARG EXTRAS=
WORKDIR /app
COPY packages/sdk-py packages/sdk-py
COPY miner/miner-node miner/miner-node
COPY services/auditor services/auditor
RUN pip install --no-cache-dir ./packages/sdk-py "./miner/miner-node${EXTRAS:+[$EXTRAS]}" ./services/auditor \
 && useradd --create-home auditor && mkdir /data && chown auditor /data
USER auditor
ENV DATA_DIR=/data
CMD ["infer-auditor", "run"]
