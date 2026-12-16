FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production TZ=Africa/Addis_Ababa

COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY index.js ./

# State (admin binding, last forwarded UID) lives in the ./data volume.
RUN mkdir -p /app/data

ENV PORT=3000
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/health > /dev/null || exit 1

CMD ["node", "index.js"]
