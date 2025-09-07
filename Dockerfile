# Node 22 LTS
FROM node:22-slim

# Optional: only needed if you actually use headless Chrome
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      chromium \
      libnss3 libatk1.0-0 libatk-bridge2.0-0 libx11-xcb1 libxcomposite1 \
      libxcursor1 libxdamage1 libxrandr2 libgbm1 libpango-1.0-0 libasound2 \
      libpangocairo-1.0-0 \
 && rm -rf /var/lib/apt/lists/*

ENV PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium
ENV NODE_ENV=production
ENV PORT=8080

WORKDIR /usr/src/app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .

EXPOSE 8080
CMD ["node", "server.js"]
