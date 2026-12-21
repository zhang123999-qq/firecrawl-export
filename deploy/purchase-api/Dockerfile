FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400
WORKDIR /app
COPY app/ /app/
ENV NODE_ENV=production PO_HOST=0.0.0.0 PO_PORT=3010 PO_DATA_FILE=/app/services/purchase-api/data/purchases.json
EXPOSE 3010
CMD ["node","/app/services/purchase-api/server.mjs"]
