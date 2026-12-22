FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 EVA_DATA_DIR=/data
WORKDIR /opt/remote
RUN mkdir /data && chown 10001:10001 /data && chmod 700 /data
COPY --chown=10001:10001 relay/ ./relay/
RUN chmod -R u=rX,go= relay
USER 10001:10001
EXPOSE 8080
ENTRYPOINT ["python", "-m", "relay"]
CMD ["serve"]
