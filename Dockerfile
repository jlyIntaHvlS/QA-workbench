FROM node:22-alpine
WORKDIR /app
RUN apk add --no-cache python3 py3-pip py3-virtualenv && \
    python3 -m venv /app/venv && \
    /app/venv/bin/pip install --no-cache-dir pypdf pymupdf
COPY server.js index.html extract_text.py workbench.json product-links.json wiki.json kb.json embeddings.json ./
ENV PORT=80
ENV PYTHON_BIN=/app/venv/bin/python
EXPOSE 80
CMD ["node", "server.js"]
