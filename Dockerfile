FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY config ./config
COPY src ./src
# The scores that the console shows on its "Measured" page.
COPY eval/published.json ./eval/published.json
USER node
ENTRYPOINT ["node", "--import", "tsx", "src/service.ts"]
