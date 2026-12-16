FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production TZ=Africa/Addis_Ababa

COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY index.js ./

# State (admin binding, last forwarded UID) lives in the ./data volume.
RUN mkdir -p /app/data

CMD ["node", "index.js"]
