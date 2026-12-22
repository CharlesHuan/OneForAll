FROM python:3.12-slim
WORKDIR /opt/eva
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 EVA_HUB_DATA_DIR=/data \
    EVA_HUB_BIND_HOST=0.0.0.0
# The normal context contains only requirements.txt. A build operator may
# supply compatible PyPI wheels in hub/requirements-wheels for offline builds.
COPY hub/requirements* /tmp/hub-deps/
ARG EVA_PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple
RUN set -eu; \
    if ls /tmp/hub-deps/*.whl >/dev/null 2>&1; then \
        set -- --no-index --find-links=/tmp/hub-deps; \
    else set -- --index-url "$EVA_PIP_INDEX_URL"; fi; \
    pip install --disable-pip-version-check --no-cache-dir --timeout 90 --retries 5 "$@" -r /tmp/hub-deps/requirements.txt \
    && rm -r /tmp/hub-deps \
    && mkdir -p /data /config && chown 10001:10001 /data && chmod 700 /data
COPY --chown=10001:10001 relay/relay ./relay
COPY --chown=10001:10001 hub/eva_hub ./eva_hub
COPY --chown=10001:10001 hub/run.py ./
# NAS ACLs may expose mode 000 to Docker. Normalize only the copied code.
RUN chmod -R u=rX,go= run.py eva_hub relay
USER 10001:10001
EXPOSE 18090 18095 18096
ENTRYPOINT ["python", "-B", "run.py"]
