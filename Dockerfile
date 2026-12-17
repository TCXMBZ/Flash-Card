FROM node:22-alpine

WORKDIR /app
COPY backend/package.json ./
RUN npm install --omit=dev
COPY backend/server.js ./
COPY app ./public

ENV PORT=8080
ENV PUBLIC_DIR=/app/public

EXPOSE 8080
CMD ["node", "server.js"]
